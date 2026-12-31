import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { PgStore } from '@loopwork/eventlog';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eventsOf, pipelineFlow } from '../../engine/test/helpers.js';
import { workerAlive } from '../src/liveness.js';
import { enqueue } from '../src/queue.js';
import { ensureWorker } from '../src/spawn.js';
import { openRuntimeDb } from './pg-runtime-helper.js';

const workerChild = fileURLToPath(new URL('./fixtures/worker-child.mjs', import.meta.url));
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function until(cond: () => boolean | Promise<boolean>, ms = 15_000): Promise<void> {
  const end = performance.now() + ms;
  while (!(await cond()) && performance.now() < end) await sleep(50);
  expect(await cond()).toBe(true);
}

describe('ensureWorker (Postgres, real worker child)', () => {
  let db: Awaited<ReturnType<typeof openRuntimeDb>>;
  beforeEach(async () => {
    db = await openRuntimeDb();
  });
  afterEach(async () => {
    await db.dispose();
  });
  const childEnv = () => ({ ...process.env, LOOPWORK_TEST_SCHEMA: db.schema });

  it('DR-9: ensureWorker starts a real detached worker once, and none while it is alive', async () => {
    const { pool } = db;
    try {
      expect(await workerAlive(pool)).toBe(false);
      const cmd = [process.execPath, workerChild, '--idle-exit', '0'];
      await expect(ensureWorker({ pool, cmd, env: childEnv() })).resolves.toEqual({ started: true });
      await until(() => workerAlive(pool, 3000));
      await expect(ensureWorker({ pool, cmd, env: childEnv() })).resolves.toEqual({ started: false });
      const n = await pool.query<{ n: string }>('select count(*) as n from workers');
      expect(n.rows[0]?.n).toBe('1');

      const id = randomUUID();
      await new PgStore(pool).create(id, { type: 'RunCreated', flow: pipelineFlow({ count: 3 }), createdBy: 'cli' });
      await enqueue(pool, id);
      await until(async () => (await pool.query('select 1 from jobs where run_id = $1 and state = $2', [id, 'done'])).rowCount === 1);
      const events = await eventsOf(new PgStore(pool), id);
      expect(events.at(-1)?.type).toBe('RunSucceeded');
    } finally {
      // Only the pid this test spawned, read from this schema's workers row; it must be gone before drop schema.
      const r = await pool.query<{ pid: number | null }>('select pid from workers');
      for (const { pid } of r.rows) {
        if (pid === null || !Number.isInteger(pid) || pid <= 0) continue;
        try {
          process.kill(pid, 'SIGTERM');
        } catch {
          /* ESRCH */
        }
        const end = performance.now() + 10_000;
        while (isAlive(pid) && performance.now() < end) await sleep(50);
      }
    }
  }, 60_000);

  it('DR-11: a worker child with --idle-exit exits 0 on its own', async () => {
    const child = spawn(process.execPath, [workerChild, '--idle-exit', '400'], { env: childEnv(), stdio: 'ignore' });
    const guard = setTimeout(() => child.kill('SIGKILL'), 15_000);
    try {
      const [code, signal] = await new Promise<[number | null, NodeJS.Signals | null]>((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', (c, s) => resolve([c, s]));
      });
      expect(signal).toBeNull();
      expect(code).toBe(0);
    } finally {
      clearTimeout(guard);
    }
    const n = await db.pool.query<{ n: string }>('select count(*) as n from workers');
    expect(n.rows[0]?.n).toBe('1');
  }, 30_000);
});
