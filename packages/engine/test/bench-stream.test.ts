import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const PKG_DIR = fileURLToPath(new URL("..", import.meta.url));
const DIST = path.resolve(PKG_DIR, "dist/index.js");
const SCRIPT = path.resolve(PKG_DIR, "../../scripts/bench-stream.mjs");

describe("bench:stream", () => {
  it("bench() runs in-process and returns finite numeric stats", async () => {
    if (!existsSync(DIST)) throw new Error("packages/engine/dist is missing: run `pnpm build` first");
    const { bench } = (await import(pathToFileURL(SCRIPT).href)) as { bench: (count: number) => Promise<Record<string, number>> };
    const r = await bench(50);
    expect(r.items).toBe(50);
    for (const k of ["elapsedMs", "itemsPerSec", "peakHeapMb"]) expect(Number.isFinite(r[k]), k).toBe(true);
  }, 60_000);


  it("prints one JSON line with numeric items, elapsedMs, itemsPerSec, peakHeapMb and exits 0", async () => {
    if (!existsSync(DIST)) throw new Error("packages/engine/dist is missing: run `pnpm build` first");
    const { code, stdout, stderr } = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
      execFile(process.execPath, [SCRIPT, "2000"], { cwd: PKG_DIR, maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
        resolve({ code: err === null ? 0 : typeof err.code === "number" ? err.code : null, stdout, stderr });
      });
    });
    expect(code, `exit ${String(code)}; stderr:\n${stderr}`).toBe(0);
    const lines = stdout.trim().split("\n");
    expect(lines).toHaveLength(1);
    const r = JSON.parse(lines[0] ?? "") as Record<string, unknown>;
    expect(r.items).toBe(2000);
    for (const k of ["items", "elapsedMs", "itemsPerSec", "peakHeapMb"]) {
      expect(typeof r[k], k).toBe("number");
      expect(Number.isFinite(r[k]), k).toBe(true);
    }
  }, 60_000);
});
