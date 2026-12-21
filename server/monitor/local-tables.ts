import { MAX_LOCAL_FILES } from "../../web/monitor/src/local-delivery-contract.ts";
import { createHash } from "node:crypto";
import Papa from "papaparse";
import { assertOfficeZipInflates } from "../../web/monitor/src/files/office-limits.ts";
import { isTableNumber, tableDelimiter } from "../../web/monitor/src/files/table-helpers.ts";

export type LocalTableFile = { name: string; bytes: Buffer };
export type LocalTableRule = { groupBy: string; latestBy: string; sourceFirst: boolean; earliest?: true };
type Origin = { file: number; row: number };
type Evidence = Origin & { decision: "keep" | "review" | "drop" };

// The existing reader previews at most 200 columns / 500,000 cells. Never deliver a truncated table.
export const MAX_FILES = MAX_LOCAL_FILES;
const MiB = 1024 * 1024;
const maxRows = 100_000,
  maxColumns = 200,
  maxCells = 500_000;
const tooLarge = () => new Error("表格过大，无法完整核对。请减少行数、列数或文件大小。");
const badTable = () => new Error("无法完整读取表格，请检查 UTF-8 编码、引号和每行的列数。");
const mismatch = () => new Error("合并表与原件或当前要求不一致，未通过验收。");

function delimited(bytes: Buffer, delimiter: "," | "\t", headerOnly: boolean) {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw badTable();
  }
  if (text.includes("\0")) throw badTable();
  const rows: string[][] = [];
  Papa.parse<string[]>(text, {
    delimiter,
    skipEmptyLines: true,
    step({ data, errors }, parser) {
      if (errors.length || (rows.length && data.length !== rows[0]!.length)) throw badTable();
      if (rows.length > maxRows || data.length > maxColumns || (rows.length + 1) * data.length > maxCells)
        throw tooLarge();
      rows.push(data);
      if (headerOnly) parser.abort();
    },
  });
  return rows;
}

async function workbook(bytes: Buffer, headerOnly: boolean) {
  const { read, utils, SSF } = await import("xlsx");
  let book;
  try {
    await assertOfficeZipInflates(bytes, 16 * MiB);
    // Compute the actual extent. Some exports understate their range and would silently lose rows.
    book = read(bytes, {
      type: "buffer",
      nodim: true,
      cellNF: true,
      cellHTML: false,
      cellFormula: true,
      WTF: true,
      ...(headerOnly ? { sheetRows: 1 } : {}),
    });
  } catch {
    throw new Error("无法完整读取 Excel 文件，请检查格式和大小，或另存为 UTF-8 CSV。");
  }
  if (book.SheetNames.length !== 1) throw new Error("请提供只含一个工作表的 Excel 文件。");
  const sheet = book.Sheets[book.SheetNames[0]!]!;
  if (!sheet?.["!ref"] || sheet["!merges"]?.length) throw new Error("请提供有表头、没有合并单元格的工作表。");
  const { s, e } = utils.decode_range(sheet["!ref"]);
  const width = e.c - s.c + 1,
    height = e.r - s.r + 1;
  if (width > maxColumns || height > maxRows + 1 || width * height > maxCells) throw tooLarge();
  const rows: string[][] = [];
  let bytesRead = 0;
  for (let r = s.r; r <= e.r; r++) {
    const row: string[] = [];
    for (let c = s.c; c <= e.c; c++) {
      const cell = sheet[utils.encode_cell({ r, c })];
      if (cell?.f || cell?.F || cell?.t === "e") throw new Error("工作表中有公式或错误值，请先另存为已核对的值。");
      if (cell?.t === "n" && cell.z && SSF.is_date(cell.z)) {
        // Compare the stored Excel time, including seconds hidden by the display format.
        const d = SSF.parse_date_code(cell.v, { date1904: book.Workbook?.WBProps?.date1904 });
        if (!d) throw new Error("工作表里有无法读取的日期，请先核对时间格式。");
        const two = (n: number) => String(n).padStart(2, "0");
        const date = d.D ? `${d.y}-${two(d.m)}-${two(d.d)} ` : "";
        const ms = Math.round(d.u * 1000);
        const seconds = d.S || ms ? ":" + two(d.S) + (ms ? "." + String(ms).padStart(3, "0") : "") : "";
        row.push(date + two(d.H) + ":" + two(d.M) + seconds);
      } else {
        // Preserve zero-padded identifiers. A General numeric display can be rounded.
        row.push(String(cell?.t === "n" && cell.z !== "General" ? cell.w || cell.v : (cell?.v ?? "")));
      }
      // Shared strings may occur thousands of times, despite a tiny archive.
      const value = row.at(-1)!;
      bytesRead += Buffer.byteLength(value);
      if (bytesRead > 16 * MiB) throw tooLarge();
      if (value.includes("\0")) throw badTable();
    }
    if (row.some(Boolean)) rows.push(row);
  }
  return rows;
}

async function readTable({ name, bytes }: LocalTableFile, headerOnly: boolean) {
  if (bytes.length > 8 * MiB) throw tooLarge();
  if (!name || name.length > 255 || /[\x00-\x1f\u202a-\u202e\u2066-\u2069/\\]/.test(name))
    throw new Error("请检查表格文件名。");
  const delimiter = tableDelimiter(name);
  if (!delimiter && !/\.xlsx$/i.test(name)) throw new Error("仅支持 UTF-8 CSV、TSV 和单工作表 XLSX。");
  const rows = delimiter ? delimited(bytes, delimiter, headerOnly) : await workbook(bytes, headerOnly);
  const header = rows.shift() ?? [];
  if (
    !header.length ||
    new Set(header).size !== header.length ||
    header.some((h) => !h || h.length > 120 || h.trim() !== h || /[\x00-\x1f\u202a-\u202e\u2066-\u2069]/.test(h))
  )
    throw new Error("请检查表头，每列需要简短、不重复的列名，首尾不能有空格。");
  return { header, rows };
}

// This is the only data needed to resolve the rule. File contents stay in the local processor.
export async function localTableHeaders(files: readonly LocalTableFile[]) {
  if (files.length > MAX_FILES) throw tooLarge();
  const headers: string[][] = [];
  for (const file of files) headers.push((await readTable(file, true)).header);
  return headers;
}

// A bare clock can only be compared with other clocks on the same day. Do not invent a
// timezone for a local date, or let Date.parse roll an impossible calendar day forward.
function timestamp(raw: string) {
  const value = raw.trim();
  if (!value || value === "缺失" || value === "缺") return null;
  const dated = /^(\d{4}-\d{2}-\d{2})(?:[T ](.+))?$/.exec(value);
  const day = dated?.[1] ?? "2000-01-01";
  const dayTime = Date.parse(day);
  if (!Number.isFinite(dayTime) || new Date(dayTime).toISOString().slice(0, 10) !== day) return;
  if (dated && !dated[2]) return { kind: "date", time: dayTime };
  const parts = /^([01]?\d|2[0-3])(:[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?)(Z|[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00))?$/.exec(
    dated?.[2] ?? value,
  );
  if (!parts) return;
  const [, hour, rest, zone] = parts;
  if (zone && !dated) return;
  const time = Date.parse(day + "T" + hour!.padStart(2, "0") + rest + (zone ?? "Z"));
  if (Number.isFinite(time)) return { kind: zone ? "instant" : dated ? "local" : "clock", time };
}

// CSV quoting does not stop a spreadsheet from interpreting a cell as a formula.
export function csvLiteral(value: string) {
  // Escape a pre-existing literal prefix too, so "=1" and "'=1" cannot collapse to the same ID.
  const unsafe = /^'*(?:[\t\r\n]|\s*[=+@\-＝＋＠－])/.test(value) && !isTableNumber(value);
  return unsafe ? "'" + value : value;
}

type DataRow = Origin & { values: string[]; stamp: ReturnType<typeof timestamp> };
const same = (a: string[], b: string[]) => a.length === b.length && a.every((v, i) => v === b[i]);
const kept = "合并结果",
  review = "需要核对";

async function inputs(files: readonly LocalTableFile[], rule: LocalTableRule) {
  if (files.length < 2 || files.length > MAX_FILES) throw new Error(`一次可以合并 2 到 ${MAX_FILES} 份表格。`);
  if (files.reduce((n, f) => n + f.bytes.length, 0) > 8 * MiB) throw tooLarge();
  const { groupBy, latestBy, sourceFirst } = rule;
  if (groupBy === latestBy || typeof sourceFirst !== "boolean")
    throw new Error("请分别指定分组列和时间列，并确认来源位置。");
  const tables = [];
  let n = 0;
  const columns = new Set<string>();
  for (const file of files) {
    const table = await readTable(file, false);
    if (![groupBy, latestBy].every((k) => table.header.includes(k))) throw new Error("请核对每张表的分组列和时间列。");
    for (const name of table.header) columns.add(name);
    n += table.rows.length;
    if (columns.size + 4 > maxColumns || n > maxRows || (n + 1) * (columns.size + 4) > maxCells) throw tooLarge();
    tables.push(table);
  }
  if (!n) throw new Error("表格中没有可供合并的数据行。");
  const names = [...columns];
  function unique(label: string) {
    while (columns.has(label)) label += "（合表）";
    columns.add(label);
    return label;
  }
  const sourceColumn = unique("来源");
  const header = [...names, unique("来源行号"), unique("处理结果"), unique("核对原因")];
  const sourceAt = sourceFirst ? 0 : names.length;
  header.splice(sourceAt, 0, sourceColumn);
  const labels = files.map((f) => csvLiteral(f.name));
  const sources = labels.map((name, i) =>
    labels.indexOf(name) === labels.lastIndexOf(name) ? name : name + "（" + (i + 1) + "）",
  );
  const groups = new Map<string | number, DataRow[]>();
  const rows: DataRow[] = [];
  for (const [file, table] of tables.entries()) {
    const indexes = names.map((k) => table.header.indexOf(k));
    const id = table.header.indexOf(groupBy),
      when = table.header.indexOf(latestBy);
    for (const [index, cells] of table.rows.entries()) {
      const row = { file, row: index + 1, values: indexes.map((i) => cells[i] ?? ""), stamp: timestamp(cells[when]!) };
      const key = cells[id]!.trim() ? cells[id]! : rows.length; // Never join unidentified customers together.
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(row);
      rows.push(row);
    }
  }
  return { header: header.map(csvLiteral), sourceAt, sources, rows, groups };
}

function wholeGroupReason(key: string | number, group: DataRow[], rule: LocalTableRule) {
  if (typeof key === "number") return "缺少" + rule.groupBy;
  if (group.some((r) => r.stamp === null)) return "同组缺少" + rule.latestBy;
  if (group.some((r) => !r.stamp || r.stamp.kind !== group[0]!.stamp?.kind))
    return "同组" + rule.latestBy + "格式或时区无法比较";
}
const tieReason = (rule: LocalTableRule) => "同组" + rule.latestBy + "并列且内容不同";
const counts = (inputRows: number, keptRows: number, reviewRows: number, reviewGroups: number) => ({
  inputRows,
  keptRows,
  reviewRows,
  reviewGroups,
  droppedRows: inputRows - keptRows - reviewRows,
});

export async function mergeLocalTables(files: readonly LocalTableFile[], rule: LocalTableRule) {
  const { header, sourceAt, sources, rows, groups } = await inputs(files, rule);
  const winners = new Set<DataRow>(),
    pending = new Map<DataRow, string>();
  let reviewGroups = 0;
  for (const [key, group] of groups) {
    const reason = wholeGroupReason(key, group, rule);
    if (reason) {
      for (const row of group) pending.set(row, reason);
      reviewGroups++;
      continue;
    }
    const latest = rule.earliest
      ? group.reduce((min, r) => Math.min(min, r.stamp!.time), Infinity)
      : group.reduce((max, r) => Math.max(max, r.stamp!.time), -Infinity);
    const candidates = group.filter((r) => r.stamp!.time === latest);
    const first = candidates[0]!;
    if (candidates.every((r) => same(r.values, first.values))) winners.add(first);
    else {
      for (const row of group) pending.set(row, tieReason(rule));
      reviewGroups++;
    }
  }
  const lines = ["\uFEFF" + Papa.unparse([header])];
  let size = Buffer.byteLength(lines[0]!);
  for (const selected of [winners, pending]) {
    for (const row of rows) {
      if (!selected.has(row)) continue;
      const reason = pending.get(row);
      const data = row.values.map(csvLiteral);
      data.splice(sourceAt, 0, sources[row.file]!);
      const line = Papa.unparse([[...data, String(row.row), reason ? review : kept, reason ?? ""]]);
      size += 2 + Buffer.byteLength(line);
      if (size > 5 * MiB) throw tooLarge();
      lines.push(line);
    }
  }
  return {
    name: "合并表.csv",
    mime: "text/csv",
    bytes: Buffer.from(lines.join("\r\n")),
    counts: counts(rows.length, winners.size, pending.size, reviewGroups),
  };
}

// Read the proposed delivery afresh. Match every cell to its source and verify each group's
// actual destinations, independently of the renderer, its selected rows, counters or digest.
export async function verifyLocalTables(files: readonly LocalTableFile[], rule: LocalTableRule, bytes: Buffer) {
  if (!bytes.length || bytes.length > 5 * MiB) throw mismatch();
  const { header, sourceAt, sources, rows, groups } = await inputs(files, rule);
  const output = delimited(bytes, ",", false);
  if (!same(output.shift() ?? [], header)) throw mismatch();
  const bySource = new Map(sources.map((name) => [name, new Map<string, DataRow>()]));
  for (const row of rows) bySource.get(sources[row.file]!)!.set(String(row.row), row);
  const delivered = new Map<DataRow, string>();
  let keptRows = 0,
    reviewGroups = 0;
  for (const data of output) {
    const reason = data.pop()!,
      status = data.pop()!,
      index = data.pop()!;
    const [source] = data.splice(sourceAt, 1);
    const row = bySource.get(source!)?.get(index);
    if (!row || delivered.has(row) || !same(data, row.values.map(csvLiteral)) || status !== (reason ? review : kept))
      throw mismatch();
    delivered.set(row, reason);
    if (!reason) keptRows++;
  }
  for (const [key, group] of groups) {
    const reason = wholeGroupReason(key, group, rule);
    if (reason) {
      if (group.some((r) => delivered.get(r) !== reason)) throw mismatch();
      reviewGroups++;
      continue;
    }
    const [first, ...rest] = group.toSorted((a, b) => rule.earliest ? a.stamp!.time - b.stamp!.time : b.stamp!.time - a.stamp!.time);
    const tied = rest.filter((r) => r.stamp!.time === first!.stamp!.time);
    const conflict = tied.some((r) => !same(r.values, first!.values));
    if (conflict) reviewGroups++;
    for (const row of group) {
      const expected = conflict ? tieReason(rule) : row === first ? "" : undefined;
      if (delivered.get(row) !== expected) throw mismatch();
    }
  }
  const evidence: Evidence[] = rows.map((r) => ({
    file: r.file,
    row: r.row,
    decision: !delivered.has(r) ? "drop" : delivered.get(r) ? "review" : "keep",
  }));
  return {
    counts: counts(rows.length, keptRows, delivered.size - keptRows, reviewGroups),
    sha256: createHash("sha256").update(bytes).digest("hex"),
    evidence,
  };
}
