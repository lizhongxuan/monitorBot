// D1 待回复计数 (roles plan), shared by the server and the workbench. One number, four parts; each waiting
// thing counts once, under what it belongs to:
// main = moni's own cards (a tool approval moni asked for itself), tasks = a task waiting on you (in its
// sub-session or the main session), anomalies = unanswered triage cards, monitors = monitor drafts to review
// plus missing data sources (AI 述求箱). GET /api/monitor/pending returns it.
export interface PendingSplit { main: number; tasks: number; anomalies: number; monitors: number; total: number }

export function pendingSplit(parts: Omit<PendingSplit, "total">): PendingSplit {
  const clean = (n: number) => Number.isInteger(n) && n > 0 ? n : 0;
  const s = { main: clean(parts.main), tasks: clean(parts.tasks), anomalies: clean(parts.anomalies), monitors: clean(parts.monitors) };
  return { ...s, total: s.main + s.tasks + s.anomalies + s.monitors };
}

/**
 * Design (taskListHtml): each waiting thing is one row with what it is and where it waits.
 * part: which of the four counts it adds to. kind: task (a task waits on you), ask (moni's ask card), revoke (the
 * 撤回哪一次 card), triage (an unanswered question), rule / collector (a monitor draft to review), gap (a missing data source),
 * plugin (the install-a-plugin card), source-off (a monitor whose source plugin was stopped).
 */
export type PendingPart = "main" | "tasks" | "anomalies" | "monitors";
export type PendingKind = "task" | "ask" | "revoke" | "triage" | "event" | "rule" | "collector" | "gap" | "plugin" | "source-off";
export interface PendingItem { part: PendingPart; kind: PendingKind; id: string; title: string; taskId: string | null; updatedAt: string }
/** GET /api/monitor/pending: the split and the rows it is counted from. */
export interface PendingView extends PendingSplit { items: PendingItem[] }

export function pendingFromItems(items: readonly Pick<PendingItem, "part">[]): PendingSplit {
  const n = (p: PendingPart) => items.filter(i => i.part === p).length;
  return pendingSplit({ main: n("main"), tasks: n("tasks"), anomalies: n("anomalies"), monitors: n("monitors") });
}

/** Design: the line under a waiting row's title, saying what it is and where it waits. */
export function pendingPlace(item: Pick<PendingItem, "part" | "kind">): string {
  switch (item.kind) {
    case "triage": return "主会话 · 需要判断";
    case "event": return "异常 · 在「异常」页";
    case "rule": case "collector": return "监控草稿 · 在监控页「监控需求」";
    case "gap": return "缺的数据来源 · 在监控页「AI 述求箱」";
    case "plugin": return "缺的数据来源 · 卡在主会话，监控页「AI 述求箱」里也是这张";
    case "source-off": return "数据中断 · 在监控页「监控列表」";
    default: return item.part === "main" ? "主会话" : "任务";
  }
}

/** True when the parts add up to the total: the check behind every place that shows the split. */
export const pendingAddsUp = (p: PendingSplit) => p.main + p.tasks + p.anomalies + p.monitors === p.total;

/** The split for tooltips and screen-reader text, in the design's order: "一共 N 件待回复：任务 b + 异常 c + 监控 d + moni 要你定的 a". */
export function pendingLabel(p: PendingSplit, botName = "moni"): string {
  return `一共 ${p.total} 件待回复：任务 ${p.tasks} + 异常 ${p.anomalies} + 监控 ${p.monitors} + ${botName} 要你定的 ${p.main}`;
}

/** Roles review P1-5: a card here was answered; every place that shows the number reads it again at once (no 15 s wait). */
export const PENDING_CHANGED = "monitor:pending-changed";
export const pendingChanged = () => { if (typeof window !== "undefined") window.dispatchEvent(new Event(PENDING_CHANGED)); };
/** Foreground decision index only. Pull card details on an ID change. */
export const PENDING_POLL_MS = 600;

/** Only count questions that can be answered in the main conversation. */
export function reviewCount(input: {
  tasks: number; settings: number; triage: number; action: boolean; revocations: readonly { status: string }[];
}) {
  return input.tasks + input.settings + input.triage + Number(input.action)
    + input.revocations.filter(item => item.status === "OPEN").length;
}

/**
 * Review #11/I (real base G3): the 审核与提问 count comes from the one 待回复 split (GET /pending), not a second
 * hand-kept tally that drifts from it. It is the things answered in the main conversation — everything but the monitor
 * drafts and missing sources, which are reviewed on the monitor page — so it equals total − monitors (main + tasks +
 * anomalies). The 待回复 total (left rail, main entry) stays p.total; both now read the same source.
 */
export const reviewableCount = (p: PendingSplit) => p.main + p.tasks + p.anomalies;
