import { createHash } from 'node:crypto';
import type { NewEvent } from '@loopwork/eventlog';
import type { Edge, FlowNode, JsonValue } from '@loopwork/graph';
import { createChannel, type Channel } from './channel.js';
import type { Recorder } from './recorder.js';
import type { Item, NodeKind, NodeRegistry, StepContext } from './registry.js';
import { backoffMs, runInstance, sleep, type Instance, type RetryScope } from './frames.js';
import { runLoopInstance } from './loops.js';
import { canonicalHash, type ResumePlan } from './resume.js';
import { chain, createLimiter, runHeld, runPool, type Limiter } from './scheduler.js';

/** Run-wide state shared by every scope: one abort signal, recorder, global limiter and channel set. */
export type ScopeEnv = {
  runId: string;
  input: JsonValue | undefined;
  plan: ResumePlan;
  registry: NodeRegistry;
  signal: AbortSignal;
  rec: Recorder;
  emit(e: NewEvent): void;
  fail(reason: 'step' | 'budget' | 'internal', message: string, node?: string): void;
  limiter: Limiter;
  capacity: number;
  /** Every live channel of every scope; the run's stop() closes them all. */
  channels: Set<Channel<Item>>;
  /** Per-node concurrency limiters of frame bodies, keyed by scoped id and shared by every instance of the frame. */
  nodeLimiters: Map<string, Limiter>;
};
/** A frame body scope also gets `entry` (scoped input port fed by `enter`) and `exit` (scoped output port forwarded out of the frame). */
export type ScopeOpts = {
  nodes: Record<string, FlowNode>;
  edges: Edge[];
  prefix: string;
  entry?: string;
  exit?: { port: string; send(item: Item): Promise<void> };
  /** Concurrency inherited by body nodes that set none: the nearest enclosing foreach's. Absent outside frame bodies. */
  defaultConcurrency?: number;
  /** Policy of the nearest enclosing retry frame: a failing body step retries under it. */
  retry?: RetryScope;
};
export type Scope = { work: Promise<void>[]; enter(port: string, item: Item): Promise<void>; dispose(): void };

export function createRunScope(env: ScopeEnv): (o: ScopeOpts) => Scope {
  const { runId, rec, emit, signal, limiter } = env;
  const fnOf = <K extends NodeKind>(kind: K, name: string) => {
    const fn = env.registry.get(kind, name);
    if (!fn) throw new Error(`${kind} "${name}" is not registered`);
    return fn;
  };
  const makeCtx = (node: string, itemId: string, attempt: number, runInput?: JsonValue): StepContext => {
    let nows = 0;
    let randoms = 0;
    const logged = (key: string, value: number): number => {
      emit({ type: 'SideEffect', node, itemId, key, value });
      return value;
    };
    return {
      runId,
      node,
      itemId,
      attempt,
      signal,
      idempotencyKey: `${runId}/${node}/${itemId}`,
      input: runInput,
      now: () => logged(`now#${nows++}`, Date.now()),
      random: () => logged(`random#${randoms++}`, Math.random()),
    };
  };

  const nodeLimiterOf = (sid: string, concurrency: number): Limiter => {
    let l = env.nodeLimiters.get(sid);
    if (!l) env.nodeLimiters.set(sid, (l = createLimiter(concurrency)));
    return l;
  };

  const runScope = ({ nodes, edges, prefix, entry, exit, defaultConcurrency, retry }: ScopeOpts): Scope => {
    // Wiring keyed by port (`node.port`): one channel per consumer input port; `targets` = input ports fed by an output port; `refs` = producers still feeding a channel.
    const targets = new Map<string, string[]>();
    const refs = new Map<string, number>();
    const channels = new Map<string, Channel<Item>>();
    for (const e of edges) {
      const from = `${prefix}${e.from.node}.${e.from.port}`;
      const to = `${prefix}${e.to.node}.${e.to.port}`;
      targets.set(from, [...(targets.get(from) ?? []), to]);
      refs.set(to, (refs.get(to) ?? 0) + 1);
    }
    if (entry !== undefined) refs.set(entry, (refs.get(entry) ?? 0) + 1); // the frame boundary feeds the entry until enter() returns
    for (const [id, n] of Object.entries(nodes)) {
      if (n.kind === 'source') continue;
      const c = createChannel<Item>(env.capacity);
      channels.set(`${prefix}${id}.in`, c);
      env.channels.add(c);
    }
    for (const [key, c] of channels) if (!refs.has(key)) c.close();
    const unref = (t: string): void => {
      const left = (refs.get(t) ?? 1) - 1;
      refs.set(t, left);
      if (left === 0) channels.get(t)?.close();
    };
    const release = (producer: string): void => targets.get(producer)?.forEach(unref);
    const releaseOutputs = (sid: string): void => {
      release(`${sid}.out`);
      release(`${sid}.error`);
    };
    /** A send into a channel closed by stop() is expected, not an error. */
    const tolerant = async (send: () => Promise<unknown> | undefined): Promise<void> => {
      try {
        await send();
      } catch (e) {
        if (!signal.aborted) throw e;
      }
    };
    const sendTo = (producer: string, item: Item): Promise<void> =>
      tolerant(async () => {
        for (const t of targets.get(producer) ?? []) await channels.get(t)?.send(item, signal);
        if (producer === exit?.port) await exit.send(item);
      });
    const enter = async (port: string, item: Item): Promise<void> => {
      await tolerant(() => channels.get(port)?.send(item, signal));
      unref(port);
    };

    const work: Promise<void>[] = [];
    for (const [id, n] of Object.entries(nodes)) {
      const sid = `${prefix}${id}`;
      if (n.kind === 'source') {
        work.push(
          (async () => {
            // Resume: the first `logged.count` items are replayed from the source without re-logging; their running sha must match the log's.
            const logged = env.plan.sources.get(sid);
            const total = logged?.count ?? 0;
            const done = env.plan.state.sourcesCompleted.has(sid);
            const h = createHash('sha256');
            const diverged = (why: string): void => env.fail('internal', `source "${sid}" is not deterministic: ${why}`, sid);
            let count = 0;
            try {
              for await (const value of fnOf('source', n.fn)(makeCtx(sid, `${sid}.out`, 1, env.input), n.params)) {
                if (count < total) {
                  canonicalHash(h, value);
                  const itemId = `${sid}.out#${count++}`;
                  if (count === total && h.copy().digest('hex') !== logged?.sha) return diverged('items differ from the logged run');
                  if (signal.aborted) return;
                  await sendTo(`${sid}.out`, { itemId, value }); // already in the log: deliver only
                  continue;
                }
                if (done) return diverged(`yielded more than the ${total} logged items`);
                await rec.ready(); // recorder backpressure: don't run ahead of the store
                if (signal.aborted) return;
                const itemId = `${sid}.out#${count++}`;
                emit({ type: 'ItemEmitted', node: sid, itemId, value }); // write-ahead: log leads delivery
                await sendTo(`${sid}.out`, { itemId, value });
              }
            } catch (err) {
              if (signal.aborted) return;
              env.fail('step', err instanceof Error ? err.message : String(err), sid);
              return;
            }
            if (count < total) return diverged(`yielded ${count} items, ${total} were logged`);
            if (!done) emit({ type: 'SourceCompleted', node: sid, count });
          })().then(() => releaseOutputs(sid)),
        );
        continue;
      }
      const input$ = channels.get(`${sid}.in`);
      if (!input$) continue;
      if (n.kind === 'map' || n.kind === 'sink') {
        const eff = n.concurrency ?? defaultConcurrency ?? 1; // one effective value for the shared limiter and this instance's workers
        const stepLimiter = prefix === '' ? limiter : chain(nodeLimiterOf(sid, eff), limiter);
        const runStep = async ({ itemId, value }: Item, attempt: number): Promise<void | (() => Promise<void>)> => {
          const ctx = makeCtx(sid, itemId, attempt);
          emit({ type: 'StepStarted', node: sid, itemId, attempt: ctx.attempt });
          try {
            if (n.kind === 'sink') {
              await fnOf('sink', n.fn)(value, ctx, n.params);
              return async () => {
                await rec.flush(); // D4: nothing is reported done before the sink's side effects are durable
                emit({ type: 'StepSucceeded', node: sid, itemId, outputs: [] });
              };
            }
            const result = await fnOf('map', n.fn)(value, ctx, n.params);
            return async () => {
              const values = Array.isArray(result) ? result : [result];
              const outputs = values.map((v, k) => ({ port: 'out', itemId: `${itemId}>${sid}.out#${k}`, value: v }));
              await rec.ready(); // never holds the permit: continuations run after release
              if (signal.aborted) return;
              emit({ type: 'StepSucceeded', node: sid, itemId, outputs });
              for (const o of outputs) {
                if (signal.aborted) return;
                await sendTo(`${sid}.out`, { itemId: o.itemId, value: o.value });
              }
            };
          } catch (err) {
            // Stop here, not via the pool's rejection, so siblings' signals abort at once; emit drops after stop.
            const error = err instanceof Error ? err : new Error(String(err));
            const willRetry = retry !== undefined && attempt < retry.maxAttempts;
            emit({
              type: 'StepFailed',
              node: sid,
              itemId,
              attempt: ctx.attempt,
              error: { name: error.name, message: error.message, ...(error.stack !== undefined && { stack: error.stack }) },
              willRetry,
            });
            if (!willRetry) {
              if (retry?.exhaust) return retry.exhaust(error.message); // emit-error: siblings keep draining, the instance exits retries-exhausted
              return env.fail('step', error.message, sid);
            }
            return async () => {
              try {
                await sleep(backoffMs(retry.backoff, attempt), signal); // holds no permit: continuations run after release
              } catch (e) {
                if (signal.aborted) return;
                throw e;
              }
              const next = await runHeld(stepLimiter, (it) => runStep(it, attempt + 1), { itemId, value }, signal);
              if (next) await next();
            };
          }
        };
        work.push(
          runPool({
            input: input$,
            concurrency: eff,
            limiter: stepLimiter,
            signal,
            handle: (item) => runStep(item, 1),
          }).then(() => releaseOutputs(sid)),
        );
      } else {
        const concurrency = n.frame === 'foreach' ? n.concurrency : 1; // retry, while and until instances run one at a time
        // foreach: run-wide limiter shared by the outer frame's instances; the others: one per pool, so each outer instance gets its own.
        const frameLimiter = n.frame === 'foreach' ? nodeLimiterOf(sid, concurrency) : createLimiter(concurrency);
        const instances = new Map<string, Instance>();
        const entryPort = `${sid}.${n.body.entry.node}.${n.body.entry.port}`;
        const bodyDefault = n.frame === 'foreach' ? concurrency : defaultConcurrency; // any other body inherits its parent's
        /** Runs the body once on `entry` (default: the instance's item); with `collect` its exit items are gathered instead of sent on `out`. */
        const runBody = async (inst: Instance, entry: Item = { itemId: inst.itemId, value: inst.value }, collect?: Item[]): Promise<void> => {
          if (signal.aborted) return;
          const bodyRetry: RetryScope | undefined =
            n.frame === 'retry'
              ? {
                  maxAttempts: n.maxAttempts,
                  backoff: n.backoff,
                  exhausted: () => inst.exhausted !== undefined,
                  ...(n.onExhausted === 'emit-error' && { exhaust: (message: string) => void (inst.exhausted ??= { message }) }),
                }
              : retry;
          const sub = runScope({
            nodes: n.body.nodes,
            edges: n.body.edges,
            prefix: `${sid}.`,
            entry: entryPort,
            ...(bodyDefault !== undefined && { defaultConcurrency: bodyDefault }),
            ...(bodyRetry && { retry: bodyRetry }),
            exit: { port: `${sid}.${n.body.exit.node}.${n.body.exit.port}`, send: async (it) => (collect ? void collect.push(it) : sendTo(`${sid}.out`, it)) },
          });
          try {
            await sub.enter(entryPort, entry);
            await Promise.all(sub.work);
          } finally {
            sub.dispose();
          }
        };
        const host = { rec, emit, signal, fail: env.fail, send: (port: string, it: Item) => sendTo(`${sid}.${port}`, it) };
        const loop =
          n.frame === 'while' || n.frame === 'until'
            ? {
                node: n,
                ops: {
                  runId,
                  test: fnOf('predicate', n.condition),
                  iterate: (inst: Instance, e: Item) => {
                    const out: Item[] = [];
                    return runBody(inst, e, out).then(() => out);
                  },
                  abandoned: () => retry?.exhausted() ?? false,
                },
              }
            : undefined;
        work.push(
          runPool({
            input: input$,
            concurrency,
            limiter: frameLimiter, // the instance holds only the frame's permit, never a global one
            signal,
            handle: (item) => (loop ? runLoopInstance(host, { id: sid, node: loop.node, instances }, item, loop.ops) : runInstance(host, { id: sid, node: n, instances }, item, runBody)),
          }).then(() => releaseOutputs(sid)),
        );
      }
    }
    return {
      work,
      enter,
      dispose: () => {
        for (const c of channels.values()) env.channels.delete(c);
      },
    };
  };
  return runScope;
}
