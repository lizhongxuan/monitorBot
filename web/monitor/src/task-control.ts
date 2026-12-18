// Pure logic for the workbench task controls (PA-03b): which of pause,
// resume and revise may be pressed, single-flight commands with a persisted
// requestId, confirmation cards and the acceptance line.
import { isChoiceCard, plainFallback } from "./ledger-contract";
import { MonitorApiError } from "./api";
import { readDraft, saveDraft } from "./draft-storage";
import type {
  TaskCommandBody, TaskCommandKind, TaskCommandResult, TaskCommandView, TaskConfirmation, TaskConfirmationBody,
  TaskConfirmationCategory, TaskView,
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
    ...(s === "CHECKING" ? { note: "正在验收。暂停后这次验收作废，继续时重新验收。" } : s === "DONE" || s === "FAILED" ? { note: "已结束。要改结果，点「修改」提新版本。" } : {}) };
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
  | { ok: false; skipped?: false; text: string; conflict: boolean; retry: boolean; task?: TaskView };

const lostReply = (e: unknown) => !(e instanceof MonitorApiError) || e.status === 408 || e.status === 429 || e.status >= 500;

export const CONFLICT_TEXT = "任务刚有变化（可能在别处改过），已刷新到最新状态。请核对后再操作。";
export const RETRY_TEXT = "没有收到回复。再点一次会用同一个请求编号重试，不会重复执行。";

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
          text: conflict ? CONFLICT_TEXT + (server ? "（" + server + "）" : "") : server || "操作没有完成，请稍后再试。" };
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

// `answered` is set in this tab the moment the owner answers the card (H1): the card then shows 「你答了：…」 in place,
// so it is still visible after it scrolls off, without any moni message.
export interface SeenCard { taskId: string; title: string; receipt: string; revision: number; confirmation: TaskConfirmation; answered?: string }
export type CardModel =
  | { kind: "live"; task: TaskView; confirmation: TaskConfirmation; critical: string | null; expired: boolean; left: string }
  | { kind: "ended"; taskId: string; title: string; receipt: string; label: string; reason: string; critical: string | null; unseen?: true };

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
/**
 * The owner may answer a waiting card by typing in the main session. Only the card's own choices count, said as on
 * the card or by their short form ("算失败" for "算失败，告诉我"; 同意 / 拒绝 on a tool card). A bare "可以" never counts
 * (R9: it is how a hand-over is confirmed). Kept client-side after the 31e42a0 turn-decision refactor moved task
 * interpretation to the server: typed card answers and the 「你想回复哪一项？」 picker are still decided here.
 */
export interface TypedChoice { allow: boolean; answer?: string; label: string }
export interface TypedHit { key: string; title: string; choice: TypedChoice }
const squeeze = (s: string) => s.normalize("NFKC").replace(/[\s，,。.！!～~？?、「」"'“”]/g, "");
const ALLOW_WORDS = ["同意本次", "同意", "允许", "批准"], DENY_WORDS = ["拒绝", "不同意", "不允许"];
function choicesOf(c: TaskConfirmation): { choice: TypedChoice; words: string[] }[] {
  const a = c.action;
  if (a.kind === "question") return a.options.map(o => ({ choice: { allow: true, answer: o, label: o },
    words: [o, o.split(/[，,；;]/)[0]!].map(squeeze).filter(w => w.length >= 2) }));
  return [...(a.canAllow ? [{ choice: { allow: true, label: "同意本次" }, words: ALLOW_WORDS }] : []), { choice: { allow: false, label: "拒绝" }, words: DENY_WORDS }];
}
/**
 * H3 (X12): a bare "可以 / 好 / 行 / 对 / 是" is NOT a card answer (matchTyped drops it, R9: it confirms a hand-over).
 * When a card is open, such a word is ambiguous, so moni asks instead of turning it into a task. True for a bare
 * affirmative; false for anything that names a choice ("同意"、"拒绝"、"CSV") or any longer sentence.
 */
export function bareAffirm(text: string): boolean {
  return /^(?:可以|好|好的|行|嗯+|对|是|是的|ok|okay|yes|yeah|sure|没问题|可以的|行的)$/i.test(squeeze(text));
}
export function matchTyped(text: string, cards: readonly { key: string; title: string; confirmation: TaskConfirmation }[]): TypedHit[] {
  const s = squeeze(text);
  if (!s || s.length > 40) return [];
  const hits: TypedHit[] = [];
  for (const card of cards) {
    // The longest matching word wins, so "不同意" is never read as "同意".
    const found = choicesOf(card.confirmation).flatMap(o => o.words.filter(w => s === w || (s.startsWith(w) && s.length <= w.length + 3)).map(w => ({ o, w })))
      .sort((x, y) => y.w.length - x.w.length)[0];
    if (found) hits.push({ key: card.key, title: card.title, choice: found.o.choice });
  }
  return hits;
}
/** An unsuccessful attempt is a report. Only an explicit follow-up uses the existing versioned command. */
export function stoppedReason(c?: TaskConfirmation): string | undefined {
  const a = c?.action;
  if (a?.kind !== "question" || !isChoiceCard(a.id)) return;
  return a.plain || plainFallback((a.detail ?? "").replace(/^子 Bot 说：/, "").split("\n")[0] || a.title);
}

// A typed follow-up to a stopped task's report (再试一次 / 按现状结束 / 改用…). Kept client-side after 31e42a0.
export function stoppedFollowUp(text: string, tasks: readonly TaskView[], latestMessage?: string) {
  const waiting = tasks.filter(t => t.status === "NEEDS_CONFIRM" && stoppedReason(t.confirmation));
  if (!waiting.length) return;
  const line = text.trim().replace(/^(请帮我|请|帮我)/, "").replace(/[。！!]+$/, "");
  const names = (t: TaskView) => [t.receipt, t.title, "「" + t.title + "」"];
  const prefix = waiting.flatMap(names).filter(s => s && line.startsWith(s)).sort((a,b)=>b.length-a.length)[0];
  const rest = line.slice(prefix?.length ?? 0).replace(/^[，,：:\s]+/, "");
  const choice = /^(再试一次|再试试|重试|再返工一次|重新做一次)$/.test(rest) ? "再返工一次"
    : /^(按现状结束|到此为止|不用再试了|先不做了|就到这里)$/.test(rest) ? "按现状结束" : undefined;
  const revise = /^(改用|换成|改成|改为|修改为|换用).+/.test(rest) && !/[?？]/.test(rest);
  if (!choice && !revise) return;
  // A later conversation may now be about something else. Only use that task's name to reach back.
  if (!prefix && latestMessage && waiting.every(t => Date.parse(t.updatedAt) < Date.parse(latestMessage))) return;
  const targets = prefix ? waiting.filter(t => names(t).includes(prefix)) : waiting;
  if (targets.length !== 1) return { error: "有几件事没完成。请在指令前加上任务名称或编号，例如「" + targets[0]!.title + "」" + rest + "。" };
  const task = targets[0]!;
  if (revise) return { task, message: rest };
  const action = task.confirmation?.action;
  if (!choice || action?.kind !== "question" || !action.options.includes(choice)) return { error: "这件任务已达到重试上限。可以告诉我新的做法。" };
  return { task, choice };
}

export const liveCard = (t: TaskView | undefined): boolean => !!t?.confirmation &&
  (t.confirmations ?? [t.confirmation]).some(c => !stoppedReason(c) && (t.status === "NEEDS_CONFIRM" || !!(c.category && CRITICAL[c.category])));

// Live cards come from TaskView.confirmation. A card that was on screen and
// then went away stays as an "ended" card with its reason until dismissed.
// A NEEDS_CONFIRM task without a live card also says why it cannot be answered.
export function confirmCards(tasks: TaskView[], seen: Map<string, SeenCard>, now: number): CardModel[] {
  const out: CardModel[] = [];
  const byId = new Map(tasks.map(t => [t.id, t]));
  for (const t of tasks) {
    if (!liveCard(t)) continue;
    // Retest N9: list every open card for the task, not only the first; each is answerable on its own.
    for (const c of t.confirmations ?? (t.confirmation ? [t.confirmation] : [])) {
      if (stoppedReason(c)) continue;
      const left = timeLeft(c.expiresAt, now);
      out.push({ kind: "live", task: t, confirmation: c, critical: (c.category && CRITICAL[c.category]) ?? null, expired: left.expired, left: left.text });
    }
  }
  const ended = (taskId: string, title: string, receipt: string, category: TaskConfirmationCategory | undefined, label: string, reason: string, unseen?: true) =>
    out.push({ kind: "ended", taskId, title, receipt, label, reason, critical: (category && CRITICAL[category]) ?? null, ...(unseen ? { unseen } : {}) });
  for (const s of seen.values()) {
    const t = byId.get(s.taskId);
    if (liveCard(t)) continue; // still live, or replaced by a newer live card
    const last = t?.lastConfirmation;
    // H1 (X25): the owner just answered it here — show 「你答了：…」 in place, no reason, no moni line.
    if (s.answered) ended(s.taskId, s.title, s.receipt, s.confirmation.category, "你答了：" + s.answered, "");
    else if (last) ended(s.taskId, s.title, s.receipt, s.confirmation.category, outcome[last.state], lastReason(last, "原因" + NOT_PROVIDED));
    else if (t && t.revision > s.revision) ended(s.taskId, s.title, s.receipt, s.confirmation.category, "已作废", `需求已更新为第 ${t.revision} 版，旧确认不能再用。`);
    else if (Date.parse(s.confirmation.expiresAt) <= now) ended(s.taskId, s.title, s.receipt, s.confirmation.category, "已过期", "过期的确认不能再用。");
    else ended(s.taskId, s.title, s.receipt, s.confirmation.category, "已失效", "这张确认已不能使用，原因" + NOT_PROVIDED + "。");
  }
  // Waiting for the user but no card to answer, and none seen in this tab.
  for (const t of tasks) {
    if (t.status !== "NEEDS_CONFIRM" || t.confirmation || seen.has(t.id)) continue;
    const last = t.lastConfirmation;
    ended(t.id, t.title, t.receipt, undefined, last ? outcome[last.state] : "已失效",
      (last ? lastReason(last, "") : "") || "这张确认已过期或已作废，原因" + NOT_PROVIDED + "。任务仍在等待，可以在主会话里请主 Bot 重新发起。", true);
  }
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

// ---- Natural language in the main session -------------------------------
// Kept client-side after the 31e42a0 turn-decision refactor moved task interpretation to the server: a typed task
// command in the main session (暂停/继续/修改 a known task by name or receipt) is still read here.

export interface CommandTarget { taskId: string | null; receipt: string | null; title: string }
export type ParsedCommand = { taskId: string; kind: TaskCommandKind; message?: string } | { error: string };

const strip = (s: string) => s.trim().replace(/^[「“"]|[」”"]$/g, "").trim();
function resolve(name: string, rows: CommandTarget[]): string | { error: string } | null {
  const n = strip(name).toLowerCase();
  const tasks = rows.filter(r => r.taskId);
  const byReceipt = tasks.find(r => r.receipt?.toLowerCase() === n);
  if (byReceipt) return byReceipt.taskId!;
  const byTitle = tasks.filter(r => r.title.trim().toLowerCase() === n);
  if (byTitle.length > 1) return { error: `有 ${byTitle.length} 个同名任务，请用编号，例如“只暂停 ${byTitle[0]!.receipt}”。` };
  return byTitle[0]?.taskId ?? null;
}
// "只暂停 T-000002" / "继续「订单导出」" / "给 T-000001 加客户名称列".
// Returns null when the text is not about a known task: the main Bot answers it.
export function parseTaskCommand(text: string, rows: CommandTarget[]): ParsedCommand | null {
  const clean = text.trim().replace(/[。！!\s]+$/, "");
  const stop = clean.match(/^(?:请|帮我|请帮我)?(?:只)?(暂停|继续|恢复)\s*(.+)$/);
  if (stop) {
    const id = resolve(stop[2]!, rows);
    if (!id) return null;
    return typeof id === "string" ? { taskId: id, kind: stop[1] === "暂停" ? "pause" : "resume" } : id;
  }
  const give = clean.match(/^(?:请|帮我|请帮我)?(?:只)?给\s*(.+)$/);
  if (!give) return null;
  const rest = give[1]!;
  // The longest receipt or title the sentence starts with names the task.
  let best: { id: string; len: number } | undefined;
  for (const r of rows) {
    if (!r.taskId) continue;
    for (const name of [r.receipt, "「" + r.title + "」", r.title]) {
      if (name && rest.toLowerCase().startsWith(name.toLowerCase()) && rest.slice(name.length).trim() && (!best || name.length > best.len))
        best = { id: r.taskId, len: name.length };
    }
  }
  return best ? { taskId: best.id, kind: "revise", message: clean } : null;
}
