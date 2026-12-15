import { describe, expect, it } from "vitest";
import { REMINDER_STATE_LABEL, remindersToMarkShown, visibleReminders } from "./local-reminders";
import type { ReminderView } from "./reminder-contract";

const item = (id: string, state: ReminderView["state"]): ReminderView => ({
  id, kind: "ALERT", state, title: "构建失败", body: "", eventId: null, notificationId: null, task: null,
  createdAt: "2026-12-15T08:00:00.000Z", shownAt: null, readAt: null, showAttempts: 0, lastShowError: null,
});

describe("PA-15 local reminder display rules", () => {
  it("labels the four states", () => {
    expect(REMINDER_STATE_LABEL).toEqual({ GENERATED: "已生成", SHOWN: "已展示", READ: "已读", UNKNOWN: "未知" });
  });
  it("reports shown only for a visible, focused window and only once", () => {
    const list = [item("a", "GENERATED"), item("b", "SHOWN"), item("c", "UNKNOWN"), item("d", "GENERATED")];
    expect(remindersToMarkShown(list, { visible: false, focused: true }, new Set())).toEqual([]);
    expect(remindersToMarkShown(list, { visible: true, focused: false }, new Set())).toEqual([]);
    expect(remindersToMarkShown(list, { visible: true, focused: true }, new Set(["a"]))).toEqual(["d"]);
  });
  it("shows unread reminders, newest first, and counts the rest", () => {
    const list = [item("1", "READ"), ...["2", "3", "4", "5", "6", "7"].map((id) => item(id, "GENERATED"))];
    const { shown, more } = visibleReminders(list);
    expect(shown.map((r) => r.id)).toEqual(["2", "3", "4", "5", "6"]);
    expect(more).toBe(1);
  });
});
