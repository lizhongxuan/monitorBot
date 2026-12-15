import type { FastifyInstance } from "fastify";
import type { AppConfig } from "../../config.ts";
import type { MonitorDatabase } from "../../monitor/store/database.ts";
import type {
  AcceptTaskBody, AcceptTaskResult, SessionList, TaskChanges, TaskCommandBody, TaskCommandResult, TaskView,
} from "../../../web/monitor/src/task-contract.ts";
import { denyRole, errorBody, requestActor, requireRoles } from "./shared.ts";

type Deps = { config: AppConfig; database: MonitorDatabase };

// shortcut: fixed data so the workbench can build against the contract; the
// real store replaces it in PA-01 A1.
const at = "2026-12-15T00:00:00.000Z";
export const stubTasks: TaskView[] = [
  { id: "00000000-0000-4000-8000-0000000000a1", receipt: "T-000001", title: "订单导出 S1", status: "RUNNING",
    acceptance: "NONE", revision: 1, attempt: 1, owner: { kind: "sub", botId: "stub-dev", name: "开发助手" },
    sessionId: "00000000-0000-4000-8000-0000000000b1", parentSessionId: "00000000-0000-4000-8000-0000000000b0",
    dependsOn: [], summary: "正在执行", createdAt: at, updatedAt: at },
  { id: "00000000-0000-4000-8000-0000000000a2", receipt: "T-000002", title: "消息筛选 S2", status: "QUEUED",
    acceptance: "NONE", revision: 1, attempt: 0, owner: { kind: "sub", botId: null, name: "待分配" },
    sessionId: null, parentSessionId: "00000000-0000-4000-8000-0000000000b0",
    dependsOn: [], summary: "已受理，排队中", createdAt: at, updatedAt: at },
];

export function stubChanges(): TaskChanges {
  return {
    items: stubTasks,
    counts: { total: 2, running: 1, queued: 1, needsConfirm: 0, checking: 0, unknown: 0, paused: 0, done: 0, failed: 0 },
    cursor: "0",
  };
}

export function stubSessions(): SessionList {
  const main = { id: "00000000-0000-4000-8000-0000000000b0", kind: "main" as const, title: "moni",
    owner: { kind: "main" as const, botId: null, name: "moni" }, taskId: null, receipt: null, parentId: null,
    status: "DONE" as const, createdAt: at, updatedAt: at };
  const t = stubTasks[0]!;
  return { main, items: [{ id: t.sessionId!, kind: "sub", title: t.title, owner: t.owner, taskId: t.id,
    receipt: t.receipt, parentId: main.id, status: t.status, createdAt: at, updatedAt: at }] };
}

// Fastify's default Ajv strips unknown keys instead of rejecting them. A task
// body naming an executor (e.g. nativeBot) must fail, never be silently ignored.
function strictKeys(allowed: string[]) {
  return async (request: { body: unknown }, reply: { code(n: number): { send(b: unknown): unknown } }) => {
    const body = request.body;
    const extra = body && typeof body === "object" ? Object.keys(body).filter(k => !allowed.includes(k)) : [];
    if (extra.length) return reply.code(400).send(errorBody("INVALID_REQUEST", "不支持的字段：" + extra.join(",")));
  };
}

const uuid = { type: "string", format: "uuid" };
const requestId = { type: "string", minLength: 8, maxLength: 200, pattern: "^[a-zA-Z0-9_.:-]+$" };

export async function registerTaskRoutes(app: FastifyInstance, { database }: Deps) {
  await app.register(async routes => {
    routes.addHook("preHandler", async (request, reply) => {
      const actor = requestActor(request);
      reply.header("Cache-Control", "no-store");
      if (!requireRoles(actor, "operator", "admin", "reviewer"))
        return denyRole(database, actor, reply, { action: "task.access", objectType: "task" });
    });
    routes.get<{ Querystring: { since?: string } }>("/api/monitor/tasks", {
      schema: { querystring: { type: "object", additionalProperties: false, properties: { since: { type: "string", pattern: "^[0-9]{1,20}$" } } } },
    }, async () => stubChanges());
    routes.get<{ Params: { id: string } }>("/api/monitor/tasks/:id", {
      schema: { params: { type: "object", required: ["id"], properties: { id: uuid } } },
    }, async (request, reply) => stubTasks.find(t => t.id === request.params.id)
      ?? reply.code(404).send(errorBody("NOT_FOUND", "任务不存在或不可见")));
    routes.post<{ Body: AcceptTaskBody }>("/api/monitor/tasks", {
      preValidation: strictKeys(["requestId", "message", "title", "sessionId", "dependsOn"]),
      schema: { body: { type: "object", additionalProperties: false, required: ["requestId", "message"], properties: {
        requestId, message: { type: "string", minLength: 1, maxLength: 20_000 }, title: { type: "string", minLength: 1, maxLength: 120 },
        sessionId: uuid, dependsOn: { type: "array", maxItems: 32, uniqueItems: true, items: uuid },
      } } },
    }, async (): Promise<AcceptTaskResult> => ({ task: stubTasks[1]!, replayed: false }));
    routes.post<{ Params: { id: string }; Body: TaskCommandBody }>("/api/monitor/tasks/:id/commands", {
      preValidation: strictKeys(["requestId", "kind", "expectedRevision", "message"]),
      schema: { params: { type: "object", required: ["id"], properties: { id: uuid } },
        body: { type: "object", additionalProperties: false, required: ["requestId", "kind", "expectedRevision"], properties: {
          requestId, kind: { enum: ["pause", "resume", "revise"] }, expectedRevision: { type: "integer", minimum: 1 },
          message: { type: "string", minLength: 1, maxLength: 20_000 },
        } } },
    }, async (request, reply) => {
      const task = stubTasks.find(t => t.id === request.params.id);
      if (!task) return reply.code(404).send(errorBody("NOT_FOUND", "任务不存在或不可见"));
      const result: TaskCommandResult = { task, command: { id: "00000000-0000-4000-8000-0000000000c1", taskId: task.id,
        kind: request.body.kind, status: "ACCEPTED", expectedRevision: request.body.expectedRevision, requestedAt: at, ackedAt: null } };
      return result;
    });
    routes.get("/api/monitor/sessions", {
      schema: { querystring: { type: "object", additionalProperties: false, properties: { before: uuid } } },
    }, async () => stubSessions());
  });
}
