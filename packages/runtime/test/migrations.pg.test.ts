import { SchemaTooNewError, migrate } from '@loopwork/eventlog';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { withTestSchema } from '../../eventlog/test/pg-helper.js';
import type { TestSchema } from '../../eventlog/test/pg-helper.js';
import { MIGRATIONS_DIR } from '../src/migrations.js';

describe('002_queue migration', () => {
  let t: TestSchema;
  beforeEach(async () => {
    t = await withTestSchema();
  });
  afterEach(async () => {
    await t.dispose();
  });

  const cols = async (table: string): Promise<string[]> =>
    (
      await t.pool.query<{ c: string }>(
        `select column_name || ' ' || data_type || ' ' || is_nullable as c from information_schema.columns
         where table_schema = $1 and table_name = $2 order by column_name`,
        [t.schema, table],
      )
    ).rows.map((r) => r.c);

  it('applies versions 1 and 2 once, then is a no-op', async () => {
    expect(await migrate(t.pool, { dirs: [MIGRATIONS_DIR] })).toEqual({ applied: [1, 2] });
    expect(await migrate(t.pool, { dirs: [MIGRATIONS_DIR] })).toEqual({ applied: [] });
  });

  it('creates jobs and workers with the spec columns and the partial jobs_claim index', async () => {
    await migrate(t.pool, { dirs: [MIGRATIONS_DIR] });
    expect(await cols('jobs')).toEqual([
      'attempts integer NO',
      'available_at timestamp with time zone NO',
      'cancel_requested boolean NO',
      'lease_expires_at timestamp with time zone YES',
      'lease_owner text YES',
      'run_id uuid NO',
      'state text NO',
    ]);
    expect(await cols('workers')).toEqual([
      'heartbeat_at timestamp with time zone NO',
      'host text YES',
      'pid integer YES',
      'started_at timestamp with time zone NO',
      'worker_id text NO',
    ]);
    const idx = await t.pool.query<{ indexdef: string }>(
      `select indexdef from pg_indexes where schemaname = $1 and indexname = 'jobs_claim'`,
      [t.schema],
    );
    expect(idx.rows[0]?.indexdef).toMatch(/\(available_at\)/);
    expect(idx.rows[0]?.indexdef).toMatch(/WHERE .*state.*queued.*leased/);
  });

  it('rejects a job for an unknown run (FK)', async () => {
    await migrate(t.pool, { dirs: [MIGRATIONS_DIR] });
    await expect(t.pool.query(`insert into jobs (run_id, state) values ($1, 'queued')`, [randomUUID()])).rejects.toMatchObject({ code: '23503' });
  });

  it('a plain migrate(pool) after 002 is applied throws SchemaTooNewError', async () => {
    await migrate(t.pool, { dirs: [MIGRATIONS_DIR] });
    await expect(migrate(t.pool)).rejects.toBeInstanceOf(SchemaTooNewError);
  });

  it('four concurrent migrations apply [1, 2] exactly once', async () => {
    const results = await Promise.all([1, 2, 3, 4].map(() => migrate(t.pool, { dirs: [MIGRATIONS_DIR] })));
    expect(results.flatMap((r) => r.applied).sort()).toEqual([1, 2]);
  });
});
