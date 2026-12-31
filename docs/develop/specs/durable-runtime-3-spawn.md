---
mode: needs_implementation
title: durable-runtime slice 3 of 4 - ensureWorker: start a detached worker if none is alive
branch: feat/durable-runtime-3-spawn
base: origin/main (65dc2b3)
default_branch: main
created_by: claude-code
---

## What
Slice 3 of `durable-runtime` (`@loopwork/runtime`, `packages/runtime`), from `SPEC-durable-runtime.md` (SPEC wins over this brief). Slices 1 (queue, liveness, migration 002) and 2 (`runWorker`) are merged. This slice adds `src/spawn.ts`: `ensureWorker(opts)` and its public export. Out of scope: the `loopwork worker` CLI command (`apps/cli` does not exist yet and belongs to the cli module), kill -9 / SIGSTOP / SIGTERM process tests (slice 4), any `run-service` change.

## Why
A front door must be able to enqueue a run and return at once. `ensureWorker` makes sure some worker is serving the queue by spawning a detached one when none is alive, and that worker must outlive the caller.

## Acceptance criteria
Prove these (text copied exactly from the Success Criteria below):

- **DR-9** `ensureWorker` starts exactly one detached worker when none is alive, none when one is; the spawned process survives the caller exiting.
- **DR-11** (slice 3 share) `idleExitMs` makes an idle worker exit 0. Slice 2 proved `runWorker` resolves; here the process exit code 0 is proven with a runtime-owned child entry (a test fixture, because the CLI entry does not exist yet).

Not in this slice: DR-3, DR-4, DR-8 (SIGTERM), DR-10 (slice 4).

## Source spec (verbatim excerpts of `SPEC-durable-runtime.md`)

Contract:
```ts
ensureWorker(opts: { pool: Pool; cmd: string[]; env?: NodeJS.ProcessEnv }): Promise<{ started: boolean; workerId?: string }>
workerAlive(pool: Pool, withinMs?: number /* default 3 * heartbeat */): Promise<boolean>
```

### ensureWorker

Spawn `cmd` (e.g. `['/path/to/node','/path/to/loopwork','worker']`) with `detached: true`, `stdio: 'ignore'`,
`unref()`, **only if** `workerAlive` is false. Races between two callers are harmless: two workers are allowed, the
claim is exclusive. `idleExitMs` defaults to 10 min for spawned workers so abandoned ones disappear.

Success criteria:
- **DR-9** `ensureWorker` starts exactly one detached worker when none is alive, none when one is; the spawned process survives the caller exiting.
- **DR-11** `idleExitMs` makes an idle worker exit 0.

Boundaries: Always: log through an injected logger to stderr. Ask first: changing lease/heartbeat defaults; a second queue table; adding LISTEN/NOTIFY. Never: assume exactly one worker exists.

SPEC-cli.md: "The `worker` command is what `ensureWorker` spawns; the cli passes `[process.execPath, <this bin>, 'worker', '--idle-exit', '600000']`."
