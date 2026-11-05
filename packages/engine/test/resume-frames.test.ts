import { MemoryStore, type NewEvent } from '@loopwork/eventlog';
import { flow, type Flow, type JsonValue } from '@loopwork/graph';
import { describe, expect, it } from 'vitest';
import { createBuiltins, executeRun } from '../src/index.js';
import { eventsOf, frameFlow, loopFrame, resumeFrom, startRun } from './helpers.js';

const any = {};
const FLUSH = { maxEvents: 1, maxMs: 1 };

/** Resumes a run of `wf` whose log is RunCreated, RunStarted, then `evs`. */
async function resumeLogged(wf: Flow, evs: NewEvent[]) {
  const registry = createBuiltins();
  registry.predicate('always', async () => true);
  const store = new MemoryStore();
  const { expectedSeq } = await startRun(store, 'r', wf);
  const logged: NewEvent[] = [{ type: 'RunStarted', workerId: 'x', attempt: 1 }, ...evs];
  await store.append('r', logged, { expectedSeq });
  return executeRun({ runId: 'r', store, registry, signal: new AbortController().signal, workerId: 'w', expectedSeq: expectedSeq + logged.length, flush: FLUSH });
}

describe('resume: frames', () => {
  it('EC-15: a log with a breached frame instance is not resumable: failed budget naming the frame', async () => {
    const wf = frameFlow(loopFrame({ frame: 'while', condition: 'always', maxIterations: 2, fn: 'increment', fnParams: { by: 1 } as JsonValue }));
    const registry = createBuiltins();
    registry.predicate('always', async () => true);
    const store = new MemoryStore();
    const { expectedSeq } = await startRun(store, 'r', wf);
    const ref = await executeRun({ runId: 'r', store, registry, signal: new AbortController().signal, workerId: 'ref', expectedSeq, flush: { maxEvents: 1, maxMs: 1 } });
    expect(ref).toMatchObject({ status: 'failed', reason: 'budget', node: 'F' });
    const all = await eventsOf(store, 'r');
    const at = all.findIndex((e) => e.type === 'BudgetExceeded');
    expect(all[at + 1]?.type).toBe('RunFailed');
    const cut = all.slice(0, at + 1); // up to and including BudgetExceeded, RunFailed dropped

    const { outcome, events } = await resumeFrom(cut, cut.length, wf, registry, { flush: { maxEvents: 1, maxMs: 1 } });

    expect(outcome).toMatchObject({ status: 'failed', reason: 'budget', node: 'F' });
    expect(outcome.status === 'failed' && outcome.message).toContain('not resumable');
    expect(events.slice(cut.length).map((e) => e.type)).toEqual(['RunStarted', 'RunFailed']); // RunStarted precedes the failure, nothing else is logged
    expect(events.at(-1)).toMatchObject({ type: 'RunFailed', reason: 'budget', node: 'F', message: expect.stringContaining('not resumable') });
  });

  it('EC-15: only the second of two instances of a frame is breached: still not resumable', async () => {
    const wf = frameFlow(loopFrame({ frame: 'while', condition: 'always', maxIterations: 2 }), 2);
    const outcome = await resumeLogged(wf, [
      { type: 'ItemEmitted', node: 'src', itemId: 'src.out#0', value: 0 },
      { type: 'ItemEmitted', node: 'src', itemId: 'src.out#1', value: 1 },
      { type: 'FrameEntered', node: 'F', itemId: 'src.out#0', frame: 'while' },
      { type: 'FrameEntered', node: 'F', itemId: 'src.out#1', frame: 'while' },
      { type: 'BudgetExceeded', node: 'F', itemId: 'src.out#1', budget: 'iterations', limit: 2, used: 2 },
    ]);

    expect(outcome).toMatchObject({ status: 'failed', reason: 'budget', node: 'F', message: expect.stringContaining('not resumable') });
  });

  it('EC-15: only the second of two frames is breached: still not resumable, naming that frame', async () => {
    const fr = loopFrame({ frame: 'while', condition: 'always', maxIterations: 2 });
    const wf = flow('f', 'F')
      .source('src', { fn: 'range', params: { count: 1 }, out: any })
      .frame('G', fr)
      .frame('F', fr)
      .sink('snk', { fn: 'discard', in: any })
      .edge('src.out', 'G.in')
      .edge('G.out', 'F.in')
      .edge('F.out', 'snk.in')
      .build();
    const outcome = await resumeLogged(wf, [
      { type: 'ItemEmitted', node: 'src', itemId: 'src.out#0', value: 0 },
      { type: 'FrameEntered', node: 'G', itemId: 'src.out#0', frame: 'while' },
      { type: 'FrameEntered', node: 'F', itemId: 'src.out#0', frame: 'while' },
      { type: 'BudgetExceeded', node: 'F', itemId: 'src.out#0', budget: 'iterations', limit: 2, used: 2 },
    ]);

    expect(outcome).toMatchObject({ status: 'failed', reason: 'budget', node: 'F', message: expect.stringContaining('not resumable') });
  });
});
