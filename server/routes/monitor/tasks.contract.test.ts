import fastify from "fastify";
import { describe, expect, it } from "vitest";
import type { Actor } from "../../monitor/domain.ts";
import type { MonitorDatabase } from "../../monitor/store/database.ts";
import type { AppConfig } from "../../config.ts";
import { TASK_STATUSES, type TaskChanges, type TaskView } from "../../../web/monitor/src/task-contract.ts";
import { registerTaskRoutes } from "./tasks.ts";

const actor: Actor = { userId: "me", displayName: "me", organizationId: "o", projectId: "p", roles: ["admin"], authMode: "local", csrfToken: "x" };
const taskKeys = ["id", "receipt", "title", "status", "acceptance", "revision", "attempt", "owner", "sessionId",
  "parentSessionId", "dependsOn", "summary", "createdAt", "updatedAt"].sort();

export function expectTaskShape(task: TaskView) {
  expect(Object.keys(task).sort()).toEqual(taskKeys);
  expect(TASK_STATUSES).toContain(task.status);
  expect(["NONE", "PASSED", "FAILED"]).toContain(task.acceptance);
  expect(["main", "sub"]).toContain(task.owner.kind);
  expect(task.receipt).toMatch(/^T-\d{6,}$/);
}

describe("task contract stub routes", () => {
  it("serve the frozen TaskView, TaskChanges and SessionList shapes", async () => {
    const app = fastify();
    app.addHook("onRequest", async request => { (request as { actor?: Actor }).actor = actor; });
    await registerTaskRoutes(app, { config: {} as AppConfig, database: {} as MonitorDatabase });
    const list = (await app.inject({ method: "GET", url: "/api/monitor/tasks?since=0" })).json<TaskChanges>();
    expect(Object.keys(list).sort()).toEqual(["counts", "cursor", "items"]);
    list.items.forEach(expectTaskShape);
    expect(list.counts.total).toBe(list.items.length);
    const accepted = await app.inject({ method: "POST", url: "/api/monitor/tasks", payload: { requestId: "req-000001", message: "做 S2" } });
    expect(accepted.statusCode).toBe(200);
    expectTaskShape(accepted.json().task);
    expect((await app.inject({ method: "POST", url: "/api/monitor/tasks", payload: { requestId: "req-000001", message: "x", nativeBot: "b" } })).statusCode).toBe(400);
    const sessions = (await app.inject({ method: "GET", url: "/api/monitor/sessions" })).json();
    expect(sessions.main.kind).toBe("main");
    expect(sessions.items.every((s: { kind: string }) => s.kind === "sub")).toBe(true);
    await app.close();
  });
});
