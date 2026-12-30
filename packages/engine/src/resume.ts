import { createHash, type Hash } from 'node:crypto';
import { applyEvent, emptyRunState, type EventStore, type NewEvent, type RunState } from '@loopwork/eventlog';
import type { JsonValue } from '@loopwork/graph';
import { backoffMs, type RetryScope } from './frames.js';

export type Output = { port: string; itemId: string; value: JsonValue };
export type FrameLog = { started: number; ended: number; elapsedMs: number; exited: boolean; reason?: string; outputs?: Output[] };
export type ResumePlan = {
  state: RunState;
  input: JsonValue | undefined;
  outputs: Map<string, Output[]>;
  sources: Map<string, { count: number; sha: string }>;
  finalFailed: Map<string, string>;
  retrying: Set<string>;
  frames: Map<string, FrameLog>;
};
export type RetryPolicy = { maxAttempts: number; backoff: RetryScope['backoff']; emitError: boolean };
export type Decision =
  | { kind: 'skip'; outputs: Output[] }
  | { kind: 'run'; attempt: number; waitMs?: number } // waitMs: the full backoff after a logged retryable failure
  | { kind: 'interrupted'; attempt: number } // the resumed attempt would exceed maxAttempts
  | { kind: 'failed'; message: string }; // emit-error and the terminal failure is already logged

export const planKey = (node: string, itemId: string): string => `${node}\0${itemId}`;

export function emptyPlan(): ResumePlan {
  return { state: emptyRunState(), input: undefined, outputs: new Map(), sources: new Map(), finalFailed: new Map(), retrying: new Set(), frames: new Map() };
}

function canonical(v: JsonValue): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v !== null && typeof v === 'object') {
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(v[k] as JsonValue)}`)
      .join(',')}}`;
  }
  return JSON.stringify(v);
}

/** Feeds `h` the canonical JSON of `v` (object keys sorted recursively, arrays in order) plus a newline separator. */
export function canonicalHash(h: Hash, v: JsonValue): void {
  const j = JSON.stringify(v); // hash what the log round-trips (drops undefined, Dates -> strings)
  h.update(`${j === undefined ? 'null' : canonical(JSON.parse(j))}\n`);
}

/** One pass over the log: the folded state plus the indexes resume needs. */
// ponytail: O(log) memory (outputs, frames, ...); the spec excludes the resume fold from the O(in-flight) bound. Upgrade is a snapshot.
export async function readPlan(store: EventStore, runId: string): Promise<ResumePlan> {
  const plan = emptyPlan();
  const hashes = new Map<string, { h: Hash; count: number }>();
  const frame = (node: string, itemId: string): FrameLog => {
    const key = planKey(node, itemId);
    let f = plan.frames.get(key);
    if (!f) plan.frames.set(key, (f = { started: 0, ended: 0, elapsedMs: 0, exited: false }));
    return f;
  };
  for await (const e of store.read(runId)) {
    plan.state = applyEvent(plan.state, e);
    switch (e.type) {
      case 'RunCreated':
        plan.input = e.input;
        break;
      case 'ItemEmitted': {
        let src = hashes.get(e.node);
        if (!src) hashes.set(e.node, (src = { h: createHash('sha256'), count: 0 }));
        canonicalHash(src.h, e.value);
        src.count++;
        break;
      }
      case 'StepStarted':
        plan.retrying.delete(planKey(e.node, e.itemId));
        break;
      case 'StepSucceeded':
        plan.retrying.delete(planKey(e.node, e.itemId));
        if (e.outputs.length) plan.outputs.set(planKey(e.node, e.itemId), e.outputs);
        break;
      case 'StepFailed': {
        const key = planKey(e.node, e.itemId);
        if (e.willRetry) plan.retrying.add(key);
        else {
          plan.retrying.delete(key);
          plan.finalFailed.set(key, e.error.message);
        }
        break;
      }
      case 'FrameEntered':
        frame(e.node, e.itemId);
        break;
      case 'IterationStarted': {
        const f = frame(e.node, e.itemId);
        f.started = Math.max(f.started, e.iteration);
        break;
      }
      case 'IterationEnded': {
        const f = frame(e.node, e.itemId);
        f.ended = Math.max(f.ended, e.iteration);
        f.elapsedMs += e.elapsedMs;
        break;
      }
      case 'FrameExited': {
        const f = frame(e.node, e.itemId);
        f.exited = true;
        f.reason = e.reason;
        if (e.outputs) f.outputs = e.outputs;
        break;
      }
      default:
        break;
    }
  }
  for (const [node, { h, count }] of hashes) plan.sources.set(node, { count, sha: h.digest('hex') });
  return plan;
}

/** Logged SideEffect values of every item that has not committed (sources included): what a re-executed step must see again. */
export function seedEffects(plan: ResumePlan): Map<string, Map<string, number>> {
  const seeded = new Map<string, Map<string, number>>();
  for (const [k, value] of plan.state.sideEffects) {
    const [node, itemId, key] = JSON.parse(k) as [string, string, string]; // sideEffectKey is JSON of the triple
    const pk = planKey(node, itemId);
    if (plan.state.committed.has(pk)) continue;
    let m = seeded.get(pk);
    if (!m) seeded.set(pk, (m = new Map()));
    m.set(key, value as number);
  }
  return seeded;
}

/** Wraps `emit` so frame events already in the log (FrameEntered, IterationStarted/Ended up to the logged number, FrameExited) are not logged twice. */
export function dedupeFrames(plan: ResumePlan, emit: (e: NewEvent) => void): (e: NewEvent) => void {
  return (e) => {
    if (e.type === 'FrameEntered' || e.type === 'IterationStarted' || e.type === 'IterationEnded' || e.type === 'FrameExited') {
      const f = plan.frames.get(planKey(e.node, e.itemId));
      if (f) {
        if (e.type === 'FrameEntered') return;
        if (e.type === 'IterationStarted' && e.iteration <= f.started) return;
        if (e.type === 'IterationEnded' && e.iteration <= f.ended) return;
        if (e.type === 'FrameExited' && f.exited) return;
      }
    }
    emit(e);
  };
}

/** Skip a committed item, otherwise (re)run it at the attempt after the latest recorded start; `retry` adds the retry crash windows. */
export function decide(plan: ResumePlan, node: string, itemId: string, retry?: RetryPolicy): Decision {
  const key = planKey(node, itemId);
  if (plan.state.committed.has(key)) return { kind: 'skip', outputs: plan.outputs.get(key) ?? [] };
  const failed = plan.finalFailed.get(key);
  if (retry?.emitError && failed !== undefined) return { kind: 'failed', message: failed };
  const last = plan.state.nodes.get(node)?.inFlight.get(itemId);
  if (last === undefined) return { kind: 'run', attempt: 1 };
  if (retry && last + 1 > retry.maxAttempts) return { kind: 'interrupted', attempt: last };
  return plan.retrying.has(key) && retry ? { kind: 'run', attempt: last + 1, waitMs: backoffMs(retry.backoff, last) } : { kind: 'run', attempt: last + 1 };
}

/**
 * Runs one source: the first `count` items the log holds for it are replayed (delivered, not re-logged) and their running sha must match the log's;
 * the rest are logged write-ahead, then delivered.
 */
export async function replaySource(
  sid: string,
  open: () => AsyncIterable<JsonValue>,
  io: {
    plan: ResumePlan;
    signal: AbortSignal;
    ready(): Promise<void>;
    sendTo(item: { itemId: string; value: JsonValue }): Promise<void>;
    emit(e: NewEvent): void;
    fail(reason: 'step' | 'internal', message: string, node?: string): void;
  },
): Promise<void> {
  const { plan, signal, ready, sendTo, emit } = io;
  const logged = plan.sources.get(sid);
  const total = logged?.count ?? 0;
  const done = plan.state.sourcesCompleted.has(sid);
  const h = createHash('sha256');
  const diverged = (why: string): void => io.fail('internal', `source "${sid}" is not deterministic: ${why}`, sid);
  let count = 0;
  try {
    for await (const value of open()) {
      if (count < total) {
        canonicalHash(h, value);
        const itemId = `${sid}.out#${count++}`;
        // Trade-off: a divergence is only detected at the N-th item, so items before it may already be delivered.
        if (count === total && h.copy().digest('hex') !== logged?.sha) return diverged('items differ from the logged run');
        if (signal.aborted) return;
        await sendTo({ itemId, value }); // already in the log: deliver only
        continue;
      }
      if (done) return diverged(`yielded more than the ${total} logged items`);
      await ready(); // recorder backpressure: don't run ahead of the store
      if (signal.aborted) return;
      const itemId = `${sid}.out#${count++}`;
      emit({ type: 'ItemEmitted', node: sid, itemId, value }); // write-ahead: log leads delivery
      await sendTo({ itemId, value });
    }
  } catch (err) {
    if (signal.aborted) return;
    io.fail('step', err instanceof Error ? err.message : String(err), sid);
    return;
  }
  if (count < total) return diverged(`yielded ${count} items, ${total} were logged`);
  if (!done) emit({ type: 'SourceCompleted', node: sid, count });
}
