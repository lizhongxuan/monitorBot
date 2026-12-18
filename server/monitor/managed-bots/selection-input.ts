import { selectionCheck } from "./selection.ts";

// Paste a small table (tabs from a spreadsheet or pipe-separated) beneath a single
// explicit policy. Do not infer a key, a default timezone or the scope of an
// exception from prose. Complex handoffs can pass a per-group rule table directly.
const policy = /^(?:请)?按([^，。]+)分组，按([^，。]+?)(?:取|保留)(最新|最早)(?:一行|一条)?，(?:时间相同|并列)(?:时)?取序号最?(大|小)(?:的)?，(?:比较时间)?缺失(?:时)?(单行|整组)核对[。，]输出行标到\s*([^\s，。]+\.json)。?$/u;
export function selectionForTask(spec: string) {
  const direct = selectionCheck(spec);
  if (direct) return direct;
  const [request, header, ...lines] = spec.trim().split(/\r?\n/);
  if (!request) return;
  const terms = policy.exec(request.trim());
  if (!terms) return;
  if (!header) return { error: "还缺用于选行的表格，请补上表头和记录。" };
  const [, group, field, direction, tie, blank, path] = terms;
  const keys = group!.split("、").map(x => x.trim());
  const separator = header.includes("\t") ? "\t" : "|";
  const cells = (s: string) => s.split(separator).map(x => x.trim());
  const columns = cells(header);
  const positions = [...keys, "行标", "序号", field!].map(k => columns.indexOf(k));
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
    data.push([get(row, "行标"), key, get(row, "序号"), get(row, "状态") ?? "有效", get(row, field!)].join("|"));
  }
  if (columns.some(k => k.includes("|"))) return { error: "请确认列名没有混入表格分隔符。" };
  return selectionCheck(["逐组去重结果：" + path, [...keys, "比较列", "取值", "并列序号", "缺失范围"].join("|"),
    ...rules.values(), ["行标", ...keys, "序号", "状态", field].join("|"), ...data].join("\n"));
}
