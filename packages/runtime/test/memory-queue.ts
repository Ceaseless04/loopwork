import type { WorkerQueue } from '../src/worker-queue.js';
import type { Claimed } from '../src/queue.js';

type Job = {
  state: 'queued' | 'leased' | 'done';
  leaseOwner: string | null;
  leaseExpiresAt: number | null;
  attempts: number;
  cancelRequested: boolean;
  availableAt: number;
  seq: number;
};

/** In-memory twin of the SQL in queue.ts / liveness.ts. Real clock, single process. */
export class MemoryQueue implements WorkerQueue {
  private readonly jobs = new Map<string, Job>();
  private seq = 0;
  readonly workers = new Map<string, number>();

  enqueue(runId: string): void {
    const j = this.jobs.get(runId);
    if (!j) {
      this.jobs.set(runId, { state: 'queued', leaseOwner: null, leaseExpiresAt: null, attempts: 0, cancelRequested: false, availableAt: Date.now(), seq: this.seq++ });
    } else if (j.state === 'done') {
      Object.assign(j, { state: 'queued', attempts: 0, leaseOwner: null, leaseExpiresAt: null, availableAt: Date.now(), cancelRequested: false, seq: this.seq++ });
    }
  }

  requestCancel(runId: string): void {
    const j = this.jobs.get(runId);
    if (j && j.state !== 'done') j.cancelRequested = true;
  }

  job(runId: string): { state: 'queued' | 'leased' | 'done'; leaseOwner: string | null; attempts: number; cancelRequested: boolean } | undefined {
    const j = this.jobs.get(runId);
    return j && { state: j.state, leaseOwner: j.leaseOwner, attempts: j.attempts, cancelRequested: j.cancelRequested };
  }

  steal(runId: string, newOwner: string): void {
    const j = this.jobs.get(runId);
    if (!j) return;
    Object.assign(j, { state: 'leased', leaseOwner: newOwner, leaseExpiresAt: Date.now() + 86_400_000, attempts: j.attempts + 1 });
  }

  async claim(o: { workerId: string; leaseMs: number }): Promise<Claimed | undefined> {
    const now = Date.now();
    const eligible = [...this.jobs.entries()]
      .filter(([, j]) => j.availableAt <= now && (j.state === 'queued' || (j.state === 'leased' && (j.leaseExpiresAt ?? 0) < now)))
      .sort(([, a], [, b]) => a.availableAt - b.availableAt || a.seq - b.seq)[0];
    if (!eligible) return undefined;
    const [runId, j] = eligible;
    if (j.state === 'leased') j.attempts += 1;
    Object.assign(j, { state: 'leased', leaseOwner: o.workerId, leaseExpiresAt: now + o.leaseMs });
    return { runId, attempts: j.attempts, cancelRequested: j.cancelRequested };
  }

  private owned(runId: string, workerId: string): Job | undefined {
    const j = this.jobs.get(runId);
    return j && j.state === 'leased' && j.leaseOwner === workerId ? j : undefined;
  }

  async heartbeat(o: { runId: string; workerId: string; leaseMs: number }): Promise<boolean> {
    const j = this.owned(o.runId, o.workerId);
    if (j) j.leaseExpiresAt = Date.now() + o.leaseMs;
    return j !== undefined;
  }

  async release(o: { runId: string; workerId: string }): Promise<boolean> {
    const j = this.owned(o.runId, o.workerId);
    if (j) Object.assign(j, { state: 'queued', leaseOwner: null, leaseExpiresAt: null });
    return j !== undefined;
  }

  async complete(o: { runId: string; workerId: string }): Promise<boolean> {
    const j = this.owned(o.runId, o.workerId);
    if (j) Object.assign(j, { state: 'done', leaseOwner: null, leaseExpiresAt: null });
    return j !== undefined;
  }

  async cancelRequested(runId: string): Promise<boolean> {
    return this.jobs.get(runId)?.cancelRequested ?? false;
  }

  async touchWorker(o: { workerId: string }): Promise<void> {
    this.workers.set(o.workerId, Date.now());
  }
}
