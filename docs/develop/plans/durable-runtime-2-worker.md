# Plan: durable-runtime-2-worker

Spec (bundle brief): `docs/develop/specs/durable-runtime-2-worker.md`
Source of truth (SPEC wins over the brief): `SPEC-durable-runtime.md`, `CAPABILITY-MAP.md` (repo-wide conventions), `CONSTRAINTS.md` (never weakened). Slice 1 plan and its decisions D1-D10: `docs/develop/plans/durable-runtime-1-queue.md` (this plan continues at D11).
Branch `feat/durable-runtime-2-worker` off `origin/main` (37ffb87). Slice 2 of 4. Do not push; a human merges.

Read-only for every task: `CONSTRAINTS.md`, `SPEC-*.md`, `CAPABILITY-MAP.md`, `.dependency-cruiser.cjs`, `.github/workflows/ci.yml`, `docker-compose.test.yml`, `eslint.config.js`, `vitest.config.ts`, `docs/adr/*`, and the PUBLIC contracts of `@loopwork/eventlog` and `@loopwork/engine` (this slice changes neither, see "Ask-first review"). Never read the lockfile, `node_modules`, `dist`, `coverage`.

## Ask-first review (read this first)

No eventlog or engine public API change, no lease/heartbeat default change, no second queue table, no LISTEN/NOTIFY, no CI config change. Two things the implementer or reviewer must still know:

1. **Lockfile.** `@loopwork/runtime` gains the workspace dependency `@loopwork/engine` (rule 5 already allows it). That changes the `packages/runtime` importer in `pnpm-lock.yaml`, so `pnpm install --frozen-lockfile --offline` FAILS after T1's `package.json` edit. T1 runs one `pnpm install --offline` (workspace link only, no registry fetch, no new third-party package) and commits the importer-only lockfile diff. CI uses `--frozen-lockfile` and needs that diff.
2. **Two options the spec contract does not list** are added to `RunWorkerOptions`, both optional and additive: `log` (the SPEC Boundaries say "log through an injected logger to stderr") and `cancelGraceMs` (passed to `executeRun`; the spec's "+ grace" in DR-6; default is the engine's 5000). Everything else is the spec's contract with the spec's defaults.

Alternatives for the two design problems that touch a layer boundary are in D12 and D13; the recommended options need no cross-package change.

## Module slices (unchanged from slice 1's plan)

| # | Branch | Content | Proves |
|---|---|---|---|
| 1 | `feat/durable-runtime-1-queue` | merged | building blocks |
| 2 | `feat/durable-runtime-2-worker` | this plan | DR-1, DR-2, DR-5, DR-6, DR-7, DR-11, in-process half of DR-8 |
| 3 | `feat/durable-runtime-3-spawn` | `ensureWorker` | DR-9 |
| 4 | `feat/durable-runtime-4-crash` | process tests | DR-3, DR-4, DR-8 (SIGTERM), DR-10 |

## Facts checked against the real code

- `executeRun(opts)` (`packages/engine/src/execute.ts`): reads the plan itself (`readPlan` folds the whole log), returns at once for a `succeeded` or `cancelled` log, then `rec.push({type:'RunStarted', workerId: opts.workerId, attempt: state.attempt + 1})` and flushes with `expectedSeq = opts.expectedSeq`. It does NOT reject a `failed` log: it would append `RunStarted` with a higher attempt, which the eventlog allows, and reopen the run. It never touches `jobs`.
- `executeRun` turns an abort of `opts.signal` into outcome `cancelled` and `finish` pushes a terminal `RunCancelled`. A recorder append that throws `SeqConflictError` sets `rec.fenced`; `executeRun` then stops with `fenced`, drops buffered events, never writes the terminal and returns `{status:'fenced'}`. Any other store error rejects `executeRun`.
- `EventStore.getRun(runId)` returns `RunRow { status, lastSeq, ... }` in one cheap query, no fold needed. `MemoryStore` and `PgStore` both enforce `expectedSeq` (SeqConflictError) and the status rules in `assertAppendAllowed` (`RunFailed`/`RunCancelled` may be appended to a `queued` or `running` log; a terminal log accepts nothing except `RunStarted` with a higher attempt on `failed`).
- Slice 1 queue (`packages/runtime/src/queue.ts`): `claim` returns `{runId, attempts, cancelRequested}`; `heartbeat`, `release`, `complete` take `{runId, workerId}` and are fenced by `lease_owner` and `state='leased'`, returning boolean. `heartbeat` does not test `lease_expires_at`: a worker whose lease expired but was not taken over keeps and extends it (a claim is one atomic row update). There is no query yet for the cancel flag: T1 adds one.
- Tests: no usable Postgres locally. `.test.ts` runs in the `unit` project (also feeds the 80% changed-line coverage gate, `packages/runtime/src/**` counts), `.pg.test.ts` in CI only. `scripts/criteria-map.mjs` only counts `it('<ID>:` literals inside `*.test.ts` files (not helper files), and `scripts/test/criteria-map.test.ts` pins `EXPECTED_IDS` length (49 today). Engine flows and registries for tests come from `packages/engine/test/helpers.ts` (`pipelineFlow`, `startRun`, `eventsOf`, `stepCounts`) by relative import (precedent: `pg-engine-helper.ts` imports `../../eventlog/test/pg-helper.js`); builtins `range`, `identity`, `discard` come from `createBuiltins()`. No `@loopwork/graph` dependency is needed in runtime.

## Design decisions (continuing slice 1's D1-D10)

**D11 (a) `RunStarted` is the engine's.** The worker never appends `RunStarted`. `executeRun` appends `RunStarted{workerId: <worker's workerId>, attempt: <log attempt + 1>}` itself, so the SPEC's step 1 is satisfied by passing `workerId` and `expectedSeq` and nothing is duplicated. The log attempt (`RunStarted.attempt`) and `jobs.attempts` (takeovers) are different counters; only `jobs.attempts` is compared to `maxTakeovers`. The worker does not fold: `expectedSeq = (await store.getRun(runId)).lastSeq`. The engine's own `readPlan` fold is the only fold.

**D12 (b) Stopping the executor without a terminal event: a gate around the store (recommended).** Aborting `executeRun`'s signal always ends with `RunCancelled`, which is wrong on a lost lease (the run belongs to someone else) and on graceful stop (the run must stay resumable). The worker therefore wraps the store (`src/gate.ts`, `createGate(store)`) with a mode set BEFORE it aborts the signal:
- `lost`: every `append` throws `SeqConflictError`. The recorder reports fenced, `executeRun` returns `fenced`, nothing more is written.
- `drain` (graceful stop): terminal events (`RunSucceeded`, `RunFailed`, `RunCancelled`) are stripped from a batch, every other event is appended (this is the "flush"); an emptied batch returns `{lastSeq: expectedSeq}`. The gate records `stripped = true` when it dropped one. The run stays `running` in the log and is resumable.
- `open`: pass-through (user cancel must really append `RunCancelled`).
Alternative (not chosen): an engine change so an abort with a reason (for example `signal.reason`) skips the terminal event, or an `onAbort: 'cancel' | 'detach'` option. Cleaner, but it changes the engine public API (ask first) for a behaviour the store seam already provides. The gate depends only on "a `SeqConflictError` append means fenced", which `packages/engine/test/fencing.test.ts` already pins.

**D13 (c) Fencing a lost lease against a concurrent takeover: sequence barrier, no pre-check race (recommended).** A "check the lease, then append" wrapper is not atomic, and an atomic fence needs `lease_owner` inside the append transaction (an eventlog API change that also makes eventlog know the `jobs` table: layering violation and ask first). The log's own `expectedSeq` already provides the atomicity if the worker orders three steps:
1. `row = store.getRun(runId)` (reads `lastSeq`, T1);
2. `queue.heartbeat(...)` returns true (the barrier; it extends the lease from now);
3. only then `executeRun({expectedSeq: row.lastSeq})`.
Proof: a takeover claim is one atomic row update that needs the old lease expired, and `heartbeat` is another atomic row update on the same row, so either the claim committed first (heartbeat returns false, we drop) or the heartbeat committed first (the lease is live after step 2, the taker cannot claim before it expires, after T2). The taker's first log write (`executeRun`'s `RunStarted`) happens after its claim, hence after step 1; our `expectedSeq` is from step 1, so exactly one of the two `RunStarted` appends wins and the loser gets `SeqConflictError` and returns `fenced`. After the taker's `RunStarted`, every later append of the old owner carries a stale `expectedSeq` and conflicts, so a zombie writes nothing after the takeover; its heartbeat also fails within `heartbeatMs` and it aborts through the gate (`lost`). The only events a zombie can land are ones appended before the taker's first append, which is a consistent log prefix the taker resumes from (resume skips committed `(node,itemId)`; the log keeps one `StepSucceeded` per item). The winner after a race may be the zombie; the loser then returns `fenced` and "drops the lease quietly" per spec, and its lease expires and is retaken (one wasted takeover count, self-healing). Alternative (not chosen): add `fence?: (tx) => Promise<void>` to `EventStore.append` (eventlog public API, ask first), strictly stronger but unnecessary.

**D14 (d) Cancel on a queued run.** `claim` already returns `cancelRequested`. After the barrier, a claimed run with `cancelRequested` is cancelled without the engine: append `RunCancelled` with `expectedSeq = row.lastSeq` directly to the real store, then `complete`. This also covers a takeover of a run that was cancelled while its worker was dead. No `RunStarted` is written for a run that never ran; `executeRun` is never called. A `SeqConflictError` there means the lease changed hands: drop quietly.

**D15 (e) Crash loop.** After the barrier and the cancel check: `claimed.attempts > maxTakeovers` (strict, as the spec) appends `RunFailed{reason:'crash-loop', message}` with `expectedSeq = row.lastSeq`, then `complete`; the run is not executed. The worker loop continues with the next claim. Cancel beats crash-loop (a cancelled run is not reported as failed).

**D16 Terminal log guard.** After the barrier, if the log status is `succeeded`, `failed` or `cancelled`, call `complete` and do nothing else. This keeps the SPEC rule "never mark done without a terminal event" (the terminal event exists) and prevents `executeRun` from reopening a `failed` run after a crash that happened between the terminal append and `complete` (takeover of a finished run). Explicit resume is unaffected: `run-service` appends `RunStarted` first, so the status is `running`.

**D17 Outcome mapping** (after `executeRun` resolves):
- gate `lost` or outcome `fenced`: nothing (no `complete`, no `release`; the lease is not ours or the log moved on);
- else gate `stripped` (graceful stop dropped a terminal): `release`;
- else `succeeded|failed|cancelled`: `complete`; a `false` return is logged as a warning only (the terminal event is in the log; the next claimer completes it via D16).
- `executeRun` rejecting (store failure or internal error): log, leave the lease to expire (looks like a crash and counts toward `maxTakeovers`, which is what stops a poisoned run).

**D18 Timers per run.** Started right after the barrier (before `executeRun`, whose `readPlan` can be long) and cleared in `finally`:
- heartbeat every `heartbeatMs` (no overlapping ticks): `false` -> `lose()` (gate `lost`, then abort the executor signal). A throwing query is logged; if `Date.now() - lastOk >= leaseMs - heartbeatMs` it also calls `lose()`.
- cancel poll every `pollMs` (`queue.cancelRequested(runId)`): `true` -> abort the executor signal (gate stays `open`, the engine appends `RunCancelled`). Poll errors are logged.
- Order rule: the gate mode is always set BEFORE the abort.

**D19 Worker-level.** One `workers` upsert (`touchWorker`) at startup and every `heartbeatMs`, errors logged. `workerId` default `${hostname()}-${pid}-${randomUUID().slice(0,8)}`. The `workers` row of a stopped worker is left to the 1-minute prune (slice 3 note: `ensureWorker` after a graceful stop sees a "live" worker for up to `3 * heartbeat`; revisit there, not here).

**D20 Testability seam.** `runWorker(opts)` (public, spec contract) = `runWorkerWith(pgQueue(opts.pool), opts)`. `WorkerQueue` is the port (`claim`, `heartbeat`, `release`, `complete`, `cancelRequested`, `touchWorker`), `pgQueue(pool)` adapts slice 1's functions. `runWorkerWith`, `pgQueue`, `WorkerQueue` are exported from their modules for tests but NOT from `index.ts`. Tests run the same scenario functions against (memory store + `MemoryQueue` double) in the `unit` project and (`PgStore` + `pgQueue`) in the `pg` project; a shared contract test keeps the double honest against the real SQL.

**D21 Options validation.** `runWorker` rejects (does not throw synchronously) with `WorkerOptionsError` (`code: 'E_WORKER_OPTIONS'`) unless: `leaseMs`, `heartbeatMs`, `pollMs` finite and > 0; `heartbeatMs < leaseMs / 2`; `maxTakeovers` integer >= 0; `maxConcurrentRuns` integer >= 1; `idleExitMs` finite >= 0. Defaults are the spec's (15_000 / 5_000 / 500 / 5 / 4 / 0).

## Conventions

- TDD inside each task: write the named tests first, see them fail for the right reason, implement, green. Commit per task, only green; message names the task and ends with `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>`.
- Environment: `export PATH=/root/work/loopwork-wt-phase1-foundation/.tools/bin:/root/.nvm/versions/node/v22.23.3/bin:$PATH`, `cd /root/work/loopwork-wt-durable-runtime-2`. First use of this worktree: `pnpm install --frozen-lockfile --offline` (T1 then runs the one non-frozen `pnpm install --offline`), then `pnpm -r build`.
- Gate after EVERY task: `pnpm --filter @loopwork/runtime test`, `pnpm typecheck`, `pnpm lint`, `pnpm check:arch`, `scripts/floor-guard.sh`. Last task: `pnpm check:task` (< 90 s) and `node scripts/criteria-map.mjs`.
- Floor-guard: no `.skip`, no `console`/stdout in `packages/*/src` (the default logger writes to `process.stderr`), no suppression comments, no `TODO` stubs, no `any`, no empty `catch`. Style: kebab-case files, named exports, `.js` suffix on relative imports, stable `code` on thrown errors.
- Time-based tests use short real durations (`leaseMs: 300`, `heartbeatMs: 100`, `pollMs: 50`), never fake timers, in both the memory and pg variants. Timing assertions carry an explicit slack constant (`SLACK_MS = 250`) named in the test, so a loaded CI box does not flake while the bound still means "within one tick".
- Never hold a DB transaction open while a step runs (nothing in this slice opens one).

## Acceptance map

| Criterion | Proof | Tasks that advance it |
|---|---|---|
| DR-1 enqueue + one worker runs a flow to succeeded, jobs done | unit-covered: `packages/runtime/test/worker.test.ts` (memory) and `worker.pg.test.ts` (Postgres), `it('DR-1: ...')` | T2, T4, T5, T6 |
| DR-2 two workers racing, exactly one owner at a time | unit-covered: `worker.test.ts`, `worker.pg.test.ts`, `it('DR-2: ...')` | T2, T4, T5, T6 |
| DR-5 lease lost aborts executor within one `heartbeatMs` | unit-covered: `worker.test.ts`, `worker.pg.test.ts`, `it('DR-5: ...')` | T3, T4, T5, T6 |
| DR-6 requestCancel on running and on queued run | unit-covered: `worker.test.ts`, `worker.pg.test.ts`, `it('DR-6: ...')` | T1, T4, T5, T6 |
| DR-7 crash-loop after `maxTakeovers`, worker keeps serving | unit-covered: `worker.test.ts`, `worker.pg.test.ts`, `it('DR-7: ...')` | T4, T5, T6 |
| DR-8 in-process half: stop flushes, releases, second worker resumes at once | unit-covered: `worker.test.ts`, `worker.pg.test.ts`, `it('DR-8: ... (in-process ...)')`; the SIGTERM process proof is `packages/runtime/test/sigterm.e2e.test.ts` in slice 4 under the same id | T3, T4, T5, T6 |
| DR-11 `idleExitMs` makes an idle worker finish | unit-covered: `worker.test.ts`, `worker.pg.test.ts`, `it('DR-11: ...')` (resolves; process exit 0 is slice 3/4) | T5, T6 |

Each id is added to `scripts/criteria-map.mjs` `EXPECTED_IDS` only in T6, in the same commit as the pinned-length edit in `scripts/test/criteria-map.test.ts` (49 -> 56). No `.pg.test.ts` or helper claims an id it does not prove; the non-id tests in T4 prove the sub-behaviours.
Not in this slice: DR-3, DR-4, DR-9, DR-10 (no task touches them).

## Dependency DAG

```
T1 -> T2 -\
T1 -> T3 -+-> T4 -> T5 -> T6
```
T2 (`worker-queue.ts`, test doubles) and T3 (`gate.ts`) have disjoint footprints and may run in parallel. T4 needs both. Every task leaves the package building and its tests green.

---

## T1: engine dependency wiring and the cancel-flag query

Depends on: (none). Advances: DR-6 (poll query).

**Files**
- Modify: `packages/runtime/package.json` (add `"@loopwork/engine": "workspace:*"` to `dependencies`), `packages/runtime/tsconfig.json` (add `{ "path": "../engine" }` to `references`), `pnpm-lock.yaml` (importer only), `packages/runtime/src/queue.ts`, `packages/runtime/test/queue.test.ts`, `packages/runtime/test/queue.pg.test.ts`.

**Interfaces**
```ts
// queue.ts
export function isCancelRequested(pool: Pool, runId: string): Promise<boolean>;
// one statement: select cancel_requested from jobs where run_id = $1; no row -> false
```

**Steps**
- [ ] `pnpm install --frozen-lockfile --offline` first (works before the edit), then edit `package.json`/`tsconfig.json`, then `pnpm install --offline` once; check `git diff pnpm-lock.yaml` touches only the `packages/runtime` importer (a `link:../engine` entry) and no registry package; if anything else changes, stop and report.
- [ ] Tests first. `queue.test.ts` (stub pool): `isCancelRequested` issues exactly one statement with `[runId]`, returns the row's boolean, `false` for zero rows, propagates a rejection. `queue.pg.test.ts`: false on a fresh job; true after `requestCancel`; false for an unknown run; false again after `enqueue` requeues a `done` job (slice 1 D4 clears the flag).
- [ ] Implement `isCancelRequested`; `pnpm -r build`; gate; commit `T1: ...` (say the lockfile change is importer-only and why).

## T2: worker queue port, in-memory queue double, test environment, parity contract

Depends on: T1. Advances: DR-1, DR-2, DR-6, DR-7 (supplies the harness they run on).

**Files**
- New: `packages/runtime/src/worker-queue.ts`, `packages/runtime/test/memory-queue.ts`, `packages/runtime/test/worker-env.ts`, `packages/runtime/test/pg-worker-env.ts`, `packages/runtime/test/queue-port-contract.ts`, `packages/runtime/test/worker-queue.test.ts` (stub pool, plus the contract on the memory double), `packages/runtime/test/worker-queue.pg.test.ts` (the contract on Postgres).

**Interfaces**
```ts
// src/worker-queue.ts
import type { Pool } from 'pg';
import type { Claimed } from './queue.js';
export interface WorkerQueue {
  claim(o: { workerId: string; leaseMs: number }): Promise<Claimed | undefined>;
  heartbeat(o: { runId: string; workerId: string; leaseMs: number }): Promise<boolean>;
  release(o: { runId: string; workerId: string }): Promise<boolean>;
  complete(o: { runId: string; workerId: string }): Promise<boolean>;
  cancelRequested(runId: string): Promise<boolean>;
  touchWorker(o: { workerId: string; pid?: number; host?: string }): Promise<void>;
}
export function pgQueue(pool: Pool): WorkerQueue;   // delegates to queue.ts / liveness.ts, nothing else

// test/memory-queue.ts : same semantics as the SQL, real clock (Date.now), single process
export class MemoryQueue implements WorkerQueue {
  enqueue(runId: string): void;                      // idempotent; requeues a 'done' job (attempts 0, cancel cleared); unknown-run check is the env's
  requestCancel(runId: string): void;                // no-op for done/unknown
  job(runId: string): { state: 'queued'|'leased'|'done'; leaseOwner: string|null; attempts: number; cancelRequested: boolean } | undefined;
  steal(runId: string, newOwner: string): void;      // test hook: lease_owner := newOwner, lease far in the future, attempts+1 (a takeover)
  /* plus the WorkerQueue methods */
}

// test/worker-env.ts (shared by unit and pg tests)
export type Env = {
  store: EventStore; queue: WorkerQueue;
  enqueue(runId: string): Promise<void>; requestCancel(runId: string): Promise<void>;
  job(runId: string): Promise<{ state: string; leaseOwner: string | null; attempts: number; cancelRequested: boolean } | undefined>;
  steal(runId: string, newOwner: string): Promise<void>;
  dispose(): Promise<void>;
};
export function memoryEnv(): Env;                    // MemoryStore + MemoryQueue
// test/pg-worker-env.ts
export function pgEnv(): Promise<Env>;               // openRuntimeDb + PgStore + pgQueue; enqueue/requestCancel/steal/job via slice-1 functions and plain SQL
// test/queue-port-contract.ts
export function queuePortContract(env: Env): void;   // registers it(...) cases (not id-named) on the given env
```

**Steps**
- [ ] `worker-queue.test.ts` first: stub pool: each `pgQueue` method issues the slice-1 statement with the right params (one statement; `touchWorker` two), `cancelRequested` maps to `isCancelRequested`. Contract cases (run on `memoryEnv()` in the unit file and `pgEnv()` in the pg file, each case in its own env): FIFO by `available_at`; a claimed job is not claimable until the lease expires (`leaseMs: 150`, wait 250); expired claim is a takeover with `attempts` +1; release requeues without bumping `attempts`; `heartbeat`/`release`/`complete` return false for a non-owner and change nothing; `complete` makes it unclaimable; `enqueue` requeues a done job with `attempts` 0 and cancel flag cleared; `requestCancel` is visible via `cancelRequested` and through `claim().cancelRequested`; `steal` makes the old owner's `heartbeat` false.
- [ ] Implement `worker-queue.ts`, `MemoryQueue` (a `Map<string, Job>`; claim picks the oldest eligible, expiry by `Date.now()`), both envs (memory `enqueue` rejects for a run unknown to the `MemoryStore` like the FK would: check with `store.getRun`). Gate; commit `T2: ...`.

## T3: the store gate

Depends on: T1. Advances: DR-5, DR-8 (in-process) (the mechanism, D12).

**Files**
- New: `packages/runtime/src/gate.ts`, `packages/runtime/test/gate.test.ts`.

**Interfaces**
```ts
import type { EventStore } from '@loopwork/eventlog';
export type GateMode = 'open' | 'drain' | 'lost';
export interface Gate {
  readonly store: EventStore;          // delegates read/subscribe/getRun/listRuns/create untouched; append per mode
  readonly mode: GateMode;
  readonly stripped: boolean;          // true once a terminal event was dropped in drain mode
  set(mode: 'drain' | 'lost'): void;   // 'lost' is final (a later 'drain' does not downgrade it)
}
export function createGate(inner: EventStore): Gate;
```

**Steps**
- [ ] `gate.test.ts` first (MemoryStore + the real `executeRun` with engine helpers; slow step that waits on `ctx.signal`):
  - [ ] `open`: appends pass through unchanged (events, returned `lastSeq`).
  - [ ] `lost` set before abort: `executeRun` returns `{status:'fenced'}`, the log holds no `RunCancelled` and no event appended after the switch; the inner store is never called again.
  - [ ] `drain` set before abort: the outcome is `cancelled`, the log has NO terminal event, the step events completed before/during grace ARE in the log (flushed), the run status is still `running`, `stripped` is true, and a second `executeRun` on the same store (fresh gate, `expectedSeq` from `getRun`) finishes the run with exactly one `StepSucceeded` per item.
  - [ ] a batch that is only terminal events in `drain` returns `{lastSeq: expectedSeq}` and appends nothing; a mixed batch appends the non-terminal part and returns the matching `lastSeq`; `lost` after `drain` wins and `drain` after `lost` does not downgrade.
  - [ ] other `EventStore` methods are delegated (`getRun`, `read`).
- [ ] Implement (about 40 lines; `SeqConflictError` from `@loopwork/eventlog`). Gate; commit `T3: ...`.

## T4: the per-run handler

Depends on: T2, T3. Advances: DR-1, DR-2, DR-5, DR-6, DR-7, DR-8 (run level: D11, D13-D18).

**Files**
- New: `packages/runtime/src/run-claimed.ts`, `packages/runtime/test/run-claimed.test.ts` (memory), `packages/runtime/test/run-claimed.pg.test.ts` (same scenarios on Postgres), `packages/runtime/test/run-claimed-scenarios.ts` (scenario functions taking an `Env`; no `it` literals with DR ids).

**Interfaces**
```ts
import type { EventStore } from '@loopwork/eventlog';
import type { NodeRegistry } from '@loopwork/engine';
import type { Claimed } from './queue.js';
import type { WorkerQueue } from './worker-queue.js';
export type WorkerLogger = { warn(msg: string, fields?: Record<string, unknown>): void; error(msg: string, fields?: Record<string, unknown>): void };
export type RunDeps = {
  queue: WorkerQueue; store: EventStore; registry: NodeRegistry; workerId: string;
  leaseMs: number; heartbeatMs: number; pollMs: number; maxTakeovers: number; cancelGraceMs?: number; log: WorkerLogger;
};
export interface RunHandle { readonly done: Promise<void>; stop(): void }   // done never rejects
export function runClaimed(deps: RunDeps, claimed: Claimed): RunHandle;
```
`stop()` = gate `drain`, then abort; idempotent; safe before the executor starts (the handler then releases at once) and after it ended.

**Steps** (scenarios use `memoryEnv()`; flows from `packages/engine/test/helpers.ts`; a registered slow map step `slow` that resolves after N ms or rejects on `ctx.signal`)
- [ ] Tests first, each as a named scenario run in both the memory and pg files (non-id names):
  - [ ] happy path: claim, `runClaimed`, run succeeds; log is `RunCreated, RunStarted{workerId, attempt:1}, ..., RunSucceeded` with exactly one `RunStarted` (D11); `jobs` is `done`, `lease_owner` null.
  - [ ] terminal guard (D16): runs already `succeeded`, `cancelled`, and `failed`: `done` with no new events (in particular no `RunStarted` on the failed one); a job left leased after the terminal append is completed by the next claim.
  - [ ] explicit resume: a `failed` log plus a `RunStarted` with a higher attempt (what `run-service` does) plus `enqueue`: executes, one more `RunStarted`, ends `succeeded`.
  - [ ] cancel at claim (D14): queued run, `requestCancel`, claim: log is exactly `RunCreated, RunCancelled`, job `done`, the registry step never called; same for a run that was `running` in the log (a takeover).
  - [ ] cancel while running: `requestCancel` mid-step, `RunCancelled` within `2 * pollMs + SLACK_MS`, job `done`.
  - [ ] crash-loop (D15): `attempts = maxTakeovers + 1` appends `RunFailed{reason:'crash-loop'}`, job `done`, step never called; `attempts = maxTakeovers` still executes; cancel beats crash-loop.
  - [ ] lease lost mid-run (D18, `steal`): the step's signal aborts within `heartbeatMs + SLACK_MS` of the steal, the log has no `RunCancelled` and nothing appended after the steal, the job row is untouched by the loser (still owned by the new owner), `done` resolves.
  - [ ] heartbeat error path: a `WorkerQueue` wrapper whose `heartbeat` throws: logged, the run continues until `leaseMs - heartbeatMs` since the last success, then it is lost (same assertions as above).
  - [ ] barrier races (D13): (1) a `getRun` hook that steals the lease right after returning: barrier heartbeat is false, the executor never starts, the log is unchanged, the job untouched; (2) a store whose first `append` is preceded by a competing `RunStarted` from another owner (like `FencedStore` in `packages/engine/test/fencing.test.ts`): outcome fenced, log holds exactly the competitor's `RunStarted` after `RunCreated`, `complete`/`release` not called by the loser; (3) zombie mid-run: the step is running, an intruder appends `RunStarted`, the old executor writes nothing after it and returns fenced.
  - [ ] graceful stop (D12/D17): `stop()` mid-run: flushed step events are in the log, no terminal event, status `running`, the job is `queued` with `lease_owner` null and `attempts` unchanged; a second `runClaimed` on a fresh claim finishes with exactly one `StepSucceeded` per item and `RunStarted` attempts 1, 2; `stop()` before the executor starts releases without writing; `stop()` after completion is a no-op.
  - [ ] `executeRun` rejecting (a store whose `append` throws a plain error): `done` resolves, error logged, the job stays leased (no `complete`, no `release`), a later claim after expiry counts the takeover.
  - [ ] `complete` returning false is logged as a warning, not thrown.
- [ ] Implement `run-claimed.ts` per D11-D18 in this order: `row = getRun` -> barrier `heartbeat` -> terminal guard -> `cancelRequested` -> crash-loop -> gate + `AbortController` + timers -> `executeRun({runId, store: gate.store, registry, signal, workerId, expectedSeq: row.lastSeq, ...(cancelGraceMs !== undefined && {cancelGraceMs})})` -> D17 mapping, all inside one `try/finally` that clears the timers; every error is caught into `log.error`, `done` never rejects. Keep the file about 120 lines.
- [ ] Gate; commit `T4: ...` (note "pg variants not run locally" in the commit body if no Postgres).

## T5: the worker loop

Depends on: T4. Advances: DR-1, DR-2, DR-5, DR-6, DR-7, DR-8 (in-process), DR-11.

**Files**
- New: `packages/runtime/src/worker.ts`, `packages/runtime/test/worker.test.ts` (memory, the id-named tests), `packages/runtime/test/worker.pg.test.ts` (same on Postgres, id-named), `packages/runtime/test/worker-scenarios.ts` (scenario functions taking an `Env`).

**Interfaces**
```ts
import type { Pool } from 'pg';
import type { EventStore } from '@loopwork/eventlog';
import type { NodeRegistry } from '@loopwork/engine';
export type RunWorkerOptions = {
  pool: Pool; store: EventStore; registry: NodeRegistry; workerId?: string;
  leaseMs?: number; heartbeatMs?: number; pollMs?: number; maxTakeovers?: number; maxConcurrentRuns?: number; idleExitMs?: number;
  signal: AbortSignal;
  cancelGraceMs?: number;      // addition, passed to executeRun
  log?: WorkerLogger;          // addition; default writes one JSON line per call to process.stderr
};
export class WorkerOptionsError extends Error { readonly code = 'E_WORKER_OPTIONS' }
export function runWorker(opts: RunWorkerOptions): Promise<void>;
export function runWorkerWith(queue: WorkerQueue, opts: Omit<RunWorkerOptions, 'pool'>): Promise<void>;   // test seam, not in index.ts
```

**Steps**
- [ ] Tests first. Id-named tests in `worker.test.ts` and `worker.pg.test.ts` (each body calls a scenario function with its env; short real durations `leaseMs 300`, `heartbeatMs 100`, `pollMs 50`):
  - [ ] `DR-1:` three-item `range -> identity -> discard` run, `enqueue`, one `runWorkerWith(memoryEnv().queue, {idleExitMs: 200, ...})` (pg: `runWorker({pool,...})`): resolves by itself; log ends in one `RunSucceeded`; `RunStarted.workerId` is the given `workerId`; job `done`.
  - [ ] `DR-2:` 6 queued runs, two workers started together, a `slow` step (about 80 ms per run); a per-run counter of concurrently executing steps never exceeds 1 and every run executed once (`StepSucceeded` count per run is its item count, `RunStarted` count is 1); sampled inside the slow step, `env.job(runId).leaseOwner` equals the `RunStarted.workerId` for that run; both workers took part (each executed at least one run, using `maxConcurrentRuns: 1`, else the assertion is dropped).
  - [ ] `DR-5:` run in progress, `env.steal(runId, 'intruder')`: the step's `ctx.signal` aborts within `heartbeatMs + SLACK_MS`, no `RunCancelled`, nothing written after the steal, the worker keeps serving a second queued run to success.
  - [ ] `DR-6:` (running) cancel mid-step: `RunCancelled` within `2 * pollMs + cancelGraceMs + SLACK_MS` (`cancelGraceMs: 100`); (queued) `requestCancel` before any worker exists, then start a worker: log is exactly `RunCreated, RunCancelled`, step never called, job `done`.
  - [ ] `DR-7:` poisoned run crashed 3 times with `maxTakeovers: 2` (each crash = `queue.claim` by a worker id that then vanishes, wait out `leaseMs: 150`), plus a healthy queued run: the worker ends the poisoned run `RunFailed{reason:'crash-loop'}` without executing it, completes the healthy run, and is still serving (a run enqueued afterwards also succeeds).
  - [ ] `DR-8: graceful stop (in-process): ...`: worker A on a multi-item `slow` run with `leaseMs: 60_000`, abort A's `signal` mid-run: `runWorker` resolves, job `queued` with `lease_owner` null and `attempts` 0, log has no terminal, flushed step events present; worker B starts and finishes the run well before 60 s (assert it finishes in under 3 s, i.e. no lease wait) with one `StepSucceeded` per item and `RunStarted` attempts 1 and 2.
  - [ ] `DR-11:` no work: resolves by itself within `idleExitMs + SLACK_MS` and not before `idleExitMs`; a worker with a run in flight does not exit mid-run (`idleExitMs` shorter than the run), and exits after it.
  - [ ] Unnamed: `maxConcurrentRuns: 2` never runs a third run at once; a failing `claim` (queue stub) is logged and the loop keeps polling; `workers` upsert on start and each `heartbeatMs` (`touchWorker` calls, memory: counted; pg: row present with a moving `heartbeat_at`); every option validation case in D21 rejects with `WorkerOptionsError`; `signal` already aborted at start resolves without claiming; stop with two runs in flight releases both.
- [ ] Implement `worker.ts` (loop as in the SPEC "Code Style" snippet: claim while `active.size < maxConcurrentRuns`, `continue` after a claim, else `await sleep(pollMs, signal)` swallowing the abort; track `lastBusy` for `idleExitMs`; `touchWorker` on start and a `heartbeatMs` interval cleared on exit; graceful stop: stop claiming, call `handle.stop()` on every active run, `await` all `done`, resolve). `runWorker` validates (D21) then calls `runWorkerWith(pgQueue(opts.pool), opts)`. Default logger writes to `process.stderr` only.
- [ ] Gate; commit `T5: ...`.

## T6: public exports, criteria registration and the slice gate

Depends on: T5. Advances: all (surface and bookkeeping).

**Files**
- Modify: `packages/runtime/src/index.ts`, `packages/runtime/test/index.test.ts`, `scripts/criteria-map.mjs`, `scripts/test/criteria-map.test.ts`.

**Interfaces**
- `index.ts` additionally exports `runWorker`, `WorkerOptionsError`, `isCancelRequested`, and types `RunWorkerOptions`, `WorkerLogger`. Not exported: `runWorkerWith`, `pgQueue`, `WorkerQueue`, `createGate`, `runClaimed`.

**Steps**
- [ ] `index.test.ts`: the exact export set (slice 1's list plus the three names) and the two type shapes; fails first.
- [ ] Append `'DR-1','DR-2','DR-5','DR-6','DR-7','DR-8','DR-11'` to `EXPECTED_IDS` in `scripts/criteria-map.mjs` (a tightening, in the same style as the other slices) and change the pinned length in `scripts/test/criteria-map.test.ts` from 49 to 56 plus the id assertion; confirm the criteria scan reaches `packages/runtime/test` (if `testDirs` does not, extend it: report it).
- [ ] Full gate: `pnpm -r build`, `pnpm typecheck`, `pnpm lint`, `pnpm check:arch` (rule 5: runtime imports only `eventlog` and `engine`), `scripts/floor-guard.sh`, `pnpm check:task` (< 90 s; the changed-line coverage gate must pass on the unit tests of `worker.ts`, `run-claimed.ts`, `gate.ts`, `worker-queue.ts`), `node scripts/criteria-map.mjs` exits 0. Confirm every `DR-n:` test exists in both `worker.test.ts` and `worker.pg.test.ts`.
- [ ] If a Postgres is available (CI), `pnpm test:pg` green; otherwise record "pg tests not run locally" in the commit body. Commit `T6: ...`.

## Concerns to carry into review

- Lockfile importer change (see Ask-first review item 1): required by CI `--frozen-lockfile`.
- D13 relies on the barrier order `getRun` -> `heartbeat` -> `executeRun` and on `executeRun` appending `RunStarted` before any other event; a future engine change that appends something else first (or a worker change that moves `getRun` after `heartbeat`) breaks the proof. T4's barrier-race scenarios pin both.
- D12's `drain` mode drops a terminal event the engine decided just before the stop; the run is then resumed and finishes again (an item may be re-executed after a graceful stop; the log still has one `StepSucceeded` per item).
- The in-memory queue double is a test device only; the parity contract (T2) runs against Postgres in CI, so a divergence fails there. Pg variants cannot run in this WSL (no usable Postgres) and are verified by the CI `pg` job.
- Known limit: a graceful stop during a last-allowed retry attempt leaves a `StepStarted` with no outcome, so resume treats it as a crash and fails the run (same as kill -9); fixing it needs an engine change.
- Known limit: on stop, `runWorker` waits at most `leaseMs` for in-flight runs; a run still hung after that (stuck pg or store call) is abandoned (its writes fenced, its heartbeat stopped) and the lease then expires so another worker takes over.
- Slice 3 carry-forward: a gracefully stopped worker's `workers` row stays "alive" for `3 * heartbeat` (D19).
