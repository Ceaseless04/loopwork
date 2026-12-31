import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const dist = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const caller = fileURLToPath(new URL('./fixtures/ensure-caller.mjs', import.meta.url));
const sleeper = fileURLToPath(new URL('./fixtures/sleeper.mjs', import.meta.url));
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe('ensureWorker survival (no database)', () => {
  it('DR-9: the spawned worker survives the caller exiting', async () => {
    if (!existsSync(dist)) throw new Error('packages/runtime/dist is missing: run `pnpm -r build` first');
    const dir = mkdtempSync(join(tmpdir(), 'lw-survive-'));
    const resultFile = join(dir, 'result.json');
    const pidFile = join(dir, 'pid');
    let pid: number | undefined;
    try {
      const child = spawn(process.execPath, [caller, resultFile, sleeper, pidFile], { stdio: 'ignore' });
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', resolve);
      });
      expect(code).toBe(0);
      expect(JSON.parse(readFileSync(resultFile, 'utf8'))).toEqual({ started: true });
      const end = performance.now() + 10_000;
      let n = 0;
      // Wait for a complete pid: never signal pid 0 (the whole process group) or a partial read.
      while (performance.now() < end && !(Number.isInteger(n) && n > 0)) {
        n = existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8')) : 0;
        if (!(n > 0)) await sleep(20);
      }
      expect(Number.isInteger(n) && n > 0).toBe(true);
      pid = n;
      expect(pid).not.toBe(child.pid);
      await sleep(500);
      expect(isAlive(pid)).toBe(true);
    } finally {
      if (pid !== undefined) {
        try {
          process.kill(pid, 'SIGTERM');
        } catch {
          /* ESRCH */
        }
        const end = performance.now() + 5000;
        while (isAlive(pid) && performance.now() < end) await sleep(20);
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
