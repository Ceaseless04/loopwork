import { MemoryStore } from '@loopwork/eventlog';
import type { NodeRegistry } from '@loopwork/engine';
import { expect, it } from 'vitest';
import type { WorkerQueue } from '../src/worker-queue.js';
import { runWorkerWith } from '../src/worker.js';

const stub = (claim: WorkerQueue['claim'], release: WorkerQueue['release'] = async () => true): WorkerQueue => ({
  claim,
  release,
  heartbeat: async () => true,
  complete: async () => true,
  cancelRequested: async () => false,
  touchWorker: async () => {},
});
const base = { store: new MemoryStore(), registry: {} as NodeRegistry, pollMs: 1, heartbeatMs: 10, leaseMs: 1000 };

// Issue 42: one long-lived abort promise raced against every claim kept a reaction per poll until abort.
// Proves: no abort listener from the claim race is alive between polls, so nothing accumulates per poll.
it('holds no abort listener while idle between polls, and none after a claim settles', async () => {
  const ctrl = new AbortController();
  let live = 0;
  const add = ctrl.signal.addEventListener.bind(ctrl.signal);
  const remove = ctrl.signal.removeEventListener.bind(ctrl.signal);
  ctrl.signal.addEventListener = ((...a: Parameters<typeof add>) => (live++, add(...a))) as typeof add;
  ctrl.signal.removeEventListener = ((...a: Parameters<typeof remove>) => (live--, remove(...a))) as typeof remove;
  const seen: number[] = [];
  const queue = stub(async () => {
    seen.push(live); // claim() runs before the race starts and after the previous sleep/race cleaned up
    if (seen.length === 20) ctrl.abort();
    return undefined;
  });
  await runWorkerWith(queue, { ...base, signal: ctrl.signal });
  expect(seen.length).toBe(20);
  expect(seen.every((n) => n === 0)).toBe(true);
});

it('a hung claim plus abort resolves, and a late-landing job is released', async () => {
  const ctrl = new AbortController();
  let land!: (c: { runId: string }) => void;
  const released: string[] = [];
  const queue = stub(
    () => new Promise((r) => (land = r as typeof land)),
    async ({ runId }) => (released.push(runId), true),
  );
  const done = runWorkerWith(queue, { ...base, signal: ctrl.signal });
  await new Promise((r) => setTimeout(r, 20));
  ctrl.abort();
  await done;
  land({ runId: 'late' });
  await new Promise((r) => setTimeout(r, 5));
  expect(released).toEqual(['late']);
});

it('a signal aborted inside a hung claim() still ends the worker', async () => {
  const ctrl = new AbortController();
  const queue = stub(() => {
    ctrl.abort();
    return new Promise(() => {});
  });
  await runWorkerWith(queue, { ...base, signal: ctrl.signal });
});
