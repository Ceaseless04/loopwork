# Plan: engine-core-6-cancel-pg

Spec (bundle brief): `docs/develop/specs/engine-core-6-cancel-pg.md`
Source of truth (SPEC wins over the brief): `SPEC-engine-core.md` (Cancellation, Recording, Built-ins, Testing Strategy, Commands, EC-13), `CONSTRAINTS.md`. Conventions and decisions D1-D28: `docs/develop/plans/engine-core-{2-skeleton,3-frames,4-loops,5-resume}.md` (this plan continues at D29).
Branch `feat/engine-core-6-cancel-pg` off `origin/main` (3ba8c32). Slice 6 of 6, the last. Do not push; a human merges.

Read-only for every task: `CONSTRAINTS.md`, `SPEC-*.md`, `CAPABILITY-MAP.md`, `.dependency-cruiser.cjs`, `.github/workflows/ci.yml`, `docker-compose.test.yml`, `docs/adr/*`, public contracts of `@loopwork/graph` / `@loopwork/eventlog`. If a spec point blocks you, write a question to `.develop/inbox/questions/` in the main repo instead of editing a spec.

## Conventions

- TDD inside each task: write the named tests first, see them fail for the right reason, then implement. A task is committed only green, with its tests.
- Test titles for success criteria: `it('EC-13: ...')` (`scripts/criteria-map.mjs` matches `it('<ID>:`). Append the id to `EXPECTED_IDS` in the task that first adds its test, never before.
- Environment per command: `export PATH=/root/work/loopwork-wt-phase1-foundation/.tools/bin:/root/.nvm/versions/node/v22.23.3/bin:$PATH`. The worktree has `node_modules` and `dist` already (`pnpm install`, `pnpm -r build` done). Re-run `pnpm -r build` after editing `src` when a test loads `dist` (stream-heap, bench). Never read the lockfile, `node_modules` or `.develop/runs/`.
- Gate after EVERY task: `pnpm --filter @loopwork/engine test`, `pnpm typecheck`, `pnpm lint`, `pnpm check:arch`, `scripts/floor-guard.sh`. T6 runs the full `check:task` (< 90 s) and `node scripts/criteria-map.mjs`.
- Floor-guard: no `.skip`/deleted tests, no net-removed `expect(` in an edited test (the pinned `builtins.test.ts:157` test keeps its `expect`; say in the commit why anything is replaced). No `console`/stdout in `packages/*/src`, no suppression comments, no `TODO` stubs.
- Time-dependent tests use `vi.useFakeTimers()` + `vi.advanceTimersByTimeAsync(ms)`, `afterEach(vi.useRealTimers)`; no real sleeps. EC-13 is the one place with a never-settling step: it must be driven by fake timers, not a real 5 s wait.
- Commit per task; message names the task id and ends with `Co-Authored-By: Claude Sonnet 5.6 <noreply@anthropic.com>` (or the trailer the environment demands).

## Decisions fixed by this plan

- D29 Grace scope. The grace race applies to **every** decided outcome that aborts workers (`cancelled`, budget/step/internal failure), not only `cancelled`: they share `stop()` and the same hang (a step ignoring its signal blocks return). SPEC names only cancellation; the wider application is a flagged clarification, not a spec change. `fenced` also uses it (stop quietly, bounded).
- D30 Mechanism (`execute.ts` only). `stop()` records `decided`, aborts, closes channels, and arms `graceTimer = setTimeout(release, opts.cancelGraceMs ?? 5000)` (once). `release` resolves a `graceExpired` promise. `await Promise.race([Promise.all(work...), graceExpired])` replaces the bare `await Promise.all`. The timer is cleared (`clearTimeout`) in the `finally` so a normal return leaves no handle (no `unref` needed). After the race, `finish(decided)` runs as today: terminal pushed, `rec.close()` awaited, later pushes ignored by the recorder (`closed`), and `emit` already drops once `ctrl.signal.aborted`. Abandoned `work` promises keep their existing `.catch(stop)` so a late rejection is not an unhandled rejection. `cancelGraceMs: 0` means do not wait. Validate: a negative or non-finite value falls back to the default (document in the type comment).
- D31 Direct recorder calls. `scope.ts:164` (`await rec.flush()` after a sink) and any other direct `rec.push`/`rec.flush` outside `emit` must not log after the terminal: confirm the recorder's `closed` guard covers them (it does: `push` returns when closed) and add a test (T1) that a late-completing ignoring step, released after `executeRun` returned, adds no event.
- D32 pgIdempotent shape. `createBuiltins(opts: { writeLine?, pool? })` (the code names the factory `createBuiltins`; SPEC's `registerBuiltins({ pool })` is the same thing, note only). `pool` type is structural and local to `builtins.ts`: `export type SqlPool = { query(text: string, values?: unknown[]): Promise<unknown> }` (a `pg.Pool` satisfies it; no `pg` import in `packages/engine/src`). `pgIdempotent` is registered **only when `pool` is given**; the existing pin `builtins: discard resolves and registry has no pgIdempotent` stays true without a pool.
- D33 Table-name validation (trust boundary: flow params are user JSON). Accept `^[A-Za-z_][A-Za-z0-9_]{0,62}$`, optionally one `schema.` prefix of the same shape. Anything else throws `TypeError('param "table" must be a plain SQL identifier')` **before** any query (and never echoes SQL). The identifier is then double-quoted per part when interpolated; the key is a bound parameter (`$1`), never interpolated. Statement: `insert into <q> (idempotency_key) values ($1) on conflict do nothing`.
- D34 Sink table contract. The table is owned by the caller (the exit gate creates `e2e_sink`); the engine does not create it. Column `idempotency_key text primary key` (name fixed here; the gate and the pg tests create the table with exactly this). If the exit-gate spec later fixes another name, change it in one place (`INSERT_COLUMN` const). Flag this to the human.
- D35 pg test wiring without a new dependency. Engine `*.pg.test.ts` files import `PgStore`, `migrate` from `@loopwork/eventlog` (existing workspace dep) and the schema helper by relative path `../../eventlog/test/pg-helper.js` (it resolves `pg` from eventlog's own `node_modules`). Do **not** add `pg`/`@types/pg` to `packages/engine/package.json`. If `tsc`/depcruise/lint reject the relative import, STOP with BLOCKED stating the alternative (`pg` + `@types/pg` as engine devDependencies, same versions as eventlog) rather than adding it.
- D36 Pg verification. No Docker daemon is running in this environment (docker CLI present, engine pipe absent); WSL has a distro PostgreSQL 14 cluster (`pg_lsclusters`: 14/main online). The implementer may run `LOOPWORK_TEST_DATABASE_URL=... pnpm test:pg` against a throwaway database on it **only if** a connection works without changing system config (CI uses postgres:16; nothing here depends on 16). Otherwise the pg tests are verified by the CI `pg` job (`pnpm test:pg`, already in `.github/workflows/ci.yml`, unchanged) and the commit/PR must say "pg tests not run locally". `check:task` never runs them (CONSTRAINTS: not in the 90 s budget).
- D37 Bench location. `packages/engine/bench/stream.mjs` (outside `src`, so the stdout floor rule does not apply; it writes its result with `process.stdout.write`, which the eslint config must permit for that path: check `eslint.config.js`, and if `no-console` is the only rule, `process.stdout.write` is fine). It imports the built `../dist/index.js` and carries its own 15-line discarding store (the test `DiscardStore` is TypeScript under `test/`). Script entry: `"bench:stream": "tsc -b && node --max-old-space-size=256 bench/stream.mjs"` in `packages/engine/package.json`. Item count from argv `[2]`, default 100000.

## Acceptance-criteria coverage matrix

| ID | Tasks |
|---|---|
| EC-13 | T1 (test `EC-13:` in `cancel-grace.test.ts`, id appended to the map) |
| Spec "Cancellation" (grace, no events after RunCancelled, late completions dropped) | T1 |
| Spec "Built-ins" pgIdempotent, no new runtime dependency, table validated | T2 |
| Spec "Testing Strategy" pg smoke per frame kind + resume on PgStore | T3, T4 |
| Spec "Commands" bench:stream | T5 |
| EC-1..EC-15 all mapped | T6 (verify), T1 (EC-13) |
| No regressions (`check:task` < 90 s, EC-2 heap test unaffected, builtins pin) | every gate; T6 |

## Dependency DAG

```
T1 ----------------\
T2 -> T3 -> T4 -----+-> T6
T5 ----------------/
```

T1 edits `execute.ts`, `test/cancel-grace.test.ts`, `scripts/criteria-map.mjs`, `scripts/test/criteria-map.test.ts`. T2 edits `builtins.ts`, `index.ts`, `test/builtins.test.ts`. T5 edits `packages/engine/package.json` and `bench/`. These three have disjoint footprints and may run in parallel (T1 and T5 both rebuild `dist`: build serially). T3/T4 share the pg helper file, so they are sequential. T6 depends on all.

---

## T1: cancelGraceMs and EC-13

Depends on: (none). Advances: EC-13, Spec "Cancellation".

**Files**
- Modify: `packages/engine/src/execute.ts`, `scripts/criteria-map.mjs` (append `'EC-13'`; update the comment on line 13 which says EC-13 lands later), `scripts/test/criteria-map.test.ts` (line ~65 list gains `'EC-13'`; keep every existing `expect`).
- New: `packages/engine/test/cancel-grace.test.ts`.

**Interfaces**
- `ExecuteOptions.cancelGraceMs?: number` unchanged in shape; remove the `ponytail: unused until slice 6` comment and document: default 5000, `0` = do not wait, negative / non-finite = default.
- Internal only: `const grace = (ms: number | undefined): number` (private to `execute.ts`).

**Steps**
- [ ] Write `cancel-grace.test.ts` with fake timers and `createBuiltins()` + a custom map `stuck` that returns a never-settling promise and ignores `ctx.signal` (resolvable via a captured `release()` for the late-completion case):
  - [ ] `it('EC-13: abort produces RunCancelled, no events after it, and returns within the 5 s grace although a step ignores its signal')`: start `executeRun` with `flush {1,1}`; wait until the step started; `ctrl.abort()`; `await vi.advanceTimersByTimeAsync(4999)` -> promise still pending; `advanceTimersByTimeAsync(1)` -> outcome `{status:'cancelled'}`; last event is `RunCancelled`, exactly one terminal event.
  - [ ] `it('EC-13: a late completion of the ignoring step after return appends nothing')`: after the return, call `release()`, advance timers, assert the store's event count is unchanged (D31).
  - [ ] `it('EC-13: cancelGraceMs is honoured (200 ms) and 0 does not wait')`.
  - [ ] `it('EC-13: a well-behaved step settles before the grace and the grace timer is cleared')` (assert `vi.getTimerCount() === 0` after return).
  - [ ] `it('EC-13: a budget breach with a signal-ignoring step also returns within the grace')` (D29: `maxDurationMs` frame, stuck body step; `failed{budget}` after the grace).
  - [ ] An already-aborted signal at entry still returns `cancelled` promptly with no step started.
- [ ] See them fail (they hang or time out on the current code), then implement D30 in `execute.ts`.
- [ ] Append `'EC-13'` to `EXPECTED_IDS`, extend the `criteria-map.test.ts` list, run `node scripts/criteria-map.mjs` (EC-13 now mapped).
- [ ] Gate (engine test, typecheck, lint, check:arch, floor-guard); `pnpm -r build`; run `stream-heap.timed.test.ts` to confirm EC-2 unaffected. Commit `T1: ...`.

## T2: pgIdempotent built-in with validated table name

Depends on: (none). Advances: Spec "Built-ins" (pgIdempotent), "Tech Stack" (no runtime dependency).

**Files**
- Modify: `packages/engine/src/builtins.ts`, `packages/engine/src/index.ts` (export type `SqlPool`), `packages/engine/test/builtins.test.ts`.

**Interfaces**
- `export type SqlPool = { query(text: string, values?: unknown[]): Promise<unknown> }`
- `createBuiltins(opts?: { writeLine?: (line: string) => void; pool?: SqlPool }): NodeRegistry`
- Private: `sqlIdent(table: string): string` returning the quoted, validated identifier (D33).
- Sink fn: `(item, ctx, params) => Promise<void>`: validates `params.table` (so a bad table fails the step on first use, before any query), then `pool.query(\`insert into ${q} (idempotency_key) values ($1) on conflict do nothing\`, [ctx.idempotencyKey])`.

**Steps**
- [ ] Add tests with a fake pool (`{ query: vi.fn() }`) in `builtins.test.ts`:
  - [ ] with a pool, `has('sink','pgIdempotent')` is true; without, false (existing test at line ~157 stays untouched and green).
  - [ ] it issues exactly one query whose text is `insert into "e2e_sink" (idempotency_key) values ($1) on conflict do nothing` and values `[ctx.idempotencyKey]`; a second call with the same key issues the same statement (idempotence is the database's job).
  - [ ] `schema.table` is quoted per part (`"s"."t"`).
  - [ ] each of these `table` values throws `TypeError` and issues **no** query: missing, non-string, `''`, `'a b'`, `'t; drop table x'`, `'t"'`, `'1abc'`, `'a.b.c'`, `'.t'`, `'t.'`, a 64-character name, `'t--'`, `'t\u0000'`.
  - [ ] a rejected `pool.query` propagates (the step fails; nothing swallowed).
- [ ] Implement D32/D33/D34. No `pg` import. Keep `builtins.ts` readable; if it passes ~250 lines, move the sink into `packages/engine/src/pg-sink.ts` and register from `builtins.ts` (still no `pg`).
- [ ] Gate; commit `T2: ...`.

## T3: pg test wiring and one smoke test per frame kind on PgStore

Depends on: T2. Advances: Spec "Testing Strategy", Success line (identical on Postgres).

**Files**
- New: `packages/engine/test/pg-engine-helper.ts` (not a test file), `packages/engine/test/frames.pg.test.ts`.
- Modify: `packages/engine/package.json` (add `"test:pg": "vitest run --root ../.. --project pg --passWithNoTests packages/engine/"`, mirroring eventlog; no dependency change), the `scripts/test/*` pin that enumerates package scripts only if one fails.

**Interfaces**
- `openPgRun(): Promise<{ store: PgStore; pool: Pool; dispose(): Promise<void> }>`: `withTestSchema()` from `../../eventlog/test/pg-helper.js` (D35), `migrate(pool)`, `new PgStore(pool)`; disposes the schema on `dispose` (also on setup failure, as eventlog's `open` does).
- `createSinkTable(pool, name): Promise<void>`: `create table <name> (idempotency_key text primary key)`.
- `countSink(pool, name): Promise<number>`.

**Steps**
- [ ] Reuse `startRun`, `pipelineFlow` and friends from `test/helpers.ts` if they take an `EventStore` (they do for fencing); otherwise add the smallest generalisation there without changing existing call sites.
- [ ] Four smoke tests (describe titles name the frame kind; ordinary titles, no criterion ids): each builds `range(N small, e.g. 6)` -> frame -> `sink pgIdempotent{table:'e2e_sink'}` with `createBuiltins({ pool })`, runs `executeRun` on `PgStore` (`flush` default and one `{1,1}` variant for the first test), asserts `succeeded`, `await store.read` shows exactly one `StepSucceeded` per `(node,itemId)`, a gapless `seq`, the frame events for that kind, and `countSink === N` (rows equal items):
  - [ ] `foreach` (concurrency 3): `FrameEntered`/`FrameExited{input-done}` once per item.
  - [ ] `while`: final state emitted; `until`: body ran at least once.
  - [ ] `retry` with `failEvery`/flaky map succeeding on attempt 2 (`baseMs: 0`).
  - [ ] a second statement on the sink with the same `idempotencyKey` leaves the row count unchanged (ON CONFLICT DO NOTHING observed on a real database).
- [ ] Gate (`pnpm test` unit project must not pick up `*.pg.test.ts`: confirm, root config already excludes them). Run `pnpm test:pg` per D36, or record "not run locally; CI pg job". Commit `T3: ...`.

## T4: resume on PgStore

Depends on: T3. Advances: Spec "Testing Strategy", EC-10 on Postgres (smoke only).

**Files**
- New: `packages/engine/test/resume.pg.test.ts`.

**Steps**
- [ ] One test: run `range(8) -> foreach{ retry{ map } } -> sink pgIdempotent` to completion on `PgStore` with `flush {1,1}`; copy a prefix of its events (cut at ~half, drop the terminal) into a second fresh `PgStore` schema via `create` + `append(..., { expectedSeq: 1 })` (`openPgRun` twice); `executeRun` with `expectedSeq = k`; assert `succeeded`, one `StepSucceeded` per `(node,itemId)` identical to the reference, `seq` 1..n gapless, `RunStarted.attempt` increased, and sink row count equals N in the resumed database after pre-seeding the sink with the rows the prefix already delivered (re-execution must not duplicate rows).
- [ ] A second test: a source that returns different items on resume fails `internal` on `PgStore` (jsonb key-order normalisation is exercised: log an object item with keys in non-sorted order; resume with the same logical item and assert it does **not** fail), proving the canonical hash against real `jsonb`.
- [ ] Gate; pg per D36. Commit `T4: ...`.

## T5: bench:stream

Note (repair): ESLint forbids process.stdout under packages/**, so the bench lives at scripts/bench-stream.mjs (imports sibling dist by relative path); the engine script and test point there. Paths below naming packages/engine/bench/ are superseded.

Depends on: (none). Advances: Spec "Commands".

**Files**
- New: `packages/engine/bench/stream.mjs`, `packages/engine/test/bench-stream.test.ts` (calls the script through `execFile` with `process.execPath`, 2000 items, asserts exit 0 and that stdout is one JSON line with numeric `items`, `elapsedMs`, `itemsPerSec`, `peakHeapMb`; skip nothing; needs `dist`, as `stream-heap.timed.test.ts` does).
- Modify: `packages/engine/package.json` (`bench:stream` script per D37).

**Steps**
- [ ] Script: build `range(count) -> stamp(map) -> discard` exactly as the CHILD in `stream-heap.timed.test.ts` does (copy the shape, not the file), run against a discarding store that keeps `RunCreated` + `lastSeq`, sample `process.memoryUsage().heapUsed` every 5000 appended events, print one JSON line `{ items, elapsedMs, itemsPerSec, peakHeapMb }` via `process.stdout.write`.
- [ ] Do not add it to CI or to `check:task`; `pnpm --filter @loopwork/engine bench:stream` is manual. Record one local run's numbers in the commit message (informational; CONSTRAINTS "Measured" ratchet rows stay "unrecorded": do not edit CONSTRAINTS.md).
- [ ] Gate (eslint must accept the script; if it flags `process.stdout.write`, narrow the existing rule override for `packages/*/bench/**` is NOT allowed: write the result with `process.stdout.write` only if lint passes as is, otherwise BLOCKED). Commit `T5: ...`.

## T6: final verification

Depends on: T1, T2, T3, T4, T5. Advances: EC-1..EC-15 mapping, no regressions.

**Files**
- Modify: only if a pin fails (e.g. `scripts/test/*` pins on the engine `package.json` scripts or the CI workflow); never loosen one.

**Steps**
- [ ] `pnpm -r build`, then `node scripts/criteria-map.mjs`: exit 0 and every one of EC-1..EC-15 lists at least one file (EC-1..EC-15 listed literally in `EXPECTED_IDS`; confirm the array contains all 15 ids).
- [ ] `pnpm check:task` in < 90 s (record the time). Coverage: changed lines >= 80%.
- [ ] Mutation spot-check (local, never committed): drop the grace race in `execute.ts` -> an `EC-13` test fails; make `sqlIdent` accept anything -> a validation test fails; remove `on conflict do nothing` -> the T3 smoke fails (only if Postgres is available; otherwise mark "CI only").
- [ ] `git diff origin/main --stat` shows no change to `SPEC-*.md`, `CONSTRAINTS.md`, `.dependency-cruiser.cjs`, `.github/workflows/ci.yml`, `pnpm-lock.yaml`, or any `package.json` dependency block (only the two new script entries).
- [ ] Final report: pg tests run locally or "CI pg job only", the D29/D34/D35 flags, check:task time.

## Open flags for the human (none block planning)

1. D29: grace applies to budget/step/internal failures and `fenced`, not just `cancelled` (SPEC "Cancellation" names only cancel).
2. D34: sink column name `idempotency_key` is fixed here; SPEC-exit-gate does not name it.
3. D35: engine pg tests import the schema helper by relative path from the eventlog package to avoid a new devDependency; fallback is `pg` + `@types/pg` devDependencies (needs approval).
4. D36: Docker daemon is down here; pg tests may be verifiable only by the CI `pg` job.
5. SPEC says `registerBuiltins({ pool })`; code and plan use `createBuiltins({ pool })`.
