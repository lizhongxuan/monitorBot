import { createHash, randomUUID } from "node:crypto";

import { tellNotice } from "../notice-reminders.ts";
import { appendAudit } from "../store/repositories.ts";
import type { StoreTransaction } from "../store/types.ts";
import { checkName, INPUTS_CHANGED, type CheckResult } from "./acceptance.ts";
import { effectiveSelection } from "./selection-input.ts";
import type { Check } from "./spec.ts";

// D6 改进档案 (roles plan), redone for 数据飞轮第四版 §5.4 and 8.3 step 2. Lessons belong to a capability, not to one
// sub-Bot, so a sub-Bot built again still has them. They live in monitor_improvement_records (063, 071, 087) and are
// never deleted: the owner or moni marks one invalid (作废), and one whose item did not fail again in 30 tasks of its
// capability that could check it is retired.
// - P0-02: a rework letter is only for its own task, revision and round (runner.reworkNote). It is never stored as a
//   lesson. What a failed acceptance leaves is its failed check items, read from the committed acceptance result.
// - What a later task carries is a reviewed check template (TEMPLATES, each with a passing and a failing example),
//   filled from that task's own requirement. Free text (moni's notes, rows from before 087) is shown, never carried.
// - P0-03: every write (the server after a failed acceptance, moni's tools) goes through recordHit: a fact is inserted
//   first under a unique key; only an inserted fact counts, in the same transaction; no write clears 作废.
// - P1-02: the clean-task count for retiring is per check item (retireCount).
// D7 评价账 is the view monitor_bot_scorecard (071), four numbers by capability.

export const LESSONS_CARRIED = 5;
export const LESSONS_CHARS = 600;
export const RETIRE_AFTER = 30;

const owner = (tx: StoreTransaction) => [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId];
const scoped = "organization_id=$1 AND project_id=$2 AND user_id=$3";
const clip = (s: string, n: number) => { const c = [...s.trim()]; return c.length > n ? c.slice(0, n - 1).join("") + "…" : c.join(""); };
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const CAPABILITY = /^[a-z0-9][a-z0-9-]{1,39}$/;

// 8.3 step 2 / P1-06: MONITOR_LEARNING=0 stops every lesson write, carry and retirement; acceptance and rework go on.
// loadConfig reads the flag once (config.ts learningFlag, only 0 or 1) into AppConfig.learning; every function below
// that writes, carries or retires takes it as `learning` from its caller (task-runner, runner via ManagedDeps, the
// tool gateway via GatewayEnv, the routed controls via ConcurrentMessages). Nothing here reads the environment.

/** The rework note used when the main Bot gave no usable answer (runner.improve). */
export const FALLBACK_NOTE = "请对照验收证据逐项修正。";

// ----- semantic check items -----

export const CHECK_KEY_VERSION = 1;
const item = (name: string) => `v${CHECK_KEY_VERSION}:${name}`;
export const ITEMS = {
  selectionKeep: item("row_selection.keep"),
  selectionReview: item("row_selection.review"),
  selectionIgnore: item("row_selection.ignore"),
  selectionOutput: item("row_selection.output"),
  tokens: item("limit.tokens"),
  inputsChanged: item("integrity.inputs_changed"),
} as const;
const LABELS: Record<string, string> = {
  [ITEMS.selectionKeep]: "选错了保留行（比较列或取值方向没用对）",
  [ITEMS.selectionReview]: "该送去核对的行没送",
  [ITEMS.selectionIgnore]: "该忽略的行没忽略",
  [ITEMS.selectionOutput]: "选行结果文件不对",
  [item("svg_image")]: "图片缺少有效画布或图形",
  [item("html_element")]: "网页缺少要求的元素",
  [item("csv_header")]: "CSV 表头和需求不一致",
  [item("file_exists")]: "要求的文件没有生成",
  [item("file_contains")]: "文件里缺少要求的内容",
  [item("json_field")]: "JSON 字段的值不对",
  [item("test_report")]: "测试没有全部通过",
  [item("exit_code")]: "检查命令没有成功退出",
  [item("reply_contains")]: "回复里缺少要求的内容",
  [ITEMS.tokens]: "用量超过上限",
  [ITEMS.inputsChanged]: "改动了已冻结的测试或配置",
};
/** What an item means, in words for the sub-Bot page. Never names a task's path or value. */
export const itemLabel = (key: string) => LABELS[key] ?? "验收没通过";

// Results frozen before structured failure categories were added only carry a capped Chinese detail.
const SELECTION_LIST = /^从数据表首条记录算起，/;
const SELECTION_REASONS = [
  ["keep", ITEMS.selectionKeep, /错选|漏选/],
  ["review", ITEMS.selectionReview, /独立核对遗漏|整组核对遗漏|比较列缺失应核对|误送核对/],
  ["ignore", ITEMS.selectionIgnore, /应忽略|含原表没有的行标/],
] as const;

/**
 * Pure: the semantic items an acceptance judged, true when clean. Results are matched to the frozen checks by the
 * verifier's own name for each check (checkName); a check with no result says nothing, so its items are left out.
 */
export function checkItems(checks: readonly Check[], results: readonly CheckResult[]): Map<string, boolean> {
  const out = new Map<string, boolean>();
  const put = (k: string, ok: boolean) => out.set(k, (out.get(k) ?? true) && ok);
  for (const r of results) {
    if (r.name === INPUTS_CHANGED) put(ITEMS.inputsChanged, r.ok);
    else if (r.name.startsWith("Token 用量不超过")) put(ITEMS.tokens, r.ok);
  }
  // Distinct commands can have the same (display-truncated) name. Never hide a later failure behind the first result.
  const remaining = [...results];
  for (const c of checks) {
    const index = remaining.findIndex(x => x.name === checkName(c));
    if (index === -1) continue;
    const r = remaining.splice(index, 1)[0]!;
    if (c.kind !== "row_selection") { put(item(c.kind), r.ok); continue; }
    if (r.ok || r.selection) {
      const failed = r.selection?.failed ?? [];
      const readable = !failed.includes("output");
      put(ITEMS.selectionOutput, readable);
      if (readable) for (const [category, key] of SELECTION_REASONS) put(key, !failed.includes(category));
      continue;
    }
    const detail = r.detail ?? "";
    if (!SELECTION_LIST.test(detail)) { put(ITEMS.selectionOutput, false); continue; }
    // The file was read and every row compared: what is not listed was right, unless the list was cut at 12 rows.
    const listed = (detail.match(/第\d+行/g) ?? []).length;
    put(ITEMS.selectionOutput, true);
    for (const [, k, words] of SELECTION_REASONS) {
      if (words.test(detail)) put(k, false);
      else if (listed < 12) put(k, true);
    }
  }
  return out;
}
export const failedItems = (checks: readonly Check[], results: readonly CheckResult[]) =>
  [...checkItems(checks, results)].filter(([, ok]) => !ok).map(([k]) => k);

// ----- reviewed check templates (the only thing a later task carries) -----

/** What the current revision's own requirement says, as far as a template needs it. */
export interface RequirementFacts {
  /** Dedupe by group: the comparison columns the requirement names, or null when it asks for a dedupe without one. */
  dedup?: { columns: string[] | null };
  csvHeader?: true;
  jsonField?: true;
  exitCode?: true;
  fileExists?: true;
  fileContains?: true;
  svgImage?: true;
  htmlElement?: true;
  testReport?: true;
}

function ruleColumns(spec: string): string[] | null {
  const current = effectiveSelection(spec);
  if (current?.block) {
    const { header, n, rules } = current.block;
    if (n < 1 || header.slice(n).join("|") !== "比较列|取值|并列序号|缺失范围") return null;
    const cols = [...new Set(rules.map(r => r[n] ?? "").filter(Boolean))];
    return cols.length ? cols : null;
  }
  // R2c (r17b): read as the row check reads it (a hand-over's own last line, then its changes), not the first line.
  const field = current?.simple?.terms.field.trim();
  return field ? [field] : null;
}

/** Pure: the facts the templates read, from the revision's requirement and its frozen checks only. */
export function requirementFacts(spec: string, checks: readonly Check[]): RequirementFacts {
  const facts: RequirementFacts = {};
  if (checks.some(c => c.kind === "row_selection")) facts.dedup = { columns: ruleColumns(spec) };
  // A mention of a past or negated request is not an instruction. Only the frozen contract selects a method.
  if (checks.some(c => c.kind === "file_exists")) facts.fileExists = true;
  if (checks.some(c => c.kind === "file_contains")) facts.fileContains = true;
  if (checks.some(c => c.kind === "svg_image")) facts.svgImage = true;
  if (checks.some(c => c.kind === "html_element")) facts.htmlElement = true;
  if (checks.some(c => c.kind === "test_report")) facts.testReport = true;
  if (checks.some(c => c.kind === "csv_header")) facts.csvHeader = true;
  if (checks.some(c => c.kind === "json_field")) facts.jsonField = true;
  if (checks.some(c => c.kind === "exit_code")) facts.exitCode = true;
  return facts;
}

export interface TemplateLine { mode: "filled" | "ask"; text: string }
export interface LessonTemplate {
  id: string;
  version: number;
  /** The check item whose failure makes this template worth carrying. */
  item: string;
  fill(facts: RequirementFacts): TemplateLine | undefined;
  /** A requirement and two outputs: the template's self-check passes the first and fails the second (lessons-guard.test.ts). */
  examples: { spec: string; checks: Check[]; pass: string; fail: string; file: string; missing?: true };
}

const rowExamples = {
  spec: "逐组去重结果：out.json\n客户|比较列|取值|并列序号|缺失范围\n甲|下单时间|最新|大|单行\n" +
    "行标|客户|序号|状态|下单时间\nr1|甲|1|有效|2026-01-01T00:00:00Z\nr2|甲|2|单独核对|缺\nr3|甲|3|忽略|缺",
  checks: [], file: "out.json", pass: JSON.stringify({ keep: ["r1"], review: ["r2"], ask: false }),
};

export const TEMPLATES: readonly LessonTemplate[] = [{
  id: "dedup.selection_key", version: 2, item: ITEMS.selectionKeep,
  fill: f => !f.dedup ? undefined : f.dedup.columns
    ? { mode: "filled", text: `去重选行前，核对这次需求给的比较列「${f.dedup.columns.join("、")}」和取值方向。交付前用读取工具重新打开实际输出，选取两列先后相反或并列的两行，按本版规则复核保留结果。` }
    : { mode: "ask", text: "这次要去重：按需求里指定的列判断保留哪一条；需求没写清按哪一列时先停下说明缺这一项，不要猜，也不要沿用以前任务的列。" },
  // 甲 has two rows whose 更新时间 and 下单时间 point at different winners: only the requirement's own column passes.
  examples: {
    spec: "按客户分组，按下单时间取最新一行，时间相同取序号大，缺失单行核对。输出行标到 out.json。\n行标|客户|序号|下单时间|更新时间\n" +
      "r1|甲|1|2026-01-02T00:00:00Z|2026-01-01T00:00:00Z\nr2|甲|2|2026-01-01T00:00:00Z|2026-01-03T00:00:00Z",
    checks: [], file: "out.json",
    pass: JSON.stringify({ keep: ["r1"], review: [], ask: false }), fail: JSON.stringify({ keep: ["r2"], review: [], ask: false }),
  },
}, {
  id: "dedup.review", version: 1, item: ITEMS.selectionReview,
  fill: f => f.dedup ? { mode: "filled", text: "按本版要求区分单独核对、整组核对和比较列缺失，逐组复核待核对列表，避免混入已保留的行。" } : undefined,
  examples: { ...rowExamples, fail: JSON.stringify({ keep: ["r1"], review: [], ask: false }) },
}, {
  id: "dedup.exclusions", version: 1, item: ITEMS.selectionIgnore,
  fill: f => f.dedup ? { mode: "filled", text: "先排除标为忽略的记录，再核对输出的每个行标均来自本次原表，不能把忽略行送去核对。" } : undefined,
  examples: { ...rowExamples, fail: JSON.stringify({ keep: ["r1","r3"], review: ["r2"], ask: false }) },
}, {
  id: "dedup.output", version: 1, item: ITEMS.selectionOutput,
  fill: f => f.dedup ? { mode: "filled", text: "交付前重新读取实际结果，检查它是单一 JSON 对象，keep 与 review 中行标均为不重复的字符串，ask 为 false。" } : undefined,
  examples: { ...rowExamples, fail: JSON.stringify({ keep: ["r1"], review: ["r1","r2"], ask: false }) },
}, {
  id: "file.location", version: 1, item: item("file_exists"),
  fill: f => f.fileExists ? { mode: "filled", text: "交付前从本次工作目录按约定的相对路径逐一打开成品，确认文件可读且确为本次生成。缺失时补齐，不能用文件名或完成声明代替成品。" } : undefined,
  examples: { spec: "生成报告。", checks: [{ kind: "file_exists", path: "report.md" }],
    file: "report.md", pass: "报告正文", fail: "", missing: true },
}, {
  id: "file.content", version: 1, item: item("file_contains"),
  fill: f => f.fileContains ? { mode: "filled", text: "重新打开本次产物，逐项核对当前要求中必须出现的内容及其含义，不能只在回复里写出这些内容。" } : undefined,
  examples: { spec: "报告里标出待核对项。", checks: [{ kind: "file_contains", path: "report.md", text: "待核对" }],
    file: "report.md", pass: "待核对：数量缺失", fail: "未完成" },
}, {
  id: "image.canvas", version: 1, item: item("svg_image"),
  fill: f => f.svgImage ? { mode: "filled", text: "交付前核对 SVG 的画布尺寸、viewBox 和有效图形，不能拿空白画布或注释代替图形。" } : undefined,
  examples: { spec: "画一个圆。", checks: [{ kind: "svg_image", path: "circle.svg" }], file: "circle.svg",
    pass: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><circle cx="50" cy="50" r="45"/></svg>', fail: '<svg viewBox="0 0 100 100"></svg>' },
}, {
  id: "html.element", version: 1, item: item("html_element"),
  fill: f => f.htmlElement ? { mode: "filled", text: "重新核对本次页面源码中的目标元素及其用途，注释、示例字符串和转义文本不算实际元素。" } : undefined,
  examples: { spec: "生成带表格的网页。", checks: [{ kind: "html_element", path: "page.html", tag: "table" }], file: "page.html",
    pass: "<table><tr><td>1</td></tr></table>", fail: "<!-- <table></table> -->" },
}, {
  id: "tests.result", version: 1, item: item("test_report"),
  fill: f => f.testReport ? { mode: "filled", text: "按冻结的测试检查失败项和实际通过数。修正实现，不能改测试、跳过用例或自行编写通过报告。" } : undefined,
  examples: { spec: "测试应通过。", checks: [{ kind: "test_report", command: ["node", "tests.cjs"] }], file: "tests.cjs",
    pass: 'console.log(JSON.stringify({numPassedTests:1,numFailedTests:0}))', fail: 'console.log(JSON.stringify({numPassedTests:0,numFailedTests:1}))' },
}, {
  id: "csv.header", version: 1, item: item("csv_header"),
  fill: f => f.csvHeader ? { mode: "filled", text: "交付前逐列对照这次需求核对 CSV 表头（列名和顺序）。" } : undefined,
  examples: { spec: "导出订单，表头为 订单号、金额。", checks: [{ kind: "csv_header", path: "out.csv", columns: ["订单号", "金额"] }],
    file: "out.csv", pass: "订单号,金额\nA1,10\n", fail: "订单号,更新时间\nA1,2026-01-01\n" },
}, {
  id: "json.value", version: 1, item: item("json_field"),
  fill: f => f.jsonField ? { mode: "filled", text: "交付前重新读取实际生成的 JSON，按本次要求逐项核对字段路径、类型和值。涉及外部变更时，另核对真实回执。" } : undefined,
  examples: { spec: "生成 out.json，count 为数值 3。", checks: [{ kind: "json_field", path: "out.json", field: "count", equals: 3 }],
    file: "out.json", pass: '{"count":3}', fail: '{"count":"3"}' },
}, {
  id: "command.inputs", version: 1, item: item("exit_code"),
  fill: f => f.exitCode ? { mode: "filled", text: "先核对本次检查需要的入口文件、输入和授权。发现缺少权限或用量不足时，保留进度并说明阻碍。不要改验收脚本或用本地样例代替真实结果。" } : undefined,
  examples: { spec: "检查程序正常退出。", checks: [{ kind: "exit_code", command: ["node", "check.mjs"], expected: 0 }],
    file: "check.mjs", pass: "process.exit(0)", fail: "process.exit(1)" },
}];
const templateFor = (key: string | null) => TEMPLATES.find(t => t.item === key);

/** P1-01: one lesson in a brief, without its text. clipped is always false: a line that does not fit is not sent. */
export interface CarriedLesson { id: string; version: number; stateVersion: number; template: string; templateVersion: number;
  mode: TemplateLine["mode"]; chars: number; clipped: false }
export interface SkippedLesson { id: string; version: number; reason: "not_applicable" | "same_template" | "over_count" | "over_chars" }
export interface LessonManifest { version: 1; preferences?:{id:string;updatedAt:string}[]; policyVersion?: string; accessVersion?: string; learning: boolean; carried: CarriedLesson[]; skipped: SkippedLesson[] }
export interface LessonBrief { lines: string[]; manifest: LessonManifest }
export const NO_LESSONS = (learning: boolean): LessonBrief => ({ lines: [], manifest: { version: 1, learning, carried: [], skipped: [] } });

interface LiveRow { id: string; check_key: string; content_version: number; state_version: number }

/** Pure: the lines for a brief, each whole or not at all, at most LESSONS_CARRIED lines and LESSONS_CHARS characters. */
export function fitTemplates(rows: readonly LiveRow[], facts: RequirementFacts): LessonBrief {
  const brief = NO_LESSONS(true);
  const used = new Set<string>();
  let left = LESSONS_CHARS;
  for (const r of rows) {
    const t = templateFor(r.check_key);
    const line = t?.fill(facts);
    const skip = (reason: SkippedLesson["reason"]) => brief.manifest.skipped.push({ id: r.id, version: r.content_version, reason });
    if (!t || !line) { skip("not_applicable"); continue; }
    if (used.has(t.id)) { skip("same_template"); continue; }
    if (brief.lines.length >= LESSONS_CARRIED) { skip("over_count"); continue; }
    const chars = [...line.text].length;
    if (chars + 3 > left) { skip("over_chars"); continue; } // "- " and the line break
    used.add(t.id);
    left -= chars + 3;
    brief.lines.push(line.text);
    brief.manifest.carried.push({ id: r.id, version: r.content_version, stateVersion: r.state_version, template: t.id, templateVersion: t.version,
      mode: line.mode, chars, clipped: false });
  }
  return brief;
}

/**
 * What a new task of the capability carries (P0-02, P1-01): the reviewed templates of its live lessons, filled from
 * this task's own requirement and checks, most repeated first. Free text and rows without a check item never go.
 */
export async function lessonBrief(tx: StoreTransaction, capability: string, current: { spec: string; checks: readonly Check[] }, learning: boolean): Promise<LessonBrief> {
  if (!learning) return NO_LESSONS(false);
  const items = TEMPLATES.map(t => t.item);
  const rows = (await tx.query<LiveRow>(`SELECT id,check_key,content_version,state_version FROM monitor_improvement_records WHERE ${scoped}
    AND capability=$4 AND check_key=ANY($5::text[]) AND origin='acceptance' AND invalidated_at IS NULL AND retired_at IS NULL
    ORDER BY hits DESC,last_hit_at DESC,id LIMIT 50`, [...owner(tx), capability, items])).rows;
  return fitTemplates(rows, requirementFacts(current.spec, current.checks));
}

/** Before a brief is sent (5.4): true when a lesson in it was invalidated, retired or changed since it was assembled. */
export async function manifestStale(tx: StoreTransaction, manifest: LessonManifest): Promise<boolean> {
  if (manifest.preferences?.length) {
    const rows=(await tx.query<{id:string;updated_at:Date}>(`SELECT id,updated_at FROM monitor_preferences
      WHERE ${scoped} AND id=ANY($4::uuid[]) AND status='active' AND confirmed AND NOT sensitive AND "use"='交付'
        AND (expires_at IS NULL OR expires_at>clock_timestamp())`,[...owner(tx),manifest.preferences.map(r=>r.id)])).rows;
    if (manifest.preferences.some(ref=>!rows.some(r=>r.id===ref.id && r.updated_at.toISOString()===ref.updatedAt))) return true;
  }
  if (!manifest.carried.length) return false;
  const now = (await tx.query<{ id: string; content_version: number; state_version: number; live: boolean }>(`SELECT id,content_version,state_version,
      invalidated_at IS NULL AND retired_at IS NULL AS live FROM monitor_improvement_records WHERE ${scoped} AND id=ANY($4::uuid[])`,
    [...owner(tx), manifest.carried.map(c => c.id)])).rows;
  return manifest.carried.some(c => { const r = now.find(x => x.id === c.id); return !r || !r.live || r.content_version !== c.version || r.state_version !== c.stateVersion; });
}

// ----- writes: one state machine for every path (P0-03) -----

export interface LessonHit { id: string; hits: number; counted: boolean; invalidated: boolean; conflict?: true }

interface Hit {
  capability: string; taskId: string; revision: number | null; attempt: number | null; operationId: string | null;
  factKey: string; sourceKind: "acceptance" | "tool"; acceptanceResultId: string | null; checkKey: string | null; contentDigest: string;
  record: { origin: "acceptance"; checkKey: string } | { origin: "tool"; lesson: string; severity: "low" | "medium" | "high" };
  by: string;
}

/**
 * The one write: find or make the lesson, insert the fact under its unique key, count only an inserted fact (same
 * transaction). A fact already there (a replayed job, the same tool call again, A then B then A) changes nothing; one
 * that says something else is audited as a conflict and never written over. 作废 is never cleared here: only the
 * owner's 撤回 / 恢复 (revoke.ts) brings a lesson back. A retired lesson whose item failed again comes back.
 */
async function recordHit(tx: StoreTransaction, h: Hit): Promise<LessonHit> {
  const rec = h.record;
  const identity = rec.origin === "acceptance" ? { column: "check_key", value: rec.checkKey, digest: "k:" + sha(rec.checkKey) }
    : { column: "lesson_digest", value: sha(rec.lesson.replace(/\s+/g, "").toLowerCase()), digest: "" };
  if (!identity.digest) identity.digest = identity.value;
  const find = async () => (await tx.query<{ id: string; hits: number; invalidated: boolean }>(`SELECT id,hits,invalidated_at IS NOT NULL AS invalidated
    FROM monitor_improvement_records WHERE ${scoped} AND capability=$4 AND ${identity.column}=$5 FOR UPDATE`, [...owner(tx), h.capability, identity.value])).rows[0];
  const replay = async (): Promise<LessonHit | undefined> => {
    const prior = (await tx.query<{ content_digest: string; record_id: string }>(`SELECT content_digest,record_id FROM monitor_lesson_hits
      WHERE ${scoped} AND capability=$4 AND fact_key=$5`, [...owner(tx), h.capability, h.factKey])).rows[0];
    if (!prior) return;
    const was = (await tx.query<{ id: string; hits: number; invalidated: boolean }>(`SELECT id,hits,invalidated_at IS NOT NULL AS invalidated
      FROM monitor_improvement_records WHERE ${scoped} AND id=$4`, [...owner(tx), prior.record_id])).rows[0]!;
    if (prior.content_digest === h.contentDigest) return { ...was, counted: false };
    await appendAudit(tx, { action: "improvement.hit.conflict", objectType: "capability", objectId: h.capability, outcome: "FAILED",
      details: { recordId: prior.record_id, factKey: h.factKey, by: h.by } });
    return { ...was, counted: false, conflict: true };
  };
  // The same fact again (a replayed job or tool call) changes nothing, whatever lesson its words would name now.
  const seen = await replay();
  if (seen) return seen;
  let row = await find();
  let created = false;
  if (!row) {
    const lesson = rec.origin === "acceptance" ? `没通过：${itemLabel(rec.checkKey)}` : rec.lesson;
    const made = (await tx.query<{ id: string }>(`INSERT INTO monitor_improvement_records
        (id,organization_id,project_id,user_id,capability,lesson,lesson_digest,severity,source_task_id,attempt,check_key,origin)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT DO NOTHING RETURNING id`,
      [randomUUID(), ...owner(tx), h.capability, lesson, identity.digest, rec.origin === "tool" ? rec.severity : "medium", h.taskId, h.attempt,
        rec.origin === "acceptance" ? rec.checkKey : null, rec.origin])).rows[0];
    if (made) { created = true; row = { id: made.id, hits: 1, invalidated: false }; } else row = await find();
    if (!row) throw new Error("LESSON_IDENTITY_TAKEN");
  }
  const fact = (await tx.query<{ id: string }>(`INSERT INTO monitor_lesson_hits (id,organization_id,project_id,user_id,record_id,capability,fact_key,
      source_kind,acceptance_result_id,check_key,task_id,task_revision,attempt,operation_id,content_digest)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
    ON CONFLICT (organization_id,project_id,user_id,capability,fact_key) DO NOTHING RETURNING id`,
    [randomUUID(), ...owner(tx), row.id, h.capability, h.factKey, h.sourceKind, h.acceptanceResultId, h.checkKey, h.taskId, h.revision, h.attempt,
      h.operationId ? clip(h.operationId, 200) : null, h.contentDigest])).rows[0];
  if (!fact) {
    // Another writer committed this fact meanwhile. A lesson made here for it has no fact of its own: never keep it.
    if (created) await tx.query(`DELETE FROM monitor_improvement_records WHERE ${scoped} AND id=$4`, [...owner(tx), row.id]);
    return (await replay())!;
  }
  if (!created) {
    row = (await tx.query<{ id: string; hits: number; invalidated: boolean }>(`UPDATE monitor_improvement_records SET hits=hits+1,
        last_hit_at=clock_timestamp(),source_task_id=$5,attempt=coalesce($6,attempt),retired_at=NULL,updated_at=clock_timestamp()
      WHERE ${scoped} AND id=$4 RETURNING id,hits,invalidated_at IS NOT NULL AS invalidated`, [...owner(tx), row.id, h.taskId, h.attempt])).rows[0]!;
  }
  await appendAudit(tx, { action: "improvement.recorded", objectType: "capability", objectId: h.capability, outcome: "SUCCEEDED",
    details: { recordId: row.id, hits: row.hits, taskId: h.taskId, attempt: h.attempt, fact: h.factKey, by: h.by } });
  return { id: row.id, hits: row.hits, counted: true, invalidated: row.invalidated };
}

export interface ReworkMiss { capability: string; taskId: string; revision: number; attempt: number; operationId?: string; learning: boolean }

/**
 * Each failed item of an independently checked attempt is one fact,
 * whichever job or round reports it (several config rounds on one acceptance stay one failure). The main Bot's
 * rework letter is not read: it belongs to this rework only (P0-02).
 */
export async function recordReworkLesson(tx: StoreTransaction, m: ReworkMiss): Promise<(LessonHit & { checkKey: string })[]> {
  if (!m.learning || !CAPABILITY.test(m.capability)) return [];
  const result = (await tx.query<{ id: string; checks: CheckResult[] }>(`SELECT id,checks FROM monitor_task_acceptance_results WHERE ${scoped}
    AND task_id=$4 AND task_revision=$5 AND attempt=$6 AND verdict='FAILED'`, [...owner(tx), m.taskId, m.revision, m.attempt])).rows[0];
  if (!result) return [];
  const criteria = (await tx.query<{ checks: Check[] }>(`SELECT checks FROM monitor_task_acceptance_criteria WHERE ${scoped} AND task_id=$4 AND task_revision=$5`,
    [...owner(tx), m.taskId, m.revision])).rows[0];
  const out = [];
  for (const key of failedItems(criteria?.checks ?? [], result.checks).sort()) {
    const hit = await recordHit(tx, { capability: m.capability, taskId: m.taskId, revision: m.revision, attempt: m.attempt, operationId: m.operationId ?? null,
      factKey: `acc:${result.id}:${key}`, sourceKind: "acceptance", acceptanceResultId: result.id, checkKey: key, contentDigest: sha(`${result.id}\n${key}`),
      record: { origin: "acceptance", checkKey: key }, by: "server" });
    out.push({ ...hit, checkKey: key });
  }
  return out;
}

/**
 * moni's tool (improvement_record_write, task_reject): a free-text note on a real task. One tool call is one fact;
 * the same text again is the same lesson. It is shown on the sub-Bot page and never carried by itself (an open
 * suggestion is a candidate, 4.3), and writing it again never clears 作废. The task's latest failed acceptance on its
 * current revision is kept as a reference, never counted as a second failure.
 */
export async function recordToolLesson(tx: StoreTransaction, input: { capability: string; lesson: string; taskId: string;
  severity: "low" | "medium" | "high"; operationId: string; learning: boolean }): Promise<LessonHit | undefined> {
  if (!input.learning) return;
  const ref = (await tx.query<{ id: string; revision: number }>(`SELECT a.id,t.revision FROM monitor_tasks t LEFT JOIN monitor_task_acceptance_results a
      ON a.organization_id=t.organization_id AND a.project_id=t.project_id AND a.user_id=t.user_id AND a.task_id=t.id AND a.task_revision=t.revision
       AND a.verdict='FAILED'
    WHERE t.organization_id=$1 AND t.project_id=$2 AND t.user_id=$3 AND t.id=$4 ORDER BY a.attempt DESC NULLS LAST LIMIT 1`,
    [...owner(tx), input.taskId])).rows[0];
  return recordHit(tx, { capability: input.capability, taskId: input.taskId, revision: ref?.revision ?? null, attempt: null, operationId: input.operationId,
    factKey: `tool:${input.operationId}`, sourceKind: "tool", acceptanceResultId: ref?.id ?? null, checkKey: null,
    contentDigest: sha(input.lesson.replace(/\s+/g, "").toLowerCase()), record: { origin: "tool", lesson: input.lesson, severity: input.severity }, by: "moni" });
}

/** Rows from before 087 kept their set-of-checks digest; nothing new computes it. tests/monitor/flywheel-review.mjs still imports it. */
export function patternDigest(failed: readonly { name: string }[]): string {
  const names = [...new Set(failed.map(c => c.name.replace(/\s+/g, "").toLowerCase()))].sort();
  return createHash("sha256").update(JSON.stringify(names)).digest("hex");
}

// ----- retirement (P1-02) -----

export interface RetireRun { taskId: string; taskStatus: string; status: "PASSED" | "FAILED"; finishedAt: Date; items: ReadonlyMap<string, boolean> }

/**
 * Pure (D6, P1-02): the clean tasks in a row for one item. Only a run that could check the item counts; each task at
 * most once; the item failing again (on its own or with others, recorded as a hit or not) starts from zero and that
 * task never counts; a lesson without a check item never counts up. A passed run counts, and so does a task that
 * ended without passing once an acceptance ran on it without this item failing; a task still running waits.
 */
export function retireCount(lesson: { checkKey: string | null; lastHitAt: Date; sourceTaskIds?: Iterable<string> }, runs: readonly RetireRun[]): number {
  if (!lesson.checkKey) return 0;
  const tainted = new Set(lesson.sourceTaskIds ?? []), counted = new Set<string>();
  for (const r of [...runs].sort((a, b) => a.finishedAt.getTime() - b.finishedAt.getTime())) {
    const ok = r.items.get(lesson.checkKey);
    if (ok === false) { tainted.add(r.taskId); if (r.finishedAt > lesson.lastHitAt) counted.clear(); continue; }
    if (ok === undefined || r.finishedAt <= lesson.lastHitAt || tainted.has(r.taskId)) continue;
    if (r.status === "PASSED" || ["DONE", "FAILED", "CANCELLED"].includes(r.taskStatus)) counted.add(r.taskId);
  }
  return counted.size;
}

/**
 * After a task of the capability passed or ended: lessons whose item did not fail in RETIRE_AFTER tasks in a row that
 * could check it are retired, told at once as one line (D1), and can be taken back with D5.
 */
export async function retireLessons(tx: StoreTransaction, capability: string, learning: boolean, bot?: { id: string; name: string }): Promise<number> {
  if (!learning) return 0;
  const live = (await tx.query<{ id: string; check_key: string; last_hit_at: Date }>(`SELECT id,check_key,last_hit_at FROM monitor_improvement_records
    WHERE ${scoped} AND capability=$4 AND check_key IS NOT NULL AND retired_at IS NULL AND invalidated_at IS NULL FOR UPDATE`, [...owner(tx), capability])).rows;
  if (!live.length) return 0;
  const sources = (await tx.query<{ record_id: string; task_id: string }>(`SELECT DISTINCT record_id,task_id FROM monitor_lesson_hits
    WHERE ${scoped} AND record_id=ANY($4::uuid[])`, [...owner(tx), live.map(l => l.id)])).rows;
  const since = new Date(Math.min(...live.map(l => l.last_hit_at.getTime())));
  const runs = (await tx.query<{ task_id: string; task_status: string; status: "PASSED" | "FAILED"; finished_at: Date; evidence: unknown; checks: Check[] | null }>(
    `SELECT r.task_id, t.status AS task_status, r.status, r.finished_at, r.evidence, c.checks FROM monitor_managed_bot_runs r
       JOIN monitor_managed_bots b ON b.id=r.managed_bot_id
       JOIN monitor_tasks t ON t.organization_id=r.organization_id AND t.project_id=r.project_id AND t.user_id=r.user_id AND t.id=r.task_id
       LEFT JOIN monitor_task_acceptance_criteria c ON c.organization_id=r.organization_id AND c.project_id=r.project_id AND c.user_id=r.user_id
        AND c.task_id=r.task_id AND c.task_revision=r.task_revision
      WHERE r.organization_id=$1 AND r.project_id=$2 AND r.user_id=$3 AND b.capability=$4 AND r.kind='task' AND r.status IN ('PASSED','FAILED')
        AND r.finished_at >= $5 ORDER BY r.finished_at`, [...owner(tx), capability, since])).rows
    .map(r => ({ taskId: r.task_id, taskStatus: r.task_status, status: r.status, finishedAt: r.finished_at,
      items: checkItems(r.checks ?? [], Array.isArray(r.evidence) ? (r.evidence as CheckResult[]).filter(c => c && typeof c.name === "string") : []) }));
  const due = live.filter(l => retireCount({ checkKey: l.check_key, lastHitAt: l.last_hit_at,
    sourceTaskIds: sources.filter(s => s.record_id === l.id).map(s => s.task_id) }, runs) >= RETIRE_AFTER).map(l => l.id);
  if (!due.length) return 0;
  const retired = (await tx.query<{ id: string; lesson: string }>(`UPDATE monitor_improvement_records SET retired_at=clock_timestamp(), updated_at=clock_timestamp()
    WHERE ${scoped} AND id=ANY($4::uuid[]) AND retired_at IS NULL RETURNING id, lesson`, [...owner(tx), due])).rows;
  for (const r of retired) {
    await appendAudit(tx, { action: "improvement.retired", objectType: "capability", objectId: capability, outcome: "SUCCEEDED",
      details: { recordId: r.id, after: RETIRE_AFTER } });
    if (bot) await tellNotice(tx, { event: "LESSON_RETIRED", target: { type: "bot", id: bot.id, name: bot.name }, version: r.id,
      detail: `「${r.lesson}」连续 ${RETIRE_AFTER} 个同类活没再犯，交给它做事时不再带上。说「撤回」可以放回去。` });
  }
  return retired.length;
}

/** D6: a task of a sub-Bot ended without passing (the owner ended it): it may be the 30th task without the miss. */
export async function retireAfterEnd(tx: StoreTransaction, taskId: string, learning: boolean): Promise<number> {
  if (!learning) return 0;
  const bot = (await tx.query<{ id: string; name: string; capability: string }>(`SELECT b.id::text AS id, b.name, b.capability FROM monitor_tasks t
    JOIN monitor_managed_bots b ON b.id::text=t.managed_bot_id WHERE t.organization_id=$1 AND t.project_id=$2 AND t.user_id=$3 AND t.id=$4`,
    [...owner(tx), taskId])).rows[0];
  return bot ? retireLessons(tx, bot.capability, learning, { id: bot.id, name: bot.name }) : 0;
}

// ----- the sub-Bot page -----

/** carried: it goes with new tasks whose requirement it fits (a reviewed template, among the first 5 such). */
export interface LessonView { id: string; lesson: string; hits: number; carried: boolean; carry: "template" | "over_count" | "free_text";
  source: string | null; lastHitAt: string }
export interface Scorecard { tasks: number; firstPass: number; reworks: number; lastFailedAt: string | null }
export interface CapabilityRecord { capability: string; scorecard: Scorecard; lessons: LessonView[]; total: number; invalidated: number; retired: number }

/** D7 for moni's plan prompt: the four numbers in words, no rates (fewer than 20 tasks say little). */
export function scorecardWords(s: Scorecard): string {
  const last = s.lastFailedAt ? `最近一次验收不通过 ${s.lastFailedAt.slice(0, 16).replace("T", " ")}（UTC）` : "还没有验收不通过";
  return `这类活完成 ${s.tasks} 个，一次通过 ${s.firstPass} 个，返工 ${s.reworks} 次，${last}` +
    (s.tasks < 20 ? "；不到 20 个，只作参考" : "");
}

export async function scorecard(tx: StoreTransaction, capability: string): Promise<Scorecard> {
  const r = (await tx.query<{ tasks: number; first_pass: number; reworks: number; last_failed_at: Date | null }>(
    `SELECT tasks, first_pass, reworks, last_failed_at FROM monitor_bot_scorecard WHERE ${scoped} AND capability=$4`, [...owner(tx), capability])).rows[0];
  return { tasks: r?.tasks ?? 0, firstPass: r?.first_pass ?? 0, reworks: r?.reworks ?? 0, lastFailedAt: r?.last_failed_at?.toISOString() ?? null };
}

/** The sub-Bot page: the capability's scorecard and every live lesson, the ones a new task can carry marked. */
export async function capabilityRecord(tx: StoreTransaction, capability: string): Promise<CapabilityRecord> {
  const rows = (await tx.query<{ id: string; lesson: string; hits: number; receipt: string | null; title: string | null; last_hit_at: Date;
    invalidated: boolean; retired: boolean; check_key: string | null; origin: string }>(
    `SELECT m.id, m.lesson, m.hits, t.receipt AS receipt, t.title, m.last_hit_at, m.invalidated_at IS NOT NULL AS invalidated, m.retired_at IS NOT NULL AS retired,
        m.check_key, m.origin
       FROM monitor_improvement_records m LEFT JOIN monitor_tasks t ON t.organization_id=m.organization_id AND t.project_id=m.project_id
        AND t.user_id=m.user_id AND t.id=m.source_task_id
      WHERE m.organization_id=$1 AND m.project_id=$2 AND m.user_id=$3 AND m.capability=$4
      ORDER BY m.hits DESC, m.last_hit_at DESC, m.id LIMIT 500`, [...owner(tx), capability])).rows;
  const live = rows.filter(r => !r.invalidated && !r.retired);
  let eligible = 0;
  return {
    capability, scorecard: await scorecard(tx, capability), total: live.length,
    invalidated: rows.filter(r => r.invalidated).length, retired: rows.filter(r => r.retired && !r.invalidated).length,
    lessons: live.map(r => {
      const carry = r.origin === "acceptance" && templateFor(r.check_key) ? (eligible++ < LESSONS_CARRIED ? "template" : "over_count") : "free_text";
      return { id: r.id, lesson: r.lesson, hits: r.hits, carried: carry === "template", carry,
        source: r.title ? `「${clip(r.title, 40)}」` : r.receipt, lastHitAt: r.last_hit_at.toISOString() };
    }),
  };
}

/** 作废 from the sub-Bot page (or moni's improvement_record_write): never a delete; D5 撤回 puts it back. */
export async function invalidateLesson(tx: StoreTransaction, id: string, by: "owner" | "moni", reason = ""): Promise<{ capability: string } | undefined> {
  const row = (await tx.query<{ capability: string }>(`UPDATE monitor_improvement_records SET invalidated_at=clock_timestamp(), invalid_reason=$5,
      invalidated_by=$6, updated_at=clock_timestamp() WHERE ${scoped} AND id=$4 AND invalidated_at IS NULL RETURNING capability`,
    [...owner(tx), id, clip(reason, 200) || null, by])).rows[0];
  if (row) await appendAudit(tx, { action: "improvement.invalidated", objectType: "capability", objectId: row.capability, outcome: "SUCCEEDED",
    details: { recordId: id, by } });
  return row;
}
