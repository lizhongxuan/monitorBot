// D1 等你决定计数 (roles plan), shared by the server and the workbench. One number, four parts; each waiting
// thing counts once, under what it belongs to:
// main = moni's own cards (a tool approval moni asked for itself), tasks = a task waiting on you (in its
// sub-session or the main session), anomalies = 异常 not handled yet, monitors = monitor drafts to review
// plus missing data sources (AI 述求箱). GET /api/monitor/pending returns it.
export interface PendingSplit { main: number; tasks: number; anomalies: number; monitors: number; total: number }

export function pendingSplit(parts: Omit<PendingSplit, "total">): PendingSplit {
  const clean = (n: number) => Number.isInteger(n) && n > 0 ? n : 0;
  const s = { main: clean(parts.main), tasks: clean(parts.tasks), anomalies: clean(parts.anomalies), monitors: clean(parts.monitors) };
  return { ...s, total: s.main + s.tasks + s.anomalies + s.monitors };
}

/** True when the parts add up to the total: the check behind every place that shows the split. */
export const pendingAddsUp = (p: PendingSplit) => p.main + p.tasks + p.anomalies + p.monitors === p.total;

/** The split for tooltips and screen-reader text, in the design's order: "一共 N 件等你决定：任务 b + 异常 c + 监控 d + moni 要你定的 a". */
export function pendingLabel(p: PendingSplit, botName = "moni"): string {
  return `一共 ${p.total} 件等你决定：任务 ${p.tasks} + 异常 ${p.anomalies} + 监控 ${p.monitors} + ${botName} 要你定的 ${p.main}`;
}

/** Roles review P1-5: a card here was answered; every place that shows the number reads it again at once (no 15 s wait). */
export const PENDING_CHANGED = "monitor:pending-changed";
export const pendingChanged = () => { if (typeof window !== "undefined") window.dispatchEvent(new Event(PENDING_CHANGED)); };
/** moni's own open cards in the main session (D8-D10 asks, the revoke card), as the jump button finds them. */
export const OPEN_ASK_CARDS = ".mine-card[data-ask]:not(.ended), .revoke-card[data-revoke]:not(.ended)";
/** Every waiting card in the main session: the task cards and moni's own. */
export const WAITING_CARDS = `.task-confirms [data-confirm], ${OPEN_ASK_CARDS}`;
