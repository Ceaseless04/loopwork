import { describe } from 'vitest';
import { runClaimedScenarios } from './run-claimed-scenarios.js';
import { memoryEnv } from './worker-env.js';

describe('runClaimed (memory store + MemoryQueue)', () => {
  runClaimedScenarios(async () => memoryEnv());
});
