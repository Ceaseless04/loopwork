import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ensureWorker } from '../src/spawn.js';

const sleeper = fileURLToPath(new URL('./fixtures/sleeper.mjs', import.meta.url));
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// Stub pool: answers every statement with {exists} and records the statement texts.
function stub(exists: boolean) {
  const calls: string[] = [];
  const pool = {
    query: async (text: string) => {
      calls.push(text);
      return { rows: [{ exists }], rowCount: 1 };
    },
  } as unknown as Pool;
  return { calls, pool };
}

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function readPid(file: string, ms = 10_000): Promise<number> {
  const end = performance.now() + ms;
  while (performance.now() < end) {
    if (existsSync(file)) {
      const n = Number(readFileSync(file, 'utf8'));
      // Never signal pid 0 or a partial read (kill(0) would hit the whole process group).
      if (Number.isInteger(n) && n > 0) return n;
    }
    await sleep(20);
  }
  throw new Error(`pid file never appeared: ${file}`);
}

describe('ensureWorker (stub pool, sleeper child)', () => {
  let dir: string;
  const pids: number[] = [];
  const track = (pid: number) => {
    pids.push(pid);
    return pid;
  };
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lw-spawn-'));
  });
  afterEach(() => {
    // Only pids this test read from its own fixture pid file.
    for (const pid of pids.splice(0)) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        /* ESRCH: already gone */
      }
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it('DR-9: starts exactly one detached worker when none is alive, none when one is', async () => {
    const none = stub(false);
    const pidFile = join(dir, 'pid');
    await expect(ensureWorker({ pool: none.pool, cmd: [process.execPath, sleeper, pidFile] })).resolves.toEqual({ started: true });
    const pid = track(await readPid(pidFile));
    expect(isAlive(pid)).toBe(true);
    if (process.platform === 'linux') {
      // detached: true makes the child its own process-group leader (pgrp, field 5 of /proc/<pid>/stat, equals its pid).
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const pgrp = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[2]);
      expect(pgrp).toBe(pid);
    }
    expect(none.calls).toHaveLength(1);
    expect(none.calls[0]).toMatch(/workers/i);

    const one = stub(true);
    const pidFile2 = join(dir, 'pid2');
    await expect(ensureWorker({ pool: one.pool, cmd: [process.execPath, sleeper, pidFile2] })).resolves.toEqual({ started: false });
    await sleep(300);
    expect(existsSync(pidFile2)).toBe(false);
    expect(one.calls).toHaveLength(1);
  });

  it('resolves while the child is still running', async () => {
    const pidFile = join(dir, 'pid');
    const r = await Promise.race([
      ensureWorker({ pool: stub(false).pool, cmd: [process.execPath, sleeper, pidFile] }),
      sleep(2000).then(() => 'timeout' as const),
    ]);
    expect(r).toEqual({ started: true });
    expect(isAlive(track(await readPid(pidFile)))).toBe(true);
  });

  it('rejects with ENOENT for a missing executable, without crashing the caller', async () => {
    await expect(ensureWorker({ pool: stub(false).pool, cmd: ['/nonexistent/x'] })).rejects.toMatchObject({ code: 'ENOENT' });
    await sleep(100);
  });

  it('rejects an empty cmd with a TypeError', async () => {
    await expect(ensureWorker({ pool: stub(false).pool, cmd: [] })).rejects.toBeInstanceOf(TypeError);
  });

  it('passes env to the child, and falls back to process.env', async () => {
    const withEnv = join(dir, 'a');
    await ensureWorker({ pool: stub(false).pool, cmd: [process.execPath, sleeper, withEnv], env: { ...process.env, LOOPWORK_SPAWN_TEST: 'from-opts' } });
    track(await readPid(withEnv));
    expect(readFileSync(`${withEnv}.env`, 'utf8')).toBe('from-opts');

    const fallback = join(dir, 'b');
    process.env.LOOPWORK_SPAWN_TEST = 'from-process';
    try {
      await ensureWorker({ pool: stub(false).pool, cmd: [process.execPath, sleeper, fallback] });
    } finally {
      delete process.env.LOOPWORK_SPAWN_TEST;
    }
    track(await readPid(fallback));
    expect(readFileSync(`${fallback}.env`, 'utf8')).toBe('from-process');
  });

  it('accepts a frozen cmd array and leaves it unmodified', async () => {
    const pidFile = join(dir, 'pid');
    const cmd = Object.freeze([process.execPath, sleeper, pidFile]) as unknown as string[];
    await expect(ensureWorker({ pool: stub(false).pool, cmd })).resolves.toEqual({ started: true });
    track(await readPid(pidFile));
    expect(cmd).toEqual([process.execPath, sleeper, pidFile]);
  });
});
