# Spec: fix-engine (issues #29, #31)

Footprint: `packages/engine` only. Verified against origin/main b9f6a69.

## #29 Timers above 2^31-1 ms fire at once
`withInstance` (frames.ts:78) arms `setTimeout(..., Math.max(0, limit - loggedElapsedMs))`; Node clamps delays > 2147483647 to 1 ms, so a large `maxDurationMs` expires the budget immediately. Same defect in `sleep(ms)` (frames.ts:32), fed by `backoffMs` for `fixed` backoff, which is uncapped (`policy.baseMs`; only exponential is capped at 60s). Graph validation accepts any positive integer, and graph is out of scope.

## #31 Resume source hash differs from the JSON round trip
`canonicalHash` (resume.ts:42) hashes the live value, while the logged hash is over the JSON round-tripped value. `{b: undefined}`, `[undefined]` and `Date` hash differently, so resume fails with "not deterministic" every time.

## Acceptance criteria
1. A frame with `maxDurationMs` > 2147483647 does not fire BudgetExceeded early; a budget of exactly the remaining time still fires on time (existing frames-budget tests stay green).
2. A fixed backoff with `baseMs` > 2147483647 waits for the requested time and does not resolve at once. `sleep` still rejects with `signal.reason` and clears its timer on abort.
3. Resuming a source that yields `{a:1,b:undefined}`, `[1,undefined]` or a `Date` is not reported as non-deterministic; a genuinely different source still is.
4. `canonicalHash` of a live value equals the hash of the same value after `JSON.parse(JSON.stringify(v))`.
5. `pnpm --filter @loopwork/engine test` and `pnpm typecheck` pass. No edits outside `packages/engine`.
