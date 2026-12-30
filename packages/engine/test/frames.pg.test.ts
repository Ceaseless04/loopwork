import { foldRun, type LoopworkEvent } from '@loopwork/eventlog';
import { flow, type Flow, type Frame, type JsonValue } from '@loopwork/graph';
import { afterEach, describe, expect, it } from 'vitest';
import { createBuiltins, executeRun, type NodeRegistry } from '../src/index.js';
import { eventsOf, foreachFrame, loopFrame, retryFrame, startRun } from './helpers.js';
import { countSink, createSinkTable, openPgRun } from './pg-engine-helper.js';

const ANY = {};
const N = 6;
const SINK = 'e2e_sink';

type Opened = Awaited<ReturnType<typeof openPgRun>>;
const opened: Opened[] = [];
afterEach(async () => {
  await Promise.all(opened.splice(0).map((o) => o.dispose()));
});

/** `src(range N) -> F -> snk(pgIdempotent e2e_sink)` around `frame`, run on a fresh PgStore schema. */
async function run(frame: Frame, registry: (pool: Opened['pool']) => NodeRegistry, flush?: { maxEvents: number; maxMs: number }) {
  const o = await openPgRun();
  opened.push(o);
  await createSinkTable(o.pool, SINK);
  const def: Flow = flow('f', 'F')
    .source('src', { fn: 'range', params: { count: N }, out: ANY })
    .frame('F', frame)
    .sink('snk', { fn: 'pgIdempotent', params: { table: SINK }, in: ANY })
    .edge('src.out', 'F.in')
    .edge('F.out', 'snk.in')
    .build();
  const runId = crypto.randomUUID();
  const { expectedSeq } = await startRun(o.store, runId, def);
  const outcome = await executeRun({
    runId,
    store: o.store,
    registry: registry(o.pool),
    signal: new AbortController().signal,
    workerId: 'w1',
    expectedSeq,
    ...(flush && { flush }),
  });
  return { ...o, outcome, runId, events: await eventsOf(o.store, runId) };
}

/** One StepSucceeded per (node, itemId), a gapless seq from 1, one row per item in the sink. */
async function expectSound(r: Awaited<ReturnType<typeof run>>): Promise<void> {
  expect(r.outcome).toMatchObject({ status: 'succeeded' });
  const steps = r.events.filter((e) => e.type === 'StepSucceeded').map((e) => `${e.node} ${e.itemId}`);
  expect(new Set(steps).size).toBe(steps.length);
  expect(r.events.map((e) => e.seq)).toEqual(r.events.map((_, i) => i + 1));
  expect(foldRun(r.events).status).toBe('succeeded');
  expect(await countSink(r.pool, SINK)).toBe(N);
}

const count = (events: LoopworkEvent[], type: string): number => events.filter((e) => e.type === type).length;

describe('pg: foreach frame', () => {
  it.each([undefined, { maxEvents: 1, maxMs: 1 }])('runs %j on PgStore: one frame instance per item', async (flush) => {
    const r = await run(foreachFrame({ concurrency: 3 }), (pool) => createBuiltins({ pool }), flush);
    await expectSound(r);
    expect(count(r.events, 'FrameEntered')).toBe(N);
    const exits = r.events.filter((e) => e.type === 'FrameExited');
    expect(exits).toHaveLength(N);
    for (const e of exits) expect(e).toMatchObject({ reason: 'input-done' });
  });
});

describe('pg: while frame', () => {
  it('iterates until the predicate fails and emits the final state', async () => {
    const registry = (pool: Opened['pool']) => {
      const r = createBuiltins({ pool });
      r.predicate('below3', async (s) => typeof s === 'number' && s < 3);
      return r;
    };
    const frame = loopFrame({ frame: 'while', condition: 'below3', maxIterations: 10, fn: 'increment' });
    const r = await run(frame, registry);
    await expectSound(r);
    expect(count(r.events, 'IterationEnded')).toBe(6); // items 0, 1, 2 iterate 3 + 2 + 1 times; 3..5 fail the predicate at once
  });
});

describe('pg: until frame', () => {
  it('runs the body at least once per item', async () => {
    const registry = (pool: Opened['pool']) => {
      const r = createBuiltins({ pool });
      r.predicate('atLeast1', async (s) => typeof s === 'number' && s >= 1);
      return r;
    };
    const frame = loopFrame({ frame: 'until', condition: 'atLeast1', maxIterations: 10, fn: 'increment' });
    const r = await run(frame, registry);
    await expectSound(r);
    expect(count(r.events, 'IterationStarted')).toBeGreaterThanOrEqual(N);
  });
});

describe('pg: retry frame', () => {
  it('succeeds on the second attempt', async () => {
    const attempts = new Map<string, number>();
    const registry = (pool: Opened['pool']) => {
      const r = createBuiltins({ pool });
      r.map('flaky', async (item: JsonValue, ctx) => {
        const n = (attempts.get(ctx.itemId) ?? 0) + 1;
        attempts.set(ctx.itemId, n);
        if (n < 2) throw new Error('first attempt fails');
        return item;
      });
      return r;
    };
    const frame = retryFrame({
      maxAttempts: 3,
      backoff: { kind: 'fixed', baseMs: 0 },
      nodes: { b: { kind: 'map', fn: 'flaky', in: ANY, out: ANY } },
    });
    const r = await run(frame, registry);
    await expectSound(r);
    expect([...attempts.values()].every((n) => n === 2)).toBe(true);
  });
});

describe('pg: pgIdempotent', () => {
  it('a second statement with the same idempotencyKey leaves the row count unchanged', async () => {
    const r = await run(foreachFrame({ concurrency: 3 }), (pool) => createBuiltins({ pool }));
    await expectSound(r);
    const { rows } = await r.pool.query(`select idempotency_key from ${SINK} limit 1`);
    const key = (rows[0] as { idempotency_key: string }).idempotency_key;
    await r.pool.query(`insert into ${SINK} (idempotency_key) values ($1) on conflict do nothing`, [key]);
    expect(await countSink(r.pool, SINK)).toBe(N);
  });
});
