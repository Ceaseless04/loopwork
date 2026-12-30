import type { Flow } from '@loopwork/graph';
import type { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import { PgStore } from '../src/pg-store.js';
import { InvalidEventError } from '../src/store.js';

const RUN = '00000000-0000-4000-8000-000000000001';
const flow = { version: 1, id: 'f', name: 'f', nodes: {}, edges: [] } as Flow;

// Stub pool: records every statement; the run lookup returns a running run at seq 1.
function stub() {
  const sql: string[] = [];
  const client = {
    on: () => client,
    removeListener: () => client,
    off: () => client,
    release: () => {},
    query: async (text: string) => {
      sql.push(text);
      return { rows: text.startsWith('select status') ? [{ status: 'running', last_seq: '1' }] : [] };
    },
  };
  return { sql, store: new PgStore({ connect: async () => client } as unknown as Pool) };
}

describe('PgStore NUL rejection (no database)', () => {
  it('create rejects a NUL payload before any insert', async () => {
    const { sql, store } = stub();
    await expect(store.create(RUN, { type: 'RunCreated', flow: { ...flow, name: 'a\u0000b' }, createdBy: 'cli' })).rejects.toBeInstanceOf(InvalidEventError);
    expect(sql.filter((s) => /insert/.test(s))).toEqual([]);
  });

  it('append rejects a NUL payload before any insert', async () => {
    const { sql, store } = stub();
    await expect(store.append(RUN, [{ type: 'ItemEmitted', node: 'n', itemId: 'i', value: 'a\u0000b' }], { expectedSeq: 1 })).rejects.toBeInstanceOf(InvalidEventError);
    expect(sql.filter((s) => /insert/.test(s))).toEqual([]);
  });
});
