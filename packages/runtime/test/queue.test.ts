import type { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import { claim, complete, enqueue, heartbeat, isCancelRequested, release, requestCancel } from '../src/queue.js';

type Call = { text: string; params: unknown[] };

// Stub pool: records every statement and answers with the canned result.
function stub(result: { rows?: unknown[]; rowCount?: number } = {}) {
  const calls: Call[] = [];
  const pool = {
    query: async (text: string, params: unknown[] = []) => {
      calls.push({ text, params });
      return { rows: result.rows ?? [], rowCount: result.rowCount ?? (result.rows ?? []).length };
    },
  } as unknown as Pool;
  return { calls, pool };
}

const RUN = '00000000-0000-4000-8000-000000000001';

describe('queue (stub pool, no database)', () => {
  it('enqueue issues one upsert that only restarts done jobs', async () => {
    const { calls, pool } = stub();
    await expect(enqueue(pool, RUN)).resolves.toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.text).toMatch(/insert into jobs/i);
    expect(calls[0]?.text).toMatch(/on conflict \(run_id\) do update/i);
    expect(calls[0]?.text).toMatch(/where jobs\.state\s*=\s*'done'/i);
    expect(calls[0]?.params).toEqual([RUN]);
  });

  it('requestCancel issues one update that skips done jobs', async () => {
    const { calls, pool } = stub();
    await expect(requestCancel(pool, RUN)).resolves.toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.text).toMatch(/update jobs set cancel_requested\s*=\s*true/i);
    expect(calls[0]?.text).toMatch(/state\s*<>\s*'done'/i);
    expect(calls[0]?.params).toEqual([RUN]);
  });

  it('claim passes workerId then leaseMs as a number and maps the row to camelCase', async () => {
    const { calls, pool } = stub({ rows: [{ run_id: RUN, attempts: 2, cancel_requested: true }] });
    await expect(claim(pool, { workerId: 'w1', leaseMs: 300 })).resolves.toEqual({ runId: RUN, attempts: 2, cancelRequested: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.text).toMatch(/for update skip locked/i);
    expect(calls[0]?.text).toMatch(/\$2::float8 \* interval '1 ms'/);
    expect(calls[0]?.params).toEqual(['w1', 300]);
  });

  it('claim returns undefined when no row is returned', async () => {
    const { pool } = stub({ rows: [] });
    await expect(claim(pool, { workerId: 'w1', leaseMs: 300 })).resolves.toBeUndefined();
  });

  it('heartbeat extends the lease fenced by owner and returns rowCount === 1', async () => {
    const yes = stub({ rowCount: 1 });
    await expect(heartbeat(yes.pool, { runId: RUN, workerId: 'w1', leaseMs: 500 })).resolves.toBe(true);
    expect(yes.calls).toHaveLength(1);
    expect(yes.calls[0]?.text).toMatch(/lease_expires_at\s*=\s*now\(\)\s*\+\s*\$3::float8 \* interval '1 ms'/);
    expect(yes.calls[0]?.text).toMatch(/run_id\s*=\s*\$1 and lease_owner\s*=\s*\$2 and state\s*=\s*'leased'/);
    expect(yes.calls[0]?.params).toEqual([RUN, 'w1', 500]);
    const no = stub({ rowCount: 0 });
    await expect(heartbeat(no.pool, { runId: RUN, workerId: 'w1', leaseMs: 500 })).resolves.toBe(false);
  });

  it('release requeues without touching attempts and returns rowCount === 1', async () => {
    const yes = stub({ rowCount: 1 });
    await expect(release(yes.pool, { runId: RUN, workerId: 'w1' })).resolves.toBe(true);
    expect(yes.calls).toHaveLength(1);
    expect(yes.calls[0]?.text).toMatch(/state\s*=\s*'queued'/);
    expect(yes.calls[0]?.text).not.toMatch(/attempts/);
    expect(yes.calls[0]?.text).toMatch(/lease_owner\s*=\s*\$2 and state\s*=\s*'leased'/);
    expect(yes.calls[0]?.params).toEqual([RUN, 'w1']);
    await expect(release(stub({ rowCount: 0 }).pool, { runId: RUN, workerId: 'w1' })).resolves.toBe(false);
  });

  it('complete marks done fenced by owner and returns rowCount === 1', async () => {
    const yes = stub({ rowCount: 1 });
    await expect(complete(yes.pool, { runId: RUN, workerId: 'w1' })).resolves.toBe(true);
    expect(yes.calls).toHaveLength(1);
    expect(yes.calls[0]?.text).toMatch(/state\s*=\s*'done'/);
    expect(yes.calls[0]?.text).toMatch(/lease_owner\s*=\s*\$2 and state\s*=\s*'leased'/);
    expect(yes.calls[0]?.params).toEqual([RUN, 'w1']);
    await expect(complete(stub({ rowCount: 0 }).pool, { runId: RUN, workerId: 'w1' })).resolves.toBe(false);
  });

  it('isCancelRequested issues one select with [runId] and returns the row boolean', async () => {
    const { calls, pool } = stub({ rows: [{ cancel_requested: true }] });
    await expect(isCancelRequested(pool, RUN)).resolves.toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.text).toMatch(/select cancel_requested from jobs where run_id\s*=\s*\$1/i);
    expect(calls[0]?.params).toEqual([RUN]);
    const no = stub({ rows: [{ cancel_requested: false }] });
    await expect(isCancelRequested(no.pool, RUN)).resolves.toBe(false);
  });

  it('isCancelRequested is false when no row exists', async () => {
    const { pool } = stub({ rows: [] });
    await expect(isCancelRequested(pool, RUN)).resolves.toBe(false);
  });

  it('isCancelRequested propagates a rejection', async () => {
    const boom = new Error('boom');
    const pool = { query: async () => { throw boom; } } as unknown as Pool;
    await expect(isCancelRequested(pool, RUN)).rejects.toBe(boom);
  });

  it('a rejected query propagates unchanged', async () => {
    const boom = new Error('boom');
    const pool = { query: async () => { throw boom; } } as unknown as Pool;
    await expect(enqueue(pool, RUN)).rejects.toBe(boom);
    await expect(requestCancel(pool, RUN)).rejects.toBe(boom);
    await expect(claim(pool, { workerId: 'w', leaseMs: 1 })).rejects.toBe(boom);
    await expect(heartbeat(pool, { runId: RUN, workerId: 'w', leaseMs: 1 })).rejects.toBe(boom);
    await expect(release(pool, { runId: RUN, workerId: 'w' })).rejects.toBe(boom);
    await expect(complete(pool, { runId: RUN, workerId: 'w' })).rejects.toBe(boom);
  });
});
