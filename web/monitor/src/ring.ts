// The conversation always carries the record. Background popups are reserved
// for subscribed alerts, recovery and decisions. Ordinary results only count in the tab.
import type { PendingItem } from "./pending-contract";
import type { ReminderView } from "./reminder-contract";
import { noticeBrief } from "./monitor-notice";

/** The new reminders that ring now: not yet rung, not yet shown, not quiet. */
export function toRing(items: readonly ReminderView[], rung: ReadonlySet<string>): ReminderView[] {
  // File choices and inconclusive investigations already have a pending card.
  // An exhausted investigation allowance has only its notice.
  return items.filter(i => !rung.has(i.id) && i.state === "GENERATED" && !i.quiet &&
    !i.choice && !i.chosen && (i.kind !== "NOTICE" || i.reviewRequired));
}

/** "(2) MonitorBot" while `count` things rang since the page was last looked at. */
export function ringTitle(base: string, count: number): string {
  return count > 0 ? `(${count}) ${base}` : base;
}

const STORE = "monitor:ring:system";
/** Whether the owner turned the system notice on (and the browser allows it). */
export function systemRingOn(): boolean {
  try { return localStorage.getItem(STORE) === "on" && typeof Notification !== "undefined" && Notification.permission === "granted"; } catch { return false; }
}
/** Turn the system notice on (asks the browser once) or off. Returns whether it is on. */
export async function setSystemRing(on: boolean): Promise<boolean> {
  try {
    if (!on) { localStorage.setItem(STORE, "off"); return false; }
    if (typeof Notification === "undefined") return false;
    const permission = Notification.permission === "default" ? await Notification.requestPermission() : Notification.permission;
    localStorage.setItem(STORE, permission === "granted" ? "on" : "off");
    return permission === "granted";
  } catch { return false; }
}

// One title count for the whole page: reminders and 待回复 cards ring into the same "(N) …" (P1-N1).
const bell = { unseen: 0, base: "" };

function notify(title: string, body: string, tag: string) {
  if (!systemRingOn() || (typeof document !== "undefined" && document.visibilityState === "visible" && document.hasFocus())) return;
  try { new Notification(title.slice(0, 120), { body: body.slice(0, 200), tag }); } catch { /* the page still shows it */ }
}

function bump(count: number): number {
  if (count > 0 && typeof document !== "undefined" && document.visibilityState !== "visible") {
    if (!bell.unseen) bell.base = document.title;
    bell.unseen += count;
    document.title = ringTitle(bell.base, bell.unseen);
  }
  return bell.unseen;
}

/** The page was looked at again: the title goes back. */
export function ringSeen() {
  if (bell.unseen && typeof document !== "undefined") { document.title = bell.base; bell.unseen = 0; }
}

/** Mark each item once, including results with no popup. */
export function ring(items: readonly ReminderView[], rung: Set<string>): number {
  for (const i of items) {
    rung.add(i.id);
    const tag = "monitor-" + i.id;
    if (i.kind === "ALERT" || i.kind === "RECOVERY") {
      notify(i.kind === "ALERT" ? "监控异常" : "监控恢复", noticeBrief(i.kind, i.title), tag);
    } else if (i.reviewRequired) notify(i.title, i.body, tag);
  }
  return bump(items.length);
}

type PendingIdentity = Pick<PendingItem, "kind" | "id" | "decisionKeys">;
const decisions = (item: PendingIdentity) => item.decisionKeys ?? [item.kind + ":" + item.id];

// One answer can leave at the same time another question arrives. Compare the
// records, not the change in the total. Reordering or refreshing a card is silent.
export function ringPending(before: readonly PendingIdentity[] | undefined, items: readonly PendingIdentity[]): number {
  if (!before || !items.length) return bell.unseen;
  const known = new Set(before.flatMap(decisions));
  const added = items.filter(item => decisions(item).some(key => !known.has(key))).length;
  if (!added) return bell.unseen;
  notify(`有 ${added} 件事等你决定`, `一共 ${items.length} 件待回复`, "monitor-pending");
  return bump(added);
}
