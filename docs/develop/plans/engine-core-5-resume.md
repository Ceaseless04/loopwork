# Plan: engine-core-5-resume

Spec (verbatim brief): `docs/develop/specs/engine-core-5-resume.md`
Source of truth (SPEC wins over the brief): `SPEC-engine-core.md` (Semantics: Retry "Resume", Budgets, Determinism, Resume, Recording; EC-10, EC-11, EC-12, EC-15), `SPEC-event-log.md` (fold: `committed`, `inFlight`, `sideEffects`, `frames.active`, `sideEffectKey`), `CONSTRAINTS.md`. Earlier plans for conventions and decisions D1-D20: `docs/develop/plans/engine-core-{2-skeleton,3-frames,4-loops}.md`.
Branch `feat/engine-core-5-resume`, stacked on local `docs/engine-core-resume-design` (commit 734ce1b, SPEC resume wording; not pushed). Slice 5 of 6. Do not push; a human merges.

Read-only for every task: `CONSTRAINTS.md`, `SPEC-*.md`, `CAPABILITY-MAP.md`, `docs/adr/*`, the public contracts of `@loopwork/graph` / `@loopwork/eventlog` (no event shape changes), thresholds. If a spec point blocks you, write a question to `.develop/inbox/questions/` in the main repo instead of editing a spec.

## Conventions

- TDD inside each task: write the named tests first, see them fail for the right reason, then implement. A task is committed only green, so every task ships its own tests together with its code.
- Test titles for success criteria: `it('EC-10: ...')` etc. (`scripts/criteria-map.mjs` matches `it('<ID>:`). The ID is appended to `EXPECTED_IDS` in the task that first adds its test (never before: the map would go red).
- Environment per command: `export PATH=/root/work/loopwork-wt-phase1-foundation/.tools/bin:/root/.nvm/versions/node/v22.23.3/bin:$PATH`. Fresh worktree has no `node_modules`/`dist`: first command of T1 is `pnpm install --frozen-lockfile --offline` (fall back to `pnpm install --frozen-lockfile`), then `pnpm build`. Never read the lockfile, `node_modules` or `.develop/runs/`.
- Gate after EVERY task (green on its own commit): `pnpm --filter @loopwork/engine test`, `pnpm typecheck`, `pnpm lint`, `pnpm check:arch`, `scripts/floor-guard.sh`. T7 runs the full `check:task` (< 90 s) and the brief's verify commands.
- Floor-guard: never `.skip`/delete a test; do not net-remove `expect(` lines in an edited test (T3 and T5 rewrite two pinned tests: keep or add `expect(` lines, and say in the commit message why the old assertion was replaced). No `console`/stdout in `packages/*`, no suppression comments, no `TODO` stubs.
- Tests use `MemoryStore` + `createBuiltins()` + registered custom fns. No real sleeps; time-dependent tests use `vi.useFakeTimers()` (fakes `Date` too), `afterEach(vi.useRealTimers)`, drive with `vi.advanceTimersByTimeAsync(ms)` to just past the last expected timer (never `runAllTimersAsync()` while a long budget timer is armed). Use `flush: { maxEvents: 1, maxMs: 1 }` only where a test needs events in the store mid-run.
- Resume tests build the partial log by running a reference run to completion (`flush {1,1}`), then copying a prefix of its events into a fresh `MemoryStore` (`create` + `append(..., { expectedSeq: 1 })`), then calling `executeRun` with `expectedSeq = k`. Put the shared "cut and resume" helper in `packages/engine/test/helpers.ts` in T3 (`resumeFrom(events, k, wf, registry, opts)` returning `{ outcome, events }`) and reuse it in T4-T6.
- Commit per task; message names the task id and ends with the attribution trailer the environment demands.
- Mutation spot-check (T7 only): apply locally, confirm a named test fails, revert. Never commit a mutation.
- Guideline: no source file over ~270 lines is a soft target; `scope.ts` is already 281, so put new logic in `resume.ts` helpers wherever a helper is pure.

## Decisions fixed by this plan (D21 onward)

- D21 `ResumePlan = { state: RunState; input: JsonValue | undefined; outputs: Map<string, Output[]>; sources: Map<string, { count: number; sha: string }>; finalFailed: Map<string, string>; retrying: Set<string>; frames: Map<string, FrameLog> }`, with `Output = { port: string; itemId: string; value: JsonValue }`, `FrameLog = { started: number; ended: number; elapsedMs: number; exited: boolean; reason?: string; outputs?: Output[] }`. Keys: `planKey(node, itemId) = \`${node}\0${itemId}\`` for `outputs`, `finalFailed`, `retrying` and `frames` (frames: node = frame id F, itemId = instance X). `emptyPlan()` returns a plan over `emptyRunState()` with empty maps; a fresh log must make every lookup miss (EC-2 and the heap test unaffected). `readPlan` is the only place that scans the log; `// ponytail:` comment: O(log) memory, the spec excludes the resume fold from the O(in-flight) bound; upgrade is a snapshot.
- D22 `readPlan(store, runId)` is one pass: `applyEvent` into the state plus, per event, `RunCreated` -> `input`; `StepSucceeded` with non-empty `outputs` -> `outputs`; `ItemEmitted` -> `sources[node].count++` and `canonicalHash(h, value)` into a per-node running sha256 (keep the live `Hash`s in a local map, store `digest('hex')` into `sources` at the end); `StepFailed` -> `willRetry:false` sets `finalFailed[key] = error.message` and deletes the key from `retrying`, `willRetry:true` adds to `retrying`; `StepStarted` and `StepSucceeded` delete from `retrying`; frame events fill `frames` (`FrameEntered` creates; `IterationStarted` -> `started = max`; `IterationEnded` -> `ended = max`, `elapsedMs +=`; `FrameExited` -> `exited`, `reason`, `outputs`).
- D23 `canonicalHash(h: Hash, v: JsonValue): void` updates `h` with canonical JSON (object keys sorted recursively; arrays keep order) followed by a `\n` separator. The same function feeds `readPlan` and the live source replay, so they agree by construction. Detection compares `h.copy().digest('hex')` with `plan.sources.get(id).sha` at the N-th replayed item.
- D24 `decide(plan, node, itemId)` is pure and returns `{ kind: 'skip'; outputs: Output[] } | { kind: 'run'; attempt: number }`. T1 implements: committed -> skip; `state.nodes.get(node)?.inFlight.get(itemId)` -> `run`, attempt = that + 1; else `run`, attempt 1. T6 adds the optional 4th parameter `retry` and the retry crash windows (still pure, unit-tested in `resume.test.ts`).
- D25 SideEffect cache (T4): one `Map<planKey(node,itemId), Map<key, number>>` in the scope closure. `makeCtx` keeps its per-context call counters `nows`/`randoms` (so a retried attempt restarts at `now#0` and hits the cache), looks up `sideEffectKey`-style string `now#i` in that item's map: hit returns, miss computes, stores, emits `SideEffect`. Entries are deleted at `StepSucceeded` and at a terminal `StepFailed`; a source's entry is deleted when its loop ends. Seeding (`seedEffects(plan)` in `resume.ts`): iterate `plan.state.sideEffects` (keys are `JSON.stringify([node,itemId,key])`, so `JSON.parse`), skip keys whose `(node,itemId)` is committed, sources included (source itemId is `${sid}.out`, never committed).
- D26 Frame dedupe lives in `resume.ts` as `dedupeFrames(plan, emit)` returning a wrapped `emit`, applied to the `host` that `scope.ts` passes to `runInstance`/`runLoopInstance`: skip `FrameEntered` when `plan.frames` has the instance; `IterationStarted(n)` when `n <= started`; `IterationEnded(n)` when `n <= ended`; `FrameExited` when `exited`. All other event types pass through unchanged. Brief footprint extension: this one helper is added to `resume.ts` to keep `scope.ts` small.
- D27 Guard: `unrunnable` returns `{ reason: 'internal' | 'budget'; message: string; node?: string } | undefined` (T3). `badNode` is kept. The "log already holds work" check is deleted. Any `plan.state.frames` instance with `breached` -> `{ reason: 'budget', node: <frame id>, message: 'frame "<id>" breached its budget; the run is not resumable' }`. `RunStarted` is still appended before the guard runs (matches the existing guard). A `failed` run may resume.
- D28 Clarification of EC-10 flow A (flag, not a spec change): the brief says flow A uses the "attempt-based flaky map", but a plain (non-frame) step never retries, so a map that throws on `attempt===1` for odd items would fail the reference run. Flow A therefore uses a deterministic, non-throwing map (e.g. `v * 2`, concurrency 2) and `flaky` only appears in flow C. Flow B has no flaky step (its retry exhaustion is covered by hand-picked cuts in EC-15). If the implementer disagrees, write a question to `.develop/inbox/questions/`; do not weaken an assertion.

## Acceptance-criteria coverage matrix

| ID | Tasks |
|---|---|
| EC-10 | T3 (harness + flow A), T5 (flow B), T6 (flow C) |
| EC-11 | T4 |
| EC-12 | T2 |
| EC-15 (resume half) | T3 (breached cut), T5 (IterationStarted(2) cut, FrameExited-before-delivery cut), T2 (emitted-unconsumed source item delivered once), T6 (willRetry:true cut with backoff, maxAttempts cut in both `onExhausted` modes) |
| No regressions (`check:task` < 90 s, EC-2 and heap test unaffected, two pinned tests updated, criteria map) | every task gate; T3 (execute.test.ts), T5 (frames-loops title), T7 (full run) |
| Mutation spot-check | T7 |

## Dependency DAG

```
T1 -> T2 -> T3 -> T4 -> T5 -> T6 -> T7
```

All tasks after T1 edit `scope.ts` (and T3-T6 share `resume-frames.test.ts` / `resume-equivalence.test.ts` / `helpers.ts`), so their footprints overlap: none may run in parallel. T4 and T5 are logically independent (SideEffect vs frames) but both edit `scope.ts` and `resume.ts`; run them serially, T4 first. T1 is independently runnable.

---

## T1: `resume.ts` (readPlan, decide, canonicalHash, emptyPlan) and unit tests

Depends on: (none)

**Files**
- New: `packages/engine/src/resume.ts`, `packages/engine/test/resume.test.ts`.
- Not touched: everything else (module is unwired; repo stays green).

**Interfaces** (all exported from `resume.ts`, none from `index.ts`)
```ts
export type Output = { port: string; itemId: string; value: JsonValue };
export type FrameLog = { started: number; ended: number; elapsedMs: number; exited: boolean; reason?: string; outputs?: Output[] };
export type ResumePlan = { state: RunState; input: JsonValue | undefined; outputs: Map<string, Output[]>; sources: Map<string, { count: number; sha: string }>;
  finalFailed: Map<string, string>; retrying: Set<string>; frames: Map<string, FrameLog> };
export type Decision = { kind: 'skip'; outputs: Output[] } | { kind: 'run'; attempt: number };
export const planKey = (node: string, itemId: string): string;
export function emptyPlan(): ResumePlan;
export function canonicalHash(h: Hash, v: JsonValue): void;      // Hash from 'node:crypto'
export function readPlan(store: EventStore, runId: string): Promise<ResumePlan>;
export function decide(plan: ResumePlan, node: string, itemId: string): Decision;
```

**Steps**
- [ ] Run `pnpm install --frozen-lockfile --offline` then `pnpm build` in the worktree; confirm `pnpm --filter @loopwork/engine test` is green before touching anything (baseline).
- [ ] Write `resume.test.ts` first. Build logs with `MemoryStore` (`create` + `append`) and small event arrays (no engine run needed). Tests: (a) `canonicalHash` of `{a:1,b:{c:2,d:[1,{y:1,x:2}]}}` equals that of `{b:{d:[1,{x:2,y:1}],c:2},a:1}` and differs when an array is reordered or a value changes (this is the brief's "canonical hash ignores object key order" unit test); (b) `readPlan` on an empty/fresh log (RunCreated only) equals `emptyPlan()` shape: every map empty; (c) `readPlan` indexes: `outputs` only for non-empty `StepSucceeded.outputs`; `sources` count and sha for two sources, sha equal to hashing the same values with `canonicalHash` directly, independent of key order of logged values; `finalFailed` from `StepFailed{willRetry:false}`; `retrying` set after `StepFailed{willRetry:true}` and cleared by a following `StepStarted`, and separately cleared by `StepSucceeded`; `frames` entries for `FrameEntered`, `IterationStarted(1,2)`, `IterationEnded` elapsed summed, `FrameExited` with reason and outputs; `input` taken from `RunCreated`; `state` equals a plain fold of the same events. (d) `decide`: committed with outputs -> `skip` with them; committed with none -> `skip []`; `inFlight` attempt 2 -> `run` attempt 3; `inFlight` after `StepFailed{willRetry:true}` attempt 1 -> `run` attempt 2; unseen -> `run` attempt 1; on `emptyPlan()` -> `run` attempt 1.
- [ ] Run the new tests; confirm they fail (module missing).
- [ ] Implement `resume.ts` per D21-D24. `planKey` uses `\0`. `readPlan` loops `for await (const e of store.read(runId))`, `state = applyEvent(state, e)` starting from `emptyRunState()`, then the index switch of D22. Keep the live per-node `Hash` objects in a local `Map<string, Hash>`; after the loop write `{count, sha: h.digest('hex')}` into `sources`. Add the `// ponytail:` comment on the unbounded maps.
- [ ] Run the gate; confirm green. Commit `engine-core-5 T1: resume plan, decide, canonical hash`.

---

## T2: wire the plan; source replay and determinism check (EC-12); narrowed guard

Depends on: T1

**Files**
- Edit: `packages/engine/src/execute.ts` (replace the read loop with `readPlan`; `state = plan.state`, `input = plan.input`; pass `plan` into `createRunScope`), `packages/engine/src/scope.ts` (`ScopeEnv.plan`; source replay loop), `packages/engine/src/guards.ts` (narrow the work check, below), `packages/engine/test/scope.test.ts` (build `ScopeEnv` with `plan: emptyPlan()`), `scripts/criteria-map.mjs` (append `'EC-12'`).
- New: `packages/engine/test/resume-sources.test.ts`.

**Interfaces**
```ts
// scope.ts
export type ScopeEnv = { /* existing fields */ plan: ResumePlan };
// guards.ts: unchanged signature this task. The work check shrinks to step-level work only:
//   reject when any node in state.nodes has started > 0 (a step already ran). Source-only logs are now resumable.
```

**Steps**
- [ ] Write `resume-sources.test.ts` first (log = `RunCreated`, `RunStarted`, source events only, built by hand or by an aborted reference run cut right after the source events; run with `executeRun`, `flush {1,1}`, `expectedSeq = k`). Tests: (a) `EC-12: a source that yields different items on resume fails internal naming the source` (yields `[1,2,3]`, log holds 3 items, resume source yields `[1,9,3]`; assert `{status:'failed', reason:'internal', node:'src'}` and the message contains `source "src"` and `not deterministic`; assert the log ends in `RunFailed` and no `ItemEmitted` was logged twice); (b) `EC-12: fewer items than logged fails internal` (log has 3, source yields 2); (c) `EC-12: more items than logged after SourceCompleted fails internal` (log has 2 items + `SourceCompleted`, source yields 3); (d) key-order insensitivity at flow level: logged values `{a:1,b:2}`, source yields `{b:2,a:1}` -> no failure; (e) `EC-15: an emitted-unconsumed source item is delivered once and the run succeeds` (log has `ItemEmitted` for items 0 and 1 with no `StepStarted`; resume with a `range`-style source and recording sink; each item seen once by the sink, `ItemEmitted` count equals the source count, one `SourceCompleted`); (f) a log with `SourceCompleted` already logged and exactly N items: no second `SourceCompleted`; (g) a step-level log is still rejected (the old guard behaviour, until T3). Also assert all of: fresh-log run emits events identical in shape to before (existing tests cover this).
- [ ] Run; confirm failures.
- [ ] `execute.ts`: `const plan = await readPlan(store, runId)`; keep the early-return for succeeded/cancelled using `plan.state.status`; use `plan.state` where `state` was used; add `plan` to the `createRunScope` env.
- [ ] `scope.ts` source loop: take `logged = env.plan.sources.get(sid)`, `done = env.plan.state.sourcesCompleted.has(sid)`, a `createHash('sha256')`. For each yielded value: `if (count < N)` { `canonicalHash(h, value)`; `itemId = \`${sid}.out#${count++}\``; if `count === N` and `h.copy().digest('hex') !== logged.sha` -> `env.fail('internal', \`source "${sid}" is not deterministic: items differ from the logged run\`, sid)` and return; `await sendTo(...)` WITHOUT `emit` and without `rec.ready()` (check `signal.aborted`) ; continue }. Else if `done` -> fail internal (`source "${sid}" is not deterministic: yielded more than the N logged items`) and return. Else the existing write-ahead path. After the loop: if `count < N` -> fail internal (`source "${sid}" is not deterministic: yielded count items, N were logged`) and return; emit `SourceCompleted` only if not `done`. With an empty plan N is 0 and `done` false, so the path equals today's.
- [ ] `guards.ts`: replace the compound work condition with `[...state.nodes.values()].some((n) => n.started > 0)` and keep its message (`'log already holds step work; resume of steps lands in engine-core slice 5'`). This is an interim state that T3 deletes.
- [ ] `scope.test.ts`: import `emptyPlan` and add `plan: emptyPlan()` to the env literal.
- [ ] Append `'EC-12'` to `EXPECTED_IDS` in `scripts/criteria-map.mjs` (update the comment: remaining ids EC-10, EC-11, EC-13).
- [ ] Gate (include `node scripts/criteria-map.mjs` exit 0 and `pnpm test scripts/` for `criteria-map.test.ts`). Commit `engine-core-5 T2: source replay and determinism check (EC-12)`.

---

## T3: step replay (`decide` in the pool), final guard, EC-10 harness and flow A

Depends on: T2

**Files**
- Edit: `packages/engine/src/scope.ts` (`handle` calls `decide`), `packages/engine/src/guards.ts` (D27: new return type, delete the work check, breached check), `packages/engine/src/execute.ts` (consume the new guard result), `packages/engine/test/execute.test.ts` (replace the ~line 195 test "a log that already holds work fails as internal (resume is slice 5)"), `packages/engine/test/resume-sources.test.ts` (drop case (g), the old-guard case, replacing it with a step-level resume assertion), `packages/engine/test/helpers.ts` (add `resumeFrom` and a seeded `mulberry32`), `scripts/criteria-map.mjs` (append `'EC-10'`).
- New: `packages/engine/test/resume-equivalence.test.ts`, `packages/engine/test/resume-frames.test.ts` (created with the breached-instance test only; extended in T5 and T6).

**Interfaces**
```ts
// guards.ts
export type Unrunnable = { reason: 'internal' | 'budget'; message: string; node?: string };
export function unrunnable(flow: Flow | undefined, state: RunState, registry: NodeRegistry): Unrunnable | undefined;
// scope.ts: inside the map/sink branch
handle: (item) => { const d = decide(plan, sid, item.itemId); return d.kind === 'skip' ? skip-continuation : runStep(item, d.attempt); }
// test/helpers.ts
export function mulberry32(seed: number): () => number;
export async function resumeFrom(events: LoopworkEvent[], k: number, wf: Flow, registry: NodeRegistry, o?: { flush?: { maxEvents: number; maxMs: number }; signal?: AbortSignal }): Promise<{ outcome: RunOutcome; events: LoopworkEvent[]; store: MemoryStore }>;
```

**Steps**
- [ ] Write the tests first. `resume-equivalence.test.ts`: flow A = `range(8)` > map `double` (deterministic, concurrency 2, D28) > sink `discard`. Reference run `flush {1,1}`; drop the terminal event (`RunSucceeded`) to get the reference log. Cuts: 1, `len`, plus 30 draws from `mulberry32(constant)` in `[2..len-1]`; `LOOPWORK_EC10_ALL=1` runs every k. Per cut `resumeFrom(events, k, ...)` with `flush {1,1}`; plus one extra cut on the default flush. Assertions (every message prints `seed,flow,k`): `succeeded`; exactly one `StepSucceeded` per `(node,itemId)`; key -> canonical-JSON outputs equal the reference; `seq` is 1..n gapless; exactly one `RunSucceeded`; `RunStarted.attempt` strictly increases; `foldRun(events)` has no `inFlight` entries. Make the per-flow test a `describe.each` or loop of `it('EC-10: flow A resume equals the uninterrupted run at every cut', ...)` (one `it` per flow). `resume-frames.test.ts`: `it('EC-15: a log with a breached frame instance is not resumable: failed budget naming the frame')` (run the while-never-false flow from `frames-loops.test.ts`, keep the log up to and including `BudgetExceeded`, drop `RunFailed`; resume gives `{status:'failed', reason:'budget', node:'F'}`, message contains "not resumable"; `RunStarted` was appended before the failure). Also in `resume-equivalence.test.ts` (or `resume-sources.test.ts`): a run that failed on a plain step can be resumed (`failed` status resumes) and a committed step is never re-run (assert `StepStarted` count for committed items does not grow, using a call-counting map).
- [ ] `execute.test.ts`: replace the "log already holds work" test body so it still sits under a retitled `it('a log that already holds step work is resumed to completion (resume replaced the slice-4 rejection)')`: same setup, expect `succeeded`, expect the pre-existing `StepSucceeded` was not duplicated, and keep (or increase) the `expect(` count. The commit message states that this test pinned the pre-slice-5 rejection (floor-guard reason).
- [ ] Run; confirm failures.
- [ ] `guards.ts`: implement D27 (delete `edgeWork`/`inFlight`/committed condition; `badNode` stays; add the breached scan over `state.frames`). `execute.ts`: `finish({ status: 'failed', ...problem })` using the returned reason and node (keep the `!flow` branch).
- [ ] `scope.ts` map/sink branch: replace `handle: (item) => runStep(item, 1)` with the `decide` call. `skip`: return `async () => { for (const o of outputs) { if (signal.aborted) return; await sendTo(\`${sid}.out\`, { itemId: o.itemId, value: o.value }); } }` (no events, runs after the permit is released; a sink skip has no outputs). `run`: `runStep(item, d.attempt)`. `runStep` is unchanged (its live retry recursion keeps using `attempt + 1`).
- [ ] `helpers.ts`: add `mulberry32` and `resumeFrom` (fresh `MemoryStore`, `create` + `append(prefix, { expectedSeq: 1 })`; `executeRun` with `expectedSeq = k`, `workerId: 'resume'`, registry, `signal: new AbortController().signal`; return outcome, full re-read events, store). Check `startRun` in the same file for the exact create/append idiom and reuse it.
- [ ] Append `'EC-10'` to `EXPECTED_IDS`. Run the full engine suite, `criteria-map`, then the gate. Check the flow-A test runtime (budget: the whole EC-10 file < 3 s once all three flows exist; measure now: flow A should be < 1 s). Commit `engine-core-5 T3: step replay, final guard, EC-10 flow A`.

---

## T4: SideEffect cache (EC-11)

Depends on: T3

**Files**
- Edit: `packages/engine/src/scope.ts` (`makeCtx` cache, cache lifetime hooks), `packages/engine/src/resume.ts` (`seedEffects`), `packages/engine/test/resume.test.ts` (unit test for `seedEffects`), `scripts/criteria-map.mjs` (append `'EC-11'`).
- New: `packages/engine/test/resume-determinism.test.ts`.

**Interfaces**
```ts
// resume.ts
export function seedEffects(plan: ResumePlan): Map<string, Map<string, number>>;   // planKey(node,itemId) -> (key -> value); committed items skipped
// scope.ts: makeCtx(node, itemId, attempt, runInput?) keeps its signature; internally uses the cache (D25).
```

**Steps**
- [ ] Tests first. `resume-determinism.test.ts`: (1) `it('EC-11: ctx.now() and ctx.random() return the logged values after a resume whose prefix has the SideEffects but not the StepSucceeded')`: a map `rec` records `ctx.now()`/`ctx.random()` into an array and returns a value; `vi.useFakeTimers()` + `vi.setSystemTime(1_000)`; run a reference with `flush {1,1}`; cut at the index right after that item's `SideEffect` events and before its `StepSucceeded` (find by event scan, not a fixed index); before the second run `vi.setSystemTime(9_999_000)` and `vi.spyOn(Math, 'random').mockReturnValue(0.123)`; second run sees identical values to the first (compare recorded arrays for that item) and the resumed log has no additional `SideEffect` for those keys (count per `(node,itemId,key)` stays 1). Include a partial-prefix variant: only `now#0` logged, the step calls `now()` twice, second value is fresh and logged once with key `now#1`. (2) `it('EC-11: a retry attempt 2 sees attempt 1 values within one live run')`: retry frame (`fail-run`, maxAttempts 2, baseMs 0) around a map that calls `now()` and `random()`, then throws on attempt 1; attempt 2 receives the same values and the log contains exactly one `SideEffect` per key for that item. (3) a source calling `ctx.now()` before yielding: cut after its `SideEffect` events, change `Date.now`, the resumed source sees the logged value (sources seeded). (4) `seedEffects` unit test in `resume.test.ts`: seeds an uncommitted item, skips a committed one, parses node/itemId containing `.`/`#`/`\0`-free characters correctly.
- [ ] Run; confirm failures (new values appear after resume; attempt 2 re-logs).
- [ ] `resume.ts`: implement `seedEffects` (`JSON.parse` each fold key as `[node, itemId, key]`; skip when `plan.state.committed.has(planKey(node, itemId))`).
- [ ] `scope.ts`: create `const effects = seedEffects(plan)` in `createRunScope`. In `makeCtx`, `const cache = effects.get(planKey(node,itemId)) ?? effects.set(...).get(...)`; `logged(key, compute)` returns the cached value when `cache.has(key)` and emits nothing; otherwise computes (`Date.now()` / `Math.random()`), stores, emits `SideEffect`. Delete the item's entry in `effects`: in the map/sink success continuation right after `StepSucceeded` is emitted, in the terminal-failure branch of `runStep` (not for `willRetry`), and in the source loop's `finally`. Keep the per-ctx counters so attempt 2 restarts at index 0.
- [ ] Append `'EC-11'` to `EXPECTED_IDS`. Gate. Commit `engine-core-5 T4: SideEffect cache, shared across attempts and resumes (EC-11)`.

---

## T5: frame replay: dedupe, re-entry, exited loops, time budget (EC-10 flow B, EC-15)

Depends on: T4

**Files**
- Edit: `packages/engine/src/resume.ts` (`dedupeFrames`), `packages/engine/src/scope.ts` (wrap `host.emit`; per-instance `loggedElapsedMs`, exited flag, retry `inst.exhausted` pre-set, loop `ops`), `packages/engine/src/frames.ts` (`withInstance`: optional trailing `exited = false` that skips arming the timer; `runInstance` forwards it), `packages/engine/src/loops.ts` (`ops.exited`, `ops.loggedElapsedMs`; early return for an exited instance), `packages/engine/test/resume-equivalence.test.ts` (flow B), `packages/engine/test/resume-frames.test.ts` (cuts), `packages/engine/test/frames-loops.test.ts` (retitle only), `packages/engine/test/resume.test.ts` (`dedupeFrames` unit tests).

**Interfaces**
```ts
// resume.ts
export function dedupeFrames(plan: ResumePlan, emit: (e: NewEvent) => void): (e: NewEvent) => void;   // D26
// frames.ts
withInstance(h, f, item, iteration, loggedElapsedMs, run, exited = false)    // exited: do not arm the time-budget timer
runInstance(h, f, item, runBody, iteration = 1, loggedElapsedMs = 0, exited = false)
// loops.ts LoopOps gains:
exited(itemId: string): { output?: Item } | undefined;   // defined when plan.frames shows FrameExited for this instance; output = FrameExited.outputs[0] (none if abandoned)
loggedElapsedMs(itemId: string): number;                  // plan.frames elapsedMs for the instance (0 if unseen)
```

**Steps**
- [ ] Tests first. `resume.test.ts`: `dedupeFrames` unit tests (table: `FrameEntered` skipped when instance exists else passed; `IterationStarted(n)` skipped for `n <= started`; `IterationEnded(n)` for `n <= ended`; `FrameExited` skipped if exited; non-frame events and `BudgetExceeded` always pass; an empty plan passes everything). `resume-equivalence.test.ts` flow B: `range(5)` > `foreach(c=2){ retry(max 4, emit-error){ while(lessThan){increment} } }` > sink, same cut harness as flow A (one `it`; reuse the helper, pass the flow name into the message). `resume-frames.test.ts` (hand-picked cuts, found by scanning the reference events, on the foreach > retry > while flow from `frames-loops.test.ts` — copy its registry/flow builders into helpers rather than importing a test file): (a) `EC-15: resume after IterationStarted(2) of the while continues at iteration 2 without re-logging iterations 1 or 2`; (b) `EC-15: resume between FrameExited and delivery of its outputs delivers them once, logs no second FrameExited, and the sink sees each value once`; (c) `EC-15: an already exited while instance is not re-entered`: unit-level via the cut in (b) (assert no second `FrameEntered` for the while instance id); (d) `EC-15: the time budget resumes from the logged elapsedMs`: fake timers, `maxDurationMs` small, log holds `IterationEnded.elapsedMs` close to the limit, assert `BudgetExceeded{used >= limit}` fires after `limit - logged` ms and not after the full limit; and an exited instance arms no timer (no `BudgetExceeded` after advancing time past the limit); (e) `EC-15: a retry instance logged retries-exhausted (emit-error) resumes exhausted`: cut after `FrameExited{retries-exhausted}` but before the error send; the error output reaches its consumer once, with the logged message.
- [ ] Retitle only the `it('EC-15: nested frames (foreach > retry > while) execute ...; the resume half lands in slice 5'` in `frames-loops.test.ts` (~line 312) to drop the `; the resume half lands in slice 5` suffix. Floor-guard: this is a retitle, not a removal; state in the commit message that the suffix described unfinished work. Keep every `expect(`.
- [ ] Run; confirm failures (duplicate frame events).
- [ ] Implement `dedupeFrames`. In `scope.ts` `const host = { rec, emit: dedupeFrames(plan, emit), ... }`. For foreach/retry: `runInstance(host, ..., item, runBody, 1, log?.elapsedMs ?? 0, log?.exited ?? false)` where `log = plan.frames.get(planKey(sid, item.itemId))`; they always re-enter the body even if exited. In `runBody` for `n.frame === 'retry'`: if `log?.exited && log.reason === 'retries-exhausted'` pre-set `inst.exhausted = { message: (log.outputs?.[0]?.value as { message: string }).message }` before building `bodyRetry`. Loops: `ops.exited` and `ops.loggedElapsedMs` read `plan.frames`; in `runLoopInstance` call `ops.exited(item.itemId)` first: if defined, `await h.send('out', output)` when `output` exists and return, without entering; otherwise `withInstance(h, f, item, 1, ops.loggedElapsedMs(item.itemId), ...)`. `withInstance`: `if (!exited) inst.timer = setTimeout(..., Math.max(0, limit - loggedElapsedMs))`. The wrapper means `FrameEntered`/`IterationStarted`/`IterationEnded`/`FrameExited` for logged instances are no-ops; while loops re-run from iteration 1 and their committed body steps replay `iter#n` entry items through the T3 `decide` path.
- [ ] Gate (also check `wc -l packages/engine/src/*.ts` and keep `scope.ts` growth minimal). Commit `engine-core-5 T5: frame replay, loop re-entry, resumed time budget (EC-10 flow B, EC-15)`.

---

## T6: retry crash windows (EC-10 flow C, EC-15)

Depends on: T5

**Files**
- Edit: `packages/engine/src/resume.ts` (`decide` retry parameter), `packages/engine/src/scope.ts` (`handle` acts on the new decisions), `packages/engine/test/resume.test.ts`, `packages/engine/test/resume-frames.test.ts`, `packages/engine/test/resume-equivalence.test.ts` (flow C).

**Interfaces**
```ts
// resume.ts
export type RetryPolicy = { maxAttempts: number; backoff: RetryScope['backoff']; emitError: boolean };   // RetryScope from frames.ts; derive in scope.ts from the nearest retry
export type Decision =
  | { kind: 'skip'; outputs: Output[] }
  | { kind: 'run'; attempt: number; waitMs?: number }                  // waitMs: full backoffMs(policy, failedAttempt) when the key is in plan.retrying
  | { kind: 'interrupted'; attempt: number }                            // the resumed attempt would exceed maxAttempts: log synthetic StepFailed, then exhaustion
  | { kind: 'failed'; message: string };                               // emit-error and key in finalFailed: retry.exhaust(message), log nothing
export function decide(plan, node, itemId, retry?: RetryPolicy): Decision;
```
Rules (pure): committed -> skip. Under `retry?.emitError` and `plan.finalFailed.has(key)` -> `failed`. `inFlight` attempt `a`: next = `a + 1` if the key is in `plan.retrying` (the failed attempt was already logged), else the attempt `a` was interrupted so next = `a + 1` too (both resume at `attempt + 1`); `retry` present and `next > maxAttempts` -> `interrupted` with `attempt = a`; otherwise `run` with `attempt: next` and, only when the key is in `plan.retrying`, `waitMs: backoffMs(retry.backoff, a)`. No `inFlight`: `run` attempt 1 (a terminally failed step outside emit-error restarts with a fresh budget). No `retry` (plain step): never `interrupted`/`failed`.

**Steps**
- [ ] Tests first. `resume.test.ts`: pure `decide` table covering each rule above (including exponential backoff `waitMs`, `interrupted` boundary `a === maxAttempts`, `failed` only under `emitError`, fresh budget when `finalFailed` exists but not emit-error). `resume-frames.test.ts` hand-picked cuts: (a) `EC-15: after StepFailed{willRetry:true} resume waits the full backoff and then runs attempt+1`: fake timers, exponential/fixed backoff of a visible size; advance to just before `waitMs` and assert no `StepStarted` yet, hold no permit during the wait (a second independent step with `maxInFlight: 1` proceeds), advance past it and assert `StepStarted{attempt: failed+1}`; (b) `EC-15: a StepStarted at maxAttempts with no result logs a synthetic InterruptedError StepFailed and fails the run (fail-run)`: asserts `StepFailed{attempt: maxAttempts, error.name:'InterruptedError', willRetry:false}` precedes `RunFailed{reason:'step'}` and the fold shows no `inFlight`; (c) same cut with `onExhausted: 'emit-error'`: synthetic `StepFailed` then `FrameExited{retries-exhausted}` with the error output and the run `succeeded`; (d) `EC-15: under emit-error a step whose terminal StepFailed is logged is not re-run`: counting map asserts zero new `StepStarted`, the error output carries the logged message, no second `StepFailed`; (e) outside emit-error (fail-run) a terminally failed step restarts at attempt 1: `StepStarted{attempt: 1}` appears again and a following success commits. Flow C in `resume-equivalence.test.ts`: `range(4)` > fan-out map (`[v, v+10]`) > `foreach{ retry(fail-run, maxAttempts 4, baseMs 0){ flaky } }` > sink, with `flaky` throwing only when `ctx.attempt === 1` and the item index is odd (index parsed from the itemId's last `#n`). Assert the same EC-10 invariants at every cut.
- [ ] Run; confirm failures.
- [ ] Implement `decide` per the rules. In `scope.ts` derive `policy: RetryPolicy | undefined` from the in-scope `retry` (`{ maxAttempts, backoff, emitError: retry.exhaust !== undefined }`) and pass it to `decide`. In `handle`: `failed` -> `return retry!.exhaust!(d.message)` (matches the existing emit-error path, no event); `interrupted` -> `emit` the synthetic `StepFailed{node, itemId, attempt: d.attempt, error:{name:'InterruptedError', message:\`step interrupted by a crash on its last attempt (maxAttempts=\${n})\`}, willRetry:false}` then the same exhaustion branch the live failure uses (`retry.exhaust(message)` or `env.fail('step', message, sid)`); `run` with `waitMs` -> return a continuation that `sleep(waitMs, signal)` (tolerating abort exactly like the live retry continuation) then `runHeld(stepLimiter, (it) => runStep(it, d.attempt), item, signal)` and runs the continuation it returns (hold no permit while waiting); plain `run` -> `runStep(item, d.attempt)`. Factor the exhaustion branch of `runStep` into a local `exhaust(message)` shared by the live and interrupted paths so the two cannot diverge.
- [ ] Gate. Commit `engine-core-5 T6: retry crash windows (EC-10 flow C, EC-15)`.

---

## T7: docs, regression sweep and mutation spot-check

Depends on: T6

**Files**
- Edit: `README.md` (line 14: replace "Resume and Postgres land in later slices." with the resume behaviour sentence and "Postgres and cancel grace land in a later slice"), `packages/engine/src/guards.ts` (fix the stale doc comment "plain flows, fresh logs only"), `packages/engine/src/execute.ts` (update stale comments mentioning slice 5/resume if any: `grep -n "slice 5\|resume" packages/engine/src packages/engine/test`), `scripts/criteria-map.mjs` (comment only: remaining id is EC-13).

**Steps**
- [ ] `grep -rn "slice 5" packages/engine scripts README.md` and fix every stale pointer (comments only, no behaviour). Do not edit `SPEC-*.md` or `CONSTRAINTS.md`.
- [ ] Run the brief's verify commands: `pnpm --filter @loopwork/engine test`; `LOOPWORK_BASE_REF=$(git rev-parse docs/engine-core-resume-design) pnpm check:task` (< 90 s; changed-line coverage >= 80%; if a new line is uncovered, add a test rather than a waiver); `pnpm check:arch`; `node scripts/criteria-map.mjs` (exit 0; EC-10/11/12 mapped). Run `LOOPWORK_EC10_ALL=1 pnpm --filter @loopwork/engine test resume-equivalence` once to confirm every cut passes. Confirm EC-2 and `stream-heap.timed.test.ts` are green and unchanged, and that the EC-10 file runs in < 3 s on the default seed set.
- [ ] Mutation spot-check, one at a time, each reverted via `git checkout -- <file>` after confirming a NAMED test fails: (1) skip the committed check in `decide` (always `run`) -> an EC-10 or `resume.test.ts` test fails; (2) drop `dedupeFrames` wrapping in `scope.ts` -> `resume-frames.test.ts` (a)/(b) and EC-10 flow B fail; (3) drop the sha compare in the source loop -> `EC-12` mismatch test fails; (4) swap `attempt + 1` for `attempt` in `decide` -> `resume.test.ts` and the retry cut fail. Record test names in the final report; commit nothing from this step.
- [ ] `git status` clean apart from the README/comment edits; commit `engine-core-5 T7: docs and stale comments`.
