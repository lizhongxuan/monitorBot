import { checkItems, ITEMS } from "./lessons.ts";
import { selectionCheck, selectionName, selectionProblem, type SelectionCheck } from "./selection.ts";

// 数据飞轮第四版 7.5 step 2: 「默认禁止把历史样本直接交给新运行时……先用本地代码重建虚构等价物并验证能复现」.
// For a row-selection miss, local deterministic code makes a small table of made-up rows in the shape of 1.3's smallest
// regression data: under the frozen rule of the group that failed, two time columns pick opposite rows, and a row
// without the compared time goes to review. It is kept only when three things hold: the old mistake (made again on
// these rows) fails with the same failed items, the right answer passes, and a shuffled row order changes neither.
// No customer, value, row, row id or path of the task goes into it. Nothing is sent anywhere; no model is used.

export const EQUIVALENT_VERSION = 1;
/** The prompt runner.check gives a miss sample (`完成下面的需求，产物写在 {workspace}。\n\n需求：\n` + the task's requirement). */
export const SAMPLE_PREFIX = "完成下面的需求，产物写在 {workspace}。\n\n需求：\n";
/** The same output rule managedMessage gives a task with a row_selection check. */
const outputRule = (path: string) => `将行标写入 ${path}，只写一个 JSON 对象，keep 和 review 分别为保留和待核对行标的字符串数组，规则已明确时 ask 为 false。` +
  "忽略行不参与，单独核对行只放入 review。";

export interface Equivalent {
  version: number;
  /** The made-up requirement (rule table and rows), and the sample prompt around it. */
  spec: string; prompt: string; path: string;
  /** The server's own check of it (selection.ts), what passes it and what the old mistake gives on it. */
  check: SelectionCheck; right: string; wrong: string;
  /** The failed items of the real miss this reproduces. */
  covers: string[];
}

const SELECTION_ITEMS: readonly string[] = [ITEMS.selectionKeep, ITEMS.selectionReview, ITEMS.selectionIgnore];
// shortcut: copies of the two contracts selection-input.ts and selection.ts read (they export no parser of the rule
// itself); read-only, and every made-up table is checked by selection.ts's own selectionCheck before it is kept.
const POLICY = /^(?:请)?按([^，。]+)分组，按([^，。]+?)(?:取|保留)(最新|最早)(?:一行|一条)?，(?:时间相同|并列)(?:时)?取序号最?(大|小)(?:的)?，(?:比较时间)?缺失(?:时)?(单行|整组)核对[。，]输出行标到\s*([^\s，。]+\.json)。?$/u;
const MARKER = /^逐组去重结果[：:]\s*/u;
const RULE_HEAD = "比较列|取值|并列序号|缺失范围";
const INSTANT = /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/;
const split = (line: string, sep = "|") => line.split(sep).map(s => s.trim());

interface Rule { keys: string[]; column: string; latest: boolean; high: boolean; whole: boolean; path: string; header: string[]; rows: string[][]; ruleKeys: string[][] }

/** The frozen rule of the group the first failed row belongs to (the detail numbers rows from the first data row). */
function readRule(spec: string, failedRows: readonly number[]): Rule | undefined {
  const lines = spec.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const start = lines.findLastIndex(l => MARKER.test(l));
  if (start >= 0) {
    const table = lines.slice(start + 1).map(l => split(l));
    const head = table[0] ?? [], n = head.length - 4;
    const at = table.findIndex(r => r[0] === "行标" && r[n + 1] === "序号");
    if (n < 1 || head.slice(n).join("|") !== RULE_HEAD || at < 2) return;
    const rules = table.slice(1, at), header = table[at]!, rows = table.slice(at + 1);
    const failed = rows[(failedRows[0] ?? 0) - 1];
    const rule = (failed && rules.find(r => r.slice(0, n).join("|") === failed.slice(1, n + 1).join("|"))) || rules[0]!;
    return { keys: head.slice(0, n), column: rule[n]!, latest: rule[n + 1] === "最新", high: rule[n + 2] === "大", whole: rule[n + 3] === "整组",
      path: lines[start]!.replace(MARKER, ""), header, rows, ruleKeys: rules.map(r => r.slice(0, n)) };
  }
  const [request, headerLine, ...rest] = spec.trim().split(/\r?\n/);
  const m = POLICY.exec(request?.trim() ?? "");
  if (!m || !headerLine) return;
  const sep = headerLine.includes("\t") ? "\t" : "|";
  return { keys: m[1]!.split("、").map(s => s.trim()), column: m[2]!.trim(), latest: m[3] === "最新", high: m[4] === "大", whole: m[5] === "整组",
    path: m[6]!, header: split(headerLine, sep), rows: rest.filter(l => l.trim()).map(l => split(l, sep)), ruleKeys: [] };
}

/** What of the task must not come back: its data cells (not 序号 or 状态), its group keys, its path and its rows. */
function sensitive(rule: Rule, spec: string) {
  const skip = new Set([rule.header.indexOf("序号"), rule.header.indexOf("状态")]);
  // "缺" is the contract's word for a missing time, not data.
  const values = new Set([...rule.rows.flatMap(r => r.filter((_, i) => !skip.has(i))), ...rule.ruleKeys.flat(), rule.path].filter(v => v && v !== "缺"));
  const lines = spec.split(/\r?\n/).map(l => l.trim())
    .filter(l => (l.includes("|") || l.includes("\t")) && !/^行标[|\t]/.test(l) && !l.endsWith(RULE_HEAD));
  return { values, lines };
}
/** A made-up value is clean when it is none of the task's values and holds none of them (numbers only by equality). */
const cleanOf = (values: ReadonlySet<string>) => (v: string) =>
  ![...values].some(t => !/^\d+$/.test(t) && (t === v || ([...t].length >= 2 && v.includes(t))));
const first = <T>(choices: T[], ok: (c: T) => boolean) => choices.find(ok);

/** The failed rows the detail names ("第3行错选"), in order. */
const failedRowsOf = (detail: string) => [...detail.matchAll(/第(\d+)行/g)].map(m => Number(m[1]));

/**
 * Make the equivalent of one real row-selection miss: its frozen requirement and the failed items of its committed
 * acceptance (lessons.checkItems) with the verifier's detail. Returns why when it cannot be made honestly.
 */
export function buildEquivalent(spec: string, failure: { items: readonly string[]; detail: string }): Equivalent | { why: string } {
  const other = failure.items.filter(k => !k.startsWith("v1:row_selection."));
  if (other.length) return { why: `失败项含非选行检查（${other.join("、")}），只造选行的等价样本` };
  if (failure.items.includes(ITEMS.selectionOutput)) return { why: "选行结果文件格式不对（不是选错行），造不出按规则复现的等价样本" };
  const covers = SELECTION_ITEMS.filter(k => failure.items.includes(k));
  if (!covers.length) return { why: "没有选行失败项，造不出等价样本" };
  const rule = readRule(spec, failedRowsOf(failure.detail));
  if (!rule) return { why: "需求里没有可读的选行规则（规则表或策略行）" };
  const { values } = sensitive(rule, spec);
  const clean = cleanOf(values);
  // The decoy: another time-like column of the task's own table (the one a mistake is likeliest to use), else a made-up one.
  const reserved = new Set(["行标", "序号", "状态", ...rule.keys, rule.column]);
  const timeLike = (col: string) => { const i = rule.header.indexOf(col); return /时间|日期|日$/.test(col) || rule.rows.some(r => INSTANT.test(r[i] ?? "")); };
  const decoy = rule.header.find(c => !reserved.has(c) && timeLike(c))
    ?? first(["对照时间", "对照时间2", "对照时间3"], c => !reserved.has(c) && !rule.header.includes(c))!;
  const prefix = first(["x", "y", "z", "w", "v", "u"], p => [1, 2, 3, 4, 5].every(i => clean(p + i)));
  const group = first(["组", "群", "类", "批", "簇"], b => rule.keys.every((_, k) => ["甲", "乙"].every(g => clean(`${b}${k ? k + 1 : ""}${g}`))));
  const path = first(["等价样本.json", "等价样本-2.json", "等价样本-3.json"], p => p !== rule.path && clean(p));
  const year = first(Array.from({ length: 19 }, (_, i) => 2031 + i), y => Array.from({ length: 22 }, (_, d) => d + 1)
    .every(d => clean(`${y}-01-${String(d).padStart(2, "0")}T08:00:00Z`)));
  if (!prefix || !group || !path || !year) return { why: "找不到和原任务数据都不重的虚构名字或时间" };
  const t = (day: number) => `${year}-01-${String(day).padStart(2, "0")}T08:00:00Z`;
  const g = (which: 0 | 1) => rule.keys.map((_, k) => `${group}${k ? k + 1 : ""}${which ? "乙" : "甲"}`);
  const id = (i: number) => prefix + i;
  // Latest: n2 has the later compared time, n1 the later decoy. Earliest: the other way round. Either way the rule keeps
  // n2 and a pick by the decoy keeps n1. n3 has no compared time: it goes to review (alone, or as its whole group).
  const [c1, c2, d1, d2] = rule.latest ? [10, 11, 13, 12] : [11, 10, 12, 13];
  const row = (i: number, which: 0 | 1, status: string, c: number | null, d: number) => [id(i), ...g(which), String(i), status, c === null ? "缺" : t(c), t(d)];
  const rows = [row(1, 0, "有效", c1, d1), row(2, 0, "有效", c2, d2), row(3, 1, "有效", null, 14)];
  if (covers.includes(ITEMS.selectionIgnore)) rows.push(row(4, 0, "忽略", rule.latest ? 20 : 1, 15));
  if (covers.includes(ITEMS.selectionReview)) rows.push(row(5, 0, "单独核对", rule.latest ? 21 : 2, 16));
  const params = [rule.column, rule.latest ? "最新" : "最早", rule.high ? "大" : "小", rule.whole ? "整组" : "单行"];
  const made = (data: string[][]) => ["这是一份虚构的回归样例（不含任何真实数据）：按下面的规则逐组选行。", outputRule(path), `逐组去重结果：${path}`,
    [...rule.keys, ...RULE_HEAD.split("|")].join("|"), [...g(0), ...params].join("|"), [...g(1), ...params].join("|"),
    ["行标", ...rule.keys, "序号", "状态", rule.column, decoy].join("|"), ...data.map(r => r.join("|"))].join("\n");
  const madeSpec = made(rows);
  const check = selectionCheck(madeSpec);
  if (!check || "error" in check) return { why: "虚构表没能按服务端的选行规则读出：" + (check && "error" in check ? check.error : "没有规则") };
  const review = rows.filter(r => r[0] === id(3) || r[0] === id(5)).map(r => r[0]!);
  const right = JSON.stringify({ keep: [id(2)], review, ask: false });
  const wrong = JSON.stringify({
    keep: [covers.includes(ITEMS.selectionKeep) ? id(1) : id(2), ...(covers.includes(ITEMS.selectionIgnore) ? [id(4)] : [])],
    review: covers.includes(ITEMS.selectionReview) ? [] : review, ask: false,
  });
  const eq: Equivalent = { version: EQUIVALENT_VERSION, spec: madeSpec, prompt: SAMPLE_PREFIX + madeSpec, path, check, right, wrong, covers };
  const problems = verifyEquivalent(eq, spec);
  return problems.length ? { why: "虚构等价样本没通过核对：" + problems.join("；") } : eq;
}

/** The failed row-selection items an output gets on a check, as lessons.checkItems reads the verifier's words. */
function itemsOn(check: SelectionCheck, output: string): string[] | undefined {
  const problem = selectionProblem(check, output);
  if (!problem) return;
  return [...checkItems([check], [{ name: selectionName, ok: false, detail: problem }])].filter(([, ok]) => !ok).map(([k]) => k).sort();
}

/**
 * The three checks of 7.5 step 2, and that nothing of the task is in it. Empty when it holds; otherwise what failed.
 * `original` is the real requirement the equivalent stands in for.
 */
export function verifyEquivalent(eq: Equivalent, original: string): string[] {
  const problems: string[] = [];
  const want = [...eq.covers].sort().join("、");
  // One verdict per row order: does the right answer pass, and which items does the old mistake fail.
  const judge = (spec: string) => {
    const check = selectionCheck(spec);
    if (!check || "error" in check) return "unreadable";
    return JSON.stringify([selectionProblem(check, eq.right) === undefined, itemsOn(check, eq.wrong) ?? null]);
  };
  const base = judge(eq.spec);
  if (base === "unreadable") return ["虚构表读不成选行检查"];
  const [passes, got] = JSON.parse(base) as [boolean, string[] | null];
  if (!passes) problems.push("正确答案没有通过");
  if (!got) problems.push("错误产物没有判失败");
  else if (got.join("、") !== want) problems.push(`没有复现原来的失败项（要 ${want}，得 ${got.join("、")}）`);
  const lines = eq.spec.split("\n"), at = lines.findLastIndex(l => l.startsWith("行标|")) + 1;
  const data = lines.slice(at), reorder = (rows: string[]) => [...lines.slice(0, at), ...rows].join("\n");
  if ([[...data].reverse(), [...data.slice(1), data[0]!]].some(rows => judge(reorder(rows)) !== base)) problems.push("打乱行序后结果变了");
  const rule = readRule(original, []);
  if (rule) {
    const { values, lines: rows } = sensitive(rule, original);
    const mine = new Set(eq.spec.split("\n").flatMap(l => split(l)).filter(Boolean));
    // Numbers alone name nobody (a whole row is checked below); anything else of two characters or more never appears.
    const leaked = [...values].filter(v => !/^\d+$/.test(v) && ([...v].length >= 2 ? eq.spec.includes(v) : mine.has(v)));
    if (leaked.length || rows.some(r => eq.spec.includes(r)) || !cleanOf(values)(eq.path)) problems.push(`含原任务的数据：${leaked.slice(0, 3).join("、") || "原行或路径"}`);
  }
  return problems;
}
