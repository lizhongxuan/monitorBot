import { request } from "./api";
import type { AcceptTaskBody, AcceptTaskResult, SessionList, TaskChanges } from "./task-contract";

const base = "/api/monitor";
export const taskApi = {
  // One aggregated read for counts and rows; the workbench never polls each task.
  changes: (since?: string, signal?: AbortSignal) =>
    request<TaskChanges>(base + "/tasks" + (since ? "?since=" + encodeURIComponent(since) : ""), signal ? { signal } : {}),
  sessions: (before?: string, signal?: AbortSignal) =>
    request<SessionList>(base + "/sessions" + (before ? "?before=" + encodeURIComponent(before) : ""), signal ? { signal } : {}),
  accept: (body: AcceptTaskBody) =>
    request<AcceptTaskResult>(base + "/tasks", { method: "POST", body: JSON.stringify(body), timeoutMs: 30_000 }),
};
