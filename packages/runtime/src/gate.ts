import { SeqConflictError, type EventStore } from '@loopwork/eventlog';

export type GateMode = 'open' | 'drain' | 'lost';
export interface Gate {
  readonly store: EventStore;
  readonly mode: GateMode;
  /** true once a terminal event was dropped in drain mode */
  readonly stripped: boolean;
  /** 'lost' is final: a later 'drain' does not downgrade it */
  set(mode: 'drain' | 'lost'): void;
}

const TERMINAL = new Set(['RunSucceeded', 'RunFailed', 'RunCancelled']);

/** Wraps a store so the worker can stop an executor without a terminal event (lost lease or graceful drain). */
export function createGate(inner: EventStore): Gate {
  let mode: GateMode = 'open';
  let stripped = false;
  const store: EventStore = {
    create: (runId, first) => inner.create(runId, first),
    read: (runId, opts) => inner.read(runId, opts),
    subscribe: (runId, opts) => inner.subscribe(runId, opts),
    getRun: (runId) => inner.getRun(runId),
    listRuns: (f) => inner.listRuns(f),
    async append(runId, events, opts) {
      if (mode === 'lost') throw new SeqConflictError('lease lost');
      if (mode === 'open') return inner.append(runId, events, opts);
      const kept = events.filter((e) => !TERMINAL.has(e.type));
      if (kept.length < events.length) stripped = true;
      return kept.length ? inner.append(runId, kept, opts) : { lastSeq: opts.expectedSeq };
    },
  };
  return {
    store,
    get mode() {
      return mode;
    },
    get stripped() {
      return stripped;
    },
    set(next) {
      if (mode !== 'lost') mode = next;
    },
  };
}
