# Plan: fix-engine

Spec: `docs/develop/specs/fix-engine.md`. Branch `fix/audit-engine`. TDD: failing test first. SPEC-*.md read-only. ESM, `.js` import suffixes, no `any`.

## Acceptance map
1. #29 budget: unit-covered (fake timers, `packages/engine/test/frames-budget.test.ts`) -> T1
2. #29 fixed backoff: unit-covered (`frames-retry.test.ts`) -> T1
3. #31 resume non-determinism false positive: unit-covered (`resume-sources.test.ts`) -> T2
4. #31 hash equivalence: unit-covered (`resume-sources.test.ts`) -> T2
5. Green suite, footprint: unit-covered -> T1, T2

## T1: clamp long timers (criteria 1, 2, 5)
Depends on: none.
Files: `packages/engine/src/frames.ts`, `packages/engine/test/frames-budget.test.ts`, `packages/engine/test/frames-retry.test.ts`.
Interfaces: `const MAX_TIMER_MS = 2 ** 31 - 1` (module-private); `sleep(ms, signal)` unchanged signature.
Steps:
- [ ] Add failing tests with fake timers: frame with `maxDurationMs: 2**31 + 1000` has not exited after 10 ms nor after 2**31-1 ms of advance (no BudgetExceeded); fixed backoff `baseMs: 2**31 + 1000` does not resolve after 10 ms.
- [ ] In `sleep`: re-arm in chunks. Use `Math.min(ms, MAX_TIMER_MS)` and, on fire, if time remains, arm again with the remainder (track the deadline with a local `remaining` counter, not `Date.now`, to stay fake-timer friendly); keep abort handler clearing the current timer.
- [ ] In `withInstance`: same chunked re-arm for the budget timer, keeping `inst.timer` pointing at the current timer so `clearTimeout(inst.timer)` in `finally` still cancels it. Extract one small private helper (e.g. `armLong(fn, ms, set)`) only if both sites share it without added complexity.
- [ ] Do not change `backoffMs` or graph validation.
- [ ] Run engine tests and typecheck; commit.

## T2: hash the JSON round trip (criteria 3, 4, 5)
Depends on: none (disjoint files from T1; may run in parallel).
Files: `packages/engine/src/resume.ts`, `packages/engine/test/resume-sources.test.ts`.
Interfaces: `canonicalHash(h: Hash, v: JsonValue): void` unchanged.
Steps:
- [ ] Add failing tests: sources yielding `{a:1,b:undefined}`, `[1,undefined]`, and `new Date(0)` log then resume with no `internal` failure; a source with a changed value still fails as non-deterministic; `canonicalHash` digest of live value equals digest of its `JSON.parse(JSON.stringify(v))`.
- [ ] In `canonicalHash`, normalize first: `const j = JSON.stringify(v); h.update(`${j === undefined ? "null" : canonical(JSON.parse(j))}\n`)` (match whatever the store logs for a top-level undefined; check how the recorder serializes `value`).
- [ ] Run engine tests and typecheck; commit.
