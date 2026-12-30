import type { LoopworkEvent } from '@loopwork/eventlog';
import { createBuiltins } from '@loopwork/engine';
import { expect, it } from 'vitest';
import { eventsOf, pipelineFlow, startRun, stepCounts } from '../../engine/test/helpers.js';
import { WorkerOptionsError, runWorkerWith } from '../src/worker.js';
import type { RunWorkerOptions } from '../src/worker.js';
import type { WorkerQueue } from '../src/worker-queue.js';
import type { Env } from './worker-env.js';
import { rid } from './ids.js';

// Generous on purpose: WSL wall clock jumps and CI is slow. Durations are measured with performance.now (monotonic).
const SLACK_MS = 500;
const LEASE = 300;
const BEAT = 100;
const POLL = 50;
const GRACE = 100;
const TEST_TIMEOUT = 30_000;

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const untilAborted = (signal: AbortSignal): Promise<void> =>
  signal.aborted ? Promise.resolve() : new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
const until = async (cond: () => boolean | Promise<boolean>, ms = 10_000): Promise<void> => {
  const end = performance.now() + ms;
  while (!(await cond()) && performance.now() < end) await sleep(10);
  expect(await cond()).toBe(true);
};
const types = (events: LoopworkEvent[]) => events.map((e) => e.type);
const lastType = async (env: Env, runId: string) => types(await eventsOf(env.store, runId)).at(-1);

type Handler = (item: unknown, ctx: { runId: string; signal: AbortSignal }) => Promise<void>;

/** Registry with a `slow` map: an optional per-run handler runs first (stall, delay, count), then the item passes through. */
function registryWith(handlers: Record<string, Handler> = {}) {
  const registry = createBuiltins();
  const calls: Record<string, number> = {};
  registry.map('slow', async (item, ctx) => {
    calls[ctx.runId] = (calls[ctx.runId] ?? 0) + 1;
    await handlers[ctx.runId]?.(item, ctx);
    return item;
  });
  return { registry, calls };
}

function startWorker(env: Env, registry: RunWorkerOptions['registry'], o: Partial<Omit<RunWorkerOptions, 'pool'>> & { queue?: WorkerQueue } = {}) {
  const ac = new AbortController();
  const logs: string[] = [];
  const { queue, ...rest } = o;
  const done = runWorkerWith(queue ?? env.queue, {
    store: env.store,
    registry,
    workerId: 'w1',
    leaseMs: LEASE,
    heartbeatMs: BEAT,
    pollMs: POLL,
    cancelGraceMs: GRACE,
    signal: ac.signal,
    log: { warn: (m) => void logs.push(m), error: (m) => void logs.push(m) },
    ...rest,
  });
  return { ac, done, logs };
}

const withEnv = (makeEnv: () => Promise<Env>, fn: (env: Env) => Promise<void>) => async () => {
  const env = await makeEnv();
  try {
    await fn(env);
  } finally {
    await env.dispose();
  }
};

const slowRun = (env: Env, runId: string, count = 1) => startRun(env.store, runId, pipelineFlow({ count, mapFn: 'slow' }));

export async function dr1(env: Env): Promise<void> {
  await startRun(env.store, rid('r1'), pipelineFlow({ count: 3 }));
  await env.enqueue(rid('r1'));
  const { registry } = registryWith();
  await startWorker(env, registry, { workerId: 'worker-dr1', idleExitMs: 200 }).done;
  const events = await eventsOf(env.store, rid('r1'));
  expect(types(events).filter((t) => t === 'RunSucceeded')).toHaveLength(1);
  expect(types(events).at(-1)).toBe('RunSucceeded');
  expect(events.find((e) => e.type === 'RunStarted')).toMatchObject({ workerId: 'worker-dr1' });
  expect(await env.job(rid('r1'))).toMatchObject({ state: 'done', leaseOwner: null });
}

export async function dr2(env: Env): Promise<void> {
  const ids = [rid('r0'), rid('r1'), rid('r2'), rid('r3'), rid('r4'), rid('r5')];
  const running: Record<string, number> = {};
  const maxSeen: Record<string, number> = {};
  const owners: Record<string, Set<string | null>> = {};
  const handler: Handler = async (_i, ctx) => {
    running[ctx.runId] = (running[ctx.runId] ?? 0) + 1;
    maxSeen[ctx.runId] = Math.max(maxSeen[ctx.runId] ?? 0, running[ctx.runId] ?? 0);
    (owners[ctx.runId] ??= new Set()).add((await env.job(ctx.runId))?.leaseOwner ?? null);
    await sleep(80);
    running[ctx.runId] = (running[ctx.runId] ?? 1) - 1;
  };
  const { registry } = registryWith(Object.fromEntries(ids.map((id) => [id, handler])));
  for (const id of ids) {
    await slowRun(env, id, 2);
    await env.enqueue(id);
  }
  await Promise.all([
    startWorker(env, registry, { workerId: 'wa', maxConcurrentRuns: 1, idleExitMs: 300 }).done,
    startWorker(env, registry, { workerId: 'wb', maxConcurrentRuns: 1, idleExitMs: 300 }).done,
  ]);
  const started = new Set<string>();
  for (const id of ids) {
    const events = await eventsOf(env.store, id);
    expect(types(events).filter((t) => t === 'RunStarted')).toHaveLength(1);
    expect(stepCounts(events).m).toBe(2);
    expect(types(events).at(-1)).toBe('RunSucceeded');
    expect(maxSeen[id]).toBe(1);
    const startedBy = events.find((e) => e.type === 'RunStarted');
    if (startedBy?.type === 'RunStarted') {
      started.add(startedBy.workerId);
      expect([...(owners[id] ?? [])]).toEqual([startedBy.workerId]);
    }
  }
  expect(started).toEqual(new Set(['wa', 'wb']));
}

export async function dr5(env: Env): Promise<void> {
  let abortedAt = 0;
  let entered = false;
  const { registry } = registryWith({
    [rid('r1')]: async (_i, ctx) => {
      entered = true;
      await untilAborted(ctx.signal);
      abortedAt = performance.now();
    },
  });
  await slowRun(env, rid('r1'));
  await slowRun(env, rid('r2'));
  await env.enqueue(rid('r1'));
  const w = startWorker(env, registry);
  await until(async () => (await env.job(rid('r1')))?.leaseOwner === 'w1');
  await until(() => entered); // executor is parked inside the step, so its early appends are done whatever the load
  const stolenAt = performance.now();
  await env.steal(rid('r1'), 'intruder');
  await until(() => abortedAt > 0);
  expect(abortedAt - stolenAt).toBeLessThanOrEqual(BEAT + SLACK_MS);
  // Appends between the steal and the next heartbeat are legal (the job lease is not the log lock); once the loss is detected none may land.
  await sleep(BEAT); // let an append already past the gate settle
  const countAtLoss = (await eventsOf(env.store, rid('r1'))).length;
  await sleep(2 * BEAT);
  const events = await eventsOf(env.store, rid('r1'));
  expect(types(events)).not.toContain('RunCancelled');
  expect(events.length).toBe(countAtLoss);
  expect(await env.job(rid('r1'))).toMatchObject({ leaseOwner: 'intruder' });
  await env.enqueue(rid('r2'));
  await until(async () => (await lastType(env, rid('r2'))) === 'RunSucceeded');
  w.ac.abort();
  await w.done;
}

export async function dr6Running(env: Env): Promise<void> {
  const { registry } = registryWith({ [rid('r1')]: (_i, ctx) => untilAborted(ctx.signal) });
  await slowRun(env, rid('r1'));
  await env.enqueue(rid('r1'));
  const w = startWorker(env, registry);
  await until(async () => (await env.job(rid('r1')))?.leaseOwner === 'w1');
  await sleep(100);
  const t0 = performance.now();
  await env.requestCancel(rid('r1'));
  await until(async () => (await lastType(env, rid('r1'))) === 'RunCancelled');
  expect(performance.now() - t0).toBeLessThanOrEqual(2 * POLL + GRACE + SLACK_MS);
  await until(async () => (await env.job(rid('r1')))?.state === 'done');
  w.ac.abort();
  await w.done;
}

export async function dr6Queued(env: Env): Promise<void> {
  const { registry, calls } = registryWith();
  await slowRun(env, rid('r1'));
  await env.enqueue(rid('r1'));
  await env.requestCancel(rid('r1'));
  await startWorker(env, registry, { idleExitMs: 200 }).done;
  expect(types(await eventsOf(env.store, rid('r1')))).toEqual(['RunCreated', 'RunCancelled']);
  expect(calls[rid('r1')]).toBeUndefined();
  expect(await env.job(rid('r1'))).toMatchObject({ state: 'done' });
}

export async function dr7(env: Env): Promise<void> {
  const { registry, calls } = registryWith();
  await slowRun(env, rid('poison'));
  await env.enqueue(rid('poison'));
  for (let i = 0; i < 3; i++) {
    expect(await env.queue.claim({ workerId: `dead${i}`, leaseMs: 150 })).toBeDefined();
    await sleep(300);
  }
  await slowRun(env, rid('healthy'));
  await env.enqueue(rid('healthy'));
  const w = startWorker(env, registry, { maxTakeovers: 2 });
  await until(async () => (await lastType(env, rid('healthy'))) === 'RunSucceeded');
  const poisoned = await eventsOf(env.store, rid('poison'));
  expect(poisoned.at(-1)).toMatchObject({ type: 'RunFailed', reason: 'crash-loop' });
  expect(calls[rid('poison')]).toBeUndefined();
  await slowRun(env, rid('late'));
  await env.enqueue(rid('late'));
  await until(async () => (await lastType(env, rid('late'))) === 'RunSucceeded');
  expect(await env.job(rid('poison'))).toMatchObject({ state: 'done' });
  w.ac.abort();
  await w.done;
}

export async function dr8(env: Env): Promise<void> {
  const COUNT = 6;
  const { registry } = registryWith({ [rid('r1')]: () => sleep(80) });
  await slowRun(env, rid('r1'), COUNT);
  await env.enqueue(rid('r1'));
  const a = startWorker(env, registry, { workerId: 'wa', leaseMs: 60_000, heartbeatMs: 20_000 });
  await until(async () => ((await env.job(rid('r1')))?.leaseOwner ?? null) === 'wa');
  await until(async () => (stepCounts(await eventsOf(env.store, rid('r1'))).m ?? 0) >= 1);
  a.ac.abort();
  await a.done;
  const mid = await eventsOf(env.store, rid('r1'));
  expect(mid.some((e) => e.type === 'StepSucceeded')).toBe(true);
  expect(types(mid).filter((t) => ['RunSucceeded', 'RunFailed', 'RunCancelled'].includes(t))).toEqual([]);
  expect(await env.job(rid('r1'))).toMatchObject({ state: 'queued', leaseOwner: null, attempts: 0 });
  const t0 = performance.now();
  await startWorker(env, registry, { workerId: 'wb', leaseMs: 60_000, heartbeatMs: 20_000, idleExitMs: 200 }).done;
  expect(performance.now() - t0).toBeLessThan(3000);
  const events = await eventsOf(env.store, rid('r1'));
  expect(stepCounts(events).m).toBe(COUNT);
  expect(events.flatMap((e) => (e.type === 'RunStarted' ? [e.attempt] : []))).toEqual([1, 2]);
  expect(types(events).at(-1)).toBe('RunSucceeded');
}

export async function dr11(env: Env): Promise<void> {
  const IDLE = 300;
  const { registry } = registryWith();
  const t0 = performance.now();
  await startWorker(env, registry, { idleExitMs: IDLE }).done;
  const idle = performance.now() - t0;
  expect(idle).toBeGreaterThanOrEqual(IDLE - 20);
  expect(idle).toBeLessThanOrEqual(IDLE + SLACK_MS);

  const busy = registryWith({ [rid('r1')]: () => sleep(700) });
  await slowRun(env, rid('r1'));
  await env.enqueue(rid('r1'));
  const t1 = performance.now();
  await startWorker(env, busy.registry, { idleExitMs: 200 }).done;
  expect(performance.now() - t1).toBeGreaterThanOrEqual(700 - 20);
  expect(await lastType(env, rid('r1'))).toBe('RunSucceeded');
}

/** Non-id sub-behaviours, registered on the env the factory builds. */
export function workerScenarios(makeEnv: () => Promise<Env>): void {
  const scenario = (name: string, fn: (env: Env) => Promise<void>) => it(name, withEnv(makeEnv, fn), TEST_TIMEOUT);

  scenario('maxConcurrentRuns 2 never runs a third run at once', async (env) => {
    let active = 0;
    let peak = 0;
    const handler: Handler = async () => {
      active++;
      peak = Math.max(peak, active);
      await sleep(150);
      active--;
    };
    const ids = ['a', 'b', 'c', 'd'].map(rid);
    const { registry } = registryWith(Object.fromEntries(ids.map((id) => [id, handler])));
    for (const id of ids) {
      await slowRun(env, id);
      await env.enqueue(id);
    }
    await startWorker(env, registry, { maxConcurrentRuns: 2, idleExitMs: 300 }).done;
    expect(peak).toBe(2);
    for (const id of ids) expect(await lastType(env, id)).toBe('RunSucceeded');
  });

  scenario('a failing claim is logged and the loop keeps polling', async (env) => {
    let failures = 2;
    const queue: WorkerQueue = {
      ...env.queue,
      claim: (o) => (failures-- > 0 ? Promise.reject(new Error('db down')) : env.queue.claim(o)),
      heartbeat: (o) => env.queue.heartbeat(o),
      release: (o) => env.queue.release(o),
      complete: (o) => env.queue.complete(o),
      cancelRequested: (id) => env.queue.cancelRequested(id),
      touchWorker: (o) => env.queue.touchWorker(o),
    };
    await slowRun(env, rid('r1'));
    await env.enqueue(rid('r1'));
    const w = startWorker(env, registryWith().registry, { queue, idleExitMs: 300 });
    await w.done;
    expect(w.logs.length).toBeGreaterThanOrEqual(2);
    expect(await lastType(env, rid('r1'))).toBe('RunSucceeded');
  });

  scenario('touchWorker on start and about every heartbeatMs', async (env) => {
    let touches = 0;
    const queue: WorkerQueue = {
      claim: (o) => env.queue.claim(o),
      heartbeat: (o) => env.queue.heartbeat(o),
      release: (o) => env.queue.release(o),
      complete: (o) => env.queue.complete(o),
      cancelRequested: (id) => env.queue.cancelRequested(id),
      touchWorker: (o) => {
        touches++;
        return env.queue.touchWorker(o);
      },
    };
    await startWorker(env, registryWith().registry, { queue, idleExitMs: 450 }).done;
    expect(touches).toBeGreaterThanOrEqual(3);
  });

  const bad: [string, Partial<RunWorkerOptions>][] = [
    ['leaseMs 0', { leaseMs: 0 }],
    ['leaseMs NaN', { leaseMs: Number.NaN }],
    ['heartbeatMs negative', { heartbeatMs: -1 }],
    ['pollMs 0', { pollMs: 0 }],
    ['heartbeatMs not below leaseMs / 2', { leaseMs: 1000, heartbeatMs: 500 }],
    ['maxTakeovers fractional', { maxTakeovers: 1.5 }],
    ['maxTakeovers negative', { maxTakeovers: -1 }],
    ['maxConcurrentRuns 0', { maxConcurrentRuns: 0 }],
    ['maxConcurrentRuns fractional', { maxConcurrentRuns: 1.5 }],
    ['idleExitMs negative', { idleExitMs: -1 }],
  ];
  for (const [name, o] of bad) {
    scenario(`option validation rejects with WorkerOptionsError: ${name}`, async (env) => {
      const ac = new AbortController();
      ac.abort();
      const p = runWorkerWith(env.queue, { store: env.store, registry: createBuiltins(), signal: ac.signal, ...o });
      await expect(p).rejects.toBeInstanceOf(WorkerOptionsError);
      await expect(p).rejects.toMatchObject({ code: 'E_WORKER_OPTIONS' });
    });
  }

  scenario('a signal already aborted at start resolves without claiming', async (env) => {
    let claims = 0;
    const queue: WorkerQueue = { ...env.queue, claim: (o) => (claims++, env.queue.claim(o)) };
    await slowRun(env, rid('r1'));
    await env.enqueue(rid('r1'));
    const ac = new AbortController();
    ac.abort();
    await runWorkerWith(queue, { store: env.store, registry: createBuiltins(), signal: ac.signal });
    expect(claims).toBe(0);
    expect(await env.job(rid('r1'))).toMatchObject({ state: 'queued' });
  });

  scenario('stop with two runs in flight releases both', async (env) => {
    const stall: Handler = (_i, ctx) => untilAborted(ctx.signal);
    const { registry, calls } = registryWith({ [rid('a')]: stall, [rid('b')]: stall });
    for (const id of [rid('a'), rid('b')]) {
      await slowRun(env, id);
      await env.enqueue(id);
    }
    const w = startWorker(env, registry, { leaseMs: 60_000, heartbeatMs: 20_000 });
    await until(() => (calls[rid('a')] ?? 0) > 0 && (calls[rid('b')] ?? 0) > 0);
    w.ac.abort();
    await w.done;
    for (const id of [rid('a'), rid('b')]) {
      expect(await env.job(id)).toMatchObject({ state: 'queued', leaseOwner: null, attempts: 0 });
      expect(types(await eventsOf(env.store, id))).not.toContain('RunCancelled');
    }
  });
}

export { withEnv, TEST_TIMEOUT };
