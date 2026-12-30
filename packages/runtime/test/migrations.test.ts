import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR } from '../src/migrations.js';

describe('MIGRATIONS_DIR', () => {
  it('points at packages/runtime/migrations and contains 002_queue.sql', () => {
    expect(MIGRATIONS_DIR.replaceAll('\\', '/').replace(/\/$/, '')).toMatch(/packages\/runtime\/migrations$/);
    expect(existsSync(join(MIGRATIONS_DIR, '002_queue.sql'))).toBe(true);
  });
});
