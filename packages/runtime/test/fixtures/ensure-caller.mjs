// The "caller" under test: ensureWorker with a stub pool, then exit by itself (no process.exit).
import { writeFileSync } from "node:fs";
import { ensureWorker } from "@loopwork/runtime";

const [resultFile, sleeperPath, pidFile] = process.argv.slice(2);
const pool = { query: async () => ({ rows: [{ exists: false }] }) };
const result = await ensureWorker({ pool, cmd: [process.execPath, sleeperPath, pidFile] });
writeFileSync(resultFile, JSON.stringify(result));
