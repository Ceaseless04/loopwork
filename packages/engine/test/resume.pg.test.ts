import type { NewEvent } from '@loopwork/eventlog';
import { flow, type Flow } from '@loopwork/graph';
import { afterEach, describe, expect, it } from 'vitest';
import { createBuiltins, executeRun, type NodeRegistry } from '../src/index.js';
import { eventsOf, foreachFrame, retryFrame, startRun } from './helpers.js';
import { countSink, createSinkTable, openPgRun } from './pg-engine-helper.js';

const ANY = {};
const N = 8;
const SINK = 'e2e_sink';
const FLUSH = { maxEvents: 1, maxMs: 1 };
const RUN_ID = '00000000-0000-4000-8000-000000000001';

type Opened = Awaited<ReturnType<typeof openPgRun>>;
const opened: Opened[] = [];
const open = async (): Promise<Opened> => {
  const o = await openPgRun();
  opened.push(o);
  await createSinkTable(o.pool, SINK);
  return o;
};
afterEach(async () => {
  await Promise.all(opened.splice(0).map((o) => o.dispose()));
});

describe('pg: resume', () => {
  it('a run cut at about half resumes on a fresh PgStore with the same steps and no duplicate sink rows', async () => {
    const registry = (pool: Opened['pool']) => createBuiltins({ pool });
    const retry = retryFrame({ maxAttempts: 2, backoff: { kind: 'fixed', baseMs: 0 }, nodes: { b: { kind: 'map', fn: 'identity', in: ANY, out: ANY } } });
    const def: Flow = flow('f', 'F')
      .source('src', { fn: 'range', params: { count: N }, out: ANY })
      .frame('F', foreachFrame({ concurrency: 2, nodes: { b: retry } }))
      .sink('snk', { fn: 'pgIdempotent', params: { table: SINK }, in: ANY })
      .edge('src.out', 'F.in')
      .edge('F.out', 'snk.in')
      .build();

    const ref = await open();
    const { expectedSeq } = await startRun(ref.store, RUN_ID, def);
    const done = await executeRun({ runId: RUN_ID, store: ref.store, registry: registry(ref.pool), signal: new AbortController().signal, workerId: 'w1', expectedSeq, flush: FLUSH });
    expect(done.status).toBe('succeeded');
    const full = await eventsOf(ref.store, RUN_ID);
    expect(await countSink(ref.pool, SINK)).toBe(N);

    // Cut at about half; the terminal event is dropped by construction.
    const k = Math.floor(full.length / 2);
    const second = await open();
    await second.store.create(RUN_ID, { type: 'RunCreated', flow: def, createdBy: 'cli' });
    await second.store.append(RUN_ID, full.slice(1, k) as NewEvent[], { expectedSeq: 1 });
    // Pre-seed the sink with the rows the prefix already delivered.
    for (const e of full.slice(0, k)) {
      if (e.type === 'StepSucceeded' && e.node === 'snk') await second.pool.query(`insert into ${SINK} (idempotency_key) values ($1)`, [`${RUN_ID}/${e.node}/${e.itemId}`]);
    }

    const outcome = await executeRun({ runId: RUN_ID, store: second.store, registry: registry(second.pool), signal: new AbortController().signal, workerId: 'w2', expectedSeq: k, flush: FLUSH });
    expect(outcome.status).toBe('succeeded');
    const resumed = await eventsOf(second.store, RUN_ID);

    const steps = (es: typeof full) => es.filter((e) => e.type === 'StepSucceeded').map((e) => `${e.node} ${e.itemId}`).sort();
    expect(steps(resumed)).toEqual(steps(full));
    expect(resumed.map((e) => e.seq)).toEqual(resumed.map((_, i) => i + 1));
    const attempts = resumed.flatMap((e) => (e.type === 'RunStarted' ? [e.attempt] : []));
    expect(attempts.at(-1)).toBeGreaterThan(attempts[0] ?? 0);
    expect(await countSink(second.pool, SINK)).toBe(N);
  });

  it('jsonb key order does not change the canonical hash: the same logical item resumes, a different one fails internal', async () => {
    const def: Flow = flow('f', 'F')
      .source('src', { fn: 'items', out: ANY })
      .map('m', { fn: 'identity', in: ANY, out: ANY })
      .sink('snk', { fn: 'discard', in: ANY })
      .edge('src.out', 'm.in')
      .edge('m.out', 'snk.in')
      .build();
    const logged = { z: 1, a: { y: 2, b: [3, { d: 4, c: 5 }] }, m: 'x' }; // non-sorted keys at every level
    const registryOf = (item: unknown): NodeRegistry => {
      const r = createBuiltins();
      r.source('items', async function* () {
        yield item as never;
      });
      return r;
    };
    const resume = async (item: unknown) => {
      const o = await open();
      const { expectedSeq } = await startRun(o.store, RUN_ID, def);
      const { lastSeq } = await o.store.append(
        RUN_ID,
        [
          { type: 'RunStarted', workerId: 'old', attempt: 1 },
          { type: 'ItemEmitted', node: 'src', itemId: 'src.out#0', value: logged },
        ],
        { expectedSeq },
      );
      return executeRun({ runId: RUN_ID, store: o.store, registry: registryOf(item), signal: new AbortController().signal, workerId: 'w2', expectedSeq: lastSeq, flush: FLUSH });
    };
    expect(await resume({ m: 'x', a: { b: [3, { c: 5, d: 4 }], y: 2 }, z: 1 })).toMatchObject({ status: 'succeeded' });
    expect(await resume({ ...logged, z: 2 })).toMatchObject({ status: 'failed', reason: 'internal' });
  });
});
