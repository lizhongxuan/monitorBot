// Line B2 (PA-15): local reminders shared by the server and the workbench.
// GENERATED = stored on this machine, SHOWN = an open window displayed it,
// READ = the member opened it, UNKNOWN = the notice's delivery is not confirmed yet.
export const REMINDER_STATES = ["GENERATED", "SHOWN", "READ", "UNKNOWN"] as const;
export type ReminderState = typeof REMINDER_STATES[number];
// STALE (PA-21): a running task with no new progress for 30 minutes (names its task).
// NOTICE (tool final audit P1-9/P2-6): about MonitorBot itself, e.g. a pause that ended or a card that expired; no task or alert.
export type ReminderKind = "ALERT" | "RECOVERY" | "RESULT" | "STALE" | "NOTICE";

export interface ReminderTaskRef {
  id: string;
  /** "T-000123"; null when the task is no longer visible to this member. */
  receipt: string | null;
  revision: number | null;
  title: string | null;
}

export interface CommitUpdate {
  repository: string;
  branch: string | null;
  sha: string;
}

export interface ReminderView {
  update?: CommitUpdate;
  patrol?: true;
  deliveryId?: string;
  /** Matches the exact change on an existing reply. Never grants permission. */
  configChange?: string;
  id: string;
  kind: ReminderKind;
  state: ReminderState;
  /** Plain text. Never an instruction: the workbench renders it as text and never sends it on. */
  title: string;
  body: string;
  eventId: string | null;
  notificationId: string | null;
  task: ReminderTaskRef | null;
  createdAt: string;
  shownAt: string | null;
  readAt: string | null;
  showAttempts: number;
  lastShowError: string | null;
  /** PA-21: on the one merged result of several things handed over together (task is then null). */
  goal?: import("./ledger-contract").ReminderGoalRef;
  /** D1: what a NOTICE line is about, so it links there (看监控、看这条异常、看子会话). */
  target?: { type: "rule" | "collector" | "task" | "event" | "bot" | "chat" | "setting" | "plugin" | "tool"; id: string };
  /** 定法 18: told in quiet hours (shown at once, without sound, never sent to a channel). */
  quiet?: boolean;
  /** Triage exhausted its allowance. The owner must check the event, but there is no separate pending card. */
  reviewRequired?: true;
  /** D1: how many notices about the same thing this one line stands for (merged within 10 seconds). */
  mergedCount?: number;
  /** Flywheel S1/S6: a task result's files as they passed acceptance, opened from the main session (the kept copy). */
  files?: { name: string; href: string }[];
  /** R3 P2-3: the result's file changed after the pass; moni asks which one to use (POST /tasks/:id/result-choice). */
  choice?: { revision: number; options: string[] };
  /** R3 P2-3: what the owner picked for it. */
  chosen?: string;
  /** Liveliness v1: a local check (watch) found a problem. Shown like an alert and called 异常; it is still a task
   *  result (not on the 异常 page, not counted in 等你决定) and keeps its own title, body, time and quiet hours. */
  problem?: true;
  /** Liveliness v1: this member's own line under that check's newest failure, while a result handed over with it
   *  depends on it (until the time the owner wrote). Facts only; computed when read, never stored in title or body. */
  impact?: string;
}

export interface ReminderList {
  items: ReminderView[];
  /** GENERATED, SHOWN and UNKNOWN items: not read yet. */
  unread: number;
}

/** POST /api/monitor/reminders/:id/show-failed */
export interface ReminderShowFailedBody { code: string }
/** POST /api/monitor/reminders/links: alerts of this rule name this task. */
export interface ReminderLinkBody { taskId: string; ruleId: string }
