import { createHash } from "node:crypto";
import { safeRelative } from "./spec.ts";

// Only the server can install this check. Never trust a proposed list of winners
// from a planner, a sub-Bot, or a file in the writable workspace.
type Decision = "ignore" | "manual" | "blank" | "group" | "keep" | "other";
export interface SelectionCheck {
  kind: "row_selection";
  path: string;
  source: string;
  rows: { hash: string; decision: Decision }[];
}
export const selectionName = "逐组核对保留行和待核对行";
export const selectionRepair = "先重新读取工作目录里的结果文件，以本次验收读到的内容为准，不能根据上次回复反推。按同一版原始数据和最终规则修正验收指出的行，保留其他正确结果。先排除忽略行和单独核对行，只看各组指定列的缺失。将时间换算为同一时区，再按取值和并列方向重选。写回完整结果，读回核对。";
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const rowHash = (source: string, id: string) => digest(source + "\n" + id);
const marker = /^逐组去重结果[：:]\s*/u;
// Local parsing context only. Never store any raw rows on SelectionCheck.
export function selectionBlock(spec: string) {
  const input = spec.split(/\r?\n/);
  const start = input.findLastIndex(l => marker.test(l.trim()));
  if (start < 0) return;
  const text = input.slice(start).join("\n").trim();
  const lines = text.split("\n").map(l => l.trim()).filter(Boolean);
  const table = lines.slice(1).map(l => l.split("|").map(s => s.trim()));
  const header = table[0] ?? [], n = header.length - 4;
  const split = table.findIndex(row => row[0] === "行标" && row[n + 1] === "序号");
  return {
    text, lines, header, n, rules: split < 2 ? [] : table.slice(1, split),
    data: table[split] ?? [], records: table.slice(split + 1),
  };
}
export type SelectionBlock = NonNullable<ReturnType<typeof selectionBlock>>;
const bad = (error: string) => ({ error });

// Strict absolute ISO instants only. Date.parse alone silently rolls Feb 30 forward.
function instant(value: string): number | null | undefined {
  if (value === "缺" || value === "") return null;
  if (!/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00))$/.test(value)) return;
  const time = Date.parse(value), date = value.slice(0, 10);
  if (Number.isFinite(time) && new Date(date).toISOString().slice(0, 10) === date) return time;
}

interface Entry { index: number; time: number | null; seq: number }
interface Group { col: number; latest: boolean; high: boolean; whole: boolean; count: number; entries: Entry[] }

/** A closed, version-local table contract. No guessing from dates in free text.
 * Key headers must match in both tables; each composite key has one final rule.
 * A marked but incomplete request must be clarified before dispatch. */
export function selectionCheck(spec: string): SelectionCheck | { error: string } | undefined {
  const block = selectionBlock(spec);
  return block && checkBlock(block);
}

export function checkBlock({ lines, header, n, rules, data, records }: SelectionBlock): SelectionCheck | { error: string } {
  const path = safeRelative(lines[0]!.replace(marker, ""));
  if (!path || !/\.json$/i.test(path)) return bad("请明确逐组去重的 JSON 结果在任务目录中的相对路径。");
  if (n < 1 || n > 8 || !rules.length || header.slice(n).join("|") !== "比较列|取值|并列序号|缺失范围"
    || data.slice(1, n + 1).join("|") !== header.slice(0, n).join("|") || data[n + 2] !== "状态"
    || data.length <= n + 3 || [header, data].some(h => h.includes("") || new Set(h).size !== h.length))
    return bad("请核对最终规则表和数据表的分组列、列名与顺序。");
  const groups = new Map<string, Group>();
  for (const row of rules) {
    const key = JSON.stringify(row.slice(0, n)), col = data.indexOf(row[n]!);
    if (groups.has(key) || row.length !== header.length || row.includes("") || col < n + 3
      || !["最新", "最早"].includes(row[n + 1]!) || !["大", "小"].includes(row[n + 2]!)
      || !["单行", "整组"].includes(row[n + 3]!)) return bad("每组需要唯一的最终比较列、取值方向、并列序号方向和缺失范围，请确认有冲突或未定的规则。");
    groups.set(key, { col, latest: row[n + 1] === "最新", high: row[n + 2] === "大", whole: row[n + 3] === "整组", count: 0, entries: [] });
  }
  const source = digest(lines.join("\n")), seen = new Set<string>();
  const rows: SelectionCheck["rows"] = [];
  for (const row of records) {
    const key = JSON.stringify(row.slice(1, n + 1)), group = groups.get(key);
    const [id] = row, seq = row[n + 1]!, state = row[n + 2]!;
    if (!group || row.length !== data.length || !id || seen.has(id) || !/^\d+$/.test(seq) || !Number.isSafeInteger(Number(seq))
      || !["忽略", "单独核对", "有效"].includes(state)) return bad("请确认数据行的分组、唯一行标、数字序号和状态，或补齐最新的两张表。");
    seen.add(id);
    group.count++;
    const index = rows.length;
    rows.push({ hash: rowHash(source, id), decision: state === "忽略" ? "ignore" : state === "单独核对" ? "manual" : "other" });
    if (state !== "有效") continue;
    const time = instant(row[group.col]!);
    if (time === undefined) return bad("比较列中有无法确定时区或日期的时间，请确认后再选行。");
    group.entries.push({ index, seq: Number(seq), time });
  }
  for (const g of groups.values()) {
    if (!g.count) return bad("有分组规则没有对应数据，请确认分组是否一致。");
    const all = g.whole && g.entries.some(r => r.time === null);
    const candidates = [];
    for (const r of g.entries) {
      if (all || r.time === null) rows[r.index]!.decision = all ? "group" : "blank";
      else candidates.push({ ...r, time: r.time });
    }
    candidates.sort((a, b) => (g.latest ? b.time - a.time : a.time - b.time) || (g.high ? b.seq - a.seq : a.seq - b.seq));
    const [first, next] = candidates;
    if (first && next && first.time === next.time && first.seq === next.seq) return bad("有记录的比较时间和序号都相同，还需要一个取舍条件。");
    if (first) rows[first.index]!.decision = "keep";
  }
  return { kind: "row_selection", path, source, rows };
}

const format = "结果须为单个 JSON 对象，keep 和 review 是互不重复的行标字符串数组，ask 为 false。";
/**
 * Flywheel S1 (real base r04): the owner's simple policy says only "输出行标到 result.json"; the main Bot planned its own
 * shape for it (an array), so no draft could pass. The planner is told this exact shape up front (runner rowCheckNote).
 */
export const selectionContract = (path: string) =>
  `服务端会独立核对 ${path}：写成一个 JSON 对象 {"keep":[要保留的行标],"review":[要单独核对的行标],"ask":false}，只有这三个字段；行标照原表写成字符串，keep 和 review 不重复。`;

/** The candidate and the active worker get exactly the same output instructions, without any expected rows. */
export const selectionDelivery = (path: string) =>
  `将行标写入 ${path}，只写一个 JSON 对象，keep 和 review 分别为保留和待核对行标的字符串数组，规则已明确时 ask 为 false。` +
  "忽略行不参与，单独核对行只放入 review。其余行只按本组指定比较列判断缺失，缺失时按本组的单行或整组规则送核对。正常参与比较但未胜出的行两个列表都不放。";

/**
 * Flywheel S1 (real base, r04): the main Bot's own check.mjs expected result.json to be an array while the server's
 * row check needs {keep, review, ask}; no file could pass both, so every rework failed one of them. When the server
 * judges a file's rows, the plan's own checks may still ask that it exists or that ask is false, but not judge its
 * shape or contents or read it in a script. These are the plan's problems, sent back to the main Bot as a correction.
 * Flywheel S8 (real base r14b): "result.json 含 K1、K5" guessed at the contents; both were tie losers a right answer
 * leaves out, so a correct result was withheld. The server judges every row, so no plan check guesses at them.
 */
type PlanCheck = { kind: string; path?: string; field?: string; equals?: unknown; text?: unknown; columns?: unknown };
export const ASK_CHECK = (path: string) => JSON.stringify({ kind: "json_field", path, field: "ask", equals: false });
export function selectionClashes(plan: { checks: PlanCheck[]; files?: { name: string; content: string }[] }, path: string, spec = ""): string[] {
  const shape = `${path} 由服务端按 {"keep":[...],"review":[...],"ask":false} 独立核对`;
  // A check that agrees with that shape (ask is false) is harmless and kept.
  const agrees = (c: PlanCheck) => ["file_exists", "row_selection"].includes(c.kind)
    || (c.kind === "json_field" && c.field === "ask" && c.equals === false);
  // Flywheel S9 (real base r10, r11, r12c): checks that the sub-Bot copied the request into a side file (a pasted
  // line, the pasted header as CSV columns, the owner's change words) prove nothing about the rows, and two of them on
  // one input.csv could not both pass, so a right result was withheld. Only a copy of 6 or more characters counts.
  const copied = (c: PlanCheck) => c.path !== path && (
    (c.kind === "file_contains" && typeof c.text === "string" && c.text.trim().length >= 6 && spec.includes(c.text.trim()))
    || (c.kind === "csv_header" && Array.isArray(c.columns) && c.columns.length > 1 && [c.columns.join("|"), c.columns.join("\t")].some(h => spec.includes(h))));
  const out: string[] = [];
  for (const [i, c] of plan.checks.entries()) {
    if (c.path === path && !agrees(c)) out.push(`acceptance.checks[${i}]: ${shape}，每一行都由服务端判，不要再用 ${c.kind} 检查或猜它的内容（可以删掉这条；要一项内容检查就写 ${ASK_CHECK(path)}）`);
    else if (copied(c)) out.push(`acceptance.checks[${i}]: 这条只看子 Bot 有没有把需求原文抄进 ${c.path}，证明不了选行对不对（${shape}），请删掉，也别在 brief 里要求抄`);
  }
  const name = path.split("/").at(-1)!;
  for (const f of plan.files ?? [])
    if (f.content.includes(name)) out.push(`acceptance.files（${f.name}）读了 ${path}：${shape}，检查脚本里不要再读它（这条检查可以删掉），brief 里也照这个格式交代`);
  return out;
}
export type SelectionIssue = "output" | "ignore" | "review" | "keep";
export interface SelectionFailure {
  detail: string;
  // Bounded, independent of display text and free of values from the owner's table.
  selection: { failed: SelectionIssue[]; firstRow?: number };
}
const invalidOutput = (detail: string): SelectionFailure => ({ detail, selection: { failed: ["output"] } });

export function selectionFailure(check: SelectionCheck, text: string): SelectionFailure | undefined {
  // Three flat properties, no duplicate keys, hidden extra fields or nested objects.
  let obj;
  try { obj = JSON.parse(text); } catch { return invalidOutput(format); }
  if (!obj || obj.ask !== false || !Array.isArray(obj.keep) || !Array.isArray(obj.review)
    || Object.keys(obj).length !== 3 || (text.match(/"(?:[^"\\]|\\.)*"\s*:/g) ?? []).length !== 3) return invalidOutput(format);
  const actual = new Map<string, string>();
  for (const list of ["keep", "review"]) {
    for (const id of obj[list]) {
      if (typeof id !== "string" || !id || actual.size >= check.rows.length) return invalidOutput(format);
      const hash = rowHash(check.source, id);
      if (actual.has(hash)) return invalidOutput("行标重复或同时出现在两份名单中。");
      actual.set(hash, list);
    }
  }
  const errors: string[] = [];
  const failed = new Set<SelectionIssue>();
  let count = 0, firstRow: number | undefined;
  for (const [i, r] of check.rows.entries()) {
    const got = actual.get(r.hash);
    actual.delete(r.hash);
    const need = ["manual", "blank", "group"].includes(r.decision) ? "review" : r.decision === "keep" ? "keep" : undefined;
    if (got === need) continue;
    count++;
    firstRow ??= i + 1;
    failed.add(r.decision === "ignore" ? "ignore" : need === "review" || got === "review" ? "review" : "keep");
    const reason = r.decision === "ignore" ? "应忽略" : r.decision === "manual" ? "独立核对遗漏"
      : r.decision === "group" ? "整组核对遗漏" : r.decision === "blank" ? "比较列缺失应核对"
      : got === "review" ? "误送核对" : got === "keep" ? "错选" : "漏选";
    if (errors.length < 12) {
      // A correction is relative to the bytes checked, which can differ from the previous chat reply.
      const action = need ? (got ? `从 ${got} 移到 ${need}` : `加入 ${need}`) : `从 ${got} 移除`;
      errors.push(`第${i + 1}行${reason}（${action}）`);
    }
  }
  if (count > errors.length) errors.push(`另有 ${count - errors.length} 行未列出`);
  if (actual.size) {
    failed.add("ignore");
    errors.push("含原表没有的行标");
  }
  if (errors.length) return {
    detail: "从数据表首条记录算起，" + errors.join("，") + "。请按组复核。",
    selection: { failed: [...failed], ...(firstRow ? { firstRow } : {}) },
  };
}

export function selectionProblem(check: SelectionCheck, text: string): string | undefined {
  return selectionFailure(check, text)?.detail;
}
