---
mode: needs_implementation
title: fix-gates - close three audit holes in the quality gates (issues #24, #25, #26)
branch: fix/audit-gates
base: origin/main (b9f6a69)
default_branch: main
---

## What
Three gates can pass vacuously. Each was verified against b9f6a69.
- #24 `scripts/criteria-map.mjs` is called by no `package.json` script and no CI step. Verified: `grep` finds it only in its own test. It exits 0 on main today, so wiring it in is safe.
- #25 `test:e2e` and `test:pg` both pass `--passWithNoTests`. Verified: there is no `*.e2e.test.ts` in the repo, so the CI `e2e` job is green with zero tests. Three `*.pg.test.ts` files exist, so the flag is not needed on `test:pg`.
- #26 the skipped-test rule in `scripts/floor-guard.sh` (`[.](skip|todo)[ \t]*[(.]` and `x(it|describe|test)(`) misses `it.skipIf(c)(...)`, `describe.skipIf(c)(...)`, `test.runIf(c)(...)` and `it(name, { skip: true }, fn)`.

## Rules
Gates may only get stricter. No threshold, coverage floor or rule is loosened or removed. No test is skipped, deleted or weakened.

## Acceptance criteria
- **FG-1 (#24)** `check:task` runs `node scripts/criteria-map.mjs`, the CONSTRAINTS.md JSON block carries the identical string (the SC-4 test pins the equality), and the CI `task` job runs it. A test fails if either place drops it.
- **FG-2 (#25, pg)** `test:pg` no longer passes `--passWithNoTests`. A test pins that.
- **FG-3 (#25, e2e)** There are no e2e tests and none is invented. `test:e2e` keeps `--passWithNoTests` only while no `*.e2e.test.ts` exists. A test enforces that: it fails as soon as one exists while the flag is still present, so the gate cannot stay vacuous once e2e coverage starts. The CI `e2e` job stays vacuously green until then: this is stated in the plan and in CONSTRAINTS.md prose, not hidden.
- **FG-4 (#26)** The floor guard reports `skipped-test` on added lines in test files containing `.skipIf(`, `.runIf(`, or an option object `skip:` / `todo:` whose value is not `false`. Fixture diffs plus guard tests prove each form fails and that a commit with `Test-Change-Reason:` still excuses it. Existing fixtures still pass or fail as before.
- No regressions: `pnpm check:task` passes.

## Exact file footprint
- `package.json` (check:task, test:pg)
- `CONSTRAINTS.md` (JSON block `check:task` only, plus one prose sentence on the e2e gap, added outside Exceptions)
- `.github/workflows/ci.yml` (one step in `task` job)
- `scripts/floor-guard.sh` (skipped-test regex, header comment, Known limits)
- `scripts/test/check-scripts.test.ts` (FG-1..FG-3 tests)
- `scripts/test/floor-guard.test.ts` and new fixture `scripts/test/fixtures/floor-guard/skipped-test-conditional.diff` (FG-4)
