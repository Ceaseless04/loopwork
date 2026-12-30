import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import type { NodeRegistry } from '@loopwork/engine';
import type { EventStore } from '@loopwork/eventlog';
import type { Pool } from 'pg';
import { runClaimed, type RunHandle, type WorkerLogger } from './run-claimed.js';
import { pgQueue, type WorkerQueue } from './worker-queue.js';

export type { WorkerLogger };

export type RunWorkerOptions = {
  pool: Pool;
  store: EventStore;
  registry: NodeRegistry;
  workerId?: string;
  leaseMs?: number;
  heartbeatMs?: number;
  pollMs?: number;
  maxTakeovers?: number;
  maxConcurrentRuns?: number;
  idleExitMs?: number;
  signal: AbortSignal;
  cancelGraceMs?: number;
  log?: WorkerLogger;
};

export class WorkerOptionsError extends Error {
  readonly code = 'E_WORKER_OPTIONS';
  constructor(message: string) {
    super(message);
    this.name = 'WorkerOptionsError';
  }
}

const line = (level: string) => (msg: string, fields?: Record<string, unknown>): void => {
  process.stderr.write(`${JSON.stringify({ level, msg, ...fields })}\n`);
};
const stderrLogger: WorkerLogger = { warn: line('warn'), error: line('error') };

/** Resolves after `ms`, or at once when `signal` aborts. */
const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = (): void => {
      clearTimeout(t);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const t = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });

/** Settles with `p`, or with undefined at once when `signal` aborts; the abort listener never outlives the race. */
const raceAbort = <T>(p: Promise<T>, signal: AbortSignal): Promise<T | undefined> =>
  new Promise((resolve, reject) => {
    const onAbort = (): void => resolve(undefined);
    if (signal.aborted) resolve(undefined); // a listener added after abort never fires
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });

const positive = (n: number) => Number.isFinite(n) && n > 0;

export function runWorker(opts: RunWorkerOptions): Promise<void> {
  return runWorkerWith(pgQueue(opts.pool), opts);
}

export async function runWorkerWith(queue: WorkerQueue, opts: Omit<RunWorkerOptions, 'pool'>): Promise<void> {
  const leaseMs = opts.leaseMs ?? 15_000;
  const heartbeatMs = opts.heartbeatMs ?? 5_000;
  const pollMs = opts.pollMs ?? 500;
  const maxTakeovers = opts.maxTakeovers ?? 5;
  const maxConcurrentRuns = opts.maxConcurrentRuns ?? 4;
  const idleExitMs = opts.idleExitMs ?? 0;
  const problem = !positive(leaseMs)
    ? 'leaseMs must be finite and > 0'
    : !positive(heartbeatMs)
      ? 'heartbeatMs must be finite and > 0'
      : !positive(pollMs)
        ? 'pollMs must be finite and > 0'
        : !(heartbeatMs < leaseMs / 2)
          ? 'heartbeatMs must be < leaseMs / 2'
          : !Number.isInteger(maxTakeovers) || maxTakeovers < 0
            ? 'maxTakeovers must be an integer >= 0'
            : !Number.isInteger(maxConcurrentRuns) || maxConcurrentRuns < 1
              ? 'maxConcurrentRuns must be an integer >= 1'
              : !Number.isFinite(idleExitMs) || idleExitMs < 0
                ? 'idleExitMs must be finite and >= 0'
                : undefined;
  if (problem) throw new WorkerOptionsError(problem);

  const { signal, store, registry } = opts;
  const log = opts.log ?? stderrLogger;
  const workerId = opts.workerId ?? `${hostname()}-${process.pid}-${randomUUID().slice(0, 8)}`;
  const deps = {
    queue,
    store,
    registry,
    workerId,
    leaseMs,
    heartbeatMs,
    pollMs,
    maxTakeovers,
    log,
    ...(opts.cancelGraceMs !== undefined && { cancelGraceMs: opts.cancelGraceMs }),
  };
  const active = new Set<RunHandle>();
  let lastBusy = performance.now(); // monotonic: WSL wall clock jumps

  const host = hostname();
  const touch = (): void => {
    queue.touchWorker({ workerId, pid: process.pid, host }).catch((e: unknown) => log.error('touchWorker failed', { error: String(e) }));
  };
  if (signal.aborted) return;
  touch();
  const beat = setInterval(touch, heartbeatMs);

  try {
    while (!signal.aborted) {
      if (active.size < maxConcurrentRuns) {
        try {
          const pending = queue.claim({ workerId, leaseMs });
          const claimed = await raceAbort(pending, signal);
          if (signal.aborted) {
            // the abandoned claim may still land a job: hand it straight back
            pending.then((c) => c && queue.release({ runId: c.runId, workerId })).catch(() => {});
            break;
          }
          if (claimed) {
            const handle = runClaimed(deps, claimed);
            active.add(handle);
            void handle.done.finally(() => {
              active.delete(handle);
              lastBusy = performance.now();
            });
            lastBusy = performance.now();
            continue;
          }
        } catch (e) {
          log.error('claim failed', { error: String(e) });
        }
      }
      if (idleExitMs > 0 && active.size === 0 && performance.now() - lastBusy >= idleExitMs) break;
      await sleep(pollMs, signal);
    }
  } finally {
    const handles = [...active];
    for (const h of handles) h.stop();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<'timeout'>((resolve) => (timer = setTimeout(() => resolve('timeout'), leaseMs)));
    const drained = await Promise.race([Promise.all(handles.map((h) => h.done)).then(() => 'ok' as const), timeout]);
    clearTimeout(timer);
    if (drained === 'timeout') {
      // the lease lapses and another worker takes over
      log.error('drain timed out, abandoning runs');
      for (const h of handles) h.abandon();
    }
    clearInterval(beat);
  }
}
