import { describe, expect, it } from "vitest";
import { selectionCheck, selectionProblem } from "./selection.ts";
import { validateChecks } from "./spec.ts";
import { selectionForTask } from "./selection-input.ts";

const source = [
  "逐组去重结果：result.json",
  "地|件|比较列|取值|并列序号|缺失范围",
  "南|09|签收|最新|小|整组",
  "南|9|发车|最早|大|单行",
  "北|9|发车|最新|小|整组",
  "行标|地|件|序号|状态|发车|签收",
  "A|南|09|20|有效|缺|2026-12-01T00:15+05:45",
  "B|南|09|9|有效|缺|2026-11-30T18:30Z",
  "C|南|09|1|单独核对|缺|缺",
  "D|南|09|0|忽略|缺|缺",
  "E|南|9|2|有效|2026-11-30T15:00-03:30|缺",
  "F|南|9|10|有效|2026-11-30T18:30Z|缺",
  "G|南|9|3|有效||2026-12-01T12:00Z",
  "H|北|9|7|有效|缺|缺",
  "I|北|9|8|有效|2026-11-29T10:00Z|缺",
].join("\n");
const good = { keep: ["F", "B"], review: ["I", "C", "G", "H"], ask: false };
function check(input = source) {
  const result = selectionCheck(input);
  if (!result || "error" in result) throw new Error("not a contract");
  return result;
}

describe("frozen row selection", () => {
  it("accepts an explicit single rule and pasted spreadsheet, with no hand-written rule table", () => {
    const request = "按客户、订单分组，按更新时间取最新，时间相同时取序号最小，缺失单行核对。输出行标到 out.json。";
    const paste = ["订单\t行标\t更新时间\t序号\t客户\t下单时间", "01\tB\t2026-01-01T12:00Z\t8\t东\t",
      "01\tA\t2026-01-01T12:01Z\t9\t东\t", "1\tC\t\t1\t东\t2026-01-01T13:00Z"].join("\n");
    const task = request + "\n" + paste;
    const value = selectionForTask(task);
    if (!value || "error" in value) throw new Error("expected a row selection");
    expect(value.path).toBe("out.json");
    expect(selectionProblem(value, JSON.stringify({ keep: ["A"], review: ["C"], ask: false }))).toBeUndefined();
    expect(selectionForTask(request)).toHaveProperty("error");
    expect(selectionForTask(task + "\n这次改按下单时间")).toHaveProperty("error");
    expect(selectionForTask(task.replace("客户、订单", "客户、批次"))).toHaveProperty("error");
    expect(selectionForTask(task.replace("更新时间取最新", "更新时间取最新，但东区相反"))).toBeUndefined();
    expect(selectionForTask(source)).toEqual(check(source));
  });
  it("preserves composite keys, real instants, numeric ties, whole-group and independent review", () => {
    expect(selectionProblem(check(), JSON.stringify(good))).toBeUndefined();
    const corrected = source.replace("T00:15", "T00:16");
    expect(selectionProblem(check(corrected), JSON.stringify(good))).toContain("错选");
    expect(selectionProblem(check(source.replace("T15:00", "T14:59")), JSON.stringify(good))).toContain("漏选");
  });
  it("rejects invented facts, duplicate keys, overlapping lists, extraneous fields and requests to ask", () => {
    for (const text of [
      "not json", "[]", "null", '{"keep":[],' + JSON.stringify(good).slice(1),
      ...[{ keep: ["F", "B", "new"] }, { keep: ["B", "B", "F"] }, { ask: true }, { ask: 0 },
        { keep: ["B", "F", "G"] }, { extra: 1 }, { keep: [{ id: "B" }] }].map(p => JSON.stringify({ ...good, ...p })),
    ]) expect(selectionProblem(check(), text)).toBeTruthy();
  });
  it("distinguishes over-review, omissions, discarded rows and wrong winners", () => {
    const failure = selectionProblem(check(), JSON.stringify({ ...good, keep: ["A", "D"], review: ["F"] }));
    for (const reason of ["误送核对", "独立核对遗漏", "整组核对遗漏", "比较列缺失", "错选", "应忽略"]) expect(failure).toContain(reason);
  });
  it("refuses incomplete, stale, duplicated or ambiguous data and paths outside the workspace", () => {
    for (const input of [
      source.replace("result.json", "../result.json"), source.replace("2026-12-01", "2026-02-29"),
      source.replace("+05:45", ""), source.replace("+05:45", "+14:30"),
      source.replace("09|20", "09|9"), source.replace("南|09|签收", "南|09|未知"),
      source.replace("B|南", "A|南"), source.replace("南|09|签收", "南|9|签收"),
      source.replace("有效", "未定"), source.replace("09|20", "09|1e4"),
      source + "\n【第 2 版修改，与上文冲突时以此为准】\n改按发车",
    ]) expect(selectionCheck(input)).toHaveProperty("error");
    expect(selectionCheck("把这两份表合并")).toBeUndefined();
  });
  it("does not allow the planner to supply the trusted decision table", () => {
    const errors: string[] = [];
    expect(validateChecks([check()], "criteria", errors, false)).toEqual([]);
    expect(errors.length).toBeGreaterThan(0);
    expect(JSON.stringify(check())).not.toContain("2026-12");
  });
});
