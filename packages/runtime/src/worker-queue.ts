import type { Pool } from 'pg';
import { touchWorker } from './liveness.js';
import { claim, complete, heartbeat, isCancelRequested, release, type Claimed } from './queue.js';

export interface WorkerQueue {
  claim(o: { workerId: string; leaseMs: number }): Promise<Claimed | undefined>;
  heartbeat(o: { runId: string; workerId: string; leaseMs: number }): Promise<boolean>;
  release(o: { runId: string; workerId: string }): Promise<boolean>;
  complete(o: { runId: string; workerId: string }): Promise<boolean>;
  cancelRequested(runId: string): Promise<boolean>;
  touchWorker(o: { workerId: string; pid?: number; host?: string }): Promise<void>;
}

export function pgQueue(pool: Pool): WorkerQueue {
  return {
    claim: (o) => claim(pool, o),
    heartbeat: (o) => heartbeat(pool, o),
    release: (o) => release(pool, o),
    complete: (o) => complete(pool, o),
    cancelRequested: (runId) => isCancelRequested(pool, runId),
    touchWorker: (o) => touchWorker(pool, o),
  };
}
