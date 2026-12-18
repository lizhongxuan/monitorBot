// D1 告知分档 (roles plan): every message to the owner passes here first. Two tiers only: 告知 (tell now)
// and 不报 (audit only). No digest, nothing is held back. Pure functions, no model call: the line is
// built from a template so numbers and facts are never rewritten.

export type NoticeEventKind =
  | "ALERT_HIT" | "DECISION_NEEDED" | "TASK_RESULT"
  | "AUTO_REPAIR" | "AUTO_CHANGE" | "REVOKED" | "REWORK" | "MONI_ANSWERED" | "TRIAGE_UNKNOWN" | "TRIAGE_LIMIT" | "LESSON_RETIRED"
  | "SETTING_CHANGED" | "PLUGIN_CHANGED" | "TOOL_CHANGED"
  | "PROGRESS" | "AUTO_RETRY" | "RECOVERY_NO_GAP" | "TRIAGE_PASS";

/** Where a told event goes: the existing ALERT / RESULT reminders, the 等你决定 cards, or a new NOTICE line. */
export type NoticeRoute = "ALERT" | "DECISION" | "RESULT" | "NOTICE" | "AUDIT";
export type NoticeTarget = { type: "rule" | "collector" | "task" | "event" | "bot" | "chat" | "setting" | "plugin" | "tool"; id: string; name?: string };

export interface NoticeEvent {
  event: NoticeEventKind;
  target: NoticeTarget;
  /** The version of the target the event is about; with target and event it makes the dedupe key. */
  version: string | number;
  detail?: string;
}

export const NOTICE_TIERS: Readonly<Record<NoticeEventKind, { tier: "tell" | "silent"; route: NoticeRoute }>> = Object.freeze({
  ALERT_HIT: { tier: "tell", route: "ALERT" },
  DECISION_NEEDED: { tier: "tell", route: "DECISION" },
  TASK_RESULT: { tier: "tell", route: "RESULT" },
  AUTO_REPAIR: { tier: "tell", route: "NOTICE" },
  AUTO_CHANGE: { tier: "tell", route: "NOTICE" },
  REVOKED: { tier: "tell", route: "NOTICE" },
  // W1/W2 (AGENTS.md, test cases I1/D10/D13): moni's proxy-answer and a rework are part of silent hand-over work —
  // they stay in the task detail (U9 shows the answer, its source and 不对; the rework shows as a timeline step),
  // never a main-session line. Only when rework runs out and moni is stuck does the "做不下去" card appear (G6, DECISION).
  REWORK: { tier: "silent", route: "AUDIT" },
  MONI_ANSWERED: { tier: "silent", route: "AUDIT" },
  TRIAGE_UNKNOWN: { tier: "tell", route: "NOTICE" },
  TRIAGE_LIMIT: { tier: "tell", route: "NOTICE" },
  // D6: retiring a lesson is an automatic change, so it is told (one line, like any automatic change).
  LESSON_RETIRED: { tier: "tell", route: "NOTICE" },
  // D8-D10: a setting, a plugin or a tool switch changed (by moni on your words, or by you): one line, with 撤回.
  SETTING_CHANGED: { tier: "tell", route: "NOTICE" },
  PLUGIN_CHANGED: { tier: "tell", route: "NOTICE" },
  TOOL_CHANGED: { tier: "tell", route: "NOTICE" },
  PROGRESS: { tier: "silent", route: "AUDIT" },
  AUTO_RETRY: { tier: "silent", route: "AUDIT" },
  RECOVERY_NO_GAP: { tier: "silent", route: "AUDIT" },
  TRIAGE_PASS: { tier: "silent", route: "AUDIT" },
});

export function noticeTier(event: NoticeEventKind) {
  // An unknown kind (a caller newer than this table) is told: dropping it silently would hide work.
  return NOTICE_TIERS[event] ?? { tier: "tell", route: "NOTICE" };
}

const NAMES: Record<NoticeTarget["type"], string> = { rule: "规则", collector: "采集器", task: "任务", event: "异常", bot: "子 Bot", chat: "子会话",
  setting: "设置", plugin: "插件", tool: "工具" };
const cut = (s: string, n: number) => s.length > n ? s.slice(0, n - 1) + "…" : s;
const what = (t: NoticeTarget) => `${NAMES[t.type]}「${cut((t.name ?? "").trim() || t.id.slice(0, 8), 60)}」`;

/**
 * The one line for a NOTICE. `count` > 1 when several notices about the same thing were merged
 * (10 seconds apart at most); `waiting` > 0 when the same thing also has cards waiting (定法 4).
 */
export function noticeLine(n: NoticeEvent, count = 1, waiting = 0): string {
  const w = what(n.target);
  const more = count > 1 ? `（共 ${count} 次）` : "";
  const line = n.event === "AUTO_REPAIR" ? `自动修好了${w}${more}`
    : n.event === "AUTO_CHANGE" ? `自动改了${w}${more}`
    : n.event === "REVOKED" ? `撤回已生效：${w}`
    : n.event === "REWORK" ? `${w}没过验收，已让子 Bot 返工${more}`
    : n.event === "MONI_ANSWERED" ? `${w}里替你答了 ${count} 个问题`
    : n.event === "TRIAGE_UNKNOWN" ? `${w}这条判不了，要你看`
    : n.event === "TRIAGE_LIMIT" ? `${w}今天细查次数用完了，要你看`
    : n.event === "LESSON_RETIRED" ? `${w}的改进档案去掉了 ${count} 条：连续 30 个同类活没再犯`
    // The target's name carries the change itself ("巡检间隔改成每 10 分钟"), so the line reads as the design's title.
    : n.event === "SETTING_CHANGED" || n.event === "PLUGIN_CHANGED" || n.event === "TOOL_CHANGED" ? cut((n.target.name ?? "").trim() || `改了${w}`, 120)
    : `${w}有新情况`;
  return cut(waiting > 0 ? `${line}；另有 ${waiting} 件要你决定` : line, 300);
}

/** Same thing + same event + same version is told once. */
export function noticeDedupeKey(n: NoticeEvent): string {
  return cut(`notice:${n.target.type}:${n.target.id}:${n.event}:v${n.version}`, 200);
}

export const MERGE_WINDOW_MS = 10_000;
