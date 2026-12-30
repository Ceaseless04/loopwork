import { createReadStream, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JsonValue } from '@loopwork/graph';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBuiltins } from '../src/builtins.js';
import type { PredicateContext, StepContext } from '../src/registry.js';

vi.mock('node:fs', async (orig) => {
  const actual = await orig<typeof import('node:fs')>();
  return { ...actual, createReadStream: vi.fn(actual.createReadStream) };
});

const ctx = (over: Partial<StepContext> = {}): StepContext => ({
  runId: 'r1',
  node: 'n',
  itemId: 'n.out#0',
  attempt: 1,
  signal: new AbortController().signal,
  idempotencyKey: 'k',
  input: undefined,
  now: () => 0,
  random: () => 0,
  ...over,
});
const pctx: PredicateContext = { runId: 'r1', node: 'p', itemId: 'p#0', signal: new AbortController().signal };

const collect = async (it: AsyncIterable<JsonValue>): Promise<JsonValue[]> => {
  const out: JsonValue[] = [];
  for await (const v of it) out.push(v);
  return out;
};
const b = createBuiltins();
const need = <T>(v: T | undefined): T => {
  if (v === undefined) throw new Error('built-in missing');
  return v;
};
const map = (name: string) => need(b.get('map', name));

afterEach(() => vi.useRealTimers());

describe('builtins: sources', () => {
  it('builtins: range emits count values from start (default 0)', async () => {
    const range = need(b.get('source', 'range'));
    expect(await collect(range(ctx(), { count: 3 }))).toEqual([0, 1, 2]);
    expect(await collect(range(ctx(), { count: 2, start: 10 }))).toEqual([10, 11]);
  });

  it('builtins: fromInput yields the run input array elements and rejects a non-array', async () => {
    const fromInput = need(b.get('source', 'fromInput'));
    expect(await collect(fromInput(ctx({ input: [1, 'a', { x: 2 }] }), undefined))).toEqual([1, 'a', { x: 2 }]);
    await expect((async () => collect(fromInput(ctx({ input: 5 }), undefined)))()).rejects.toThrow();
    // an iterable non-array must be rejected too, not spread into characters
    await expect((async () => collect(fromInput(ctx({ input: 'ab' }), undefined)))()).rejects.toThrow();
  });

  it('builtins: fromFile streams NDJSON and skips blank lines', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'lw-ndjson-')), 'in.ndjson');
    writeFileSync(path, '{"a":1}\n2\n\n"x"\n\n');
    expect(await collect(need(b.get('source', 'fromFile'))(ctx(), { path }))).toEqual([{ a: 1 }, 2, 'x']);
  });

  // many lines so the stream cannot reach its natural end (and autoDestroy) before the early exit
  const bigFile = (lines: string[]) => {
    const path = join(mkdtempSync(join(tmpdir(), 'lw-ndjson-')), 'big.ndjson');
    writeFileSync(path, lines.join('\n') + '\n');
    return path;
  };
  const lastStream = () => vi.mocked(createReadStream).mock.results.at(-1)?.value as { destroyed: boolean };

  it('builtins: fromFile destroys the read stream when the consumer exits early', async () => {
    const path = bigFile(Array.from({ length: 20000 }, (_, i) => String(i)));
    const it = need(b.get('source', 'fromFile'))(ctx(), { path })[Symbol.asyncIterator]();
    expect(await it.next()).toEqual({ done: false, value: 0 });
    await it.return?.();
    expect(lastStream().destroyed).toBe(true);
  });

  it('builtins: fromFile destroys the read stream when a line is invalid JSON', async () => {
    const path = bigFile(['1', '{bad', ...Array.from({ length: 20000 }, (_, i) => String(i))]);
    await expect(collect(need(b.get('source', 'fromFile'))(ctx(), { path }))).rejects.toThrow(SyntaxError);
    expect(lastStream().destroyed).toBe(true);
  });
});

describe('builtins: maps', () => {
  it('builtins: names(map) lists exactly the five maps', () => {
    expect([...b.names('map')].sort()).toEqual(['failEvery', 'identity', 'increment', 'sleep', 'tag']);
  });

  it('builtins: identity returns the item', async () => {
    expect(await map('identity')({ a: [1] }, ctx(), undefined)).toEqual({ a: [1] });
  });

  it('builtins: sleep waits ms on the timer, returns the item, and rejects on abort', async () => {
    vi.useFakeTimers();
    const p = map('sleep')(7, ctx(), { ms: 100 });
    await vi.advanceTimersByTimeAsync(100);
    await expect(p).resolves.toBe(7);

    const ac = new AbortController();
    const aborted = map('sleep')(7, ctx({ signal: ac.signal }), { ms: 100 });
    const assertion = expect(aborted).rejects.toBeTruthy();
    ac.abort();
    await assertion;

    // an already-aborted signal rejects without waiting for the timer (no abort event will ever fire)
    const pre = map('sleep')(7, ctx({ signal: AbortSignal.abort() }), { ms: 100 });
    const preAssertion = expect(pre).rejects.toBeTruthy();
    await vi.advanceTimersByTimeAsync(100);
    await preAssertion;
  });

  it('builtins: sleep returns a rejected promise (never throws synchronously) for a missing ms', async () => {
    let p: Promise<JsonValue> | undefined;
    expect(() => {
      p = map('sleep')(1, ctx(), {});
    }).not.toThrow();
    await expect(p).rejects.toThrow();
  });

  it('builtins: tag defaults an omitted value to null for object and non-object items', async () => {
    const tag = map('tag');
    expect(await tag({ a: 1 }, ctx(), { key: 't' })).toStrictEqual({ a: 1, t: null });
    expect(await tag(5, ctx(), { key: 't' })).toStrictEqual({ value: 5, t: null });
  });

  it('builtins: tag merges into objects and wraps non-objects', async () => {
    const tag = map('tag');
    expect(await tag({ a: 1 }, ctx(), { key: 't', value: 'v' })).toEqual({ a: 1, t: 'v' });
    expect(await tag(5, ctx(), { key: 't', value: 'v' })).toEqual({ value: 5, t: 'v' });
  });

  it('builtins: failEvery fails exactly when (source index + 1) % n === 0', async () => {
    const failEvery = map('failEvery');
    const params = { n: 3, message: 'boom' };
    const run = (i: number, itemId = `src.out#${i}`) => failEvery(i, ctx({ itemId }), params);
    await expect(run(2)).rejects.toThrow('boom');
    await expect(run(5)).rejects.toThrow('boom');
    for (const i of [0, 1, 3, 4]) await expect(run(i)).resolves.toBe(i);
    // the FIRST #<digits> in the id is the source index, later ones are fan-out positions
    await expect(run(0, 'src.out#2>m.out#0')).rejects.toThrow('boom');
    // a '#' inside the source node name is not the index: only the one after '.out' counts
    await expect(run(0, 'a#7.out#2')).rejects.toThrow('boom');
    await expect(run(2, 'a#7.out#1')).resolves.toBe(2);
  });

  it('builtins: increment adds by (default 1) and rejects a non-number item', async () => {
    const increment = map('increment');
    expect(await increment(1, ctx(), undefined)).toBe(2);
    expect(await increment(1, ctx(), { by: 5 })).toBe(6);
    await expect(increment('a', ctx(), undefined)).rejects.toThrow();
  });
});

describe('builtins: sinks', () => {
  it('builtins: discard resolves and registry has no pgIdempotent', async () => {
    await expect(need(b.get('sink', 'discard'))({ a: 1 }, ctx(), undefined)).resolves.toBeUndefined();
    expect(b.has('sink', 'pgIdempotent')).toBe(false);
  });

  it('builtins: logLine passes JSON to the injected writer; the default writer writes nothing to stdout', async () => {
    const lines: string[] = [];
    await need(createBuiltins({ writeLine: (l) => lines.push(l) }).get('sink', 'logLine'))({ a: 1 }, ctx(), undefined);
    expect(lines).toEqual(['{"a":1}']);

    // default writer is a silent no-op: resolves, and the earlier injected writer is not shared/called
    await expect(need(b.get('sink', 'logLine'))({ b: 2 }, ctx(), undefined)).resolves.toBeUndefined();
    expect(lines).toEqual(['{"a":1}']);
  });
});

describe('builtins: predicates', () => {
  it('builtins: lessThan and truthy read a dotted path', async () => {
    const state = { stats: { n: 3, ok: true, zero: 0 } };
    const lessThan = need(b.get('predicate', 'lessThan'));
    const truthy = need(b.get('predicate', 'truthy'));
    expect(await lessThan(state, pctx, { path: 'stats.n', value: 5 })).toBe(true);
    expect(await lessThan(state, pctx, { path: 'stats.n', value: 3 })).toBe(false);
    expect(await truthy(state, pctx, { path: 'stats.ok' })).toBe(true);
    expect(await truthy(state, pctx, { path: 'stats.zero' })).toBe(false);
  });

  it('builtins: lessThan validates value even when the state at path is not a number', async () => {
    const lessThan = need(b.get('predicate', 'lessThan'));
    await expect(lessThan({ x: 'a' }, pctx, { path: 'x', value: 'bad' })).rejects.toThrow(TypeError);
  });
});

describe('builtins: pgIdempotent sink', () => {
  const fakePool = () => ({ query: vi.fn(async () => ({})) });
  const sink = (pool: ReturnType<typeof fakePool>) => need(createBuiltins({ pool }).get('sink', 'pgIdempotent'));

  it('builtins: pgIdempotent is registered only when a pool is given', () => {
    expect(createBuiltins({ pool: fakePool() }).has('sink', 'pgIdempotent')).toBe(true);
    expect(createBuiltins().has('sink', 'pgIdempotent')).toBe(false);
  });

  it('builtins: pgIdempotent issues one bound insert ... on conflict do nothing, repeated for the same key', async () => {
    const pool = fakePool();
    const fn = sink(pool);
    const text = 'insert into "e2e_sink" (idempotency_key) values ($1) on conflict do nothing';
    await fn({ a: 1 }, ctx({ idempotencyKey: 'key-1' }), { table: 'e2e_sink' });
    expect(pool.query).toHaveBeenCalledTimes(1);
    expect(pool.query).toHaveBeenLastCalledWith(text, ['key-1']);
    await fn({ a: 1 }, ctx({ idempotencyKey: 'key-1' }), { table: 'e2e_sink' });
    expect(pool.query).toHaveBeenCalledTimes(2);
    expect(pool.query).toHaveBeenLastCalledWith(text, ['key-1']);
  });

  it('builtins: pgIdempotent quotes schema.table per part', async () => {
    const pool = fakePool();
    await sink(pool)(1, ctx(), { table: 's.t' });
    expect(pool.query).toHaveBeenCalledWith(
      'insert into "s"."t" (idempotency_key) values ($1) on conflict do nothing',
      ['k'],
    );
  });

  it.each([
    ['missing', undefined],
    ['non-string', 5],
    ['empty', ''],
    ['space', 'a b'],
    ['injection', 't; drop table x'],
    ['quote', 't"'],
    ['leading digit', '1abc'],
    ['three parts', 'a.b.c'],
    ['leading dot', '.t'],
    ['trailing dot', 't.'],
    ['64 chars', 'a'.repeat(64)],
    ['comment', 't--'],
    ['nul', 't\u0000'],
  ])('builtins: pgIdempotent rejects table %s with TypeError and no query', async (_n, table) => {
    const pool = fakePool();
    const params = (table === undefined ? {} : { table }) as never;
    await expect(sink(pool)(1, ctx(), params)).rejects.toThrow(TypeError);
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('builtins: pgIdempotent propagates a rejected query', async () => {
    const pool = {
      query: vi.fn(async () => {
        throw new Error('db down');
      }),
    };
    await expect(sink(pool as never)(1, ctx(), { table: 't' })).rejects.toThrow('db down');
  });
});
