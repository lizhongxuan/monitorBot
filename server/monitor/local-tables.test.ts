import { createHash } from "node:crypto";
import Papa from "papaparse";
import { describe, expect, it } from "vitest";
import { utils, write } from "xlsx";
import {
  MAX_FILES,
  localTableHeaders,
  mergeLocalTables,
  verifyLocalTables,
  type LocalTableFile,
} from "./local-tables.ts";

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
  it("recalculates from original rows when the owner switches to the earliest time",async()=>{
    const earliest={...rule,earliest:true as const};
    const first=await mergeLocalTables(files,earliest);
    const last=await mergeLocalTables(files,rule);
    expect(unpack(first.bytes)).toContainEqual(["007","11:00","09:00","甲.csv","1","合并结果",""]);
    expect((await verifyLocalTables(files,earliest,first.bytes)).counts).toEqual(counts);
    await expect(verifyLocalTables(files,earliest,last.bytes)).rejects.toThrow();
    await expect(verifyLocalTables(files,rule,first.bytes)).rejects.toThrow();
  });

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

  it("十店复验保留三组缺少更新时间和一组并列冲突，逐行可追溯",async()=>{
    const sources=Array.from({length:10},(_,i)=>file("店"+i+".csv",[
      "客户编号,更新时间,备注",
      (i===0?"007":i===1?"7":"店"+i)+",11:00,正式",
      ...(i===0?["A,,甲","B,12:00,乙","C,,丙","D,12:00,红","D,11:00,旧"]:[]),
      ...(i===9?["A,13:00,新","B,,丁","C,13:00,新","D,12:00,蓝","007,13:00,替换"]:[]),
    ].join("\n")));
    const first={...rule,sourceFirst:true};
    const {bytes}=await mergeLocalTables(sources,first);
    const result=await verifyLocalTables(sources,first,bytes);
    expect(result.counts).toEqual({inputRows:20,keptRows:10,reviewRows:9,reviewGroups:4,droppedRows:1});
    expect(result.evidence).toHaveLength(20);
    expect(result.evidence.filter(e=>e.decision==="review")).toHaveLength(9);
    const [head,...rows]=unpack(bytes);
    expect(head![0]).toBe("来源");
    for (const key of ["A","B","C","D"]) {
      const selected=rows.filter(r=>r[1]===key);
      expect(selected).toHaveLength(key==="D" ? 3 : 2);
      expect(selected.every(r=>r[5]==="需要核对")).toBe(true);
    }
    expect(rows.find(r=>r[1]==="007")?.[3]).toBe("替换");
    expect(rows.find(r=>r[1]==="7")?.[3]).toBe("正式");
    await expect(verifyLocalTables(sources,first,Buffer.from(bytes.toString().replace(",007,",",7,")))).rejects.toThrow();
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
    await expect(mergeLocalTables(Array(MAX_FILES + 1).fill(files[0]), rule)).rejects.toThrow();
  });

  it("merges 10 and 32 tables while preserving string IDs, sourceFirst, whole-group review, and catching bad drafts", async () => {
    expect(MAX_FILES).toBe(32);
    const tenFiles: LocalTableFile[] = Array.from({ length: 10 }, (_, i) =>
      file(
        `门店${i + 1}.csv`,
        [
          "客户编号,更新时间,金额",
          `007,10:${String(i).padStart(2, "0")},${100 + i}`,
          `7,09:${String(i).padStart(2, "0")},${200 + i}`,
          ...(i === 0 ? ["008,,300"] : i === 1 ? ["008,11:00,310"] : []),
          ...(i === 2 ? ["009,12:00,400"] : i === 3 ? ["009,12:00,401"] : []),
        ].join("\n"),
      ),
    );
    expect(await localTableHeaders(tenFiles)).toHaveLength(10);
    const merged10 = await mergeLocalTables(tenFiles, { ...rule, sourceFirst: true });
    const rows10 = unpack(merged10.bytes);
    expect(rows10[0]![0]).toBe("来源");
    const kept10 = rows10.slice(1).filter((r) => r[5] === "合并结果");
    expect(kept10.map((r) => [r[1], r[0], r[3]])).toEqual([
      ["007", "门店10.csv", "109"],
      ["7", "门店10.csv", "209"],
    ]);
    const review10 = rows10.slice(1).filter((r) => r[5] === "需要核对");
    expect(review10.map((r) => r[1])).toEqual(["008", "008", "009", "009"]);
    expect((await verifyLocalTables(tenFiles, { ...rule, sourceFirst: true }, merged10.bytes)).counts).toEqual({
      inputRows: 24,
      keptRows: 2,
      reviewRows: 4,
      reviewGroups: 2,
      droppedRows: 18,
    });
    // Corrupt one cell in the draft and verify independent cell-by-cell verifier catches it.
    const badDraft = structuredClone(rows10);
    badDraft[1]![3] = "999";
    await expect(
      verifyLocalTables(tenFiles, { ...rule, sourceFirst: true }, Buffer.from(Papa.unparse(badDraft))),
    ).rejects.toThrow();

    // Verify 32 tables (exact MAX_FILES cap) succeed and verify cleanly.
    const thirtyTwoFiles: LocalTableFile[] = Array.from({ length: 32 }, (_, i) =>
      file(`店${String(i + 1).padStart(2, "0")}.csv`, `客户编号,更新时间\n007,10:${String(i).padStart(2, "0")}\n7,09:00`),
    );
    expect(await localTableHeaders(thirtyTwoFiles)).toHaveLength(32);
    const merged32 = await mergeLocalTables(thirtyTwoFiles, rule);
    const verified32 = await verifyLocalTables(thirtyTwoFiles, rule, merged32.bytes);
    expect(verified32.counts).toEqual({
      inputRows: 64,
      keptRows: 2,
      reviewRows: 0,
      reviewGroups: 0,
      droppedRows: 62,
    });
  });
});
