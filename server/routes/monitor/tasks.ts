import { deliveryFile, readDelivery } from "../../monitor/task-files.ts";
import { fileRoutes } from "./files.ts";
import type { FastifyInstance } from "fastify";
import type { AppConfig } from "../../config.ts";
import type { Actor } from "../../monitor/domain.ts";
import type { MonitorDatabase } from "../../monitor/store/database.ts";
import type { StoreTransaction } from "../../monitor/store/types.ts";
import type { AcceptTaskBody, AssistantProfile, TaskCommandBody, ScheduleChange } from "../../../web/monitor/src/task-contract.ts";
import {
  acceptTask, assistantName, commandTask, createMainBotSession, ensureMainSession, getSession, getTask, listCommands, listSessions, mainBotId,
  renameAssistant, taskChanges, taskWork, scheduledMonitors, changeScheduledMonitor,
} from "../../monitor/tasks.ts";
import { respondTask } from "../../monitor/task-runner.ts";
import { settleToolApproval } from "../../monitor/tools/gateway.ts";
import { getGoal, goalEvents, listGoals, stopGoal } from "../../monitor/ledger/goals.ts";
import type { GoalState, GoalStopBody } from "../../../web/monitor/src/ledger-contract.ts";

// Review P2-2: task changes made by the owner's own command are recorded as actor "person" in task events.
const person = (t: StoreTransaction) => t.query("SELECT set_config('app.actor','person',true)");
import { alwaysConfirm, ANSWERED_ALREADY, answeredAlready, answerTaskConfirmation, cardContentDigest, confirmationAction } from "../../monitor/authorization.ts";
import { cardSource, cardState, permissionContent } from "../../monitor/adapters/openmausbot/cards.ts";
import { reviewSnapshot } from "../../monitor/review-history.ts";
import type { TaskConfirmationBody } from "../../../web/monitor/src/task-contract.ts";
import { enabled, native, prefix } from "./native-bots.ts";
import { denyRole, errorBody, maskToolText as masked, requestActor, requestDigest, requireRoles, storeScope } from "./shared.ts";
import { workSources } from "../../../web/monitor/src/work-sources.ts";
import { activity, key, validId, type Line } from "./task-model.ts";
import { stepRecord } from "../../monitor/work-items.ts";
import { chooseResult, resultFile, type ResultChoice } from "../../monitor/local-reminders.ts";
import type { WorkIoPart, WorkIoView } from "../../../web/monitor/src/task-contract.ts";
import { recordSources } from "../../monitor/provenance.ts";

/** How much of one step's tool input / output the work-item detail shows; the rest is said, and is in the sub-session. */
export const IO_MAX = 4000;
/** One upstream line as the detail's tool call: secrets masked, cut at IO_MAX with the cut said. */
export function ioView(line: Line): WorkIoView {
  const a = activity(line)[0];
  const part = (s: string | undefined, clipped = false): WorkIoPart | undefined => {
    if (s === undefined) return undefined;
    const t = masked(s);
    return { text: t.slice(0, IO_MAX), cut: Math.max(0, t.length - IO_MAX), ...(clipped ? { clipped: true as const } : {}) };
  };
  const input = part(a?.input), output = part(a?.output, a?.clipped === true);
  if (!a || (!input && !output)) return { available: false, reason: "这一步没有工具调用的参数和返回。" };
  return { available: true, ...(a.tool ? { tool: a.tool } : {}), ...(input ? { input } : {}), ...(output ? { output } : {}) };
}
/** Search just the member's own thread, newest first, at most 10 pages of 100. */
async function findLine<T>(origin: string, thread: string, read: (page: Line[]) => T | undefined) {
  let cursor = "";
  for (let page = 0; page < 10; page++) {
    let got: { messages: Line[]; hasMore?: boolean };
    try { got = await native(origin, "threads/" + thread + "/messages?limit=100" + (cursor ? "&before=" + cursor : "")); }
    catch { return { reason: "执行端暂时读不到，稍后再打开这一项。" }; }
    const hit = read(got.messages.filter(l => validId(l.id)));
    if (hit !== undefined) return { hit };
    const first = got.messages.reduce<Line | undefined>((a, l) => !a || l.at < a.at ? l : a, undefined);
    if (!got.hasMore || !validId(first?.id) || cursor === first.id) break;
    cursor = first.id;
  }
  return { reason: "原会话中未找到这次调用的记录。" };
}

export async function stepIo(origin: string, thread: string, line: string): Promise<WorkIoView> {
  const { hit, reason } = await findLine(origin, thread, page => page.find(l => key(l.id) === line));
  if (!hit) return { available: false, reason };
  const preview = ioView(hit);
  if (!preview.available || preview.tool !== "web_search") return preview;
  // Only fetch a detail for the exact message found in the authorized thread.
  let text = hit.tool?.output;
  if (hit.tool?.clipped) {
    const detail = await native<{ output?: unknown }>(origin, "threads/" + thread + "/messages/" + hit.id + "/tool").catch(() => null);
    if (typeof detail?.output === "string" && (!text || detail.output.startsWith(text))) text = detail.output;
  }
  if (!text) return preview;
  // The saved output can itself end mid-field. Parse before limiting snippets. Never send full raw tool data.
  const sources = workSources("web_search", { text: masked(text.slice(0, 65536)), cut: 0, clipped: true })
    .filter(s => s.href.length <= 4096).slice(0, 40)
    .map(s => ({ ...s, title: s.title.slice(0, 500), snippet: s.snippet.slice(0, 1200) }));
  return sources.length ? { ...preview, sources } : preview;
}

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
    fileRoutes(routes,database,config);
    routes.get<{ Querystring: { since?: string } }>("/api/monitor/tasks", {
      schema: { querystring: { type: "object", additionalProperties: false, properties: { since: { type: "string", pattern: "^[0-9]{1,20}$" } } } },
    }, async request => tx(request, t => taskChanges(t, request.query.since, { ledger: !!config.ledger, workOnly:true })));
    routes.get("/api/monitor/scheduled-monitors", async request =>
      tx(request, async t => ({items:await scheduledMonitors(t)})));
    routes.post<{Params:{id:string}; Body:ScheduleChange}>("/api/monitor/scheduled-monitors/:id", {
      preValidation:strictKeys(["action","version","at"]),
      schema:{params,body:{type:"object",required:["version","action"],properties:{
        version:{type:"string",pattern:"^[0-9]{1,18}$"},
        action:{enum:["time","pause","resume","cancel"]},
        at:{type:"string",pattern:"^(?:[01][0-9]|2[0-3]):[0-5][0-9]$"},
      },if:{properties:{action:{const:"time"}}},then:{required:["at"]},else:{not:{required:["at"]}}}},
    }, async request => tx(request,async t=>{
      await person(t);
      return changeScheduledMonitor(t,request.params.id,request.body,config.localTaskOrigin,!!config.learning);
    }));
    routes.get<{ Params: { id: string; index: string } }>("/api/monitor/deliveries/:id/files/:index", {
      schema: { params: { type: "object", required: ["id", "index"], properties: { id: uuid, index: { type: "string", pattern: "^[0-9]{1,4}$" } } } },
    }, async (request, reply) => {
      const file = await tx(request, t => deliveryFile(t, request.params.id, Number(request.params.index)));
      const content = file && config.workspaceRoot && await readDelivery(config.workspaceRoot, file).catch(() => undefined);
      if (!content) return reply.code(404).send(errorBody("NOT_FOUND", "此版本文件已更改、移走或不可用。"));
      return reply.header("Content-Disposition", "attachment; filename*=UTF-8''" + encodeURIComponent(content.name).replace(/['()*]/g, c => "%" + c.charCodeAt(0).toString(16)))
        .header("X-Content-Type-Options", "nosniff").type("application/octet-stream").send(content.bytes);
    });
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
      return tx(request, async (t, actor) => {
        await person(t);
        const out = await acceptTask(t, request.body, await mainBot(t, config, actor));
        // P0-01: the owner typed this task; moni's own task_dispatch (an in-process tool request) wrote it for them.
        if (!out.replayed) await recordSources(t, out.task.id, 1, [{ kind: "task_request", id: request.body.requestId, body: request.body.message,
          speaker: request.headers["x-monitor-internal"] === undefined ? "user" : "assistant", role: "requirement" }]);
        return out;
      });
    });
    routes.post<{ Params: { id: string }; Body: TaskCommandBody }>("/api/monitor/tasks/:id/commands", {
      preValidation: strictKeys(["requestId", "kind", "expectedRevision", "message"]),
      schema: { params,
        body: { type: "object", additionalProperties: false, required: ["requestId", "kind", "expectedRevision"], properties: {
          requestId, kind: { enum: ["pause", "resume", "revise"] }, expectedRevision: { type: "integer", minimum: 1 },
          message: { type: "string", minLength: 1, maxLength: 20_000 },
        } } },
    }, async request => tx(request, async t => {
      await person(t);
      const out = await commandTask(t, request.params.id, request.body);
      // P0-01: the owner's own change is the newest of their words for the new revision.
      // A replay returns the first command, so its revision is still expectedRevision + 1 (a replayed piece is a no-op).
      if (request.body.kind === "revise" && request.body.message)
        await recordSources(t, request.params.id, out.command.expectedRevision + 1, [{ kind: "task_change", id: request.body.requestId, body: request.body.message,
          speaker: request.headers["x-monitor-internal"] === undefined ? "user" : "assistant", role: "requirement" }]);
      return out;
    }));
    // 2026-12-17: the task's work items, grouped by who did them (moni, then each sub-Bot).
    routes.get<{ Params: { id: string } }>("/api/monitor/tasks/:id/work", { schema: { params } }, async (request, reply) =>
      (await tx(request, t => taskWork(t, request.params.id))) ?? reply.code(404).send(errorBody("NOT_FOUND", "任务不存在或不可见")));
    // 2026-12-17: one step's tool call (input / output, secrets masked) for its work-item detail, read on demand.
    routes.get<{ Params: { id: string; item: string } }>("/api/monitor/tasks/:id/work/:item/io", {
      schema: { params: { type: "object", required: ["id", "item"], properties: { id: uuid, item: { type: "string", pattern: "^step:[0-9]{1,6}:[0-9]{1,6}:[0-9]{1,6}$" } } } },
    }, async (request, reply): Promise<WorkIoView | unknown> => {
      const actor = requestActor(request);
      const rec = await tx(request, t => stepRecord(t, request.params.id, request.params.item));
      if (rec === null) return reply.code(404).send(errorBody("NOT_FOUND", "任务不存在或不可见"));
      if (!rec?.thread || !validId(rec.thread)) return { available: false, reason: "没有保存这次调用的详细记录。" };
      if (!config.localTaskOrigin || !enabled(config, actor)) return { available: false, reason: "没连上执行端，参数和返回读不到。" };
      return stepIo(config.localTaskOrigin, rec.thread, rec.line);
    });
    // Flywheel S1/S6: the result card's 「打开」: the file exactly as it passed (the kept copy), never the folder's current one,
    // unless (R3b N3) the owner picked 用现在这份 for a result changed after its pass.
    routes.get<{ Params: { id: string }; Querystring: { revision: number; path: string } }>("/api/monitor/tasks/:id/result-file", {
      schema: { params, querystring: { type: "object", additionalProperties: false, required: ["revision", "path"], properties: {
        revision: { type: "integer", minimum: 1 }, path: { type: "string", minLength: 1, maxLength: 300 } } } },
    }, async (request, reply) => {
      const file = await tx(request, t => resultFile(t, request.params.id, request.query.revision, request.query.path));
      if (!file) return reply.code(404).send(errorBody("NOT_FOUND", "这份结果找不到了：任务不可见，或通过验收的那份已经不在了"));
      return reply.header("Content-Type", file.type).header("X-Content-Type-Options", "nosniff")
        .header("Content-Security-Policy", "default-src 'none'; sandbox")
        .header("Content-Disposition", `${file.inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(file.name)}`).send(file.bytes);
    });
    // R3 P2-3: the owner's pick for a result whose file changed after the pass (moni's 要用哪份 card).
    routes.post<{ Params: { id: string }; Body: { revision: number; use: ResultChoice } }>("/api/monitor/tasks/:id/result-choice", {
      schema: { params, body: { type: "object", additionalProperties: false, required: ["revision", "use"], properties: {
        revision: { type: "integer", minimum: 1 }, use: { enum: ["passed", "current"] } } } },
    }, async request => tx(request, async t => {
      await person(t);
      await chooseResult(t, request.params.id, request.body.revision, request.body.use);
      return { task: await getTask(t, request.params.id) };
    }));
    routes.get<{ Params: { id: string } }>("/api/monitor/tasks/:id/commands", { schema: { params } }, async (request, reply) =>
      (await tx(request, t => listCommands(t, request.params.id))) ?? reply.code(404).send(errorBody("NOT_FOUND", "任务不存在或不可见")));
    // Older native cards stored only the digest. Match the original input to
    // that exact card and a recorded step, never by time or position alone.
    routes.get<{ Params: { id: string; confirmationId: string } }>("/api/monitor/tasks/:id/confirmations/:confirmationId/review", {
      schema: { params: { type: "object", required: ["id", "confirmationId"], properties: { id: uuid, confirmationId: uuid } } },
    }, async request => {
      if (!config.localTaskOrigin || !enabled(config, requestActor(request))) return { reason: "暂时无法连接本机助手。" };
      const rec = await tx(request, async t => (await t.query<{ thread_id: string; digest: string; behavior: string;
        steps: { id: string }[]; handled: string[]; send_id: string }>(
        `SELECT a.thread_id,c.content_digest AS digest,c.decision->>'behavior' AS behavior,
                a.native_run->'steps' AS steps,a.native_run->'handled' AS handled,a.native_run->>'sendId' AS send_id
           FROM monitor_tasks a JOIN monitor_confirmations c ON c.organization_id=a.organization_id AND c.project_id=a.project_id
             AND c.user_id=a.user_id AND c.task_id=a.id AND c.task_revision=a.revision
          WHERE a.organization_id=$1 AND a.project_id=$2 AND a.user_id=$3 AND a.id=$4 AND c.id=$5
            AND c.action='tool.permission' AND c.state<>'PENDING' AND c.decision IS NOT NULL AND c.content_digest IS NOT NULL`,
        [t.scope.organizationId, t.scope.projectId, t.scope.userId, request.params.id, request.params.confirmationId])).rows[0]);
      if (!rec || !validId(rec.thread_id)) return { reason: "没有找到这次操作的原始记录。" };
      const ids = new Set(rec.steps?.map(s => s.id));
      const handled = new Set(rec.handled);
      if (!ids.size || !handled.size || !rec.send_id || !["allow", "deny"].includes(rec.behavior))
        return { reason: "当时的操作参数未记录。" };
      // OpenMausBot patches the options message in place. The activity it
      // points to can be on the preceding page. Never infer a tool from the
      // wording/order of a receipt or from an unrelated activity.
      const parents = new Map<string, Line>();
      const cards: Line[] = [];
      const { hit, reason } = await findLine(config.localTaskOrigin, rec.thread_id, page => {
        for (const l of page) {
          if (l.role !== "bot" || !ids.has(key(l.id))) continue;
          if (l.kind === "activity") parents.set(l.id, l);
          const c = l.card;
          if (l.kind === "options" && c?.requestType === "permission" && c.requestId && c.tool &&
              cardState(c) === rec.behavior && cardSource(c) !== "automatic" &&
              handled.has(requestDigest([rec.thread_id, rec.send_id, c.requestId]))) cards.push(l);
        }
        for (const l of cards) {
          const parent = l.parentId && parents.get(l.parentId);
          if (!parent || !parent.tool || !l.requestMessageId || parent.requestMessageId !== l.requestMessageId) continue;
          const { tool, input } = permissionContent(l.card!, parent.tool);
          if (input && cardContentDigest({ tool, input }) === rec.digest)
            return reviewSnapshot({ kind: "permission", id: request.params.confirmationId, turnId: "", tool, input, canAllow: false });
        }
      });
      return hit ? { content: hit } : { reason };
    });
    routes.post<{ Params: { id: string; confirmationId: string }; Body: TaskConfirmationBody }>("/api/monitor/tasks/:id/confirmations/:confirmationId", {
      schema: { params: { type: "object", required: ["id", "confirmationId"], properties: { id: uuid, confirmationId: uuid } },
        body: { type: "object", additionalProperties: false, required: ["behavior"], properties: {
          readKey: { type: "string", pattern: "^[a-f0-9]{64}$" },
          behavior: { enum: ["allow", "deny", "answer"] }, message: { type: "string", minLength: 1, maxLength: 32000 },
        } } },
    }, async request => {
      const actor = requestActor(request);
      if (!enabled(config, actor)) throw Object.assign(new Error("此工作区未开放助手操作。"), { statusCode: 403 });
      const { id, confirmationId } = request.params;
      if ("readKey" in request.body && request.body.behavior !== "allow")
        throw Object.assign(new Error("只能在允许读取时选择任务范围。"), { statusCode: 400 });
      // P12: the same card answered in another window says so, instead of 已失效.
      if (await tx(request, t => answeredAlready(t, id, confirmationId)))
        throw Object.assign(new Error(ANSWERED_ALREADY), { statusCode: 409 });
      // A server-side request (扩权, 合并, 发布, 告警) is answered here; an executor card goes back to the executor.
      const served = await tx(request, async t => {
        await person(t);
        if (!alwaysConfirm(await confirmationAction(t, id, confirmationId) ?? "")) return false;
        if ("readKey" in request.body) throw Object.assign(new Error("这项操作需要单独确认。"), { statusCode: 409 });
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
