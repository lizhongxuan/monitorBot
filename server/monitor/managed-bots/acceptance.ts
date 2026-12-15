import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runSandboxed, sandboxDir, type SandboxRun } from "../sandbox.ts";
import type { Check } from "./spec.ts";
import { safeRelative, within } from "./spec.ts";

// PA-05 independent verifier. It reads the task's workspace on this machine
// and never the sub-Bot's own report. P0-3: test and exit-code checks run the
// command frozen in the criteria, in the workspace, inside the sandbox; the
// run is logged where no sandboxed process can write. Every file it accepts must be newer
// than the revision it verifies, so a result left by an older revision cannot
// pass the new one's checks.

export interface CheckResult { name: string; ok: boolean; detail?: string }
export interface Verdict { verdict: "PASSED" | "FAILED"; checks: CheckResult[] }

const MAX_BYTES = 5 * 1024 * 1024;
// File systems with coarse timestamps can round a fresh write down.
const CLOCK_SLACK_MS = 2_000;

export function checkName(c: Check): string {
  switch (c.kind) {
    case "file_exists": return `文件存在 ${c.path}`;
    case "csv_header": return `CSV 表头含 ${c.columns.join("、")}（${c.path}）`;
    case "file_contains": return `${c.path} 含“${c.text}”`;
    case "json_field": return `${c.path} 的 ${c.field} = ${JSON.stringify(c.equals)}`;
    case "test_report": return `测试全部通过（${(c.command ?? [c.path ?? "?"]).join(" ").slice(0, 80)}）`;
    case "exit_code": return `${(c.command ?? [c.path ?? "?"]).join(" ").slice(0, 80)} 退出码为 ${c.expected ?? 0}`;
    case "reply_contains": return `试跑回复含“${c.text}”`;
  }
}

/** Read one regular file inside the workspace, refusing symlinks out of it and oversized files. */
async function readInside(workspace: string, path: string, since: number): Promise<{ text: string } | { error: string }> {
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
  if (info.mtimeMs + CLOCK_SLACK_MS < since) return { error: "产物早于本版本需求，是旧结果" };
  const handle = await open(real, "r");
  try { return { text: (await handle.readFile()).toString("utf8") }; } finally { await handle.close(); }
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
export function nodeTestSummary(stdout: string): { passed: number; failed: number } | undefined {
  const last = (key: string) => [...stdout.matchAll(new RegExp(`^(?:ℹ|#) ${key} (\\d+)\\s*$`, "gm"))].at(-1)?.[1];
  const passed = last("pass"), failed = last("fail");
  return passed !== undefined && failed !== undefined ? { passed: Number(passed), failed: Number(failed) } : undefined;
}

async function runCheck(workspace: string, c: Extract<Check, { kind: "test_report" | "exit_code" }>, name: string): Promise<CheckResult> {
  const fail = (detail: string) => ({ name, ok: false, detail });
  if (!c.command?.length) return fail("旧格式检查只读子 Bot 自己写的结果文件，不再采信");
  let root: string;
  try { root = await realpath(workspace); } catch { return fail("工作区不存在"); }
  const run = await runSandboxed(root, c.command, { timeoutMs: c.timeoutMs ?? 300_000 }).catch(e => ({ unavailable: "无法启动命令：" + String(e).slice(0, 120) }));
  if ("unavailable" in run) return fail(run.unavailable + "，未运行，不能判定通过");
  const dir = join(sandboxDir(), "checks");
  const log = join(dir, `${Date.now()}-${randomUUID()}.json`);
  await mkdir(dir, { recursive: true, mode: 0o700 }).then(() => writeFile(log, JSON.stringify({ workspace: root, command: c.command,
    sandboxed: run.sandboxed, exitCode: run.exitCode, timedOut: run.timedOut, stdout: run.stdout.slice(-200_000), stderr: run.stderr.slice(-50_000) }), { mode: 0o600 }))
    .catch(() => undefined);
  const result = judge(c, name, run);
  // R5 line H: a run without the sandbox is named in the evidence the workbench shows.
  return run.sandboxed ? result : { ...result, detail: UNISOLATED + (result.detail ? "；" + result.detail : "") };
}

export const UNISOLATED = "未隔离运行（没有可用沙箱，按 MONITOR_SANDBOX_FALLBACK=unisolated 直接在任务目录运行）";

function judge(c: Extract<Check, { kind: "test_report" | "exit_code" }>, name: string, run: SandboxRun): CheckResult {
  const fail = (detail: string) => ({ name, ok: false, detail });
  if (run.timedOut) return fail("命令超时，已终止");
  if (c.kind === "exit_code") {
    const expected = c.expected ?? 0;
    const tail = run.stderr.trim().slice(-160);
    return run.exitCode === expected ? { name, ok: true, detail: `退出码 ${run.exitCode}` } : fail(`退出码 ${run.exitCode}，应为 ${expected}${tail ? "；" + tail : ""}`);
  }
  const json = reportFrom(run.stdout);
  const node = json ? undefined : nodeTestSummary(run.stdout);
  const r: Record<string, unknown> | undefined = json ?? (node && { numPassedTests: node.passed, numFailedTests: node.failed });
  const passed = Number(r?.numPassedTests), failed = Number(r?.numFailedTests);
  if (!r || !Number.isFinite(passed) || !Number.isFinite(failed)) return fail(`没有输出 vitest/jest JSON 报告或 node --test 汇总（退出码 ${run.exitCode}）`);
  const min = c.minPassed ?? 1;
  if (run.exitCode !== 0 || failed > 0 || r.success === false) return fail(`失败 ${failed} 项，退出码 ${run.exitCode}`);
  return passed >= min ? { name, ok: true, detail: `通过 ${passed} 项` } : fail(`只通过 ${passed} 项，少于 ${min}`);
}

async function one(workspace: string, c: Check, since: number, reply?: string): Promise<CheckResult> {
  const name = checkName(c);
  if (c.kind === "test_report" || c.kind === "exit_code") return runCheck(workspace, c, name);
  if (c.kind === "reply_contains") {
    const ok = typeof reply === "string" && sameText(reply).includes(sameText(c.text));
    return { name, ok, ...(ok ? {} : { detail: reply === undefined ? "没有试跑回复" : "回复里没有该内容" }) };
  }
  const file = await readInside(workspace, c.path, since);
  if ("error" in file) return { name, ok: false, detail: file.error };
  const fail = (detail: string) => ({ name, ok: false, detail });
  switch (c.kind) {
    case "file_exists": return { name, ok: true };
    case "csv_header": {
      const header = csvHeader(file.text);
      if (!header.some(Boolean)) return fail("表头为空");
      const missing = c.columns.filter(col => !header.includes(col));
      return missing.length ? fail("缺少列：" + missing.join("、") + "；实际表头：" + header.join(",").slice(0, 200)) : { name, ok: true };
    }
    // UI P1-5: full-width and half-width forms count as the same text (？ = ?, ： = :).
    case "file_contains": return sameText(file.text).includes(sameText(c.text)) ? { name, ok: true } : fail("未找到该内容");
    case "json_field": {
      const value = parseJson(file.text);
      if (value === undefined) return fail("不是有效的 JSON");
      const actual = field(value, c.field);
      return actual === c.equals ? { name, ok: true } : fail("实际值：" + JSON.stringify(actual ?? null).slice(0, 120));
    }
  }
}

/**
 * Run every check. since is the revision's start (epoch ms); reply is only
 * consulted by reply_contains, which task acceptance never contains.
 */
export async function verify(workspace: string, checks: Check[], since: number, reply?: string): Promise<Verdict> {
  const results: CheckResult[] = [];
  for (const c of checks) results.push(await one(workspace, c, since, reply).catch(() => ({ name: checkName(c), ok: false, detail: "读取失败" })));
  return { verdict: results.length && results.every(r => r.ok) ? "PASSED" : "FAILED", checks: results };
}
