// PA-15 (line B2): the member's local reminders and their display receipts.
// These routes only change a reminder's own state. They never send its text to a Bot,
// never create a task and never answer a confirmation.
import type { FastifyInstance } from "fastify";
import type { ReminderLinkBody, ReminderShowFailedBody } from "../../../web/monitor/src/reminder-contract.ts";
import {
  linkTaskMonitor, listReminders, markReminderRead, markReminderShowFailed, markReminderShown,
} from "../../monitor/local-reminders.ts";
import { pendingItems } from "../../monitor/notice-reminders.ts";
import { pendingFromItems, type PendingView } from "../../../web/monitor/src/pending-contract.ts";
import type { MonitorDatabase } from "../../monitor/store/database.ts";
import { denyRole, errorBody, requestActor, requireRoles, storeScope } from "./shared.ts";

const id = { type: "object", required: ["id"], properties: { id: { type: "string", pattern: "^[0-9a-fA-F-]{36}$" } } };
const uuid = { type: "string", pattern: "^[0-9a-fA-F-]{36}$" };

export async function registerReminderRoutes(app: FastifyInstance, deps: { database: MonitorDatabase }): Promise<void> {
  app.get<{ Querystring: { limit?: number } }>("/api/monitor/reminders", {
    schema: { querystring: { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: 200 } } } },
  }, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const actor = requestActor(request);
    return deps.database.transaction(storeScope(actor), (tx) => listReminders(tx, request.query.limit ?? 50));
  });

  // D1: the one source of the 等你决定 number and its four parts, with the rows they are counted from.
  app.get("/api/monitor/pending", async (request, reply): Promise<PendingView> => {
    reply.header("Cache-Control", "no-store");
    const actor = requestActor(request);
    const items = await deps.database.transaction(storeScope(actor), pendingItems);
    return { ...pendingFromItems(items), items };
  });

  for (const [path, change] of [["shown", markReminderShown], ["read", markReminderRead]] as const) {
    app.post<{ Params: { id: string } }>(`/api/monitor/reminders/:id/${path}`, { schema: { params: id } }, async (request, reply) => {
      const actor = requestActor(request);
      const view = await deps.database.transaction(storeScope(actor), (tx) => change(tx, request.params.id));
      if (!view) return reply.code(404).send(errorBody("NOT_FOUND", "提醒不存在或不可见", request.id));
      return view;
    });
  }

  app.post<{ Params: { id: string }; Body: ReminderShowFailedBody }>("/api/monitor/reminders/:id/show-failed", {
    schema: { params: id, body: { type: "object", required: ["code"], properties: { code: { type: "string", pattern: "^[A-Z][A-Z0-9_]{1,63}$" } } } },
  }, async (request, reply) => {
    const actor = requestActor(request);
    const view = await deps.database.transaction(storeScope(actor), (tx) => markReminderShowFailed(tx, request.params.id, request.body.code));
    if (!view) return reply.code(404).send(errorBody("NOT_FOUND", "提醒不存在或不可见", request.id));
    return view;
  });

  app.post<{ Body: ReminderLinkBody }>("/api/monitor/reminders/links", {
    schema: { body: { type: "object", required: ["taskId", "ruleId"], properties: { taskId: uuid, ruleId: uuid } } },
  }, async (request, reply) => {
    const actor = requestActor(request);
    if (!requireRoles(actor, "admin", "operator")) {
      return denyRole(deps.database, actor, reply, { action: "reminder.task_link", objectType: "rule", objectId: request.body.ruleId });
    }
    const result = await deps.database.transaction(storeScope(actor), (tx) => linkTaskMonitor(tx, request.body.taskId, request.body.ruleId));
    if (result === "linked") return { taskId: request.body.taskId, ruleId: request.body.ruleId };
    if (result === "conflict") return reply.code(409).send(errorBody("RULE_ALREADY_LINKED", "该监控已关联其他任务", request.id));
    return reply.code(404).send(errorBody("NOT_FOUND", result === "task_missing" ? "任务不存在或不可见" : "监控规则不存在", request.id));
  });
}
