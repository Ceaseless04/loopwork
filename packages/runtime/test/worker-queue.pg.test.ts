import { describe } from 'vitest';
import { queuePortContract } from './queue-port-contract.js';
import { pgEnv } from './pg-worker-env.js';

describe('WorkerQueue contract on Postgres (pgQueue)', () => {
  queuePortContract(() => pgEnv());
});
