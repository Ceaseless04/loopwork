// Harmless detached-worker stand-in: records its pid (and LOOPWORK_SPAWN_TEST), stays alive until SIGTERM or 30 s.
import { writeFileSync } from "node:fs";

const [pidFile] = process.argv.slice(2);
writeFileSync(`${pidFile}.env`, process.env.LOOPWORK_SPAWN_TEST ?? "");
writeFileSync(pidFile, String(process.pid));
setInterval(() => {}, 1000);
setTimeout(() => process.exit(0), 30_000);
process.on("SIGTERM", () => process.exit(0));
