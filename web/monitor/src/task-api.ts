import { request } from "./api";
import type {
  AcceptTaskBody, AcceptTaskResult, SessionList, SessionView, TaskChanges, TaskCommandBody, TaskCommandResult, TaskCommandView,
  ReviewContent, ScheduledMonitor, ScheduleChange, TaskConfirmationBody, TaskView, TaskWorkView, WorkIoView,
} from "./task-contract";
import type { GoalStopBody, GoalStopView } from "./ledger-contract";

const base = "/api/monitor";
const id = (value: string) => encodeURIComponent(value);
export const taskApi = {
  schedules: (options: {signal?:AbortSignal;timeoutMs?:number} = {}) =>
    request<{items:ScheduledMonitor[]}>(base+"/scheduled-monitors", options),
  changeSchedule: (taskId:string, body:ScheduleChange) =>
    request<{id:string}>(base+"/scheduled-monitors/"+id(taskId), {method:"POST",body:JSON.stringify(body)}),
  // One aggregated read for counts and rows; the workbench never polls each task.
  changes: (since?: string, signal?: AbortSignal) =>
    request<TaskChanges>(base + "/tasks" + (since ? "?since=" + encodeURIComponent(since) : ""), signal ? { signal } : {}),
  sessions: (before?: string, signal?: AbortSignal) =>
    request<SessionList>(base + "/sessions" + (before ? "?before=" + encodeURIComponent(before) : ""), signal ? { signal } : {}),
  // Creates the single main session once; concurrent calls return the same one.
  ensureMain: () => request<SessionView>(base + "/sessions/main", { method: "POST", body: "{}" }),
  // Left 「+」: a new sub session the main Bot answers in. A retry with the same requestId returns the same one.
  createSession: (requestId: string) => request<SessionView>(base + "/sessions", { method: "POST", body: JSON.stringify({ requestId }) }),
  accept: (body: AcceptTaskBody) =>
    request<AcceptTaskResult>(base + "/tasks", { method: "POST", body: JSON.stringify(body), timeoutMs: 30_000 }),
  get: (taskId: string) => request<TaskView>(base + "/tasks/" + id(taskId)),
  command: (taskId: string, body: TaskCommandBody) =>
    request<TaskCommandResult>(base + "/tasks/" + id(taskId) + "/commands", { method: "POST", body: JSON.stringify(body), timeoutMs: 30_000 }),
  work: (taskId: string, signal?: AbortSignal) =>
    request<TaskWorkView>(base + "/tasks/" + id(taskId) + "/work", signal ? { signal } : {}),
  workIo: (taskId: string, item: string, signal?: AbortSignal) =>
    request<WorkIoView>(base + "/tasks/" + id(taskId) + "/work/" + id(item) + "/io", signal ? { signal } : {}),
  review: (taskId: string, confirmationId: string) =>
    request<{ content: ReviewContent } | { reason: string }>(base + "/tasks/" + id(taskId) + "/confirmations/" + id(confirmationId) + "/review"),
  commands: (taskId: string, signal?: AbortSignal) =>
    request<{ items: TaskCommandView[] }>(base + "/tasks/" + id(taskId) + "/commands", signal ? { signal } : {}),
  confirm: (taskId: string, confirmationId: string, body: TaskConfirmationBody) =>
    request<TaskView>(base + "/tasks/" + id(taskId) + "/confirmations/" + id(confirmationId),
      { method: "POST", body: JSON.stringify(body), timeoutMs: 60_000 }),
  // PA-21: pause every item of one hand-over (each through its own pause command).
  stopGoal: (goalId: string, body: GoalStopBody) =>
    request<GoalStopView>(base + "/work-goals/" + id(goalId) + "/stop", { method: "POST", body: JSON.stringify(body), timeoutMs: 30_000 }),
  // R3 P2-3: which result to use once its file changed after the pass.
  chooseResult: (taskId: string, body: { revision: number; use: "passed" | "current" }) =>
    request<{ task: TaskView }>(base + "/tasks/" + id(taskId) + "/result-choice", { method: "POST", body: JSON.stringify(body), timeoutMs: 30_000 }),
};
