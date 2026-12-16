import { describe, expect, it } from "vitest";
import { invalidateAsk, lessonMeta, lessonsFoot, lessonsHeader, scorecardCells, scorecardNote, type SubBotRecordView } from "./subbot-record";

const view = (over: Partial<SubBotRecordView> = {}): SubBotRecordView => ({ capability: "order-export",
  scorecard: { tasks: 12, firstPass: 8, reworks: 6, lastFailedAt: null }, lessons: [], total: 6, invalidated: 0, retired: 0, ...over });

describe("D6/D7 sub-Bot page words (design draft roleBotPage)", () => {
  it("the scorecard is four fixed numbers, no rates; under 20 tasks it says the numbers are only a reference", () => {
    expect(scorecardCells(view().scorecard)).toEqual([["任务数", "12 个"], ["一次通过", "8 个"], ["返工次数", "6 次"], ["最近失败", "没有"]]);
    expect(scorecardCells(view().scorecard).flat().join("")).not.toMatch(/%|率/);
    expect(scorecardNote(view().scorecard, "moni")).toBe("按这类活算：同类活的子 Bot 共用这些数，重建子 Bot 也不清零。任务还不到 20 个，这些数只给 moni 交活时参考，不用来自动挑子 Bot。");
    expect(scorecardNote({ ...view().scorecard, tasks: 25 }, "小助")).not.toContain("不到 20");
  });
  it("each lesson says how often and where it came from; from the 6th on it is marked as not carried", () => {
    expect(lessonMeta({ id: "1", lesson: "x", hits: 2, carried: true, source: "「账单导出改金额格式」", lastHitAt: "" })).toBe("犯过 2 次 · 最近一次：「账单导出改金额格式」返工");
    expect(lessonMeta({ id: "1", lesson: "x", hits: 1, carried: false, source: null, lastHitAt: "" })).toBe("犯过 1 次 · 暂不带上（只带前 5 条）");
    expect(lessonsHeader(view())).toBe("交给它做事时带前 5 条 · 共 6 条");
  });
  it("作废 is asked in the row, says it is shared and can be put back; put-aside ones are counted under the list", () => {
    expect(invalidateAsk("订单导出")).toContain("同类活的子 Bot 共用这一份，会一起作废。想放回来，在主会话说「撤回」。");
    expect(invalidateAsk("订单导出")).not.toContain("不能恢复");
    expect(lessonsFoot(view())).toBe("犯得多的在前。换了子 Bot，档案还在。连续 30 个同类活没再犯，会自动去掉。");
    expect(lessonsFoot(view({ invalidated: 1, retired: 2 }))).toContain("另有 1 条已作废、2 条已自动去掉，在主会话说「撤回」可以放回来。");
  });
});
