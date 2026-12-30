import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { Env } from './worker-env.js';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const flow = { version: 1, id: 'f', name: 'F', nodes: {}, edges: [] } as never;

/**
 * Registers the WorkerQueue contract (call inside a describe). Each case gets its own env from `make`
 * (the plan's `queuePortContract(env)` shape cannot give per-case isolation, so it takes a factory).
 */
export function queuePortContract(make: () => Env | Promise<Env>): void {
  let env: Env;
  beforeEach(async () => {
    env = await make();
  });
  afterEach(async () => {
    await env.dispose();
  });

  const queued = async (): Promise<string> => {
    const id = randomUUID();
    await env.store.create(id, { type: 'RunCreated', flow, createdBy: 'cli' });
    await env.enqueue(id);
    return id;
  };

  it('claims FIFO by available_at', async () => {
    const a = await queued();
    await sleep(10);
    const b = await queued();
    expect((await env.queue.claim({ workerId: 'w1', leaseMs: 60_000 }))?.runId).toBe(a);
    expect((await env.queue.claim({ workerId: 'w1', leaseMs: 60_000 }))?.runId).toBe(b);
    expect(await env.queue.claim({ workerId: 'w1', leaseMs: 60_000 })).toBeUndefined();
  });

  it('does not hand out a live lease; an expired one is a takeover that bumps attempts', async () => {
    const id = await queued();
    expect(await env.queue.claim({ workerId: 'w1', leaseMs: 150 })).toEqual({ runId: id, attempts: 0, cancelRequested: false });
    expect(await env.queue.claim({ workerId: 'w2', leaseMs: 150 })).toBeUndefined();
    await sleep(250);
    expect(await env.queue.claim({ workerId: 'w2', leaseMs: 60_000 })).toEqual({ runId: id, attempts: 1, cancelRequested: false });
    expect(await env.job(id)).toMatchObject({ state: 'leased', leaseOwner: 'w2', attempts: 1 });
  });

  it('release requeues without bumping attempts', async () => {
    const id = await queued();
    await env.queue.claim({ workerId: 'w1', leaseMs: 60_000 });
    expect(await env.queue.release({ runId: id, workerId: 'w1' })).toBe(true);
    expect(await env.job(id)).toMatchObject({ state: 'queued', leaseOwner: null, attempts: 0 });
    expect(await env.queue.claim({ workerId: 'w2', leaseMs: 60_000 })).toEqual({ runId: id, attempts: 0, cancelRequested: false });
  });

  it('heartbeat, release and complete are false for a non-owner and change nothing', async () => {
    const id = await queued();
    await env.queue.claim({ workerId: 'w1', leaseMs: 60_000 });
    const other = { runId: id, workerId: 'w2' };
    expect(await env.queue.heartbeat({ ...other, leaseMs: 60_000 })).toBe(false);
    expect(await env.queue.release(other)).toBe(false);
    expect(await env.queue.complete(other)).toBe(false);
    expect(await env.job(id)).toMatchObject({ state: 'leased', leaseOwner: 'w1', attempts: 0 });
    expect(await env.queue.heartbeat({ runId: id, workerId: 'w1', leaseMs: 60_000 })).toBe(true);
  });

  it('complete makes the job unclaimable, and enqueue requeues it with attempts 0 and the cancel flag cleared', async () => {
    const id = await queued();
    await env.queue.claim({ workerId: 'w1', leaseMs: 60_000 });
    await env.requestCancel(id);
    expect(await env.queue.complete({ runId: id, workerId: 'w1' })).toBe(true);
    expect(await env.job(id)).toMatchObject({ state: 'done', leaseOwner: null });
    expect(await env.queue.claim({ workerId: 'w2', leaseMs: 60_000 })).toBeUndefined();
    await env.enqueue(id);
    expect(await env.job(id)).toMatchObject({ state: 'queued', attempts: 0, cancelRequested: false });
    expect(await env.queue.claim({ workerId: 'w2', leaseMs: 60_000 })).toEqual({ runId: id, attempts: 0, cancelRequested: false });
  });

  it('requestCancel is visible through cancelRequested and claim().cancelRequested', async () => {
    const id = await queued();
    expect(await env.queue.cancelRequested(id)).toBe(false);
    await env.requestCancel(id);
    expect(await env.queue.cancelRequested(id)).toBe(true);
    expect((await env.queue.claim({ workerId: 'w1', leaseMs: 60_000 }))?.cancelRequested).toBe(true);
    expect(await env.queue.cancelRequested(randomUUID())).toBe(false);
  });

  it('steal makes the old owner heartbeat false', async () => {
    const id = await queued();
    await env.queue.claim({ workerId: 'w1', leaseMs: 60_000 });
    expect(await env.queue.heartbeat({ runId: id, workerId: 'w1', leaseMs: 60_000 })).toBe(true);
    await env.steal(id, 'w2');
    expect(await env.queue.heartbeat({ runId: id, workerId: 'w1', leaseMs: 60_000 })).toBe(false);
    expect(await env.queue.heartbeat({ runId: id, workerId: 'w2', leaseMs: 60_000 })).toBe(true);
    expect(await env.job(id)).toMatchObject({ leaseOwner: 'w2', attempts: 1 });
  });

  it('memory/pg enqueue rejects a run unknown to the store', async () => {
    await expect(env.enqueue(randomUUID())).rejects.toThrow();
  });
}
