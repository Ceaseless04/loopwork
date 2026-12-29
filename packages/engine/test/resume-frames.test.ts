import { MemoryStore, type LoopworkEvent, type NewEvent } from '@loopwork/eventlog';
import { flow, type Flow, type Frame, type JsonValue } from '@loopwork/graph';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBuiltins, executeRun, type NodeRegistry, type RunOutcome } from '../src/index.js';
import { eventsOf, foreachFrame, frameFlow, frameKeys, loopFrame, nestedFlow, nestedRegistry, prefixStore, resumeFrom, retryFrame, startRun } from './helpers.js';

const any = {};
const FLUSH = { maxEvents: 1, maxMs: 1 };
const tick = (): Promise<void> => new Promise<void>((resolve) => setImmediate(resolve)); // setImmediate is not faked below

/** Real macrotask yields until `cond` holds; a hang fails fast instead of waiting for the test timeout. */
async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !cond(); i++) await tick();
  expect(cond()).toBe(true);
}

const withBudget = (frame: Frame, maxDurationMs: number): Frame => ({ ...frame, budgets: { ...frame.budgets, maxDurationMs } });

/** Runs `wf` to completion on a fresh store and returns its log without the terminal event. */
async function referenceLog(wf: Flow, registry: NodeRegistry): Promise<LoopworkEvent[]> {
  const store = new MemoryStore();
  const { expectedSeq } = await startRun(store, 'r', wf);
  expect(await executeRun({ runId: 'r', store, registry, signal: new AbortController().signal, workerId: 'ref', expectedSeq, flush: FLUSH })).toEqual({ status: 'succeeded' });
  return (await eventsOf(store, 'r')).slice(0, -1);
}

/** The count of events of `type` for the frame instance (`node`, `itemId`). */
const frameEvents = (events: LoopworkEvent[], type: LoopworkEvent['type'], node: string, itemId: string): number =>
  events.filter((e) => e.type === type && 'node' in e && e.node === node && 'itemId' in e && e.itemId === itemId).length;

/** Resumes a run of `wf` whose log is RunCreated, RunStarted, then `evs`. */
async function resumeLogged(wf: Flow, evs: NewEvent[]) {
  const registry = createBuiltins();
  registry.predicate('always', async () => true);
  const store = new MemoryStore();
  const { expectedSeq } = await startRun(store, 'r', wf);
  const logged: NewEvent[] = [{ type: 'RunStarted', workerId: 'x', attempt: 1 }, ...evs];
  await store.append('r', logged, { expectedSeq });
  return executeRun({ runId: 'r', store, registry, signal: new AbortController().signal, workerId: 'w', expectedSeq: expectedSeq + logged.length, flush: FLUSH });
}

describe('resume: frames', () => {
  it('EC-15: a log with a breached frame instance is not resumable: failed budget naming the frame', async () => {
    const wf = frameFlow(loopFrame({ frame: 'while', condition: 'always', maxIterations: 2, fn: 'increment', fnParams: { by: 1 } as JsonValue }));
    const registry = createBuiltins();
    registry.predicate('always', async () => true);
    const store = new MemoryStore();
    const { expectedSeq } = await startRun(store, 'r', wf);
    const ref = await executeRun({ runId: 'r', store, registry, signal: new AbortController().signal, workerId: 'ref', expectedSeq, flush: { maxEvents: 1, maxMs: 1 } });
    expect(ref).toMatchObject({ status: 'failed', reason: 'budget', node: 'F' });
    const all = await eventsOf(store, 'r');
    const at = all.findIndex((e) => e.type === 'BudgetExceeded');
    expect(all[at + 1]?.type).toBe('RunFailed');
    const cut = all.slice(0, at + 1); // up to and including BudgetExceeded, RunFailed dropped

    const { outcome, events } = await resumeFrom(cut, cut.length, wf, registry, { flush: { maxEvents: 1, maxMs: 1 } });

    expect(outcome).toMatchObject({ status: 'failed', reason: 'budget', node: 'F' });
    expect(outcome.status === 'failed' && outcome.message).toContain('not resumable');
    expect(events.slice(cut.length).map((e) => e.type)).toEqual(['RunStarted', 'RunFailed']); // RunStarted precedes the failure, nothing else is logged
    expect(events.at(-1)).toMatchObject({ type: 'RunFailed', reason: 'budget', node: 'F', message: expect.stringContaining('not resumable') });
  });

  it('EC-15: only the second of two instances of a frame is breached: still not resumable', async () => {
    const wf = frameFlow(loopFrame({ frame: 'while', condition: 'always', maxIterations: 2 }), 2);
    const outcome = await resumeLogged(wf, [
      { type: 'ItemEmitted', node: 'src', itemId: 'src.out#0', value: 0 },
      { type: 'ItemEmitted', node: 'src', itemId: 'src.out#1', value: 1 },
      { type: 'FrameEntered', node: 'F', itemId: 'src.out#0', frame: 'while' },
      { type: 'FrameEntered', node: 'F', itemId: 'src.out#1', frame: 'while' },
      { type: 'BudgetExceeded', node: 'F', itemId: 'src.out#1', budget: 'iterations', limit: 2, used: 2 },
    ]);

    expect(outcome).toMatchObject({ status: 'failed', reason: 'budget', node: 'F', message: expect.stringContaining('not resumable') });
  });

  it('EC-15: only the second of two frames is breached: still not resumable, naming that frame', async () => {
    const fr = loopFrame({ frame: 'while', condition: 'always', maxIterations: 2 });
    const wf = flow('f', 'F')
      .source('src', { fn: 'range', params: { count: 1 }, out: any })
      .frame('G', fr)
      .frame('F', fr)
      .sink('snk', { fn: 'discard', in: any })
      .edge('src.out', 'G.in')
      .edge('G.out', 'F.in')
      .edge('F.out', 'snk.in')
      .build();
    const outcome = await resumeLogged(wf, [
      { type: 'ItemEmitted', node: 'src', itemId: 'src.out#0', value: 0 },
      { type: 'FrameEntered', node: 'G', itemId: 'src.out#0', frame: 'while' },
      { type: 'FrameEntered', node: 'F', itemId: 'src.out#0', frame: 'while' },
      { type: 'BudgetExceeded', node: 'F', itemId: 'src.out#0', budget: 'iterations', limit: 2, used: 2 },
    ]);

    expect(outcome).toMatchObject({ status: 'failed', reason: 'budget', node: 'F', message: expect.stringContaining('not resumable') });
  });
});

describe('resume: frame replay', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('EC-15: resume after IterationStarted(2) of the while continues at iteration 2 without re-logging iterations 1 or 2', async () => {
    const wf = nestedFlow(3);
    const registry = nestedRegistry();
    const reference = await referenceLog(wf, registry);
    const at = reference.findIndex((e) => e.type === 'IterationStarted' && e.node === 'F.b.b' && e.iteration === 2);
    expect(at).toBeGreaterThan(0);
    const inst = (reference[at] as Extract<LoopworkEvent, { type: 'IterationStarted' }>).itemId;

    const { outcome, events } = await resumeFrom(reference, at + 1, wf, registry, { flush: FLUSH });

    expect(outcome).toEqual({ status: 'succeeded' });
    for (const iteration of [1, 2]) {
      const n = events.filter((e) => e.type === 'IterationStarted' && e.node === 'F.b.b' && e.itemId === inst && e.iteration === iteration).length;
      expect(n, `IterationStarted(${iteration}) of ${inst}`).toBe(1);
    }
    expect(frameKeys(events), 'every frame event exactly once').toEqual(frameKeys(reference));
  });

  it('EC-15: resume between FrameExited and delivery of its outputs delivers them once, logs no second FrameExited, and the sink sees each value once', async () => {
    const wf = nestedFlow(3);
    const registry = nestedRegistry();
    const reference = await referenceLog(wf, registry);
    const at = reference.findIndex((e) => e.type === 'FrameExited' && e.node === 'F.b.b');
    const exit = reference[at] as Extract<LoopworkEvent, { type: 'FrameExited' }>;
    expect(exit.outputs).toHaveLength(1);

    const { outcome, events } = await resumeFrom(reference, at + 1, wf, registry, { flush: FLUSH });

    expect(outcome).toEqual({ status: 'succeeded' });
    expect(frameEvents(events, 'FrameExited', 'F.b.b', exit.itemId)).toBe(1);
    expect(frameKeys(events), 'every frame event exactly once').toEqual(frameKeys(reference));
    const sinkIds = (log: LoopworkEvent[]) => log.flatMap((e) => (e.type === 'StepSucceeded' && e.node === 'snk' ? [e.itemId] : [])).sort();
    expect(sinkIds(events)).toEqual(sinkIds(reference)); // each sink item committed exactly once, none lost
    expect(sinkIds(events)).toHaveLength(3);
  });

  it('EC-15: an already exited until instance is not re-entered and sends its logged final state on out', async () => {
    const wf = flow('f', 'F')
      .source('src', { fn: 'range', params: { count: 2 }, out: any })
      .frame('F', loopFrame({ frame: 'until', condition: 'atLeast3', maxIterations: 10, fn: 'increment', fnParams: { by: 1 } }))
      .sink('snk', { fn: 'rec', in: any })
      .edge('src.out', 'F.in')
      .edge('F.out', 'snk.in')
      .build();
    let seen: JsonValue[] = [];
    const registry = nestedRegistry();
    registry.predicate('atLeast3', async (s) => typeof s === 'number' && s >= 3);
    registry.sink('rec', async (item) => void seen.push(item));
    const reference = await referenceLog(wf, registry);
    const at = reference.findIndex((e) => e.type === 'FrameExited' && e.node === 'F');
    const inst = (reference[at] as Extract<LoopworkEvent, { type: 'FrameExited' }>).itemId;
    seen = [];

    const { outcome, events } = await resumeFrom(reference, at + 1, wf, registry, { flush: FLUSH });
    const after = events.slice(at + 1);

    expect(outcome).toEqual({ status: 'succeeded' });
    expect(after.filter((e) => 'itemId' in e && e.itemId.startsWith(inst) && ['FrameEntered', 'IterationStarted', 'IterationEnded', 'FrameExited', 'StepStarted'].includes(e.type) && (e.type !== 'StepStarted' || e.node.startsWith('F')))).toEqual([]);
    expect(seen).toEqual([3, 3]); // both final states reach the sink once, the exited instance's from the log
    expect(frameKeys(events), 'every frame event exactly once').toEqual(frameKeys(reference));
  });

  it('EC-15: the time budget resumes from the logged elapsedMs', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    let naps = 0;
    const registry = createBuiltins();
    registry.predicate('always', async () => true);
    registry.map('nap', (item, ctx) =>
      new Promise((resolve, reject) => {
        naps++;
        const timer = setTimeout(() => resolve(item), 400);
        ctx.signal.addEventListener('abort', () => (clearTimeout(timer), reject(ctx.signal.reason)), { once: true });
      }),
    );
    const wf = frameFlow(loopFrame({ frame: 'while', condition: 'always', maxIterations: 100, maxDurationMs: 1000, fn: 'nap' }));

    // reference: stop the run once iteration 2 has started (iteration 1 logged elapsedMs ~400)
    const refStore = new MemoryStore();
    const { expectedSeq } = await startRun(refStore, 'r', wf);
    const ref = new AbortController();
    void executeRun({ runId: 'r', store: refStore, registry, signal: ref.signal, workerId: 'ref', expectedSeq, flush: FLUSH });
    await until(() => naps === 1);
    await vi.advanceTimersByTimeAsync(400);
    await until(() => naps === 2);
    for (let i = 0; i < 5; i++) await tick();
    ref.abort();
    const log = await eventsOf(refStore, 'r');
    const cut = log.findIndex((e) => e.type === 'IterationStarted' && e.iteration === 2) + 1;
    const logged = log.find((e) => e.type === 'IterationEnded');
    expect(logged?.type === 'IterationEnded' && logged.elapsedMs).toBeGreaterThanOrEqual(400);

    naps = 0;
    const store = await prefixStore(log, cut, wf);
    const ac = new AbortController();
    let outcome: RunOutcome | undefined;
    void executeRun({ runId: 'r', store, registry, signal: ac.signal, workerId: 'resume', expectedSeq: cut, flush: FLUSH }).then((o) => (outcome = o));
    try {
      await until(() => naps === 1); // iteration 1 is replayed, iteration 2 naps
      await vi.advanceTimersByTimeAsync(400);
      await until(() => naps === 2); // iteration 3 started at +400ms; the budget that remains is 600ms
      await vi.advanceTimersByTimeAsync(199);
      await tick();
      expect(outcome).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1); // 1000ms in total with the logged 400, not 1000ms after the resume
      await until(() => outcome !== undefined);
    } finally {
      ac.abort();
    }

    expect(outcome).toMatchObject({ status: 'failed', reason: 'budget', node: 'F' });
    const breach = (await eventsOf(store, 'r')).find((e) => e.type === 'BudgetExceeded');
    expect(breach).toMatchObject({ node: 'F', budget: 'time', limit: 1000 });
    expect(breach?.type === 'BudgetExceeded' && breach.used).toBeGreaterThanOrEqual(1000);
  });

  it('EC-15: an exited foreach instance arms no time budget timer when its outputs are redelivered after a resume', async () => {
    // the whole foreach is logged exited and committed, the sink has done nothing: resumed, the outputs wait on a blocked sink
    const wf = flow('f', 'F')
      .source('src', { fn: 'range', params: { count: 8 }, out: any })
      .frame('F', withBudget(foreachFrame({ concurrency: 2 }), 1000))
      .sink('snk', { fn: 'gate', in: any })
      .edge('src.out', 'F.in')
      .edge('F.out', 'snk.in')
      .build();
    const open = createBuiltins();
    open.sink('gate', async () => undefined);
    const full = await referenceLog(wf, open);
    const log = full.filter((e) => !('node' in e) || e.node !== 'snk');
    expect(log.filter((e) => e.type === 'FrameExited' && e.node === 'F')).toHaveLength(8);

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const blocked = createBuiltins();
    blocked.sink('gate', () => new Promise<void>(() => undefined));
    const store = await prefixStore(log, log.length, wf);
    const ac = new AbortController();
    let outcome: RunOutcome | undefined;
    void executeRun({ runId: 'r', store, registry: blocked, signal: ac.signal, workerId: 'resume', expectedSeq: log.length, channelCapacity: 1, flush: FLUSH }).then((o) => (outcome = o));
    try {
      for (let i = 0; i < 20; i++) await tick();
      await vi.advanceTimersByTimeAsync(2000);
      for (let i = 0; i < 5; i++) await tick();
      expect((await eventsOf(store, 'r')).filter((e) => e.type === 'BudgetExceeded')).toEqual([]);
      expect(outcome).toBeUndefined();
    } finally {
      ac.abort();
    }
  });

  it('EC-15: a retry instance logged retries-exhausted (emit-error) resumes exhausted: the error is delivered once with the logged message', async () => {
    let calls = 0;
    let errors: JsonValue[] = [];
    const registry = createBuiltins();
    registry.map('failAtOne', async (item) => {
      if (item === 1) throw new Error(`boom #${++calls}`); // a re-run would produce a different message
      return item;
    });
    registry.sink('rec', async (item) => void errors.push(item));
    const retry = retryFrame({ maxAttempts: 1, backoff: { kind: 'fixed', baseMs: 0 }, onExhausted: 'emit-error', nodes: { b: { kind: 'map', fn: 'failAtOne', in: any, out: any } } });
    const wf = flow('f', 'F')
      .source('src', { fn: 'range', params: { count: 3 }, out: any })
      .frame('F', retry)
      .sink('snk', { fn: 'discard', in: any })
      .sink('errSnk', { fn: 'rec', in: any })
      .edge('src.out', 'F.in')
      .edge('F.out', 'snk.in')
      .edge('F.error', 'errSnk.in')
      .build();
    const reference = await referenceLog(wf, registry);
    expect(errors).toEqual([{ message: 'boom #1', item: 1 }]);
    const at = reference.findIndex((e) => e.type === 'FrameExited' && e.node === 'F' && e.reason === 'retries-exhausted');
    errors = [];

    const { outcome, events } = await resumeFrom(reference, at + 1, wf, registry, { flush: FLUSH });

    expect(outcome).toEqual({ status: 'succeeded' });
    expect(events.filter((e) => e.type === 'FrameExited' && e.reason === 'retries-exhausted')).toHaveLength(1);
    expect(errors).toEqual([{ message: 'boom #1', item: 1 }]);
    expect(frameKeys(events), 'every frame event exactly once').toEqual(frameKeys(reference));
  });

  it('EC-15: a retry failure marked willRetry waits the full backoff before resuming the next attempt', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const registry = createBuiltins();
    registry.map('resumeFlaky', async (item, ctx) => {
      if (ctx.attempt === 1) throw new Error('first attempt');
      return item;
    });
    const wf = frameFlow(retryFrame({
      maxAttempts: 3,
      backoff: { kind: 'fixed', baseMs: 1000 },
      nodes: { b: { kind: 'map', fn: 'resumeFlaky', in: any, out: any } },
    }));
    const store = new MemoryStore();
    const { expectedSeq } = await startRun(store, 'r', wf);
    const logged: NewEvent[] = [
      { type: 'RunStarted', workerId: 'old', attempt: 1 },
      { type: 'ItemEmitted', node: 'src', itemId: 'src.out#0', value: 0 },
      { type: 'FrameEntered', node: 'F', itemId: 'src.out#0', frame: 'retry' },
      { type: 'IterationStarted', node: 'F', itemId: 'src.out#0', iteration: 1 },
      { type: 'StepStarted', node: 'F.b', itemId: 'src.out#0', attempt: 1 },
      { type: 'StepFailed', node: 'F.b', itemId: 'src.out#0', attempt: 1, error: { name: 'Error', message: 'first attempt' }, willRetry: true },
    ];
    const { lastSeq } = await store.append('r', logged, { expectedSeq });
    const run = executeRun({ runId: 'r', store, registry, signal: new AbortController().signal, workerId: 'resume', expectedSeq: lastSeq, flush: FLUSH });
    await tick();
    expect((await eventsOf(store, 'r')).filter((e) => e.type === 'StepStarted' && e.node === 'F.b')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(999);
    await tick();
    expect((await eventsOf(store, 'r')).filter((e) => e.type === 'StepStarted' && e.node === 'F.b')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(run).resolves.toEqual({ status: 'succeeded' });
    const events = await eventsOf(store, 'r');
    expect(events.filter((e) => e.type === 'StepStarted' && e.node === 'F.b').map((e) => e.type === 'StepStarted' && e.attempt), 'the resumed retry uses the next attempt').toEqual([1, 2]);
  });

  it.each(['fail-run', 'emit-error'] as const)('EC-15: an interrupted step at maxAttempts is synthesized and exhausted (%s)', async (onExhausted) => {
    const registry = createBuiltins();
    const seen: JsonValue[] = [];
    registry.sink('rec', async (item) => void seen.push(item));
    const wf = flow('f', 'F')
      .source('src', { fn: 'range', params: { count: 1 }, out: any })
      .frame('F', retryFrame({
        maxAttempts: 2,
        backoff: { kind: 'fixed', baseMs: 0 },
        onExhausted,
        nodes: { b: { kind: 'map', fn: 'identity', in: any, out: any } },
      }))
      .sink('snk', { fn: 'discard', in: any })
      .sink('err', { fn: 'rec', in: any })
      .edge('src.out', 'F.in')
      .edge('F.out', 'snk.in')
      .edge('F.error', 'err.in')
      .build();
    const store = new MemoryStore();
    const { expectedSeq } = await startRun(store, 'r', wf);
    const logged: NewEvent[] = [
      { type: 'RunStarted', workerId: 'old', attempt: 1 },
      { type: 'ItemEmitted', node: 'src', itemId: 'src.out#0', value: 0 },
      { type: 'FrameEntered', node: 'F', itemId: 'src.out#0', frame: 'retry' },
      { type: 'IterationStarted', node: 'F', itemId: 'src.out#0', iteration: 1 },
      { type: 'StepStarted', node: 'F.b', itemId: 'src.out#0', attempt: 2 },
    ];
    const { lastSeq } = await store.append('r', logged, { expectedSeq });
    const outcome = await executeRun({ runId: 'r', store, registry, signal: new AbortController().signal, workerId: 'resume', expectedSeq: lastSeq, flush: FLUSH });
    const events = await eventsOf(store, 'r');
    expect(events.filter((e) => e.type === 'StepFailed'), 'an interrupted max-attempt step is recorded as terminal').toEqual([
      expect.objectContaining({ node: 'F.b', attempt: 2, willRetry: false, error: expect.objectContaining({ name: 'InterruptedError' }) }),
    ]);
    if (onExhausted === 'fail-run') {
      expect(outcome, 'fail-run exhaustion ends the resumed run').toMatchObject({ status: 'failed', reason: 'step' });
    } else {
      expect(outcome, 'emit-error exhaustion continues the resumed run').toEqual({ status: 'succeeded' });
      expect(events.filter((e) => e.type === 'FrameExited' && e.reason === 'retries-exhausted')).toHaveLength(1);
      expect(seen).toHaveLength(1);
    }
  });

  it('EC-15: the backoff wait after a logged willRetry failure holds no permit: an independent step with maxInFlight 1 proceeds', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const registry = createBuiltins();
    const other: JsonValue[] = [];
    registry.map('resumeFlaky', async (item, ctx) => {
      if (ctx.attempt === 1) throw new Error('first attempt');
      return item;
    });
    registry.sink('rec', async (item) => void other.push(item));
    const wf = flow('f', 'F')
      .source('src', { fn: 'range', params: { count: 1 }, out: any })
      .source('side', { fn: 'range', params: { count: 1 }, out: any })
      .frame('F', retryFrame({ maxAttempts: 3, backoff: { kind: 'fixed', baseMs: 1000 }, nodes: { b: { kind: 'map', fn: 'resumeFlaky', in: any, out: any } } }))
      .sink('snk', { fn: 'discard', in: any })
      .sink('sideSnk', { fn: 'rec', in: any })
      .edge('src.out', 'F.in')
      .edge('F.out', 'snk.in')
      .edge('side.out', 'sideSnk.in')
      .build();
    const store = new MemoryStore();
    const { expectedSeq } = await startRun(store, 'r', wf);
    const { lastSeq } = await store.append(
      'r',
      [
        { type: 'RunStarted', workerId: 'old', attempt: 1 },
        { type: 'ItemEmitted', node: 'src', itemId: 'src.out#0', value: 0 },
        { type: 'FrameEntered', node: 'F', itemId: 'src.out#0', frame: 'retry' },
        { type: 'IterationStarted', node: 'F', itemId: 'src.out#0', iteration: 1 },
        { type: 'StepStarted', node: 'F.b', itemId: 'src.out#0', attempt: 1 },
        { type: 'StepFailed', node: 'F.b', itemId: 'src.out#0', attempt: 1, error: { name: 'Error', message: 'first attempt' }, willRetry: true },
      ],
      { expectedSeq },
    );
    const run = executeRun({ runId: 'r', store, registry, signal: new AbortController().signal, workerId: 'resume', expectedSeq: lastSeq, flush: FLUSH, maxInFlight: 1 });
    await until(() => other.length === 1); // the side branch ran while the retry waits
    await vi.advanceTimersByTimeAsync(1000);
    await expect(run).resolves.toEqual({ status: 'succeeded' });
  });

  it('EC-15: under emit-error a step whose terminal StepFailed is logged is not re-run', async () => {
    let runs = 0;
    const errors: JsonValue[] = [];
    const registry = createBuiltins();
    registry.map('counted', async (item) => {
      runs++;
      return item;
    });
    registry.sink('rec', async (item) => void errors.push(item));
    const wf = flow('f', 'F')
      .source('src', { fn: 'range', params: { count: 1 }, out: any })
      .frame('F', retryFrame({ maxAttempts: 2, backoff: { kind: 'fixed', baseMs: 0 }, onExhausted: 'emit-error', nodes: { b: { kind: 'map', fn: 'counted', in: any, out: any } } }))
      .sink('snk', { fn: 'discard', in: any })
      .sink('err', { fn: 'rec', in: any })
      .edge('src.out', 'F.in')
      .edge('F.out', 'snk.in')
      .edge('F.error', 'err.in')
      .build();
    const store = new MemoryStore();
    const { expectedSeq } = await startRun(store, 'r', wf);
    const { lastSeq } = await store.append(
      'r',
      [
        { type: 'RunStarted', workerId: 'old', attempt: 1 },
        { type: 'ItemEmitted', node: 'src', itemId: 'src.out#0', value: 0 },
        { type: 'FrameEntered', node: 'F', itemId: 'src.out#0', frame: 'retry' },
        { type: 'IterationStarted', node: 'F', itemId: 'src.out#0', iteration: 1 },
        { type: 'StepStarted', node: 'F.b', itemId: 'src.out#0', attempt: 2 },
        { type: 'StepFailed', node: 'F.b', itemId: 'src.out#0', attempt: 2, error: { name: 'Error', message: 'logged boom' }, willRetry: false },
      ],
      { expectedSeq },
    );
    const outcome = await executeRun({ runId: 'r', store, registry, signal: new AbortController().signal, workerId: 'resume', expectedSeq: lastSeq, flush: FLUSH });
    const after = (await eventsOf(store, 'r')).slice(lastSeq);

    expect(outcome).toEqual({ status: 'succeeded' });
    expect(runs).toBe(0);
    expect(after.filter((e) => (e.type === 'StepStarted' || e.type === 'StepFailed') && e.node === 'F.b')).toEqual([]);
    expect(errors).toEqual([{ message: 'logged boom', item: 0 }]);
  });

  it('EC-15: under fail-run a terminally failed step restarts at attempt 1 and its success commits', async () => {
    const registry = createBuiltins();
    const wf = frameFlow(retryFrame({ maxAttempts: 2, backoff: { kind: 'fixed', baseMs: 0 } }));
    const store = new MemoryStore();
    const { expectedSeq } = await startRun(store, 'r', wf);
    const { lastSeq } = await store.append(
      'r',
      [
        { type: 'RunStarted', workerId: 'old', attempt: 1 },
        { type: 'ItemEmitted', node: 'src', itemId: 'src.out#0', value: 0 },
        { type: 'FrameEntered', node: 'F', itemId: 'src.out#0', frame: 'retry' },
        { type: 'IterationStarted', node: 'F', itemId: 'src.out#0', iteration: 1 },
        { type: 'StepStarted', node: 'F.b', itemId: 'src.out#0', attempt: 2 },
        { type: 'StepFailed', node: 'F.b', itemId: 'src.out#0', attempt: 2, error: { name: 'Error', message: 'boom' }, willRetry: false },
      ],
      { expectedSeq },
    );
    const outcome = await executeRun({ runId: 'r', store, registry, signal: new AbortController().signal, workerId: 'resume', expectedSeq: lastSeq, flush: FLUSH });
    const after = (await eventsOf(store, 'r')).slice(lastSeq);

    expect(outcome).toEqual({ status: 'succeeded' });
    expect(after.filter((e) => e.type === 'StepStarted' && e.node === 'F.b').map((e) => e.type === 'StepStarted' && e.attempt)).toEqual([1]);
    expect(after.filter((e) => e.type === 'StepSucceeded' && e.node === 'F.b')).toHaveLength(1);
  });
});
