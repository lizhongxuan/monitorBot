// Roles review (2026-12-16) fixes that need no database: D3's two checks (P2-7), the task list's groups and old
// addresses (P1-7), the ring (P1-8) and the jump button's cards (P1-5).
import { describe, expect, it } from "vitest";
import { parseAnswer, TOUCHES_OWNER, type AnswerSource } from "./managed-bots/spec.ts";
import { alwaysConfirmTopic } from "./proxy-answer.ts";
import { groupRows, hashGroup, rowMeta, SUB_GROUPS, type SubRow } from "../../web/monitor/src/sessions.ts";
import { ringTitle, toRing } from "../../web/monitor/src/ring.ts";
import { OPEN_ASK_CARDS, WAITING_CARDS } from "../../web/monitor/src/pending-contract.ts";
import type { ReminderView } from "../../web/monitor/src/reminder-contract.ts";

const sources: AnswerSource[] = [{ kind: "spec", id: "spec", label: "你交代任务时的原话", text: "导出订单表，列用中文名，发到我邮箱之前先给我看" }];

describe("P2-7: an ALWAYS_CONFIRM matter is caught by either check", () => {
  it("moni must say what the question touches; naming one sends it to the owner, leaving it out is a problem to fix", () => {
    const ok = JSON.stringify({ answer: "列用中文名", touches: null, source: { kind: "spec", id: "spec", quote: "列用中文名" } });
    expect(parseAnswer(ok, sources)).toMatchObject({ ok: { answer: "列用中文名" } });
    const touched = JSON.stringify({ answer: "合并吧", touches: "合并代码", source: { kind: "spec", id: "spec", quote: "列用中文名" } });
    expect(parseAnswer(touched, sources)).toEqual({ ok: { owner: TOUCHES_OWNER } });
    const silent = JSON.stringify({ answer: "列用中文名", source: { kind: "spec", id: "spec", quote: "列用中文名" } });
    expect(parseAnswer(silent, sources)).toMatchObject({ problems: [expect.stringContaining("touches")] });
  });

  it("the word lists also read the answer, and catch the ways a merge or a release is said", () => {
    expect(alwaysConfirmTopic("要不要继续？\n好的，推到 main 上")).toBe("合并代码");
    expect(alwaysConfirmTopic("可以打 tag 了吗")).toBe("上线发布");
    expect(alwaysConfirmTopic("超过多少才提醒你？")).toBe("改提醒条件");
    expect(alwaysConfirmTopic("列名用中文还是英文？")).toBeUndefined();
  });
});

const row = (id: string, status: SubRow["status"]): SubRow => ({ id, chatId: id, taskId: id, receipt: null, title: "任务 " + id, exec: "子 Bot",
  ownerKind: "sub", status, summary: "", updatedAt: "2026-12-16T10:00:00Z", readOnly: true });

describe("P1-7: the task list's groups (design TASK_GROUPS)", () => {
  it("four groups in the design's order; a paused task is in 已暂停, never in 进行中", () => {
    expect(SUB_GROUPS.map(([, l]) => l)).toEqual(["等你决定", "进行中", "已暂停", "已完成"]);
    const rows = [row("a", "NEEDS_CONFIRM"), row("b", "RUNNING"), row("c", "PAUSED"), row("d", "DONE")];
    const g = groupRows(rows, "", "all");
    expect([g.ask, g.run, g.pause, g.done].map(x => x.map(r => r.id))).toEqual([["a"], ["b"], ["c"], ["d"]]);
    expect(rowMeta(row("c", "PAUSED")).group).toBe("pause");
  });

  it("an old #tasks/<filter> address opens the list at that group", () => {
    expect(hashGroup("#tasks/done")).toBe("done");
    expect(hashGroup("#tasks/pause")).toBe("pause");
    expect(hashGroup("#tasks/all")).toBeUndefined();
    expect(hashGroup("#settings/mine")).toBeUndefined();
  });
});

const reminder = (id: string, over: Partial<ReminderView> = {}): ReminderView => ({ id, kind: "NOTICE", state: "GENERATED", title: "t", body: "",
  eventId: null, notificationId: null, task: null, createdAt: "2026-12-16T10:00:00Z", shownAt: null, readAt: null, showAttempts: 0, lastShowError: null, ...over });

describe("P1-8: 响 is the tab title and (when allowed) a system notice; quiet ones never ring", () => {
  it("only new, unshown and not quiet reminders ring, once", () => {
    const items = [reminder("alert", { kind: "ALERT" }), reminder("quiet", { quiet: true }), reminder("seen", { state: "SHOWN" }), reminder("old")];
    expect(toRing(items, new Set(["old"])).map(i => i.id)).toEqual(["alert"]);
    expect(ringTitle("MonitorBot", 2)).toBe("(2) MonitorBot");
    expect(ringTitle("MonitorBot", 0)).toBe("MonitorBot");
  });
});

describe("P1-5: the jump button finds moni's own cards as well as the task cards", () => {
  it("selectors name the open setting and revoke cards", () => {
    expect(OPEN_ASK_CARDS).toContain(".mine-card[data-ask]:not(.ended)");
    expect(OPEN_ASK_CARDS).toContain(".revoke-card[data-revoke]:not(.ended)");
    expect(WAITING_CARDS.startsWith(".task-confirms [data-confirm]")).toBe(true);
  });
});
