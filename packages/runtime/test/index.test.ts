import { describe, expect, expectTypeOf, it } from 'vitest';
import * as api from '../src/index.js';
import type { Claimed, RunWorkerOptions, WorkerLogger } from '../src/index.js';

describe('@loopwork/runtime public API', () => {
  it('exports exactly the documented runtime names', () => {
    expect(Object.keys(api).sort()).toEqual(
      [
        'MIGRATIONS_DIR',
        'WorkerOptionsError',
        'claim',
        'ensureWorker',
        'complete',
        'enqueue',
        'heartbeat',
        'isCancelRequested',
        'release',
        'requestCancel',
        'runWorker',
        'stalledRuns',
        'touchWorker',
        'workerAlive',
      ].sort(),
    );
  });

  it('exposes the Claimed type', () => {
    expectTypeOf<Claimed>().toEqualTypeOf<{ runId: string; attempts: number; cancelRequested: boolean }>();
  });

  it('exposes the worker option and logger types', () => {
    expectTypeOf<RunWorkerOptions['signal']>().toEqualTypeOf<AbortSignal>();
    expectTypeOf<WorkerLogger['warn']>().parameter(0).toEqualTypeOf<string>();
  });
});
