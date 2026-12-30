import { describe } from 'vitest';
import { runClaimedScenarios } from './run-claimed-scenarios.js';
import { pgEnv } from './pg-worker-env.js';

describe('runClaimed (PgStore + pgQueue)', () => {
  runClaimedScenarios(() => pgEnv());
});
