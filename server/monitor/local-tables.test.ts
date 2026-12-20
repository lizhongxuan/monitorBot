import { createHash } from "node:crypto";
import Papa from "papaparse";
import { describe, expect, it } from "vitest";
import { utils, write } from "xlsx";
import { localTableHeaders, mergeLocalTables, verifyLocalTables, type LocalTableFile } from "./local-tables.ts";

const file = (name: string, data: string): LocalTableFile => ({ name, bytes: Buffer.from(data) });
const header = ["客户编号", "下单时间", "更新时间"];
const files = [
  file("甲.csv", "\uFEFF客户编号,下单时间,更新时间\r\n007,11:00,09:00\r\n008,09:00,\r\n"),
  file("乙.tsv", "客户编号\t下单时间\t更新时间\n007\t08:00\t10:00\n008\t10:00\t11:00\n7\t08:00\t08:30"),
];
const rule = { groupBy: "客户编号", latestBy: "更新时间", sourceFirst: false };
const counts = { inputRows: 5, keptRows: 2, reviewRows: 2, reviewGroups: 1, droppedRows: 1 };
const unpack = (bytes: Buffer) => Papa.parse<string[]>(bytes.toString(), { delimiter: ",", skipEmptyLines: true }).data;
const expected = [
  [...header, "来源", "来源行号", "处理结果", "核对原因"],
  ["007", "08:00", "10:00", "乙.tsv", "1", "合并结果", ""],
  ["7", "08:00", "08:30", "乙.tsv", "3", "合并结果", ""],
  ["008", "09:00", "", "甲.csv", "2", "需要核对", "同组缺少更新时间"],
  ["008", "10:00", "11:00", "乙.tsv", "2", "需要核对", "同组缺少更新时间"],
];

describe("local table merge and acceptance", () => {
  it("preserves text IDs, records every source row and rechecks a source-first revision", async () => {
    const originals = files.map((f) => Buffer.from(f.bytes));
    expect(await localTableHeaders(files)).toEqual([header, header]);
    const result = await mergeLocalTables(files, rule);
    expect(result).toMatchObject({ name: "合并表.csv", mime: "text/csv", counts });
    expect(unpack(result.bytes)).toEqual(expected);
    const verified = await verifyLocalTables(files, rule, result.bytes);
    expect(verified).toEqual({
      counts,
      sha256: createHash("sha256").update(result.bytes).digest("hex"),
      evidence: [
        { file: 0, row: 1, decision: "drop" },
        { file: 0, row: 2, decision: "review" },
        { file: 1, row: 1, decision: "keep" },
        { file: 1, row: 2, decision: "review" },
        { file: 1, row: 3, decision: "keep" },
      ],
    });
    const revisedRule = { ...rule, sourceFirst: true };
    const revised = await mergeLocalTables(files, revisedRule);
    expect(unpack(revised.bytes)).toEqual(expected.map((row) => [row[3], ...row.slice(0, 3), ...row.slice(4)]));
    expect((await verifyLocalTables(files, revisedRule, revised.bytes)).counts).toEqual(counts);
    await expect(verifyLocalTables(files, revisedRule, result.bytes)).rejects.toThrow();
    await expect(verifyLocalTables(files, { ...rule, latestBy: "下单时间" }, result.bytes)).rejects.toThrow();
    expect(files.map((f) => f.bytes)).toEqual(originals);
  });

  it("checks the proposed bytes against the originals, including the four counterexamples in §11.1", async () => {
    const check = (rows: string[][]) => verifyLocalTables(files, rule, Buffer.from(Papa.unparse(rows)));
    expect((await check(expected)).counts).toEqual(counts);
    for (const corrupt of [
      (r: string[][]) => {
        r[1] = ["007", "11:00", "09:00", "甲.csv", "1", "合并结果", ""];
      },
      (r: string[][]) => {
        r[2]![0] = "007";
      },
      (r: string[][]) => {
        r.splice(4, 1);
      },
      (r: string[][]) => {
        r[3]![3] = "乙.tsv";
        r[4]![3] = "甲.csv";
      },
      (r: string[][]) => {
        r[3]![6] = "";
      },
      (r: string[][]) => {
        r[1]![4] = "2";
      },
      (r: string[][]) => {
        r.push(r[1]!);
      },
    ]) {
      const changed = structuredClone(expected);
      corrupt(changed);
      await expect(check(changed)).rejects.toThrow();
    }
  });

  it("reviews conflicting latest ties, missing groups and invalid dates, while dropping exact duplicates", async () => {
    const sources = [
      file(
        "A.csv",
        "客户编号,更新时间,备注\na,09:00,旧\na,10:00,蓝\nb,10:00,同\nc,缺失,甲\nd,2026-02-30,乙\n,11:00,匿名",
      ),
      file("B.csv", "客户编号,更新时间,备注\na,10:00,红\nb,10:00,同\nc,08:30,乙\nd,2026-02-28,乙\n,09:00,匿名"),
    ];
    const { bytes } = await mergeLocalTables(sources, rule);
    const rows = unpack(bytes).slice(1);
    expect(rows.map((r) => r[2])).toEqual(["同", "旧", "蓝", "甲", "乙", "匿名", "红", "乙", "乙", "匿名"]);
    expect(rows.slice(1).every((r) => r[5] === "需要核对" && r[6])).toBe(true);
    expect(rows[1]![6]).toContain("并列");
    expect((await verifyLocalTables(sources, rule, bytes)).counts).toEqual({
      inputRows: 11,
      keptRows: 1,
      reviewRows: 9,
      reviewGroups: 5,
      droppedRows: 1,
    });
    await expect(
      verifyLocalTables(sources, rule, Buffer.from(Papa.unparse(unpack(bytes).filter((r) => r[2] !== "旧")))),
    ).rejects.toThrow();
  });

  it("compares absolute instants and declines mixed calendar/clock values", async () => {
    const sources = [
      file("a.csv", "客户编号,更新时间\n001,2026-12-01T00:15+05:45\n002,08:10\n003,2026-02-27 23:01:02"),
      file("b.csv", "客户编号,更新时间\n001,2026-11-30T18:40Z\n002,2026-02-20 11:00\n003,2026-02-28 00:00:00"),
    ];
    const { bytes } = await mergeLocalTables(sources, rule);
    const { evidence } = await verifyLocalTables(sources, rule, bytes);
    expect(evidence.map((e) => e.decision)).toEqual(["drop", "review", "drop", "keep", "review", "keep"]);
  });

  it("keeps all columns by name and protects formulas, quoted newlines, original metadata and repeated filenames", async () => {
    const sources = [
      file("=x.csv", '客户编号,更新时间,来源,说明\r\n0001,10:00,旧来源,"甲,乙\r\n""引号"""'),
      file("=x.csv", "更新时间,客户编号,金额,说明\n09:00,1,-12.5, =1+1"),
    ];
    const { bytes } = await mergeLocalTables(sources, rule);
    const [head, a, b] = unpack(bytes);
    expect(head!.slice(0, 5)).toEqual(["客户编号", "更新时间", "来源", "说明", "金额"]);
    expect(new Set(head).size).toBe(head!.length);
    expect(a!.slice(0, 5)).toEqual(["0001", "10:00", "旧来源", '甲,乙\r\n"引号"', ""]);
    expect(b!.slice(0, 5)).toEqual(["1", "09:00", "", "' =1+1", "-12.5"]);
    expect(a![5]).not.toBe(b![5]);
    expect(a![5]).toMatch(/^'=x/);
    await verifyLocalTables(sources, rule, bytes);
    await expect(
      verifyLocalTables(sources, rule, Buffer.from(bytes.toString().replace("' =1", " =1"))),
    ).rejects.toThrow();
  });

  it("protects formula-like header names in review reasons and leaves text IDs distinct after escaping", async () => {
    const sources = [
      file("a.csv", "编号,=时间,备注\n=1,10:15,红\n'=1,09:00,黄"),
      file("b.csv", "编号,=时间,备注\n=1,10:15,蓝"),
    ];
    const options = { groupBy: "编号", latestBy: "=时间", sourceFirst: false };
    const { bytes } = await mergeLocalTables(sources, options);
    const table = unpack(bytes);
    expect(table.flat().some((c) => c.startsWith("="))).toBe(false);
    expect(table[1]![0]).not.toBe(table[2]![0]);
    await verifyLocalTables(sources, options, bytes);
  });

  it("reads a single XLSX sheet with zero-padded IDs and real Excel times, refuses untrusted formula results", async () => {
    const sheet = utils.aoa_to_sheet([header, [7, "08:00", 0.5]]);
    sheet.A2.z = "000";
    sheet.C2.z = "hh:mm";
    const book = utils.book_new();
    utils.book_append_sheet(book, sheet, "客户");
    const input = () => [files[0]!, { name: "乙.xlsx", bytes: write(book, { type: "buffer", compression: true }) }];
    const sources = input();
    expect(await localTableHeaders(sources)).toEqual([header, header]);
    const { bytes } = await mergeLocalTables(sources, rule);
    expect(unpack(bytes)[1]!.slice(0, 4)).toEqual(["007", "08:00", "12:00", "乙.xlsx"]);
    expect((await verifyLocalTables(sources, rule, bytes)).counts.keptRows).toEqual(1);
    sheet.C2.f = "6/12";
    await expect(mergeLocalTables(input(), rule)).rejects.toThrow(/公式/);
    delete sheet.C2.f;
    utils.book_append_sheet(book, sheet, "其他");
    await expect(mergeLocalTables(input(), rule)).rejects.toThrow(/工作表/);
  });

  it("refuses incomplete or unsupported inputs without echoing their data", async () => {
    for (const bad of [
      file("甲.csv", "客户编号,更新时间,更新时间\n1,08:00,09:00"),
      file("甲.csv", "客户编号,更新时间\n1,08:00,秘密"),
      file("甲.csv", '客户编号,更新时间\n1,"秘密'),
      file("甲.csv", "客户编号,下单时间\n1,秘密"),
      file("甲.xls", "客户编号,更新时间\n1,秘密"),
      file("甲.xlsx", "秘密"),
      { name: "甲.csv", bytes: Buffer.from([0xff, 0xfe]) },
      { name: "甲.csv", bytes: Buffer.alloc(8 * 1024 * 1024 + 1) },
    ])
      await expect(mergeLocalTables([bad, files[1]!], rule)).rejects.toThrow(/^(?!.*秘密).+/);
    await expect(mergeLocalTables(files, { ...rule, latestBy: rule.groupBy })).rejects.toThrow();
    await expect(mergeLocalTables(files, { ...rule, latestBy: "" })).rejects.toThrow();
    await expect(mergeLocalTables(Array(9).fill(files[0]), rule)).rejects.toThrow();
  });
});
