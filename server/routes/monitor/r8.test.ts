import { describe, expect, it } from "vitest";
import { TASK_COUNT_QUESTION, taskCountAnswer } from "./chat.ts";
import { distinctTitles } from "../../monitor/tasks.ts";

describe("R8 sibling tasks keep apart", () => {
  it("a shared first clause gets the item's own word, else its number; distinct titles stay", () => {
    expect(distinctTitles(["git init 一个仓库，建分支 f1 提交 a.txt", "git init 一个仓库，建分支 f2 提交 b.txt"]))
      .toEqual(["git init 一个仓库 · f1", "git init 一个仓库 · f2"]);
    expect(distinctTitles(["整理一下邮件，按发件人", "整理一下邮件，按日期"])).toEqual(["整理一下邮件，按发件人", "整理一下邮件，按日期"]);
    expect(distinctTitles(["写一份周报。给老板看", "写一份周报。给团队看"])).toEqual(["写一份周报（第 1 件）", "写一份周报（第 2 件）"]);
  });
});

describe("R8 how many things did I hand you", () => {
  it("is recognised in the usual ways and not in other questions", () => {
    for (const q of ["现在一共交给你几件事？", "我交给你多少件了", "你手上有几件", "总共几件事"]) expect(TASK_COUNT_QUESTION.test(q), q).toBe(true);
    for (const q of ["帮我写一件事的总结", "这件事做完了吗", "几点了"]) expect(TASK_COUNT_QUESTION.test(q), q).toBe(false);
  });
  it("counts from the task records and lists the open ones", () => {
    expect(taskCountAnswer([])).toBe("你还没有交给我要动手做的事。");
    const text = taskCountAnswer([
      { receipt: "T-000003", title: "写便签", status: "RUNNING", acceptance: "NONE" },
      { receipt: "T-000002", title: "导出", status: "NEEDS_CONFIRM", acceptance: "NONE" },
      { receipt: "T-000001", title: "订单", status: "DONE", acceptance: "PASSED" },
    ]);
    expect(text).toMatch(/^你交给我的事一共 3 件：在做 1、等你决定 1、已完成 1。/);
    expect(text).toContain("「写便签」· 在做");
    expect(text).not.toContain("「订单」");
    // Test cases G1 (X4): no task numbers and no 子会话 in the main session.
    expect(text).not.toMatch(/T-\d|子会话/);
    // O6/P8: a pause still waiting for its receipt is 暂停中, never 已暂停.
    expect(taskCountAnswer([{ receipt: "T-000005", title: "五子棋", status: "PAUSING", acceptance: "NONE" }])).toMatch(/一共 1 件：暂停中 1。\n- 「五子棋」· 暂停中/);
    // Retest E P2: a cancelled one is 已取消, not 在做.
    expect(taskCountAnswer([{ receipt: "T-000004", title: "取消的", status: "CANCELLED", acceptance: "NONE" }])).toMatch(/一共 1 件：已取消 1。/);
  });
});
