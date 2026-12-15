import { request } from "./api";
import type { AcceptTaskBody, AcceptTaskResult, SessionList, SessionView, TaskChanges } from "./task-contract";

const base = "/api/monitor";
export const taskApi = {
  // One aggregated read for counts and rows; the workbench never polls each task.
  changes: (since?: string, signal?: AbortSignal) =>
    request<TaskChanges>(base + "/tasks" + (since ? "?since=" + encodeURIComponent(since) : ""), signal ? { signal } : {}),
  sessions: (before?: string, signal?: AbortSignal) =>
    request<SessionList>(base + "/sessions" + (before ? "?before=" + encodeURIComponent(before) : ""), signal ? { signal } : {}),
  // Creates the single main session once; concurrent calls return the same one.
  ensureMain: () => request<SessionView>(base + "/sessions/main", { method: "POST", body: "{}" }),
  accept: (body: AcceptTaskBody) =>
    request<AcceptTaskResult>(base + "/tasks", { method: "POST", body: JSON.stringify(body), timeoutMs: 30_000 }),
};
