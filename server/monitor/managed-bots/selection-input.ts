import { checkBlock, selectionBlock, selectionCheck, type SelectionBlock, type SelectionCheck } from "./selection.ts";
import { TABLE_BACK, COMPLETE_TABLE, tableLines, trimRequest, withoutQuoteBackground, HISTORY_LABEL, REQUEST_START } from "../task-handoff.ts";

// Paste a small table (tabs from a spreadsheet or pipe-separated) beneath a single
// explicit policy. Do not infer a key, a default timezone or the scope of an
// exception from prose. Complex handoffs can pass a per-group rule table directly.
const policy = /^(?:请)?(?:按([^，。]+)分组，)?按([^，。]+?)(?:取|保留)(最新|最早)(?:一行|一条)?，(?:时间相同|并列)(?:时)?取序号最?(大|小)(?:的)?，(?:比较时间)?缺失(?:时)?(单行|整组)核对[。，]输出行标到\s*([^\s，。]+\.json)。?$/u;

// For new handovers the model supplies only the interpretation of the rule.
// No rows or expected answers cross this interface. Rebuild them from the immutable source.
export type RowPolicy={groupBy:string[];field:string;direction:"最新"|"最早";tie:"小"|"大";blank:"单行"|"整组";path:string};
export function validRowPolicy(raw:unknown):raw is RowPolicy {
  if (!raw || typeof raw!=="object" || Array.isArray(raw) || Object.keys(raw).length!==6) return false;
  const p=raw as Partial<RowPolicy>;
  const column=(s:unknown)=>typeof s==="string" && s.length>0 && s.length<=120 && s.trim()===s && !/[\r\n\t|、]/u.test(s);
  return Array.isArray(p.groupBy) && p.groupBy.length>0 && p.groupBy.every(column) &&
    new Set(p.groupBy).size===p.groupBy.length && column(p.field) &&
    (p.direction==="最新" || p.direction==="最早") && (p.tie==="小" || p.tie==="大") &&
    (p.blank==="单行" || p.blank==="整组") && typeof p.path==="string" && p.path.endsWith(".json") && !/[\r\n\t|]/u.test(p.path);
}

interface Terms { group: string; field: string; direction: string; tie: string; blank: string; path: string }
interface Simple { terms: Terms; header: string; lines: string[] }
/** A requirement this module reads: a check, a question for the owner, or a request it cannot read with the reason. */
export type Selection = SelectionCheck | { error: string } | { unread: string };

// Flywheel S1 (real base): with earlier turns the task is handoverSpec(...) of tasks.ts, whose first line is a quote
// header, so the ^-anchored policy never matched and the hand-over silently lost its row check. Only the owner's own
// last line is read: the quoted head and the closing "用户：…" line must both carry exactly the same text.
const HANDOVER_SEP = "」\n\n" + HISTORY_LABEL + "\n";
export function currentRequest(spec: string): string {
  if (!spec.startsWith(REQUEST_START)) return spec;
  for (let at = spec.indexOf(HANDOVER_SEP); at >= 0; at = spec.indexOf(HANDOVER_SEP, at + 1)) {
    const now = spec.slice(REQUEST_START.length, at);
    if (now && spec.endsWith("\n用户：" + now)) return now;
  }
  return spec;
}

const ROW_BINDING="本次选行验收依据（仅校验本轮原表）：";
function bindOriginal(request:string,p:RowPolicy): Simple | undefined {
  // The model selected the rule. Only bind its references to the text before the first delimited line.
  // Do not borrow a name from a header, a data cell or a later pasted table.
  const source = trimRequest(request).split(/\r?\n/);
  const start = source.findIndex(line => line.includes("|") || line.includes("\t"));
  if (start < 1) return;
  const rule = source.slice(0, start).join("\n");
  const [header,...lines] = source.slice(start);
  if (!header || !lines.length || ![...p.groupBy,p.field,p.path].every(k=>rule.includes(k))) return;
  const {groupBy,...rest}=p;
  return {terms:{...rest,group:groupBy.join("、")},header,lines};
}

export function withRowPolicy(request:string,p:RowPolicy) {
  const input=validRowPolicy(p) && bindOriginal(request,p);
  if (!input || !("rows" in build(input))) return;
  // Use the existing handover envelope. taskInstruction still displays the exact owner's request.
  return REQUEST_START+request+HANDOVER_SEP+ROW_BINDING+JSON.stringify(p)+"\n用户："+request;
}

// The marker tasks.ts revisedSpec writes before each change; the versions must run 2, 3, ... in order.
const REVISION = /\n\n【第 (\d+) 版修改，与上文冲突时以此为准】\n/g;
function revisions(spec: string): { base: string; changes: string[] } | undefined {
  const marks = [...spec.matchAll(REVISION)];
  if (!marks.length) return { base: spec, changes: [] };
  if (marks.some((m, i) => Number(m[1]) !== i + 2)) return;
  return { base: spec.slice(0, marks[0]!.index), changes: marks.map((m, i) => spec.slice(m.index! + m[0].length, marks[i + 1]?.index ?? spec.length)) };
}

function simple(spec: string): Simple | { error: string } | undefined {
  const [request, header, ...lines] = trimRequest(spec).split(/\r?\n/);
  if (!request) return;
  // Pa2: the owner gave every term, but expressed the grouping as “按客户去重：按…”.
  // Only normalize that prefix. All remaining clauses still have to match the closed policy.
  const normalized = request.trim().replace(/^(?:请|帮我)?(?:把下面的表格?)?按([^，。；：:\s]+)去重[：:]按/u, "按$1分组，按");
  const t = policy.exec(normalized);
  if (!t?.[1]) return;
  if (!header) return { error: "还缺用于选行的表格，请补上表头和记录。" };
  return { terms: { group: t[1]!, field: t[2]!, direction: t[3]!, tie: t[4]!, blank: t[5]!, path: t[6]! }, header, lines };
}

// Parse only the closed selection contract, with its grouping slot left open.
// The model identifies the source turn or asks the owner. Never infer keys from column order.
function tablePolicy(line: string) {
  return line.replace(/^(?:同一张表|这张表|上面那张表)，(?:再做一份，)?/u, "")
    .replace("分组，改按", "分组，按").replace("核对，再做一份，输出", "核对，输出");
}

export function ungroupedSelection(text: string) {
  const [head, ...rows] = trimRequest(text).split(/\r?\n/);
  const rule = tablePolicy(head ?? "").replace(/^(?:请|改)按/u, "按");
  const parsed = policy.exec(rule);
  if (!parsed || parsed[1]) return;
  return {rule, rows};
}

export function groupedSelection(pending: NonNullable<ReturnType<typeof ungroupedSelection>>, keys: string[], table: string[]) {
  const group = keys.join("、");
  const text = [`按${group}分组，${pending.rule}`, ...table].join("\n");
  const parsed = simple(text);
  if (!parsed || "error" in parsed || parsed.terms.group !== group || !("rows" in build(parsed))) return;
  return text;
}

function build({ terms, header, lines }: Simple): SelectionCheck | { error: string } {
  const { group, field, direction, tie, blank, path } = terms;
  const keys = group.split("、").map(x => x.trim());
  const separator = header.includes("\t") ? "\t" : "|";
  const cells = (s: string) => s.split(separator).map(x => x.trim());
  const columns = cells(header);
  const positions = [...keys, "行标", "序号", field].map(k => columns.indexOf(k));
  if (columns.includes("") || new Set(columns).size !== columns.length || positions.includes(-1)
    || new Set(positions).size !== positions.length || [...keys, field].includes("状态"))
    return { error: "请确认分组列、比较列、行标和序号在表头中各出现一次。" };
  const get = (row: string[], k: string) => row[columns.indexOf(k)]!;
  const rules = new Map<string, string>();
  const data: string[] = [];
  for (const line of lines) {
    const row = cells(line);
    if (row.length !== columns.length || row.some(v => v.includes("|") || /^逐组去重结果[：:]/u.test(v))) return { error: "表格有行与表头对不上，请核对列数。" };
    const key = keys.map(k => get(row, k)).join("|");
    rules.set(key, [key, field, direction, tie, blank].join("|"));
    data.push([get(row, "行标"), key, get(row, "序号"), get(row, "状态") ?? "有效", get(row, field)].join("|"));
  }
  if (columns.some(k => k.includes("|"))) return { error: "请确认列名没有混入表格分隔符。" };
  const check = selectionCheck(["逐组去重结果：" + path, [...keys, "比较列", "取值", "并列序号", "缺失范围"].join("|"),
    ...rules.values(), ["行标", ...keys, "序号", "状态", field].join("|"), ...data].join("\n"));
  return check ?? { error: "请确认选行规则和表格。" };
}

// Flywheel S4: the owner's change in words ("不对，改成按下单时间取最新"). Only these closed edits of the simple
// policy are read; every clause of the change must be one of them (a filler like "不对" aside), or the change is
// not read at all: a half-read change would make the server enforce a rule the owner just took back.
const FILLER = /^(?:不对|错了|我说错了|说错了|改一下|改下|更正|另外|还有|然后)$/u;
const LEAD_IN = /^\s*(?:(?:不对|错了|我说错了|更正|改一下|改下|重新来|新的要求|按这个(?:改|来)?)\s*[，,：:。\s]\s*)+/u;
const EDITS: [RegExp, (t: Terms, m: RegExpExecArray) => void][] = [
  [/^(?:改成|改为|换成|改回|还是|改)?\s*按([^，。；\s改换按][^，。；\s]*?)(?:取|保留)(最新|最早)(?:的)?(?:一行|一条|那条|那行)?$/u, (t, m) => { t.field = m[1]!; t.direction = m[2]!; }],
  [/^(?:改成|改为|换成)?(?:取|保留)(最新|最早)(?:的)?(?:一行|一条|那条|那行)?$/u, (t, m) => { t.direction = m[1]!; }],
  [/^(?:改成|改为)?(?:时间相同|并列)(?:时|的话)?(?:改成|改为)?取序号最?(大|小)(?:的)?$/u, (t, m) => { t.tie = m[1]!; }],
  [/^(?:改成|改为)?(?:比较时间)?缺失(?:时|的话)?(?:改成|改为)?(单行|整组)核对$/u, (t, m) => { t.blank = m[1]!; }],
];
function edit(terms: Terms, change: string): Terms | undefined {
  const clauses = change.trim().split(/[，,；;。.!！\n]+/u).map(s => s.trim()).filter(Boolean).filter(s => !FILLER.test(s));
  if (!clauses.length) return;
  const next = { ...terms };
  for (const c of clauses) {
    const hit = EDITS.find(([re]) => re.test(c));
    if (!hit) return;
    hit[1](next, hit[0].exec(c)!);
  }
  return next;
}

/**
 * The row check of the task's current requirement: its own last line when it carried earlier turns, then every
 * revision in order. A change is either a whole new request (a re-pasted rule table, or policy plus table) or a
 * closed edit of the simple policy; anything else stops recognition and says why (the task then runs on the main
 * Bot's own checks, honestly marked as without a row check).
 */
export function selectionForTask(spec: string): Selection | undefined {
  return effectiveSelection(spec)?.check;
}

// R3b N1: the rows of a table the owner's words point back at (tasks.ts handoverSpec, under TABLE_BACK).
function pointedRows(spec: string): string {
  const at = spec.indexOf("\n" + TABLE_BACK + "\n");
  if (at < 0) return "";
  const rows: string[] = [];
  for (const line of spec.slice(at + TABLE_BACK.length + 2).split("\n")) { if (!tableLines(line).length) break; rows.push(line); }
  return rows.length ? "\n" + rows.join("\n") : "";
}

/** R3 P2-5: why a hand-over that looks like a row rule got no row check (said to the owner on the receipt). */
export const UNREAD_RULE = "选行规则那句没读懂（要写成「按…分组，按…取最新，时间相同时取序号最小，缺失单行核对。输出行标到 xxx.json」）";
// shortcut: a word check (a newest/oldest pick or a dedupe on the first line, a table below), only ever used to say
// "没有逐行核对", never to build a check; widen it when owners phrase row rules otherwise.
// R3b N2 (probe Pa2): "按客户去重", "只留一条", "保留最新" count too; a group word is no longer needed.
const PICKS = /(?:取|保留|留|选)(?:的)?(?:最新|最早|最近|最晚)/u, DEDUPE = /去重|只(?:保)?留(?:一|1)\s*(?:条|行|个)|每.{0,6}(?:一|1)\s*(?:条|行)/u;
export function looksLikeRowRule(text: string): boolean {
  const [first = "", ...rest] = text.trim().split(/\r?\n/);
  return (PICKS.test(first) || DEDUPE.test(first)) && rest.some(l => l.includes("|") || l.includes("\t"));
}

/**
 * R3b 2.2: the table the row check judges, as the owner pasted it (header and rows of the simple rule, or the rule
 * table block itself), for the sub-Bot's first message when the planner's brief did not copy it.
 */
export function selectionTable(spec: string): string | undefined {
  const now = effectiveSelection(spec);
  if (now?.simple) return [now.simple.header, ...now.simple.lines].join("\n");
  return now?.block?.text;
}

export function selectionRuleWords(spec: string): string | undefined {
  const s = effectiveSelection(spec)?.simple;
  if (!s) return;
  const t = s.terms;
  return `按「${t.group}」分组，比较「${t.field}」，取${t.direction}的一行；「${t.field}」相同时取序号${t.tie}的那行。` +
    `只有「${t.field}」为空的行算缺失，${t.blank === "单行" ? "只把这一行" : "把这一组的有效行全部"}放进 review；别的列为空不算缺失，照常比较。比较列中的「缺」也按空值处理。` +
    (s.header.split(/\t|\|/).map(x => x.trim()).includes("状态") ? "「状态」为「单独核对」的行放进 review，为「忽略」的行 keep 和 review 都不放。" : "");
}

// Shared by dispatch, lesson templates and local regression generation. Raw data stays out of the frozen check.
interface CurrentSelection { check: Selection; simple?: Simple; block?: SelectionBlock }
export function effectiveSelection(spec: string): CurrentSelection | undefined {
  const parts = revisions(spec);
  if (!parts) return { check: { unread: "需求的修改记录顺序对不上" } };
  const one = (text: string, change = false) => {
    const block = selectionBlock(text);
    if (block) return { check: checkBlock(block), block };
    // A re-pasted request in the main session usually opens with a few words ("改一下：", "不对，按这个来：").
    const s = simple(change ? text.replace(LEAD_IN, "") : text);
    return s && "error" in s ? { check: s } : s ? { simple: s, check: build(s) } : undefined;
  };
  const request = withoutQuoteBackground(parts.base);
  const base = currentRequest(request);
  const bound=REQUEST_START+base+HANDOVER_SEP+ROW_BINDING;
  let now: CurrentSelection | undefined;
  if (request.startsWith(bound)) {
    const raw=request.slice(bound.length,-("\n用户："+base).length);
    let p:unknown;
    try {p=JSON.parse(raw);} catch {return {check:{error:"选行依据不完整，请重新确认规则。"}};}
    const original=validRowPolicy(p) && bindOriginal(base,p);
    if (!original) return {check:{error:"选行依据与原表不一致，请确认列名和输出文件。"}};
    now={simple:original,check:build(original)};
  } else now=one(base);
  // Use the new rule in full, without importing any condition from the earlier task.
  if (!now && !base.includes("\n") && request.includes("\n" + TABLE_BACK + "\n")
    && request.startsWith(REQUEST_START + base + HANDOVER_SEP + COMPLETE_TABLE + "\n")
    && request.indexOf("\n" + TABLE_BACK + "\n") === request.lastIndexOf("\n" + TABLE_BACK + "\n")) {
    const rule = tablePolicy(base);
    now = one(rule + pointedRows(request));
  }
  if (!now && looksLikeRowRule(base + pointedRows(parts.base))) now = { check: { unread: UNREAD_RULE } };
  for (const [i, change] of parts.changes.entries()) {
    const whole = one(change, true);
    if (whole) { now = whole; continue; }
    if (!now) {
      if (looksLikeRowRule(change)) now = { check: { unread: UNREAD_RULE } };
      continue;
    }
    // Invalidate the old table until a complete replacement appears. A partial edit can't revive it.
    const previous: Simple | undefined = now.simple;
    const terms = previous && edit(previous.terms, change);
    if (!previous || !terms) {
      if (!("unread" in now.check)) now = { check: { unread: `第 ${i + 2} 版的修改不是能自动核对的选行规则` } };
      continue;
    }
    const simpleNext: Simple = { ...previous, terms };
    now = { simple: simpleNext, check: build(simpleNext) };
  }
  return now;
}
