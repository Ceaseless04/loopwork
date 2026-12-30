import type { Pool } from 'pg';

export type Claimed = { runId: string; attempts: number; cancelRequested: boolean };

type Lease = { runId: string; workerId: string };

export async function enqueue(pool: Pool, runId: string): Promise<void> {
  await pool.query(
    `insert into jobs (run_id, state) values ($1, 'queued')
     on conflict (run_id) do update set state = 'queued', attempts = 0, lease_owner = null,
       lease_expires_at = null, available_at = now(), cancel_requested = false
     where jobs.state = 'done'`,
    [runId],
  );
}

export async function requestCancel(pool: Pool, runId: string): Promise<void> {
  await pool.query(`update jobs set cancel_requested = true where run_id = $1 and state <> 'done'`, [runId]);
}

// An expired lease is a crash: claiming it is a takeover and bumps attempts.
export async function claim(pool: Pool, o: { workerId: string; leaseMs: number }): Promise<Claimed | undefined> {
  const res = await pool.query<{ run_id: string; attempts: number; cancel_requested: boolean }>(
    `update jobs set state = 'leased', lease_owner = $1, lease_expires_at = now() + $2::float8 * interval '1 ms',
       attempts = attempts + (state = 'leased')::int
     where run_id = (select run_id from jobs
                     where (state = 'queued' or (state = 'leased' and lease_expires_at < now())) and available_at <= now()
                     order by available_at for update skip locked limit 1)
     returning run_id, attempts, cancel_requested`,
    [o.workerId, o.leaseMs],
  );
  const row = res.rows[0];
  return row && { runId: row.run_id, attempts: row.attempts, cancelRequested: row.cancel_requested };
}

export async function heartbeat(pool: Pool, o: Lease & { leaseMs: number }): Promise<boolean> {
  const res = await pool.query(
    `update jobs set lease_expires_at = now() + $3::float8 * interval '1 ms'
     where run_id = $1 and lease_owner = $2 and state = 'leased'`,
    [o.runId, o.workerId, o.leaseMs],
  );
  return res.rowCount === 1;
}

export async function release(pool: Pool, o: Lease): Promise<boolean> {
  const res = await pool.query(
    `update jobs set state = 'queued', lease_owner = null, lease_expires_at = null
     where run_id = $1 and lease_owner = $2 and state = 'leased'`,
    [o.runId, o.workerId],
  );
  return res.rowCount === 1;
}

export async function complete(pool: Pool, o: Lease): Promise<boolean> {
  const res = await pool.query(
    `update jobs set state = 'done', lease_owner = null, lease_expires_at = null
     where run_id = $1 and lease_owner = $2 and state = 'leased'`,
    [o.runId, o.workerId],
  );
  return res.rowCount === 1;
}

export async function isCancelRequested(pool: Pool, runId: string): Promise<boolean> {
  const res = await pool.query<{ cancel_requested: boolean }>(`select cancel_requested from jobs where run_id = $1`, [runId]);
  return res.rows[0]?.cancel_requested ?? false;
}
