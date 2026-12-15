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
