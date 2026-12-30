import { MemoryStore } from "@loopwork/eventlog";
import type { Flow } from "@loopwork/graph";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBuiltins, executeRun, type RunOutcome } from "../src/index.js";
import { eventsOf, foreachFrame, frameFlow, pipelineFlow, startRun } from "./helpers.js";

const tick = (): Promise<void> => new Promise<void>((resolve) => setImmediate(resolve)); // setImmediate is not faked below

async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !cond(); i++) await tick();
  expect(cond()).toBe(true);
}

/** `stuck` ignores ctx.signal and never settles until `release()`; `polite` settles when its signal aborts. */
async function start(def: Flow, o: { cancelGraceMs?: number; aborted?: boolean } = {}) {
  const store = new MemoryStore();
  const { expectedSeq } = await startRun(store, "r", def);
  const ctrl = new AbortController();
  if (o.aborted) ctrl.abort();
  const releases: (() => void)[] = [];
  const started = { count: 0 };
  const registry = createBuiltins();
  registry.map("stuck", (item) => {
    started.count++;
    return new Promise((resolve) => releases.push(() => resolve(item)));
  });
  registry.map("polite", (item, ctx) => {
    started.count++;
    return new Promise((resolve) => ctx.signal.addEventListener("abort", () => resolve(item), { once: true }));
  });
  let settled: RunOutcome | undefined;
  void executeRun({
    runId: "r",
    store,
    registry,
    signal: ctrl.signal,
    workerId: "w1",
    expectedSeq,
    flush: { maxEvents: 1, maxMs: 1 },
    ...(o.cancelGraceMs !== undefined && { cancelGraceMs: o.cancelGraceMs }),
  }).then((out) => (settled = out));
  return {
    ctrl,
    store,
    started,
    outcome: () => settled,
    release: () => releases.forEach((r) => r()),
  };
}

const stuckFlow = (fn = "stuck") => pipelineFlow({ mapFn: fn, count: 1 });

describe("cancel grace", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("EC-13: abort produces RunCancelled, no events after it, and returns within the 5 s grace although a step ignores its signal", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const run = await start(stuckFlow());
    await until(() => run.started.count > 0);
    run.ctrl.abort();
    await vi.advanceTimersByTimeAsync(4999);
    await tick();
    expect(run.outcome()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await until(() => run.outcome() !== undefined);
    expect(run.outcome()).toEqual({ status: "cancelled" });
    const events = await eventsOf(run.store, "r");
    expect(events.at(-1)?.type).toBe("RunCancelled");
    expect(events.filter((e) => ["RunCancelled", "RunSucceeded", "RunFailed"].includes(e.type))).toHaveLength(1);
    run.release();
  });

  it("EC-13: a late completion of the ignoring step after return appends nothing", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const run = await start(stuckFlow());
    await until(() => run.started.count > 0);
    run.ctrl.abort();
    await vi.advanceTimersByTimeAsync(5000);
    await until(() => run.outcome() !== undefined);
    const before = (await eventsOf(run.store, "r")).length;
    run.release();
    await vi.advanceTimersByTimeAsync(10_000);
    await tick();
    expect(await eventsOf(run.store, "r")).toHaveLength(before);
  });

  it("EC-13: cancelGraceMs is honoured (200 ms) and 0 does not wait", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const a = await start(stuckFlow(), { cancelGraceMs: 200 });
    await until(() => a.started.count > 0);
    a.ctrl.abort();
    await vi.advanceTimersByTimeAsync(199);
    await tick();
    expect(a.outcome()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await until(() => a.outcome() !== undefined);
    expect(a.outcome()).toEqual({ status: "cancelled" });

    const b = await start(stuckFlow(), { cancelGraceMs: 0 });
    await until(() => b.started.count > 0);
    b.ctrl.abort();
    await vi.advanceTimersByTimeAsync(0);
    await until(() => b.outcome() !== undefined);
    expect(b.outcome()).toEqual({ status: "cancelled" });
    a.release();
    b.release();
  });

  it("EC-13: a well-behaved step settles before the grace and the grace timer is cleared", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const run = await start(stuckFlow("polite"));
    await until(() => run.started.count > 0);
    run.ctrl.abort();
    await until(() => run.outcome() !== undefined);
    expect(run.outcome()).toEqual({ status: "cancelled" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("EC-13: a budget breach with a signal-ignoring step also returns within the grace", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const frame = { ...foreachFrame({ concurrency: 1, fn: "stuck" }), budgets: { maxIterations: 1, maxDurationMs: 1000 } };
    const run = await start(frameFlow(frame));
    await until(() => run.started.count > 0);
    await vi.advanceTimersByTimeAsync(1000 + 4999);
    await tick();
    expect(run.outcome()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await until(() => run.outcome() !== undefined);
    expect(run.outcome()).toMatchObject({ status: "failed", reason: "budget" });
    run.release();
  });

  it("an already-aborted signal at entry returns cancelled promptly with no step started", async () => {
    const run = await start(stuckFlow(), { aborted: true });
    await until(() => run.outcome() !== undefined);
    expect(run.outcome()).toEqual({ status: "cancelled" });
    expect(run.started.count).toBe(0);
  });

  it("a run fenced at the first flush returns fenced and leaves no grace timer", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const store = new MemoryStore();
    const { expectedSeq } = await startRun(store, "r", stuckFlow());
    await store.append("r", [{ type: "SideEffect", node: "o", itemId: "o.out#0", key: "k", value: 1 }], { expectedSeq });
    const out = await executeRun({ runId: "r", store, registry: createBuiltins(), signal: new AbortController().signal, workerId: "w1", expectedSeq, flush: { maxEvents: 1, maxMs: 1 } });
    expect(out).toEqual({ status: "fenced" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a run fenced mid-run while a step ignores its signal returns fenced after the grace", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const store = new MemoryStore();
    const { expectedSeq } = await startRun(store, "r", pipelineFlow({ mapFn: "mixed", count: 2, mapConcurrency: 2 }));
    let calls = 0;
    let first: (() => void) | undefined;
    const registry = createBuiltins();
    registry.map("mixed", (item) => {
      if (calls++ > 0) return new Promise(() => undefined); // ignores its signal, never settles
      return new Promise((resolve) => (first = () => resolve(item)));
    });
    let settled: RunOutcome | undefined;
    void executeRun({ runId: "r", store, registry, signal: new AbortController().signal, workerId: "w1", expectedSeq, flush: { maxEvents: 1, maxMs: 1 } }).then((o) => (settled = o));
    await until(() => calls === 2 && first !== undefined);
    const row = await store.getRun("r");
    await store.append("r", [{ type: "SideEffect", node: "o", itemId: "o.out#0", key: "k", value: 1 }], { expectedSeq: row?.lastSeq ?? 0 });
    first?.();
    await vi.advanceTimersByTimeAsync(4999);
    await tick();
    expect(settled).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await until(() => settled !== undefined);
    expect(settled).toEqual({ status: "fenced" });
    expect(vi.getTimerCount()).toBe(0);
  });
});
