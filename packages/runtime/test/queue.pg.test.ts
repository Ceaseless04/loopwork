import { randomUUID } from 'node:crypto';
import { PgStore } from '@loopwork/eventlog';
import type { Pool } from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { claim, complete, enqueue, heartbeat, isCancelRequested, release, requestCancel } from '../src/queue.js';
import { openRuntimeDb } from './pg-runtime-helper.js';

type Db = Awaited<ReturnType<typeof openRuntimeDb>>;
type First = Parameters<PgStore['create']>[1];

const flow = { version: 1, id: 'f', name: 'F', nodes: {}, edges: [] } as unknown as First['flow'];
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

describe('queue primitives (Postgres)', () => {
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
  type Job = { state: string; attempts: number; lease_owner: string | null; cancel_requested: boolean; lease_expires_at: Date | null };
  const job = async (id: string): Promise<Job | undefined> =>
    (await pool.query<Job>('select state, attempts, lease_owner, cancel_requested, lease_expires_at from jobs where run_id = $1', [id])).rows[0];

  describe('enqueue', () => {
    it('creates a queued job and is idempotent', async () => {
      const id = await newRun();
      await enqueue(pool, id);
      await enqueue(pool, id);
      expect((await pool.query('select 1 from jobs where run_id = $1', [id])).rowCount).toBe(1);
      expect(await job(id)).toMatchObject({ state: 'queued', attempts: 0, lease_owner: null });
    });

    it('requeues a done job with a fresh budget and cleared cancel flag', async () => {
      const id = await newRun();
      await enqueue(pool, id);
      await claim(pool, { workerId: 'w1', leaseMs: 60_000 });
      await requestCancel(pool, id);
      await pool.query('update jobs set attempts = 3 where run_id = $1', [id]);
      expect(await complete(pool, { runId: id, workerId: 'w1' })).toBe(true);
      await enqueue(pool, id);
      expect(await job(id)).toMatchObject({ state: 'queued', attempts: 0, lease_owner: null, cancel_requested: false });
    });

    it('leaves a leased job untouched', async () => {
      const id = await newRun();
      await enqueue(pool, id);
      await claim(pool, { workerId: 'w1', leaseMs: 60_000 });
      await enqueue(pool, id);
      expect(await job(id)).toMatchObject({ state: 'leased', lease_owner: 'w1' });
    });

    it('rejects an unknown run with a foreign key violation', async () => {
      await expect(enqueue(pool, randomUUID())).rejects.toMatchObject({ code: '23503' });
    });
  });

  describe('claim', () => {
    it('returns undefined when the queue is empty', async () => {
      expect(await claim(pool, { workerId: 'w1', leaseMs: 1000 })).toBeUndefined();
    });

    it('claims the oldest available job first and skips future ones', async () => {
      const [a, b, c] = [await newRun(), await newRun(), await newRun()] as [string, string, string];
      for (const id of [a, b, c]) await enqueue(pool, id);
      await pool.query(`update jobs set available_at = now() - interval '10 s' where run_id = $1`, [b]);
      await pool.query(`update jobs set available_at = now() - interval '5 s' where run_id = $1`, [a]);
      await pool.query(`update jobs set available_at = now() + interval '1 hour' where run_id = $1`, [c]);
      expect((await claim(pool, { workerId: 'w1', leaseMs: 60_000 }))?.runId).toBe(b);
      expect((await claim(pool, { workerId: 'w1', leaseMs: 60_000 }))?.runId).toBe(a);
      expect(await claim(pool, { workerId: 'w1', leaseMs: 60_000 })).toBeUndefined();
    });

    it('leases about leaseMs ahead and keeps attempts at 0 on a fresh claim', async () => {
      const id = await newRun();
      await enqueue(pool, id);
      const got = await claim(pool, { workerId: 'w1', leaseMs: 60_000 });
      expect(got).toEqual({ runId: id, attempts: 0, cancelRequested: false });
      const { rows } = await pool.query<{ state: string; owner: string; ahead: number }>(
        `select state, lease_owner as owner, extract(epoch from (lease_expires_at - now())) as ahead from jobs where run_id = $1`,
        [id],
      );
      expect(rows[0]).toMatchObject({ state: 'leased', owner: 'w1' });
      expect(Number(rows[0]?.ahead)).toBeGreaterThan(50);
      expect(Number(rows[0]?.ahead)).toBeLessThanOrEqual(60);
    });

    it('is exclusive: 8 concurrent drainers claim each of 20 runs exactly once', async () => {
      const ids: string[] = [];
      for (let i = 0; i < 20; i++) ids.push(await newRun());
      for (const id of ids) await enqueue(pool, id);
      const drain = async (w: string): Promise<string[]> => {
        const mine: string[] = [];
        for (;;) {
          const c = await claim(pool, { workerId: w, leaseMs: 60_000 });
          if (!c) return mine;
          mine.push(c.runId);
        }
      };
      const all = (await Promise.all(Array.from({ length: 8 }, (_, i) => drain(`w${i}`)))).flat();
      expect(all).toHaveLength(20);
      expect([...all].sort()).toEqual([...ids].sort());
    });

    it('takes over an expired lease and counts it in attempts; release does not count', async () => {
      const id = await newRun();
      await enqueue(pool, id);
      expect((await claim(pool, { workerId: 'w1', leaseMs: 1000 }))?.attempts).toBe(0);
      expect(await claim(pool, { workerId: 'w2', leaseMs: 1000 })).toBeUndefined();
      await sleep(1200);
      expect(await claim(pool, { workerId: 'w2', leaseMs: 1000 })).toMatchObject({ runId: id, attempts: 1 });
      expect(await claim(pool, { workerId: 'w3', leaseMs: 1000 })).toBeUndefined();
      await sleep(1200);
      expect(await claim(pool, { workerId: 'w3', leaseMs: 60_000 })).toMatchObject({ runId: id, attempts: 2 });
      expect(await release(pool, { runId: id, workerId: 'w3' })).toBe(true);
      expect(await claim(pool, { workerId: 'w4', leaseMs: 60_000 })).toMatchObject({ runId: id, attempts: 2 });
    });

    it('a released job is re-claimed at once with attempts unchanged', async () => {
      const id = await newRun();
      await enqueue(pool, id);
      await claim(pool, { workerId: 'w1', leaseMs: 60_000 });
      expect(await release(pool, { runId: id, workerId: 'w1' })).toBe(true);
      expect(await job(id)).toMatchObject({ state: 'queued', lease_owner: null, lease_expires_at: null });
      expect(await claim(pool, { workerId: 'w2', leaseMs: 60_000 })).toMatchObject({ runId: id, attempts: 0 });
    });
  });

  describe('fencing', () => {
    it('after takeover the old owner cannot heartbeat, release or complete; the new owner can', async () => {
      const id = await newRun();
      await enqueue(pool, id);
      await claim(pool, { workerId: 'old', leaseMs: 1000 });
      await sleep(1200);
      await claim(pool, { workerId: 'new', leaseMs: 5000 });
      const before = (await job(id))?.lease_expires_at?.getTime() ?? 0;
      expect(await heartbeat(pool, { runId: id, workerId: 'old', leaseMs: 60_000 })).toBe(false);
      expect(await release(pool, { runId: id, workerId: 'old' })).toBe(false);
      expect(await complete(pool, { runId: id, workerId: 'old' })).toBe(false);
      expect(await job(id)).toMatchObject({ state: 'leased', lease_owner: 'new' });
      expect((await job(id))?.lease_expires_at?.getTime()).toBe(before);
      expect(await heartbeat(pool, { runId: id, workerId: 'new', leaseMs: 60_000 })).toBe(true);
      expect((await job(id))?.lease_expires_at?.getTime() ?? 0).toBeGreaterThan(before);
      expect(await complete(pool, { runId: id, workerId: 'new' })).toBe(true);
      expect(await job(id)).toMatchObject({ state: 'done', lease_owner: null, lease_expires_at: null });
      expect(await claim(pool, { workerId: 'w9', leaseMs: 1000 })).toBeUndefined();
    });
  });

  describe('isCancelRequested', () => {
    it('is false on a fresh job, true after requestCancel, false for an unknown run', async () => {
      const id = await newRun();
      await enqueue(pool, id);
      expect(await isCancelRequested(pool, id)).toBe(false);
      await requestCancel(pool, id);
      expect(await isCancelRequested(pool, id)).toBe(true);
      expect(await isCancelRequested(pool, randomUUID())).toBe(false);
    });

    it('is false again after enqueue requeues a done job', async () => {
      const id = await newRun();
      await enqueue(pool, id);
      await claim(pool, { workerId: 'w1', leaseMs: 60_000 });
      await requestCancel(pool, id);
      await complete(pool, { runId: id, workerId: 'w1' });
      await enqueue(pool, id);
      expect(await isCancelRequested(pool, id)).toBe(false);
    });
  });

  describe('requestCancel', () => {
    it('sets the flag and the next claim reports cancelRequested', async () => {
      const id = await newRun();
      await enqueue(pool, id);
      await requestCancel(pool, id);
      expect((await job(id))?.cancel_requested).toBe(true);
      expect(await claim(pool, { workerId: 'w1', leaseMs: 60_000 })).toEqual({ runId: id, attempts: 0, cancelRequested: true });
    });

    it('is a silent no-op on a done job and on an unknown run', async () => {
      const id = await newRun();
      await enqueue(pool, id);
      await claim(pool, { workerId: 'w1', leaseMs: 60_000 });
      await complete(pool, { runId: id, workerId: 'w1' });
      await expect(requestCancel(pool, id)).resolves.toBeUndefined();
      expect((await job(id))?.cancel_requested).toBe(false);
      await expect(requestCancel(pool, randomUUID())).resolves.toBeUndefined();
    });
  });
});
