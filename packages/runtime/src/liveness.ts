import type { Pool } from 'pg';

// Upsert this worker's heartbeat, then prune workers silent for over a minute.
export async function touchWorker(pool: Pool, o: { workerId: string; pid?: number; host?: string }): Promise<void> {
  await pool.query(
    `insert into workers (worker_id, pid, host, started_at, heartbeat_at) values ($1, $2, $3, now(), now())
     on conflict (worker_id) do update set pid = excluded.pid, host = excluded.host, heartbeat_at = now()`,
    [o.workerId, o.pid ?? null, o.host ?? null],
  );
  await pool.query(`delete from workers where heartbeat_at < now() - interval '1 minute'`);
}

export async function workerAlive(pool: Pool, withinMs = 15_000): Promise<boolean> {
  const res = await pool.query<{ exists: boolean }>(
    `select exists (select 1 from workers where heartbeat_at > now() - $1::float8 * interval '1 ms')`,
    [withinMs],
  );
  return res.rows[0]?.exists === true;
}

export async function stalledRuns(pool: Pool): Promise<string[]> {
  const res = await pool.query<{ run_id: string }>(
    `select run_id from jobs where state = 'leased' and lease_expires_at < now() order by lease_expires_at`,
  );
  return res.rows.map((r) => r.run_id);
}
