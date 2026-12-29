# Plan: fix-eventlog

Spec: docs/develop/specs/fix-eventlog.md. Branch fix/audit-eventlog from origin/main. All files under packages/eventlog. SPEC-*.md read-only. Tests keep the EL- prefix style; do not retitle or remove existing it( lines (floor-guard). Run: pnpm --filter @loopwork/eventlog test, pnpm typecheck, pnpm lint.

## Acceptance map
- AC1, AC2: unit-covered (test/fold.test.ts)
- AC3, AC4, AC5: unit-covered (test/store-contract.ts runs against memory; pg runs it via *.pg.test.ts when LOOPWORK_TEST_DATABASE_URL is set)
No UI/HTTP behavior, so no e2e spec.

## T1: fold requires RunCreated first (AC1, AC2)
Depends on: none
Files: packages/eventlog/src/fold.ts, packages/eventlog/test/fold.test.ts
Interfaces: applyEvent(state, e) unchanged signature; imports InvalidEventError from ./store.js.
Steps:
- [ ] Add test: for each non-RunCreated event type (build via existing valid-log helpers or minimal literals), foldRun([e]) and applyEvent(emptyRunState(), e) throw InvalidEventError; state.lastSeq/status unchanged after the throw.
- [ ] Watch it fail.
- [ ] At the top of applyEvent, before any mutation: if (!state.flow && e.type !== "RunCreated") throw new InvalidEventError(`${e.type} before RunCreated`). (flow is set only by RunCreated.)
- [ ] Run the package tests; fix any existing test that folds a headless log by prefixing RunCreated (note it in the commit).

## T2: reject NUL payloads in both stores (AC3, AC4, AC5)
Depends on: none (disjoint from T1 files)
Files: packages/eventlog/src/status.ts (or store.ts), src/memory-store.ts, src/pg-store.ts, test/store-contract.ts
Interfaces: export function assertNoNul(e: NewEvent): void in src/status.ts (next to assertAppendAllowed); throws InvalidEventError("event payload contains U+0000"). Detection: JSON.stringify(e) tested against /(?<!\\)(?:\\\\)*\\u0000/ so an escaped backslash followed by u0000 text is not a false positive.
Steps:
- [ ] Add contract tests in store-contract.ts (run for both stores): (a) append with NUL in a string value rejects InvalidEventError, lastSeq unchanged, run still appendable; (b) NUL in an object key rejects; (c) batch [good, NUL] writes nothing; (d) payload with literal backslash-u0000 text is accepted and read back equal; (e) create with NUL in RunCreated input rejects InvalidEventError and the run does not exist.
- [ ] Watch memory fail.
- [ ] Implement assertNoNul; call it in the existing per-event type-check loop of MemoryStore.append and PgStore.append (before expectedSeq check), and at the start of create in both stores (PgStore: before the transaction).
- [ ] Run unit tests. Run pg tests if a database is available (see below); otherwise state they were not run.

## Postgres availability
At planning time: docker is not on the WSL PATH (Docker Desktop WSL integration off), LOOPWORK_TEST_DATABASE_URL is unset, and no pg_isready server. psql client exists. pg tests need docker-compose.test.yml up (127.0.0.1:55432) or another Postgres; do not start it without telling the user.
