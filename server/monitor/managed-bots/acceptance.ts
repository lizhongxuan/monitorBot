import { SaxesParser } from "saxes";
import { parse, type DefaultTreeAdapterTypes } from "parse5";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { lstat, mkdir, mkdtemp, rename, rm, open, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, dirname, join, relative, sep } from "node:path";
import { frozenChecksDir, runSandboxed, sandboxDir, type SandboxRun } from "../sandbox.ts";
import type { Check } from "./spec.ts";
import { safeRelative, within } from "./spec.ts";
import { selectionName, selectionFailure, type SelectionFailure } from "./selection.ts";

// PA-05 independent verifier. It reads the task's workspace on this machine
// and never the sub-Bot's own report. P0-3: test and exit-code checks run the
// command frozen in the criteria, in the workspace, inside the sandbox; the
// run is logged where no sandboxed process can write. Every file it accepts must be newer
// than the revision it verifies, so a result left by an older revision cannot
// pass the new one's checks (R6 P1-6: unless the same check was already part of
// an earlier revision, whose result the revise prompt tells the sub-Bot to keep).
//
// R6 P0-2: what a command check runs is code the sub-Bot wrote. So
// - the test files, manifests and runner configs it depends on are frozen at
//   the first check of a revision (verificationInputs); a later check of the
//   same revision (a rework, every monitor re-run) fails when one of them was
//   changed or removed, or a config was added;
// - files the main Bot wrote for the check ({checks}/name) live outside the
//   workspace, read-only to the sandbox, and their hash is checked before use;
// - vitest/jest write their JSON report to a file the server names
//   (--outputFile), and only that file is read.

// Flywheel P0-04 / S6: a file check names the file and the sha256 of exactly the bytes it judged, so the delivery
// can tell whether the user gets that same file, and a later revision can reuse it only while it is unchanged.
export interface CheckResult {
  name: string; ok: boolean; detail?: string; path?: string; sha256?: string;
  selection?: SelectionFailure["selection"];
}
export interface Verdict { verdict: "PASSED" | "FAILED"; checks: CheckResult[] }

const MAX_BYTES = 5 * 1024 * 1024;
// File systems with coarse timestamps can round a fresh write down.
const CLOCK_SLACK_MS = 2_000;

export function checkName(c: Check): string {
  switch (c.kind) {
    case "row_selection": return selectionName;
    case "file_exists": return `文件存在 ${c.path}`;
    case "svg_image": return `图片有有效画布和图形（${c.path}）`;
    case "html_element": return `网页包含 ${c.tag} 元素（${c.path}）`;
    case "csv_header": return `CSV 表头含 ${c.columns.join("、")}（${c.path}）`;
    case "file_contains": return `${c.path} 含“${c.text}”`;
    case "json_field": return `${c.path} 的 ${c.field} = ${JSON.stringify(c.equals)}`;
    case "test_report": return `测试全部通过（${(c.command ?? [c.path ?? "?"]).join(" ").slice(0, 80)}）`;
    case "exit_code": return `${(c.command ?? [c.path ?? "?"]).join(" ").slice(0, 80)} 退出码为 ${c.expected ?? 0}`;
    case "reply_contains": return `试跑回复含“${c.text}”`;
  }
}

/** Read one regular file inside the workspace, refusing symlinks out of it and oversized files. */
async function readInside(workspace: string, path: string, since: number, kept?: (sha256: string) => boolean)
  : Promise<{ text: string; sha256: string; bytes: Buffer } | { error: string }> {
  const rel = safeRelative(path);
  if (!rel) return { error: "路径无效" };
  let root: string;
  try { root = await realpath(workspace); } catch { return { error: "工作区不存在" }; }
  const full = join(root, rel);
  let real: string;
  try { real = await realpath(full); } catch { return { error: "文件不存在" }; }
  if (!within(root, real)) return { error: "文件指向工作区之外" };
  const info = await lstat(real).catch(() => undefined);
  if (!info?.isFile()) return { error: "不是普通文件" };
  if (info.size > MAX_BYTES) return { error: "文件超过 5 MB" };
  const handle = await open(real, "r");
  let bytes: Buffer;
  try { bytes = await handle.readFile(); } finally { await handle.close(); }
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (info.mtimeMs + CLOCK_SLACK_MS < since && !kept?.(sha256)) return { error: "产物早于本版本需求，是旧结果" };
  // R3b P3-5: decoded only by a check that reads the words (fileDigest and keepAccepted need the bytes alone).
  return { get text() { return bytes.toString("utf8"); }, sha256, bytes };
}

export const CHANGED_AFTER_CHECK = "产物在验收途中又被改动";
/** Flywheel S6: the copy of exactly what one attempt's PASSED verdict judged, outside every task folder. */
export const acceptedDir = (taskId: string, revision: number, attempt: number) => join(sandboxDir(), "accepted", taskId, `r${revision}a${attempt}`);

/**
 * Flywheel S6: before a result is told, the files its PASSED verdict judged are compared with the task folder.
 * undefined: nothing to compare (no pass with digests). changed: files that are no longer those bytes; kept: the copy.
 */
export async function deliveryCheck(workspace: string | null, taskId: string, revision: number, passed: { attempt: number; checks: CheckResult[] } | undefined)
  : Promise<{ files: string[]; changed: string[]; kept: string; digests: { path: string; accepted: string; delivered: string | null }[] } | undefined> {
  if (!workspace || !passed) return;
  const judged = new Map<string, string>();
  for (const r of passed.checks) if (r.ok && r.path && r.sha256) judged.set(r.path, r.sha256);
  if (!judged.size) return;
  const changed: string[] = [], digests: { path: string; accepted: string; delivered: string | null }[] = [];
  for (const [path, sum] of judged) {
    const now = await fileDigest(workspace, path);
    digests.push({ path, accepted: sum, delivered: now ?? null });
    if (now !== sum) changed.push(path);
  }
  return { files: [...judged.keys()].map(p => join(workspace, p)), changed, kept: acceptedDir(taskId, revision, passed.attempt), digests };
}
/**
 * Flywheel S6: right after a PASSED verdict, copy each judged file to `dir` (outside every task folder) when it is
 * still byte for byte what was judged. Returns the files that changed in between (then nothing is delivered as a
 * pass). The copy is what the owner can always get back, whatever happens to the task folder later.
 */
export async function keepAccepted(workspace: string, results: CheckResult[], dir: string): Promise<string[]> {
  const changed: string[] = [];
  const judged = new Map<string, string>();
  for (const r of results) if (r.ok && r.path && r.sha256) {
    const path=safeRelative(r.path);
    if (!path || (judged.has(path) && judged.get(path)!==r.sha256)) return [r.path];
    judged.set(path,r.sha256);
  }
  if (!judged.size) return [];
  // Publish the whole attempt together. Concurrent retries either win the rename
  // or must prove the already published bytes match every check.
  const parent=dirname(dir);
  await mkdir(parent,{recursive:true,mode:0o700});
  const staging=await mkdtemp(join(parent,".accept-"));
  try {
    for (const [path,sum] of judged) {
      const file=await readInside(workspace,path,0);
      if (!("sha256" in file) || file.sha256!==sum) { changed.push(path); continue; }
      const to=join(staging,path);
      await mkdir(dirname(to),{recursive:true,mode:0o700});
      await writeFile(to,file.bytes,{mode:0o400,flag:"wx"});
      if (await fileDigest(staging,path)!==sum) changed.push(path);
    }
    if (changed.length) return changed;
    try { await rename(staging,dir); }
    catch (e) {
      const code=(e as NodeJS.ErrnoException).code;
      if (code!=="EEXIST" && code!=="ENOTEMPTY") throw e;
      if (!(await lstat(dir)).isDirectory()) return [...judged.keys()];
      // A retry with fewer checks must not inherit additional files from
      // a different manifest. Do not follow links in an existing archive.
      for (const entry of await readdir(dir,{recursive:true,withFileTypes:true})) {
        if (entry.isDirectory()) continue;
        const path=relative(dir,join(entry.parentPath,entry.name));
        if (!entry.isFile() || !judged.has(path)) changed.push(path);
      }
      for (const [path,sum] of judged) if (await fileDigest(dir,path)!==sum) changed.push(path);
    }
    return changed;
  } finally {
    await rm(staging,{recursive:true,force:true});
  }
}

/** The bytes of a kept copy (acceptedDir), only a regular file inside that folder. */
export async function readKept(dir: string, path: string): Promise<Buffer | undefined> {
  const file = await readInside(dir, path, 0);
  return "bytes" in file ? file.bytes : undefined;
}

/** The sha256 of a workspace file as it is now (undefined: missing, outside, a link out of it, or too large). */
export async function fileDigest(workspace: string, path: string): Promise<string | undefined> {
  const file = await readInside(workspace, path, 0);
  return "sha256" in file ? file.sha256 : undefined;
}

/** R3b N3: a workspace file's bytes as they are now, on the same terms as fileDigest. */
export async function workspaceFile(workspace: string, path: string): Promise<Buffer | undefined> {
  const file = await readInside(workspace, path, 0);
  return "bytes" in file ? file.bytes : undefined;
}

/** The first CSV record (RFC 4180 quoting, CRLF or LF, optional BOM). */
export function csvHeader(text: string): string[] {
  const s = text.replace(/^\uFEFF/, "");
  const cells: string[] = [];
  let cell = "", quoted = false, i = 0;
  for (; i < s.length; i++) {
    const ch = s[i]!;
    if (quoted) {
      if (ch === '"' && s[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"' && cell === "") quoted = true;
    else if (ch === ",") { cells.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") break;
    else cell += ch;
  }
  cells.push(cell);
  return cells.map(c => c.trim());
}

/** NFKC folds full-width ASCII (？！：，ＡＢ１２) onto the plain forms. */
export const sameText = (s: string) => s.normalize("NFKC");

function field(value: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((v, k) => v && typeof v === "object" ? (v as Record<string, unknown>)[k] : undefined, value);
}

function parseJson(text: string): unknown {
  try { return JSON.parse(text); } catch {
    // JSON lines: one record per line.
    const rows = text.split(/\r?\n/).filter(l => l.trim());
    try { return rows.map(l => JSON.parse(l)); } catch { return undefined; }
  }
}

/** The JSON report a vitest/jest run printed (the last object with the counts). */
export function reportFrom(stdout: string): Record<string, unknown> | undefined {
  for (let end = stdout.lastIndexOf("}"); end >= 0; end = stdout.lastIndexOf("}", end - 1)) {
    for (let start = stdout.lastIndexOf("{", end); start >= 0; start = stdout.lastIndexOf("{", start - 1)) {
      if (stdout.length - start > 2_000_000) return;
      try {
        const v = JSON.parse(stdout.slice(start, end + 1)) as Record<string, unknown>;
        if (v && typeof v === "object" && "numPassedTests" in v) return v;
      } catch { /* not a complete object */ }
    }
  }
}

/**
 * R6 (real base): `node --test` (spec or TAP reporter) prints its counts as "ℹ pass 1 / ℹ fail 0" or "# pass 1 /
 * # fail 0", never a JSON report, so every test_report check on such a project failed and the main Bot reworked a
 * finished task twice. The last summary in the output counts; both counts must be present.
 */
export function nodeTestSummary(stdout: string): { passed: number; failed: number; skipped?: number } | undefined {
  const last = (key: string) => [...stdout.matchAll(new RegExp(`^(?:ℹ|#) ${key} (\\d+)\\s*$`, "gm"))].at(-1)?.[1];
  const passed = last("pass"), failed = last("fail");
  if (passed === undefined || failed === undefined) return undefined;
  const skippedRaw = last("skipped"), todoRaw = last("todo"), pendingRaw = last("pending");
  let skipped = (skippedRaw !== undefined ? Number(skippedRaw) : 0)
    + (todoRaw !== undefined ? Number(todoRaw) : 0)
    + (pendingRaw !== undefined ? Number(pendingRaw) : 0);
  if (skippedRaw === undefined && todoRaw === undefined && pendingRaw === undefined) {
    // Fallback for TAP streams emitting "# SKIP" / "# TODO" on test lines without a summary count line.
    skipped = [...stdout.matchAll(/^(?:not )?ok\s+\d+\b.*#\s*(?:SKIP|TODO)\b/gim)].length;
  }
  return skipped > 0
    ? { passed: Number(passed), failed: Number(failed), skipped }
    : { passed: Number(passed), failed: Number(failed) };
}

// ----- R6 P0-2: frozen verification inputs -----

const SKIP_DIRS = new Set(["node_modules", ".git", ".venv", "venv", "__pycache__", ".pytest_cache", "target", ".next", ".turbo", ".cache"]);
const CONFIG_NAMES = new Set(["package.json", "pnpm-workspace.yaml", ".npmrc", ".yarnrc.yml", "Makefile", "makefile", "GNUmakefile", "pytest.ini",
  "tox.ini", "setup.cfg", "setup.py", "pyproject.toml", "conftest.py", "Cargo.toml", "go.mod", "deno.json", "deno.jsonc", "bunfig.toml",
  "tsconfig.json", ".babelrc", "babel.config.js", ".mocharc.json", ".mocharc.js", ".mocharc.yml", "noxfile.py"]);
const CONFIG = /^(?:vitest|vite|jest|playwright|babel|karma|mocha|ava|cypress)\.(?:config|workspace|setup)\.[\w.]+$|^(?:vitest|jest)\.setup\.[\w.]+$|^\.mocharc\./;
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$|^test_.*\.py$|_test\.(?:py|go)$|_spec\.rb$/;
const TEST_DIRS = new Set(["test", "tests", "__tests__", "spec"]);
const MAX_INPUT_FILES = 2_000;

export type InputKind = "config" | "test";
/** What kind of verification input a workspace-relative file is, if any. */
export function inputKind(rel: string): InputKind | undefined {
  const name = basename(rel);
  if (CONFIG_NAMES.has(name) || CONFIG.test(name)) return "config";
  if (TEST_FILE.test(name) || rel.split(/[\\/]/).slice(0, -1).some(d => TEST_DIRS.has(d))) return "test";
}

/** sha256 of every verification input under the workspace, plus files a command names. Keys are workspace-relative. */
export async function verificationInputs(workspace: string, checks: Check[]): Promise<Record<string, string>> {
  const root = await realpath(workspace);
  const out: Record<string, string> = {};
  const named = new Set(checks.flatMap(c => c.kind === "test_report" || c.kind === "exit_code" ? c.command.slice(1) : [])
    .map(a => safeRelative(a.startsWith("-") ? a.replace(/^-+[^=]*=?/, "") : a)).filter((a): a is string => !!a));
  let seen = 0;
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      if (++seen > MAX_INPUT_FILES * 10) return;
      const full = join(dir, entry.name);
      const rel = relative(root, full).split(sep).join("/");
      if (entry.isDirectory()) { if (!SKIP_DIRS.has(entry.name)) await walk(full); continue; }
      if (!entry.isFile() && !entry.isSymbolicLink()) continue;
      if (!inputKind(rel) && !named.has(rel)) continue;
      if (Object.keys(out).length >= MAX_INPUT_FILES) return;
      // A link is recorded by where it points, so swapping its target is a change too.
      const target = await realpath(full).catch(() => full);
      const info = await lstat(target).catch(() => undefined);
      out[rel] = !info?.isFile() ? "missing" : info.size > MAX_BYTES ? `size:${info.size}:${info.mtimeMs}`
        : createHash("sha256").update(target === full ? "" : "link:" + target + "\n").update(await readFile(target)).digest("hex");
    }
  };
  await walk(root);
  return out;
}

/**
 * Changes against the inputs frozen at the first check. A changed or removed
 * file always counts. New test files are allowed (and frozen from then on). A
 * new config counts once the project had one (it could deselect tests); a
 * project that had none yet may still set itself up in a rework.
 * shortcut: that first setup is trusted; the main Bot's own check files are the guard that does not depend on it.
 */
export function inputChanges(frozen: Record<string, string>, now: Record<string, string>): string[] {
  const changed = Object.keys(frozen).filter(k => now[k] !== frozen[k]).map(k => (k in now ? "改动 " : "删除 ") + k);
  const hadConfig = Object.keys(frozen).some(k => inputKind(k) === "config");
  const added = Object.keys(now).filter(k => !(k in frozen) && inputKind(k) === "config" && hadConfig).map(k => "新增 " + k);
  return [...changed, ...added];
}

export const INPUTS_CHANGED = "验收依赖的测试或配置文件在第一次验收后被改动";

// ----- R6 P0-2: check files the main Bot wrote -----

/** The folder a revision's frozen check files live in; command arguments name it as {checks}. */
export const checksDirOf = (workspace: string, revision: number) => join(frozenChecksDir(workspace), `r${revision}`);
export const CHECKS_PLACEHOLDER = "{checks}";

/** Write the main Bot's check files where no sandboxed run can change them. Returns name -> sha256. */
export async function freezeCheckFiles(workspace: string, revision: number, files: { name: string; content: string }[]) {
  const dir = checksDirOf(await realpath(workspace), revision);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const hashes: Record<string, string> = {};
  for (const f of files) {
    await writeFile(join(dir, f.name), f.content, { mode: 0o400, flag: "wx" }).catch(async (e: NodeJS.ErrnoException) => {
      if (e.code !== "EEXIST") throw e;
    });
    hashes[f.name] = createHash("sha256").update(f.content).digest("hex");
  }
  return hashes;
}

async function checkFilesProblem(dir: string, hashes: Record<string, string>): Promise<string | undefined> {
  for (const [name, sum] of Object.entries(hashes)) {
    const text = await readFile(join(dir, name)).catch(() => undefined);
    if (!text || createHash("sha256").update(text).digest("hex") !== sum) return `验收脚本 ${name} 缺失或被改动`;
  }
}

// ----- running checks -----

/**
 * vitest and jest are told where to write their JSON report, and `node --test` where to write its TAP summary;
 * nothing else they print is read. The node flags go right after --test, before any file argument.
 */
export function withReportFile(argv: string[]): string[] {
  const test = argv.indexOf("--test");
  if (/(^|\/)node$/.test(argv[0] ?? "") && test > 0) {
    const reporters = argv.filter(a => a === "--test-reporter" || a.startsWith("--test-reporter=")).length;
    // More than one reporter needs one destination each; such a command is left as it is and read from stdout.
    if (reporters > 1 || argv.some(a => a.startsWith("--test-reporter-destination"))) return argv;
    return [...argv.slice(0, test + 1), ...(reporters ? [] : ["--test-reporter=tap"]), "--test-reporter-destination={report}", ...argv.slice(test + 1)];
  }
  const runner = argv.findIndex(a => /(^|\/)(?:vitest|jest)(?:\.m?js)?$/.test(a));
  if (runner < 0 || argv.some(a => a.startsWith("--outputFile"))) return argv;
  const jest = /jest/.test(argv[runner]!);
  const format = jest ? (argv.includes("--json") ? [] : ["--json"]) : argv.some(a => a.startsWith("--reporter")) ? [] : ["--reporter=json"];
  return [...argv, ...format, "--outputFile={report}"];
}

export interface VerifyOptions {
  signal?: AbortSignal;
  /**
   * R6 P1-6: checks an earlier revision already had; an older file still counts for them. Flywheel P0-04: only when
   * it is byte for byte (sha256) the file that check passed on in an earlier PASSED verdict, never a stale or swapped one.
   */
  carried?: (c: Check, sha256: string) => boolean;
  /** R6 P0-2: the main Bot's check files ({checks}/name) and their hashes. */
  checkFiles?: { dir: string; hashes: Record<string, string> };
  /** R6 P1-11: epoch ms by which every command must be done; each one gets what is left. */
  deadline?: number;
}

/** Retest D P1-22: test_report commands whose numbers come from a script the sub-Bot wrote (package.json, Makefile). */
export const INDIRECT_TEST = /^(?:npm|pnpm|yarn|bun|make)$/;
export const INDIRECT_TEST_REFUSED = "测试数字来自子 Bot 自己写的脚本（npm/pnpm/yarn/bun/make），不能作为独立验收：改用直接的测试命令，如 npx vitest run、npx jest、node --test";

/** Retest N18: a minimal server-written config so vitest/jest never load (and run) the task's own config/plugins. */
export function trustedConfigFile(name: "vitest" | "jest"): string {
  const dir = join(sandboxDir(), "trusted-config");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, name === "vitest" ? "vitest.config.mjs" : "jest.config.json");
  if (!existsSync(file)) writeFileSync(file, name === "vitest" ? "export default {}\n" : "{}\n", { mode: 0o400 });
  return file;
}

/**
 * Retest D P1-22: `npx vitest` / `npx jest` ran the copy in the task's node_modules, which the sub-Bot can write (and
 * the freeze skips). The server runs its own installed copy instead, and the sandbox may read that install only.
 * Retest N18: the sub-Bot's own vite/jest config is JS that would run with the server's trust (most dangerously
 * when there is no sandbox), so the runner is pinned to a minimal server-written config with the task folder as its
 * root. A project that truly needs its own config/plugins uses `node --test` instead.
 */
export function trustedRunner(argv: string[], root: string): { argv: string[]; reads: string[] } | { problem: string } | undefined {
  if (argv[0] !== "npx") return;
  let i = 1;
  while (argv[i]?.startsWith("-")) i++;
  const name = argv[i];
  if (name !== "vitest" && name !== "jest") return;
  try {
    const pkgPath = createRequire(import.meta.url).resolve(`${name}/package.json`);
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { bin?: string | Record<string, string> };
    const bin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.[name];
    if (!bin) throw new Error("no bin");
    // <server>/node_modules/<name>/package.json: the runner's dependencies sit next to it in that node_modules.
    const modules = realpathSync(dirname(dirname(pkgPath)));
    const cfg = trustedConfigFile(name);
    const pin = name === "vitest" ? ["--config", cfg, "--root", root] : ["--config", cfg, "--rootDir", root];
    return { argv: [process.execPath, join(dirname(pkgPath), bin), ...argv.slice(i + 1), ...pin],
      reads: [modules, realpathSync(dirname(process.execPath)), dirname(cfg)] };
  } catch {
    return { problem: `服务端没有自带 ${name}，不能用任务目录里子 Bot 能改的那份来验收：在 MonitorBot 目录装上 ${name}，或改用 node --test` };
  }
}

async function runCheck(workspace: string, c: Extract<Check, { kind: "test_report" | "exit_code" }>, name: string, options: VerifyOptions): Promise<CheckResult> {
  const fail = (detail: string) => ({ name, ok: false, detail });
  if (!c.command?.length) return fail("旧格式检查只读子 Bot 自己写的结果文件，不再采信");
  if (c.kind === "test_report" && INDIRECT_TEST.test(c.command[0]!)) return fail(INDIRECT_TEST_REFUSED);
  let root: string;
  try { root = await realpath(workspace); } catch { return fail("工作区不存在"); }
  const trusted = trustedRunner(c.command, root);
  if (trusted && "problem" in trusted) return fail(trusted.problem);
  let argv = c.kind === "test_report" ? withReportFile(trusted?.argv ?? c.command) : trusted?.argv ?? c.command;
  if (argv.some(a => a.includes(CHECKS_PLACEHOLDER))) {
    if (!options.checkFiles) return fail("验收脚本不存在");
    const problem = await checkFilesProblem(options.checkFiles.dir, options.checkFiles.hashes);
    if (problem) return fail(problem);
    argv = argv.map(a => a.replaceAll(CHECKS_PLACEHOLDER, options.checkFiles!.dir));
  }
  const left = options.deadline === undefined ? Infinity : options.deadline - Date.now();
  if (left < 1_000) return fail("检查总时长已用完，未运行");
  const run = await runSandboxed(root, argv, { timeoutMs: Math.min(c.timeoutMs ?? 300_000, left), ...(options.signal ? { signal: options.signal } : {}),
    ...(trusted ? { reads: trusted.reads } : {}) })
    .catch(e => ({ unavailable: "无法启动命令：" + String(e).slice(0, 120) }));
  if ("unavailable" in run) return fail(run.unavailable + "，未运行，不能判定通过");
  const dir = join(sandboxDir(), "checks");
  const log = join(dir, `${Date.now()}-${randomUUID()}.json`);
  await mkdir(dir, { recursive: true, mode: 0o700 }).then(() => writeFile(log, JSON.stringify({ workspace: root, command: argv,
    sandboxed: run.sandboxed, exitCode: run.exitCode, timedOut: run.timedOut, stdout: run.stdout.slice(-200_000), stderr: run.stderr.slice(-50_000) }), { mode: 0o600 }))
    .catch(() => undefined);
  if (run.aborted) return fail("检查被中止（任务已转给别的处理），未判定");
  const result = judge(c, name, run);
  // R5 line H: a run without the sandbox is named in the evidence the workbench shows.
  return run.sandboxed ? result : { ...result, detail: UNISOLATED + (result.detail ? "；" + result.detail : "") };
}

/** The last "SomethingError: message" / "Exception: message" line of a run's stderr (at most 160 characters), or "". */
export function errorLine(stderr: string): string {
  const line = stderr.split(/\r?\n/).map(l => l.trim()).filter(l => /^(?:[A-Z]\w*(?:Error|Exception)|Error)\b(?:\s*\[[\w-]+\])?:/.test(l)).at(-1);
  return line ? [...line].slice(0, 160).join("") : "";
}

export const UNISOLATED = "未隔离运行（没有可用沙箱，按 MONITOR_SANDBOX_FALLBACK=unisolated 直接在任务目录运行）";

export type TestReportCheckInput = Extract<Check, { kind: "test_report" }> & {
  maxSkipped?: number;
  expectedCodeRevision?: string;
};

export function judge(
  c: TestReportCheckInput | Extract<Check, { kind: "exit_code" }>,
  name: string,
  run: SandboxRun,
): CheckResult {
  const fail = (detail: string) => ({ name, ok: false, detail });
  if (run.timedOut) return fail("命令超时，已终止");
  if (c.kind === "exit_code") {
    const expected = c.expected ?? 0;
    // R10 (real base, T-000001): the main Bot's check.mjs printed {"failed":["hasCheckboxInput"]} on stdout and
    // nothing on stderr, so the rework only read "退出码 1" and the sub-Bot went looking for the script. With no
    // stderr, the reason is the end of stdout.
    const tail = (run.stderr.trim() || run.stdout.trim()).slice(-160);
    // R10 (real base): the last 160 characters of a Node error are its stack, so the rework only saw
    // "at compileScript …" and the sub-Bot guessed at the cause. The error line goes first.
    const error = errorLine(run.stderr);
    return run.exitCode === expected ? { name, ok: true, detail: `退出码 ${run.exitCode}` }
      : fail(`退出码 ${run.exitCode}，应为 ${expected}${error ? "；" + error : ""}${tail && tail !== error ? "\n" + tail : ""}`);
  }
  // R6 P0-2: a runner told to write a report file is judged by that file only, never by what the tests print.
  // shortcut: a command that does not call the runner directly (npm test) is still read from stdout, where the
  // last summary wins; upgrade by asking the main Bot for direct runner commands only.
  const fromFile = run.report !== undefined;
  if (fromFile && run.report === null) return fail(`没有生成测试报告文件（vitest 需要 JSON 报告；退出码 ${run.exitCode}）`);
  const text = fromFile ? run.report! : run.stdout;
  let r: Record<string, unknown> | undefined;
  if (fromFile) { try { r = JSON.parse(text) as Record<string, unknown>; } catch { r = undefined; } }
  else r = reportFrom(text);
  const node = r ? undefined : nodeTestSummary(text);
  if (node) r = { numPassedTests: node.passed, numFailedTests: node.failed, numPendingTests: node.skipped ?? 0 };
  const passed = Number(r?.numPassedTests), failed = Number(r?.numFailedTests);
  if (!r || !Number.isFinite(passed) || !Number.isFinite(failed)) return fail(`没有输出 vitest/jest JSON 报告或 node --test 汇总（退出码 ${run.exitCode}）`);
  const pendingCount = Number.isFinite(Number(r.numPendingTests)) ? Number(r.numPendingTests) : 0;
  const todoCount = Number.isFinite(Number(r.numTodoTests)) ? Number(r.numTodoTests) : 0;
  const skipped = pendingCount + todoCount;
  if (c.expectedCodeRevision !== undefined) {
    const revFromJson = typeof r.codeRevision === "string"
      ? r.codeRevision
      : typeof r.revision === "string"
        ? r.revision
        : typeof r.commit === "string"
          ? r.commit
          : undefined;
    const revFromText = text.match(/^(?:ℹ|#) codeRevision (\S+)\s*$/m)?.[1];
    const actualRevision = revFromJson ?? revFromText;
    if (!actualRevision || actualRevision !== c.expectedCodeRevision) {
      return fail(`测试报告版本不匹配：期望 ${c.expectedCodeRevision}，实际 ${actualRevision ?? "缺失"}（通过 ${passed} 项，跳过 ${skipped} 项）`);
    }
  }
  const min = Math.max(1, c.minPassed ?? 1);
  const maxSkipped = Math.max(0, c.maxSkipped ?? 0);
  if (run.exitCode !== 0 || failed > 0 || r.success === false) return fail(`失败 ${failed} 项${skipped > 0 ? `，跳过 ${skipped} 项` : ""}，退出码 ${run.exitCode}`);
  if (skipped > maxSkipped) return fail(`跳过 ${skipped} 项，超过允许上限 ${maxSkipped}（通过 ${passed} 项）`);
  return passed >= min ? { name, ok: true, detail: skipped > 0 ? `通过 ${passed} 项，跳过 ${skipped} 项` : `通过 ${passed} 项` }
    : fail(skipped > 0 ? `只通过 ${passed} 项，少于 ${min}（跳过 ${skipped} 项）` : `只通过 ${passed} 项，少于 ${min}`);
}

// Parse data only. No browser, script execution, external resources or DTDs.
function svgProblem(text: string): string | undefined {
  const parser = new SaxesParser({ xmlns: true });
  const svg = "http://www.w3.org/2000/svg";
  let depth = 0, hidden = 0, label = 0, root = false, canvas = false, drawn = false;
  parser.on("doctype", () => { throw new Error("DTD"); });
  parser.on("opentag", tag => {
    if (++depth === 1) {
      root = tag.local === "svg" && tag.uri === svg;
      const values = tag.attributes.viewBox?.value.trim().split(/(?:\s*,\s*|\s+)/) ?? [];
      canvas = values.length === 4 && values.every(v => /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(v) && Number.isFinite(Number(v)))
        && Number(values[2]) > 0 && Number(values[3]) > 0;
    }
    if (hidden || drawn) return;
    if (tag.uri !== svg || /^(defs|clipPath|mask|pattern|marker|symbol|metadata|title|desc|script|style)$/.test(tag.local)
      || tag.attributes.display?.value === "none") { hidden = depth; return; }
    const value = (key:string) => tag.attributes[key]?.value.trim() ?? "";
    const positive = (key:string) => parseFloat(value(key)) > 0;
    switch (tag.local) {
      case "path": drawn = /^[mM].*[0-9]/s.test(value("d")); break;
      case "rect": drawn = positive("width") && positive("height"); break;
      case "circle": drawn = positive("r"); break;
      case "ellipse": drawn = positive("rx") && positive("ry"); break;
      case "line": drawn = value("x1") !== value("x2") || value("y1") !== value("y2"); break;
      case "polygon": case "polyline": drawn = value("points").split(/[\s,]+/).length >= 4; break;
      case "use": case "image": drawn = !!(value("href") || value("xlink:href")); break;
      case "text": label = depth; break;
    }
  });
  const content = (value:string) => { if (label && !hidden && value.trim()) drawn = true; };
  parser.on("text", content);
  parser.on("cdata", content);
  parser.on("closetag", () => {
    if (hidden === depth) hidden = 0;
    if (label === depth) label = 0;
    depth--;
  });
  try { parser.write(text).close(); } catch { return "图片的 XML 结构无效或含有文档类型声明"; }
  if (!root) return "缺少 SVG 根元素或命名空间";
  if (!canvas) return "图片缺少有效的 viewBox 画布尺寸";
  if (!drawn) return "图片里没有图形或文字";
}

// Parse the page as data. A comment, quoted source sample or empty script
// cannot establish the presence of an actual script in a generated page.
function hasElement(text:string, tag:string) {
  const stack: DefaultTreeAdapterTypes.Node[] = [parse(text)];
  while (stack.length) {
    const node = stack.pop()!;
    if ("tagName" in node && node.tagName === tag && node.namespaceURI === "http://www.w3.org/1999/xhtml") {
      if (tag !== "script" && tag !== "style") return true;
      if (tag === "script" && node.attrs.some(a=>a.name==="src" && a.value.trim())) return true;
      if (node.childNodes.some(n=>"value" in n && n.value.trim())) return true;
    }
    if ("childNodes" in node) for (const child of node.childNodes) stack.push(child);
  }
  return false;
}

async function one(workspace: string, c: Check, since: number, reply: string | undefined, options: VerifyOptions): Promise<CheckResult> {
  const name = checkName(c);
  if (c.kind === "test_report" || c.kind === "exit_code") return runCheck(workspace, c, name, options);
  if (c.kind === "reply_contains") {
    const ok = typeof reply === "string" && sameText(reply).includes(sameText(c.text));
    return { name, ok, ...(ok ? {} : { detail: reply === undefined ? "没有试跑回复" : "回复里没有该内容" }) };
  }
  const file = await readInside(workspace, c.path, since, options.carried ? sha256 => options.carried!(c, sha256) : undefined);
  if ("error" in file) return { name, ok: false, detail: file.error, path: c.path };
  const seen = { path: c.path, sha256: file.sha256 };
  const fail = (detail: string) => ({ name, ok: false, detail, ...seen });
  const pass = { name, ok: true, ...seen };
  switch (c.kind) {
    case "row_selection": {
      const failure = selectionFailure(c, file.text);
      return failure ? { name, ok: false, ...failure, ...seen } : pass;
    }
    case "file_exists": return pass;
    case "html_element": return hasElement(file.text,c.tag) ? pass : fail("网页缺少有效的 " + c.tag + " 元素");
    case "svg_image": {
      const problem = svgProblem(file.text);
      return problem ? fail(problem) : pass;
    }
    case "csv_header": {
      const header = csvHeader(file.text);
      if (!header.some(Boolean)) return fail("表头为空");
      const missing = c.columns.filter(col => !header.includes(col));
      return missing.length ? fail("缺少列：" + missing.join("、") + "；实际表头：" + header.join(",").slice(0, 200)) : pass;
    }
    // UI P1-5: full-width and half-width forms count as the same text (？ = ?, ： = :).
    case "file_contains": return sameText(file.text).includes(sameText(c.text)) ? pass : fail("未找到该内容");
    case "json_field": {
      const value = parseJson(file.text);
      if (value === undefined) return fail("不是有效的 JSON");
      const actual = field(value, c.field);
      return actual === c.equals ? pass : fail("实际值：" + JSON.stringify(actual ?? null).slice(0, 120));
    }
  }
}

/**
 * Run every check. since is the revision's start (epoch ms); reply is only
 * consulted by reply_contains, which task acceptance never contains.
 */
export async function verify(workspace: string, checks: Check[], since: number, reply?: string, options: VerifyOptions = {}): Promise<Verdict> {
  const results: CheckResult[] = [];
  for (const c of checks) results.push(await one(workspace, c, since, reply, options).catch(() => ({ name: checkName(c), ok: false, detail: "读取失败" })));
  return { verdict: results.length && results.every(r => r.ok) ? "PASSED" : "FAILED", checks: results };
}

/** A sentence-free stable key of a check, used to tell whether an earlier revision already had it. */
export const checkKey = (c: Check) => JSON.stringify(Object.keys(c).sort().map(k => [k, (c as Record<string, unknown>)[k]]));
