import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vitest";

const script = resolve(import.meta.dirname, "../../../tests/monitor/flywheel-reconcile.mjs");
const run = (archive: string, out: string) => promisify(execFile)(process.execPath, ["--experimental-strip-types", script, "round3", archive, out])
  .then(() => "", (e: { stderr?: string }) => e.stderr ?? "");

// R3b P3-9: the round3 recompute never writes into the archive it reads. An empty folder stands in for one, so a run
// that gets past the check stops at reading it (and writes nothing).
describe("flywheel-reconcile round3 refuses an output inside the archive", () => {
  let dir = "";
  afterAll(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });
  it("a folder named ..x inside is inside; a sibling folder is not", async () => {
    dir = await mkdtemp(join(tmpdir(), "flya-archive-"));
    for (const out of [join(dir, "..x", "out"), join(dir, "out"), join(dir, "a", "..", "out")])
      expect(await run(dir, out), out).toContain("refusing to write inside the archive directory");
    for (const out of [join(dir, "..", "flya-elsewhere-out"), join(dir + "-x", "out")])
      expect(await run(dir, out), out).not.toContain("refusing to write inside");
  }, 60_000);
});
