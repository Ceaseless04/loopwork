import { foldRun, MemoryStore, type LoopworkEvent, type NewEvent } from '@loopwork/eventlog';
import { flow, type JsonValue } from '@loopwork/graph';
import { describe, expect, it } from 'vitest';
import { createBuiltins, executeRun, type NodeRegistry } from '../src/index.js';
import { eventsOf, frameKeys, foreachFrame, frameFlow, linearFlow, loopFrame, mulberry32, nestedFlow, nestedRegistry, resumeFrom, retryFrame, startRun } from './helpers.js';

const any = {};
const SEED = 0xec10;
const DRAWS = 30;
const ALL = process.env.LOOPWORK_EC10_ALL === '1';
const FLUSH = { maxEvents: 1, maxMs: 1 };

/** Flow B pieces: a map that fans each item out to several outputs of mixed JSON shapes. */
const expand = async (item: unknown): Promise<JsonValue[]> => {
  const n = item as number;
  return [{ n, s: `v${n}` }, `s${n}`, [n, n + 1], n % 2 === 0, -n];
};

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
    const ks = ALL
      ? Array.from({ length: len }, (_, i) => i + 1)
      : [...new Set([1, len, ...Array.from({ length: DRAWS }, () => 2 + Math.floor(rand() * (len - 2)))])];
    const cuts = [...ks.map((k) => ({ k, flush: true })), { k: Math.floor(len / 2), flush: false }]; // the last cut runs on the default flush

    for (const { k, flush } of cuts) {
      const at = `seed=${SEED},flow=A,k=${k}${flush ? '' : ',flush=default'}`;
      const { outcome, events } = await resumeFrom(reference, k, wf, registry, flush ? { flush: FLUSH } : {});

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

  it('EC-10: flow B (fan-out of mixed values into a recording map) delivers skipped outputs unchanged at every cut', async () => {
    // flow B: range(5) > map expand (5 outputs per item) > map rec (records its inputs) > sink discard
    const wf = linearFlow({ source: { fn: 'range', params: { count: 5 } }, maps: [{ id: 'x', fn: 'expand' }, { id: 'r', fn: 'rec', concurrency: 2 }], sink: { fn: 'discard' } });
    let seen: string[] = [];
    const registry = createBuiltins();
    registry.map('expand', expand);
    registry.map('rec', async (item) => {
      seen.push(JSON.stringify(item));
      return [item]; // an array return fans out, so wrap: a JSON-array value stays one output
    });

    const store = new MemoryStore();
    const { expectedSeq } = await startRun(store, 'r', wf);
    expect(await executeRun({ runId: 'r', store, registry, signal: new AbortController().signal, workerId: 'ref', expectedSeq, flush: FLUSH })).toEqual({ status: 'succeeded' });
    const reference = (await eventsOf(store, 'r')).slice(0, -1);
    const expected = committed(reference, 'reference');
    const everything = [...seen].sort();
    expect(everything).toHaveLength(25);

    // cut 1: only `x` committed (every `r` and `snk` event dropped), so all 25 values reach `r` through skipped steps;
    // the rest: seeded cuts, where skipped and live steps feed `r` together
    const rand = mulberry32(SEED);
    const onlyX = reference.filter((e) => !('node' in e) || (e.node !== 'r' && e.node !== 'snk'));
    const cuts: { name: string; log: LoopworkEvent[]; k: number }[] = [{ name: 'only-x', log: onlyX, k: onlyX.length }];
    for (let i = 0; i < 6; i++) cuts.push({ name: `k${i}`, log: reference, k: 2 + Math.floor(rand() * (reference.length - 2)) });

    for (const { name, log, k } of cuts) {
      const at = `seed=${SEED},flow=B,${name},k=${k}`;
      seen = [];
      const { outcome, events } = await resumeFrom(log, k, wf, registry, { flush: FLUSH });
      const done = log.slice(0, k).flatMap((e) => (e.type === 'StepSucceeded' && e.node === 'r' ? e.outputs.map((o) => JSON.stringify(o.value)) : []));

      expect(outcome, at).toEqual({ status: 'succeeded' });
      expect(committed(events, at), at).toEqual(expected);
      // `r` saw exactly the values whose own step was not already committed (same count, same values)
      expect([...seen, ...done].sort(), at).toEqual(everything);
      if (name === 'only-x') expect(seen.sort(), at).toEqual(everything);
    }
  });
});

describe('resume equivalence: frames', () => {
  it('EC-10: flow B range>foreach>retry>while resumes equivalently with attempt-based flaky work', async () => {
    // flow B: range(5) > foreach(c=2){ retry(max 4, emit-error){ while(below3){ flaky increment } } } > sink
    const inner = loopFrame({ frame: 'while', condition: 'below3', maxIterations: 10, fn: 'flakyIncrement' });
    const retry = retryFrame({ maxAttempts: 4, backoff: { kind: 'fixed', baseMs: 0 }, onExhausted: 'emit-error', nodes: { b: inner } });
    const wf = frameFlow(foreachFrame({ concurrency: 2, nodes: { b: retry } }), 5);
    const registry = nestedRegistry();
    registry.map('flakyIncrement', async (item, ctx) => {
      const match = /^src\.out#(\d+)/.exec(ctx.itemId);
      if (ctx.attempt === 1 && match !== null && Number(match[1]) % 2 === 1) throw new Error('flaky first attempt');
      return (item as number) + 1;
    });

    const store = new MemoryStore();
    const { expectedSeq } = await startRun(store, 'r', wf);
    expect(await executeRun({ runId: 'r', store, registry, signal: new AbortController().signal, workerId: 'ref', expectedSeq, flush: FLUSH })).toEqual({ status: 'succeeded' });
    const reference = (await eventsOf(store, 'r')).slice(0, -1);
    const expected = committed(reference, 'flow B reference');
    const rand = mulberry32(SEED);
    const cuts = [...new Set([1, reference.length, ...Array.from({ length: 10 }, () => 2 + Math.floor(rand() * (reference.length - 2)))])];

    for (const k of cuts) {
      const at = `seed=${SEED},flow=B,k=${k}`;
      const { outcome, events } = await resumeFrom(reference, k, wf, registry, { flush: FLUSH });
      expect(outcome, `${at}: nested frame flow succeeds`).toEqual({ status: 'succeeded' });
      expect(committed(events, at), `${at}: committed outputs are equivalent`).toEqual(expected);
      expect(frameKeys(events), `${at}: frame events are not duplicated`).toEqual(frameKeys(reference));
      expect(events.filter((e) => e.type === 'RunSucceeded'), `${at}: one terminal success`).toHaveLength(1);
      expect([...foldRun(events).nodes.values()].every((n) => n.inFlight.size === 0), `${at}: no in-flight steps remain`).toBe(true);
    }
  });

  it('EC-10: foreach>retry>while frame flow resumes to the uninterrupted run at every cut, with no frame event logged twice', async () => {
    // flow=frames: range(3) > foreach(c=2){ retry(max 4, emit-error){ while(below3){ increment } } } > sink discard
    const wf = nestedFlow(3);
    const registry = nestedRegistry();

    const store = new MemoryStore();
    const { expectedSeq } = await startRun(store, 'r', wf);
    expect(await executeRun({ runId: 'r', store, registry, signal: new AbortController().signal, workerId: 'ref', expectedSeq, flush: FLUSH })).toEqual({ status: 'succeeded' });
    const reference = (await eventsOf(store, 'r')).slice(0, -1); // drop RunSucceeded
    const len = reference.length;
    const expected = committed(reference, 'reference');
    const refFrames = frameKeys(reference);
    expect(refFrames.filter((f) => f.startsWith('FrameEntered')).length).toBe(9); // 3 instances each of F, F.b, F.b.b
    expect(new Set(refFrames).size).toBe(refFrames.length);

    const rand = mulberry32(SEED);
    const ks = ALL
      ? Array.from({ length: len }, (_, i) => i + 1)
      : [...new Set([1, len, ...Array.from({ length: DRAWS }, () => 2 + Math.floor(rand() * (len - 2)))])];
    const cuts = [...ks.map((k) => ({ k, flush: true })), { k: Math.floor(len / 2), flush: false }]; // the last cut runs on the default flush

    for (const { k, flush } of cuts) {
      const at = `seed=${SEED},flow=frames,k=${k}${flush ? '' : ',flush=default'}`;
      const { outcome, events } = await resumeFrom(reference, k, wf, registry, flush ? { flush: FLUSH } : {});

      expect(outcome, at).toEqual({ status: 'succeeded' });
      expect(committed(events, at), at).toEqual(expected);
      expect(frameKeys(events), `${at}: every frame event exactly once`).toEqual(refFrames);
      expect(events.map((e) => e.seq), at).toEqual(events.map((_, i) => i + 1));
      expect(events.filter((e) => e.type === 'RunSucceeded'), at).toHaveLength(1);
      const attempts = events.flatMap((e) => (e.type === 'RunStarted' ? [e.attempt] : []));
      expect(attempts, at).toEqual(attempts.map((_, i) => i + 1));
      expect([...foldRun(events).nodes.values()].every((n) => n.inFlight.size === 0), at).toBe(true);
    }
  });

  it('EC-10: flow C range>fan-out>foreach>retry(fail-run)>flaky resumes equivalently at every cut', async () => {
    // flow C: range(4) > map fan (2 outputs) > foreach(c=2){ retry(max 4, fail-run){ flaky } } > sink
    const wf = flow('f', 'F')
      .source('src', { fn: 'range', params: { count: 4 }, out: any })
      .map('fan', { fn: 'fanOut', in: any, out: any })
      .frame('F', foreachFrame({ concurrency: 2, nodes: { b: retryFrame({ maxAttempts: 4, backoff: { kind: 'fixed', baseMs: 0 }, nodes: { b: { kind: 'map', fn: 'flaky', in: any, out: any } } }) } }))
      .sink('snk', { fn: 'discard', in: any })
      .edge('src.out', 'fan.in')
      .edge('fan.out', 'F.in')
      .edge('F.out', 'snk.in')
      .build();
    const registry = createBuiltins();
    registry.map('fanOut', async (item) => [item as number, (item as number) + 10]);
    registry.map('flaky', async (item, ctx) => {
      const match = /fan\.out#(\d+)/.exec(ctx.itemId);
      if (ctx.attempt === 1 && match !== null && Number(match[1]) % 2 === 1) throw new Error('flaky first attempt');
      return item;
    });

    const store = new MemoryStore();
    const { expectedSeq } = await startRun(store, 'r', wf);
    expect(await executeRun({ runId: 'r', store, registry, signal: new AbortController().signal, workerId: 'ref', expectedSeq, flush: FLUSH })).toEqual({ status: 'succeeded' });
    const reference = (await eventsOf(store, 'r')).slice(0, -1);
    expect(reference.some((e) => e.type === 'StepFailed' && e.willRetry), 'the reference run exercises retries').toBe(true);
    const expected = committed(reference, 'flow C reference');
    const rand = mulberry32(SEED);
    const ks = ALL
      ? Array.from({ length: reference.length }, (_, i) => i + 1)
      : [...new Set([1, reference.length, ...Array.from({ length: DRAWS }, () => 2 + Math.floor(rand() * (reference.length - 2)))])];

    for (const k of ks) {
      const at = `seed=${SEED},flow=C,k=${k}`;
      const { outcome, events } = await resumeFrom(reference, k, wf, registry, { flush: FLUSH });
      expect(outcome, at).toEqual({ status: 'succeeded' });
      expect(committed(events, at), `${at}: committed outputs are equivalent`).toEqual(expected);
      expect(frameKeys(events), `${at}: every frame event exactly once`).toEqual(frameKeys(reference));
      expect(events.filter((e) => e.type === 'RunSucceeded'), at).toHaveLength(1);
      expect([...foldRun(events).nodes.values()].every((n) => n.inFlight.size === 0), at).toBe(true);
    }
  });
});

describe('resume: delivery of skipped outputs', () => {
  it('EC-10: skipped steps release their permit before delivering (maxInFlight 1, capacity 1, fan-out) and do not deadlock', async () => {
    const wf = linearFlow({ source: { fn: 'range', params: { count: 6 } }, maps: [{ id: 'a', fn: 'triple' }, { id: 'b', fn: 'double' }], sink: { fn: 'discard' } });
    let calls = 0;
    const registry = createBuiltins();
    registry.map('triple', async (i) => [i, i, i]);
    registry.map('double', async (i) => {
      calls++;
      return (i as number) * 2;
    });
    const tight = { maxInFlight: 1, channelCapacity: 1, flush: FLUSH };
    const run = (store: MemoryStore, workerId: string, expectedSeq: number) =>
      executeRun({ runId: 'r', store, registry, signal: new AbortController().signal, workerId, expectedSeq, ...tight });

    const ref = new MemoryStore();
    const { expectedSeq } = await startRun(ref, 'r', wf);
    expect(await run(ref, 'ref', expectedSeq)).toEqual({ status: 'succeeded' });
    const reference = (await eventsOf(ref, 'r')).slice(0, -1);
    const kept = reference.filter((e) => !('node' in e) || (e.node !== 'b' && e.node !== 'snk')); // all of `a` committed, none of `b`
    expect(kept.filter((e) => e.type === 'StepSucceeded' && e.node === 'a')).toHaveLength(6);

    const store = new MemoryStore();
    await store.create('r', { type: 'RunCreated', flow: wf, createdBy: 'cli' });
    await store.append('r', kept.slice(1) as NewEvent[], { expectedSeq: 1 });
    calls = 0;

    expect(await run(store, 'resume', kept.length)).toEqual({ status: 'succeeded' });
    expect(calls).toBe(18); // 6 items x 3 outputs, every one delivered to `b`
  }, 5000);
});
