import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkItems, ITEMS, requirementFacts } from "./lessons.ts";
import { verify } from "./acceptance.ts";
import { selectionCheck, selectionClashes, selectionContract, selectionProblem } from "./selection.ts";
import { validateChecks } from "./spec.ts";
import { looksLikeRowRule, selectionForTask, selectionRuleWords, selectionTable, UNREAD_RULE } from "./selection-input.ts";
import { handoverSpec, revisedSpec } from "../tasks.ts";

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
    if (!value || !("rows" in value)) throw new Error("expected a row selection");
    expect(value.path).toBe("out.json");
    expect(selectionProblem(value, JSON.stringify({ keep: ["A"], review: ["C"], ask: false }))).toBeUndefined();
    expect(selectionForTask(request)).toHaveProperty("error");
    expect(selectionForTask(task + "\n这次改按下单时间")).toHaveProperty("error");
    expect(selectionForTask(task.replace("客户、订单", "客户、批次"))).toHaveProperty("error");
    // R3 P2-5: still no row check, but named as unread so the owner hears it (never a silent run without one).
    expect(selectionForTask(task.replace("更新时间取最新", "更新时间取最新，但东区相反"))).toEqual({ unread: UNREAD_RULE });
    expect(selectionForTask(source)).toEqual(check(source));
  });
  // Flywheel S1/S4 (real base): earlier turns and later changes wrap the owner's table; the check must follow the
  // owner's current rule, or say it could not read it, never call the whole table "对不上".
  const request = "按客户分组，按更新时间取最新，时间相同时取序号最小，缺失单行核对。输出行标到 result.json。";
  const rows = ["客户|行标|序号|下单时间|更新时间", "甲|X1|2|2026-12-10T09:00+08:00|2026-12-12T09:00+08:00",
    "甲|X2|1|2026-12-11T09:00+08:00|2026-12-11T09:00+08:00", "乙|X3|3|2026-12-09T09:00+08:00|"];
  const simpleTask = request + "\n" + rows.join("\n");
  const verdict = (spec: string, answer: object) => {
    const v = selectionForTask(spec);
    if (!v || !("rows" in v)) throw new Error("expected a row selection, got " + JSON.stringify(v));
    return selectionProblem(v, JSON.stringify({ ...answer, ask: false }));
  };
  it("checks a complete fresh rule against an intact pointed table, never against a partial table or background", () => {
    const old = { said: simpleTask, answer: null, handed: [{ receipt: "T-1", title: "整理" }] };
    const text = "同一张表，按客户分组，改按下单时间取最新，时间相同时取序号最小，缺失单行核对，再做一份，输出行标到 result.json。";
    const spec = handoverSpec(text, [old]);
    expect(selectionTable(spec)).toBe(rows.join("\n"));
    expect(spec).not.toContain(request);
    expect(verdict(spec, { keep: ["X2", "X3"], review: [] })).toBeUndefined();
    expect(selectionForTask(handoverSpec(text.replace("按客户分组，", ""), [old]))).toHaveProperty("unread");
    for (const said of [simpleTask.replace("\n甲", "\n无法识别\n甲"), simpleTask + "\n" + Array(200).fill(rows[1]).join("\n")]) {
      expect(selectionForTask(handoverSpec(text, [{ ...old, said }]))).toHaveProperty("unread");
    }
    expect(selectionForTask(handoverSpec(text, [{ said: spec, answer: null }]))).toHaveProperty("unread");
  });
  it("hands over only the current rule table and its data, never the digest or an earlier table", () => {
    const current = "请按下面两张表核对。\n" + source;
    const wrapped = handoverSpec(current, [{ said: simpleTask, answer: "收到了" }]);
    expect(selectionTable(wrapped)).toBe(source);
    const next = revisedSpec(wrapped, 2, simpleTask);
    expect(selectionTable(next)).toBe(rows.join("\n"));
    expect(requirementFacts(next, [check()]).dedup?.columns).toEqual(["更新时间"]);
  });
  it("recovers after a complete replacement, never by applying a partial edit to stale rows", () => {
    const unknown = revisedSpec(simpleTask, 2, "甲另算，先等等");
    expect(selectionForTask(revisedSpec(unknown, 3, "取最早"))).toHaveProperty("unread");
    const replaced = revisedSpec(unknown, 3, source);
    expect(selectionForTask(replaced)).toEqual(check());
    expect(selectionTable(replaced)).toBe(source);
    expect(selectionForTask(revisedSpec("整理一下", 2, "每个客户只留一条\n" + rows.join("\n")))).toEqual({ unread: UNREAD_RULE });
  });
  it("keeps the final empty spreadsheet cell in the handover and across edits without padding short rows", () => {
    const pasted = simpleTask.replaceAll("|", "\t");
    for (const history of [[], [{ said: "你好", answer: "你好" }]]) {
      const task = handoverSpec(pasted + "\r\n", history);
      expect(verdict(task, { keep: ["X1"], review: ["X3"] })).toBeUndefined();
      expect(verdict(revisedSpec(task, 2, "取最早"), { keep: ["X2"], review: ["X3"] })).toBeUndefined();
      expect(selectionTable(task)).toBe(rows.join("\n").replaceAll("|", "\t"));
    }
    expect(selectionForTask(pasted.trim())).toHaveProperty("error");
    const back = handoverSpec("再用同一张表做一份", [{ said: pasted, answer: null, handed: [{ receipt: "T-1", title: "整理" }] }]);
    expect(back).toContain(rows.join("\n").replaceAll("|", "\t") + "\n用户：");
    expect(back).not.toContain(request);
  });
  it("records all missed categories independently of the twelve displayed rows and verifier wording", async () => {
    const ws = await mkdtemp(join(tmpdir(), "fly-selection-"));
    try {
      const c = check(["逐组去重结果：result.json", "地|比较列|取值|并列序号|缺失范围", "南|签收|最新|小|单行",
        "行标|地|序号|状态|签收", ...Array.from({ length: 12 }, (_, i) => "M" + i + "|南|1|单独核对|缺"),
        "K|南|1|有效|2026-01-01T00:00Z", "D|南|2|忽略|缺"].join("\n"));
      await writeFile(join(ws, c.path), JSON.stringify({ keep: ["D"], review: [], ask: false }));
      const result = (await verify(ws, [c], 0)).checks[0]!;
      expect(result.detail).not.toContain("第13行");
      const stored = JSON.parse(JSON.stringify({ ...result, detail: "文案已更新" }));
      expect(Object.fromEntries(checkItems([c], [stored]))).toEqual({
        [ITEMS.selectionKeep]: false, [ITEMS.selectionIgnore]: false, [ITEMS.selectionReview]: false, [ITEMS.selectionOutput]: true });
      expect(result.selection?.firstRow).toBe(1);
      expect(result.detail).toContain("另有 2 行");
      await writeFile(join(ws, c.path), "[]");
      const invalid = (await verify(ws, [c], 0)).checks[0]!;
      expect(invalid.selection).toEqual({ failed: ["output"] });
      expect(Object.fromEntries(checkItems([c], [invalid]))).toEqual({ [ITEMS.selectionOutput]: false });
      expect(JSON.stringify(result)).not.toContain("M11");
    } finally { await rm(ws, { recursive: true, force: true }); }
  });
  it("reads 按…去重 only with a complete, unambiguous policy", () => {
    const alternate = simpleTask.replace("按客户分组，按", "帮我把下面的表按客户去重：按");
    expect(selectionForTask(alternate)).toEqual(selectionForTask(simpleTask));
    expect(selectionForTask(alternate.replace("时间相同时取序号最小，", ""))).toEqual({ unread: UNREAD_RULE });
    expect(selectionForTask(alternate.replace("缺失单行核对", "缺失时先看其他列"))).toEqual({ unread: UNREAD_RULE });
  });
  it("reads the owner's own last line of a hand-over that carried earlier turns", () => {
    const history = [{ said: "你好", answer: "你好，有什么要办的？" }, { said: "按下单时间取最新那种你会吗", answer: "会的。" }];
    const wrapped = handoverSpec(simpleTask, history);
    expect(wrapped.split("\n")[0]).toMatch(/^用户在主会话里最后说/);
    expect(verdict(wrapped, { keep: ["X1"], review: ["X3"] })).toBeUndefined();
    expect(verdict(wrapped, { keep: ["X2"], review: ["X3"] })).toContain("错选");
    // An earlier turn's table is context, never the rule: the owner's current line has none.
    expect(selectionForTask(handoverSpec("帮我看看这个", [{ said: simpleTask, answer: null }]))).toBeUndefined();
    // A head and tail that do not quote the same words are not a hand-over of ours.
    expect(selectionForTask(wrapped.replace(/用户：按客户分组[^\n]*\n/, "用户：别的\n"))).toEqual({ unread: UNREAD_RULE });
  });
  // R3b N2 (probe Pa2): "按客户去重：按更新时间取最新" over a table got no row check and the receipt said nothing.
  it("R3b N2: a table with 去重 / 只留一条 / 保留最新 / a newest-or-oldest pick it cannot read is named as unread", () => {
    const table = "\n" + rows.join("\n");
    for (const words of ["帮我把下面的表按客户去重：按更新时间取最新，时间相同取序号小的，缺的单独核对。输出行标到 result.json。",
      "每个客户只留一条，看更新时间。", "下面这张表保留最新的记录就行", "按客户只保留一条最早下单的", "这张表取最晚更新的那行"])
      expect(looksLikeRowRule(words + table), words).toBe(true);
    // No table, or a table with no picking words, is not a row rule.
    for (const [words, withTable] of [["帮我把下面的表按客户去重", false], ["下面这张表转成 CSV", true], ["按客户分组统计金额", true]] as const)
      expect(looksLikeRowRule(words + (withTable ? table : "")), words).toBe(false);
    expect(selectionForTask("帮我把下面的表按客户去重：按更新时间取最新" + table)).toEqual({ unread: UNREAD_RULE });
    // A rule it reads is still a row check, not "unread".
    expect(selectionForTask(simpleTask)).toHaveProperty("rows");
  });
  it("follows a re-pasted block and a closed edit in words; a change it cannot read is named, not a table error", () => {
    const repasted = revisedSpec(simpleTask, 2, request.replace("更新时间", "下单时间") + "\n" + rows.join("\n"));
    expect(verdict(repasted, { keep: ["X2", "X3"], review: [] })).toBeUndefined();
    for (const lead of ["改一下：", "不对，按这个来：", "更正 "])
      expect(verdict(revisedSpec(simpleTask, 2, lead + request.replace("更新时间", "下单时间") + "\n" + rows.join("\n")), { keep: ["X2", "X3"], review: [] }), lead).toBeUndefined();
    // A lead-in is only stripped from a change, never from the first request (where 交办： is the main session's own marker).
    expect(selectionForTask("改一下：" + simpleTask)).toEqual({ unread: UNREAD_RULE });
    // Words with no row rule in them stay plain (no table, or no group and pick).
    for (const s of ["按客户分组汇总金额\n客户|金额\n甲|1", "取最新的那份发我", "每个客户留最新一条"]) expect(selectionForTask(s), s).toBeUndefined();
    for (const words of ["改成按下单时间取最新", "不对，改成按下单时间取最新。", "按下单时间取最新"]) {
      const v = revisedSpec(simpleTask, 2, words);
      expect(verdict(v, { keep: ["X2", "X3"], review: [] }), words).toBeUndefined();
      // The old answer (right for version 1) is now wrong: same header, same file name, different rows (P0-04).
      expect(verdict(v, { keep: ["X1"], review: ["X3"] }), words).toBeTruthy();
    }
    expect(verdict(revisedSpec(simpleTask, 2, "取最早"), { keep: ["X2"], review: ["X3"] })).toBeUndefined();
    expect(selectionForTask(revisedSpec(simpleTask, 2, "时间相同时取序号最大，缺失整组核对"))).toHaveProperty("rows");
    expect(verdict(revisedSpec(revisedSpec(simpleTask, 2, "改成按下单时间取最新"), 3, "改回按更新时间取最新"), { keep: ["X1"], review: ["X3"] })).toBeUndefined();
    // Not a rule edit: the check is not kept on the old rule, and the reason is recorded.
    for (const words of ["不对，我要 Excel", "改成按下单时间取最新，再加一列来源", "排序看下单那列"])
      expect(selectionForTask(revisedSpec(simpleTask, 2, words)), words).toHaveProperty("unread");
    // A column the table does not have is a question, not a guess.
    expect(selectionForTask(revisedSpec(simpleTask, 2, "改成按签收时间取最新"))).toHaveProperty("error");
    // A plain task and its changes stay plain.
    expect(selectionForTask(revisedSpec("把这两份表合并", 2, "改成按下单时间取最新"))).toBeUndefined();
    // Versions out of order are not guessed at.
    expect(selectionForTask(simpleTask + "\n\n【第 3 版修改，与上文冲突时以此为准】\n取最早")).toHaveProperty("unread");
  });
  // Flywheel S1 (real base r08b): "缺失单行核对" was read as "any empty cell"; the planner gets the judged rule in words.
  it("says the current rule in words: which column, which way, which tie, and that only that column can be missing", () => {
    expect(selectionRuleWords(simpleTask)).toMatch(/比较「更新时间」.*只有「更新时间」为空的行算缺失，只把这一行放进 review；别的列为空不算缺失/u);
    const changed = selectionRuleWords(revisedSpec(handoverSpec(simpleTask, [{ said: "你好", answer: null }]), 2, "改成按下单时间取最新，缺失整组核对"));
    expect(changed).toContain("只有「下单时间」为空的行算缺失，把这一组的有效行全部放进 review");
    expect(selectionRuleWords(revisedSpec(simpleTask, 2, "不对，我要 Excel"))).toBeUndefined();
    expect(selectionRuleWords("把这两份表合并")).toBeUndefined();
  });
  // Flywheel S1 (real base r04): the main Bot's check.mjs wanted an array in result.json; nothing could pass both.
  it("a plan may not judge the shape of the file the server checks rows in, nor read it in a script", () => {
    const plan = (checks: { kind: string; path?: string }[], files: { name: string; content: string }[] = []) => ({ checks, files });
    expect(selectionClashes(plan([{ kind: "file_exists", path: "result.json" },
      { kind: "csv_header", path: "other.csv" }], [{ name: "check.mjs", content: "read('other.csv')" }]), "result.json")).toEqual([]);
    // Flywheel S8 (real base r14b): the planner guessed "result.json 含 K1、K5"; both are tie losers that a right answer
    // leaves out, so no file could pass both. The server judges every row; the plan does not guess at its contents.
    const guessed = selectionClashes(plan([{ kind: "file_contains", path: "result.json", text: "K1" } as never]), "result.json");
    expect(guessed).toHaveLength(1);
    expect(guessed[0]).toContain('"field":"ask"');
    const clashes = selectionClashes(plan([{ kind: "json_field", path: "result.json", field: "rows" } as never, { kind: "csv_header", path: "result.json" }],
      [{ name: "check.mjs", content: "JSON.parse(readFileSync('result.json'))" }]), "result.json");
    expect(clashes).toHaveLength(3);
    // A check that agrees with the shape (ask is false) stays.
    expect(selectionClashes(plan([{ kind: "json_field", path: "result.json", field: "ask", equals: false } as never]), "result.json")).toEqual([]);
    expect(selectionClashes(plan([{ kind: "json_field", path: "result.json", field: "ask", equals: true } as never]), "result.json")).toHaveLength(1);
    expect(clashes.join("\n")).toContain('{"keep":[...],"review":[...],"ask":false}');
    expect(selectionContract("out/r.json")).toContain('{"keep":[要保留的行标],"review":[要单独核对的行标],"ask":false}');
  });
  // Flywheel S9 (real base r10, r11, r12c): checks that the sub-Bot copied the request into a side file proved nothing
  // about the rows and contradicted each other (a pasted line and CSV columns in one input.csv), withholding a right result.
  it("a plan may not check that the request was copied into another file", () => {
    const spec = revisedSpec(simpleTask, 2, "改成按下单时间取最新");
    const header = simpleTask.split("\n")[1]!, line = simpleTask.split("\n")[2]!;
    const plan = (checks: object[]) => ({ checks: checks as { kind: string; path?: string }[] });
    const copies = selectionClashes(plan([
      { kind: "csv_header", path: "input.csv", columns: header.split("|") },
      { kind: "file_contains", path: "input.csv", text: line },
      { kind: "file_contains", path: "核对说明.md", text: "改成按下单时间取最新" },
    ]), "result.json", spec);
    expect(copies).toHaveLength(3);
    expect(copies.join("\n")).toContain("抄");
    // Checks of what the sub-Bot made itself stay, and so does a short word that happens to be in the request.
    expect(selectionClashes(plan([{ kind: "file_contains", path: "说明.md", text: "keep" }, { kind: "file_contains", path: "说明.md", text: "客户" },
      { kind: "csv_header", path: "核对表.csv", columns: ["客户", "行标", "状态"] }, { kind: "file_exists", path: "input.csv" }]), "result.json", spec)).toEqual([]);
  });
  // Flywheel P0-18 (holds since ccbb923; regression only): the verdict comes from the file in the task folder, never
  // from what the sub-Bot said or what the owner was shown, so a display note can neither pass nor fail it.
  it("P0-18: a row check judges the workspace file only, whatever the reply or its display text says", async () => {
    const ws = await mkdtemp(join(tmpdir(), "flya-p018-"));
    try {
      const c = check();
      await writeFile(join(ws, "result.json"), JSON.stringify({ keep: ["B"], review: [], ask: false }));
      const wrongFile = await verify(ws, [c], 0, JSON.stringify(good));
      expect(wrongFile.verdict).toBe("FAILED");
      await writeFile(join(ws, "result.json"), JSON.stringify(good));
      const shown = "结果如下（本轮未核验）：\n```json\n{\"keep\":[],\"review\":[],\"ask\":true}\n```\n另外有个文件没读到。";
      const right = await verify(ws, [c], 0, shown);
      expect(right.verdict).toBe("PASSED");
      expect(right.checks[0]).toMatchObject({ path: "result.json", sha256: createHash("sha256").update(JSON.stringify(good)).digest("hex") });
    } finally { await rm(ws, { recursive: true, force: true }); }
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
  it("directs each repair against the file actually checked, without exposing row ids", () => {
    const detail = selectionProblem(check(), JSON.stringify({ keep: ["A", "C"], review: ["F"], ask: false }));
    expect(detail).toContain("第1行错选（从 keep 移除）");
    expect(detail).toContain("第2行漏选（加入 keep）");
    expect(detail).toContain("第3行独立核对遗漏（从 keep 移到 review）");
    expect(detail).toContain("第6行误送核对（从 review 移到 keep）");
    expect(detail).not.toMatch(/[A-I]/);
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
