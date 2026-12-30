import { describe, it } from 'vitest';
import { TEST_TIMEOUT, dr1, dr11, dr2, dr5, dr6Queued, dr6Running, dr7, dr8, withEnv, workerScenarios } from './worker-scenarios.js';
import { memoryEnv } from './worker-env.js';

const env = async () => memoryEnv();

describe('runWorker (memory store + MemoryQueue)', () => {
  it('DR-1: a worker runs an enqueued flow to succeeded and exits when idle', withEnv(env, dr1), TEST_TIMEOUT);
  it('DR-2: two racing workers execute every run exactly once, one owner at a time', withEnv(env, dr2), TEST_TIMEOUT);
  it('DR-5: a lost lease aborts the executor within one heartbeat and the worker keeps serving', withEnv(env, dr5), TEST_TIMEOUT);
  it('DR-6: requestCancel ends a running run with RunCancelled', withEnv(env, dr6Running), TEST_TIMEOUT);
  it('DR-6: requestCancel on a queued run cancels it without executing', withEnv(env, dr6Queued), TEST_TIMEOUT);
  it('DR-7: a crash-looping run is failed after maxTakeovers and the worker keeps serving', withEnv(env, dr7), TEST_TIMEOUT);
  it('DR-8: graceful stop (in-process) flushes, releases, and a second worker resumes at once', withEnv(env, dr8), TEST_TIMEOUT);
  it('DR-11: idleExitMs makes an idle worker finish and never mid-run', withEnv(env, dr11), TEST_TIMEOUT);
  workerScenarios(env);
});
