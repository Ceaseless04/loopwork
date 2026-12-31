# Plan: durable-runtime-3-spawn

Spec (bundle brief): `docs/develop/specs/durable-runtime-3-spawn.md`
Source of truth (SPEC wins over the brief): `SPEC-durable-runtime.md`, `SPEC-cli.md` (the `worker` command), `CAPABILITY-MAP.md`, `CONSTRAINTS.md` (never weakened). Earlier slices: `docs/develop/plans/durable-runtime-1-queue.md` (D1-D10), `durable-runtime-2-worker.md` (D11-D17; this plan continues at D18).
Branch `feat/durable-runtime-3-spawn` off `origin/main` (65dc2b3). Slice 3 of 4. Do not push; a human merges.

Read-only for every task: `CONSTRAINTS.md`, `SPEC-*.md`, `CAPABILITY-MAP.md`, `.dependency-cruiser.cjs`, `.github/workflows/ci.yml`, `docker-compose.test.yml`, `eslint.config.js`, `vitest.config.ts`, `pnpm-lock.yaml`, `packages/runtime/package.json`, everything under `packages/runtime/src/` except the new file and `index.ts`, and the public contracts of `@loopwork/eventlog` and `@loopwork/engine`. Never read `node_modules`, `dist`, `coverage`.

## Ask-first review (read this first)

Nothing in this slice needs approval:
- No new dependency (`node:child_process` and `node:fs` only; `pg` already there), so no lockfile change.
- No CI config change: both the unit job and the pg job already run `pnpm build` before tests, which the dist-based child tests need.
- No lease/heartbeat default change (the alive window is `workerAlive`'s existing default, 15_000 = 3 * 5_000), no second queue table, no LISTEN/NOTIFY, no eventlog/engine API change.
- Adds one id, `DR-9`, to `scripts/criteria-map.mjs` `EXPECTED_IDS` (a tightening, "silent" under CONSTRAINTS) and bumps the pinned length in `scripts/test/criteria-map.test.ts` 56 -> 57.

Points to confirm with the owner (they follow the spec text but are judgement calls; none blocks):
1. `ensureWorker` returns `{ started: true }` WITHOUT `workerId` (D19). The spec makes it optional; inventing an env-var handshake (`LOOPWORK_WORKER_ID`) would bind the not-yet-written CLI.
2. There is no `apps/cli` yet, so DR-11's "child exits 0" is proven with a test-only child entry (D20). When the cli module lands, its `worker` command should get the same two assertions.

## Module slices

| # | Branch | Content | Proves |
|---|---|---|---|
| 1, 2 | merged | queue, liveness, `runWorker` | DR-1, DR-2, DR-5..8 (in process), DR-11 (in process) |
| 3 | `feat/durable-runtime-3-spawn` | this plan: `ensureWorker` | DR-9, process-exit half of DR-11 |
| 4 | `feat/durable-runtime-4-crash` | process tests | DR-3, DR-4, DR-8 (SIGTERM), DR-10 |

## Facts checked against the real code

- `workerAlive(pool, withinMs = 15_000)` (`src/liveness.ts`) is one `select exists (...)` on `workers.heartbeat_at`. `runWorker` calls `touchWorker` at startup, so a spawned worker becomes "alive" within a few ms of its pool connecting. It is exported from `src/index.ts`; `ensureWorker` is not yet.
- `runWorker` generates its own `workerId` (`<host>-<pid>-<uuid8>`) when none is given and resolves (does not `process.exit`) on idle exit or `signal` abort. A child entry must map "resolved" to exit code 0 itself.
- PgStore requires UUID run ids. Every run id in the pg test is `randomUUID()` (`test/ids.ts` `rid` is the existing helper; use it as the other pg tests do), and runs are created with `new PgStore(pool).create(id, { type: 'RunCreated', flow, createdBy: 'cli' })` before `enqueue` (jobs FK).
- `.test.ts` runs in the vitest `unit` project (also feeds the 80% changed-line gate; `packages/runtime/src/**` counts), `.pg.test.ts` only in CI's pg job (no Postgres locally; `LOOPWORK_TEST_DATABASE_URL`, `withTestSchema` pins a pool to a throwaway schema through `-c search_path=<schema>`). `scripts/criteria-map.mjs` counts `it('<ID>:` literals in `*.test.ts` files (helper files do not count).
- No existing test spawns a package-level child (the engine's two child tests use `node:child_process` in `bench-stream.test.ts` / `stream-heap.timed.test.ts`; copy their style). Workspace packages resolve each other through `dist/`, so any child that imports `@loopwork/*` or `../dist/index.js` needs `pnpm -r build` first (CI does it; locally run it before `pnpm test`).
- Library code under `packages/*` must not write stdout (floor rule), and that includes test fixtures: fixtures report through files, never `console.log`/`process.stdout.write`. Check `eslint.config.js` (`packages/**` block) for `.mjs`: if lint flags the fixtures, fix the fixture, never the config.

## Design decisions

**D18 `cmd` is spawned verbatim.** `ensureWorker` appends nothing to `cmd`. The "idle exit 10 min for spawned workers" of the spec is the caller's `--idle-exit 600000` in `cmd` (SPEC-cli.md already says the cli passes it), so there is no second default to keep in sync. `cmd[0]` must be a real executable path (`process.execPath` in practice); no `shell: true` (no quoting, no injection surface). An empty `cmd` rejects with a `TypeError`.

**D19 Return value.** `{ started: false }` when `workerAlive(pool)` is true; `{ started: true }` after the child has spawned. No `workerId` (the spec marks it optional and the worker names itself; see Ask-first point 1).

**D20 The detached child, spelled out** (this is the part that must work on Linux CI, WSL and plain Windows):
- `spawn(cmd[0], cmd.slice(1), { detached: true, stdio: 'ignore', windowsHide: true, env: opts.env ?? process.env })` then `child.unref()`.
- Linux/WSL/macOS: `detached` makes the child a session and process-group leader (`setsid`), so it survives the caller exiting, the caller's process group being signalled (Ctrl-C of the CLI) and the terminal hanging up (SIGHUP). `stdio: 'ignore'` means no inherited pipe: the child cannot get EPIPE/SIGPIPE when the caller dies, and the caller's event loop is not held open by it. `unref()` removes the child from the caller's loop.
- Windows: `detached` gives the child its own console and process group so it is not killed with the caller's console; `windowsHide: true` stops a console window from flashing. Windows has no process-group signals, so graceful stop there is slice 4 / the CLI's concern. `.cmd`/`.bat` shims cannot be spawned without a shell (Node refuses since 20.12): `cmd[0]` must be `node.exe` or another real binary, as the cli does with `process.execPath`.
- `spawn` reports failure (ENOENT, EACCES) asynchronously on the `'error'` event, and an unhandled `'error'` would crash the caller. `ensureWorker` therefore awaits whichever of `'spawn'` / `'error'` fires first, rejects with the error in the second case, and attaches no listener afterwards. It does not wait for the child to register in `workers`.
- Known ceiling (comment in code, `ponytail:`): two `ensureWorker` calls milliseconds apart both see "no worker alive" because the child has not yet written its `workers` row, so two workers may start. The spec allows this ("two workers are allowed, the claim is exclusive") and the extra one dies at `--idle-exit`. No in-process dedupe or advisory lock is added.

**D21 Tests prove as much as possible without a database.** `ensureWorker` touches the DB only through `workerAlive`, so a stub pool (`query` answers `{rows:[{exists}]}`) proves the "only if" logic, and the child process is a harmless fixture, `test/fixtures/sleeper.mjs`. The real Postgres is needed only for T3 (a true worker registering in `workers`, a run completing, exit code 0).

**D22 Tests only kill what they started.** Every child is identified by a pid the test read from a file its own fixture wrote inside a per-test `mkdtemp` directory (or, in T3, from the `workers` row of the test's own throwaway schema). Cleanup is `process.kill(pid, 'SIGTERM')` on exactly that pid in `finally`/`afterEach`, never `pkill`, never by name or port, and ESRCH is tolerated. Fixtures also exit on their own after a short timeout (30 s) so a crashed test run cannot leave a process behind. The survival test asserts "still alive" with `process.kill(pid, 0)` (signal 0 is an existence probe on Linux and Windows).

## Task graph

```
T1 ──┬─> T2   (survives the caller, no DB)
     └─> T3   (real worker + exit 0, pg only)
```
T2 and T3 create disjoint new files and share nothing mutable: they may run in parallel after T1. Each task ends with `pnpm check:task` green for its files (T3's `.pg.test.ts` cannot run locally; it must typecheck, lint and be reviewed, and runs in CI's pg job), and one commit.

## T1: `ensureWorker`, export, unit tests with a stub pool and a sleeper child

Depends on: none. Advances: DR-9 (start-one / start-none).

**Files**
- New: `packages/runtime/src/spawn.ts`, `packages/runtime/test/spawn.test.ts`, `packages/runtime/test/fixtures/sleeper.mjs`.
- Edit: `packages/runtime/src/index.ts` (one export line), `packages/runtime/test/index.test.ts` (add `'ensureWorker'` to the sorted name list), `scripts/criteria-map.mjs` (append `'DR-9'` after `'DR-8'`), `scripts/test/criteria-map.test.ts` (length 56 -> 57; add `'DR-9'` to the id list on the DR line).

**Interfaces**
```ts
// src/spawn.ts
import type { Pool } from 'pg';
export type EnsureWorkerOptions = { pool: Pool; cmd: string[]; env?: NodeJS.ProcessEnv };
export function ensureWorker(opts: EnsureWorkerOptions): Promise<{ started: boolean }>;
// uses workerAlive(pool) from ./liveness.js; imports only node:child_process and pg types
```
```js
// test/fixtures/sleeper.mjs : node sleeper.mjs <pidFile>
// writes String(process.pid) to <pidFile>, then keeps the loop alive (setInterval) and exits 0 on SIGTERM or after 30 s.
```

**Steps**
- [ ] Tests first (`spawn.test.ts`, stub pool as in `liveness.test.ts`, per-test `mkdtemp` dir removed in `afterEach`, a `track(pid)` list killed in `afterEach` per D22). Helper `readPid(file)` polls up to 10 s.
- [ ] `it('DR-9: starts exactly one detached worker when none is alive, none when one is', ...)`: stub `exists:false` -> `ensureWorker({pool, cmd:[process.execPath, sleeper, pidFile]})` resolves `{started:true}`, the pid file appears once (read the pid, `process.kill(pid,0)` does not throw), and the stub saw exactly one `workerAlive` statement; stub `exists:true` -> `{started:false}` and a second pid file is never written (wait 300 ms, assert absent).
- [ ] Further cases (plain `it`, not id-named): `ensureWorker` resolves while the child is still running (race it against a 2 s timer, expect the resolve; the caller is not held by the child); a missing executable (`cmd:['/nonexistent/x']`) rejects with an error whose `code` is `ENOENT` and does not crash the test process (no unhandled `'error'`); empty `cmd` rejects with `TypeError`; `env` is honoured (the fixture writes `process.env.LOOPWORK_SPAWN_TEST` to `<pidFile>.env`; assert it equals what was passed, and that without `env` the caller's `process.env` is used); a frozen `cmd` array is accepted and unmodified.
- [ ] Implement `spawn.ts` exactly per D18-D20, including the `ponytail:` ceiling comment and a short comment on the Windows flags. No stdout, no logger (nothing to log).
- [ ] Add the export line to `index.ts`, update `index.test.ts`, `criteria-map.mjs` and its test.
- [ ] `pnpm -r build`, `pnpm check:task` (incl. `node scripts/criteria-map.mjs`, which must now find `DR-9`), commit `T1: ensureWorker ...`.

## T2: the spawned worker survives the caller exiting (no database)

Depends on: T1. Advances: DR-9 (survival).

**Files**
- New: `packages/runtime/test/fixtures/ensure-caller.mjs`, `packages/runtime/test/spawn-survive.test.ts`.

**Interfaces**
```js
// test/fixtures/ensure-caller.mjs : node ensure-caller.mjs <resultFile> <sleeperPath> <pidFile>
// imports { ensureWorker } from '../../dist/index.js'; builds a stub pool {query: async () => ({rows:[{exists:false}]})};
// awaits ensureWorker({pool, cmd:[process.execPath, sleeperPath, pidFile]}); writes JSON.stringify(result) to <resultFile>;
// then returns normally so the process exits by itself (no process.exit, no explicit cleanup): this is the "caller exiting" under test.
```

**Steps**
- [ ] Test: `it('DR-9: the spawned worker survives the caller exiting', ...)` (literal id; 30 s timeout). In a `mkdtemp` dir, `spawn(process.execPath, [callerFixture, ...], { stdio: 'ignore' })` (the caller is NOT detached: it is an ordinary child of the test), await its `'exit'` with code 0, read `<resultFile>` -> `{started:true}`, read the sleeper's pid from `<pidFile>` (poll), assert `process.kill(pid, 0)` still succeeds 500 ms AFTER the caller's exit event and that `pid !== caller.pid`. `finally`: `process.kill(pid, 'SIGTERM')` for that pid only (ESRCH tolerated), wait for it to disappear (poll `kill(pid,0)` throws) so no process outlives the test; the temp dir is removed.
- [ ] The test file starts with a guard that `../dist/index.js` exists (`existsSync`), failing with the message "run `pnpm -r build` first" instead of an opaque child error; it must fail, not skip (floor: no skipped tests).
- [ ] `pnpm -r build`, `pnpm check:task`, commit `T2: ...`.

## T3: a real spawned worker and exit code 0 (Postgres, CI pg job only)

Depends on: T1. Advances: DR-9 (end to end), DR-11 (child exit 0).

**Files**
- New: `packages/runtime/test/fixtures/worker-child.mjs`, `packages/runtime/test/spawn.pg.test.ts`.

**Interfaces**
```js
// test/fixtures/worker-child.mjs : env LOOPWORK_TEST_DATABASE_URL, LOOPWORK_TEST_SCHEMA; argv: --idle-exit <ms> (default 0 = never)
// pool = new pg.Pool({connectionString, options: `-c search_path=${schema}`}); store = new PgStore(pool);
// registry = createBuiltins(); SIGTERM/SIGINT -> abort controller;
// await runWorker({pool, store, registry, leaseMs: 1500, heartbeatMs: 300, pollMs: 100, idleExitMs, signal});
// await pool.end(); then return so the process exits with code 0 (no process.exit). On a rejection: write the error to stderr and set process.exitCode = 1.
// imports: pg (via packages/runtime's own dependency), @loopwork/runtime = ../../dist/index.js, @loopwork/eventlog, @loopwork/engine
```

**Steps**
- [ ] `spawn.pg.test.ts` uses `openRuntimeDb()` (`pg-runtime-helper.ts`) in `beforeEach` / `dispose()` in `afterEach`. Env for children: `{...process.env, LOOPWORK_TEST_SCHEMA: schema}` (the URL variable is already in `process.env`). All run ids are UUIDs (PgStore requires it): `randomUUID()`.
- [ ] `it('DR-9: ensureWorker starts a real detached worker once, and none while it is alive', ...)`: before: `workerAlive` false; `ensureWorker({pool, cmd:[process.execPath, workerChild, '--idle-exit', '0'], env})` -> `{started:true}`; poll until `workerAlive(pool, 3000)` is true; a second `ensureWorker` -> `{started:false}`; `select count(*) from workers` is 1; create a run (`new PgStore(pool).create(id, {type:'RunCreated', flow, createdBy:'cli'})` with `pipelineFlow` from `../../engine/test/helpers.js`, as `worker-scenarios.ts` does), `enqueue(pool, id)`, poll until `jobs.state = 'done'` and the log's last event is `RunSucceeded` (so the spawned process is a genuine, working worker). `finally`: read `pid` from this schema's `workers` row, `process.kill(pid, 'SIGTERM')` on that pid only (ESRCH tolerated), poll until the pid is gone, then dispose the schema (the child must be gone before `drop schema`).
- [ ] `it('DR-11: a worker child with --idle-exit exits 0 on its own', ...)`: plain (non-detached) `spawn(process.execPath, [workerChild, '--idle-exit', '400'], { env, stdio: 'ignore' })`, await `'exit'` within 15 s, assert `code === 0` and `signal === null`; assert the `workers` row it wrote exists (it registered before exiting). Kill nothing unless the 15 s guard trips, then `SIGKILL` that child's own `child.pid` and fail the test.
- [ ] `pnpm -r build`, `pnpm check:task` (typecheck + lint + the criteria map must still find DR-9 and DR-11; the pg test itself cannot run locally and runs in CI's pg job), commit `T3: ...`. State in the commit message that the pg test was not executed locally.

## Acceptance map

All DR-* ids here are counted by `scripts/criteria-map.mjs` (it literals in `*.test.ts`, `.pg.test.ts` included). No `e2e/` Playwright spec: nothing here is UI/HTTP-observable.

| Criterion | Proof | Tasks |
|---|---|---|
| DR-9 starts exactly one detached worker when none is alive, none when one is | unit: `packages/runtime/test/spawn.test.ts` (stub pool + sleeper child); pg: `packages/runtime/test/spawn.pg.test.ts` (real worker registers, second call is a no-op) | T1, T3 |
| DR-9 the spawned process survives the caller exiting | unit: `packages/runtime/test/spawn-survive.test.ts` (caller child exits, grandchild pid still alive; needs `dist/`, no DB) | T2 |
| DR-11 (slice 3 share) an idle worker child exits 0 | pg: `packages/runtime/test/spawn.pg.test.ts` (child process exit code 0 and no signal) | T3 |
| DR-11 (runWorker resolves on idle) | unit-covered by slice 2 (`worker.test.ts`), unchanged | none |

Tests that need the database: only T3's two `it`s. Everything else (the "only if" logic, spawn flags, error path, env, survival after the caller exits) runs in the unit project.
