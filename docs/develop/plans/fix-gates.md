# Plan: fix-gates (issues #24, #25, #26)

Spec: docs/develop/specs/fix-gates.md. Tests first in each task (red, then green). CONSTRAINTS.md edits touch only the JSON block and add-only prose; the guard flags any removed line there.

## T1 - wire criteria-map into check:task and CI (FG-1)
**Files:** `package.json`, `CONSTRAINTS.md`, `.github/workflows/ci.yml`, `scripts/test/check-scripts.test.ts`
**Interfaces:** none. New string: `check:task` = `pnpm check:fast && pnpm test --coverage && node scripts/criteria-map.mjs && depcruise --validate`.
**Depends on:** none
**Steps:**
- [ ] In check-scripts.test.ts add `it(SC-4: check:task runs the criteria map and CI task job runs it)`: assert `rootScripts()[check:task]` contains `node scripts/criteria-map.mjs` and `.github/workflows/ci.yml` contains that command. Run: red.
- [ ] Edit `check:task` in package.json and the identical string in the CONSTRAINTS.md JSON block (SC-4 equality test must stay green).
- [ ] Add `- run: node scripts/criteria-map.mjs` after `pnpm check:arch` in the ci.yml `task` job.
- [ ] Run `node scripts/criteria-map.mjs` (exit 0) and `pnpm vitest run scripts/test/check-scripts.test.ts`.
Advances: FG-1.

## T2 - no vacuous pg gate, ratchet on e2e (FG-2, FG-3)
**Files:** `package.json`, `scripts/test/check-scripts.test.ts`, `CONSTRAINTS.md`
**Interfaces:** none. `test:pg` = `vitest run --project pg`.
**Depends on:** T1 (same files; serialise)
**Steps:**
- [ ] Add tests: `test:pg` lacks `--passWithNoTests`; `test:e2e` may keep it only if `git ls-files` (or a recursive walk skipping node_modules/dist) finds no `*.e2e.test.ts`, otherwise fail with a message to remove the flag.
- [ ] Remove the flag from `test:pg` in package.json. Leave `test:e2e` unchanged.
- [ ] Add one sentence after the JSON block in CONSTRAINTS.md prose: the e2e gate is vacuous until the first `*.e2e.test.ts` lands; the check-scripts test then forces removing `--passWithNoTests`.
- [ ] Run `pnpm vitest run scripts/test/check-scripts.test.ts`. Do not run test:pg locally (needs the DB); its project glob matching three files is checked with `pnpm vitest list --project pg`.
Advances: FG-2, FG-3.
Honest limit: the e2e half cannot be made strict without either a fake test or a red CI. The ratchet is the most that can be done without inventing coverage.

## T3 - floor-guard catches conditional skips (FG-4)
**Files:** `scripts/floor-guard.sh`, `scripts/test/floor-guard.test.ts`, `scripts/test/fixtures/floor-guard/skipped-test-conditional.diff`
**Interfaces:** none. In `added()` the istest rule becomes: existing patterns, plus `t ~ /[.](skipIf|runIf)[ \t]*[(]/` and `t ~ /[{,][ \t]*(skip|todo)[ \t]*:[ \t]*[^ \t,}]/ && t !~ /(skip|todo)[ \t]*:[ \t]*false/`.
**Depends on:** none (disjoint from T1/T2)
**Steps:**
- [ ] Create the fixture diff (copy the shape of `skipped-test.diff`) adding to a `*.test.ts` one line each: `it.skipIf(c)(...)`, `describe.skipIf(c)(...)`, `test.runIf(false)(...)`, `it(n, { skip: true }, fn)`, `it(n, { todo: true }, fn)`, plus control lines that must NOT fire: `it(n, { skip: false }, fn)` and a plain `it(n, { timeout: 5 }, fn)`.
- [ ] Add a floor-guard test using `runFixture` and `expectFails` listing the four-plus lines, asserting the controls are absent; and one asserting `Test-Change-Reason` excuses it (mirror the lines near 266-278).
- [ ] Run: red. Edit the awk rule in floor-guard.sh; update the header comment and add a Known-limits line (multi-line option objects and `skip` set via variable are not seen).
- [ ] Run `pnpm vitest run scripts/test/floor-guard.test.ts`, then `scripts/floor-guard.sh` on the branch itself (must exit 0 with the Test-Change-Reason-free commits: fixtures live under the exempt secret path only, but test text is a .diff so it is not a test file).
Advances: FG-4.

## DAG
T1 -> T2; T3 independent. T3 can run in parallel with T1/T2 (disjoint files). Task count 3.

## Acceptance map
| Criterion | Proof |
|---|---|
| FG-1 | unit-covered (`scripts/test/check-scripts.test.ts`) |
| FG-2 | unit-covered (`scripts/test/check-scripts.test.ts`) |
| FG-3 | unit-covered (ratchet test); no `e2e/<slug>.spec.ts` exists or is added: behaviour is not UI/HTTP-observable and there are no e2e tests to pin |
| FG-4 | unit-covered (`scripts/test/floor-guard.test.ts` + fixture) |
