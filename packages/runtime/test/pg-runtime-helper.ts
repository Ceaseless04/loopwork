import { migrate } from '@loopwork/eventlog';
import { withTestSchema } from '../../eventlog/test/pg-helper.js';
import { MIGRATIONS_DIR } from '../src/migrations.js';

type Pool = Awaited<ReturnType<typeof withTestSchema>>['pool'];

/** A fresh schema with eventlog + runtime migrations applied; disposed (also on setup failure) via dispose(). */
export async function openRuntimeDb(): Promise<{ pool: Pool; schema: string; dispose(): Promise<void> }> {
  const t = await withTestSchema();
  try {
    await migrate(t.pool, { dirs: [MIGRATIONS_DIR] });
  } catch (e) {
    await t.dispose();
    throw e;
  }
  return { pool: t.pool, schema: t.schema, dispose: () => t.dispose() };
}
