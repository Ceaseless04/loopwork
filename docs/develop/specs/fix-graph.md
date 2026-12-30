# fix-graph: validateFlow quadratic time/memory on deeply nested frames (issue #30)

Source: GitHub issue 30 (Ceaseless04/loopwork), found by post-merge audit at main b9f6a69. Footprint: packages/graph only. SPEC-graph-model.md is read-only.

## Problem (reproduced on origin/main b9f6a69, shipped code)
`validateFlow` on a chain of N nested foreach frames: N=1000 126 ms/102 MB, N=3000 701 ms/232 MB, N=5000 2177 ms/511 MB, N=20000 heap OOM (crash in the path-sort string flatten). parseFlow accepts 20,000-deep nesting (by design, iterative).
Cause: `walkScopes` (src/walk.ts) builds an O(depth) `scopePath`/`scopeId` for every scope and keeps descending past the depth-8 limit; `checkStructure` then emits one `E_NESTING_DEPTH` per frame beyond level 8 (SPEC-graph-model.md line 150: "reported at every frame beyond the 8th level"), each carrying an O(depth) path, and `validateFlow` sorts by path. Total output is O(N^2) characters, inherent if every frame is reported with a full path.

## Decision (spec tension)
"Every frame beyond the 8th" cannot hold for unbounded depth in bounded memory. Resolution: walkScopes descends at most to depth `MAX_WALK_DEPTH = 64`. All frames at levels 9..65 (i.e. frames inside scopes of depth 8..64) are still reported individually with `E_NESTING_DEPTH`; bodies of scopes at depth 64 are not walked. Beyond that, other checkers (cycles/limits/types/structure refs) do not inspect the too-deep scopes; the flow is already invalid. This is a deliberate bounded narrowing of the spec sentence; flag to spec owner.

## Acceptance criteria
1. AC1: Nesting 9..65 deep: exactly one `E_NESTING_DEPTH` per frame beyond the 8th, path = that frame node pointer (existing behaviour, unchanged). 8 nested pass.
2. AC2: Nesting 20,000 deep: `validateFlow` returns `ok:false` containing `E_NESTING_DEPTH` errors, in under 1 s and under ~100 MB extra heap (no OOM); error count bounded (<= 58).
3. AC3: A 5,000-node flat or shallow flow still validates under the existing GM-8 perf bound; all existing graph tests pass unchanged.
4. AC4: Errors of every other code inside scopes at depth <= 64 are still reported as before.
