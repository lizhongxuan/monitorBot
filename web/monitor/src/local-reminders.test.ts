import { describe, expect, it } from "vitest";
import { placeReminders, REMINDER_STATE_LABEL, remindersToMarkShown, visibleReminders } from "./local-reminders";
import type { ReminderView } from "./reminder-contract";

const item = (id: string, state: ReminderView["state"]): ReminderView => ({
  id, kind: "ALERT", state, title: "构建失败", body: "", eventId: null, notificationId: null, task: null,
  createdAt: "2026-12-15T08:00:00.000Z", shownAt: null, readAt: null, showAttempts: 0, lastShowError: null,
});

describe("PA-15 local reminder display rules", () => {
  it("2026-12-17: a result card stays where it was in time; a newer message goes after it, never under it", () => {
    const at = (iso: string) => ({ createdAt: iso });
    const card = { ...item("r", "SHOWN"), createdAt: "2026-12-17T03:57:40.000Z" };
    const before = [at("2026-12-17T03:57:31.000Z")];
    // Newer than every message: after the conversation.
    expect(placeReminders(before, [card])).toEqual({ at: [[]], after: [card] });
    // The owner sends two messages: the card is now before them, in the time line, and no longer last.
    const after = [...before, at("2026-12-17T10:48:08.000Z"), at("2026-12-17T10:48:19.000Z")];
    expect(placeReminders(after, [card])).toEqual({ at: [[], [card], []], after: [] });
    // Oldest first in one slot; a reminder older than every loaded message goes before the first.
    const old = { ...item("o", "SHOWN"), createdAt: "2026-12-17T01:00:00.000Z" };
    expect(placeReminders(after, [card, old])).toEqual({ at: [[old], [card], []], after: [] });
  });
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
