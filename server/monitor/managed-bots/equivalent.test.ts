import { describe, expect, it } from "vitest";
import { selectionCheck, selectionProblem, type SelectionCheck } from "./selection.ts";
import { handoverSpec, revisedSpec } from "../tasks.ts";
import { ITEMS } from "./lessons.ts";
import { buildEquivalent, EQUIVALENT_VERSION, verifyEquivalent, type Equivalent } from "./equivalent.ts";

// 数据飞轮第四版 7.5 step 2 「先用本地代码重建虚构等价物并验证能复现」, in the shape of 1.3's smallest regression data:
// two time columns that pick opposite rows, and a row without the compared time goes to review.

// 1.3: the owner said 按更新时间; the sub-Bot picked by 下单时间.
const ORIGINAL = "按客户分组，按更新时间取最新一行，时间相同取序号大，缺失单行核对。输出行标到 merged.json。\n行标|客户|序号|下单时间|更新时间|来源\n" +
  "r1|A|1|2026-12-10T00:00:00Z|2026-12-12T00:00:00Z|甲\nr2|A|2|2026-12-11T00:00:00Z|2026-12-11T00:00:00Z|乙\nr3|B|3|2026-12-09T00:00:00Z|缺|乙";
const KEEP_MISS = { items: [ITEMS.selectionKeep], detail: "从数据表首条记录算起，第1行漏选，第2行错选。请按组复核。" };

const cells = (spec: string) => spec.split(/\r?\n/).flatMap(l => l.split("|").map(c => c.trim())).filter(Boolean);
const dataLines = (spec: string) => { const lines = spec.split(/\r?\n/); return lines.slice(lines.findLastIndex(l => l.startsWith("行标|")) + 1); };
const reorder = (spec: string, order: (rows: string[]) => string[]) => {
  const lines = spec.split(/\r?\n/), at = lines.findLastIndex(l => l.startsWith("行标|")) + 1;
  return [...lines.slice(0, at), ...order(lines.slice(at))].join("\n");
};

describe("飞轮 B2: a made-up row-selection case that reproduces a real miss", () => {
  it("1.3: the wrong pick fails on the made-up table, the right answer passes, any row order gives the same, and nothing of the task is in it", () => {
    const eq = buildEquivalent(ORIGINAL, KEEP_MISS) as Equivalent;
    expect(eq).toMatchObject({ version: EQUIVALENT_VERSION, covers: [ITEMS.selectionKeep] });
    expect(eq.check).toMatchObject({ kind: "row_selection", path: eq.path });
    expect(selectionProblem(eq.check, eq.right)).toBeUndefined();
    expect(selectionProblem(eq.check, eq.wrong)).toMatch(/错选|漏选/);
    // The rule is the frozen one: 更新时间, latest, tie on the higher number, a missing time alone to review.
    expect(eq.spec).toContain("|更新时间|最新|大|单行");
    // Two time columns that pick opposite rows, and one row without the compared time that goes to review.
    expect(JSON.parse(eq.right).review).toHaveLength(1);
    expect(JSON.parse(eq.right).keep).not.toEqual(JSON.parse(eq.wrong).keep);
    for (const order of [(r: string[]) => [...r].reverse(), (r: string[]) => [...r.slice(1), r[0]!]]) {
      const shuffled = selectionCheck(reorder(eq.spec, order)) as SelectionCheck;
      expect(selectionProblem(shuffled, eq.right)).toBeUndefined();
      expect(selectionProblem(shuffled, eq.wrong)).toMatch(/错选|漏选/);
    }
    expect(verifyEquivalent(eq, ORIGINAL)).toEqual([]);
    // Nothing of the task: no customer, value, row id, row, path or source.
    const mine = new Set(cells(eq.spec));
    for (const v of ["A", "B", "r1", "r2", "r3", "甲", "乙", "2026-12-10T00:00:00Z", "2026-12-12T00:00:00Z"]) expect(mine.has(v), v).toBe(false);
    for (const line of dataLines(ORIGINAL)) expect(eq.spec).not.toContain(line);
    expect(eq.spec).not.toContain("merged.json");
    expect(eq.prompt).toContain(eq.spec);
    // Deterministic: the same miss gives the same case.
    expect(buildEquivalent(ORIGINAL, KEEP_MISS)).toEqual(eq);
  });

  it("uses the current rule of a revised handover for the synthetic regression", () => {
    const spec = revisedSpec(handoverSpec(ORIGINAL, [{ said: "上一件事", answer: null }]), 2, "改成按下单时间取最早");
    const eq = buildEquivalent(spec, KEEP_MISS) as Equivalent;
    expect(eq.spec).toContain("|下单时间|最早|大|单行");
    expect(verifyEquivalent(eq, spec)).toEqual([]);
    expect(buildEquivalent(revisedSpec(ORIGINAL, 2, "甲另算"), KEEP_MISS)).toHaveProperty("why");
  });

  it("takes the rule of the group the failed row belongs to, with its own direction, tie and missing scope", () => {
    const spec = "合并两张表\n逐组去重结果：out/merged.json\n客户|比较列|取值|并列序号|缺失范围\n甲客|更新时间|最新|大|单行\n乙客|下单时间|最早|小|整组\n" +
      "行标|客户|序号|状态|下单时间|更新时间\na1|甲客|1|有效|2026-01-01T00:00:00Z|2026-01-05T00:00:00Z\na2|甲客|2|有效|2026-01-02T00:00:00Z|2026-01-04T00:00:00Z\n" +
      "b1|乙客|1|有效|2026-01-03T00:00:00Z|2026-01-01T00:00:00Z\nb2|乙客|2|有效|2026-01-02T00:00:00Z|2026-01-09T00:00:00Z";
    expect(selectionCheck(spec)).toMatchObject({ kind: "row_selection" });
    const eq = buildEquivalent(spec, { items: [ITEMS.selectionKeep], detail: "从数据表首条记录算起，第3行错选，第4行漏选。请按组复核。" }) as Equivalent;
    expect(buildEquivalent(spec, { items: [ITEMS.selectionKeep], detail: "文案已更新", firstRow: 3 })).toEqual(eq);
    expect(buildEquivalent(spec, { ...KEEP_MISS, firstRow: 99 })).toHaveProperty("why");
    expect(eq.spec).toContain("|下单时间|最早|小|整组");
    expect(eq.spec).not.toContain("|更新时间|最新|大|单行");
    expect(verifyEquivalent(eq, spec)).toEqual([]);
    for (const v of ["甲客", "乙客", "a1", "b2"]) expect(cells(eq.spec)).not.toContain(v);
  });

  it("a missed review, a row that should be ignored, and both kinds at once each come back as the same failed items", () => {
    const review = buildEquivalent(ORIGINAL, { items: [ITEMS.selectionReview], detail: "从数据表首条记录算起，第3行比较列缺失应核对。请按组复核。" }) as Equivalent;
    expect(selectionProblem(review.check, review.wrong)).toMatch(/应核对|核对遗漏/);
    expect(selectionProblem(review.check, review.wrong)).not.toMatch(/错选|漏选/);
    expect(verifyEquivalent(review, ORIGINAL)).toEqual([]);
    const ignored = buildEquivalent(ORIGINAL, { items: [ITEMS.selectionIgnore], detail: "从数据表首条记录算起，第4行应忽略。请按组复核。" }) as Equivalent;
    expect(ignored.spec).toContain("|忽略|");
    expect(selectionProblem(ignored.check, ignored.wrong)).toContain("应忽略");
    expect(verifyEquivalent(ignored, ORIGINAL)).toEqual([]);
    const both = buildEquivalent(ORIGINAL, { items: [ITEMS.selectionKeep, ITEMS.selectionReview],
      detail: "从数据表首条记录算起，第1行漏选，第2行错选，第3行比较列缺失应核对。请按组复核。" }) as Equivalent;
    expect(both.covers).toEqual([ITEMS.selectionKeep, ITEMS.selectionReview]);
    expect(selectionProblem(both.check, both.wrong)).toMatch(/错选|漏选/);
    expect(selectionProblem(both.check, both.wrong)).toMatch(/应核对|核对遗漏/);
    expect(verifyEquivalent(both, ORIGINAL)).toEqual([]);
  });

  it("earliest instead of latest, the lower number on a tie, a whole group to review: still opposite picks and the same verdicts", () => {
    const spec = "按客户、仓库分组，按到货时间取最早一行，并列时取序号小，比较时间缺失整组核对。输出行标到 pick.json。\n行标|客户|仓库|序号|到货时间|签收时间\n" +
      "k1|甲|北|1|2026-03-02T00:00:00Z|2026-03-01T00:00:00Z\nk2|甲|北|2|2026-03-01T00:00:00Z|2026-03-05T00:00:00Z";
    const eq = buildEquivalent(spec, { items: [ITEMS.selectionKeep], detail: "从数据表首条记录算起，第1行错选，第2行漏选。请按组复核。" }) as Equivalent;
    expect(eq.spec).toContain("|到货时间|最早|小|整组");
    expect(eq.spec.split("\n").find(l => l.startsWith("行标|"))).toContain("签收时间");
    expect(verifyEquivalent(eq, spec)).toEqual([]);
  });

  it("picks other made-up names when the task used the first choices, so no cell of the task comes back", () => {
    const busy = "按客户分组，按更新时间取最新一行，时间相同取序号大，缺失单行核对。输出行标到 result.json。\n行标|客户|序号|下单时间|更新时间\n" +
      "x1|组甲|1|2031-01-01T08:00:00Z|2031-01-02T08:00:00Z\nx2|组乙|2|2031-01-03T08:00:00Z|2031-01-04T08:00:00Z";
    const eq = buildEquivalent(busy, { items: [ITEMS.selectionKeep], detail: "从数据表首条记录算起，第1行漏选。请按组复核。" }) as Equivalent;
    // Only the schema (column names), the status words and small sequence numbers may be shared.
    const schema = new Set(["行标", "客户", "序号", "状态", "下单时间", "更新时间", "有效", "1", "2", "3", "4", "5"]);
    const theirs = new Set(cells(busy));
    expect(cells(eq.spec).filter(c => theirs.has(c) && !schema.has(c))).toEqual([]);
    for (const v of ["x1", "x2", "组甲", "组乙", "2031-01-01T08:00:00Z"]) expect(cells(eq.spec)).not.toContain(v);
    expect(eq.path).not.toBe("result.json");
    expect(verifyEquivalent(eq, busy)).toEqual([]);
  });

  it("refuses what cannot be made up honestly, and says why", () => {
    expect(buildEquivalent(ORIGINAL, { items: [ITEMS.selectionOutput], detail: "结果须为单个 JSON 对象，keep 和 review 是互不重复的行标字符串数组，ask 为 false。" }))
      .toEqual({ why: expect.stringContaining("格式") });
    expect(buildEquivalent(ORIGINAL, { items: [], detail: "" })).toEqual({ why: expect.stringContaining("没有选行失败项") });
    expect(buildEquivalent(ORIGINAL, { items: [ITEMS.selectionKeep, "v1:csv_header"], detail: KEEP_MISS.detail })).toEqual({ why: expect.stringContaining("非选行") });
    expect(buildEquivalent("导出订单，含客户名称列", KEEP_MISS)).toEqual({ why: expect.stringContaining("规则") });
    // A table where the compared column is the only time: still two opposite picks, the decoy is made up.
    const one = "按客户分组，按更新时间取最新一行，时间相同取序号大，缺失单行核对。输出行标到 o.json。\n行标|客户|序号|更新时间\nr1|A|1|2026-01-01T00:00:00Z";
    const eq = buildEquivalent(one, { items: [ITEMS.selectionKeep], detail: "从数据表首条记录算起，第1行漏选。请按组复核。" }) as Equivalent;
    expect(eq.spec.split("\n").find(l => l.startsWith("行标|"))).toContain("对照时间");
    expect(verifyEquivalent(eq, one)).toEqual([]);
  });

  it("verification catches a case that does not reproduce the miss, an answer that does not pass, and a cell of the task", () => {
    const eq = buildEquivalent(ORIGINAL, KEEP_MISS) as Equivalent;
    expect(verifyEquivalent({ ...eq, wrong: eq.right }, ORIGINAL)).toEqual([expect.stringContaining("错误产物没有判失败")]);
    expect(verifyEquivalent({ ...eq, right: eq.wrong }, ORIGINAL)).toEqual(expect.arrayContaining([expect.stringContaining("正确答案没有通过")]));
    const leaked = { ...eq, spec: eq.spec.replace("\n", "\n参考 r1\n") };
    expect(verifyEquivalent(leaked, ORIGINAL)).toEqual(expect.arrayContaining([expect.stringContaining("原任务")]));
    // Only a keep miss on the made-up table, while the task also missed reviews: not the same failure.
    expect(verifyEquivalent({ ...eq, covers: [ITEMS.selectionKeep, ITEMS.selectionReview] }, ORIGINAL))
      .toEqual(expect.arrayContaining([expect.stringContaining("没有复现")]));
  });
});
