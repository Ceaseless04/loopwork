---
mode: needs_implementation
title: engine-core slice 6 of 6 — cancel grace (EC-13), Postgres smoke tests, pgIdempotent sink, bench:stream
branch: feat/engine-core-6-cancel-pg
base: origin/main (3ba8c32)
default_branch: main
created_by: claude-code
---

## What
Close the last engine-core slice, from `SPEC-engine-core.md` (SPEC wins over this brief):

1. **cancelGraceMs / EC-13.** Closes the known gap D9 (engine-core-2 plan): a step that ignores its `signal` blocks the return of `executeRun`. After the outcome is decided and the signal aborted, wait for the workers at most `cancelGraceMs` (default 5000); then flush, append the terminal event, close the recorder and return. Late completions are dropped.
2. **Postgres smoke tests** `*.pg.test.ts`: one smoke test per frame kind (`foreach`, `while`, `until`, `retry`) on `PgStore`, plus a resume on `PgStore` (spec Testing Strategy; Success line "the semantics hold identically on the in-memory store and Postgres").
3. **`sink: pgIdempotent{table}`** built-in: inserts `idempotencyKey` with `ON CONFLICT DO NOTHING`; the Postgres pool is passed in (`createBuiltins({ pool })`); absent pool means the sink is not registered (in-memory tests). The engine gets **no new runtime dependency** (the pool type is structural). The table name is validated at this trust boundary.
4. **`bench:stream`** script (`pnpm --filter @loopwork/engine bench:stream`): 100k-item in-memory run against a discarding store, prints heap and throughput. Not in CI by default.
5. **Criteria map:** every EC-1..EC-15 maps to a named test via `scripts/criteria-map.mjs` (EC-13 is the last missing id).

## Why
Slices 1-5 shipped the engine on `MemoryStore`. EC-13 is the last open success criterion; the exit gate (`SPEC-exit-gate.md`) needs `pgIdempotent` and proof the semantics hold on Postgres.

## Acceptance criteria (verbatim from `SPEC-engine-core.md`)
- **EC-13** Aborting `signal` produces `RunCancelled`, no events after it, and `executeRun` returns within the 5 s grace even if a step ignores its signal.
- Spec "Cancellation": When `opts.signal` aborts: stop scheduling, abort in-flight steps, flush, append `RunCancelled`, return `cancelled`. Steps that ignore the signal are not awaited past `cancelGraceMs`. Aborted steps (cancel or budget) log nothing; after `RunCancelled` the recorder is closed and late completions are dropped.
- Spec "Testing Strategy": `*.pg.test.ts`: one smoke test per frame kind on Postgres.
- Spec "Built-ins": `sink: pgIdempotent{table}` (inserts `idempotencyKey` with `ON CONFLICT DO NOTHING`; used by the exit gate; needs the Postgres pool passed through the built-ins registration, absent for in-memory tests).
- Spec "Commands": `pnpm --filter @loopwork/engine bench:stream      # 100k-item in-memory run, prints heap + throughput`; "`bench:stream` is a script (not in CI by default) and prints peak heap."
- Spec "Tech Stack": `node:*` only. No runtime dependencies beyond the sibling packages.
- EC-1..EC-15 each map to a named test (`node scripts/criteria-map.mjs` exits 0).

## Out of scope
`durable-runtime`; any edit to `SPEC-*.md`; changing completion-order semantics; new node/frame kinds.

## Constraints
`CONSTRAINTS.md` not weakened (floor, 80% changed-line coverage, depcruise, no stdout under `packages/*/src`, no suppression comments). `check:task` stays under its 90 s budget: pg tests and the bench are not in it. No new dependency: if one is needed, stop and report BLOCKED.
