import { MemoryStore, type LoopworkEvent } from '@loopwork/eventlog';
import type { Flow } from '@loopwork/graph';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBuiltins, executeRun, type NodeRegistry } from '../src/index.js';
import { eventsOf, frameFlow, linearFlow, resumeFrom, retryFrame, startRun } from './helpers.js';

const FLUSH = { maxEvents: 1, maxMs: 1 };
const REF_NOW = 1_000;
const REF_RANDOM = 0.5;
const NEW_NOW = 9_999_000;
const NEW_RANDOM = 0.123;

type Sample = number[];

/** Runs `wf` to completion (Date faked at REF_NOW, Math.random fixed) and returns its log without RunSucceeded. */
async function reference(wf: Flow, registry: NodeRegistry): Promise<LoopworkEvent[]> {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(REF_NOW);
  vi.spyOn(Math, 'random').mockReturnValue(REF_RANDOM);
  const store = new MemoryStore();
  const { expectedSeq } = await startRun(store, 'r', wf);
  expect(await executeRun({ runId: 'r', store, registry, signal: new AbortController().signal, workerId: 'ref', expectedSeq, flush: FLUSH })).toEqual({ status: 'succeeded' });
  return (await eventsOf(store, 'r')).slice(0, -1);
}

/** Moves the clock and the random source away from what the reference run saw. */
function drift(): void {
  vi.setSystemTime(NEW_NOW);
  vi.spyOn(Math, 'random').mockReturnValue(NEW_RANDOM);
}

/** seq of the `n`-th (1-based) SideEffect of `node` in `events`. */
function sideEffectSeq(events: LoopworkEvent[], node: string, n: number): number {
  const hits = events.filter((e) => e.type === 'SideEffect' && e.node === node);
  const hit = hits[n - 1];
  if (!hit) throw new Error(`no SideEffect #${n} for ${node}`);
  return hit.seq;
}

/** Number of logged SideEffects per `node|itemId|key`. */
function effectCounts(events: LoopworkEvent[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const e of events) if (e.type === 'SideEffect') out[`${e.node}|${e.itemId}|${e.key}`] = (out[`${e.node}|${e.itemId}|${e.key}`] ?? 0) + 1;
  return out;
}

describe('resume: determinism of ctx.now() and ctx.random()', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('EC-11: ctx.now() and ctx.random() return the logged values after a resume whose prefix has the SideEffects but not the StepSucceeded', async () => {
    const wf = linearFlow({ source: { fn: 'range', params: { count: 1 } }, maps: [{ id: 'm', fn: 'rec' }], sink: { fn: 'discard' } });
    const samples: Sample[] = [];
    const registry = createBuiltins();
    registry.map('rec', async (item, ctx) => {
      samples.push([ctx.now(), ctx.random(), ctx.now()]);
      return item;
    });

    const events = await reference(wf, registry);
    expect(samples).toEqual([[REF_NOW, REF_RANDOM, REF_NOW]]);
    const cut = sideEffectSeq(events, 'm', 3); // now#0, random#0, now#1 are logged
    expect(events.findIndex((e) => e.type === 'StepSucceeded' && e.node === 'm')).toBeGreaterThanOrEqual(cut); // the cut lands before the commit

    drift();
    samples.length = 0;
    const { outcome, events: resumed } = await resumeFrom(events, cut, wf, registry, { flush: FLUSH });

    expect(outcome).toEqual({ status: 'succeeded' });
    expect(samples).toEqual([[REF_NOW, REF_RANDOM, REF_NOW]]); // the logged values, not the drifted ones
    expect(effectCounts(resumed)).toEqual({
      'm|src.out#0|now#0': 1,
      'm|src.out#0|random#0': 1,
      'm|src.out#0|now#1': 1,
    });
  });

  it('EC-11: a prefix with only now#0 logged returns it, and the next call is fresh and logged once as now#1', async () => {
    const wf = linearFlow({ source: { fn: 'range', params: { count: 1 } }, maps: [{ id: 'm', fn: 'rec' }], sink: { fn: 'discard' } });
    const samples: Sample[] = [];
    const registry = createBuiltins();
    registry.map('rec', async (item, ctx) => {
      samples.push([ctx.now(), ctx.now()]);
      return item;
    });

    const events = await reference(wf, registry);
    const cut = sideEffectSeq(events, 'm', 1); // only now#0 is in the prefix

    drift();
    samples.length = 0;
    const { outcome, events: resumed } = await resumeFrom(events, cut, wf, registry, { flush: FLUSH });

    expect(outcome).toEqual({ status: 'succeeded' });
    expect(samples).toEqual([[REF_NOW, NEW_NOW]]);
    expect(effectCounts(resumed)).toEqual({ 'm|src.out#0|now#0': 1, 'm|src.out#0|now#1': 1 });
    expect(resumed.find((e) => e.type === 'SideEffect' && e.key === 'now#1')).toMatchObject({ value: NEW_NOW });
  });

  it('EC-11: a source that called ctx.now() before the cut sees the logged value after a resume', async () => {
    const wf = linearFlow({ source: { fn: 'timed' }, maps: [{ id: 'm', fn: 'identity' }], sink: { fn: 'discard' } });
    const samples: number[] = [];
    const registry = createBuiltins();
    registry.source('timed', async function* (ctx) {
      samples.push(ctx.now());
      yield 1;
    });

    const events = await reference(wf, registry);
    expect(samples).toEqual([REF_NOW]);
    const cut = sideEffectSeq(events, 'src', 1);

    drift();
    samples.length = 0;
    const { outcome, events: resumed } = await resumeFrom(events, cut, wf, registry, { flush: FLUSH });

    expect(outcome).toEqual({ status: 'succeeded' });
    expect(samples).toEqual([REF_NOW]);
    expect(effectCounts(resumed)).toEqual({ 'src|src.out|now#0': 1 });
  });

  it('EC-11: a retry attempt 2 sees attempt 1 values within one live run', async () => {
    // every Date.now() / Math.random() read returns a new value, so equal samples can only come from the cache
    let tick = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => 1_000 + ++tick);
    vi.spyOn(Math, 'random').mockImplementation(() => 0.001 * ++tick);
    const samples: { attempt: number; values: Sample }[] = [];
    const registry = createBuiltins();
    registry.map('flaky', async (item, ctx) => {
      samples.push({ attempt: ctx.attempt, values: [ctx.now(), ctx.random()] });
      if (ctx.attempt === 1) throw new Error('first attempt fails');
      return item;
    });
    const wf = frameFlow(
      retryFrame({
        maxAttempts: 2,
        backoff: { kind: 'fixed', baseMs: 0 },
        nodes: { b: { kind: 'map', fn: 'flaky', in: {}, out: {} } },
      }),
    );
    const store = new MemoryStore();
    const { expectedSeq } = await startRun(store, 'r', wf);

    const outcome = await executeRun({ runId: 'r', store, registry, signal: new AbortController().signal, workerId: 'w', expectedSeq, flush: FLUSH });

    expect(outcome).toEqual({ status: 'succeeded' });
    expect(samples.map((s) => s.attempt)).toEqual([1, 2]);
    expect(samples[1]?.values).toEqual(samples[0]?.values);
    const counts = effectCounts(await eventsOf(store, 'r'));
    const retried = Object.entries(counts).filter(([k]) => k.startsWith('F.b|'));
    expect(retried.map(([k]) => k.split('|')[2]).sort()).toEqual(['now#0', 'random#0']);
    expect(retried.every(([, n]) => n === 1)).toBe(true);
  });

  it('EC-11: two concurrent items each calling ctx.random() twice (one logged value is exactly 0) get distinct logged values back after a resume', async () => {
    const wf = linearFlow({ source: { fn: 'range', params: { count: 2 } }, maps: [{ id: 'm', fn: 'rec', concurrency: 2 }], sink: { fn: 'discard' } });
    // a shared counter feeds both Date.now and Math.random, so every read is distinct and exactly one random() returns 0
    let t = 0;
    const randoms = [0, 0.25, 0.5, 0.75];
    vi.spyOn(Math, 'random').mockImplementation(() => randoms[t++ % 4]!);
    vi.spyOn(Date, 'now').mockImplementation(() => 1_000 + ++t);
    const samples: Record<string, Sample> = {};
    const registry = createBuiltins();
    let arrived = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    registry.map('rec', async (item, ctx) => {
      (samples[ctx.itemId] ??= []).push(ctx.random(), ctx.random(), ctx.now());
      if (++arrived === 2) release();
      await gate; // both items have logged their effects before either commits
      return item;
    });
    const store = new MemoryStore();
    const { expectedSeq } = await startRun(store, 'r', wf);
    expect(await executeRun({ runId: 'r', store, registry, signal: new AbortController().signal, workerId: 'ref', expectedSeq, flush: FLUSH })).toEqual({ status: 'succeeded' });
    const events = (await eventsOf(store, 'r')).slice(0, -1);
    const ref = JSON.parse(JSON.stringify(samples)) as Record<string, Sample>;
    const [a, b] = Object.values(ref) as [Sample, Sample];
    expect(a).not.toEqual(b);
    expect(a.slice(0, 2).concat(b.slice(0, 2))).toContain(0); // the falsy logged value is part of the reference
    for (const v of [a, b]) expect(new Set(v).size).toBe(3); // random#0, random#1 and now#0 are all distinct per item
    // cut after the last SideEffect of m and before any StepSucceeded of m
    const cut = sideEffectSeq(events, 'm', events.filter((e) => e.type === 'SideEffect' && e.node === 'm').length);
    expect(events.filter((e) => e.type === 'StepSucceeded' && e.node === 'm' && e.seq <= cut)).toHaveLength(0);

    vi.spyOn(Math, 'random').mockReturnValue(NEW_RANDOM);
    vi.spyOn(Date, 'now').mockReturnValue(NEW_NOW);
    for (const k of Object.keys(samples)) delete samples[k];
    arrived = 2; // the gate is already open
    const resumed = await resumeFrom(events, cut, wf, registry, { flush: FLUSH });

    expect(resumed.outcome).toEqual({ status: 'succeeded' });
    expect(samples).toEqual(ref);
  });
});
