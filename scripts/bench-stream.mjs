// Manual benchmark: range -> stamp -> discard over a discarding store. Usage: node scripts/bench-stream.mjs [count]
// Built output is loaded by computed URL: depcruise must never follow dist (SC-3), and bare @loopwork/* does not resolve from scripts/.
import { fileURLToPath } from "node:url";

const load = (pkg) => import(new URL(`../packages/${pkg}/dist/index.js`, import.meta.url).href);
/** count -> { items, elapsedMs, itemsPerSec, peakHeapMb }; throws if the run does not succeed. */
export async function bench(count) {
  const { SeqConflictError } = await load("eventlog");
  const { flow } = await load("graph");
  const { createBuiltins, executeRun } = await load("engine");

  const any = {};
  const registry = createBuiltins();
  registry.map("stamp", async (i, ctx) => {
    ctx.now();
    ctx.random();
    return i;
  });
  const def = flow("f", "F")
    .source("src", { fn: "range", params: { count }, out: any })
    .map("m", { fn: "stamp", in: any, out: any })
    .sink("snk", { fn: "discard", in: any })
    .edge("src.out", "m.in")
    .edge("m.out", "snk.in")
    .build();

  let lastSeq = 1;
  let appended = 0;
  let peakHeapMb = 0;
  const store = {
    async append(_runId, events, { expectedSeq }) {
      if (expectedSeq !== lastSeq) throw new SeqConflictError(`expected seq ${expectedSeq}, run is at ${lastSeq}`);
      const before = appended;
      appended += events.length;
      if (Math.floor(appended / 5000) > Math.floor(before / 5000)) {
        peakHeapMb = Math.max(peakHeapMb, process.memoryUsage().heapUsed / 2 ** 20);
      }
      lastSeq += events.length;
      return { lastSeq };
    },
    async *read() {
      yield { type: "RunCreated", runId: "r", seq: 1, ts: new Date().toISOString(), flow: def, createdBy: "cli" };
    },
  };

  const t0 = performance.now();
  const outcome = await executeRun({ runId: "r", store, registry, signal: new AbortController().signal, workerId: "w1", expectedSeq: 1 });
  const elapsedMs = performance.now() - t0;
  if (outcome.status !== "succeeded") throw new Error(`run did not succeed: ${JSON.stringify(outcome)}`);
  return { items: count, elapsedMs, itemsPerSec: count / (elapsedMs / 1000), peakHeapMb };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    process.stdout.write(`${JSON.stringify(await bench(Number(process.argv[2] ?? 100000)))}\n`);
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exit(1);
  }
}
