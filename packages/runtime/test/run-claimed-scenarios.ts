import type { EventStore, LoopworkEvent, NewEvent } from '@loopwork/eventlog';
import { createBuiltins } from '@loopwork/engine';
import { expect, it } from 'vitest';
import { eventsOf, pipelineFlow, startRun, stepCounts } from '../../engine/test/helpers.js';
import { runClaimed, type RunDeps } from '../src/run-claimed.js';
import type { WorkerQueue } from '../src/worker-queue.js';
import type { Env } from './worker-env.js';
import { rid } from './ids.js';

const SLACK_MS = 250;
const LEASE = 300;
const BEAT = 100;
const POLL = 50;
const TERMINAL = ['RunSucceeded', 'RunFailed', 'RunCancelled'];
const TEST_TIMEOUT = 20_000;
const R = rid('r');

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const untilAborted = (signal: AbortSignal): Promise<void> =>
  signal.aborted ? Promise.resolve() : new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
const until = async (cond: () => boolean | Promise<boolean>, ms = 5000): Promise<void> => {
  const end = performance.now() + ms;
  while (!(await cond()) && performance.now() < end) await sleep(5);
  expect(await cond()).toBe(true);
};
const types = (events: LoopworkEvent[]) => events.map((e) => e.type);
const startedAttempts = (events: LoopworkEvent[]) => events.flatMap((e) => (e.type === 'RunStarted' ? [e.attempt] : []));

function makeLog() {
  const warns: string[] = [];
  const errors: string[] = [];
  return { warns, errors, warn: (m: string) => void warns.push(m), error: (m: string) => void errors.push(m) };
}

/** Records complete/release calls; `over` replaces a method (for failure injection). */
function spyQueue(q: WorkerQueue, over: Partial<WorkerQueue> = {}) {
  const calls: string[] = [];
  const queue: WorkerQueue = {
    claim: (o) => q.claim(o),
    heartbeat: (o) => (over.heartbeat ?? q.heartbeat.bind(q))(o),
    release: (o) => {
      calls.push('release');
      return (over.release ?? q.release.bind(q))(o);
    },
    complete: (o) => {
      calls.push('complete');
      return (over.complete ?? q.complete.bind(q))(o);
    },
    cancelRequested: (id) => q.cancelRequested(id),
    touchWorker: (o) => q.touchWorker(o),
  };
  return { queue, calls };
}

/** Delegating store with hooks: after a getRun returns, and before an append reaches the inner store. */
function hookStore(
  inner: EventStore,
  hooks: { afterGetRun?: () => Promise<void>; beforeAppend?: (n: number) => Promise<void> },
): EventStore {
  let n = 0;
  return {
    create: (runId, first) => inner.create(runId, first),
    read: (runId, opts) => inner.read(runId, opts),
    subscribe: (runId, opts) => inner.subscribe(runId, opts),
    listRuns: (f) => inner.listRuns(f),
    async getRun(runId) {
      const row = await inner.getRun(runId);
      await hooks.afterGetRun?.();
      return row;
    },
    async append(runId, events, opts) {
      await hooks.beforeAppend?.(n++);
      return inner.append(runId, events, opts);
    },
  };
}

/** Appends one event at the current tail of the run. */
async function appendTail(store: EventStore, ev: NewEvent): Promise<void> {
  const row = await store.getRun(R);
  await store.append(R, [ev], { expectedSeq: row?.lastSeq ?? 0 });
}

async function claimOnce(env: Env, workerId = 'w1', leaseMs = LEASE) {
  await env.enqueue(R);
  const c = await env.queue.claim({ workerId, leaseMs });
  if (!c) throw new Error('nothing claimed');
  return c;
}

/** A first worker claims with a short lease and "crashes"; the second claim is a takeover (attempts 1). */
async function takeover(env: Env, workerId = 'w1') {
  await env.enqueue(R);
  await env.queue.claim({ workerId: 'dead', leaseMs: 50 });
  await sleep(120);
  const c = await env.queue.claim({ workerId, leaseMs: LEASE });
  if (c?.attempts !== 1) throw new Error('expected a takeover');
  return c;
}

/** A registry whose `slow` map counts calls, records when it started and stalls until `gate()` resolves. */
function slowRegistry(gate: (signal: AbortSignal) => Promise<void>, stallItem = 0) {
  const registry = createBuiltins();
  const seen = { calls: 0, started: false, abortedAt: 0 };
  registry.map('slow', async (item, ctx) => {
    seen.calls++;
    if (item === stallItem) {
      seen.started = true;
      await gate(ctx.signal);
      if (ctx.signal.aborted && seen.abortedAt === 0) seen.abortedAt = performance.now();
    }
    return item;
  });
  return { registry, seen };
}

function countingRegistry() {
  const registry = createBuiltins();
  const seen = { calls: 0 };
  registry.map('slow', async (item) => {
    seen.calls++;
    return item;
  });
  return { registry, seen };
}

function mkDeps(env: Env, registry: RunDeps['registry'], o: Partial<RunDeps> = {}) {
  const log = makeLog();
  const deps: RunDeps = {
    queue: env.queue,
    store: env.store,
    registry,
    workerId: 'w1',
    leaseMs: LEASE,
    heartbeatMs: BEAT,
    pollMs: POLL,
    maxTakeovers: 5,
    cancelGraceMs: 100,
    log,
    ...o,
  };
  return { deps, log };
}

const withEnv = (makeEnv: () => Promise<Env>, fn: (env: Env) => Promise<void>) => async () => {
  const env = await makeEnv();
  try {
    await fn(env);
  } finally {
    await env.dispose();
  }
};

/** Registers the per-run handler scenarios (non-id names) on the env the factory builds, one fresh env per case. */
export function runClaimedScenarios(makeEnv: () => Promise<Env>): void {
  const scenario = (name: string, fn: (env: Env) => Promise<void>) => it(name, withEnv(makeEnv, fn), TEST_TIMEOUT);

  scenario('happy path: one RunStarted by the engine, run succeeds, job done and unowned', async (env) => {
    await startRun(env.store, R, pipelineFlow({ count: 3, mapFn: 'slow' }));
    const { registry } = countingRegistry();
    const c = await claimOnce(env);
    const { deps } = mkDeps(env, registry);
    await runClaimed(deps, c).done;
    const events = await eventsOf(env.store, R);
    expect(types(events)[0]).toBe('RunCreated');
    expect(types(events).filter((t) => t === 'RunStarted')).toHaveLength(1);
    expect(events.find((e) => e.type === 'RunStarted')).toMatchObject({ workerId: 'w1', attempt: 1 });
    expect(types(events).at(-1)).toBe('RunSucceeded');
    expect(await env.job(R)).toMatchObject({ state: 'done', leaseOwner: null });
  });

  for (const terminal of ['succeeded', 'cancelled', 'failed'] as const) {
    scenario(`terminal guard: a ${terminal} log is only completed, no new events`, async (env) => {
      const { registry, seen } = countingRegistry();
      await startRun(env.store, R, pipelineFlow({ count: 2, mapFn: 'slow' }));
      if (terminal === 'cancelled') await appendTail(env.store, { type: 'RunCancelled' });
      if (terminal === 'failed') await appendTail(env.store, { type: 'RunFailed', reason: 'step', message: 'x' });
      if (terminal === 'succeeded') {
        const first = mkDeps(env, registry);
        await runClaimed(first.deps, await claimOnce(env)).done;
        seen.calls = 0;
      }
      const before = types(await eventsOf(env.store, R));
      const { deps } = mkDeps(env, registry);
      await runClaimed(deps, await claimOnce(env)).done;
      expect(types(await eventsOf(env.store, R))).toEqual(before);
      expect(seen.calls).toBe(0);
      expect(await env.job(R)).toMatchObject({ state: 'done', leaseOwner: null });
    });
  }

  scenario('terminal guard: a job left leased after the terminal append is completed by the next claim', async (env) => {
    await startRun(env.store, R, pipelineFlow({ count: 1, mapFn: 'slow' }));
    await appendTail(env.store, { type: 'RunCancelled' });
    await env.enqueue(R);
    await env.queue.claim({ workerId: 'w0', leaseMs: 50 });
    await sleep(120);
    const c = await env.queue.claim({ workerId: 'w2', leaseMs: LEASE });
    if (!c) throw new Error('takeover expected');
    const { registry } = countingRegistry();
    const { deps } = mkDeps(env, registry, { workerId: 'w2' });
    await runClaimed(deps, c).done;
    expect(await env.job(R)).toMatchObject({ state: 'done', leaseOwner: null });
  });

  scenario('explicit resume: a failed log reopened with a higher RunStarted executes and succeeds', async (env) => {
    await startRun(env.store, R, pipelineFlow({ count: 2, mapFn: 'slow' }));
    await appendTail(env.store, { type: 'RunStarted', workerId: 'old', attempt: 1 });
    await appendTail(env.store, { type: 'RunFailed', reason: 'step', message: 'x' });
    await appendTail(env.store, { type: 'RunStarted', workerId: 'cli', attempt: 2 });
    const { registry, seen } = countingRegistry();
    const { deps } = mkDeps(env, registry);
    await runClaimed(deps, await claimOnce(env)).done;
    const events = await eventsOf(env.store, R);
    expect(startedAttempts(events)).toHaveLength(3);
    expect(Math.max(...startedAttempts(events))).toBeGreaterThan(2);
    expect(types(events).at(-1)).toBe('RunSucceeded');
    expect(seen.calls).toBeGreaterThan(0);
  });

  scenario('cancel at claim: a queued run is cancelled without the engine', async (env) => {
    await startRun(env.store, R, pipelineFlow({ count: 2, mapFn: 'slow' }));
    await env.enqueue(R);
    await env.requestCancel(R);
    const c = await env.queue.claim({ workerId: 'w1', leaseMs: LEASE });
    if (!c) throw new Error('nothing claimed');
    expect(c.cancelRequested).toBe(true);
    const { registry, seen } = countingRegistry();
    const { deps } = mkDeps(env, registry);
    await runClaimed(deps, c).done;
    expect(types(await eventsOf(env.store, R))).toEqual(['RunCreated', 'RunCancelled']);
    expect(seen.calls).toBe(0);
    expect(await env.job(R)).toMatchObject({ state: 'done', leaseOwner: null });
  });

  scenario('cancel at claim: a run that was running in the log (takeover) gets RunCancelled', async (env) => {
    await startRun(env.store, R, pipelineFlow({ count: 2, mapFn: 'slow' }));
    await appendTail(env.store, { type: 'RunStarted', workerId: 'dead', attempt: 1 });
    await env.enqueue(R);
    await env.requestCancel(R);
    const c = await env.queue.claim({ workerId: 'w1', leaseMs: LEASE });
    if (!c) throw new Error('nothing claimed');
    const { registry, seen } = countingRegistry();
    const { deps } = mkDeps(env, registry);
    await runClaimed(deps, c).done;
    expect(types(await eventsOf(env.store, R))).toEqual(['RunCreated', 'RunStarted', 'RunCancelled']);
    expect(seen.calls).toBe(0);
    expect(await env.job(R)).toMatchObject({ state: 'done' });
  });

  scenario('cancel while running: RunCancelled within two polls, job done', async (env) => {
    await startRun(env.store, R, pipelineFlow({ count: 1, mapFn: 'slow' }));
    const { registry, seen } = slowRegistry(untilAborted);
    const { deps } = mkDeps(env, registry);
    const h = runClaimed(deps, await claimOnce(env));
    await until(() => seen.started);
    const t0 = performance.now();
    await env.requestCancel(R);
    await until(async () => types(await eventsOf(env.store, R)).includes('RunCancelled'));
    expect(performance.now() - t0).toBeLessThanOrEqual(2 * POLL + SLACK_MS);
    await h.done;
    expect(await env.job(R)).toMatchObject({ state: 'done', leaseOwner: null });
  });

  scenario('crash loop: attempts above maxTakeovers append RunFailed crash-loop and never execute', async (env) => {
    await startRun(env.store, R, pipelineFlow({ count: 2, mapFn: 'slow' }));
    const c = await takeover(env);
    const { registry, seen } = countingRegistry();
    const { deps } = mkDeps(env, registry, { maxTakeovers: 0 });
    await runClaimed(deps, c).done;
    const events = await eventsOf(env.store, R);
    expect(events.at(-1)).toMatchObject({ type: 'RunFailed', reason: 'crash-loop' });
    expect(seen.calls).toBe(0);
    expect(await env.job(R)).toMatchObject({ state: 'done', leaseOwner: null });
  });

  scenario('crash loop: attempts equal to maxTakeovers still executes', async (env) => {
    await startRun(env.store, R, pipelineFlow({ count: 2, mapFn: 'slow' }));
    const c = await takeover(env);
    const { registry, seen } = countingRegistry();
    const { deps } = mkDeps(env, registry, { maxTakeovers: 1 });
    await runClaimed(deps, c).done;
    expect(types(await eventsOf(env.store, R)).at(-1)).toBe('RunSucceeded');
    expect(seen.calls).toBeGreaterThan(0);
  });

  scenario('crash loop: a cancel request beats the crash-loop failure', async (env) => {
    await startRun(env.store, R, pipelineFlow({ count: 2, mapFn: 'slow' }));
    const c = await takeover(env);
    await env.requestCancel(R);
    const { registry, seen } = countingRegistry();
    const { deps } = mkDeps(env, registry, { maxTakeovers: 0 });
    await runClaimed(deps, { ...c, cancelRequested: true }).done;
    expect(types(await eventsOf(env.store, R)).at(-1)).toBe('RunCancelled');
    expect(seen.calls).toBe(0);
  });

  scenario('lease lost mid-run: the step aborts within one heartbeat, nothing is written after, the new owner keeps the job', async (env) => {
    await startRun(env.store, R, pipelineFlow({ count: 1, mapFn: 'slow' }));
    const { registry, seen } = slowRegistry(untilAborted);
    const { deps } = mkDeps(env, registry);
    const h = runClaimed(deps, await claimOnce(env));
    await until(() => seen.started);
    const t0 = performance.now();
    await env.steal(R, 'other');
    await until(() => seen.abortedAt > 0);
    expect(seen.abortedAt - t0).toBeLessThanOrEqual(BEAT + SLACK_MS);
    const atAbort = await eventsOf(env.store, R);
    await h.done;
    const events = await eventsOf(env.store, R);
    expect(events).toHaveLength(atAbort.length);
    expect(types(events).filter((t) => TERMINAL.includes(t))).toEqual([]);
    expect(await env.job(R)).toMatchObject({ state: 'leased', leaseOwner: 'other' });
  });

  scenario('heartbeat errors: logged, the run is lost once leaseMs - heartbeatMs passed since the last success', async (env) => {
    await startRun(env.store, R, pipelineFlow({ count: 1, mapFn: 'slow' }));
    const { registry, seen } = slowRegistry(untilAborted);
    let lastOk = 0;
    let first = true;
    const spy = spyQueue(env.queue, {
      heartbeat: async (o) => {
        if (first) {
          first = false;
          lastOk = performance.now();
          return env.queue.heartbeat(o);
        }
        throw new Error('db down');
      },
    });
    const { deps, log } = mkDeps(env, registry, { queue: spy.queue });
    const h = runClaimed(deps, await claimOnce(env));
    await until(() => seen.abortedAt > 0);
    expect(seen.abortedAt - lastOk).toBeGreaterThanOrEqual(LEASE - BEAT - 30);
    expect(seen.abortedAt - lastOk).toBeLessThanOrEqual(LEASE + SLACK_MS);
    await h.done;
    expect(log.errors.length + log.warns.length).toBeGreaterThan(0);
    expect(types(await eventsOf(env.store, R)).filter((t) => TERMINAL.includes(t))).toEqual([]);
    expect(spy.calls).toEqual([]);
  });

  scenario('barrier race 1: the lease is stolen right after getRun, the executor never starts', async (env) => {
    await startRun(env.store, R, pipelineFlow({ count: 1, mapFn: 'slow' }));
    const { registry, seen } = countingRegistry();
    let stolen = false;
    const store = hookStore(env.store, {
      afterGetRun: async () => {
        if (stolen) return;
        stolen = true;
        await env.steal(R, 'other');
      },
    });
    const spy = spyQueue(env.queue);
    const { deps } = mkDeps(env, registry, { store, queue: spy.queue });
    await runClaimed(deps, await claimOnce(env)).done;
    expect(stolen).toBe(true);
    expect(types(await eventsOf(env.store, R))).toEqual(['RunCreated']);
    expect(seen.calls).toBe(0);
    expect(spy.calls).toEqual([]);
    expect(await env.job(R)).toMatchObject({ state: 'leased', leaseOwner: 'other' });
  });

  scenario('barrier race 2: a competing RunStarted lands first, the loser is fenced and drops quietly', async (env) => {
    await startRun(env.store, R, pipelineFlow({ count: 1, mapFn: 'slow' }));
    const { registry, seen } = countingRegistry();
    const store = hookStore(env.store, {
      beforeAppend: async (n) => {
        if (n === 0) await env.store.append(R, [{ type: 'RunStarted', workerId: 'other', attempt: 1 }], { expectedSeq: 1 });
      },
    });
    const spy = spyQueue(env.queue);
    const { deps } = mkDeps(env, registry, { store, queue: spy.queue });
    await runClaimed(deps, await claimOnce(env)).done;
    const events = await eventsOf(env.store, R);
    expect(types(events)).toEqual(['RunCreated', 'RunStarted']);
    expect(events[1]).toMatchObject({ workerId: 'other' });
    expect(seen.calls).toBe(0);
    expect(spy.calls).toEqual([]);
  });

  scenario('barrier race 3: zombie mid-run, an intruder appends and the old executor writes nothing after it', async (env) => {
    await startRun(env.store, R, pipelineFlow({ count: 1, mapFn: 'slow' }));
    let open!: () => void;
    const opened = new Promise<void>((resolve) => (open = resolve));
    const { registry, seen } = slowRegistry(() => opened);
    const spy = spyQueue(env.queue);
    const { deps } = mkDeps(env, registry, { queue: spy.queue });
    const h = runClaimed(deps, await claimOnce(env));
    await until(() => seen.started);
    const intruder: NewEvent = { type: 'SideEffect', node: 'other', itemId: 'other.out#0', key: 'k', value: 1 };
    await appendTail(env.store, intruder);
    const atIntrusion = (await eventsOf(env.store, R)).length;
    open();
    await h.done;
    const events = await eventsOf(env.store, R);
    expect(events).toHaveLength(atIntrusion);
    expect(events.at(-1)).toEqual(expect.objectContaining(intruder));
    expect(types(events).filter((t) => TERMINAL.includes(t))).toEqual([]);
    expect(spy.calls).toEqual([]);
  });

  scenario('graceful stop: flushes, writes no terminal, releases the job, and a second worker finishes each item once', async (env) => {
    await startRun(env.store, R, pipelineFlow({ count: 3, mapFn: 'slow', mapConcurrency: 1 }));
    const { registry, seen } = slowRegistry(untilAborted, 1);
    const { deps } = mkDeps(env, registry);
    const h = runClaimed(deps, await claimOnce(env));
    await until(() => seen.started);
    h.stop();
    h.stop();
    await h.done;
    const events = await eventsOf(env.store, R);
    expect(types(events).filter((t) => TERMINAL.includes(t))).toEqual([]);
    expect(stepCounts(events).m ?? 0).toBeGreaterThanOrEqual(1);
    expect((await env.store.getRun(R))?.status).toBe('running');
    expect(await env.job(R)).toMatchObject({ state: 'queued', leaseOwner: null, attempts: 0 });

    const second = countingRegistry();
    const c2 = await env.queue.claim({ workerId: 'w2', leaseMs: LEASE });
    if (!c2) throw new Error('released job must be claimable at once');
    const { deps: deps2 } = mkDeps(env, second.registry, { workerId: 'w2' });
    await runClaimed(deps2, c2).done;
    const all = await eventsOf(env.store, R);
    expect(stepCounts(all).m).toBe(3);
    expect(startedAttempts(all)).toEqual([1, 2]);
    expect(types(all).at(-1)).toBe('RunSucceeded');
  });

  scenario('graceful stop before the executor starts releases without writing', async (env) => {
    await startRun(env.store, R, pipelineFlow({ count: 1, mapFn: 'slow' }));
    const { registry, seen } = countingRegistry();
    const { deps } = mkDeps(env, registry);
    const h = runClaimed(deps, await claimOnce(env));
    h.stop();
    await h.done;
    expect(types(await eventsOf(env.store, R))).toEqual(['RunCreated']);
    expect(seen.calls).toBe(0);
    expect(await env.job(R)).toMatchObject({ state: 'queued', leaseOwner: null });
  });

  scenario('stop after completion is a no-op', async (env) => {
    await startRun(env.store, R, pipelineFlow({ count: 1, mapFn: 'slow' }));
    const { registry } = countingRegistry();
    const { deps } = mkDeps(env, registry);
    const h = runClaimed(deps, await claimOnce(env));
    await h.done;
    const before = types(await eventsOf(env.store, R));
    h.stop();
    await h.done;
    expect(types(await eventsOf(env.store, R))).toEqual(before);
    expect(await env.job(R)).toMatchObject({ state: 'done', leaseOwner: null });
  });

  scenario('executeRun rejecting: done resolves, error logged, job stays leased and the next claim is a takeover', async (env) => {
    await startRun(env.store, R, pipelineFlow({ count: 1, mapFn: 'slow' }));
    const { registry } = countingRegistry();
    const store = hookStore(env.store, {
      beforeAppend: async () => {
        throw new Error('disk on fire');
      },
    });
    const spy = spyQueue(env.queue);
    const { deps, log } = mkDeps(env, registry, { store, queue: spy.queue });
    await runClaimed(deps, await claimOnce(env)).done;
    expect(log.errors.length).toBeGreaterThan(0);
    expect(spy.calls).toEqual([]);
    expect(await env.job(R)).toMatchObject({ state: 'leased', leaseOwner: 'w1' });
    await sleep(LEASE + 100);
    const c = await env.queue.claim({ workerId: 'w2', leaseMs: LEASE });
    expect(c?.attempts).toBe(1);
  });

  scenario('complete returning false is logged as a warning, not thrown', async (env) => {
    await startRun(env.store, R, pipelineFlow({ count: 1, mapFn: 'slow' }));
    const { registry } = countingRegistry();
    const spy = spyQueue(env.queue, { complete: async () => false });
    const { deps, log } = mkDeps(env, registry, { queue: spy.queue });
    await runClaimed(deps, await claimOnce(env)).done;
    expect(log.warns.length).toBeGreaterThan(0);
    expect(types(await eventsOf(env.store, R)).at(-1)).toBe('RunSucceeded');
  });
}
