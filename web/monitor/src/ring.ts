// Roles review P1-8 (D8 "安静时段只管响不响", 定法 18). The design draft shows the 静音 mark but draws no "响"; the app had
// no sound or system notice, so quiet hours changed nothing anyone could see. This is the smallest ring a browser page
// has: while the page is in the background, the tab title shows the count of new things and, when the owner allowed it
// in 「我的设置」, the system shows a notice. An alert and a card (等你决定) always ring; a one-line notice or a result
// told in quiet hours is shown in the page only (reminder.quiet), never rung, and never rung later.
import type { ReminderView } from "./reminder-contract";

/** The new reminders that ring now: not yet rung, not yet shown, not quiet. */
export function toRing(items: readonly ReminderView[], rung: ReadonlySet<string>): ReminderView[] {
  return items.filter(i => !rung.has(i.id) && i.state === "GENERATED" && !i.quiet);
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

/** Ring these: one system notice each (when on), and the title count while the page is hidden. */
export function ring(items: readonly ReminderView[], state: { rung: Set<string>; unseen: number; base: string }): number {
  for (const i of items) {
    state.rung.add(i.id);
    if (systemRingOn()) {
      try { new Notification(i.title.slice(0, 120), { body: (i.body ?? "").slice(0, 200), tag: "monitor-" + i.id }); } catch { /* the page still shows it */ }
    }
  }
  if (typeof document !== "undefined" && document.visibilityState !== "visible") {
    state.unseen += items.length;
    document.title = ringTitle(state.base, state.unseen);
  }
  return state.unseen;
}
