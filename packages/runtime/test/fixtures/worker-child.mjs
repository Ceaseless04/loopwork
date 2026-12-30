// Test-only worker entry (the CLI does not exist yet). Reports through files/stderr, never stdout.
import { PgStore } from "@loopwork/eventlog";
import { createBuiltins } from "@loopwork/engine";
import pg from "pg";
import { runWorker } from "@loopwork/runtime";

const i = process.argv.indexOf("--idle-exit");
const idleExitMs = i >= 0 ? Number(process.argv[i + 1]) : 0;
const pool = new pg.Pool({
  connectionString: process.env.LOOPWORK_TEST_DATABASE_URL,
  options: `-c search_path=${process.env.LOOPWORK_TEST_SCHEMA}`,
});
const ac = new AbortController();
for (const s of ["SIGTERM", "SIGINT"]) process.on(s, () => ac.abort());
try {
  await runWorker({
    pool,
    store: new PgStore(pool),
    registry: createBuiltins(),
    leaseMs: 1500,
    heartbeatMs: 300,
    pollMs: 100,
    idleExitMs,
    signal: ac.signal,
  });
} catch (e) {
  process.stderr.write(`${e instanceof Error ? e.stack : String(e)}\n`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
