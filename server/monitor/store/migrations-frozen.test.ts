import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

// R6 review P0-1: 028 was edited after release and every database that had applied the old
// file stopped starting (applyMigrations refuses a changed checksum). A released migration
// never changes; a fix goes into a new number. migrations/released.sha256 pins them.
const MIGRATIONS = resolve(import.meta.dirname, "../../../migrations");

describe("released migrations are frozen", () => {
  it("every file listed in released.sha256 still has its released checksum", async () => {
    const manifest = (await readFile(join(MIGRATIONS, "released.sha256"), "utf8")).trim().split("\n");
    expect(manifest.length).toBeGreaterThanOrEqual(40);
    const changed: string[] = [];
    for (const line of manifest) {
      const [sum, name] = line.split(/\s+/);
      const sql = await readFile(join(MIGRATIONS, name!), "utf8").catch(() => null);
      if (sql === null || createHash("sha256").update(sql).digest("hex") !== sum) changed.push(name!);
    }
    expect(changed).toEqual([]);
  });

  it("a migration file not in the manifest sorts after every released one", async () => {
    const manifest = (await readFile(join(MIGRATIONS, "released.sha256"), "utf8")).trim().split("\n").map(l => l.split(/\s+/)[1]!);
    const last = [...manifest].sort().at(-1)!;
    const files = (await readdir(MIGRATIONS)).filter(n => /^\d{3,}_[a-z0-9_]+\.sql$/.test(n));
    expect(files.filter(n => !manifest.includes(n) && n < last)).toEqual([]);
  });

  // Roles review P0-3: two branches each took 069 (069_lessons, 069_token_estimate). The run order of two files with one
  // number is only their name order, so no number may be used twice; this branch's numbers start after release's
  // 069_token_estimate and 070_pause_end_reason.
  it("no two migration files share a number, and this branch's start after release's 070_pause_end_reason", async () => {
    const files = (await readdir(MIGRATIONS)).filter(n => /^\d{3,}_[a-z0-9_]+\.sql$/.test(n));
    const numbers = files.map(n => n.split("_")[0]!);
    expect(numbers.filter((n, i) => numbers.indexOf(n) !== i)).toEqual([]);
    expect(files.filter(n => /^(071_lessons|072_triage_proxy|073_settings|074_roles_gaps)\.sql$/.test(n))).toHaveLength(4);
    expect(files.some(n => /^0(69|70)_(lessons|triage_proxy|settings|roles_gaps)\.sql$/.test(n))).toBe(false);
  });
});
