import { PgStore, migrate } from '@loopwork/eventlog';
import { withTestSchema } from '../../eventlog/test/pg-helper.js';

type Pool = Awaited<ReturnType<typeof withTestSchema>>['pool'];

/** A fresh schema with migrations applied and a PgStore on it; disposed (also on setup failure) via dispose(). */
export async function openPgRun(): Promise<{ store: PgStore; pool: Pool; dispose(): Promise<void> }> {
  const t = await withTestSchema();
  try {
    await migrate(t.pool);
  } catch (e) {
    await t.dispose();
    throw e;
  }
  return { store: new PgStore(t.pool), pool: t.pool, dispose: () => t.dispose() };
}

/** The sink table the pgIdempotent built-in writes to (column name fixed by D34). */
export async function createSinkTable(pool: Pool, name: string): Promise<void> {
  await pool.query(`create table ${name} (idempotency_key text primary key)`);
}

export async function countSink(pool: Pool, name: string): Promise<number> {
  const r = await pool.query(`select count(*)::int as n from ${name}`);
  return (r.rows[0] as { n: number }).n;
}
