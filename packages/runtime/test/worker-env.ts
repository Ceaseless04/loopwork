import { MemoryStore } from '@loopwork/eventlog';
import type { EventStore } from '@loopwork/eventlog';
import type { WorkerQueue } from '../src/worker-queue.js';
import { MemoryQueue } from './memory-queue.js';

export type JobView = { state: string; leaseOwner: string | null; attempts: number; cancelRequested: boolean };

export type Env = {
  store: EventStore;
  queue: WorkerQueue;
  enqueue(runId: string): Promise<void>;
  requestCancel(runId: string): Promise<void>;
  job(runId: string): Promise<JobView | undefined>;
  steal(runId: string, newOwner: string): Promise<void>;
  dispose(): Promise<void>;
};

/** MemoryStore + MemoryQueue. enqueue rejects for a run the store does not know, like the jobs FK. */
export function memoryEnv(): Env {
  const store = new MemoryStore();
  const q = new MemoryQueue();
  return {
    store,
    queue: q,
    async enqueue(runId) {
      if (!(await store.getRun(runId))) throw new Error(`unknown run ${runId} (jobs FK)`);
      q.enqueue(runId);
    },
    async requestCancel(runId) {
      q.requestCancel(runId);
    },
    async job(runId) {
      return q.job(runId);
    },
    async steal(runId, newOwner) {
      q.steal(runId, newOwner);
    },
    async dispose() {},
  };
}
