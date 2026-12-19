// Copy one finished run folder into record-20261218/<name>, with any bearer or launch token masked.
//   node tests/monitor/flywheel-e2e/keep-record.mjs <run dir> <name>
import { cp, readdir, readFile, writeFile, stat, mkdir } from "node:fs/promises";
import { join } from "node:path";

const [from, name] = process.argv.slice(2);
const to = join(import.meta.dirname, "record-20261218", name);
await mkdir(to, { recursive: true });
await cp(from, to, { recursive: true });
const mask = s => s.replace(/Bearer [A-Za-z0-9_.-]{8,}/g, "Bearer <masked>").replace(/([?&]launch=)[A-Za-z0-9_-]{8,}/g, "$1<masked>")
  .replace(/sk-[A-Za-z0-9]{8,}/g, "sk-<masked>");
async function walk(dir) {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) await walk(p);
    else if (!/\.png$/.test(e.name) && (await stat(p)).size < 5_000_000) { const t = await readFile(p, "utf8"); const m = mask(t); if (m !== t) await writeFile(p, m); }
  }
}
await walk(to);
console.log("kept", from, "->", to);
