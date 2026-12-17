import type { FastifyInstance } from "fastify";
import type { AppConfig } from "../../config.ts";
import type { Actor } from "../../monitor/domain.ts";
import type { MonitorDatabase } from "../../monitor/store/database.ts";
import type { StoreTransaction } from "../../monitor/store/types.ts";
import type { AcceptTaskBody, AssistantProfile, TaskCommandBody } from "../../../web/monitor/src/task-contract.ts";
import {
  acceptTask, assistantName, commandTask, createMainBotSession, ensureMainSession, getSession, getTask, listCommands, listSessions, mainBotId,
  renameAssistant, taskChanges,
} from "../../monitor/tasks.ts";
import { respondTask } from "../../monitor/task-runner.ts";
import { settleToolApproval } from "../../monitor/tools/gateway.ts";
import { getGoal, goalEvents, listGoals, stopGoal } from "../../monitor/ledger/goals.ts";
import type { GoalState, GoalStopBody } from "../../../web/monitor/src/ledger-contract.ts";

// Review P2-2: task changes made by the owner's own command are recorded as actor "person" in task events.
const person = (t: StoreTransaction) => t.query("SELECT set_config('app.actor','person',true)");
import { alwaysConfirm, ANSWERED_ALREADY, answeredAlready, answerTaskConfirmation, confirmationAction } from "../../monitor/authorization.ts";
import type { TaskConfirmationBody } from "../../../web/monitor/src/task-contract.ts";
import { enabled, prefix } from "./native-bots.ts";
import { denyRole, errorBody, requestActor, requireRoles, storeScope } from "./shared.ts";

type Deps = { config: AppConfig; database: MonitorDatabase };

// Fastify's default Ajv strips unknown keys instead of rejecting them. A task
// body naming an executor (e.g. nativeBot) must fail, never be silently ignored.
export function strictKeys(allowed: string[]) {
  return async (request: { body: unknown }, reply: { code(n: number): { send(b: unknown): unknown } }) => {
    const body = request.body;
    const extra = body && typeof body === "object" ? Object.keys(body).filter(k => !allowed.includes(k)) : [];
    if (extra.length) return reply.code(400).send(errorBody("INVALID_REQUEST", "不支持的字段：" + extra.join(",")));
  };
}

/** The member's recorded main Bot as a binding key. Users never choose an executor. */
export async function mainBot(tx: StoreTransaction, config: AppConfig, actor: Actor): Promise<string | null> {
  const origin = config.localTaskOrigin;
  if (!origin || !enabled(config, actor)) return null;
  const id = await mainBotId(tx, origin);
  return id ? prefix(origin) + id : null;
}

const uuid = { type: "string", format: "uuid" };
const params = { type: "object", required: ["id"], properties: { id: uuid } };
const requestId = { type: "string", minLength: 8, maxLength: 200, pattern: "^[a-zA-Z0-9_.:-]+$" };

export async function registerTaskRoutes(app: FastifyInstance, { config, database }: Deps) {
  await app.register(async routes => {
    routes.addHook("preHandler", async (request, reply) => {
      const actor = requestActor(request);
      reply.header("Cache-Control", "no-store");
      if (!requireRoles(actor, "operator", "admin", "reviewer"))
        return denyRole(database, actor, reply, { action: "task.access", objectType: "task" });
    });
    const tx = <T>(request: Parameters<typeof requestActor>[0], work: (tx: StoreTransaction, actor: Actor) => Promise<T>) => {
      const actor = requestActor(request);
      return database.transaction(storeScope(actor), t => work(t, actor));
    };
    routes.get<{ Querystring: { since?: string } }>("/api/monitor/tasks", {
      schema: { querystring: { type: "object", additionalProperties: false, properties: { since: { type: "string", pattern: "^[0-9]{1,20}$" } } } },
    }, async request => tx(request, t => taskChanges(t, request.query.since, { ledger: !!config.ledger })));
    // PA-21: pause every item of a goal; each item goes through its own pause command.
    if (config.ledger) {
      routes.post<{ Params: { id: string }; Body: GoalStopBody }>("/api/monitor/work-goals/:id/stop", {
        preValidation: strictKeys(["requestId"]),
        schema: { params, body: { type: "object", additionalProperties: false, required: ["requestId"], properties: { requestId } } },
      }, async request => tx(request, async t => { await person(t); return stopGoal(t, request.params.id, request.body.requestId); }));
      // Plan v2 5.7: read-only views of hand-overs.
      routes.get<{ Querystring: { state?: GoalState } }>("/api/monitor/work-goals", {
        schema: { querystring: { type: "object", additionalProperties: false, properties: { state: { enum: ["OPEN", "REPORTED", "STOPPED"] } } } },
      }, async request => tx(request, t => listGoals(t, request.query.state)));
      routes.get<{ Params: { id: string } }>("/api/monitor/work-goals/:id", { schema: { params } }, async (request, reply) =>
        (await tx(request, t => getGoal(t, request.params.id))) ?? reply.code(404).send(errorBody("NOT_FOUND", "这组任务不存在或不可见")));
      routes.get<{ Params: { id: string }; Querystring: { since?: string } }>("/api/monitor/work-goals/:id/events", {
        schema: { params, querystring: { type: "object", additionalProperties: false, properties: { since: { type: "string", pattern: "^[0-9]{1,20}$" } } } },
      }, async (request, reply) => (await tx(request, t => goalEvents(t, request.params.id, request.query.since)))
        ?? reply.code(404).send(errorBody("NOT_FOUND", "这组任务不存在或不可见")));
    }
    routes.get<{ Params: { id: string } }>("/api/monitor/tasks/:id", { schema: { params } }, async (request, reply) =>
      (await tx(request, t => getTask(t, request.params.id))) ?? reply.code(404).send(errorBody("NOT_FOUND", "任务不存在或不可见")));
    routes.post<{ Body: AcceptTaskBody }>("/api/monitor/tasks", {
      preValidation: strictKeys(["requestId", "message", "title", "sessionId", "dependsOn", "kind", "everyMinutes"]),
      schema: { body: { type: "object", additionalProperties: false, required: ["requestId", "message"], properties: {
        requestId, message: { type: "string", minLength: 1, maxLength: 20_000 }, title: { type: "string", minLength: 1, maxLength: 120 },
        sessionId: uuid, dependsOn: { type: "array", maxItems: 32, uniqueItems: true, items: uuid },
        kind: { enum: ["task", "monitor"] }, everyMinutes: { type: "integer", minimum: 1, maximum: 1440 },
      } } },
    }, async request => {
      // R6 P1-3: only managed sub-Bots set up a monitor whose checks the server re-runs; without them it would never run.
      if (request.body.kind === "monitor" && !config.managedRoot)
        throw Object.assign(new Error("持续监控需要开启子 Bot 管理（MONITOR_MANAGED_BOTS=1），否则不会定时检查。可以先作为普通任务交代。"), { statusCode: 409 });
      return tx(request, async (t, actor) => { await person(t); return acceptTask(t, request.body, await mainBot(t, config, actor)); });
    });
    routes.post<{ Params: { id: string }; Body: TaskCommandBody }>("/api/monitor/tasks/:id/commands", {
      preValidation: strictKeys(["requestId", "kind", "expectedRevision", "message"]),
      schema: { params,
        body: { type: "object", additionalProperties: false, required: ["requestId", "kind", "expectedRevision"], properties: {
          requestId, kind: { enum: ["pause", "resume", "revise"] }, expectedRevision: { type: "integer", minimum: 1 },
          message: { type: "string", minLength: 1, maxLength: 20_000 },
        } } },
    }, async request => tx(request, async t => { await person(t); return commandTask(t, request.params.id, request.body); }));
    routes.get<{ Params: { id: string } }>("/api/monitor/tasks/:id/commands", { schema: { params } }, async (request, reply) =>
      (await tx(request, t => listCommands(t, request.params.id))) ?? reply.code(404).send(errorBody("NOT_FOUND", "任务不存在或不可见")));
    routes.post<{ Params: { id: string; confirmationId: string }; Body: TaskConfirmationBody }>("/api/monitor/tasks/:id/confirmations/:confirmationId", {
      schema: { params: { type: "object", required: ["id", "confirmationId"], properties: { id: uuid, confirmationId: uuid } },
        body: { type: "object", additionalProperties: false, required: ["behavior"], properties: {
          behavior: { enum: ["allow", "deny", "answer"] }, message: { type: "string", minLength: 1, maxLength: 4000 },
        } } },
    }, async request => {
      const actor = requestActor(request);
      if (!enabled(config, actor)) throw Object.assign(new Error("此工作区未开放助手操作。"), { statusCode: 403 });
      const { id, confirmationId } = request.params;
      // P12: the same card answered in another window says so, instead of 已失效.
      if (await tx(request, t => answeredAlready(t, id, confirmationId)))
        throw Object.assign(new Error(ANSWERED_ALREADY), { statusCode: 409 });
      // A server-side request (扩权, 合并, 发布, 告警) is answered here; an executor card goes back to the executor.
      const served = await tx(request, async t => {
        await person(t);
        if (!alwaysConfirm(await confirmationAction(t, id, confirmationId) ?? "")) return false;
        await answerTaskConfirmation(t, id, confirmationId, request.body);
        return true;
      });
      if (!served) await respondTask({ database, config }, storeScope(actor), id, confirmationId, request.body);
      // Tool registry: the card of a main-Bot ALWAYS_CONFIRM call; approved, the server runs that call once.
      else await settleToolApproval(database, storeScope(actor), id, confirmationId, request.body.behavior === "allow");
      return tx(request, t => getTask(t, id));
    });
    routes.get<{ Querystring: { before?: string } }>("/api/monitor/sessions", {
      schema: { querystring: { type: "object", additionalProperties: false, properties: { before: uuid } } },
    }, async request => tx(request, t => listSessions(t, request.query.before)));
    routes.post("/api/monitor/sessions/main", {
      preValidation: strictKeys([]), schema: { body: { type: "object", additionalProperties: false, properties: {} } },
    }, async request => tx(request, async t => (await getSession(t, await ensureMainSession(t)))!));
    // 2026-12-17 (left 「+」): a new sub session the main Bot answers in; the main session is not touched.
    routes.post<{ Body: { requestId: string } }>("/api/monitor/sessions", {
      preValidation: strictKeys(["requestId"]),
      schema: { body: { type: "object", additionalProperties: false, required: ["requestId"], properties: { requestId } } },
    }, async request => tx(request, async t => (await getSession(t, await createMainBotSession(t, request.body.requestId)))!));
    routes.get("/api/monitor/assistant", async (request): Promise<AssistantProfile> => tx(request, async t => ({ name: await assistantName(t) })));
    routes.patch<{ Body: AssistantProfile }>("/api/monitor/assistant", {
      preValidation: strictKeys(["name"]),
      schema: { body: { type: "object", additionalProperties: false, required: ["name"], properties: { name: { type: "string", maxLength: 200 } } } },
    }, async (request): Promise<AssistantProfile> => tx(request, async t => ({ name: await renameAssistant(t, request.body.name) })));
  });
}
