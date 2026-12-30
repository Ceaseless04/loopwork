import type { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import { stalledRuns, touchWorker, workerAlive } from '../src/liveness.js';

type Call = { text: string; params: unknown[] };

// Stub pool: records every statement and answers with the canned rows.
function stub(rows: unknown[] = []) {
  const calls: Call[] = [];
  const pool = {
    query: async (text: string, params: unknown[] = []) => {
      calls.push({ text, params });
      return { rows, rowCount: rows.length };
    },
  } as unknown as Pool;
  return { calls, pool };
}

describe('liveness (stub pool, no database)', () => {
  it('touchWorker issues the upsert, then the prune', async () => {
    const { calls, pool } = stub();
    await expect(touchWorker(pool, { workerId: 'w1', pid: 42, host: 'localhost' })).resolves.toBeUndefined();
    expect(calls).toHaveLength(2);
    expect(calls[0]?.text).toMatch(/insert into workers/i);
    expect(calls[0]?.text).toMatch(/on conflict \(worker_id\) do update/i);
    expect(calls[0]?.text).toMatch(/heartbeat_at/i);
    expect(calls[0]?.params).toEqual(['w1', 42, 'localhost']);
    expect(calls[1]?.text).toMatch(/delete from workers/i);
    expect(calls[1]?.text).toMatch(/heartbeat_at\s*<\s*now\(\)\s*-\s*interval '1 minute'/i);
  });

  it('touchWorker passes null for an omitted pid and host', async () => {
    const { calls, pool } = stub();
    await touchWorker(pool, { workerId: 'w1' });
    expect(calls[0]?.params).toEqual(['w1', null, null]);
  });

  it('workerAlive maps exists to a boolean and defaults to 15000 ms', async () => {
    const yes = stub([{ exists: true }]);
    await expect(workerAlive(yes.pool)).resolves.toBe(true);
    expect(yes.calls).toHaveLength(1);
    expect(yes.calls[0]?.text).toMatch(/heartbeat_at\s*>\s*now\(\)\s*-\s*\$1::float8 \* interval '1 ms'/i);
    expect(yes.calls[0]?.params).toEqual([15_000]);
    const no = stub([{ exists: false }]);
    await expect(workerAlive(no.pool, 100)).resolves.toBe(false);
    expect(no.calls[0]?.params).toEqual([100]);
  });

  it('stalledRuns selects expired leases ordered by expiry and maps rows to run ids', async () => {
    const { calls, pool } = stub([{ run_id: 'r1' }, { run_id: 'r2' }]);
    await expect(stalledRuns(pool)).resolves.toEqual(['r1', 'r2']);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.text).toMatch(/state\s*=\s*'leased'/i);
    expect(calls[0]?.text).toMatch(/lease_expires_at\s*<\s*now\(\)/i);
    expect(calls[0]?.text).toMatch(/order by lease_expires_at/i);
  });
});
