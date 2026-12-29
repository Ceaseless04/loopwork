import { MemoryStore, type LoopworkEvent, type NewEvent } from '@loopwork/eventlog';
import { flow, type Flow, type Frame, type JsonValue } from '@loopwork/graph';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBuiltins, executeRun, type NodeRegistry, type RunOutcome } from '../src/index.js';
import { eventsOf, foreachFrame, frameFlow, loopFrame, nestedRegistry, prefixStore, retryFrame, startRun } from './helpers.js';

const any = {};
const FLUSH = { maxEvents: 1, maxMs: 1 };
const tick = (): Promise<void> => new Promise<void>((resolve) => setImmediate(resolve)); // setImmediate is not faked below
const withBudget = (frame: Frame, maxDurationMs: number): Frame => ({ ...frame, budgets: { ...frame.budgets, maxDurationMs } });

async function referenceLog(wf: Flow, registry: NodeRegistry): Promise<LoopworkEvent[]> {
  const store = new MemoryStore();
  const { expectedSeq } = await startRun(store, 'r', wf);
  expect(await executeRun({ runId: 'r', store, registry, signal: new AbortController().signal, workerId: 'ref', expectedSeq, flush: FLUSH })).toEqual({ status: 'succeeded' });
  return (await eventsOf(store, 'r')).slice(0, -1);
}

describe('resume: frame replay gaps', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(['while', 'until'] as const)('EC-15: an exited %s instance arms no time budget timer and never calls its predicate or body when its output is redelivered', async (kind) => {
    const wf = flow('f', 'F')
      .source('src', { fn: 'range', params: { count: 2 }, out: any })
      .frame('F', withBudget(loopFrame({ frame: kind, condition: kind === 'while' ? 'below3' : 'atLeast3', maxIterations: 10, fn: 'increment', fnParams: { by: 1 } }), 1000))
      .sink('snk', { fn: 'gate', in: any })
      .edge('src.out', 'F.in')
      .edge('F.out', 'snk.in')
      .build();
    let predicateCalls = 0;
    const base = nestedRegistry();
    base.predicate('atLeast3', async (s) => typeof s === 'number' && s >= 3);
    base.sink('gate', async () => undefined);
    const log = (await referenceLog(wf, base)).filter((e) => !('node' in e) || e.node !== 'snk');
    expect(log.filter((e) => e.type === 'FrameExited' && e.node === 'F')).toHaveLength(2);

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const blocked = createBuiltins();
    blocked.predicate('below3', async () => (predicateCalls++, true));
    blocked.predicate('atLeast3', async () => (predicateCalls++, true));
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
      expect(predicateCalls).toBe(0);
      expect(outcome).toBeUndefined();
    } finally {
      ac.abort();
    }
  });

  it.each(['foreach', 'retry'] as const)('EC-15: a resumed %s instance keeps the logged elapsedMs of its IterationEnded in its time budget', async (kind) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const registry = createBuiltins();
    registry.map('hang', () => new Promise<never>(() => undefined));
    const body = { b: { kind: 'map' as const, fn: 'hang', in: any, out: any } };
    const wf = frameFlow(withBudget(kind === 'foreach' ? foreachFrame({ concurrency: 1, nodes: body }) : retryFrame({ maxAttempts: 1, backoff: { kind: 'fixed', baseMs: 0 }, nodes: body }), 1000));
    const store = new MemoryStore();
    const { expectedSeq } = await startRun(store, 'r', wf);
    // crashed after IterationEnded (900ms spent) but before FrameExited: the body is re-run, 100ms of budget remain
    const logged: NewEvent[] = [
      { type: 'RunStarted', workerId: 'old', attempt: 1 },
      { type: 'ItemEmitted', node: 'src', itemId: 'src.out#0', value: 0 },
      { type: 'FrameEntered', node: 'F', itemId: 'src.out#0', frame: kind },
      { type: 'IterationStarted', node: 'F', itemId: 'src.out#0', iteration: 1 },
      { type: 'IterationEnded', node: 'F', itemId: 'src.out#0', iteration: 1, elapsedMs: 900 },
    ];
    const { lastSeq } = await store.append('r', logged, { expectedSeq });
    const ac = new AbortController();
    void executeRun({ runId: 'r', store, registry, signal: ac.signal, workerId: 'resume', expectedSeq: lastSeq, flush: FLUSH });
    const breaches = async () => (await eventsOf(store, 'r')).filter((e) => e.type === 'BudgetExceeded');
    try {
      for (let i = 0; i < 10; i++) await tick();
      await vi.advanceTimersByTimeAsync(99);
      await tick();
      expect(await breaches()).toEqual([]);
      await vi.advanceTimersByTimeAsync(1); // 900 logged + 100 = 1000
      await vi.advanceTimersByTimeAsync(10); // lets the faked flush timer write the breach
      for (let i = 0; i < 10; i++) await tick();
    } finally {
      ac.abort();
    }
    expect(await breaches()).toEqual([expect.objectContaining({ node: 'F', budget: 'time', limit: 1000 })]);
  });

  it('EC-15: a resumed exhausted retry keeps the logged error message even when the replayed body would pick another first', async () => {
    const registry = createBuiltins();
    registry.map('twice', async (item) => [item, item]);
    registry.map('never', async () => {
      throw new Error('must not run');
    });
    const errors: JsonValue[] = [];
    registry.sink('rec', async (item) => void errors.push(item));
    const wf = flow('f', 'F')
      .source('src', { fn: 'range', params: { count: 1 }, out: any })
      .frame('F', retryFrame({
        maxAttempts: 1,
        backoff: { kind: 'fixed', baseMs: 0 },
        onExhausted: 'emit-error',
        nodes: { b: { kind: 'map', fn: 'twice', in: any, out: any }, c: { kind: 'map', fn: 'never', in: any, out: any } },
        edges: [{ from: { node: 'b', port: 'out' }, to: { node: 'c', port: 'in' } }],
        exit: 'c',
      }))
      .sink('snk', { fn: 'discard', in: any })
      .sink('errSnk', { fn: 'rec', in: any })
      .edge('src.out', 'F.in')
      .edge('F.out', 'snk.in')
      .edge('F.error', 'errSnk.in')
      .build();
    const store = new MemoryStore();
    const { expectedSeq } = await startRun(store, 'r', wf);
    const i0 = 'src.out#0>F.b.out#0';
    const i1 = 'src.out#0>F.b.out#1';
    const fail = (itemId: string, message: string): NewEvent[] => [
      { type: 'StepStarted', node: 'F.c', itemId, attempt: 1 },
      { type: 'StepFailed', node: 'F.c', itemId, attempt: 1, error: { name: 'Error', message }, willRetry: false },
    ];
    // item #1 failed first in the original run, so its message won; replay meets item #0 first
    const logged: NewEvent[] = [
      { type: 'RunStarted', workerId: 'old', attempt: 1 },
      { type: 'ItemEmitted', node: 'src', itemId: 'src.out#0', value: 0 },
      { type: 'FrameEntered', node: 'F', itemId: 'src.out#0', frame: 'retry' },
      { type: 'IterationStarted', node: 'F', itemId: 'src.out#0', iteration: 1 },
      { type: 'StepStarted', node: 'F.b', itemId: 'src.out#0', attempt: 1 },
      { type: 'StepSucceeded', node: 'F.b', itemId: 'src.out#0', outputs: [{ port: 'out', itemId: i0, value: 0 }, { port: 'out', itemId: i1, value: 0 }] },
      ...fail(i1, 'second'),
      ...fail(i0, 'first'),
      { type: 'IterationEnded', node: 'F', itemId: 'src.out#0', iteration: 1, elapsedMs: 1 },
      { type: 'FrameExited', node: 'F', itemId: 'src.out#0', reason: 'retries-exhausted', outputs: [{ port: 'error', itemId: 'src.out#0>F.error#0', value: { message: 'second', item: 0 } }] },
    ];
    const { lastSeq } = await store.append('r', logged, { expectedSeq });
    const outcome = await executeRun({ runId: 'r', store, registry, signal: new AbortController().signal, workerId: 'resume', expectedSeq: lastSeq, flush: FLUSH });
    expect(outcome).toEqual({ status: 'succeeded' });
    expect(errors).toEqual([{ message: 'second', item: 0 }]);
  });
});
