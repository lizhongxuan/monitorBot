import { registerBotTasks } from "./bot-tasks.ts";
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { ChatDetail, ChatMessage, ChatReference, ChatSummary, SendChatBody } from "../../../web/monitor/src/chat-contract.ts";
import type { AppConfig } from "../../config.ts";
import type { Actor } from "../../monitor/domain.ts";
import type { MonitorDatabase } from "../../monitor/store/database.ts";
import type { StoreTransaction } from "../../monitor/store/types.ts";
import { reserveBotApiAttempt } from "../../monitor/store/repositories.ts";
import { OpenMausBotAdapter, type BotInspectResult, type BotSubmitResult } from "../../monitor/adapters/openmausbot/index.ts";
import { appendAudit, denyRole, errorBody, requestActor, requestDigest, requireRoles, storeScope } from "./shared.ts";
import { isWebSearch, searchPrefix } from "../../../web/monitor/src/web-search.ts";
import { searchWeb } from "../../monitor/adapters/openmausbot/search.ts";
import { isLocalSyntheticSourceEnvironment } from "../../monitor/adapters/source/factory.ts";
import { presentReply, profileAnswer } from "./assistant-profile.ts";
import { registerGoalRoutes } from "./goal-runs.ts";
import { lookupReferences, readProjectData, taskPage } from "./chat-lookups.ts";

const uuid = { type: "string", format: "uuid" };
const params = { type: "object", required: ["id"], properties: { id: uuid } };
const querystring = { type: "object", properties: { before: uuid } };
type Page = { Querystring: { before?: string } };
type Resource = { Params: { id: string } };
type Status = ChatSummary["status"];
type Deps = { config: AppConfig; database: MonitorDatabase };
interface ChatHead extends ChatSummary {
  botId: string | null;
  thread: string | null;
  turnId: string;
  version: number;
  refs: ChatReference[];
}
interface Outgoing {
  id: string;
  turnId: string;
  version: number;
  thread: string | null;
  botId: string;
  message?: string;
  search?: NonNullable<AppConfig["localSearch"]>;
}
const owner = (tx: StoreTransaction) => [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId];
const scoped = "organization_id=$1 AND project_id=$2 AND user_id=$3";
const currentStatus = `CASE WHEN status='SUBMITTING' AND updated_at < now()-interval '45 seconds'
  THEN 'SUBMIT_UNKNOWN' ELSE status END`;

// Local answers may follow an outstanding Bot turn. Poll that turn by ID, but
// resolve follow-up references against the most recent message the user saw.
const turnPriority = "ORDER BY (status NOT IN ('READY','FAILED')) DESC, seq DESC LIMIT 1";

async function head(tx: StoreTransaction, id: string): Promise<ChatHead | undefined> {
  const result = await tx.query<ChatHead>(
    `SELECT c.id,c.title,c.updated_at AS "updatedAt",c.bot_id AS "botId",c.thread_id AS thread,
            last.status,last.id AS "turnId",last.version,
            (SELECT refs FROM monitor_chat_turns WHERE chat_id=c.id ORDER BY seq DESC LIMIT 1) AS refs
       FROM monitor_chats c JOIN LATERAL (
         SELECT id,${currentStatus} AS status,version FROM monitor_chat_turns
          WHERE chat_id=c.id ${turnPriority}
       ) last ON true
      WHERE c.organization_id=$1 AND c.project_id=$2 AND c.user_id=$3 AND c.id=$4`, [...owner(tx), id]);
  return result.rows[0];
}

async function detail(tx: StoreTransaction, id: string, before?: string): Promise<ChatDetail | undefined> {
  const chat = await head(tx, id);
  if (!chat) return;
  const result = await tx.query<{
    id: string; message: string; answer: string | null; refs: ChatReference[]; createdAt: string; updatedAt: string;
  }>(`SELECT id,message,answer,refs,created_at AS "createdAt",updated_at AS "updatedAt"
      FROM monitor_chat_turns WHERE ${scoped} AND chat_id=$4 AND ($5::uuid IS NULL OR seq <
         (SELECT seq FROM monitor_chat_turns WHERE chat_id=$4 AND id=$5))
      ORDER BY seq DESC LIMIT 26`, [...owner(tx), id, before]);
  const turns = result.rows.slice(0, 25).reverse();
  const messages: ChatMessage[] = [];
  for (const row of turns) {
    messages.push({ id: row.id, role: "USER", content: row.message, createdAt: row.createdAt });
    if (row.answer) messages.push({ id: row.id + "-reply", role: "ASSISTANT", content: presentReply(row.message, row.answer), createdAt: row.updatedAt, references: row.refs });
  }
  return {
    id, title: chat.title, status: chat.status, updatedAt: chat.updatedAt, messages,
    ...(result.rows.length > 25 ? { nextCursor: turns[0]!.id } : {})
  };
}

function reject(statusCode: number, message: string): never {
  throw Object.assign(new Error(message), { statusCode });
}
function checkBot(config: AppConfig, previous?: string | null) {
  const botId = config.openMausBotBotId;
  if (!botId || !config.openMausBotApiKey) reject(409, "未接入 OpenMausBot。仍可查询项目告警和长任务。");
  // Use the same transport + bot scope as the worker. A reconfigured endpoint cannot inherit a thread.
  const target = config.openMausBotBaseUrl ? new URL(config.openMausBotBaseUrl).origin : "unix:" + config.openMausBotSocketPath;
  const binding = target + "/bots/" + encodeURIComponent(botId);
  if (previous && previous !== binding) reject(409, "此对话的 Bot 配置已变更，请新建对话或联系管理员核对原 Bot。");
  return binding;
}

async function reserve(tx: StoreTransaction, config: AppConfig, botId: string) {
  const attempt = await reserveBotApiAttempt(tx, { botId, limit: config.botApiRateLimit, windowMs: config.botApiRateWindowMs });
  if (!attempt.reserved) reject(429, `Bot 繁忙，请在 ${Math.ceil(attempt.retryAfterMs / 1000)} 秒后重试。`);
}

async function prepare(tx: StoreTransaction, actor: Actor, config: AppConfig, body: SendChatBody): Promise<string | Outgoing> {
  const digest = requestDigest(body);
  // Protect first-send retries even when the first response (and thus the chat ID) was lost.
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [requestDigest([...owner(tx), body.requestId])]);
  const replay = await tx.query<{ chat_id: string; request_digest: string }>(
    `SELECT chat_id,request_digest FROM monitor_chat_turns WHERE ${scoped} AND request_id=$4`, [...owner(tx), body.requestId]);
  const old = replay.rows[0];
  if (old) {
    if (old.request_digest !== digest) reject(409, "消息编号已用于不同内容。");
    return old.chat_id;
  }
  const id = body.chatId ?? randomUUID();
  if (body.chatId) await tx.query(`SELECT id FROM monitor_chats WHERE ${scoped} AND id=$4 FOR UPDATE`, [...owner(tx), id]);
  const chat = body.chatId ? await head(tx, id) : undefined;
  if (body.chatId && !chat) reject(404, "对话不存在或不可见。");
  const message = body.message.trim();
  if (!message || message.includes("\0") || message.length > 20000) reject(400, "请输入有效消息。");
  const refs = chat ? await lookupReferences(tx, id, message, chat.refs) : [];
  const taskHelp = config.localTaskOrigin && /长任务|目标任务|任务进度|任务详情|任务列表|查.*任务/.test(message)
    && !/告警|报警|事件|工单|^请联网搜索/.test(message);
  const profile = taskHelp ? "长任务仅供查看。请在任务栏选择记录，查看处理过程和工具执行情况。" : profileAnswer(message);
  const canReadSamples = actor.authMode === "fixture" && config.localFixtureAuth &&
    isLocalSyntheticSourceEnvironment(config.nodeEnv) && requireRoles(actor, "admin");
  const local = profile ? { content: profile, references: [] } : await readProjectData(tx, message, refs, canReadSamples);
  if (!local && (body.localOnly || (chat && chat.status !== "READY" && chat.status !== "FAILED"))) {
    reject(409, "当前只能查询本项目的告警、长任务或运行中的监控。普通消息请等待原任务完成或新建对话。");
  }
  if (message === searchPrefix) reject(400, "请补充要搜索的内容。");
  const search = !local && isWebSearch(message) ? config.localSearch : undefined;
  if (search && (message.length > 800 || /(?:sk-[a-z0-9_-]{16,}|bearer\s+\S+|密码|密钥|令牌|内网|localhost|127\.0\.0\.1)/i.test(message))) {
    reject(400, "请只输入简短的公开搜索词，不含内部地址或凭证。");
  }
  if (search) await reserve(tx, config, "search:" + search.botId);
  const botId = local || search ? null : checkBot(config, chat?.botId);
  if (botId) await reserve(tx, config, botId);
  if (!chat) {
    await tx.query(`INSERT INTO monitor_chats (organization_id,project_id,user_id,id,title,bot_id)
      VALUES ($1,$2,$3,$4,left($5,48),$6)`, [...owner(tx), id, message, botId]);
  } else {
    await tx.query(`UPDATE monitor_chats SET bot_id=COALESCE(bot_id,$5),updated_at=clock_timestamp()
      WHERE ${scoped} AND id=$4`, [...owner(tx), id, botId]);
  }
  const turnId = randomUUID();
  await tx.query(`INSERT INTO monitor_chat_turns
      (organization_id,project_id,user_id,chat_id,id,request_id,request_digest,message,status,answer,refs)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb)`,
    [...owner(tx), id, turnId, body.requestId, digest, message, local ? "READY" : "SUBMITTING", local?.content, JSON.stringify(local?.references ?? [])]);
  await appendAudit(tx, actor, {
    action: search ? "chat.search" : profile ? "chat.profile" : local ? "chat.lookup" : "chat.send", objectType: "chat", objectId: id,
    outcome: local ? "SUCCEEDED" : "ALLOWED", details: { turnId, references: local?.references.map(r => r.id) ?? [] }
  });
  if (search) return { id, turnId, version: 1, botId: search.botId, thread: null, message, search };
  if (!botId) return id;
  return { id, turnId, botId, version: 1, thread: chat?.thread ?? null, message };
}

function resultFor(out: Pick<Outgoing, "message" | "thread">, result: BotSubmitResult | BotInspectResult): { status: Status; answer: string | null; thread?: string } | null {
  if ("thread" in result && result.thread && out.thread && result.thread !== out.thread) {
    return { status: "SUBMIT_UNKNOWN", answer: "Bot 返回的会话不匹配。请联系管理员核对原消息，勿重新发送。" };
  }
  switch (result.status) {
    case "completed": return { status: "READY", thread: result.thread, answer: result.reply.replaceAll("\0", "") || "Bot 未返回文字。" };
    case "working": return { status: "WORKING", thread: result.thread, answer: null };
    case "needs_approval": return { status: "WAITING_APPROVAL", thread: result.thread, answer: "这次操作需要你在 OpenMausBot 中确认权限。" };
    case "not_found": return { status: "SUBMIT_UNKNOWN", answer: "未找到原会话，请先核实提交结果。" };
    case "unknown":
      if (!out.message) return null;
      if ("thread" in result && result.thread) return { status: "WORKING", thread: result.thread, answer: null };
      return { status: "SUBMIT_UNKNOWN", answer: "提交结果未知，已保留原消息。请先核实，勿重复发送。" };
    default:
      if (!out.message) return null;
      return {
        status: "FAILED", answer: result.status === "rate_limited" || result.status === "busy" ?
          "Bot 正忙，本次消息未受理。请稍后再试。" : "Bot 暂时无法处理消息，请联系管理员核对配置。"
      };
  }
}

// External calls run outside transactions. Late or concurrent poll results cannot overwrite a newer turn.
async function exchange(config: AppConfig, out: Pick<Outgoing, "message" | "thread">) {
  const bot = new OpenMausBotAdapter({
    ...(config.openMausBotSocketPath ? { socketPath: config.openMausBotSocketPath } : { baseUrl: config.openMausBotBaseUrl! }),
    botId: config.openMausBotBotId!, keyProvider: () => config.openMausBotApiKey!,
  });
  const result = out.message ? await bot.submit({ message: out.message, ...(out.thread ? { thread: out.thread } : {}) }) : await bot.inspect(out.thread!);
  const state = resultFor(out, result);
  if (!state) reject(409, "暂时无法获取回复，请稍后刷新。");
  return state;
}

async function runTurn(deps: Deps, actor: Actor, out: Outgoing): Promise<void> {
  const { config, database } = deps;
  const state = out.search && out.message
    ? { ...await searchWeb(out.search, out.message, out.turnId), thread: null }
    : await exchange(config, out);
  await database.transaction(storeScope(actor), async tx => {
    const updated = await tx.query(`UPDATE monitor_chat_turns
      SET status=$6,answer=$7,version=version+1,updated_at=clock_timestamp()
      WHERE ${scoped} AND id=$4 AND version=$5`, [...owner(tx), out.turnId, out.version, state.status, state.answer]);
    if (!updated.rowCount) return;
    await tx.query(`UPDATE monitor_chats SET thread_id=COALESCE(thread_id,$5),updated_at=clock_timestamp()
        WHERE ${scoped} AND id=$4`, [...owner(tx), out.id, state.thread]);
    await appendAudit(tx, actor, {
      action: out.message ? "chat.submitted" : "chat.refreshed", objectType: "chat", objectId: out.id,
      outcome: state.status === "FAILED" || state.status === "SUBMIT_UNKNOWN" ? "FAILED" : "SUCCEEDED", details: { turnId: out.turnId, status: state.status }
    });
  });
}

export async function registerChatRoutes(app: FastifyInstance, appDeps: Deps) {
  // A monitoring bot can require structured responses. Override its identity only for
  // chat. Keep the deployment transport, and never reuse a thread across bot IDs.
  const { database, config: base } = appDeps;
  if (Boolean(base.chatBotId) !== Boolean(base.chatBotApiKey)) {
    throw new Error("Chat bot identity and credential must be configured together");
  }
  const config: AppConfig = base.chatBotId && base.chatBotApiKey
    ? { ...base, openMausBotBotId: base.chatBotId, openMausBotApiKey: base.chatBotApiKey }
    : base;
  const deps = { database, config };
  await app.register(async routes => {
    routes.addHook("preHandler", async (request, reply) => {
      const actor = requestActor(request);
      reply.header("Cache-Control", "no-store");
      if (!requireRoles(actor, "operator", "admin", "reviewer")) {
        return denyRole(database, actor, reply, { action: "chat.access", objectType: "chat" });
      }
    });
    registerBotTasks(routes, base);
    if (!base.localTaskOrigin) registerGoalRoutes(routes, { ...deps, checkBot, reserve, exchange });
    routes.get<Page>("/api/monitor/chats", { schema: { querystring } }, async request => {
      return database.transaction(storeScope(requestActor(request)), async tx => {
        const result = await tx.query<ChatSummary>(
          `SELECT c.id,c.title,c.updated_at AS "updatedAt",
              (SELECT ${currentStatus} FROM monitor_chat_turns WHERE chat_id=c.id ${turnPriority}) AS status
            FROM monitor_chats c WHERE ${scoped} AND ($4::uuid IS NULL OR (updated_at,id) <
              (SELECT updated_at,id FROM monitor_chats WHERE ${scoped} AND id=$4))
            ORDER BY updated_at DESC,id DESC LIMIT 26`, [...owner(tx), request.query.before]);
        const items = result.rows.slice(0, 25);
        const pending = await tx.query<{count:number}>(
          `SELECT count(*)::int AS count FROM monitor_goal_runs
            WHERE ${scoped} AND stopped_at IS NULL AND (upstream_status IN ('WAITING_APPROVAL','SUBMIT_UNKNOWN')
              OR (upstream_status='SUBMITTING' AND created_at < now()-interval '45 seconds'))`, [...owner(tx)]);
        const pendingGoals = pending.rows[0]!.count;
        return { items, ...(pendingGoals ? { pendingGoals } : {}), ...(result.rows.length > 25 ? { nextCursor: items.at(-1)!.id } : {}) };
      });
    });
    routes.get<{ Querystring: { before?: string; status?: "active" | "ended" | "attention"; kind?: "goal"; chatId?: string } }>("/api/monitor/chats/tasks", {
      schema: { querystring: { type: "object", properties: { before: uuid, kind: {type: "string", enum: ["goal"]}, chatId: uuid, status: { type: "string", enum: ["active","ended","attention"] } } } },
    }, async request => database.transaction(storeScope(requestActor(request)), tx =>
      taskPage(tx, request.query.before, undefined, request.query.status, false, false, request.query)));
    routes.get<Resource>("/api/monitor/chats/tasks/:id", { schema: { params } }, async (request, reply) => {
      const page = await database.transaction(storeScope(requestActor(request)), tx => taskPage(tx, undefined, request.params.id));
      return page.items[0] ?? reply.code(404).send(errorBody("NOT_FOUND", "任务不存在或不可见"));
    });
    routes.get<Resource & Page>("/api/monitor/chats/:id", { schema: { params, querystring } }, async (request, reply) => {
      const chat = await database.transaction(storeScope(requestActor(request)), tx => detail(tx, request.params.id, request.query.before));
      return chat ?? reply.code(404).send(errorBody("NOT_FOUND", "对话不存在或不可见"));
    });
    routes.post<{ Body: SendChatBody }>("/api/monitor/chats/messages", {
      schema: {
        body: {
          type: "object", additionalProperties: false, required: ["requestId", "message"], properties: {
            requestId: { type: "string", minLength: 8, maxLength: 200, pattern: "^[a-zA-Z0-9_.:-]+$" },
            chatId: uuid, localOnly: { type: "boolean" }, message: { type: "string", minLength: 1, maxLength: 20_000 },
          }
        }
      },
    }, async request => {
      const actor = requestActor(request);
      const turn = await database.transaction(storeScope(actor), tx => prepare(tx, actor, config, request.body));
      if (typeof turn !== "string") await runTurn(deps, actor, turn);
      return database.transaction(storeScope(actor), tx => detail(tx, typeof turn === "string" ? turn : turn.id));
    });
    routes.post<Resource>("/api/monitor/chats/:id/refresh", { schema: { params } }, async request => {
      const actor = requestActor(request);
      const turn = await database.transaction(storeScope(actor), async tx => {
        const chat = await head(tx, request.params.id);
        if (!chat) reject(404, "对话不存在或不可见。");
        if (!chat.thread || !["WORKING", "WAITING_APPROVAL"].includes(chat.status)) return;
        const botId = checkBot(config, chat.botId);
        // Reading the existing thread must not consume the budget for sending messages.
        await reserve(tx, config, "inspect:" + botId);
        return { id: chat.id, turnId: chat.turnId, version: chat.version, thread: chat.thread, botId };
      });
      if (turn) await runTurn(deps, actor, turn);
      return database.transaction(storeScope(actor), tx => detail(tx, request.params.id));
    });
  });
}
