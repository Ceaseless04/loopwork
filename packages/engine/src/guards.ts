import type { RunState } from '@loopwork/eventlog';
import type { Flow, FlowNode } from '@loopwork/graph';
import type { NodeRegistry } from './registry.js';

/** First node (walking frame bodies; ids are scoped like `F.b`) this slice cannot run: unknown fns, unregistered while/until predicates, sources in frame bodies. */
function badNode(nodes: Record<string, FlowNode>, prefix: string, registry: NodeRegistry): string | undefined {
  for (const [id, n] of Object.entries(nodes)) {
    const sid = `${prefix}${id}`;
    if (n.kind === 'frame') {
      if ((n.frame === 'while' || n.frame === 'until') && !registry.has('predicate', n.condition)) return `node "${sid}": unknown predicate "${n.condition}"`;
      const bad = badNode(n.body.nodes, `${sid}.`, registry);
      if (bad !== undefined) return bad;
    } else if (prefix !== '' && n.kind === 'source') {
      return `node "${sid}" is a source; a source in a frame body is not supported`;
    } else if (!registry.has(n.kind, n.fn)) return `node "${sid}": unknown ${n.kind} fn "${n.fn}"`;
  }
  return undefined;
}

/** Why this log/flow cannot run in this slice (logs with step work are rejected until step replay lands), or undefined. */
export function unrunnable(flow: Flow | undefined, state: RunState, registry: NodeRegistry): string | undefined {
  if (!flow) return 'run has no flow';
  const bad = badNode(flow.nodes, '', registry);
  if (bad !== undefined) return bad;
  if ([...state.nodes.values()].some((n) => n.started > 0)) return 'log already holds step work; resume of steps lands in engine-core slice 5';
  return undefined;
}
