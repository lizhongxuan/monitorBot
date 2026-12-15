import { lstat, open, realpath } from "node:fs/promises";
import { join } from "node:path";
import type { Check } from "./spec.ts";
import { safeRelative, within } from "./spec.ts";

// PA-05 independent verifier. It reads the task's workspace on this machine
// and never the sub-Bot's own report. Every file it accepts must be newer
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
    case "test_report": return `测试报告全部通过（${c.path}）`;
    case "exit_code": return `命令退出码为 ${c.expected ?? 0}（${c.path}）`;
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

async function one(workspace: string, c: Check, since: number, reply?: string): Promise<CheckResult> {
  const name = checkName(c);
  if (c.kind === "reply_contains") {
    const ok = typeof reply === "string" && reply.includes(c.text);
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
    case "file_contains": return file.text.includes(c.text) ? { name, ok: true } : fail("未找到该内容");
    case "json_field": {
      const value = parseJson(file.text);
      if (value === undefined) return fail("不是有效的 JSON");
      const actual = field(value, c.field);
      return actual === c.equals ? { name, ok: true } : fail("实际值：" + JSON.stringify(actual ?? null).slice(0, 120));
    }
    case "test_report": {
      const r = parseJson(file.text) as Record<string, unknown> | undefined;
      const passed = Number(r?.numPassedTests), failed = Number(r?.numFailedTests);
      if (!r || !Number.isFinite(passed) || !Number.isFinite(failed)) return fail("不是 vitest/jest JSON 报告");
      const min = c.minPassed ?? 1;
      if (failed > 0 || r.success === false) return fail(`失败 ${failed} 项`);
      return passed >= min ? { name, ok: true, detail: `通过 ${passed} 项` } : fail(`只通过 ${passed} 项，少于 ${min}`);
    }
    case "exit_code": {
      const v = parseJson(file.text);
      const rows = (Array.isArray(v) ? v : [v]) as Record<string, unknown>[];
      const expected = c.expected ?? 0;
      if (!rows.length || !rows.every(r => r && typeof r === "object" && Number.isInteger(r.exitCode)))
        return fail("没有 {command, exitCode} 记录");
      const bad = rows.filter(r => r.exitCode !== expected);
      return bad.length ? fail("退出码 " + bad.map(r => `${String(r.command ?? "?").slice(0, 60)}=${r.exitCode}`).join("，")) : { name, ok: true };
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
