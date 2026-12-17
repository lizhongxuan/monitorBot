// PA-21 work ledger, shared by the server and the workbench.

/**
 * The goal a task belongs to, on TaskView only when the goal has two or more
 * items (one hand-over of several things). A task accepted on its own has none.
 */
export interface TaskGoalRef {
  id: string;
  /** Plain text: the hand-over's short title. */
  title: string;
  /** How many tasks the goal has in all. */
  total: number;
}

/** POST /api/monitor/work-goals/:id/stop */
export interface GoalStopBody { requestId: string }
export interface GoalStopView {
  goalId: string;
  /** Items whose pause was accepted (paused at once or being paused). */
  paused: string[];
  /** Items that could not be paused now (finished, already paused, waiting to be checked). */
  skipped: string[];
}

/** On a merged RESULT reminder: the goal it reports on (ReminderView.goal). */
export interface ReminderGoalRef { id: string; title: string }

/** What the sub-Bot said about the current attempt (its report block). Data only: never the verdict. */
export interface TaskReportView {
  attempt: number;
  status: "done" | "blocked" | "question" | "none";
  /** block: a valid block; missing: none was written; invalid: a block was written but voided. */
  source: "block" | "missing" | "invalid";
  /** blocked: why it could not go on; question: what it asked. */
  why: string;
  /** Characters cut off why / summary; the full text is in the sub-session. */
  whyClipped: number;
  summary: string;
  clipped: number;
  artifacts: Record<string, string>;
  at: string;
}

export type GoalState = "OPEN" | "REPORTED" | "STOPPED";
/** GET /api/monitor/work-goals?state= : hand-overs of two or more tasks, newest first (at most 50). */
export interface WorkGoalView {
  id: string;
  title: string;
  state: GoalState;
  round: number;
  total: number;
  /** Passed and not reported blocked by the sub-Bot. */
  passed: number;
  /** Passed, but the sub-Bot reported blocked on that attempt: 子 Bot 说没做成 (never counted as done). */
  said: number;
  failed: number;
  /** Items without a result yet. */
  open: number;
  /** Items waiting for the owner: NEEDS_CONFIRM, or an open card in any state (e.g. 扩权 while CHECKING). */
  needsYou: number;
  createdAt: string;
  updatedAt: string;
}
export type GoalItemFlag = "stale" | "report_missing" | "blocked";
/** GET /api/monitor/work-goals/:id */
export interface WorkGoalDetail extends WorkGoalView {
  items: {
    id: string; receipt: string; title: string; status: import("./task-contract").TaskStatus; acceptance: import("./task-contract").TaskAcceptance;
    revision: number; attempt: number; sessionId: string | null; report?: TaskReportView; flags: GoalItemFlag[];
  }[];
}
/** GET /api/monitor/work-goals/:id/events?since=<cursor> : the task changes of a goal; rows may repeat, none are missed. */
export interface WorkGoalEvents {
  items: { taskId: string; revision: number; attempt: number; from: string | null; to: string; acceptance: string; actor: "server" | "moni" | "person"; at: string }[];
  cursor: string;
}

/**
 * Card ids of the local rework cards ("子 Bot 说做不下去" and the over-budget card).
 * They take one of their options only (review P0-2); the server answers free text with 409.
 */
export const CHOICE_CARD_PREFIX = "moni-rework:";
export const isChoiceCard = (id: string) => id.startsWith(CHOICE_CARD_PREFIX);

/**
 * Design round 11: the plain line on a "子 Bot 说做不下去" card when moni could not write one in time: the first
 * sentence of the sub-Bot's words (at most 90 characters), or a fixed line when it said nothing.
 */
export function plainFallback(said: string): string {
  const text = said.replace(/\s+/g, " ").trim();
  const first = (text.match(/^[^。！？!?]+[。！？!?]?/)?.[0] ?? text).trim();
  if (!first) return "子 Bot 没说原因，验收也没通过。";
  return first.length > 90 ? first.slice(0, 88) + "…" : first;
}
/** moni's line is one short sentence: 4 to 80 characters on one line, no link and no code. */
export function plainProblems(line: string): string[] {
  const p: string[] = [];
  if (line.length < 4 || line.length > 80) p.push("plain 要 4 到 80 个字");
  if (/[\r\n]/.test(line)) p.push("plain 只能一行");
  if (/https?:\/\/|`/.test(line)) p.push("plain 里不要链接或代码");
  return p;
}
