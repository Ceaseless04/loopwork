import { MemoryStore, SeqConflictError, type NewEvent } from '@loopwork/eventlog';
import { createBuiltins, executeRun } from '@loopwork/engine';
import { describe, expect, it } from 'vitest';
import { eventsOf, pipelineFlow, startRun, stepCounts } from '../../engine/test/helpers.js';
import { createGate } from '../src/gate.js';

const TERMINAL = ['RunSucceeded', 'RunFailed', 'RunCancelled'];
const COUNT = 3;
const untilAborted = (signal: AbortSignal): Promise<void> => new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
const until = async (cond: () => boolean): Promise<void> => {
  for (let i = 0; i < 400 && !cond(); i++) await new Promise<void>((resolve) => setTimeout(resolve, 5));
  expect(cond()).toBe(true);
};

/** Counts the append calls that reach the inner store. */
class CountingStore extends MemoryStore {
  appends = 0;
  override async append(runId: string, events: NewEvent[], opts: { expectedSeq: number }): Promise<{ lastSeq: number }> {
    this.appends++;
    return super.append(runId, events, opts);
  }
}

/** Item 1 stalls until the executor signal aborts; the others finish at once (concurrency 1: item 0 done, item 1 stalls). */
async function stalledRun(mode: 'open' | 'drain' | 'lost') {
  const inner = new CountingStore();
  const gate = createGate(inner);
  const registry = createBuiltins();
  let stalled = false;
  registry.map('slow', async (item, ctx) => {
    if (item === 1) {
      stalled = true;
      await untilAborted(ctx.signal);
    }
    return item;
  });
  const { expectedSeq } = await startRun(inner, 'r', pipelineFlow({ count: COUNT, mapFn: 'slow', mapConcurrency: 1 }));
  const ac = new AbortController();
  const outcome = executeRun({
    runId: 'r',
    store: gate.store,
    registry,
    signal: ac.signal,
    workerId: 'w1',
    expectedSeq,
    flush: { maxEvents: 1, maxMs: 1 },
    cancelGraceMs: 200,
  });
  await until(() => stalled);
  if (mode !== 'open') gate.set(mode);
  const appendsAtSwitch = inner.appends;
  ac.abort();
  return { inner, gate, outcome: await outcome, appendsAtSwitch };
}

describe('createGate', () => {
  it('open: appends pass through unchanged and a user cancel really appends RunCancelled', async () => {
    const { inner, gate, outcome } = await stalledRun('open');
    expect(gate.mode).toBe('open');
    expect(gate.stripped).toBe(false);
    expect(outcome).toMatchObject({ status: 'cancelled' });
    const events = await eventsOf(inner, 'r');
    expect(events.at(-1)?.type).toBe('RunCancelled');
    expect((await inner.getRun('r'))?.status).toBe('cancelled');
  });

  it('lost set before abort: executeRun returns fenced, no RunCancelled, and the inner store is never appended to again', async () => {
    const { inner, gate, outcome, appendsAtSwitch } = await stalledRun('lost');
    expect(gate.mode).toBe('lost');
    expect(outcome).toEqual({ status: 'fenced' });
    const events = await eventsOf(inner, 'r');
    expect(events.filter((e) => TERMINAL.includes(e.type))).toEqual([]);
    expect(inner.appends).toBe(appendsAtSwitch);
    expect((await inner.getRun('r'))?.status).toBe('running');
  });

  it('drain set before abort: cancelled outcome, no terminal event, flushed steps kept, run stays running and a second executor finishes it exactly once per item', async () => {
    const { inner, gate, outcome } = await stalledRun('drain');
    expect(outcome).toMatchObject({ status: 'cancelled' });
    expect(gate.stripped).toBe(true);
    const events = await eventsOf(inner, 'r');
    expect(events.filter((e) => TERMINAL.includes(e.type))).toEqual([]);
    expect(stepCounts(events).m ?? 0).toBeGreaterThanOrEqual(1);
    const row = await inner.getRun('r');
    expect(row?.status).toBe('running');

    const resumeRegistry = createBuiltins();
    resumeRegistry.map('slow', async (item) => item);
    const second = await executeRun({
      runId: 'r',
      store: createGate(inner).store,
      registry: resumeRegistry,
      signal: new AbortController().signal,
      workerId: 'w2',
      expectedSeq: row?.lastSeq ?? 0,
    });
    expect(second).toMatchObject({ status: 'succeeded' });
    const all = await eventsOf(inner, 'r');
    expect(stepCounts(all).m).toBe(COUNT);
    expect(all.at(-1)?.type).toBe('RunSucceeded');
  });

  async function started() {
    const inner = new CountingStore();
    await startRun(inner, 'r', pipelineFlow({ count: 1 }));
    await inner.append('r', [{ type: 'RunStarted', workerId: 'w1', attempt: 1 }], { expectedSeq: 1 });
    return { inner, gate: createGate(inner), seq: 2 };
  }
  const effect: NewEvent = { type: 'SideEffect', node: 'm', itemId: 'm#0', key: 'k', value: 1 };

  it('drain: a terminal-only batch appends nothing and returns the expectedSeq; a mixed batch appends the non-terminal part', async () => {
    const { inner, gate, seq } = await started();
    gate.set('drain');
    const before = inner.appends;
    await expect(gate.store.append('r', [{ type: 'RunSucceeded' }], { expectedSeq: seq })).resolves.toEqual({ lastSeq: seq });
    expect(inner.appends).toBe(before);
    expect(gate.stripped).toBe(true);
    await expect(gate.store.append('r', [effect, { type: 'RunFailed', reason: 'internal', message: 'x' }], { expectedSeq: seq })).resolves.toEqual({ lastSeq: seq + 1 });
    const events = await eventsOf(inner, 'r');
    expect(events.map((e) => e.type)).toEqual(['RunCreated', 'RunStarted', 'SideEffect']);
  });

  it('lost wins over drain and drain does not downgrade lost; lost append throws SeqConflictError', async () => {
    const { gate, seq } = await started();
    gate.set('drain');
    gate.set('lost');
    expect(gate.mode).toBe('lost');
    gate.set('drain');
    expect(gate.mode).toBe('lost');
    await expect(gate.store.append('r', [effect], { expectedSeq: seq })).rejects.toBeInstanceOf(SeqConflictError);
  });

  it('delegates getRun and read to the inner store', async () => {
    const { inner, gate } = await started();
    expect(await gate.store.getRun('r')).toEqual(await inner.getRun('r'));
    const viaGate: string[] = [];
    for await (const e of gate.store.read('r')) viaGate.push(e.type);
    expect(viaGate).toEqual(['RunCreated', 'RunStarted']);
  });
});
