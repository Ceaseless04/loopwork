# Spec: fix-eventlog (issues #27, #28)

Source: GitHub issues 27 and 28 (post-merge audit at b9f6a69). SPEC-event-log.md is read-only. Footprint: packages/eventlog only.

## #27 fold accepts a log not starting with RunCreated
SPEC-event-log.md (Events section; foldRun section) says foldRun / applyEvent throw InvalidEventError (E_BAD_EVENT) for a log whose first event is not RunCreated. Verified on origin/main: applyEvent (fold.ts) starts from status queued and only nextStatus throws, and it does not throw for RunStarted, RunSucceeded, RunFailed or RunCancelled first.

## #28 U+0000 in payload: pg vs memory divergence
Verified by reading: pg-store.ts casts JSON.stringify(payload) to jsonb, and Postgres jsonb rejects the \u0000 escape. MemoryStore (structuredClone) accepts it. The spec says nothing on NUL.
Design choice (smallest consistent, no SPEC change): both stores reject an event whose JSON-serialised payload contains a U+0000 escape (in a string value or an object key) with InvalidEventError (E_BAD_EVENT), writing nothing. A literal backslash followed by "u0000" text is legal and must still be accepted.

## Acceptance criteria
- AC1: foldRun([non-RunCreated first event]) and applyEvent(emptyRunState(), non-RunCreated) throw InvalidEventError for every non-RunCreated type; state is not mutated on throw.
- AC2: foldRun of a valid log is unchanged (existing fold tests pass).
- AC3: create and append reject a NUL payload with InvalidEventError in MemoryStore and PgStore; nothing is written, the run stays appendable, and a rejected batch writes none of its events.
- AC4: payload containing the literal text backslash-u0000 (escaped backslash) is accepted and round-trips in both stores.
- AC5: validation order stays: unknown run, then event type / NUL, then expectedSeq.
