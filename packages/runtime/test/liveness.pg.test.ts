import { randomUUID } from 'node:crypto';
import { PgStore } from '@loopwork/eventlog';
import type { Pool } from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { stalledRuns, touchWorker, workerAlive } from '../src/liveness.js';
import { claim, enqueue, heartbeat } from '../src/queue.js';
import { openRuntimeDb } from './pg-runtime-helper.js';

type Db = Awaited<ReturnType<typeof openRuntimeDb>>;
type First = Parameters<PgStore['create']>[1];

const flow = { version: 1, id: 'f', name: 'F', nodes: {}, edges: [] } as unknown as First['flow'];
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

describe('liveness (Postgres)', () => {
  let db: Db;
  let pool: Pool;
  beforeEach(async () => {
    db = await openRuntimeDb();
    pool = db.pool;
  });
  afterEach(async () => {
    await db.dispose();
  });

  const newRun = async (): Promise<string> => {
    const id = randomUUID();
    await new PgStore(pool).create(id, { type: 'RunCreated', flow, createdBy: 'cli' });
    return id;
  };
  type W = { worker_id: string; pid: number | null; host: string | null; started_at: Date; heartbeat_at: Date };
  const workers = async (): Promise<W[]> => (await pool.query<W>('select * from workers order by worker_id')).rows;

  describe('touchWorker', () => {
    it('inserts a row, then updates heartbeat_at and keeps started_at', async () => {
      await touchWorker(pool, { workerId: 'w1', pid: 7, host: 'localhost' });
      const first = (await workers())[0];
      expect(first).toMatchObject({ worker_id: 'w1', pid: 7, host: 'localhost' });
      await sleep(50);
      await touchWorker(pool, { workerId: 'w1', pid: 8, host: '127.0.0.1' });
      const rows = await workers();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ pid: 8, host: '127.0.0.1' });
      expect(rows[0]?.started_at).toEqual(first?.started_at);
      expect(rows[0]?.heartbeat_at.getTime()).toBeGreaterThan(first?.heartbeat_at.getTime() ?? Infinity);
    });

    it('prunes rows older than a minute and keeps fresh ones', async () => {
      await pool.query(
        `insert into workers (worker_id, started_at, heartbeat_at)
         values ('old', now() - interval '10 minutes', now() - interval '2 minutes'),
                ('fresh', now(), now() - interval '10 seconds')`,
      );
      await touchWorker(pool, { workerId: 'me' });
      expect((await workers()).map((w) => w.worker_id)).toEqual(['fresh', 'me']);
    });
  });

  describe('workerAlive', () => {
    it('is false on an empty table and true right after a touch', async () => {
      expect(await workerAlive(pool)).toBe(false);
      await touchWorker(pool, { workerId: 'w1' });
      expect(await workerAlive(pool)).toBe(true);
    });

    it('honours withinMs: stale after the window, alive again after a new touch', async () => {
      await touchWorker(pool, { workerId: 'w1' });
      await sleep(1_500);
      expect(await workerAlive(pool, 500)).toBe(false);
      expect(await workerAlive(pool)).toBe(true);
      await touchWorker(pool, { workerId: 'w1' });
      expect(await workerAlive(pool, 500)).toBe(true);
    });

    it('defaults to 15 s', async () => {
      await pool.query(`insert into workers (worker_id, started_at, heartbeat_at) values ('w1', now(), now() - interval '10 seconds')`);
      expect(await workerAlive(pool)).toBe(true);
      await pool.query(`update workers set heartbeat_at = now() - interval '20 seconds'`);
      expect(await workerAlive(pool)).toBe(false);
    });
  });

  describe('stalledRuns', () => {
    it('is empty for queued, done and live-leased jobs', async () => {
      const queued = await newRun();
      const done = await newRun();
      const live = await newRun();
      await enqueue(pool, queued);
      await pool.query(`insert into jobs (run_id, state) values ($1, 'done')`, [done]);
      await enqueue(pool, live);
      await claim(pool, { workerId: 'w1', leaseMs: 60_000 });
      expect(await stalledRuns(pool)).toEqual([]);
    });

    it('appears only once the lease has expired', async () => {
      const id = await newRun();
      await enqueue(pool, id);
      await claim(pool, { workerId: 'w1', leaseMs: 2_000 });
      await sleep(300);
      expect(await stalledRuns(pool)).toEqual([]);
      await sleep(2_500);
      expect(await stalledRuns(pool)).toEqual([id]);
    });

    it('is empty again after a heartbeat extends the lease', async () => {
      const id = await newRun();
      await enqueue(pool, id);
      await claim(pool, { workerId: 'w1', leaseMs: 2_000 });
      await sleep(1_000);
      // extend while still live; heartbeat renews with the same lease length
      expect(await heartbeat(pool, { runId: id, workerId: 'w1', leaseMs: 60_000 })).toBe(true);
      await sleep(1_500);
      expect(await stalledRuns(pool)).toEqual([]);
    });

    it('is empty after takeover by a live second worker', async () => {
      const id = await newRun();
      await enqueue(pool, id);
      await claim(pool, { workerId: 'w1', leaseMs: 1_000 });
      await sleep(2_000);
      expect(await stalledRuns(pool)).toEqual([id]);
      expect(await claim(pool, { workerId: 'w2', leaseMs: 60_000 })).toMatchObject({ runId: id, attempts: 1 });
      expect(await stalledRuns(pool)).toEqual([]);
    });

    it('orders by lease_expires_at', async () => {
      const a = await newRun();
      const b = await newRun();
      await pool.query(
        `insert into jobs (run_id, state, lease_owner, lease_expires_at) values
           ($1, 'leased', 'w1', now() - interval '1 minute'),
           ($2, 'leased', 'w1', now() - interval '2 minutes')`,
        [a, b],
      );
      expect(await stalledRuns(pool)).toEqual([b, a]);
    });
  });
});
