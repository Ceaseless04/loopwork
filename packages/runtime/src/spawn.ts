import { spawn } from 'node:child_process';
import type { Pool } from 'pg';
import { workerAlive } from './liveness.js';

export type EnsureWorkerOptions = { pool: Pool; cmd: string[]; env?: NodeJS.ProcessEnv };

// Start one detached worker unless one is alive. cmd is spawned verbatim (no shell).
// ponytail: two calls milliseconds apart may both start a worker (the claim is exclusive and
// the extra one dies at --idle-exit); add an advisory lock only if that ever matters.
export async function ensureWorker(opts: EnsureWorkerOptions): Promise<{ started: boolean }> {
  const [file, ...args] = opts.cmd;
  if (file === undefined) throw new TypeError('ensureWorker: cmd must not be empty');
  if (await workerAlive(opts.pool)) return { started: false };
  // detached: own session/process group (POSIX) or own console (Windows), so it outlives the caller.
  const child = spawn(file, args, { detached: true, stdio: 'ignore', windowsHide: true, env: opts.env ?? process.env });
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  child.unref();
  return { started: true };
}
