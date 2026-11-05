import { foldRun, MemoryStore, type LoopworkEvent } from '@loopwork/eventlog';
import { describe, expect, it } from 'vitest';
import { createBuiltins, executeRun, type NodeRegistry } from '../src/index.js';
import { eventsOf, linearFlow, mulberry32, resumeFrom, startRun } from './helpers.js';

const SEED = 0xec10;
const DRAWS = 30;
const ALL = process.env.LOOPWORK_EC10_ALL === '1';
const FLUSH = { maxEvents: 1, maxMs: 1 };

const key = (node: string, itemId: string): string => `${node}\0${itemId}`;

/** `(node, itemId) -> canonical-JSON outputs` for every StepSucceeded; fails on a duplicate commit. */
function committed(events: LoopworkEvent[], at: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const e of events) {
    if (e.type !== 'StepSucceeded') continue;
    expect(out.has(key(e.node, e.itemId)), `${at}: duplicate StepSucceeded for ${e.node} ${e.itemId}`).toBe(false);
    out.set(key(e.node, e.itemId), JSON.stringify(e.outputs));
  }
  return out;
}

describe('resume equivalence', () => {
  it('EC-10: flow A resume equals the uninterrupted run at every cut', async () => {
    // flow A: range(8) > map double (deterministic, concurrency 2) > sink discard
    const wf = linearFlow({ source: { fn: 'range', params: { count: 8 } }, maps: [{ id: 'm', fn: 'double', concurrency: 2 }], sink: { fn: 'discard' } });
    const registry = createBuiltins();
    registry.map('double', async (item) => (item as number) * 2);

    const store = new MemoryStore();
    const { expectedSeq } = await startRun(store, 'r', wf);
    expect(await executeRun({ runId: 'r', store, registry, signal: new AbortController().signal, workerId: 'ref', expectedSeq, flush: FLUSH })).toEqual({ status: 'succeeded' });
    const reference = (await eventsOf(store, 'r')).slice(0, -1); // drop RunSucceeded
    const len = reference.length;
    const expected = committed(reference, 'reference');
    expect(expected.size).toBe(16); // 8 map + 8 sink commits

    const rand = mulberry32(SEED);
    const cuts = ALL
      ? Array.from({ length: len }, (_, i) => i + 1)
      : [...new Set([1, len, ...Array.from({ length: DRAWS }, () => 2 + Math.floor(rand() * (len - 2)))])];
    cuts.push(-Math.floor(len / 2)); // negative k = the same cut on the default flush

    for (const cut of cuts) {
      const k = Math.abs(cut);
      const at = `seed=${SEED},flow=A,k=${k}${cut < 0 ? ',flush=default' : ''}`;
      const { outcome, events } = await resumeFrom(reference, k, wf, registry, cut < 0 ? {} : { flush: FLUSH });

      expect(outcome, at).toEqual({ status: 'succeeded' });
      expect(committed(events, at), at).toEqual(expected);
      expect(events.map((e) => e.seq), at).toEqual(events.map((_, i) => i + 1));
      expect(events.filter((e) => e.type === 'RunSucceeded'), at).toHaveLength(1);
      const attempts = events.flatMap((e) => (e.type === 'RunStarted' ? [e.attempt] : []));
      expect(attempts, at).toEqual(attempts.map((_, i) => i + 1));
      expect(attempts.length, at).toBe(k === 1 ? 1 : 2);
      expect([...foldRun(events).nodes.values()].every((n) => n.inFlight.size === 0), at).toBe(true);
    }
  });

  it('resume: a run that failed on a plain step resumes and never re-runs a committed step', async () => {
    const wf = linearFlow({ source: { fn: 'range', params: { count: 5 } }, maps: [{ id: 'm', fn: 'brittle' }], sink: { fn: 'discard' } });
    const calls = new Map<string, number>();
    let broken = true;
    const registry: NodeRegistry = createBuiltins();
    registry.map('brittle', async (item, ctx) => {
      calls.set(ctx.itemId, (calls.get(ctx.itemId) ?? 0) + 1);
      if (broken && item === 3) throw new Error('boom');
      return item;
    });
    const store = new MemoryStore();
    const { expectedSeq } = await startRun(store, 'r', wf);
    const first = await executeRun({ runId: 'r', store, registry, signal: new AbortController().signal, workerId: 'w1', expectedSeq, flush: FLUSH });
    expect(first).toMatchObject({ status: 'failed', reason: 'step' });
    const before = await eventsOf(store, 'r');
    const done = [...committed(before, 'first run').keys()].filter((k) => k.startsWith('m\0'));
    expect(done.length).toBeGreaterThan(0);

    broken = false;
    const second = await executeRun({ runId: 'r', store, registry, signal: new AbortController().signal, workerId: 'w2', expectedSeq: before.length, flush: FLUSH });
    const events = await eventsOf(store, 'r');

    expect(second).toEqual({ status: 'succeeded' });
    expect(events.at(-1)?.type).toBe('RunSucceeded');
    expect([...committed(events, 'resumed').keys()].filter((k) => k.startsWith('m\0'))).toHaveLength(5);
    for (const k of done) {
      const itemId = k.slice(2);
      expect(calls.get(itemId), `committed ${itemId} must not run again`).toBe(1);
      expect(events.filter((e) => e.type === 'StepStarted' && e.node === 'm' && e.itemId === itemId), itemId).toHaveLength(1);
    }
  });
});
