import { executeRun, type NodeRegistry } from '@loopwork/engine';
import { SeqConflictError, type EventStore, type NewEvent } from '@loopwork/eventlog';
import { createGate } from './gate.js';
import type { Claimed } from './queue.js';
import type { WorkerQueue } from './worker-queue.js';

export type WorkerLogger = {
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
};

export type RunDeps = {
  queue: WorkerQueue;
  store: EventStore;
  registry: NodeRegistry;
  workerId: string;
  leaseMs: number;
  heartbeatMs: number;
  pollMs: number;
  maxTakeovers: number;
  cancelGraceMs?: number;
  log: WorkerLogger;
};

export interface RunHandle {
  readonly done: Promise<void>;
  stop(): void;
  /** Gives up on a hung run: fences its store writes and stops its timers so the lease can lapse. */
  abandon(): void;
}

/** Runs one claimed job: barrier (getRun -> heartbeat), guards, executor under a gate, then complete/release. Never rejects. */
export function runClaimed(deps: RunDeps, claimed: Claimed): RunHandle {
  const { queue, log, workerId } = deps;
  const { runId } = claimed;
  const lease = { runId, workerId };
  const gate = createGate(deps.store);
  const ctrl = new AbortController();
  const timers: ReturnType<typeof setInterval>[] = [];
  let abandoned = false;

  const stop = (): void => {
    gate.set('drain');
    ctrl.abort();
  };
  const lose = (): void => {
    gate.set('lost');
    ctrl.abort();
  };
  const abandon = (): void => {
    abandoned = true;
    lose();
    timers.forEach(clearInterval);
  };
  const complete = async (): Promise<void> => {
    if (!(await queue.complete(lease))) log.warn('complete returned false', { runId });
  };
  /** Appends one terminal event straight to the real store, then completes; a lost race drops quietly. */
  const finishWith = async (ev: NewEvent, expectedSeq: number): Promise<void> => {
    try {
      await deps.store.append(runId, [ev], { expectedSeq });
    } catch (e) {
      if (e instanceof SeqConflictError) return;
      throw e;
    }
    await complete();
  };
  /** Runs `fn` every `ms`, never overlapping itself. */
  const every = (ms: number, what: string, fn: () => Promise<void>): void => {
    if (abandoned) return;
    let busy = false;
    timers.push(
      setInterval(() => {
        if (busy) return;
        busy = true;
        fn()
          .catch((e: unknown) => log.error(`${what} failed`, { runId, error: String(e) }))
          .finally(() => (busy = false));
      }, ms),
    );
  };

  const run = async (): Promise<void> => {
    const row = await deps.store.getRun(runId);
    if (!row) throw new Error(`unknown run ${runId}`);
    if (abandoned) return;
    if (!(await queue.heartbeat({ ...lease, leaseMs: deps.leaseMs }))) return; // barrier: lease not ours
    let lastOk = performance.now();

    if (row.status === 'succeeded' || row.status === 'failed' || row.status === 'cancelled') return complete();
    if (claimed.cancelRequested) return finishWith({ type: 'RunCancelled' }, row.lastSeq);
    if (claimed.attempts > deps.maxTakeovers) {
      const message = `claimed ${claimed.attempts} times, more than maxTakeovers ${deps.maxTakeovers}`;
      return finishWith({ type: 'RunFailed', reason: 'crash-loop', message }, row.lastSeq);
    }
    if (ctrl.signal.aborted) {
      await queue.release(lease);
      return;
    }

    every(deps.heartbeatMs, 'heartbeat', async () => {
      try {
        if (await queue.heartbeat({ ...lease, leaseMs: deps.leaseMs })) lastOk = performance.now();
        else lose();
      } catch (e) {
        log.error('heartbeat error', { runId, error: String(e) });
        if (performance.now() - lastOk >= deps.leaseMs - deps.heartbeatMs) lose();
      }
    });
    every(deps.pollMs, 'cancel poll', async () => {
      if (await queue.cancelRequested(runId)) ctrl.abort();
    });

    const outcome = await executeRun({
      runId,
      store: gate.store,
      registry: deps.registry,
      signal: ctrl.signal,
      workerId,
      expectedSeq: row.lastSeq,
      ...(deps.cancelGraceMs !== undefined && { cancelGraceMs: deps.cancelGraceMs }),
    });
    if (gate.mode === 'lost' || outcome.status === 'fenced') return;
    if (gate.stripped) {
      await queue.release(lease);
      return;
    }
    await complete();
  };

  const done = run()
    .catch((e: unknown) => log.error('run failed', { runId, error: String(e) }))
    .finally(() => timers.forEach(clearInterval));
  return { done, stop, abandon };
}
