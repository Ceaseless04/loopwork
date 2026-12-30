# Plan: fix-graph

Spec: docs/develop/specs/fix-graph.md. Run tests with the repo vitest from packages/graph.

## Task T1: cap walk depth
- **Files:** packages/graph/src/walk.ts
- **Interfaces:** `export const MAX_WALK_DEPTH = 64;` `walkScopes(flow): Iterable<Scope>` unchanged signature; does not push a child scope when `scope.depth + 1 > MAX_WALK_DEPTH`. Comment: `ponytail:` bound on output size, spec narrowing (see spec file).
- **Depends on:** none
- **Advances:** AC1, AC2, AC3, AC4
- **Steps:**
  - [ ] In the frame loop of walkScopes, skip pushing the child scope (but still let the parent scope be yielded, so its frames get E_NESTING_DEPTH from checkStructure) when `scope.depth >= MAX_WALK_DEPTH`.
  - [ ] Confirm checkStructure needs no change: a frame at depth >= 8 in any walked scope is already reported; frames at depth 64 scope are reported, their bodies skipped.
  - [ ] Run existing graph suite; confirm green.

## Task T2: regression tests
- **Files:** packages/graph/test/codes/e-nesting-depth.test.ts (extend; reuse its `nested(n)` helper)
- **Interfaces:** none
- **Depends on:** T1
- **Advances:** AC1, AC2
- **Steps:**
  - [ ] Add: `nested(20000)` -> `ok:false`, every error code `E_NESTING_DEPTH`, count <= 58, completes < 1000 ms (single run, generous bound).
  - [ ] Add: `nested(40)` -> exactly 32 errors (frames 9..40), one per frame, paths ascending in depth (pins AC1 beyond 9).
  - [ ] Verify the 20000 test fails (OOM/timeout) on origin/main code by running before T1 if feasible; then passes after.
  - [ ] Run full packages/graph tests.

## Acceptance map
| Criterion | Proof |
|---|---|
| AC1 | unit-covered (e-nesting-depth.test.ts) |
| AC2 | unit-covered (e-nesting-depth.test.ts) |
| AC3 | unit-covered (perf.test.ts, existing suite) |
| AC4 | unit-covered (existing per-code tests) |
