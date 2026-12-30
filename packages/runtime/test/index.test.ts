import { describe, expect, expectTypeOf, it } from 'vitest';
import * as api from '../src/index.js';
import type { Claimed } from '../src/index.js';

describe('@loopwork/runtime public API', () => {
  it('exports exactly the documented runtime names', () => {
    expect(Object.keys(api).sort()).toEqual(
      [
        'MIGRATIONS_DIR',
        'claim',
        'complete',
        'enqueue',
        'heartbeat',
        'release',
        'requestCancel',
        'stalledRuns',
        'touchWorker',
        'workerAlive',
      ].sort(),
    );
  });

  it('exposes the Claimed type', () => {
    expectTypeOf<Claimed>().toEqualTypeOf<{ runId: string; attempts: number; cancelRequested: boolean }>();
  });
});
