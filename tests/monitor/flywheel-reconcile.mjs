// 飞轮 8.3 step 3: read-only reconciliation, from the command line.
//
//   node --experimental-strip-types tests/monitor/flywheel-reconcile.mjs round3 <archive dir> <out prefix>
//     Checks the archive's SHA256SUMS, recomputes the third round from its receipts and verdicts, compares with its
//     summary.json and rows.json and with the numbers stated in the docs, checks SHA256SUMS again, and writes
//     <out prefix>.md and <out prefix>.json. Nothing is written inside the archive directory.
//
//   FLYWHEEL_DATABASE_URL=postgres://monitor_app:...@127.0.0.1:<port>/<db> FLYWHEEL_MEMBER=<org>/<project>/<user> \
//   node --experimental-strip-types tests/monitor/flywheel-reconcile.mjs db <out prefix> [as-of ISO time]
//     One read-only member transaction (SELECT only; a role that skips row-level security is refused), then the
//     report. Exit code 0 means the report was written, not that the numbers are good.
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import pg from "pg";
import { MonitorDatabase } from "../../server/monitor/store/database.ts";
import { readFacts } from "../../server/monitor/flywheel/read.ts";
import { reconcile, renderReconciliation } from "../../server/monitor/flywheel/reconcile.ts";
import { checkSums, claims, compareRows, loadArchive, recompute, renderRound3 } from "../../server/monitor/flywheel/round3.ts";

const [mode, ...rest] = process.argv.slice(2);
const write = (prefix, md, json) => {
  mkdirSync(dirname(prefix), { recursive: true });
  writeFileSync(prefix + ".md", md);
  writeFileSync(prefix + ".json", JSON.stringify(json, null, 2) + "\n");
  process.stdout.write(`wrote ${prefix}.md and ${prefix}.json\n`);
};

if (mode === "round3") {
  const [dirArg, outArg] = rest;
  if (!dirArg || !outArg) throw new Error("usage: round3 <archive dir> <out prefix>");
  // R3 P3-6: compare real paths (/tmp and /private/tmp are one folder on macOS); the output, not written yet, by its
  // nearest folder that exists.
  const real = p => { const tail = []; for (; !existsSync(p); p = dirname(p)) tail.unshift(basename(p)); return join(realpathSync(p), ...tail); };
  const dir = realpathSync(resolve(dirArg)), out = real(resolve(outArg));
  // R3b P3-9: outside means the path climbs out (".." then a separator), not a name that starts with "..".
  const rel = relative(dir, out);
  if (!(rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel))) throw new Error("refusing to write inside the archive directory");
  const { archive, summary, rows, sums: before } = loadArchive(dir);
  if (before.some(s => !s.ok)) throw new Error("SHA256SUMS does not match before reading: " + before.filter(s => !s.ok).map(s => s.file).join(", "));
  const r = recompute(archive);
  const summaryDiffs = r.compare(summary), rowDiffs = compareRows(rows, r), stated = claims(r);
  const after = checkSums(dir);
  const { compare: _compare, ...numbers } = r;
  write(out, renderRound3({ dir, before, after, r, summaryDiffs, rowDiffs, claims: stated }),
    { dir, before, after, numbers, summaryDiffs, rowDiffs, claims: stated });
  const bad = stated.filter(c => !c.ok).length;
  process.stdout.write(`sums ${after.filter(s => s.ok).length}/${after.length} ok after; summary diffs ${summaryDiffs.length}; row diffs ${rowDiffs.length}; ` +
    `stated numbers off ${bad}; checker/reference disagreements ${r.verdictMismatches.length}\n`);
} else if (mode === "db") {
  const [outArg, asOfArg] = rest;
  const url = process.env.FLYWHEEL_DATABASE_URL, member = (process.env.FLYWHEEL_MEMBER ?? "").split("/");
  if (!outArg || !url || member.length !== 3) throw new Error("usage: FLYWHEEL_DATABASE_URL=... FLYWHEEL_MEMBER=org/project/user db <out prefix> [as-of]");
  const asOf = asOfArg ? new Date(asOfArg) : new Date();
  if (Number.isNaN(asOf.getTime())) throw new Error("as-of is not a time");
  const pool = new pg.Pool({ connectionString: url, max: 1, application_name: "monitorbot-flywheel-reconcile" });
  try {
    const facts = await new MonitorDatabase(pool).transaction({ organizationId: member[0], projectId: member[1], userId: member[2] }, tx => readFacts(tx, asOf));
    const report = reconcile(facts);
    write(resolve(outArg), renderReconciliation(report), report);
  } finally { await pool.end(); }
} else {
  throw new Error("usage: round3 <archive dir> <out prefix> | db <out prefix> [as-of]");
}
