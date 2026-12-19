// Pure logic for the workbench task controls (PA-03b): which of pause,
// resume and revise may be pressed, single-flight commands with a persisted
// requestId, confirmation cards and the acceptance line.
import { isChoiceCard, plainFallback } from "./ledger-contract";
import { MonitorApiError } from "./api";
import { readDraft, saveDraft } from "./draft-storage";
import type {
  TaskCommandBody, TaskCommandKind, TaskCommandResult, TaskCommandView, TaskConfirmation, TaskConfirmationBody,
  TaskConfirmationCategory, TaskReview, TaskView,
} from "./task-contract";

export interface Control { enabled: boolean; label: string }
export interface Controls {
  // The first button: pause, or resume once the task is paused.
  primary: Control & { kind: "pause" | "resume" };
  revise: Control;
  // One honest line about the stop state, when there is one.
  note?: string;
}

export const UNCONFIRMED_STOP = "未确认是否已停止";

// Mirrors server/monitor/tasks.ts commandTask: pause from QUEUED, RUNNING,
// NEEDS_CONFIRM or CHECKING; resume only from PAUSED; revise in any state.
export function taskControls(task: Pick<TaskView, "status"> & { monitor?: TaskView["monitor"] }, inFlight: TaskCommandKind | null,
  last?: Pick<TaskCommandView, "kind" | "status">): Controls {
  const s = task.status;
  const idle = !inFlight;
  const revise = { enabled: idle, label: inFlight === "revise" ? "正在提交修改…" : "修改" };
  // R5 line U: a monitor that keeps watching pauses and resumes its checks only.
  if (task.monitor?.watching) return { primary: { kind: "pause", enabled: idle, label: inFlight === "pause" ? "正在暂停…" : "暂停监控" }, revise,
    note: `监控中，每 ${task.monitor.everyMinutes} 分钟检查一次，不调用模型。` };
  // R6 P2-10: only a monitor whose checks were already running resumes as "继续监控"; one paused before its first pass is re-done.
  if (task.monitor?.paused && s === "PAUSED") return { primary: { kind: "resume", enabled: idle, label: inFlight === "resume" ? "正在继续…" : "继续监控" }, revise,
    note: "监控已暂停。继续后马上检查一次。" };
  // Tool final audit P1-7: a cancelled task is final; nothing resumes or revises it.
  if (s === "CANCELLED") return { primary: { kind: "resume", enabled: false, label: "已取消" }, revise: { enabled: false, label: "修改" },
    note: "已取消，不能继续或修改；已有产物保留。要做就回主会话新交代一件事。" };
  if (s === "PAUSED")
    return { primary: { kind: "resume", enabled: idle, label: inFlight === "resume" ? "正在继续…" : "继续这件" }, revise,
      note: "已暂停，已有产物保留。继续就接着做。" };
  if (inFlight === "pause") return { primary: { kind: "pause", enabled: false, label: "暂停中…" }, revise };
  // O6/P8 (X26): no receipt yet, so 暂停中; never 执行端.
  if (s === "PAUSING") return { primary: { kind: "pause", enabled: false, label: "暂停中…" }, revise,
    note: "暂停中，停下了告诉你。" };
  if (s === "UNKNOWN") return { primary: { kind: "pause", enabled: false, label: "暂停这件" }, revise,
    note: last?.kind === "pause" && last.status === "UNKNOWN" || last?.kind === "revise" && last.status === "UNKNOWN"
      ? UNCONFIRMED_STOP + "。还没收到回执，不会重发，也不能继续。可以修改需求，或回主会话问主 Bot。"
      : "执行状态待核对，核对前不能暂停或继续。" };
  // R6 P2-3: acceptance can be paused too; its result is then dropped and checked again after 继续.
  const pausable = s === "QUEUED" || s === "RUNNING" || s === "NEEDS_CONFIRM" || s === "CHECKING";
  // Design (taskDetail dock): 「暂停这件」 / 「继续这件」.
  return { primary: { kind: "pause", enabled: idle && pausable, label: "暂停这件" }, revise,
    ...(s === "CHECKING" ? { note: "正在验收。暂停后这次验收作废，继续时重新验收。" } : {}) };
}

// ---- Commands -----------------------------------------------------------

interface Pending { requestId: string; kind: TaskCommandKind; expectedRevision: number; message?: string }
export const commandKey = (scope: string, taskId: string) => scope + "cmd:" + taskId;
export function readPending(key: string): Pending | undefined {
  try {
    const p = JSON.parse(readDraft(key)) as Pending;
    return typeof p?.requestId === "string" ? p : undefined;
  } catch { return undefined; }
}
// The same command (kind, revision, text) reuses its requestId after a lost
// reply, a reload or a relaunch, so the server replays instead of doing it twice.
export function beginCommand(key: string, kind: TaskCommandKind, expectedRevision: number, message?: string): Pending {
  const old = readPending(key);
  if (old && old.kind === kind && old.expectedRevision === expectedRevision && (old.message ?? "") === (message ?? "")) return old;
  const next: Pending = { requestId: crypto.randomUUID(), kind, expectedRevision, ...(message !== undefined ? { message } : {}) };
  saveDraft(key, JSON.stringify(next));
  return next;
}
export function endCommand(key: string, requestId: string) {
  if (readPending(key)?.requestId === requestId) saveDraft(key);
}

export type CommandOutcome =
  | { ok: true; task: TaskView; command: TaskCommandView }
  | { ok: false; skipped: true }
  | { ok: false; skipped?: false; text: string; detail?: string; conflict: boolean; retry: boolean; task?: TaskView };

const lostReply = (e: unknown) => !(e instanceof MonitorApiError) || e.status === 408 || e.status === 429 || e.status >= 500;

export const CONFLICT_TEXT = "任务已更新，请核对后再提交。";
export const RETRY_TEXT = "暂时没收到回复。可以重试，不会重复执行。";

// One command per task at a time. The set is checked synchronously, so a
// double click or a fast second click never sends a second request.
export function createCommandRunner(deps: {
  send: (taskId: string, body: TaskCommandBody) => Promise<TaskCommandResult>;
  get: (taskId: string) => Promise<TaskView>;
  key: (taskId: string) => string;
}) {
  const flying = new Map<string, TaskCommandKind>();
  return {
    busy: (taskId: string) => flying.get(taskId) ?? null,
    async run(task: Pick<TaskView, "id" | "revision">, kind: TaskCommandKind, message?: string): Promise<CommandOutcome> {
      if (flying.has(task.id)) return { ok: false, skipped: true };
      flying.set(task.id, kind);
      const key = deps.key(task.id);
      const pending = beginCommand(key, kind, task.revision, message);
      try {
        const result = await deps.send(task.id, { requestId: pending.requestId, kind, expectedRevision: task.revision,
          ...(message !== undefined ? { message } : {}) });
        endCommand(key, pending.requestId);
        return { ok: true, ...result };
      } catch (e) {
        if (lostReply(e)) return { ok: false, text: RETRY_TEXT, conflict: false, retry: true };
        endCommand(key, pending.requestId);
        const conflict = e instanceof MonitorApiError && e.status === 409;
        const latest = conflict ? await deps.get(task.id).catch(() => undefined) : undefined;
        const server = e instanceof Error && e.message ? e.message : "";
        return { ok: false, conflict, retry: false, ...(latest ? { task: latest } : {}),
          text: conflict ? (latest ? CONFLICT_TEXT : "任务有变化，暂时读不到最新进度。请稍后再试。") : "操作没有完成，请检查后再试。",
          ...(server && {detail:server}) };
      } finally { flying.delete(task.id); }
    },
  };
}

// ---- Confirmation cards -------------------------------------------------

// The ALWAYS_CONFIRM classes. Each is shown with a louder card.
export const CRITICAL: Partial<Record<TaskConfirmationCategory, string>> = {
  expand_scope: "扩大权限", alert_rule: "改告警标准", alert_recipient: "改告警接收人", code_merge: "合并代码", prod_release: "生产发布",
};
export const NOT_PROVIDED = "后端未提供";

// UI P1-2: a time on another day carries its date ("明天 17:25", "12月17日 17:25"),
// and a long wait is said in hours, so the two halves never contradict.
function moment(end: number, now: number) {
  const at = new Date(end), base = new Date(now);
  const time = at.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
  const day = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diff = Math.round((day(at) - day(base)) / 86_400_000);
  if (diff === 0) return time;
  if (diff === 1) return "明天 " + time;
  if (diff === -1) return "昨天 " + time;
  return `${at.getMonth() + 1}月${at.getDate()}日 ${time}`;
}
export function timeLeft(expiresAt: string, now: number) {
  const end = Date.parse(expiresAt);
  if (!Number.isFinite(end)) return { expired: false, text: "有效期" + NOT_PROVIDED };
  const at = moment(end, now);
  const ms = end - now;
  if (ms <= 0) return { expired: true, text: "已于 " + at + " 过期" };
  const min = Math.floor(ms / 60000);
  const left = min < 1 ? "不到 1 分钟" : min < 60 ? "还剩 " + min + " 分钟"
    : "还剩 " + Math.floor(min / 60) + " 小时" + (min % 60 ? " " + (min % 60) + " 分钟" : "");
  return { expired: false, text: left + "（" + at + " 前有效）" };
}

// Temporary context for cards that expire or disappear without an owner decision.
export interface SeenCard { taskId: string; title: string; receipt: string; revision: number; confirmation: TaskConfirmation }
export type CardModel =
  | { kind: "live"; task: TaskView; confirmation: TaskConfirmation; critical: string | null; expired: boolean; left: string }
  | { kind: "ended"; taskId: string; title: string; receipt: string; label: string; reason: string; critical: string | null; unseen?: true; confirmation?: TaskConfirmation }
  | { kind: "reviewed"; taskId: string; title: string; receipt: string; review: TaskReview };

const outcome: Record<NonNullable<TaskView["lastConfirmation"]>["state"], string> = {
  approved: "已同意", rejected: "已拒绝", expired: "已过期", voided: "已作废",
};
// The server only gives a reason for expired and voided cards; an answer needs none.
const answered: Partial<Record<NonNullable<TaskView["lastConfirmation"]>["state"], string>> = {
  approved: "你已同意这次操作。", rejected: "你已拒绝这次操作。",
};
const lastReason = (last: NonNullable<TaskView["lastConfirmation"]>, fallback: string) => last.reason ?? answered[last.state] ?? fallback;
// An executor card is live only while the task waits on it; a server-side
// request (扩权、合并、发布、告警) is live in any status (PA-02 contract).
/** An unsuccessful attempt is a report. Only an explicit follow-up uses the existing versioned command. */
export function stoppedReason(c?: TaskConfirmation): string | undefined {
  const a = c?.action;
  if (a?.kind !== "question" || !isChoiceCard(a.id)) return;
  return a.plain || plainFallback((a.detail ?? "").replace(/^子 Bot 说：/, "").split("\n")[0] || a.title);
}

export const liveCard = (t: TaskView | undefined): boolean => !!t?.confirmation &&
  (t.confirmations ?? [t.confirmation]).some(c => !stoppedReason(c) && (t.status === "NEEDS_CONFIRM" || !!(c.category && CRITICAL[c.category])));

// An answer belongs to one confirmation, even when the same task is asking
// another question. Only open cards are actionable. History survives reloads.
export function confirmCards(tasks: TaskView[], seen: Map<string, SeenCard>, now: number): CardModel[] {
  const out: CardModel[] = [];
  const byId = new Map(tasks.map(t => [t.id, t]));
  const history = new Map<string, Extract<CardModel, { kind: "reviewed" }>>();
  const current = new Set<string>();
  for (const t of tasks) {
    for (const review of t.reviews ?? [])
      history.set(review.id, { kind: "reviewed", taskId: t.id, title: t.title, receipt: t.receipt, review });
    if (!liveCard(t)) continue;
    // Retest N9: list every open card for the task, not only the first; each is answerable on its own.
    for (const c of t.confirmations ?? (t.confirmation ? [t.confirmation] : [])) {
      if (stoppedReason(c) || history.has(c.id)) continue;
      current.add(c.id);
      const left = timeLeft(c.expiresAt, now);
      out.push({ kind: "live", task: t, confirmation: c, critical: (c.category && CRITICAL[c.category]) ?? null, expired: left.expired, left: left.text });
    }
  }
  const known = new Set<string>();
  for (const s of seen.values()) {
    const t = byId.get(s.taskId);
    if (!t || current.has(s.confirmation.id) || history.has(s.confirmation.id)) continue;
    known.add(t.id);
    const category = s.confirmation.category;
    const ended = (label: string, reason: string) => out.push({ kind: "ended", ...s, label, reason, critical: (category && CRITICAL[category]) ?? null });
    const last = t.lastConfirmation;
    if (last && (!last.id || last.id === s.confirmation.id)) ended(outcome[last.state], lastReason(last, "原因" + NOT_PROVIDED));
    else if (t.revision > s.revision) ended("已作废", `需求已更新为第 ${t.revision} 版，旧确认不能再用。`);
    else if (Date.parse(s.confirmation.expiresAt) <= now) ended("已过期", "过期的确认不能再用。");
    else ended("已失效", "这张确认已不能使用，原因" + NOT_PROVIDED + "。");
  }
  // Waiting for the user but no card to answer, and none seen in this tab.
  for (const t of tasks) {
    if (t.status !== "NEEDS_CONFIRM" || t.confirmation || known.has(t.id)) continue;
    const last = t.lastConfirmation;
    if (last?.id && history.has(last.id)) continue;
    out.push({ kind: "ended", taskId: t.id, title: t.title, receipt: t.receipt, critical: null, unseen: true,
      label: last ? outcome[last.state] : "已失效", reason: (last ? lastReason(last, "") : "") || "这张确认已过期或已作废，原因" + NOT_PROVIDED + "。任务仍在等待，可以在主会话里请主 Bot 重新发起。" });
  }
  out.push(...[...history.values()].sort((a, b) =>
    Date.parse(b.review.decidedAt ?? b.review.createdAt) - Date.parse(a.review.decidedAt ?? a.review.createdAt)));
  return out;
}

export function confirmBody(c: TaskConfirmation, allow: boolean, answer?: string): TaskConfirmationBody {
  if (!allow) return { behavior: "deny" };
  return c.action.kind === "question" ? { behavior: "answer", message: answer?.trim() ?? "" } : { behavior: "allow" };
}

// ---- Acceptance ---------------------------------------------------------

export interface AcceptanceView {
  label: string;
  tone: "gray" | "green" | "red";
  delivered: boolean;
  evidence?: TaskView["acceptanceEvidence"];
  // Evidence for an older revision: shown as archive only.
  staleEvidence?: TaskView["acceptanceEvidence"];
}
// "已交付" only when the current revision passed independent acceptance.
export function acceptanceView(t: Pick<TaskView, "status" | "acceptance" | "revision" | "acceptanceEvidence">): AcceptanceView {
  const e = t.acceptanceEvidence;
  const current = e && e.revision === t.revision ? e : undefined;
  const stale = e && e.revision !== t.revision ? e : undefined;
  const base = { ...(current ? { evidence: current } : {}), ...(stale ? { staleEvidence: stale } : {}) };
  if (t.acceptance === "PASSED") return { label: t.status === "DONE" ? "已交付 · 验收通过" : "验收通过", tone: "green", delivered: t.status === "DONE", ...base };
  // UI P1-5: while a rework is under way the last miss is history, not the verdict.
  if (t.acceptance === "FAILED" && t.status !== "DONE" && t.status !== "FAILED")
    return { label: "上次验收没通过，正在返工", tone: "gray", delivered: false, ...base };
  if (t.acceptance === "FAILED") return { label: "验收未通过", tone: "red", delivered: false, ...base };
  return { label: t.status === "DONE" ? "已完成，未验收" : t.status === "CHECKING" ? "验收中" : "未验收", tone: "gray", delivered: false, ...base };
}

export const archiveReason: Record<NonNullable<TaskView["archived"]>[number]["reason"], string> = {
  superseded: "需求已更新", late_receipt: "迟到的结果", paused: "暂停前的结果",
};
