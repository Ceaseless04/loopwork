import { describe, expect, it } from 'vitest';
import { validateFlow } from '../../src/validate.js';
import { validateWired } from '../helpers.js';
import type { Flow, FlowNode } from '../../src/types.js';

// GM-2, E_NESTING_DEPTH: frames nested deeper than 8. Pinned: the 9th nested frame fails, path = that frame's node pointer
// (`/nodes/f1/body/nodes/f2/.../body/nodes/f9`), exactly one error; 8 nested frames pass.

const str = { type: 'string' } as const;
const map: FlowNode = { kind: 'map', fn: 'f', in: str, out: str };

// n frames f1 > f2 > ... > fn, innermost holding a map.
const nested = (n: number): Flow => {
  let node: FlowNode = map;
  let id = 'm';
  for (let i = n; i >= 1; i--) {
    node = {
      kind: 'frame',
      frame: 'foreach',
      body: { nodes: { [id]: node }, edges: [], entry: { node: id, port: 'in' }, exit: { node: id, port: 'out' } },
      budgets: { maxIterations: 10, maxDurationMs: 1000 },
      concurrency: 1,
      in: str,
      out: str,
    };
    id = `f${i}`;
  }
  return { version: 1, id: 'f', name: 'f', nodes: { [id]: node }, edges: [] };
};

describe('GM-2: E_NESTING_DEPTH', () => {
  it('GM-2: E_NESTING_DEPTH 8 nested frames pass', () => {
    expect(validateWired(nested(8)).ok).toBe(true);
  });

  it('GM-2: E_NESTING_DEPTH 9 nested frames fail at the 9th frame', () => {
    const r = validateWired(nested(9));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    const path = Array.from({ length: 9 }, (_v, i) => `/nodes/f${i + 1}`).join('/body');
    expect(r.errors.map((x) => [x.code, x.path, x.node])).toEqual([
      ['E_NESTING_DEPTH', path, 'f1.f2.f3.f4.f5.f6.f7.f8.f9'],
    ]);
  });

  const ptr = (k: number): string => Array.from({ length: k }, (_v, i) => `/nodes/f${i + 1}`).join('/body');

  it('GM-2: E_NESTING_DEPTH 40 nested frames: one error per frame 9..40, ascending depth', () => {
    const r = validateWired(nested(40));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors.map((x) => [x.code, x.path])).toEqual(Array.from({ length: 32 }, (_v, i) => ['E_NESTING_DEPTH', ptr(i + 9)]));
  });

  // Bound (spec fix-graph, cap 64): scopes deeper than depth 64 are not walked, so level 65 is the last frame reported.
  it('GM-2: E_NESTING_DEPTH level 65 is reported, level 66 is not', () => {
    for (const n of [65, 66, 100]) {
      const r = validateWired(nested(n));
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.errors.map((x) => [x.code, x.path])).toEqual(Array.from({ length: 57 }, (_v, i) => ['E_NESTING_DEPTH', ptr(i + 9)]));
    }
  });

  // Issue #30. Depth 3000 (not 20000) so a regression fails by assertion instead of a heap OOM; the same cap covers 20000.
  it('GM-2: E_NESTING_DEPTH very deep nesting yields a bounded error count, fast', () => {
    // Wired by hand: the helper recurses and would overflow the stack at this depth.
    const deep = nested(3000);
    const flow: Flow = {
      ...deep,
      nodes: { ...deep.nodes, feed: { kind: 'source', fn: 'f', out: str } },
      edges: [{ from: { node: 'feed', port: 'out' }, to: { node: 'f1', port: 'in' } }],
    };
    const t = performance.now();
    const r = validateFlow(flow);
    const ms = performance.now() - t;
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors.every((x) => x.code === 'E_NESTING_DEPTH')).toBe(true);
    expect(r.errors.length).toBeLessThanOrEqual(58);
    expect(ms).toBeLessThan(1000);
  });
});
