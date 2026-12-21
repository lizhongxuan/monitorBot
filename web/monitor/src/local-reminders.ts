// Line B2 (PA-15): pure rules for the local reminder stack, kept apart for unit tests.
import type { ChatMessage } from "./chat-contract";
import { request } from "./api";
import type { PendingView } from "./pending-contract";
import type { ReminderKind, ReminderList, ReminderState, ReminderView } from "./reminder-contract";

/** D1: the one source of the 等你决定 number (GET /api/monitor/pending). */
export const pendingApi = { get: (signal?: AbortSignal) => request<PendingView>("/api/monitor/pending", signal ? { signal } : {}) };

/** D1: where a NOTICE line's link goes, in plain words. */
export const NOTICE_TARGET_LINK: Record<NonNullable<ReminderView["target"]>["type"], string> = {
  rule: "看监控", collector: "看监控", event: "看这条异常", task: "看子会话", chat: "看子会话", bot: "看子 Bot",
  // 定法 21: a D8-D10 line opens 「设置」 at its row.
  setting: "在设置里看", plugin: "在设置里看", tool: "在设置里看",
};

const base = "/api/monitor/reminders";
const id = (value: string) => encodeURIComponent(value);
export const reminderApi = {
  list: (signal?: AbortSignal) => request<ReminderList>(base, signal ? { signal } : {}),
  shown: (reminderId: string) => request<ReminderView>(`${base}/${id(reminderId)}/shown`, { method: "POST", body: "{}" }),
  read: (reminderId: string) => request<ReminderView>(`${base}/${id(reminderId)}/read`, { method: "POST", body: "{}" }),
  showFailed: (reminderId: string, code: string) =>
    request<ReminderView>(`${base}/${id(reminderId)}/show-failed`, { method: "POST", body: JSON.stringify({ code }) }),
};

export const REMINDER_STATE_LABEL: Record<ReminderState, string> = {
  GENERATED: "已生成", SHOWN: "已展示", READ: "已读", UNKNOWN: "未知",
};
export const REMINDER_KIND_LABEL: Record<ReminderKind, string> = { ALERT: "告警", RECOVERY: "恢复", RESULT: "结果", STALE: "可能卡住", NOTICE: "通知" };

// Acknowledged changes still belong in chat history. Do not replay a second
// standalone reminder while the message is outside the loaded history page.
function pastUpdate(item: ReminderView, sent: ReadonlySet<string>) {
  return item.update && !item.problem && !item.reviewRequired && item.kind === "ALERT" &&
    (item.state === "READ" || (item.state === "SHOWN" && !sent.has(item.id)));
}

// A main-chat NOTICE uses notifications.id, not the id of its delivery receipt.
// Keep that receipt on the persistent message without spending a second unread
// slot. An alert and a later recovery can share the same event id.
export function reminderTimeline(messages: readonly ChatMessage[], items: readonly ReminderView[],
  sent: ReadonlySet<string> = new Set()) {
  const notices = new Set(messages.filter(m => m.role === "NOTICE" && m.noticeKind).map(m => m.id));
  const digests = new Set(messages.filter(m => m.digestTask).map(m => m.id));
  const receipts = new Map<string, ReminderView>();
  const arriving: ChatMessage[] = [];
  // A direct setting edit already has a reply with Undo. Keep its original
  // receipt under that reply, never match by wording, clock or setting name.
  const edits = new Map(messages.flatMap(m => m.role === "ASSISTANT" && m.configChange ? [[m.configChange, m.id] as const] : []));
  const live = new Map(items.map(item => [item.id, item]));
  const history = messages.filter(m => {
    if (!m.reminder) return true;
    const item = live.get(m.id) ?? m.reminder;
    live.delete(m.id);
    const reply = item.configChange && edits.get(item.configChange);
    receipts.set(reply || m.id, item);
    return !reply;
  });
  const separate = [...live.values()].filter(item => {
    const reply = item.configChange && edits.get(item.configChange);
    if (reply) {
      receipts.set(reply, item);
      return false;
    }
    // A push can beat the chat poll. Give it the final message key now so
    // opening its details or marking it read cannot unmount the disclosure.
    if (item.kind === "NOTICE" && (!messages.length || Date.parse(item.createdAt) >= Date.parse(messages[0]!.createdAt))) {
      receipts.set(item.id, item);
      arriving.push({ id:item.id, role:"NOTICE", createdAt:item.createdAt, content:item.title, reminder:item });
      return false;
    }
    if (item.deliveryId) return false;
    if (item.kind === "RESULT" && digests.has(item.id)) {
      receipts.set(item.id,item);
      return false;
    }
    if (item.notificationId && notices.has(item.notificationId) && (item.kind === "ALERT" || item.kind === "RECOVERY")) {
      receipts.set(item.notificationId, item);
      return false;
    }
    return !pastUpdate(item, sent);
  });
  const feed = arriving.length ? [...history, ...arriving.reverse()].sort((a,b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)) : history;
  return { feed, receipts, ...visibleReminders(separate) };
}

// A delayed list or "shown" response can arrive after the owner read a notice.
// Only immutable notification receipts are monotonic. Merged notices can reopen.
export function mergeReceipt(current: ReminderView | undefined, incoming: ReminderView): ReminderView {
  if (!current?.notificationId || current.id !== incoming.id || current.notificationId !== incoming.notificationId) return incoming;
  if ((current.state === "READ" && incoming.state !== "READ") ||
      (current.state === "SHOWN" && incoming.state === "GENERATED")) {
    return { ...incoming, state: current.state, readAt: current.readAt, shownAt: current.shownAt };
  }
  return incoming;
}

function canFoldUpdate(old: ReminderView, item: ReminderView) {
  return old.kind === "ALERT" && (old.state === "SHOWN" || old.state === "READ") && !!old.update &&
    !old.problem && !old.reviewRequired && item.kind === "ALERT" && !!item.update && !item.problem &&
    !item.reviewRequired && item.state !== "UNKNOWN" && old.update.repository === item.update.repository &&
    old.update.branch === item.update.branch && item.createdAt >= old.createdAt;
}

// Pinned history uses notification IDs, not receipt IDs. Keep all timeline
// slots in place so an intervening decision, report or message stays put.
export function pinnedUpdates(messages: readonly ChatMessage[], receipts: ReadonlyMap<string, ReminderView>,
  interrupted: (index: number) => boolean) {
  const folded = new Set<string>();
  const earlier = new Map<string, ReminderView[]>();
  let previous: ReminderView | undefined;
  for (const [i, m] of messages.entries()) {
    const item = m.role === "NOTICE" && m.noticeKind === "ALERT" ? receipts.get(m.id) : undefined;
    if (previous?.notificationId && item && !interrupted(i) && canFoldUpdate(previous, item)) {
      const history = earlier.get(previous.notificationId) ?? [];
      history.push(previous);
      folded.add(previous.notificationId);
      earlier.delete(previous.notificationId);
      earlier.set(m.id, history);
    }
    previous = item;
  }
  return { folded, earlier };
}

/** The latest change stays visible. Older changes can fold only after
 * display was acknowledged, never across another notice or chat message. */
export function groupUpdates(items: readonly ReminderView[]) {
  const groups: { item: ReminderView; earlier: ReminderView[] }[] = [];
  for (const item of items) {
    const last = groups.at(-1);
    const old = last?.item;
    if (last && old && canFoldUpdate(old, item)) {
      last.earlier.push(old);
      last.item = item;
    } else groups.push({ item, earlier: [] });
  }
  return groups;
}

/** What the stack shows: everything not read yet, newest first, at most `max`. */
export function visibleReminders(items: readonly ReminderView[], max = 5): { shown: ReminderView[]; more: number } {
  const open = items.filter((item) => item.state !== "READ");
  return { shown: open.slice(0, max), more: Math.max(0, open.length - max) };
}

/**
 * 2026-12-17: a reminder is a message of the chat at the time it was made, not a stack pinned under the newest
 * message. at[i] lists the reminders that go just before messages[i] (oldest first); after, those newer than every message.
 */
export function placeReminders<T extends { createdAt: string }>(messages: readonly { createdAt: string }[], reminders: readonly T[]): { at: T[][]; after: T[] } {
  const at: T[][] = messages.map(() => []);
  const after: T[] = [];
  const time = (s: string) => { const t = Date.parse(s); return Number.isNaN(t) ? Infinity : t; };
  for (const r of [...reminders].sort((a, b) => time(a.createdAt) - time(b.createdAt))) {
    const i = messages.findIndex(m => time(m.createdAt) > time(r.createdAt));
    if (i < 0) after.push(r); else at[i]!.push(r);
  }
  return { at, after };
}

/**
 * "Shown" means a person could see it: the page is visible and focused. A collapsed or
 * background window reports nothing, so the reminder stays GENERATED and is shown later.
 */
export function remindersToMarkShown(rendered: readonly ReminderView[], page: { visible: boolean; focused: boolean }, sent: ReadonlySet<string>): string[] {
  if (!page.visible || !page.focused) return [];
  return rendered.filter((item) => item.state === "GENERATED" && !sent.has(item.id)).map((item) => item.id);
}
