# Plan: durable-runtime-1-queue

Spec (bundle brief): `docs/develop/specs/durable-runtime-1-queue.md`
Source of truth (SPEC wins over the brief): `SPEC-durable-runtime.md`, `CAPABILITY-MAP.md` (repo-wide conventions), `CONSTRAINTS.md` (never weakened).
Branch `feat/durable-runtime-1-queue` off `origin/main` (f68362d). Slice 1 of 4. Do not push; a human merges.

Read-only for every task: `CONSTRAINTS.md`, `SPEC-*.md`, `CAPABILITY-MAP.md`, `.dependency-cruiser.cjs`, `.github/workflows/ci.yml`, `docker-compose.test.yml`, `eslint.config.js`, `docs/adr/*`, public contracts of `@loopwork/graph` / `@loopwork/eventlog` / `@loopwork/engine`. Never read the lockfile, `node_modules`, `dist`, `coverage`.

## Module slices (PR-sized, in order)

| # | Branch | Content | Proves |
|---|---|---|---|
| 1 | `feat/durable-runtime-1-queue` | this plan: scaffold, migration 002, `queue.ts`, `liveness.ts` | building blocks only |
| 2 | `feat/durable-runtime-2-worker` | `worker.ts` `runWorker` in process: claim loop, `RunStarted` handled by `executeRun`, lease-fencing store wrapper, heartbeat, cancel poll, crash-loop, graceful stop (abort signal), `idleExitMs`, `workers` upsert; `index.ts` exports | DR-1, DR-2, DR-5, DR-6, DR-7, DR-11, in-process half of DR-8 |
| 3 | `feat/durable-runtime-3-spawn` | `spawn.ts` `ensureWorker` (`detached`, `unref`, `workerAlive` gate), 10 min default `idleExitMs` for spawned workers | DR-9 (`*.e2e.test.ts`) |
| 4 | `feat/durable-runtime-4-crash` | process tests: worker entry fixture, `kill -9` takeover, SIGSTOP/SIGCONT zombie, SIGTERM release, `stalledRuns` after `kill -9`, 2k-item scale | DR-3, DR-4, DR-8 (SIGTERM), DR-10; needs the CI `e2e` job to get Postgres and a build (CI config, ask first) |

Slice 2 design points already found (so slice 1 does not paint into a corner, details belong to slice 2's plan):
- `executeRun` appends its own `RunStarted{workerId, attempt: state.attempt + 1}` using `opts.expectedSeq`. The SPEC's worker step 1 ("append `RunStarted`") must therefore NOT be done by the worker or the log gets two. The worker folds only to get `lastSeq`.
- `executeRun` turns an abort of `opts.signal` into a terminal `RunCancelled`. Aborting it on a lost lease would write a wrong terminal event if no other worker has appended yet. Slice 2 needs a lease-fencing `EventStore` wrapper (check `lease_owner` before append, throw `SeqConflictError` so the recorder reports `fenced`). A pre-check is not atomic with the append; an atomic fence needs an `eventlog` API change (ask first). Decide in slice 2.
- `jobs.attempts` (takeovers) and the log's `RunStarted.attempt` are different counters; the SPEC compares only `jobs.attempts` to `maxTakeovers`.

## Facts checked against the code (spec vs reality)

- `migrate(pool, { dirs })` (`packages/eventlog/src/migrate.ts`): loads the eventlog's own `migrations/` PLUS every dir in `opts.dirs` on EVERY call, orders by numeric version, throws `MigrationConflictError` on a duplicate version and `SchemaTooNewError` when the database has a version the calling code does not know. There is no "registered directory list": each caller passes `dirs` itself. Consequence: once `002` is applied, a plain `migrate(pool)` (eventlog alone) throws `E_SCHEMA_NEWER`, so every process that migrates a database that also ran runtime (run-service, CLI `init`/`doctor`, tests) must pass `{ dirs: [MIGRATIONS_DIR] }`. Hence this slice exports `MIGRATIONS_DIR` from `@loopwork/runtime`; `run-service` (later module) owns the call. Each migration runs in its own transaction with its `schema_migrations` row; a pool with `max: 1` works.
- Pg tests: root `vitest.config.ts` project `pg` = `**/*.pg.test.ts`; `pnpm test:pg` runs them all from the repo root; per-package `test:pg` mirrors eventlog's script. Each test makes its own throwaway schema via `packages/eventlog/test/pg-helper.ts` (`withTestSchema`, needs `LOOPWORK_TEST_DATABASE_URL`, throws when unset). CI job `pg` (`ci.yml`) runs a `postgres:16` service on `127.0.0.1:55432`, `pnpm build`, `pnpm test:pg`: no CI change needed for slice 1. Local: `docker-compose.test.yml`; Docker is not available inside this WSL distro, and the distro's PostgreSQL 14 (port 5432) rejects the test credentials and peer auth, so local pg runs are not possible without creating a role (a system change not done here). Pg tests are verified by the CI `pg` job; say "pg tests not run locally" in the PR if so.
- Changed-line coverage gate (`scripts/changed-line-coverage.mjs`, CI `task` job) runs the UNIT project only. `packages/runtime/src/**` is measured, so pg-only tests leave every changed line uncovered and the 80% gate would fail. Hence each src file also gets a stub-pool unit test (pattern: `packages/eventlog/test/pg-store-nul.test.ts`) that asserts the SQL text/params and the row-to-result mapping.
- `scripts/criteria-map.mjs` matches only `it('<ID>:`. Slice 1 adds no DR id (see acceptance map).
- Existing config already fits: workspace glob `packages/*`, root `tsconfig.json` includes `packages/*/src` and `packages/*/test`, `.dependency-cruiser.cjs` already defines `runtime` and rule 5, eslint `packages/**` rules apply, `pnpm -r build|typecheck` pick the package up. No edit to `.dependency-cruiser.cjs`, `eslint.config.js`, `vitest.config.ts` or `ci.yml` in slice 1.

## Conventions

- TDD inside each task: write the named tests first, see them fail for the right reason, then implement. A task is committed only green, with its tests.
- Environment per command: `export PATH=/root/work/loopwork-wt-phase1-foundation/.tools/bin:/root/.nvm/versions/node/v22.23.3/bin:$PATH`, `cd /root/work/loopwork-wt-durable-runtime`. First run in this worktree: `pnpm install --frozen-lockfile` is NOT enough because the new package changes the workspace; run `pnpm install` once (offline-capable, already-locked packages only) so `pnpm-lock.yaml` gains the `packages/runtime` importer, then `pnpm -r build`.
- Gate after EVERY task: `pnpm --filter @loopwork/runtime test`, `pnpm typecheck`, `pnpm lint`, `pnpm check:arch`, `scripts/floor-guard.sh`. Last task runs `pnpm check:task` (< 90 s) and `node scripts/criteria-map.mjs`.
- Floor-guard: no `.skip`, no `console`/stdout in `packages/*/src`, no suppression comments, no `TODO` stubs, no `any`.
- Style: kebab-case files, named exports only, `.js` suffix on relative imports, library code never writes stdout, thrown errors carry a stable `code`.
- Real-time pg tests (leases) use short real durations (`leaseMs: 300`) per the SPEC; no fake timers (Postgres computes `now()`).
- Commit per task; message names the task id and ends with `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>`.

## Decisions fixed by this plan

- D1 Package name `@loopwork/runtime`, dependencies: `pg` and `@loopwork/eventlog` (`workspace:*`) as dependencies, `@types/pg` as devDependency, all at the versions `packages/eventlog/package.json` already uses (`pg ^8.23.1`, `@types/pg ^8.23.1`). No `@loopwork/engine` / `@loopwork/graph` dependency in slice 1 (nothing imports them yet; slice 2 adds engine). No new third-party package.
- D2 `MIGRATIONS_DIR` mirrors eventlog's `OWN_DIR`: `fileURLToPath(new URL('../migrations/', import.meta.url))`, valid from `src/` and `dist/`. `package.json` `files: ["dist", "migrations"]`.
- D3 SQL is the SPEC's, verbatim, except two mechanical points the implementer verifies against Postgres: the lease interval is `$n::float8 * interval '1 ms'` (type inference), and `claim` returns camelCase (`runId`, `attempts`, `cancelRequested`).
- D4 `enqueue` (spec silent on details): `insert into jobs (run_id, state) values ($1, 'queued') on conflict (run_id) do update set state='queued', attempts=0, lease_owner=null, lease_expires_at=null, available_at=now(), cancel_requested=false where jobs.state='done'`. A queued or leased job is left untouched (idempotent); a done job restarts with a fresh takeover budget and a cleared cancel flag. An unknown `run_id` fails with the FK violation (programmer error, not swallowed). Flagged: attempts reset and cancel-flag clear are choices the SPEC does not state.
- D5 `requestCancel`: `update jobs set cancel_requested = true where run_id = $1 and state <> 'done'`; no row (unknown run or done) is a silent no-op returning void. Flagged: no error for an unknown run.
- D6 `heartbeat`, `release`, `complete` all take `{ runId, workerId }` and update `where run_id = $1 and lease_owner = $2 and state = 'leased'`; they return `boolean` (true = one row updated, false = lease lost) so the worker never needs to inspect `rowCount`. `release` sets `state='queued', lease_owner=null, lease_expires_at=null` and does NOT change `attempts` (a graceful release is not a takeover). `complete` sets `state='done', lease_owner=null, lease_expires_at=null`. `complete` does not itself check for a terminal event (the worker only calls it after `executeRun` resolved with a terminal outcome; the "never done without a terminal event" rule is enforced and tested in slice 2).
- D7 `touchWorker` upserts without moving `started_at` and prunes `heartbeat_at < now() - interval '1 minute'` in a second statement (no transaction needed; never touches `jobs`).
- D8 `workerAlive(pool, withinMs = 15_000)`: SPEC says default `3 * heartbeat` and heartbeat defaults to 5 000.
- D9 Nothing in slice 1 holds a transaction across caller code. `claim` is one statement; each function is one statement (touchWorker: two).
- D10 Pool type is `import type { Pool } from 'pg'`; functions take the pool and call `pool.query` only (stub-friendly).

## Acceptance map

Slice column: the slice that registers the id in `scripts/criteria-map.mjs` (the id is added to `EXPECTED_IDS` only in the task that adds its `it('DR-n:` test).

| Criterion | Proof | Slice | Slice-1 tasks that advance it |
|---|---|---|---|
| DR-1 enqueue + one worker runs a flow to succeeded, jobs done | unit-covered: `packages/runtime/test/worker.pg.test.ts` | 2 | T2 (`enqueue`, `claim`, `complete`) |
| DR-2 two workers racing, exactly one owner at a time | unit-covered: `packages/runtime/test/worker.pg.test.ts` | 2 | T2 (concurrent `claim` exclusivity test, not ID-named) |
| DR-3 kill -9 mid-run, takeover, one StepSucceeded per (node,itemId) | `packages/runtime/test/crash.e2e.test.ts` | 4 | T2 (takeover and `attempts` count in `claim`) |
| DR-4 zombie fenced after takeover (SIGSTOP/SIGCONT) | `packages/runtime/test/zombie.e2e.test.ts` | 4 | T2 (`heartbeat` returns false after takeover) |
| DR-5 lease lost aborts executor within one `heartbeatMs` | unit-covered: `packages/runtime/test/worker.pg.test.ts` | 2 | T2 (`heartbeat` fenced by `lease_owner`) |
| DR-6 requestCancel running and queued | unit-covered: `packages/runtime/test/cancel.pg.test.ts` | 2 | T2 (`requestCancel`, `cancelRequested` on claim) |
| DR-7 crash-loop after `maxTakeovers`, worker keeps serving | unit-covered: `packages/runtime/test/worker.pg.test.ts` | 2 | T2 (`attempts` increments only on takeover) |
| DR-8 SIGTERM flushes, releases, second worker resumes at once | `packages/runtime/test/sigterm.e2e.test.ts` (in-process half in slice 2) | 2/4 | T2 (`release` requeues without lease wait) |
| DR-9 ensureWorker starts exactly one detached worker | `packages/runtime/test/spawn.e2e.test.ts` | 3 | none |
| DR-10 stalledRuns after kill -9, only after expiry | `packages/runtime/test/crash.e2e.test.ts` | 4 | T3 (`stalledRuns` query, expiry boundary pg test) |
| DR-11 idleExitMs exits 0 | `packages/runtime/test/worker.pg.test.ts` (child exit code in `*.e2e.test.ts` if the in-process variant cannot show "exits 0") | 2 | T3 (`workerAlive`/`touchWorker` used for idle) |

Slice 1 exit check: `node scripts/criteria-map.mjs` still exits 0 (no new expected ids); every criterion above has a named proof in a later slice, none is dropped.

## Dependency DAG

```
T1 -> T2 -\
T1 -> T3 -+-> T4
```

T2 and T3 have disjoint footprints (`queue*` vs `liveness*` files) and may run in parallel; both read the helper T1 creates. T4 owns `src/index.ts` and the final gate.

---

## T1: package scaffold, migration 002, `MIGRATIONS_DIR`

Depends on: (none). Advances: schema (SPEC "Schema"), spec Project Structure.

**Files**
- New: `packages/runtime/package.json`, `packages/runtime/tsconfig.json`, `packages/runtime/migrations/002_queue.sql`, `packages/runtime/src/migrations.ts`, `packages/runtime/src/index.ts` (only `export { MIGRATIONS_DIR } from './migrations.js';`), `packages/runtime/test/pg-runtime-helper.ts`, `packages/runtime/test/migrations.test.ts`, `packages/runtime/test/migrations.pg.test.ts`.
- Modified by the install: `pnpm-lock.yaml` (new importer only; expected, required by CI `--frozen-lockfile`).

**Interfaces**
- `export const MIGRATIONS_DIR: string` (absolute path to `packages/runtime/migrations/`).
- Test helper `openRuntimeDb(): Promise<{ pool: Pool; schema: string; dispose(): Promise<void> }>`: `withTestSchema()` from `../../eventlog/test/pg-helper.js` (same relative-import approach as `packages/engine/test/pg-engine-helper.ts`), then `migrate(pool, { dirs: [MIGRATIONS_DIR] })`; disposes the schema also on setup failure.

**Steps**
- [ ] `package.json` mirroring `packages/eventlog/package.json`: name `@loopwork/runtime`, `type: module`, `files: ["dist","migrations"]`, `exports` `.`, scripts `build`/`typecheck` = `tsc -b`, `test` = `vitest run --root ../.. --project unit --passWithNoTests packages/runtime/`, `test:pg` likewise with `--project pg`; dependencies per D1.
- [ ] `tsconfig.json` mirroring eventlog's with `references: [{ "path": "../eventlog" }]`.
- [ ] `002_queue.sql`: the two `create table` statements and the `jobs_claim` partial index exactly as in SPEC "Schema (002_queue.sql)" (drop the `--` comment text only if it breaks nothing; keep column names and types identical).
- [ ] Tests first. `migrations.test.ts` (unit): `MIGRATIONS_DIR` ends in `packages/runtime/migrations` and contains `002_queue.sql`. `migrations.pg.test.ts`: (a) `migrate(pool, { dirs: [MIGRATIONS_DIR] })` on a fresh schema returns `{ applied: [1, 2] }`, a second call `{ applied: [] }`; (b) tables `jobs` and `workers` exist with the SPEC's columns (query `information_schema.columns`), index `jobs_claim` is partial on `state in ('queued','leased')`; (c) `jobs.run_id` FK rejects an unknown run; (d) documented consequence: after (a), plain `migrate(pool)` rejects with `SchemaTooNewError` (`E_SCHEMA_NEWER`); (e) four concurrent `migrate(pool, { dirs: [MIGRATIONS_DIR] })` calls apply `[1, 2]` exactly once.
- [ ] Implement; `pnpm install` (once), `pnpm -r build`; gate; commit `T1: ...` (include the lockfile change in this commit and say so).

## T2: queue primitives

Depends on: T1. Advances: DR-1, DR-2, DR-3, DR-4, DR-5, DR-6, DR-7, DR-8 (building blocks).

**Files**
- New: `packages/runtime/src/queue.ts`, `packages/runtime/test/queue.test.ts` (stub pool, unit), `packages/runtime/test/queue.pg.test.ts`.

**Interfaces**
```ts
import type { Pool } from 'pg';
export type Claimed = { runId: string; attempts: number; cancelRequested: boolean };
export function enqueue(pool: Pool, runId: string): Promise<void>;
export function requestCancel(pool: Pool, runId: string): Promise<void>;
export function claim(pool: Pool, o: { workerId: string; leaseMs: number }): Promise<Claimed | undefined>;
export function heartbeat(pool: Pool, o: { runId: string; workerId: string; leaseMs: number }): Promise<boolean>;
export function release(pool: Pool, o: { runId: string; workerId: string }): Promise<boolean>;
export function complete(pool: Pool, o: { runId: string; workerId: string }): Promise<boolean>;
```

**Steps**
- [ ] `queue.test.ts` (stub `{ query }` recording text and params, in the style of `pg-store-nul.test.ts`): each function issues exactly one statement with the expected parameters in order; `claim` maps the returned row to `Claimed` and returns `undefined` for zero rows; `heartbeat`/`release`/`complete` return `rowCount === 1`; a rejected query propagates unchanged; `leaseMs` is passed as a number parameter, never interpolated.
- [ ] `queue.pg.test.ts` (each test in its own schema via `openRuntimeDb`; a helper inserts a run with `new PgStore(pool).create(...)` using a minimal valid `RunCreated` flow, exactly like `packages/eventlog/test/pg-store.pg.test.ts` does):
  - [ ] `enqueue` creates a `queued` job; twice leaves one row unchanged; on a `done` job (set by `complete`) it requeues with `attempts=0`, `cancel_requested=false`, `lease_owner=null`; on a `leased` job it changes nothing; unknown run rejects with a Postgres FK error.
  - [ ] `claim`: returns the oldest `available_at` first; skips a job whose `available_at` is in the future; returns `undefined` when empty; sets `state='leased'`, `lease_owner`, a `lease_expires_at` about `leaseMs` ahead; a fresh claim of a `queued` job keeps `attempts=0`.
  - [ ] Exclusivity: 20 queued runs, 8 concurrent `claim` callers draining in a loop on separate pool connections: every run id is claimed exactly once, none twice (no id in two results while its lease is live).
  - [ ] Takeover: claim with `leaseMs: 300`, wait 400 ms real time, a second worker's `claim` returns the same run with `attempts=1`; a third claim before the second lease expires returns `undefined`; after the second lease expires `attempts=2`. A job released with `release` and re-claimed keeps `attempts=0`.
  - [ ] Fencing: after takeover, the old owner's `heartbeat`, `release` and `complete` each return `false` and change nothing; the new owner's `heartbeat` returns `true` and moves `lease_expires_at` forward; `complete` sets `done` and a later `claim` finds nothing.
  - [ ] `requestCancel` sets `cancel_requested`; a subsequent `claim` returns `cancelRequested: true`; on a `done` job and on an unknown run it is a no-op and does not throw (D5).
- [ ] Implement per D3-D6; keep file under ~100 lines; gate; commit `T2: ...`.

## T3: liveness queries and the `workers` upsert

Depends on: T1. Advances: DR-10, DR-11 (building blocks).

**Files**
- New: `packages/runtime/src/liveness.ts`, `packages/runtime/test/liveness.test.ts` (stub pool), `packages/runtime/test/liveness.pg.test.ts`.

**Interfaces**
```ts
export function touchWorker(pool: Pool, o: { workerId: string; pid?: number; host?: string }): Promise<void>;
export function workerAlive(pool: Pool, withinMs?: number /* default 15_000 */): Promise<boolean>;
export function stalledRuns(pool: Pool): Promise<string[]>;
```

**Steps**
- [ ] `liveness.test.ts` (stub pool): `touchWorker` issues the upsert then the prune with the right parameters (two statements); `workerAlive` maps `exists` to boolean and passes the default 15 000 and an explicit value; `stalledRuns` maps rows to `run_id` strings.
- [ ] `liveness.pg.test.ts`:
  - [ ] `touchWorker` inserts a row, a second call updates `heartbeat_at` and keeps `started_at`; a row with `heartbeat_at` older than 1 minute (inserted directly) is pruned by the next call, a fresh other worker's row is not.
  - [ ] `workerAlive`: false on an empty table; true right after `touchWorker`; false for `withinMs: 100` after waiting 250 ms; true again after a new touch; honours the default.
  - [ ] `stalledRuns`: empty for queued, done and live-leased jobs; after `claim` with `leaseMs: 300` it is empty at about 100 ms and contains the run id after 400 ms (the "once expired, and not before" boundary); after `heartbeat` extends the lease it is empty again; after takeover by a live second worker it is empty; ordered by `lease_expires_at`.
- [ ] Implement (`lease_expires_at < now()` and `heartbeat_at > now() - $1::float8 * interval '1 ms'`); gate; commit `T3: ...`.

## T4: public exports and the slice gate

Depends on: T2, T3. Advances: all of the above (surface only).

**Files**
- Modify: `packages/runtime/src/index.ts`, `packages/runtime/test/index.test.ts` (new; mirrors `packages/eventlog/test/index.test.ts`).

**Interfaces**
- `index.ts` exports `MIGRATIONS_DIR`, `enqueue`, `requestCancel`, `claim`, `heartbeat`, `release`, `complete`, `touchWorker`, `workerAlive`, `stalledRuns`, and type `Claimed`. Nothing else (YAGNI: no logger type yet, it arrives with `runWorker`).

**Steps**
- [ ] `index.test.ts` asserts the exact export set (so a later accidental export fails loudly).
- [ ] Implement exports.
- [ ] Full gate: `pnpm -r build`, `pnpm typecheck`, `pnpm lint`, `pnpm check:arch` (rule 5: runtime imports only `eventlog` here), `scripts/floor-guard.sh`, `pnpm check:task` (< 90 s; the changed-line gate must pass on the unit stub tests), `node scripts/criteria-map.mjs` exits 0. Confirm no DR id was added and no `.pg.test.ts` is named `DR-n:`.
- [ ] If a Postgres is available (CI), `pnpm test:pg` green; else record "pg tests not run locally" in the commit body. Commit `T4: ...`.

## Concerns to carry into review

- Ask first (SPEC Boundaries, CAPABILITY-MAP): none triggered by slice 1. Triggered later: changing lease/heartbeat defaults (slice 2 uses the SPEC defaults), a second queue table (none), LISTEN/NOTIFY (none). CAPABILITY-MAP "a new migration after the first release": `002` is the module's first migration, written before any release, so not triggered; recheck if a release tag exists at merge time.
- New third-party dependency: none (`pg`, `@types/pg` already used by eventlog at the same versions). `pnpm-lock.yaml` still changes (workspace importer), required for CI `--frozen-lockfile`.
- CI / lint / depcruise / vitest config changes needed by slice 1: none. Slice 4 will need `ci.yml` edits (the `e2e` job has no Postgres service and no `pnpm build`), which is Ask-first.
