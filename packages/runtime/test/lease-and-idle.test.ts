import { MemoryStore } from '@loopwork/eventlog';
import { createBuiltins } from '@loopwork/engine';
import { describe, expect, it } from 'vitest';
import { pipelineFlow, startRun } from '../../engine/test/helpers.js';
import { runClaimed } from '../src/run-claimed.js';
import { runWorkerWith } from '../src/worker.js';
import type { WorkerQueue } from '../src/worker-queue.js';

const R = 'r';
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const silent = { warn: () => {}, error: () => {} };
const claim = { runId: R, attempts: 0, cancelRequested: false };

/** A queue whose methods can be overridden; complete resolves `completed`. */
function fakeQueue(over: Partial<WorkerQueue> = {}) {
  let resolveCompleted!: () => void;
  const completed = new Promise<void>((r) => (resolveCompleted = r));
  const queue: WorkerQueue = {
    claim: async () => undefined,
    heartbeat: async () => true,
    release: async () => true,
    complete: async () => {
      resolveCompleted();
      return true;
    },
    cancelRequested: async () => false,
    touchWorker: async () => {},
    ...over,
  };
  return { queue, completed };
}

async function setup(handler: () => Promise<void>) {
  const store = new MemoryStore();
  await startRun(store, R, pipelineFlow({ count: 1, mapFn: 'slow' }));
  const registry = createBuiltins();
  registry.map('slow', async (item) => {
    await handler();
    return item;
  });
  return { store, registry };
}

describe('lease and idle timing (fake queue, real timers, monotonic clock)', () => {
  it('a successful heartbeat refreshes the lease clock, so one later error does not drop the lease', async () => {
    const LEASE = 600;
    const BEAT = 50;
    const t0 = performance.now();
    let beats = 0;
    let errored = false;
    let afterError = 0;
    let resolveRecovered!: () => void;
    const recovered = new Promise<void>((r) => (resolveRecovered = r));
    const { queue, completed } = fakeQueue({
      heartbeat: async () => {
        beats++;
        if (beats > 1 && !errored && performance.now() - t0 > LEASE + 100) {
          errored = true;
          throw new Error('blip');
        }
        if (errored && ++afterError >= 2) resolveRecovered();
        return true;
      },
    });
    const { store, registry } = await setup(() => recovered);
    const h = runClaimed({ queue, store, registry, workerId: 'w1', leaseMs: LEASE, heartbeatMs: BEAT, pollMs: 1000, maxTakeovers: 5, log: silent }, claim);
    await Promise.race([completed, sleep(15_000)]);
    await h.done;
    expect(errored).toBe(true);
    expect(afterError).toBeGreaterThanOrEqual(2);
    expect(await Promise.race([completed.then(() => true), sleep(0).then(() => false)])).toBe(true);
  }, 30_000);

  it('the worker passes its configured leaseMs to claim and to heartbeat renewals', async () => {
    const LEASE = 1234;
    const claimLeases: number[] = [];
    const beatLeases: number[] = [];
    let handed = false;
    let resolveTwo!: () => void;
    const two = new Promise<void>((r) => (resolveTwo = r));
    const { queue, completed } = fakeQueue({
      claim: async (o) => {
        claimLeases.push(o.leaseMs);
        if (handed) return undefined;
        handed = true;
        return claim;
      },
      heartbeat: async (o) => {
        beatLeases.push(o.leaseMs);
        if (beatLeases.length >= 2) resolveTwo();
        return true;
      },
    });
    const { store, registry } = await setup(() => two);
    const ac = new AbortController();
    const done = runWorkerWith(queue, { store, registry, workerId: 'w1', leaseMs: LEASE, heartbeatMs: 50, pollMs: 20, signal: ac.signal, log: silent });
    await Promise.race([completed, sleep(15_000)]);
    ac.abort();
    await done;
    expect(claimLeases.length).toBeGreaterThan(0);
    expect(new Set(claimLeases)).toEqual(new Set([LEASE]));
    expect(beatLeases.length).toBeGreaterThanOrEqual(2);
    expect(new Set(beatLeases)).toEqual(new Set([LEASE]));
  }, 30_000);

  it('idleExitMs counts from when a run finishes, not from when it was claimed', async () => {
    const IDLE = 400;
    let handed = false;
    let finishedAt = 0;
    const { queue } = fakeQueue({
      claim: async () => (handed ? undefined : ((handed = true), claim)),
      complete: async () => {
        finishedAt = performance.now();
        return true;
      },
    });
    const { store, registry } = await setup(() => sleep(IDLE + 200));
    const ac = new AbortController();
    await runWorkerWith(queue, { store, registry, workerId: 'w1', leaseMs: 1000, heartbeatMs: 100, pollMs: 20, idleExitMs: IDLE, signal: ac.signal, log: silent });
    const exitedAt = performance.now();
    expect(finishedAt).toBeGreaterThan(0);
    expect(exitedAt - finishedAt).toBeGreaterThanOrEqual(IDLE - 10);
    expect(exitedAt - finishedAt).toBeLessThanOrEqual(IDLE + 5000);
  }, 30_000);
  it('a hung claim does not block stop, and a job it later lands is released', async () => {
    let land!: (c: typeof claim) => void;
    const released: string[] = [];
    const { queue } = fakeQueue({
      claim: () => new Promise((r) => (land = r)),
      release: async (o) => (released.push(o.runId), true),
    });
    const { store, registry } = await setup(async () => {});
    const ac = new AbortController();
    const done = runWorkerWith(queue, { store, registry, workerId: 'w1', leaseMs: 1000, heartbeatMs: 100, pollMs: 20, signal: ac.signal, log: silent });
    await sleep(50);
    ac.abort();
    await done;
    land(claim);
    await sleep(20);
    expect(released).toEqual([R]);
  }, 30_000);

  it('a hung run is abandoned after about leaseMs and stops heartbeating', async () => {
    const LEASE = 400;
    let beats = 0;
    let running!: () => void;
    const started = new Promise<void>((r) => (running = r));
    let handed = false;
    const { queue } = fakeQueue({
      claim: async () => (handed ? undefined : ((handed = true), claim)),
      heartbeat: async () => (beats++, true),
    });
    const { store, registry } = await setup(() => (running(), new Promise<void>(() => {})));
    const ac = new AbortController();
    const done = runWorkerWith(queue, { store, registry, workerId: 'w1', leaseMs: LEASE, heartbeatMs: 50, pollMs: 20, cancelGraceMs: 60_000, signal: ac.signal, log: silent });
    await started;
    const t0 = performance.now();
    ac.abort();
    await done;
    const took = performance.now() - t0;
    expect(took).toBeGreaterThanOrEqual(LEASE - 50);
    expect(took).toBeLessThan(LEASE + 2000);
    const after = beats;
    await sleep(300);
    expect(beats).toBe(after);
  }, 30_000);
});
