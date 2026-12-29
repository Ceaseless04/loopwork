import { createHash } from 'node:crypto';
import { MemoryStore, foldRun, type NewEvent } from '@loopwork/eventlog';
import { describe, expect, it } from 'vitest';
import { canonicalHash, decide, dedupeFrames, emptyPlan, planKey, readPlan, seedEffects } from '../src/resume.js';
import { eventsOf, pipelineFlow, startRun } from './helpers.js';

const RUN = 'r1';
const err = { name: 'Error', message: 'boom' };

/** A fresh run (RunCreated, seq 1) followed by `events`. */
async function logOf(events: NewEvent[], input?: Parameters<typeof startRun>[3]): Promise<MemoryStore> {
  const store = new MemoryStore();
  const { expectedSeq } = await startRun(store, RUN, pipelineFlow({ count: 3 }), input);
  if (events.length) await store.append(RUN, events, { expectedSeq });
  return store;
}

const sha = (values: Parameters<typeof canonicalHash>[1][]): string => {
  const h = createHash('sha256');
  for (const v of values) canonicalHash(h, v);
  return h.digest('hex');
};

describe('resume: canonicalHash', () => {
  it('resume: canonical hash ignores object key order and respects array order and values', () => {
    const a = { a: 1, b: { c: 2, d: [1, { y: 1, x: 2 }] } };
    const reordered = { b: { d: [1, { x: 2, y: 1 }], c: 2 }, a: 1 };
    expect(sha([a])).toBe(sha([reordered]));
    expect(sha([a])).not.toBe(sha([{ a: 1, b: { c: 2, d: [{ y: 1, x: 2 }, 1] } }]));
    expect(sha([a])).not.toBe(sha([{ a: 1, b: { c: 3, d: [1, { y: 1, x: 2 }] } }]));
  });

  it('resume: canonicalHash separates consecutive values', () => {
    expect(sha([1, 2])).not.toBe(sha([12]));
    expect(sha(['a', 'b'])).not.toBe(sha(['ab']));
  });
});

describe('resume: readPlan', () => {
  it('resume: a fresh log reads as an empty plan', async () => {
    const plan = await readPlan(await logOf([]), RUN);
    const empty = emptyPlan();
    expect(plan.input).toBeUndefined();
    expect(plan.outputs).toEqual(empty.outputs);
    expect(plan.sources).toEqual(empty.sources);
    expect(plan.finalFailed).toEqual(empty.finalFailed);
    expect(plan.retrying).toEqual(empty.retrying);
    expect(plan.frames).toEqual(empty.frames);
    expect(plan.outputs.size + plan.sources.size + plan.finalFailed.size + plan.retrying.size + plan.frames.size).toBe(0);
    expect(plan.state.lastSeq).toBe(1);
  });

  it('resume: state equals a plain fold of the same log and input comes from RunCreated', async () => {
    const store = await logOf(
      [
        { type: 'RunStarted', workerId: 'w', attempt: 1 },
        { type: 'ItemEmitted', node: 'src', itemId: 'src.out#0', value: 0 },
        { type: 'StepStarted', node: 'm', itemId: 'src.out#0', attempt: 1 },
        { type: 'SideEffect', node: 'm', itemId: 'src.out#0', key: 'now#0', value: 5 },
        { type: 'StepSucceeded', node: 'm', itemId: 'src.out#0', outputs: [{ port: 'out', itemId: 'src.out#0>m.out#0', value: 0 }] },
      ],
      { seed: [1, 2] },
    );
    const plan = await readPlan(store, RUN);
    expect(plan.input).toEqual({ seed: [1, 2] });
    expect(plan.state).toEqual(foldRun(await eventsOf(store, RUN)));
  });

  it('resume: outputs are indexed only for non-empty StepSucceeded.outputs', async () => {
    const out = { port: 'out', itemId: 'src.out#0>m.out#0', value: { v: 1 } };
    const plan = await readPlan(
      await logOf([
        { type: 'StepStarted', node: 'm', itemId: 'src.out#0', attempt: 1 },
        { type: 'StepSucceeded', node: 'm', itemId: 'src.out#0', outputs: [out] },
        { type: 'StepStarted', node: 'snk', itemId: 'src.out#0>m.out#0', attempt: 1 },
        { type: 'StepSucceeded', node: 'snk', itemId: 'src.out#0>m.out#0', outputs: [] },
      ]),
      RUN,
    );
    expect([...plan.outputs.keys()]).toEqual([planKey('m', 'src.out#0')]);
    expect(plan.outputs.get(planKey('m', 'src.out#0'))).toEqual([out]);
    expect(planKey('m', 'x')).toBe('m\0x');
  });

  it('resume: sources count and hash per node, equal to hashing the values directly, independent of key order', async () => {
    const plan = await readPlan(
      await logOf([
        { type: 'ItemEmitted', node: 'a', itemId: 'a.out#0', value: { x: 1, y: [1, { q: 1, p: 2 }] } },
        { type: 'ItemEmitted', node: 'b', itemId: 'b.out#0', value: 'only' },
        { type: 'ItemEmitted', node: 'a', itemId: 'a.out#1', value: 7 },
      ]),
      RUN,
    );
    expect([...plan.sources.keys()].sort()).toEqual(['a', 'b']);
    expect(plan.sources.get('a')).toEqual({ count: 2, sha: sha([{ y: [1, { p: 2, q: 1 }], x: 1 }, 7]) });
    expect(plan.sources.get('b')).toEqual({ count: 1, sha: sha(['only']) });
    expect(plan.sources.get('a')?.sha).not.toBe(plan.sources.get('b')?.sha);
  });

  it('resume: finalFailed holds the message of a StepFailed without retry', async () => {
    const plan = await readPlan(
      await logOf([
        { type: 'StepStarted', node: 'm', itemId: 'i0', attempt: 1 },
        { type: 'StepFailed', node: 'm', itemId: 'i0', attempt: 1, error: { name: 'Error', message: 'gave up' }, willRetry: false },
      ]),
      RUN,
    );
    expect(plan.finalFailed.get(planKey('m', 'i0'))).toBe('gave up');
    expect(plan.retrying.size).toBe(0);
  });

  it('resume: retrying is set by StepFailed{willRetry:true} and cleared by a following StepStarted', async () => {
    const failed: NewEvent = { type: 'StepFailed', node: 'm', itemId: 'i0', attempt: 1, error: err, willRetry: true };
    const started: NewEvent = { type: 'StepStarted', node: 'm', itemId: 'i0', attempt: 1 };
    const waiting = await readPlan(await logOf([started, failed]), RUN);
    expect(waiting.retrying.has(planKey('m', 'i0'))).toBe(true);
    expect(waiting.finalFailed.size).toBe(0);
    const restarted = await readPlan(await logOf([started, failed, { type: 'StepStarted', node: 'm', itemId: 'i0', attempt: 2 }]), RUN);
    expect(restarted.retrying.has(planKey('m', 'i0'))).toBe(false);
  });

  it('resume: retrying is cleared by StepSucceeded, and a final StepFailed removes it and records the failure', async () => {
    const started: NewEvent = { type: 'StepStarted', node: 'm', itemId: 'i0', attempt: 1 };
    const retry: NewEvent = { type: 'StepFailed', node: 'm', itemId: 'i0', attempt: 1, error: err, willRetry: true };
    const succeeded = await readPlan(await logOf([started, retry, { type: 'StepSucceeded', node: 'm', itemId: 'i0', outputs: [] }]), RUN);
    expect(succeeded.retrying.size).toBe(0);
    const final: NewEvent = { type: 'StepFailed', node: 'm', itemId: 'i0', attempt: 2, error: { name: 'Error', message: 'last' }, willRetry: false };
    const failed = await readPlan(await logOf([started, retry, final]), RUN);
    expect(failed.retrying.size).toBe(0);
    expect(failed.finalFailed.get(planKey('m', 'i0'))).toBe('last');
  });

  it('resume: frames record entry, iteration counters, summed elapsedMs, and exit with reason and outputs', async () => {
    const out = { port: 'out', itemId: 'F#0.out#0', value: 'done' };
    const plan = await readPlan(
      await logOf([
        { type: 'FrameEntered', node: 'F', itemId: 'x0', frame: 'while' },
        { type: 'FrameEntered', node: 'F', itemId: 'x1', frame: 'while' },
        { type: 'IterationStarted', node: 'F', itemId: 'x0', iteration: 1 },
        { type: 'IterationEnded', node: 'F', itemId: 'x0', iteration: 1, elapsedMs: 10 },
        { type: 'IterationStarted', node: 'F', itemId: 'x0', iteration: 2 },
        { type: 'IterationEnded', node: 'F', itemId: 'x0', iteration: 2, elapsedMs: 15 },
        { type: 'IterationStarted', node: 'F', itemId: 'x1', iteration: 1 },
        { type: 'FrameExited', node: 'F', itemId: 'x0', reason: 'condition', outputs: [out] },
      ]),
      RUN,
    );
    expect(plan.frames.size).toBe(2);
    expect(plan.frames.get(planKey('F', 'x0'))).toEqual({ started: 2, ended: 2, elapsedMs: 25, exited: true, reason: 'condition', outputs: [out] });
    expect(plan.frames.get(planKey('F', 'x1'))).toEqual({ started: 1, ended: 0, elapsedMs: 0, exited: false });
  });

  it('resume: frame counters keep the max iteration seen and sum elapsedMs regardless of order', async () => {
    const plan = await readPlan(
      await logOf([
        { type: 'IterationStarted', node: 'F', itemId: 'x0', iteration: 2 },
        { type: 'IterationStarted', node: 'F', itemId: 'x0', iteration: 1 },
        { type: 'IterationEnded', node: 'F', itemId: 'x0', iteration: 3, elapsedMs: 5 },
        { type: 'IterationEnded', node: 'F', itemId: 'x0', iteration: 1, elapsedMs: 7 },
      ]),
      RUN,
    );
    expect(plan.frames.get(planKey('F', 'x0'))).toEqual({ started: 2, ended: 3, elapsedMs: 12, exited: false });
  });

  it('resume: a FrameEntered-only instance has zeroed counters and is not exited', async () => {
    const plan = await readPlan(await logOf([{ type: 'FrameEntered', node: 'F', itemId: 'x0', frame: 'until' }]), RUN);
    expect(plan.frames.size).toBe(1);
    expect(plan.frames.get(planKey('F', 'x0'))).toEqual({ started: 0, ended: 0, elapsedMs: 0, exited: false });
  });

  it('resume: a FrameExited without outputs sets the reason and leaves outputs absent', async () => {
    const plan = await readPlan(await logOf([{ type: 'FrameExited', node: 'F', itemId: 'x0', reason: 'retries-exhausted' }]), RUN);
    const f = plan.frames.get(planKey('F', 'x0'));
    expect(f).toEqual({ started: 0, ended: 0, elapsedMs: 0, exited: true, reason: 'retries-exhausted' });
    expect(f).not.toHaveProperty('outputs');
  });
});

describe('resume: decide', () => {
  it('resume: a committed item is skipped with its outputs (or none)', async () => {
    const out = { port: 'out', itemId: 'i0>m.out#0', value: 1 };
    const plan = await readPlan(
      await logOf([
        { type: 'StepStarted', node: 'm', itemId: 'i0', attempt: 1 },
        { type: 'StepSucceeded', node: 'm', itemId: 'i0', outputs: [out] },
        { type: 'StepStarted', node: 'snk', itemId: 'i0>m.out#0', attempt: 1 },
        { type: 'StepSucceeded', node: 'snk', itemId: 'i0>m.out#0', outputs: [] },
      ]),
      RUN,
    );
    expect(decide(plan, 'm', 'i0')).toEqual({ kind: 'skip', outputs: [out] });
    expect(decide(plan, 'snk', 'i0>m.out#0')).toEqual({ kind: 'skip', outputs: [] });
  });

  it('resume: an in-flight item re-runs at the next attempt', async () => {
    const plan = await readPlan(
      await logOf([
        { type: 'StepStarted', node: 'm', itemId: 'i0', attempt: 1 },
        { type: 'StepStarted', node: 'm', itemId: 'i1', attempt: 2 },
        { type: 'StepStarted', node: 'm', itemId: 'i2', attempt: 1 },
        { type: 'StepFailed', node: 'm', itemId: 'i2', attempt: 1, error: err, willRetry: true },
      ]),
      RUN,
    );
    expect(decide(plan, 'm', 'i0')).toEqual({ kind: 'run', attempt: 2 });
    expect(decide(plan, 'm', 'i1')).toEqual({ kind: 'run', attempt: 3 });
    expect(decide(plan, 'm', 'i2')).toEqual({ kind: 'run', attempt: 2 });
  });

  it('resume: an unseen item runs at attempt 1, also on an empty plan', async () => {
    const plan = await readPlan(await logOf([{ type: 'StepStarted', node: 'm', itemId: 'i0', attempt: 1 }]), RUN);
    expect(decide(plan, 'm', 'unseen')).toEqual({ kind: 'run', attempt: 1 });
    expect(decide(plan, 'other', 'i0')).toEqual({ kind: 'run', attempt: 1 });
    expect(decide(emptyPlan(), 'm', 'i0')).toEqual({ kind: 'run', attempt: 1 });
  });
});

describe('resume: decide with a retry policy', () => {
  const policy = { maxAttempts: 3, backoff: { kind: 'fixed' as const, baseMs: 100 }, emitError: false };
  const started = (attempt: number): NewEvent => ({ type: 'StepStarted', node: 'm', itemId: 'i0', attempt });
  const failed = (attempt: number, willRetry: boolean): NewEvent => ({ type: 'StepFailed', node: 'm', itemId: 'i0', attempt, error: err, willRetry });

  it('resume: a committed item is skipped regardless of the policy', async () => {
    const plan = await readPlan(await logOf([started(1), { type: 'StepSucceeded', node: 'm', itemId: 'i0', outputs: [] }]), RUN);
    expect(decide(plan, 'm', 'i0', { ...policy, emitError: true })).toEqual({ kind: 'skip', outputs: [] });
  });

  it('resume: a logged retryable failure resumes at attempt + 1 with the full backoff as waitMs', async () => {
    const plan = await readPlan(await logOf([started(1), failed(1, true)]), RUN);
    expect(decide(plan, 'm', 'i0', policy)).toEqual({ kind: 'run', attempt: 2, waitMs: 100 });
  });

  it('resume: exponential backoff is computed for the failed attempt', async () => {
    const plan = await readPlan(await logOf([started(1), failed(1, true), started(2), failed(2, true)]), RUN);
    expect(decide(plan, 'm', 'i0', { ...policy, backoff: { kind: 'exponential', baseMs: 100 } })).toEqual({ kind: 'run', attempt: 3, waitMs: 200 });
  });

  it('resume: an attempt interrupted below maxAttempts reruns at attempt + 1 without a wait', async () => {
    const plan = await readPlan(await logOf([started(2)]), RUN);
    expect(decide(plan, 'm', 'i0', policy)).toEqual({ kind: 'run', attempt: 3 });
  });

  it('resume: interrupted exactly at maxAttempts is interrupted, one below is not', async () => {
    const plan = await readPlan(await logOf([started(3)]), RUN);
    expect(decide(plan, 'm', 'i0', policy)).toEqual({ kind: 'interrupted', attempt: 3 });
    expect(decide(plan, 'm', 'i0', { ...policy, maxAttempts: 4 })).toEqual({ kind: 'run', attempt: 4 });
  });

  it('resume: no policy never yields interrupted or failed', async () => {
    const plan = await readPlan(await logOf([started(9)]), RUN);
    expect(decide(plan, 'm', 'i0')).toEqual({ kind: 'run', attempt: 10 });
  });

  it('resume: a terminal failure is failed under emitError only; otherwise the step restarts with a fresh budget', async () => {
    const plan = await readPlan(await logOf([started(3), failed(3, false)]), RUN);
    expect(decide(plan, 'm', 'i0', { ...policy, emitError: true })).toEqual({ kind: 'failed', message: 'boom' });
    expect(decide(plan, 'm', 'i0', policy)).toEqual({ kind: 'run', attempt: 1 });
    expect(decide(plan, 'm', 'i0')).toEqual({ kind: 'run', attempt: 1 });
  });
});

describe('resume: seedEffects', () => {
  it('resume: seedEffects seeds uncommitted items (steps and sources), parses node and itemId, and skips committed items', async () => {
    const stepItem = 'src.out#0>a.b#1'; // contains '.', '#' and '>'
    const plan = await readPlan(
      await logOf([
        { type: 'StepStarted', node: 'm', itemId: stepItem, attempt: 1 },
        { type: 'SideEffect', node: 'm', itemId: stepItem, key: 'now#0', value: 5 },
        { type: 'SideEffect', node: 'm', itemId: stepItem, key: 'random#0', value: 0.5 },
        { type: 'StepStarted', node: 'm', itemId: 'src.out#1', attempt: 1 },
        { type: 'SideEffect', node: 'm', itemId: 'src.out#1', key: 'now#0', value: 6 },
        { type: 'StepSucceeded', node: 'm', itemId: 'src.out#1', outputs: [] },
        { type: 'SideEffect', node: 'src', itemId: 'src.out', key: 'now#0', value: 7 },
      ]),
      RUN,
    );

    const seeded = seedEffects(plan);

    expect(seeded.size).toBe(2);
    expect(seeded.get(planKey('m', stepItem))).toEqual(new Map([['now#0', 5], ['random#0', 0.5]]));
    expect(seeded.get(planKey('src', 'src.out'))).toEqual(new Map([['now#0', 7]]));
    expect(seeded.has(planKey('m', 'src.out#1'))).toBe(false); // committed
    expect(seedEffects(emptyPlan()).size).toBe(0);
  });
});

describe('resume: dedupeFrames', () => {
  const frameLog: NewEvent[] = [
    { type: 'FrameEntered', node: 'F', itemId: 'x', frame: 'while' },
    { type: 'IterationStarted', node: 'F', itemId: 'x', iteration: 1 },
    { type: 'IterationEnded', node: 'F', itemId: 'x', iteration: 1, elapsedMs: 5 },
    { type: 'IterationStarted', node: 'F', itemId: 'x', iteration: 2 },
    { type: 'FrameEntered', node: 'F', itemId: 'done', frame: 'while' },
    { type: 'FrameExited', node: 'F', itemId: 'done', reason: 'condition', outputs: [{ port: 'out', itemId: 'done>F.out#0', value: 1 }] },
  ];

  /** Feeds `events` through `dedupeFrames` over the plan of `logged` and returns what reached the underlying emit. */
  async function passed(logged: NewEvent[], events: NewEvent[]): Promise<NewEvent[]> {
    const out: NewEvent[] = [];
    const emit = dedupeFrames(await readPlan(await logOf(logged), RUN), (e) => void out.push(e));
    for (const e of events) emit(e);
    return out;
  }

  it('resume: dedupeFrames drops FrameEntered only for an instance the log holds', async () => {
    const fresh: NewEvent = { type: 'FrameEntered', node: 'F', itemId: 'y', frame: 'while' };
    expect(await passed(frameLog, [frameLog[0] as NewEvent, fresh, { type: 'FrameEntered', node: 'G', itemId: 'x', frame: 'while' }])).toEqual([fresh, { type: 'FrameEntered', node: 'G', itemId: 'x', frame: 'while' }]);
  });

  it('resume: dedupeFrames drops IterationStarted(n) for n <= started and IterationEnded(n) for n <= ended, per instance', async () => {
    const ev = (type: 'IterationStarted' | 'IterationEnded', n: number, itemId = 'x'): NewEvent =>
      type === 'IterationStarted' ? { type, node: 'F', itemId, iteration: n } : { type, node: 'F', itemId, iteration: n, elapsedMs: 1 };
    const events = [ev('IterationStarted', 1), ev('IterationStarted', 2), ev('IterationStarted', 3), ev('IterationEnded', 1), ev('IterationEnded', 2), ev('IterationStarted', 1, 'other')];

    expect(await passed(frameLog, events)).toEqual([ev('IterationStarted', 3), ev('IterationEnded', 2), ev('IterationStarted', 1, 'other')]);
  });

  it('resume: dedupeFrames drops FrameExited of an exited instance and passes it for a live one', async () => {
    const again: NewEvent = { type: 'FrameExited', node: 'F', itemId: 'done', reason: 'condition' };
    const live: NewEvent = { type: 'FrameExited', node: 'F', itemId: 'x', reason: 'condition' };

    expect(await passed(frameLog, [again, live])).toEqual([live]);
  });

  it('resume: dedupeFrames always passes non-frame events and BudgetExceeded', async () => {
    const events: NewEvent[] = [
      { type: 'StepStarted', node: 'm', itemId: 'x', attempt: 1 },
      { type: 'ItemEmitted', node: 'src', itemId: 'src.out#9', value: 9 },
      { type: 'BudgetExceeded', node: 'F', itemId: 'x', budget: 'time', limit: 1, used: 2 },
    ];

    expect(await passed(frameLog, events)).toEqual(events);
  });

  it('resume: dedupeFrames over an empty plan passes everything', () => {
    const out: NewEvent[] = [];
    const emit = dedupeFrames(emptyPlan(), (e) => void out.push(e));
    emit(frameLog[0] as NewEvent);
    emit(frameLog[1] as NewEvent);
    emit(frameLog[5] as NewEvent);

    expect(out).toEqual([frameLog[0], frameLog[1], frameLog[5]]);
  });
});
