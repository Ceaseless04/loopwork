import { MemoryStore, type NewEvent } from '@loopwork/eventlog';
import type { JsonValue } from '@loopwork/graph';
import { describe, expect, it } from 'vitest';
import { createBuiltins, executeRun, type NodeRegistry, type RunOutcome } from '../src/index.js';
import { eventsOf, linearFlow, startRun } from './helpers.js';

const wf = linearFlow({ source: { fn: 'items' }, maps: [{ id: 'm', fn: 'identity' }], sink: { fn: 'rec' } });

const emitted = (values: JsonValue[]): NewEvent[] =>
  values.map((value, i) => ({ type: 'ItemEmitted', node: 'src', itemId: `src.out#${i}`, value }));

/** A registry whose source `items` yields `values` and whose sink `rec` records what it receives. */
function setup(values: JsonValue[]): { registry: NodeRegistry; seen: JsonValue[] } {
  const registry = createBuiltins();
  const seen: JsonValue[] = [];
  registry.source('items', async function* () {
    yield* values;
  });
  registry.sink('rec', async (item) => {
    seen.push(item);
  });
  return { registry, seen };
}

/** Log = RunCreated, an earlier RunStarted, then `logged`; resumes it with `registry`. */
async function resume(logged: NewEvent[], registry: NodeRegistry) {
  const store = new MemoryStore();
  await startRun(store, 'r', wf);
  const { lastSeq } = await store.append('r', [{ type: 'RunStarted', workerId: 'old', attempt: 1 }, ...logged], { expectedSeq: 1 });
  const outcome: RunOutcome = await executeRun({
    runId: 'r',
    store,
    registry,
    signal: new AbortController().signal,
    workerId: 'w2',
    expectedSeq: lastSeq,
    flush: { maxEvents: 1, maxMs: 1 },
  });
  return { outcome, events: await eventsOf(store, 'r') };
}

const count = (events: { type: string }[], type: string): number => events.filter((e) => e.type === type).length;

describe('resume: sources', () => {
  it('EC-12: a source that yields different items on resume fails internal naming the source', async () => {
    const { registry } = setup([1, 9, 3]);
    const { outcome, events } = await resume(emitted([1, 2, 3]), registry);

    expect(outcome).toMatchObject({ status: 'failed', reason: 'internal', node: 'src' });
    const message = outcome.status === 'failed' ? outcome.message : '';
    expect(message).toContain('source "src"');
    expect(message).toContain('not deterministic');
    expect(events.at(-1)).toMatchObject({ type: 'RunFailed', reason: 'internal', node: 'src' });
    expect(events.filter((e) => e.type === 'ItemEmitted')).toHaveLength(3); // nothing was logged twice
    expect(count(events, 'SourceCompleted')).toBe(0);
  });

  it('EC-12: fewer items than logged fails internal', async () => {
    const { registry } = setup([1, 2]);
    const { outcome, events } = await resume(emitted([1, 2, 3]), registry);

    expect(outcome).toMatchObject({ status: 'failed', reason: 'internal', node: 'src' });
    const message = outcome.status === 'failed' ? outcome.message : '';
    expect(message).toContain('source "src"');
    expect(message).toContain('not deterministic');
    expect(events.at(-1)).toMatchObject({ type: 'RunFailed', reason: 'internal', node: 'src' });
    expect(events.filter((e) => e.type === 'ItemEmitted')).toHaveLength(3);
    expect(count(events, 'SourceCompleted')).toBe(0);
  });

  it('EC-12: more items than logged after SourceCompleted fails internal', async () => {
    const { registry } = setup([1, 2, 3]);
    const { outcome, events } = await resume([...emitted([1, 2]), { type: 'SourceCompleted', node: 'src', count: 2 }], registry);

    expect(outcome).toMatchObject({ status: 'failed', reason: 'internal', node: 'src' });
    const message = outcome.status === 'failed' ? outcome.message : '';
    expect(message).toContain('source "src"');
    expect(message).toContain('not deterministic');
    expect(events.at(-1)).toMatchObject({ type: 'RunFailed', reason: 'internal', node: 'src' });
    expect(events.filter((e) => e.type === 'ItemEmitted')).toHaveLength(2);
    expect(count(events, 'SourceCompleted')).toBe(1);
  });

  it('resume: logged and replayed items that differ only in object key order are the same item', async () => {
    const { registry, seen } = setup([{ b: 2, a: 1 }]);
    const { outcome, events } = await resume([...emitted([{ a: 1, b: 2 }]), { type: 'SourceCompleted', node: 'src', count: 1 }], registry);

    expect(outcome).toEqual({ status: 'succeeded' });
    expect(seen).toEqual([{ b: 2, a: 1 }]);
    expect(events.filter((e) => e.type === 'ItemEmitted')).toHaveLength(1);
    expect(count(events, 'SourceCompleted')).toBe(1);
  });

  it('EC-15: an emitted-unconsumed source item is delivered once and the run succeeds', async () => {
    const { registry, seen } = setup([0, 1, 2, 3]);
    // items 0 and 1 are logged as emitted, but no consumer ever started on them
    const { outcome, events } = await resume(emitted([0, 1]), registry);

    expect(outcome).toEqual({ status: 'succeeded' });
    expect([...seen].sort()).toEqual([0, 1, 2, 3]); // each item reaches the sink exactly once
    const itemIds = events.filter((e) => e.type === 'ItemEmitted').map((e) => e.itemId);
    expect(itemIds).toEqual(['src.out#0', 'src.out#1', 'src.out#2', 'src.out#3']); // replayed items are not logged again
    expect(events.filter((e) => e.type === 'SourceCompleted')).toEqual([expect.objectContaining({ node: 'src', count: 4 })]);
  });

  it('resume: a log with SourceCompleted and exactly the replayed items logs no second SourceCompleted', async () => {
    const { registry, seen } = setup([0, 1]);
    const { outcome, events } = await resume([...emitted([0, 1]), { type: 'SourceCompleted', node: 'src', count: 2 }], registry);

    expect(outcome).toEqual({ status: 'succeeded' });
    expect([...seen].sort()).toEqual([0, 1]);
    expect(count(events, 'SourceCompleted')).toBe(1);
    expect(count(events, 'ItemEmitted')).toBe(2);
  });

  it('resume: a log that already holds step work is still rejected until step replay lands', async () => {
    const { registry } = setup([0, 1]);
    const { outcome, events } = await resume([...emitted([0]), { type: 'StepStarted', node: 'm', itemId: 'src.out#0', attempt: 1 }], registry);

    expect(outcome).toMatchObject({ status: 'failed', reason: 'internal' });
    expect(outcome.status === 'failed' && outcome.message).toContain('step work');
    expect(events.at(-1)).toMatchObject({ type: 'RunFailed', reason: 'internal' });
  });
});
