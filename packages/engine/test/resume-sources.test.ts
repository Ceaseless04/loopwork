import { MemoryStore, type NewEvent } from '@loopwork/eventlog';
import type { JsonValue } from '@loopwork/graph';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createBuiltins, executeRun, type NodeRegistry, type RunOutcome } from '../src/index.js';
import { canonicalHash } from '../src/resume.js';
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
async function resume(logged: NewEvent[], registry: NodeRegistry, signal: AbortSignal = new AbortController().signal) {
  const store = new MemoryStore();
  await startRun(store, 'r', wf);
  const { lastSeq } = await store.append('r', [{ type: 'RunStarted', workerId: 'old', attempt: 1 }, ...logged], { expectedSeq: 1 });
  const outcome: RunOutcome = await executeRun({
    runId: 'r',
    store,
    registry,
    signal,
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

  it('EC-12: a different item on resume fails internal even after SourceCompleted, logging nothing more', async () => {
    const { registry } = setup([1, 9, 3]);
    const { outcome, events } = await resume([...emitted([1, 2, 3]), { type: 'SourceCompleted', node: 'src', count: 3 }], registry);

    expect(outcome).toMatchObject({ status: 'failed', reason: 'internal', node: 'src' });
    const message = outcome.status === 'failed' ? outcome.message : '';
    expect(message).toContain('source "src"');
    expect(message).toContain('not deterministic');
    expect(events.at(-1)).toMatchObject({ type: 'RunFailed', reason: 'internal', node: 'src' });
    expect(count(events, 'ItemEmitted')).toBe(3);
    expect(count(events, 'SourceCompleted')).toBe(1); // only the logged one
  });

  it.each([
    ['without SourceCompleted', [] as NewEvent[]],
    ['with SourceCompleted', [{ type: 'SourceCompleted', node: 'src', count: 1 }] as NewEvent[]],
  ])('EC-12: a single logged item replaced on resume fails internal (%s)', async (_name, tail) => {
    const { registry } = setup([2]);
    const { outcome, events } = await resume([...emitted([1]), ...tail], registry);

    expect(outcome).toMatchObject({ status: 'failed', reason: 'internal', node: 'src' });
    const message = outcome.status === 'failed' ? outcome.message : '';
    expect(message).toContain('source "src"');
    expect(message).toContain('not deterministic');
    expect(count(events, 'ItemEmitted')).toBe(1);
    expect(count(events, 'SourceCompleted')).toBe(tail.length);
  });

  it.each([
    ['an undefined object property', { a: 1, b: undefined } as unknown as JsonValue, { a: 1 }],
    ['an undefined array element', [1, undefined] as unknown as JsonValue, [1, null]],
    ['a Date', new Date(0) as unknown as JsonValue, '1970-01-01T00:00:00.000Z'],
  ])('resume: a source yielding %s matches its JSON-logged form and is not non-deterministic', async (_name, live, logged) => {
    const { registry } = setup([live]);
    const { outcome, events } = await resume(emitted([logged]), registry);

    expect(outcome).not.toMatchObject({ status: 'failed', reason: 'internal' });
    expect(events.some((e) => e.type === 'RunFailed')).toBe(false);
  });

  it('resume: a source whose value differs after the JSON round trip still fails non-deterministic', async () => {
    const { registry } = setup([{ a: 2, b: undefined } as unknown as JsonValue]);
    const { outcome } = await resume(emitted([{ a: 1 }]), registry);

    expect(outcome).toMatchObject({ status: 'failed', reason: 'internal', node: 'src' });
  });

  it('canonicalHash: a live value hashes like its JSON round trip', () => {
    const live = { a: 1, b: undefined, c: [1, undefined], d: new Date(0) } as unknown as JsonValue;
    const digest = (v: JsonValue): string => {
      const h = createHash('sha256');
      canonicalHash(h, v);
      return h.digest('hex');
    };
    expect(digest(live)).toBe(digest(JSON.parse(JSON.stringify(live)) as JsonValue));
  });

  it('canonicalHash: a plain value keeps its pre-change digest (old logs still match)', () => {
    const h = createHash('sha256');
    canonicalHash(h, { b: { d: 2, c: 1 }, a: [1, 'x', null, true] });
    expect(h.digest('hex')).toBe('3b556e9e20bb4ca71f34fd9ec092e968acf5d41aabd8befdc546a290ac4bda22');
  });

  it('resume: aborting during source replay ends the run cancelled without logging SourceCompleted', async () => {
    const ac = new AbortController();
    const registry = createBuiltins();
    let pulledAfterAbort = false;
    registry.source('items', async function* () {
      yield 0;
      ac.abort(); // the run is cancelled while the logged items are still being replayed
      yield 1;
      pulledAfterAbort = true; // only reached if the replay keeps pulling after the abort
      yield 2;
    });
    registry.sink('rec', async () => {});
    const { outcome, events } = await resume(emitted([0, 1, 2]), registry, ac.signal);

    expect(outcome).toMatchObject({ status: 'cancelled' });
    expect(events.at(-1)).toMatchObject({ type: 'RunCancelled' });
    expect(count(events, 'SourceCompleted')).toBe(0);
    expect(count(events, 'ItemEmitted')).toBe(3); // nothing re-logged
    expect(pulledAfterAbort).toBe(false); // the source is not pulled further once cancelled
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
    // replayed items are delivered under their logged ids, new ones continue the numbering
    const started = events.flatMap((e) => (e.type === 'StepStarted' && e.node === 'm' ? [e.itemId] : []));
    expect([...started].sort()).toEqual(['src.out#0', 'src.out#1', 'src.out#2', 'src.out#3']);
  });

  it('resume: a log with SourceCompleted and exactly the replayed items logs no second SourceCompleted', async () => {
    const { registry, seen } = setup([0, 1]);
    const { outcome, events } = await resume([...emitted([0, 1]), { type: 'SourceCompleted', node: 'src', count: 2 }], registry);

    expect(outcome).toEqual({ status: 'succeeded' });
    expect([...seen].sort()).toEqual([0, 1]);
    expect(count(events, 'SourceCompleted')).toBe(1);
    expect(count(events, 'ItemEmitted')).toBe(2);
  });

  it('resume: a log that already holds step work (an in-flight step) is replayed, not rejected', async () => {
    const { registry, seen } = setup([0, 1]);
    const { outcome, events } = await resume([...emitted([0]), { type: 'StepStarted', node: 'm', itemId: 'src.out#0', attempt: 1 }], registry);

    expect(outcome).toEqual({ status: 'succeeded' });
    expect([...seen].sort()).toEqual([0, 1]); // the interrupted item is re-run and reaches the sink once
    const attempts = events.flatMap((e) => (e.type === 'StepStarted' && e.node === 'm' && e.itemId === 'src.out#0' ? [e.attempt] : []));
    expect(attempts).toEqual([1, 2]); // the crashed attempt, then the resumed one
    expect(events.at(-1)).toMatchObject({ type: 'RunSucceeded' });
  });
});
