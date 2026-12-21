// Pure session-list logic for the personal-assistant workbench: one main
// session plus every other conversation as a sub-session (design 1.2).
import { stoppedReason } from "./task-control";
import type { PendingItem } from "./pending-contract";
import type { ChatSummary } from "./chat-contract";
import type { SessionView, TaskCounts, TaskMonitorView, TaskStatus, TaskStepView, TaskView } from "./task-contract";
import type { TaskGoalRef, TaskReportView } from "./ledger-contract";

// Status categories for legacy links and counts. The task list itself is ordered by update time.
export type SubGroup = "ask" | "run" | "pause" | "done";
export const SUB_GROUPS: readonly [SubGroup, string][] = [["ask", "待回复"], ["run", "进行中"], ["pause", "已暂停"], ["done", "已完成"]];
/** P1-7: an old #tasks/<filter> address (the filter tabs are gone) scrolls to the first matching row. */
export function hashGroup(hash: string): SubGroup | undefined {
  return /^#tasks\/(ask|run|pause|done)$/.exec(hash)?.[1] as SubGroup | undefined;
}
/** Rereview §4 #8: the empty list says 任务, as the design does. */
export const NO_TASKS = "还没有任务";

/** Liveliness v1: the task page's one line about the follow-up this task is part of (TaskView.follow). */
export function followLine(f: NonNullable<TaskView["follow"]>): string {
  if (f.existing && f.ended === "stopped") return "已结束：不再跟进这件事，原检查保留自己的设置";
  if (f.ended === "deadline") return "已结束：到了你说的时间，不再跟进";
  if (f.ended === "stopped") return "已结束：检查停了，不再跟进";
  if (f.ended === "changed") return "已结束：你改了要求，原来的跟进不再算数";
  if (f.chosen) return "已改选：以你的新选择为准，原检查仍按设置提醒";
  if (f.existing) return `跟进到${f.untilLabel}，原检查照常运行`;
  return f.role === "check" ? `跟进中：到${f.untilLabel} 为止，过了就不再检查` : `跟进中：这件的结果依赖同一次交办的检查，到${f.untilLabel} 为止`;
}
/** 2026-12-17: the left column also holds sessions opened with 「+」, so its empty line says 子会话. */
export const NO_SESSIONS = "还没有子会话";
/** Rereview P2-N6: with no task at all, the 待回复 head (and its 「另 N 件在别处 ›」) still shows when things wait elsewhere. */
export function emptyRail(tasks: number, away: number): { askHead: boolean } | undefined {
  return tasks ? undefined : { askHead: away > 0 };
}
export type Tone = "amber" | "green" | "blue" | "gray" | "red";
export type SubFilter = "all" | SubGroup;

type RowMeta = { label: string; tone: Tone; group: SubGroup; rank: number; running?: true };
export const statusMeta: Record<TaskStatus, RowMeta> = {
  NEEDS_CONFIRM: { label: "待回复", tone: "amber", group: "ask", rank: 0 },
  UNKNOWN: { label: "待核对", tone: "amber", group: "run", rank: 1 },
  RUNNING: { label: "运行中", tone: "green", group: "run", rank: 2, running: true },
  PAUSING: { label: "暂停中", tone: "green", group: "run", rank: 3 },
  CHECKING: { label: "验收中", tone: "blue", group: "run", rank: 4 },
  QUEUED: { label: "排队", tone: "blue", group: "run", rank: 5 },
  PAUSED: { label: "已暂停", tone: "gray", group: "pause", rank: 6 },
  FAILED: { label: "没做成", tone: "red", group: "done", rank: 7 },
  DONE: { label: "已完成", tone: "gray", group: "done", rank: 8 },
  CANCELLED: { label: "已取消", tone: "gray", group: "done", rank: 9 },
};

// Owner "legacy" is a conversation from the previous multi-chat client. It is
// shown read-only until PA-18 migrates it into /sessions.
export interface SubRow {
  id: string;            // stable row key: the chat id, or "task:<id>" before a session exists
  chatId: string | null; // monitor_chats.id when there is a transcript
  taskId: string | null;
  receipt: string | null;
  title: string;
  exec: string;
  ownerKind: "main" | "sub" | "legacy";
  status: TaskStatus;
  publicLookup?: boolean;
  stopped?: boolean;
  summary: string;
  updatedAt: string;
  progressAt?: string;
  attempt?: number;
  revision?: number;
  readOnly: boolean;
  // R5 line U: the owner's full request (current revision) and, for a monitor, its watch state.
  request?: string;
  // R9: the brief the main Bot wrote for the sub-Bot.
  brief?: string;
  monitor?: TaskMonitorView;
  // PA-21: only for one of several things handed over together.
  goal?: TaskGoalRef;
  // PA-21: what the sub-Bot said about the current attempt (a valid report block only).
  report?: TaskReportView;
  /** R6z: a server-side request (扩权等) waits for the owner while the task is in another state. */
  asks?: boolean;
  /** R7: the current attempt's newest steps and how many there were. */
  steps?: TaskStepView[];
  stepCount?: number;
  /** R7: the task's folder, where its files are. */
  folder?: string;
  /** D2 定法 8: the standing 细查记录 row and how many triages (sections) it holds. */
  triage?: true;
  sections?: number;
  /** 2026-12-17: the task's work-item count and newest item (the list row's second line). */
  work?: TaskView["work"];
  /** 2026-12-17: opened with the left 「+」; the main Bot answers here and the owner can type. */
  direct?: true;
  /** R3 P2-3: its file changed after the pass and the owner has not picked which one to use. */
  changedAfterPass?: true;
}

/** 2026-12-17: a task row's second line: who did the newest work item and what it was; before any item, where it is. */
export function rowLine(row: Pick<SubRow, "work" | "exec" | "status" | "summary" | "steps"> & Partial<Pick<SubRow, "changedAfterPass" | "stopped" | "publicLookup">>): string {
  // R3b P3-4 (design 07d49a1): a pass whose file changed since is not 独立验收通过 any more; moni asks which one to use.
  if (row.changedAfterPass) return `${row.work?.latest?.actor ?? row.exec} · 验收后被改过，问你用哪份`;
  // The server's latest is the item running now (or waiting for you), else the newest; an ended task says its result.
  const w = row.work?.latest;
  if (!w) return `${row.exec} · ${taskStepText(row)}`;
  const ended = row.stopped || ["DONE", "FAILED", "CANCELLED"].includes(row.status ?? "");
  return `${row.publicLookup ? row.exec : w.actor} · ${ended ? w.line || w.title : w.title}`;
}

/**
 * 2026-12-17 (user: 子会话列表的项就显示三个内容: 会话名, 时间, 所属的 bot 名): the Bot a left-column row belongs to.
 * A task no sub-Bot has taken yet is still the main Bot's, and an old chat's replies speak as the main Bot too.
 */
export function rowBot(row: Pick<SubRow, "ownerKind" | "exec">, mainName: string): string {
  return row.ownerKind === "sub" ? row.exec : mainName;
}

/** D2 定法 8: the one standing sub-session all triages are shown in, and its row key. */
export const TRIAGE_TITLE = "核查助手 · 细查记录";
export const TRIAGE_ROW = "triage";

// R9: who a task's executor is while the main Bot is still choosing or creating its sub-Bot.
// AGENTS.md「内部编号和技术术语留在详情」：任务列表这一层说白话，不露「子 Bot」这个内部词；详情里才有 Bot 名（U2）。
export const ARRANGING = "正在安排";
/** R9: a task that ended before any sub-Bot took it. */
export const NOT_ARRANGED = "没能安排";

/** R9: the line above a sub-session's brief: who handed it to whom, never "moni 交代给 moni". */
export function briefHead(row: Pick<SubRow, "exec" | "ownerKind">, mainName: string): string {
  if (row.ownerKind === "sub") return `${mainName} 交代给 ${row.exec}`;
  return row.exec === ARRANGING ? `${mainName} 正在安排` : row.exec === NOT_ARRANGED ? `${mainName} 没能安排` : `${mainName} 处理`;
}

/** R9: the brief as the sub-session shows it: one line in view, the whole text behind 展开. */
export function briefView(row: Pick<SubRow, "brief" | "request" | "title">): { line: string; full?: string; label: string } {
  const text = (row.brief || row.request || "").trim();
  const line = row.brief ? (text.split("\n")[0] ?? "").replace(/^要做什么：/, "") : text.split("\n")[0] ?? "";
  const full = text.includes("\n") ? text : undefined;
  return { line: line || row.title, ...(full ? { full } : {}), label: row.brief ? "看完整任务说明" : "看交代时的原文" };
}

/** A later change must not rewrite the initial handoff above the conversation. */
export function handoffView(task: TaskView, files: readonly string[] = []) {
  const brief = task.revision > 1 ? task.originalBrief : task.brief;
  const content = brief?.trim() || task.originalRequest || task.request || task.title;
  const [first, ...rest] = content.split("\n");
  const goal = brief ? first!.replace(/^要做什么：/, "") : first!;
  const delivery = brief && rest.find(line => line.startsWith("产物和位置："));
  const fullOutput = delivery?.slice("产物和位置：".length);
  // When the receipt names the artifact, leave the longer specification in the disclosure.
  const output = files.length && files.every(file => fullOutput?.includes(file)) ? files.join("、") : fullOutput;
  const details = rest.filter(line => (line !== delivery || output !== fullOutput) && line.trim() && line.trim() !== goal);
  if (task.handoffMismatch?.length) details.push("实际验收 · " + task.handoffMismatch.join("；"));
  return { content, goal, output: output === goal ? undefined : output, details };
}

/** R7: the stages a task goes through, as the sub-session shows them. */
export const TASK_STAGES = ["已受理", "安排执行者", "执行中", "验收", "完成"] as const;
/**
 * R7 (user run: "根本不知道 bot 有没有在工作"): where a task is, as one of TASK_STAGES, from its status and
 * the server's summary line. failed: the task stopped at that stage.
 */
export function taskStage(row: Pick<SubRow, "status" | "summary" | "stepCount">): { at: number; failed: boolean } {
  const s = row.status;
  if (s === "DONE") return { at: 4, failed: false };
  if (s === "CHECKING") return { at: 3, failed: false };
  if (s === "QUEUED") return { at: row.stepCount || /安排|规划|设计|创建|试跑|子 Bot|派发/.test(row.summary) ? 1 : 0, failed: false };
  // Retest H P2: a cancelled task stopped where it was; it never shows as still 执行中.
  if (s === "FAILED" && /验收未通过|验收没过|验收失败/.test(row.summary)) return { at: 3, failed: true };
  if (s === "FAILED" || s === "CANCELLED") return { at: row.stepCount ? 2 : 1, failed: true };
  return { at: 2, failed: false };
}

/** R7: the sub-session's status line: who is doing what right now, or the server's summary. */
export function doingLine(row: Pick<SubRow, "status" | "summary" | "exec" | "steps">): string {
  const last = row.steps?.at(-1);
  if (row.status === "RUNNING" && last) return `${row.exec} 正在干活 · 最近一步：${stepLine(last)}`;
  if (row.summary) return row.summary;
  return row.status === "QUEUED" ? "已受理，正在安排谁来做。" : statusMeta[row.status].label;
}

/** R7: one line for what the executor is doing now, e.g. "写入文件 · gomoku.html". */
export function stepLine(step: TaskStepView): string {
  const what = step.target || step.summary || "";
  return step.label + (what ? " · " + what : "") + (step.result === "失败" ? "（失败）" : "");
}

/** PA-21 P1-5: the line the sub-session's right rail shows for a report, or undefined when there is nothing to say. */
export function reportLine(row: Pick<SubRow, "status" | "report">): { tone: "red" | "gray"; text: string } | undefined {
  const r = row.report;
  if (!r || r.source !== "block") return;
  const cut = (n: number) => n > 0 ? `…（已截去 ${n} 字，原文见子会话）` : "";
  if (r.status === "blocked") return { tone: "red", text: (row.status === "DONE" ? "验收通过，但子 Bot 说没做成：" : "子 Bot 说做不下去：") + r.why + cut(r.whyClipped) };
  if (r.status === "question") return { tone: "gray", text: "子 Bot 问你：" + r.why + cut(r.whyClipped) };
  if (r.summary) return { tone: "gray", text: "子 Bot 说：" + r.summary + cut(r.clipped) };
}

/** PA-21: one hand-over of two or more things, as the rail and the list filter show it. */
// said: passed, but the sub-Bot reported blocked (final review P1-1: never counted as done).
export interface GoalBatch { id: string; title: string; total: number; done: number; said: number; failed: number; live: number; updatedAt: string }

/**
 * The hand-overs among the rows, newest first, unfinished before finished.
 * done counts passed items (a monitor that keeps watching passed); live counts
 * items that can still be paused. total is the server's count, so a goal whose
 * other items are not loaded still shows its real size.
 */
export function goalBatches(rows: readonly SubRow[]): GoalBatch[] {
  const byId = new Map<string, GoalBatch>();
  for (const r of rows) {
    if (!r.goal) continue;
    const b = byId.get(r.goal.id) ?? { id: r.goal.id, title: r.goal.title, total: r.goal.total, done: 0, said: 0, failed: 0, live: 0, updatedAt: r.updatedAt };
    if ((r.status === "DONE" || r.monitor?.watching) && r.report?.status === "blocked") b.said++;
    else if (r.status === "DONE" || r.monitor?.watching) b.done++;
    else if (r.status === "FAILED") b.failed++;
    // Review P2-5, as the design: running, queued and waiting-for-you items are what 全部暂停 can stop.
    else if (["QUEUED", "RUNNING", "NEEDS_CONFIRM"].includes(r.status)) b.live++;
    if ((Date.parse(r.updatedAt) || 0) > (Date.parse(b.updatedAt) || 0)) b.updatedAt = r.updatedAt;
    byId.set(b.id, b);
  }
  const over = (b: GoalBatch) => b.done + b.said + b.failed >= b.total;
  return [...byId.values()].sort((a, b) => Number(over(a)) - Number(over(b))
    || (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0) || a.id.localeCompare(b.id));
}

/** "这次交办 · 2/3 完成 · 1 件子 Bot 说没做成 · 1 件没完成" */
export const batchLabel = (b: Pick<GoalBatch, "done" | "total" | "failed"> & { said?: number }) =>
  `这次交办 · ${b.done}/${b.total} 完成${b.said ? ` · ${b.said} 件子 Bot 说没做成` : ""}${b.failed ? ` · ${b.failed} 件没完成` : ""}`;

/** Final review P1-1: a finished task whose sub-Bot reported blocked is never counted as done. */
export const saidNotDone = (row: Pick<SubRow, "status" | "report">) => row.status === "DONE" && row.report?.status === "blocked";

/** Final verify P2-4: the 已完成 group's head, counted as 这次交办 counts: "2" or "2 · 1 件子 Bot 说没做成 · 1 件没完成". */
export function doneHead(rows: readonly Pick<SubRow, "status" | "report" | "monitor" | "asks">[]): { done: number; note: string } {
  const said = rows.filter(saidNotDone).length, failed = rows.filter(r => r.status === "FAILED").length;
  return { done: rows.length - said - failed, note: (said ? ` · ${said} 件子 Bot 说没做成` : "") + (failed ? ` · ${failed} 件没完成` : "") };
}

/**
 * The label, tone and group a row shows. A monitor that keeps watching is
 * "监控中" under 进行中 (it is not finished); a paused one says so.
 */
export function rowMeta(row: Pick<SubRow, "status" | "monitor" | "asks" | "work" | "report" | "triage" | "stopped" | "changedAfterPass">): RowMeta {
  // D2 定法 8: the standing 细查记录 never drops into the folded 已完成 group; between triages it says so.
  if (row.triage && statusMeta[row.status].group === "done") return { label: "常驻 · 没在查", tone: "gray", group: "run", rank: 5.8 };
  // R6z (real base): without a sandbox a check waits in CHECKING for one 扩权 card; the row said "验收中" under
  // 进行中, so nothing in the list told the owner a card was waiting.
  if (row.stopped) return { label: "未完成", tone: "red", group: "pause", rank: 6 };
  // R3 P2-3 (r19b S6): passed, then its file changed; it waits on the owner's pick (用哪份), so it is not 已完成.
  // R3b P3-4: said before the generic 待回复 its waiting card brings (design 07d49a1).
  if (row.changedAfterPass) return { label: "验收后被改过", tone: "amber", group: "ask", rank: 0.5 };
  if (row.asks) return statusMeta.NEEDS_CONFIRM;
  // Final verify P2-4: passed, but the sub-Bot said it could not do it. Counted apart, as goalBatches and the rail do.
  if (saidNotDone(row)) return { label: "子 Bot 说没做成", tone: "red", group: "done", rank: 7.5 };
  const m = row.monitor;
  // R3 N3: what monitoring finds is 异常, the same word as the check's reminder.
  if (m?.watching) return m.lastOk === false ? { label: "监控 · 异常", tone: "red", group: "run", rank: 1.5 }
    : { label: "监控中", tone: "blue", group: "run", rank: 5.5 };
  if (m && row.status === "PAUSED") return { ...statusMeta.PAUSED, label: "监控已暂停" };
  // QUEUED describes the handoff to the executor. Planning, trials and
  // rework can already be running before that handoff.
  if (row.status === "QUEUED") {
    const state = row.work?.latest?.status;
    if (state === "ask") return statusMeta.NEEDS_CONFIRM;
    if (state === "running") return statusMeta.RUNNING;
  }
  return statusMeta[row.status];
}

const legacyStatus: Record<ChatSummary["status"], TaskStatus> = {
  READY: "DONE", SUBMITTING: "RUNNING", WORKING: "RUNNING", WAITING_APPROVAL: "NEEDS_CONFIRM",
  SUBMIT_UNKNOWN: "UNKNOWN", FAILED: "FAILED",
};
export const fromLegacy = (status: ChatSummary["status"] | null | undefined): TaskStatus =>
  (status && legacyStatus[status]) || "DONE";

const later = (a: string, b: string) => (Date.parse(a) || 0) >= (Date.parse(b) || 0) ? a : b;

// Task receipts can enrich a worker transcript, but cannot create a conversation.
export function conversationRows(rows: readonly SubRow[]) {
  return rows.filter(r => r.triage || (!!r.chatId && (!r.taskId || r.ownerKind === "sub")));
}

// Merge by session or task id. The task carries the executor's latest receipts.
export function buildSubRows({ tasks, sessions, legacy, mainId, mainName }: {
  tasks: TaskView[]; sessions: SessionView[]; legacy: ChatSummary[]; mainId: string | null; mainName: string;
}): SubRow[] {
  const rows = new Map<string, SubRow>();
  // R9 (live 4170: "moni 交代给 moni"): a task is the main Bot's until a sub-Bot is bound; that is arranging, not doing.
  const exec = (owner: { kind: "main" | "sub"; name: string }, status?: TaskStatus) => owner.kind === "sub" ? owner.name
    : status === "QUEUED" ? ARRANGING : status === "FAILED" ? NOT_ARRANGED : mainName;
  for (const s of sessions) {
    if (s.kind !== "sub" || s.id === mainId) continue;
    // 2026-12-17: a session opened with the left 「+」 is the main Bot's own and can be talked in.
    const direct = !s.taskId && s.direct === true;
    const legacy = !s.taskId && !direct;
    rows.set(s.id, { id: s.id, chatId: s.id, taskId: s.taskId, receipt: s.receipt, title: s.title || (legacy ? "旧对话" : ""),
      exec: legacy ? "旧对话" : direct ? mainName : exec(s.owner, s.status), ownerKind: legacy ? "legacy" : s.owner.kind, status: s.status, summary: "",
      updatedAt: s.updatedAt, readOnly: !direct && !(s.taskId && s.owner.kind === "sub"), ...(direct ? { direct } : {}) });
  }
  for (const t of tasks) {
    if (t.sessionId && t.sessionId === mainId) continue;
    if (t.triage) {
      // D2 定法 8: every triage is a section of the one standing 核查助手 · 细查记录, never a row of its own.
      for (const [k, r] of rows) if (k !== TRIAGE_ROW && (r.taskId === t.id || (t.sessionId && r.chatId === t.sessionId))) rows.delete(k);
      const old = rows.get(TRIAGE_ROW);
      const newer = !old || (Date.parse(t.updatedAt) || 0) >= (Date.parse(old.updatedAt) || 0);
      const n = (old?.sections ?? 0) + 1;
      const status: TaskStatus = old && statusMeta[old.status].rank < statusMeta[t.status].rank ? old.status : t.status;
      rows.set(TRIAGE_ROW, { id: TRIAGE_ROW, chatId: null, taskId: null, receipt: null, title: TRIAGE_TITLE, exec: newer ? exec(t.owner, t.status) : old!.exec,
        ownerKind: newer ? t.owner.kind : old!.ownerKind, status, summary: `共 ${n} 段细查`, updatedAt: newer ? t.updatedAt : old!.updatedAt,
        readOnly: true, triage: true, sections: n });
      continue;
    }
    const stop = t.status === "NEEDS_CONFIRM" && stoppedReason(t.confirmation);
    const key = t.sessionId ?? "task:" + t.id;
    const old = rows.get(key) ?? [...rows.values()].find(r => r.taskId === t.id);
    if (old && old.id !== key) rows.delete(old.id);
    const activity = t.work?.latest ? later(t.updatedAt, t.work.latest.at) : t.updatedAt;
    rows.set(key, { id: key, chatId: t.sessionId ?? old?.chatId ?? null, taskId: t.id, receipt: t.receipt, title: t.title,
      exec: exec(t.owner, t.status), ownerKind: t.owner.kind, ...(t.publicLookup ? {publicLookup:true} : {}), status: t.status, summary: stop || t.summary, ...(stop ? { stopped:true } : {}),
      ...(t.progressAt ? {progressAt:t.work?.latest ? later(t.progressAt,t.work.latest.at) : t.progressAt} : {}),
      updatedAt: old ? later(activity, old.updatedAt) : activity, attempt: t.attempt, revision: t.revision,
      readOnly: t.owner.kind !== "sub" || !t.sessionId, ...(t.request ? { request: t.request } : {}), ...(t.brief ? { brief: t.brief } : {}), ...(t.monitor ? { monitor: t.monitor } : {}),
      ...(t.goal && t.goal.total >= 2 ? { goal: t.goal } : {}), ...(t.report ? { report: t.report } : {}),
      // Retest H P2: an ended task's leftover card is not 待回复.
      ...((t.confirmation || t.toolBlocked) && !["NEEDS_CONFIRM", "DONE", "FAILED", "CANCELLED"].includes(t.status) ? { asks: true } : {}),
      ...(t.steps?.length ? { steps: t.steps, stepCount: t.stepCount ?? t.steps.length } : {}),
      ...(t.workspacePath ? { folder: t.workspacePath } : {}), ...(t.work ? { work: t.work } : {}), ...(t.changedAfterPass ? { changedAfterPass: true as const } : {}) });
  }
  for (const c of legacy) {
    if (c.id === mainId || rows.has(c.id)) continue;
    rows.set(c.id, { id: c.id, chatId: c.id, taskId: null, receipt: null, title: c.title || "旧对话", exec: "旧对话",
      ownerKind: "legacy", status: fromLegacy(c.status), summary: "", updatedAt: c.updatedAt, readOnly: true });
  }
  return [...rows.values()].sort((a, b) => rowMeta(a).rank - rowMeta(b).rank
    || (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0) || a.id.localeCompare(b.id));
}

export function matchRow(row: SubRow, query: string) {
  const needle = query.trim().toLowerCase();
  return !needle || [row.title, row.exec, rowMeta(row).label, row.status === "FAILED" ? "失败" : "", row.receipt ?? "",
    row.status === "QUEUED" && row.work?.latest ? rowLine(row) : row.summary]
    .join(" ").toLowerCase().includes(needle);
}

export function groupRows(rows: SubRow[], query: string, filter: SubFilter, goal = "") {
  const shown = rows.filter(r => (filter === "all" || rowMeta(r).group === filter) && (!goal || r.goal?.id === goal) && matchRow(r, query));
  const of = (g: SubGroup) => shown.filter(r => rowMeta(r).group === g);
  return { shown: shown.length, ask: of("ask"), run: of("run"), pause: of("pause"), done: of("done") };
}

// Fallback when the server did not send counts. Never shows an unknown as zero:
// UNKNOWN keeps its own counter (待核对), PAUSING counts as running.
export const countKey = { RUNNING: "running", PAUSING: "running", QUEUED: "queued", NEEDS_CONFIRM: "needsConfirm", CHECKING: "checking",
  UNKNOWN: "unknown", PAUSED: "paused", DONE: "done", FAILED: "failed", CANCELLED: "cancelled" } as const satisfies Record<TaskStatus, keyof TaskCounts>;
export function countTasks(tasks: TaskView[]): TaskCounts {
  const c: TaskCounts = { total: tasks.length, running: 0, queued: 0, needsConfirm: 0, checking: 0, unknown: 0, paused: 0, done: 0, failed: 0, cancelled: 0 };
  for (const t of tasks) {
    const key = countKey[t.status];
    if (key) c[key]++;
  }
  return c;
}

// A command answer changes one task before the next GET /tasks?since= arrives.
// Move that task between counters so the numbers follow the click at once.
export function shiftCounts(counts: TaskCounts, before: TaskView | undefined, after: TaskView): TaskCounts {
  const next = { ...counts };
  if (before) next[countKey[before.status]] = Math.max(0, next[countKey[before.status]] - 1);
  else next.total++;
  next[countKey[after.status]]++;
  return next;
}

// GET /tasks?since= may repeat rows. Merge by id and keep the newer one.
export function mergeTasks(current: TaskView[], changes: TaskView[]) {
  const byId = new Map(current.map(t => [t.id, t]));
  for (const t of changes) {
    const old = byId.get(t.id);
    // A single-task answer (a command) carries no ledger fields: keep the listed goal (it never changes)
    // and the listed report while it is still about the same attempt.
    if (!old || (Date.parse(t.updatedAt) || 0) >= (Date.parse(old.updatedAt) || 0)) byId.set(t.id, {
      ...t, ...(!t.goal && old?.goal ? { goal: old.goal } : {}),
      // Retest3 P2-1: the list carries no token meter (it changes per tool call, not per task update); keep the
      // figure fetched from the task detail so a list poll does not drop it between detail fetches.
      ...(!t.tokens && old?.tokens ? { tokens: old.tokens } : {}),
      ...(!t.report && old?.report && old.revision === t.revision && old.attempt === t.attempt ? { report: old.report } : {}) });
  }
  return [...byId.values()];
}

/**
 * Design (quickFind): ⌘K finds sub-sessions and sub-Bots. The chat workspace owns the one session source
 * (useSessionData); it hands this summary to the app's finder, and the finder asks it back by window event.
 */
export type FinderSession = { id: string; title: string; exec: string; status: string };
export type FinderSessions = { sessions: FinderSession[]; bots: string[]; tasks: FinderSession[] };
export const OPEN_SESSION = "mb-open-session";
export const OPEN_SESSIONS = "mb-open-sessions";
export const OPEN_MAIN = "mb-open-main";
export function finderSessions(rows: SubRow[], tasks: SubRow[]): FinderSessions {
  return { tasks: tasks.map(r=>({id:r.taskId!,title:r.title,exec:r.exec,status:rowMeta(r).label})),
    sessions: rows.map(r => ({ id: r.id, title: r.title, exec: r.exec, status: rowMeta(r).label })),
    bots: subBots(rows).map(b => b.name) };
}

export function subBots(rows: SubRow[]) {
  const bots = new Map<string, { name: string; live: number; paused: number; total: number }>();
  for (const r of rows) {
    if (r.ownerKind !== "sub") continue;
    const b = bots.get(r.exec) ?? { name: r.exec, live: 0, paused: 0, total: 0 };
    b.total++;
    // The conversation groups also include pending confirmations, standing logs and scheduled monitors.
    if (r.status === "PAUSED") b.paused++;
    else if (rowMeta(r).running && !r.triage && r.taskId) b.live++;
    bots.set(r.exec, b);
  }
  return [...bots.values()].sort((a, b) => b.live - a.live || a.name.localeCompare(b.name, "zh-CN"));
}

export const botLoad = (b: { live: number; paused?: number }) =>
  b.live ? b.live + " 项任务运行中" : b.paused ? b.paused + " 项任务已暂停" : "";

/** Design (subGroups): the left column is every sub-session, newest first, in one list. */
export const recentRows = <T extends { id: string; updatedAt: string }>(rows: readonly T[]) => [...rows].sort((a, b) =>
  (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0) || a.id.localeCompare(b.id));

/** Decisions can update a task's status, never add rows. The standing triage log is a session. */
export function taskRows(rows: readonly SubRow[], items: readonly PendingItem[] = [], query = "") {
  const waiting = new Map(items.filter(i => i.part === "tasks" && i.taskId).map(i => [i.taskId, i]));
  const tasks = rows.filter(r => r.taskId && !r.triage).map(r => {
    const pending = waiting.get(r.taskId);
    return pending ? { ...r, asks: true, updatedAt: later(r.updatedAt, pending.updatedAt) } : r;
  });
  return recentRows(tasks.filter(r => matchRow(r, query)));
}

/** Design (taskStep): the line under a task's title: where it is now. */
export function taskStepText(row: Pick<SubRow, "status" | "summary" | "steps">): string {
  if (row.status === "DONE") return "已做完";
  if (row.status === "PAUSED") return "暂停中，进度已保存";
  const last = row.steps?.at(-1);
  return row.summary || (last ? stepLine(last) : "") || "还没开始";
}

/** Design: an address for the task page. #tasks, #tasks/<group> (scrolls to it) or #tasks/t/<task id> (opens it). */
// 2026-12-17: #tasks/t/<task id>/w/<work item id> opens that work item's own detail layer.
export const taskHash = (taskId?: string, workId?: string) =>
  "#tasks" + (taskId ? "/t/" + taskId + (workId ? "/w/" + encodeURIComponent(workId) : "") : "");
// Keep the health snapshot's window. Session activity can be newer than the task.
export const failedTasksHash = (observedAt: string | null) =>
  "#tasks/failed" + (observedAt ? "/" + Date.parse(observedAt) : "");

export function failedTasksAt(hash: string) {
  if (hash === "#tasks/failed") return Date.now();
  const match = /^#tasks\/failed\/(\d{1,15})$/.exec(hash);
  return match ? Number(match[1]) : null;
}

export function failedTaskIds(tasks: TaskView[], at: number) {
  return new Set(tasks.filter(t => {
    const updated = Date.parse(t.updatedAt);
    return t.status === "FAILED" && updated >= at - 86_400_000 && updated <= at;
  }).map(t => t.id));
}

const TASK_HASH = /^#tasks\/t\/([0-9a-f-]{36})(?:\/w\/([^/]{1,240}))?$/i;
export function hashTask(hash: string): string | undefined {
  return TASK_HASH.exec(hash)?.[1]?.toLowerCase();
}
export function hashWork(hash: string): string | undefined {
  const w = TASK_HASH.exec(hash)?.[2];
  try { return w ? decodeURIComponent(w) : undefined; } catch { return undefined; }
}

export const sayInMainPrefix = (title: string) => `关于子会话「${title}」：`;
export function appendLine(draft: string, line: string) {
  return draft.trim() ? draft.replace(/\s*$/, "") + "\n" + line : line;
}
