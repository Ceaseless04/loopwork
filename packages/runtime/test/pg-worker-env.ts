import { PgStore } from '@loopwork/eventlog';
import { enqueue, requestCancel } from '../src/queue.js';
import { pgQueue } from '../src/worker-queue.js';
import { openRuntimeDb } from './pg-runtime-helper.js';
import type { Env, JobView } from './worker-env.js';

/** PgStore + pgQueue on a fresh schema. */
export async function pgEnv(): Promise<Env> {
  const db = await openRuntimeDb();
  const { pool } = db;
  return {
    store: new PgStore(pool),
    queue: pgQueue(pool),
    enqueue: (runId) => enqueue(pool, runId),
    requestCancel: (runId) => requestCancel(pool, runId),
    async job(runId) {
      const r = await pool.query<{ state: string; lease_owner: string | null; attempts: number; cancel_requested: boolean }>(
        'select state, lease_owner, attempts, cancel_requested from jobs where run_id = $1',
        [runId],
      );
      const row = r.rows[0];
      return row && ({ state: row.state, leaseOwner: row.lease_owner, attempts: row.attempts, cancelRequested: row.cancel_requested } satisfies JobView);
    },
    async steal(runId, newOwner) {
      await pool.query(
        `update jobs set state = 'leased', lease_owner = $2, lease_expires_at = now() + interval '1 day', attempts = attempts + 1 where run_id = $1`,
        [runId, newOwner],
      );
    },
    dispose: () => db.dispose(),
  };
}
