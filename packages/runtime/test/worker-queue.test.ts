import type { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import { pgQueue } from '../src/worker-queue.js';
import { queuePortContract } from './queue-port-contract.js';
import { memoryEnv } from './worker-env.js';

type Call = { text: string; params: unknown[] };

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

describe('pgQueue (stub pool, no database)', () => {
  it('claim issues the slice-1 claim statement and maps the row', async () => {
    const { calls, pool } = stub({ rows: [{ run_id: RUN, attempts: 1, cancel_requested: false }] });
    await expect(pgQueue(pool).claim({ workerId: 'w1', leaseMs: 300 })).resolves.toEqual({ runId: RUN, attempts: 1, cancelRequested: false });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.text).toMatch(/for update skip locked/i);
    expect(calls[0]?.params).toEqual(['w1', 300]);
  });

  it('heartbeat, release and complete each issue one fenced statement and return rowCount === 1', async () => {
    const yes = stub({ rowCount: 1 });
    const q = pgQueue(yes.pool);
    await expect(q.heartbeat({ runId: RUN, workerId: 'w1', leaseMs: 500 })).resolves.toBe(true);
    await expect(q.release({ runId: RUN, workerId: 'w1' })).resolves.toBe(true);
    await expect(q.complete({ runId: RUN, workerId: 'w1' })).resolves.toBe(true);
    expect(yes.calls).toHaveLength(3);
    expect(yes.calls[0]?.params).toEqual([RUN, 'w1', 500]);
    expect(yes.calls[1]?.params).toEqual([RUN, 'w1']);
    expect(yes.calls[2]?.params).toEqual([RUN, 'w1']);
    expect(yes.calls[1]?.text).toMatch(/state = 'queued'/);
    expect(yes.calls[2]?.text).toMatch(/state = 'done'/);
    const no = stub({ rowCount: 0 });
    await expect(pgQueue(no.pool).heartbeat({ runId: RUN, workerId: 'w1', leaseMs: 500 })).resolves.toBe(false);
  });

  it('cancelRequested maps to the one-statement isCancelRequested query', async () => {
    const { calls, pool } = stub({ rows: [{ cancel_requested: true }] });
    await expect(pgQueue(pool).cancelRequested(RUN)).resolves.toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.text).toMatch(/select cancel_requested from jobs where run_id = \$1/i);
    expect(calls[0]?.params).toEqual([RUN]);
  });

  it('touchWorker issues the upsert and the prune (two statements)', async () => {
    const { calls, pool } = stub();
    await expect(pgQueue(pool).touchWorker({ workerId: 'w1', pid: 7, host: 'localhost' })).resolves.toBeUndefined();
    expect(calls).toHaveLength(2);
    expect(calls[0]?.text).toMatch(/insert into workers/i);
    expect(calls[0]?.params).toEqual(['w1', 7, 'localhost']);
    expect(calls[1]?.text).toMatch(/delete from workers/i);
  });
});

describe('WorkerQueue contract on the in-memory double', () => {
  queuePortContract(() => memoryEnv());
});
