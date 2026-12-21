import { gatewayFailure, verifyGatewayRead } from "./connection.ts";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { MonitorDatabase } from "../store/database.ts";
import type { StoreScope, StoreTransaction } from "../store/types.ts";
import { appendAudit } from "../store/repositories.ts";
import { consumeActionConfirmation, requestActionConfirmation, queryAccess } from "../authorization.ts";
import { isBlockedByConstraint } from "../owner-constraints.ts";
import { ensureMainSession } from "../tasks.ts";
import type { Actor, Role } from "../domain.ts";
import { entry, listed, readBatch, REGISTRY, residentTools, type RegistryEntry, type ToolRole } from "./registry.ts";
import { searchTools } from "./search.ts";
import { closeInterruptedApprovals } from "./sweeps.ts";
import { blockTask, isOff, offTools, requestToolAccess, toolLabel } from "../tool-prefs.ts";
import { CARD_FACTS, clip, HANDLERS, ToolError, type CardFacts, type Handler, type HandlerContext, type TaskContext, type ToolResult } from "./handlers.ts";

export type { ToolRole } from "./registry.ts";

// Tool registry, full line: MonitorBot's tools for its Bots, served as one MCP
// server per Bot (the server entry upstream is bound to that Bot, review P0-B).
//
// Identity: the Bearer token names one member and one Bot (a version of a
// sub-Bot, or the main Bot); a sub-Bot also passes the attempt's task_key on
// every call. Both are checked against the database on every call, so a revoke
// or a task that moved on is refused on the very next call.
//
// Every call has a ledger row (refusals too). A call whose work stays in this
// database runs in the same transaction as its row; a call with an outside
// effect commits a STARTED row first and is closed afterwards (review P1-g):
// a STARTED row whose process died becomes UNKNOWN and is never replayed.
// Writes are deduplicated by a server-computed key, only against the caller's
// latest write and only within 10 minutes (review P1-f).
// ALWAYS_CONFIRM actions never run from a call: they open MonitorBot's own
// card, and run once when the owner approves it (approval_create/decide are
// that mechanism, not tools).

export const TOKEN_PREFIX = "mtk1";
/** This process: a STARTED row of another runner is a call whose process is gone. */
export const RUNNER = randomUUID();
/** Retest ③: a STARTED tool call older than this is a dead process's, whatever runner it carries (handlers time out in seconds). */
export const STALE_CALL_MS = 15 * 60_000;
const DEDUPE_MS = 10 * 60_000;
export const ATTEMPT_CALL_LIMIT = 200;
export const DAILY_CALL_LIMIT = 2_000;
/** Audit P2-15: tool run time per member per day (the model's own tokens are metered by the executor, not here). */
export const DAILY_RUN_MS = 2 * 3_600_000;
/** Audit P2-1: tool approval cards waiting for the owner at once, per member. */
export const MAX_OPEN_CARDS = 3;
/** Audit P2-5: every task key ends by itself after this many hours. */
export const TASK_KEY_HOURS = 48;
const MAX_ARGS_BYTES = 16 * 1024;
const MAX_RESULT_BYTES = 8 * 1024;

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const b64 = (s: string) => Buffer.from(s).toString("base64url");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const owner = (tx: StoreTransaction) => [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId] as const;

/** The member a token names, from its readable part; only the database row says whether it is valid. */
export function tokenScope(token: string): StoreScope | undefined {
  const parts = token.split(".");
  if (parts.length !== 5 || parts[0] !== TOKEN_PREFIX || !UUID.test(parts[1]!) || !UUID.test(parts[2]!) || parts[4]!.length < 40) return;
  const userId = Buffer.from(parts[3]!, "base64url").toString();
  if (!userId || userId.length > 200 || b64(userId) !== parts[3]) return;
  return { organizationId: parts[1]!, projectId: parts[2]!, userId };
}

export interface TokenRow { id: string; bot_id: string; server: string; role: ToolRole; origin: string; task_id: string | null; tools: string[] | null;
  kind: "bot" | "task"; roles: string[] | null; task_revision: number | null; attempt: number | null; registered_at?: Date | null }
/** Which token: a Bot's own (taskId absent) or one task attempt's key on that Bot. */
export interface TokenOwner { origin: string; botId: string; taskId?: string }

/**
 * A new token for one Bot (any older live token of the same owner is revoked in the same transaction).
 * tools narrows the role's tools; roles are the member's (see actorRoles); expiresAt ends it without a revoke.
 */
export async function issueToken(tx: StoreTransaction, input: TokenOwner & { server: string; role: ToolRole; taskRevision?: number;
  tools?: string[]; expiresAt?: Date; roles?: string[] }) {
  const { organizationId, projectId, userId } = tx.scope;
  await revokeTokens(tx, input, "replaced");
  const token = [TOKEN_PREFIX, organizationId, projectId, b64(userId), randomBytes(32).toString("base64url")].join(".");
  const id = randomUUID();
  await tx.query(`INSERT INTO monitor_tool_tokens (id,organization_id,project_id,user_id,origin,bot_id,server,role,task_id,task_revision,tools,expires_at,token_sha256,roles)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`, [id, organizationId, projectId, userId, input.origin, input.botId, input.server, input.role,
    input.taskId ?? null, input.taskRevision ?? null, input.tools ?? null, input.expiresAt ?? null, sha(token), input.roles ?? null]);
  return { id, token };
}

/**
 * Per-task authorization: the key a sub-Bot passes as task_key, for one task revision and attempt on one Bot
 * version. It is derived (HMAC of the server secret), so sending the same attempt again carries the same key,
 * and only its sha256 is stored. A new attempt revokes the previous one; the gateway also checks on every call
 * that the task is still on that attempt and running on that Bot, so a pause, a cancel, a new revision or a
 * reassignment refuses it at once, before any revoke reaches it.
 */
export async function issueTaskKey(tx: StoreTransaction, secret: string, input: { origin: string; botId: string; server: string; taskId: string;
  revision: number; attempt: number }): Promise<string> {
  const { organizationId, projectId, userId } = tx.scope;
  const mac = createHmac("sha256", secret).update(["task-key", organizationId, projectId, userId, input.botId, input.taskId, input.revision, input.attempt].join("\n"))
    .digest("base64url");
  const key = [TOKEN_PREFIX, organizationId, projectId, b64(userId), mac].join(".");
  const live = (await tx.query<{ id: string }>(`SELECT id FROM monitor_tool_tokens WHERE organization_id=$1 AND project_id=$2 AND user_id=$3
    AND token_sha256=$4 AND revoked_at IS NULL`, [organizationId, projectId, userId, sha(key)])).rows[0];
  // Retest A P1-20: the same attempt handed out again (a resend, a monitor's next check) renews its key; a key past
  // TASK_KEY_HOURS used to be handed out expired forever (the value is fixed per attempt, so it can never be re-made).
  if (live) {
    await tx.query(`UPDATE monitor_tool_tokens SET expires_at=greatest(expires_at,clock_timestamp()+make_interval(hours=>${TASK_KEY_HOURS})) WHERE id=$1`, [live.id]);
    return key;
  }
  await revokeTokens(tx, { origin: input.origin, botId: input.botId, taskId: input.taskId }, "next_attempt");
  // Audit P2-5: a task key also ends by itself (TASK_KEY_HOURS), whatever happens to its task.
  await tx.query(`INSERT INTO monitor_tool_tokens (id,organization_id,project_id,user_id,origin,bot_id,server,role,task_id,task_revision,attempt,kind,token_sha256,expires_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,'sub',$8,$9,$10,'task',$11,clock_timestamp()+make_interval(hours=>${TASK_KEY_HOURS})) ON CONFLICT (token_sha256) DO NOTHING`,
    [randomUUID(), organizationId, projectId, userId, input.origin, input.botId, input.server, input.taskId, input.revision, input.attempt, sha(key)]);
  return key;
}

export async function revokeTokens(tx: StoreTransaction, which: TokenOwner, reason: string) {
  const r = await tx.query(`UPDATE monitor_tool_tokens SET revoked_at=clock_timestamp(),revoke_reason=$7
    WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND origin=$4 AND bot_id=$5 AND task_id IS NOT DISTINCT FROM $6::uuid AND revoked_at IS NULL`,
    [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId, which.origin, which.botId, which.taskId ?? null, reason.slice(0, 80)]);
  return r.rowCount ?? 0;
}

// Flywheel R2e item 3: commandTask (pause) and cancelTask revoke with it, so it lives beside them.
export { revokeTaskKeys } from "../tasks.ts";

/** Revoke every token of these Bots (a disabled sub-Bot's versions), keys included. */
export async function revokeBotTokens(tx: StoreTransaction, botIds: string[], reason: string) {
  if (!botIds.length) return 0;
  const r = await tx.query(`UPDATE monitor_tool_tokens SET revoked_at=clock_timestamp(),revoke_reason=$5
    WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND bot_id=ANY($4::text[]) AND revoked_at IS NULL`, [...owner(tx), botIds, reason.slice(0, 80)]);
  return r.rowCount ?? 0;
}

export async function liveToken(tx: StoreTransaction, which: TokenOwner) {
  return (await tx.query<TokenRow>(`SELECT id,bot_id,server,role,origin,task_id,tools,kind,roles,task_revision,attempt,registered_at FROM monitor_tool_tokens
    WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND origin=$4 AND bot_id=$5 AND task_id IS NOT DISTINCT FROM $6::uuid
      AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>clock_timestamp())`,
    [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId, which.origin, which.botId, which.taskId ?? null])).rows[0];
}

/**
 * What a Bot lists in tools/list. The main Bot: its resident tools plus moni_find and moni_call, whatever the
 * registry holds (the list is the prompt-cache prefix; design A1/A3). A sub-Bot: its version's tools.
 */
export function visibleTools(role: ToolRole, tools: string[] | null = null, registry: readonly RegistryEntry[] = REGISTRY) {
  const pool = role === "main" ? residentTools(registry) : registry.filter(t => t.kind === "tool" && t.roles.includes("sub"));
  return pool.filter(t => !tools || tools.includes(t.name)).map(t => listed(t, role));
}

// ----- argument checks (the registry's schemas, a small subset of JSON Schema) -----

type Schema = { type?: string; properties?: Record<string, Schema>; required?: string[]; additionalProperties?: boolean; enum?: unknown[];
  minLength?: number; maxLength?: number; pattern?: string; minimum?: number; maximum?: number; items?: Schema; minItems?: number; maxItems?: number };

function check(schema: Schema, value: unknown, at: string): void {
  const bad = (why: string): never => { throw new ToolError("VALIDATION_ERROR", `${at || "arguments"} ${why}`); };
  if (schema.enum && !schema.enum.includes(value)) bad("只能是 " + schema.enum.join("/"));
  switch (schema.type) {
    case "object": {
      if (!value || typeof value !== "object" || Array.isArray(value)) bad("必须是对象");
      const o = value as Record<string, unknown>;
      for (const k of schema.required ?? []) if (o[k] === undefined) bad(`缺少 ${k}`);
      if (schema.properties) {
        for (const [k, v] of Object.entries(o)) {
          const s = schema.properties[k];
          if (!s) { if (schema.additionalProperties === false) bad(`不支持参数 ${k}`); continue; }
          if (v !== undefined) check(s, v, at ? `${at}.${k}` : k);
        }
      }
      return;
    }
    case "string":
      if (typeof value !== "string") bad("必须是字符串");
      if (schema.minLength !== undefined && !(value as string).trim().length && schema.minLength > 0) bad("不能为空");
      if (schema.maxLength !== undefined && (value as string).length > schema.maxLength) bad(`最多 ${schema.maxLength} 字`);
      if (/\0/.test(value as string)) bad("含无效字符");
      if (schema.pattern && !new RegExp(schema.pattern).test(value as string)) bad("格式不对");
      return;
    case "integer": case "number":
      if (typeof value !== "number" || !Number.isFinite(value) || (schema.type === "integer" && !Number.isInteger(value))) bad(schema.type === "integer" ? "必须是整数" : "必须是数字");
      if (schema.minimum !== undefined && (value as number) < schema.minimum) bad(`不能小于 ${schema.minimum}`);
      if (schema.maximum !== undefined && (value as number) > schema.maximum) bad(`不能大于 ${schema.maximum}`);
      return;
    case "boolean": if (typeof value !== "boolean") bad("必须是 true 或 false"); return;
    case "array":
      if (!Array.isArray(value)) bad("必须是数组");
      if (schema.minItems !== undefined && (value as unknown[]).length < schema.minItems) bad(`至少 ${schema.minItems} 项`);
      if (schema.maxItems !== undefined && (value as unknown[]).length > schema.maxItems) bad(`最多 ${schema.maxItems} 项`);
      if (schema.items) (value as unknown[]).forEach((v, i) => check(schema.items!, v, `${at}[${i}]`));
      return;
  }
}

export function checkArgs(def: RegistryEntry, role: ToolRole, args: unknown): Record<string, unknown> {
  if (Buffer.byteLength(JSON.stringify(args ?? {})) > MAX_ARGS_BYTES) throw new ToolError("VALIDATION_ERROR", "arguments 太大。");
  check(listed(def, role).inputSchema as Schema, args ?? {}, "");
  return { ...(args as Record<string, unknown>) };
}

function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map(k => [k, canonical((v as Record<string, unknown>)[k])]));
  return typeof v === "string" ? v.trim() : v;
}

/** What an approval card names; the same text from the call's arguments and from its ledger row (jsonb reorders keys). */
function approvalTarget(tool: string, args: unknown) {
  const full = `${tool} ${JSON.stringify(canonical(args))}`;
  // A short label may be displayed. Never authorize a shared prefix of two different requests.
  return full.length <= 200 ? full : clip(full, 130) + " #" + sha(full);
}

// ----- the gateway's runtime (the app for routes reused in process, the server secret) -----

export interface GatewayEnv {
  /** The app whose member routes a tool reuses in process (app.inject). */
  app?: FastifyInstance;
  /** For task keys (HMAC). */
  secret: string;
  /** The fixed folder of managed sub-Bots (bot_create, bot_configure). */
  root?: string | null;
  origin?: string | null;
  /** 飞轮 P1-06: AppConfig.learning (MONITOR_LEARNING). Off: moni's lessons are not written; a cancel retires nothing. */
  learning: boolean;
  /** Tests: a registry and handlers of their own. */
  registry?: readonly RegistryEntry[];
  handlers?: Record<string, Handler>;
  /** Tests: the thread's token use instead of the executor's usage ledger. */
  usage?: ThreadUsage;
  /** Tests (F2): shorten the write-dedup freshness window so a non-fresh prior call can be exercised. */
  dedupeMs?: number;
}
const envs = new WeakMap<MonitorDatabase, GatewayEnv>();
/** The gateway runtime for this database (set by the gateway route); an approved card runs its call with it. */
export const setGatewayEnv = (db: MonitorDatabase, env: GatewayEnv) => envs.set(db, env);
export const gatewayEnv = (db: MonitorDatabase) => envs.get(db);

/** The actor a token's tool acts as on the member's own routes: the member's roles, never more. */
function actorOf(scope: StoreScope, roles: string[] | null): Actor {
  const mode = roles?.find(r => r.startsWith("mode:"))?.slice(5);
  const authMode = (["local", "fixture", "oidc"] as const).find(m => m === mode) ?? "fixture";
  const valid: Role[] = ["super_admin", "admin", "reviewer", "operator", "viewer"];
  return { ...scope, displayName: "moni（工具）", roles: (roles ?? []).filter((r): r is Role => (valid as string[]).includes(r)), authMode, csrfToken: "" };
}

class RequestRejected extends ToolError {}

function contextFor(db: MonitorDatabase, env: GatewayEnv, scope: StoreScope, row: TokenRow, callId: string, task: TaskContext | undefined,
  tx?: StoreTransaction): HandlerContext {
  const actor = actorOf(scope, row.roles);
  return { db, scope, ...(tx ? { tx } : {}), role: row.role, botId: row.bot_id, origin: row.origin, callId, ...(task ? { task } : {}), env,
    http: async (method, url, body) => {
      if (!env.app) throw new ToolError("DEPENDENCY_UNAVAILABLE", "这个工具现在不可用（网关没有接上本机服务）。");
      const { internalHeaders } = await import("../auth.ts");
      const res = await env.app.inject({ method, url: "/api/monitor" + url, headers: internalHeaders(env.app, actor),
        ...(body !== undefined ? { payload: body as object } : {}) });
      let json: unknown;
      try { json = res.json(); } catch { json = undefined; }
      if (res.statusCode >= 400) {
        const e = (json as { error?: { code?: string; message?: string } } | undefined)?.error;
        if (res.statusCode >= 500 || res.statusCode === 408)
          throw new ToolError("RECEIPT_UNKNOWN", `未收到确定回执（${res.statusCode}）`);
        throw new RequestRejected(res.statusCode === 403 ? "PERMISSION_DENIED" : e?.code ?? "FAILED", clip(e?.message ?? `请求失败（${res.statusCode}）`, 300));
      }
      return json;
    } };
}

// ----- the sub-Bot's task (per-task authorization) -----

async function taskOfKey(tx: StoreTransaction, bot: TokenRow, key: unknown): Promise<TaskContext | string> {
  if (typeof key !== "string" || !tokenScope(key)) return "task_key 无效：用这次任务消息里写的 task_key。";
  const k = (await tx.query<TokenRow & { revoked_at: Date | null; expired: boolean }>(`SELECT id,bot_id,task_id,task_revision,attempt,kind,revoked_at,
      coalesce(expires_at<=clock_timestamp(),false) AS expired FROM monitor_tool_tokens WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND token_sha256=$4`, [...owner(tx), sha(key)])).rows[0];
  if (!k || k.kind !== "task" || k.bot_id !== bot.bot_id || !k.task_id) return "task_key 无效：用这次任务消息里写的 task_key。";
  if (k.expired) return "这个 task_key 已过期（任务键最长有效 " + TASK_KEY_HOURS + " 小时）。停下说明做到哪里。";
  if (k.revoked_at) return "这个 task_key 已失效（任务已暂停、取消、改版或开始了新的尝试）。用最新一条任务消息里的 task_key；没有就停下说明。";
  const t = (await tx.query<{ id: string; receipt: string; revision: number; attempt: number; status: string; workspace_path: string | null;
    managed_bot_id: string | null; managed_version: number | null; capability: string | null; bound: boolean; thread_id: string | null; max_tokens: number | null }>(
    `SELECT t.id,t.receipt,t.revision,t.attempt,t.status,t.workspace_path,t.managed_bot_id,t.managed_version,b.capability,t.thread_id,
       EXISTS (SELECT 1 FROM monitor_managed_bot_versions v WHERE v.managed_bot_id::text=t.managed_bot_id AND v.version=t.managed_version
         AND v.upstream_bot_id=$5) AS bound,
       (SELECT (v.spec->'limits'->>'maxTokensPerTask')::int FROM monitor_managed_bot_versions v WHERE v.managed_bot_id::text=t.managed_bot_id
         AND v.version=t.managed_version) AS max_tokens
     FROM monitor_tasks t LEFT JOIN monitor_managed_bots b ON b.id::text=t.managed_bot_id
     WHERE t.organization_id=$1 AND t.project_id=$2 AND t.user_id=$3 AND t.id=$4`, [...owner(tx), k.task_id, bot.bot_id])).rows[0];
  if (!t || !t.bound || t.revision !== k.task_revision || t.attempt !== k.attempt || !["RUNNING", "NEEDS_CONFIRM"].includes(t.status))
    return "这个 task_key 对应的这次执行已结束或已变化，不能再用。";
  return { id: t.id, receipt: t.receipt, revision: t.revision, attempt: t.attempt, workspace: t.workspace_path, managedBotId: t.managed_bot_id,
    version: t.managed_version, capability: t.capability, thread: t.thread_id, maxTokens: t.max_tokens ?? DEFAULT_TASK_TOKENS };
}

// An engine may present a gateway read under its short name. A matching
// name alone is not authority. Bind the live Bot, task key, attempt, tool
// scope and source exactly as the gateway does. Never return or log the key.
export async function authorizedTaskRead(tx: StoreTransaction, key: {
  origin: string; botId: string; server: string; taskId: string; revision: number; attempt: number;
}, card: { id: string; tool: string; input: string; canAllow: boolean }): Promise<boolean> {
  if (!card.canAllow) return false;
  const name = card.tool.replace(/^remote\//, "");
  const def = entry(name);
  if (!def || def.kind !== "tool" || def.risk !== "read" || def.effect !== "none" || def.confirm ||
      !def.roles.includes("sub") || !["data_query", "asset_search", "task_progress", "ledger_query"].includes(name)) return false;
  let args: Record<string, unknown>;
  try { args = checkArgs(def, "sub", JSON.parse(card.input)); } catch { return false; }
  const token = await liveToken(tx, { origin: key.origin, botId: key.botId });
  if (!token || token.role !== "sub" || token.server !== key.server || !token.tools?.includes(name) || await isOff(tx, name)) return false;
  const task = await taskOfKey(tx, token, args.task_key);
  if (typeof task === "string" || task.id !== key.taskId || task.revision !== key.revision || task.attempt !== key.attempt) return false;
  const blocked = await isBlockedByConstraint(tx, tx.scope, { kind: "no_execute", taskId: task.id, topic: name });
  if (blocked.blocked) return false;
  const grant = name === "data_query" ? await queryAccess(tx, task.id, args.source, args.objectRef) : undefined;
  if (grant && !grant.grantId) return false;
  await appendAudit(tx, { action: "task.permission.auto", objectType: "task", objectId: task.id, outcome: "ALLOWED",
    authorizationRef: grant?.grantId ?? token.id, details: { revision: task.revision, attempt: task.attempt, actionId: card.id,
      tool: name, kind: "read", reason: "本次任务已授权的只读工具", grantIds: grant?.grantId ? [grant.grantId] : [] } });
  return true;
}

/** The spec default (LIMIT_DEFAULTS.maxTokensPerTask) for a version that predates limits. */
const DEFAULT_TASK_TOKENS = 200_000;
/** Design 4.5 / 9.3: what one call may still add to the thread (its result read back by the model, about 4 bytes a token). */
export const CALL_TOKEN_ESTIMATE = Math.ceil(8 * 1024 / 4);
// P2-V4: the sub-Bot's two base introspection tools are never blocked by the token budget, so it can always read
// its usage and report where it got to even after the budget is spent.
const BUDGET_EXEMPT = new Set(["task_progress", "ledger_query"]);
/** Tokens a thread has used, from the executor's usage ledger; tests replace it. Unknown -> null. */
export type ThreadUsage = (origin: string, thread: string | null) => Promise<{ input: number; output: number } | null>;

// ----- one tools/call -----

export interface CallOutcome { result: ToolResult; outcome: "OK" | "FAILED" | "DENIED" | "NEEDS_APPROVAL" | "UNKNOWN"; code?: string; callId?: string }
interface Pending { callId: string; def: RegistryEntry; args: Record<string, unknown>; task?: TaskContext; row: TokenRow; started: number }

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const cut = (text: string, bytes = MAX_RESULT_BYTES) => Buffer.byteLength(text) <= bytes ? text
  : Buffer.from(text).subarray(0, bytes - 40).toString().replace(/\uFFFD+$/, "") + "…（结果过长，已截断）";

/** Close STARTED calls of a process that is gone: an outside effect may have happened (UNKNOWN), a database one rolled back. */
async function sweep(tx: StoreTransaction) {
  // Audit P2-6: retention, 90 days (searches too); at most a small batch per call so a call never waits on it.
  await tx.query(`DELETE FROM monitor_tool_calls WHERE id IN (SELECT id FROM monitor_tool_calls WHERE organization_id=$1 AND project_id=$2 AND user_id=$3
    AND at<clock_timestamp()-interval '90 days' AND outcome NOT IN ('STARTED','NEEDS_APPROVAL') LIMIT 50)`, [...owner(tx)]);
  await tx.query(`DELETE FROM monitor_tool_searches WHERE id IN (SELECT id FROM monitor_tool_searches WHERE organization_id=$1 AND project_id=$2 AND user_id=$3
    AND at<clock_timestamp()-interval '90 days' LIMIT 50)`, [...owner(tx)]);
  // Retest ③: only a STARTED row older than STALE_CALL_MS is taken as dead. The sweep runs on every gateway call,
  // so marking another runner's recent STARTED (as `runner IS DISTINCT FROM self` did) wrongly killed a parallel
  // live runner's in-flight call; marking our own would kill a call in flight right now. Handlers time out in
  // seconds, so a 15-minute-old STARTED is surely a dead process's, whatever runner it carries.
  await tx.query(`UPDATE monitor_tool_calls SET outcome=CASE WHEN effect='outside' THEN 'UNKNOWN' ELSE 'FAILED' END,error_code='INTERRUPTED',
      finished_at=clock_timestamp() WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND outcome='STARTED'
        AND at<clock_timestamp()-make_interval(secs=>$4::double precision/1000)`,
    [...owner(tx), STALE_CALL_MS]);
  // Audit P2-7: an approved call among them ends its waiting task too.
  await closeInterruptedApprovals(tx);
}

function errorOf(e: unknown, tool?: string): { code: string; text: string } {
  if (e instanceof ToolError) return { code: e.code, text: e.message };
  const status = (e as { statusCode?: number })?.statusCode;
  if (status && (status === 408 || status >= 500)) return { code: "RECEIPT_UNKNOWN", text: `未收到确定回执（${status}）` };
  if (status) return { code: status === 409 ? "CONFLICT" : status === 404 ? "NOT_FOUND" : status === 403 ? "PERMISSION_DENIED" : "VALIDATION_ERROR", text: (e as Error).message };
  // Audit P2-4: an unexpected error is written to the server log (never the arguments) and has its own code in the ledger.
  const why = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
  process.stderr.write(`tool ${tool ?? "?"} failed: ${why.replace(/\s+/g, " ").slice(0, 500)}\n`);
  return { code: "INTERNAL_ERROR", text: "工具执行失败（服务内部错误，已写入服务日志）。" };
}

/**
 * One tools/call (or moni_call: the tool named inside it is the one checked, run and recorded, review P1-e).
 * Undefined when the bearer is not a token at all.
 */
export async function callTool(db: MonitorDatabase, env: GatewayEnv, token: string, name: unknown, args: unknown): Promise<CallOutcome | undefined> {
  const scope = tokenScope(token);
  if (!scope) return;
  const registry = env.registry ?? REGISTRY;
  const handlers = env.handlers ?? HANDLERS;
  const first = await db.transaction(scope, async tx => {
    const row = (await tx.query<TokenRow & { revoked_at: Date | null; revoke_reason: string | null; expired: boolean }>(`SELECT id,bot_id,server,role,origin,task_id,tools,kind,roles,
        task_revision,attempt,revoked_at,revoke_reason,coalesce(expires_at<=clock_timestamp(),false) AS expired FROM monitor_tool_tokens
      WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND token_sha256=$4`, [...owner(tx), sha(token)])).rows[0];
    if (!row || row.kind !== "bot") return undefined;
    await sweep(tx);
    const callId = randomUUID();
    const started = Date.now();
    let tool = typeof name === "string" ? name.slice(0, 64) : "";
    let a: unknown = args;
    let via: string | null = null;
    const batch = tool === "moni_call" && isObj(args) && "calls" in args;
    if (batch) {
      // Never log unvalidated nested arguments (they can contain task keys).
      a = { count: Array.isArray(args.calls) ? args.calls.length : 0 };
    } else if (tool === "moni_call" && row.role === "main") {
      via = "moni_call";
      const o = isObj(args) ? args : {};
      tool = typeof o.name === "string" ? o.name.slice(0, 64) : "";
      a = o.arguments ?? {};
    }
    const def = entry(tool, registry);
    let task: TaskContext | undefined;
    // Design 4.5 / 9.3: the thread's token use when this call was checked, and the task's token budget (sub-Bot calls).
    let meter: { used: number; budget: number; estimated: boolean } | undefined;
    const record = async (o: Omit<CallOutcome, "outcome"> & { outcome: CallOutcome["outcome"] | "STARTED"; dedupe?: string | undefined; confirmation?: string;
      approvalTask?: string; storeResult?: boolean }): Promise<CallOutcome> => {
      const text = cut(o.result.text);
      // Audit P1-4: always valid JSON (the base line cut the text at 4000 characters and broke ::jsonb); never the task key.
      const raw = isObj(a) ? (({ task_key: _k, ...rest }) => rest)(a as Record<string, unknown>) : {};
      const argsText = JSON.stringify(raw);
      const stored = Buffer.byteLength(argsText) > MAX_ARGS_BYTES ? JSON.stringify({ _omitted: "too large", bytes: Buffer.byteLength(argsText) }) : argsText;
      await tx.query(`INSERT INTO monitor_tool_calls (id,organization_id,project_id,user_id,token_id,bot_id,role,task_id,task_revision,attempt,tool,via,args,
          outcome,error_code,result_bytes,ms,risk,effect,args_sha256,dedupe_key,runner,result,confirmation_id,approval_task_id,finished_at,
          thread_tokens,token_budget,tokens_estimated)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,
          CASE WHEN $14 IN ('STARTED','NEEDS_APPROVAL') THEN NULL ELSE clock_timestamp() END,$26,$27,$28)`,
        [callId, ...owner(tx), row.id, row.bot_id, row.role, task?.id ?? null, task?.revision ?? null, task?.attempt ?? null, (tool || "?").slice(0, 64), via,
          stored, o.outcome, o.code ?? null, Buffer.byteLength(text), Date.now() - started,
          def?.risk ?? null, def?.effect ?? null, sha(JSON.stringify(canonical(raw))), o.dedupe ?? null, RUNNER,
          o.storeResult === false ? null : text, o.confirmation ?? null, o.approvalTask ?? null,
          meter ? Math.min(meter.used, 2_000_000_000) : null, meter?.budget ?? null, meter?.estimated ?? false]);
      if (row.role === "main" && tool === "task_progress" && o.outcome === "OK" && !o.result.isError)
        await verifyGatewayRead(tx, row.id);
      return { ...o, outcome: o.outcome === "STARTED" ? "OK" : o.outcome, callId, result: { ...o.result, text } };
    };
    const deny = (code: string, text: string) => record({ outcome: "DENIED", code, result: { text, isError: true } });
    if (row.revoked_at) {
      // Audit P1-3: an older token of this Bot still in use means its executor entry and the database disagree;
      // the next send then registers the live one again instead of trusting it.
      if (row.revoke_reason === "replaced" && row.role === "main") await gatewayFailure(tx, row.origin, row.bot_id, "凭据已更换");
      if (row.revoke_reason === "replaced") await tx.query(`UPDATE monitor_tool_tokens SET registered_at=NULL WHERE organization_id=$1 AND project_id=$2
        AND user_id=$3 AND origin=$4 AND bot_id=$5 AND task_id IS NULL AND revoked_at IS NULL`, [...owner(tx), row.origin, row.bot_id]);
      return { done: await deny("TOKEN_REVOKED", "这个工具连接已收回，不能再用。") };
    }
    if (row.expired) return { done: await deny("TOKEN_EXPIRED", "这个工具连接已过期，不能再用。") };

    if (batch) {
      if (row.tools && !row.tools.includes("moni_call"))
        return { done: await deny("PERMISSION_DENIED", "你没有这个工具。") };
      const reads = row.role === "main" && Buffer.byteLength(JSON.stringify(args)) <= MAX_ARGS_BYTES && readBatch(args, registry);
      if (!reads || reads.some(({ def }) => row.tools && !row.tools.includes(def.name)))
        return { done: await deny("PERMISSION_DENIED", "每批只接受 2 至 3 个相互独立、已开放的只读查询。") };
      try {
        for (const { def, args } of reads) checkArgs(def, "main", args);
      } catch (e) {
        const { code, text } = errorOf(e);
        return { done: await deny(code, text) };
      }
      // Check the whole batch before any sibling starts with the same remaining allowance.
      const used = (await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM monitor_tool_calls
        WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND at>clock_timestamp()-interval '1 day'
          AND outcome<>'DENIED' AND tool<>'moni_find'`, [...owner(tx)])).rows[0]!;
      if (used.n + reads.length > DAILY_CALL_LIMIT) return { done: await deny("BUDGET_EXCEEDED", "今天剩余的调用次数不够完成这批查询。") };
      return { reads };
    }

    if (via === "moni_call" && row.tools && !row.tools.includes("moni_call")) {
      return { done: await deny("PERMISSION_DENIED", "你没有这个工具。") };
    }
    if (tool === "moni_find" && !via && row.role === "main") {
      if (row.tools && !row.tools.includes("moni_find"))
        return { done: await deny("PERMISSION_DENIED", "你没有这个工具。") };
      const q = isObj(a) && typeof a.query === "string" ? a.query.slice(0, 120) : "";
      if (!q.trim()) return { done: await record({ outcome: "FAILED", code: "VALIDATION_ERROR", result: { text: "query 不能为空。", isError: true } }) };
      // Audit P2-2: residents are set aside before the top 3 are taken (they were cut after, leaving only weak
      // matches), and a resident that matched is named, since the Bot already has it in its list.
      // D10: a tool the owner turned off is not found (定法 22).
      const off = new Set((await offTools(tx)).map(p => p.tool));
      const all = searchTools(q, "main", registry, 10).filter(h => !off.has(h.entry.name) && (!row.tools || row.tools.includes(h.entry.name)));
      const hits = all.filter(h => !h.entry.resident).slice(0, 3);
      const resident = all.filter(h => h.entry.resident).slice(0, 3).map(h => h.entry.name);
      await tx.query(`INSERT INTO monitor_tool_searches (id,organization_id,project_id,user_id,bot_id,role,query,returned,miss)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [randomUUID(), ...owner(tx), row.bot_id, row.role, q, [...hits.map(h => h.entry.name), ...resident], !hits.length && !resident.length]);
      const text = hits.length ? JSON.stringify({ matches: hits.map(h => ({ ...listed(h.entry, "main"),
          ...(h.entry.confirm ? { needsOwner: `${h.entry.confirm.when === "always" ? "每次" : h.entry.confirm.when === "widen" ? "扩大它的 MonitorBot 工具时" : h.entry.confirm.when + " 时"}要主人在卡片上确认，确认后服务端执行一次` } : {}) })),
          ...(resident.length ? { alreadyListed: resident, alreadyListedHint: `${resident.join("、")} 已在你的工具列表里，最贴近时直接调用，不用 moni_call。` } : {}),
          next: `moni_call({"name":"${hits[0]!.entry.name}","arguments":{...}})` })
        : resident.length ? JSON.stringify({ matches: [], alreadyListed: resident, alreadyListedHint: `${resident.join("、")} 已在你的工具列表里，直接调用。` })
        : JSON.stringify({ matches: [], hint: "没有找到。可用的组：子 Bot 和任务、授权、规则和采集器、缺口和试跑、教训、偏好、资产。换个说法再找，或如实告诉主人做不到。" });
      return { done: await record({ outcome: "OK", result: { text }, storeResult: false }) };
    }
    if (!def || def.kind !== "tool" || def.group === "meta" || !def.roles.includes(row.role) || (row.tools && !row.tools.includes(def.name)))
      return { done: await deny("PERMISSION_DENIED", "你没有这个工具。") };
    // Identity before arguments: a sub-Bot call without a live task key is refused, whatever else it carries.
    if (row.role === "sub") {
      const found = await taskOfKey(tx, row, isObj(a) ? a.task_key : undefined);
      if (typeof found === "string") return { done: await deny("TASK_KEY_INVALID", found) };
      task = found;
    }
    // D10 定法 22: 不让 moni 用 holds for moni and every sub-Bot it sends, checked on every call (a task's frozen tool
    // list is not changed). A sub-Bot's task stops on it and the owner gets one card: 打开它 / 换个做法.
    if (await isOff(tx, def.name)) {
      if (task) await blockTask(tx, task, def.name);
      else if (row.role === "main") await requestToolAccess(tx, def.name);
      return { done: await deny("TOOL_OFF", task
        ? `这个工具你的主人关了（${toolLabel(def.name)}），不能用。停在这一步，在汇报里写明要用它做什么；主人会决定打开它还是换个做法。`
        : `这个工具主人关了（${toolLabel(def.name)}）。只有主人可以在审核卡上授权。说明用途，不要代答或重试。`) };
    }
    let clean: Record<string, unknown>;
    try { clean = checkArgs(def, row.role, a); } catch (e) {
      const { code, text } = errorOf(e, def.name);
      return { done: await record({ outcome: "FAILED", code, result: { text, isError: true } }) };
    }
    delete clean.task_key;
    a = clean;
    if (!BUDGET_EXEMPT.has(def.name)) {
      const blocked = await isBlockedByConstraint(tx, scope, {
        kind: "no_execute",
        ...(task ? { taskId: task.id } : {}),
        ...(typeof clean.project === "string" ? { project: clean.project } : {}),
        topic: def.name,
      });
      if (blocked.blocked) {
        return { done: await deny("OWNER_CONSTRAINT_BLOCKED", `主人已明确禁止此操作（${blocked.constraint?.subject ?? def.name}），没有执行。`) };
      }
    }
    // 定法 22: a sub-Bot cannot be given a tool the owner turned off.
    if (def.name === "bot_create" || def.name === "bot_configure") {
      const asked = def.name === "bot_create" ? (isObj(clean.spec) ? clean.spec.moniTools : undefined) : clean.moniTools;
      const off = Array.isArray(asked) ? (await offTools(tx)).map(p => p.tool).filter(t => (asked as unknown[]).includes(t)) : [];
      if (row.role === "main") for (const tool of off) await requestToolAccess(tx, tool);
      if (off.length) return { done: await deny("TOOL_OFF", `这个工具你关了：${off.map(toolLabel).join("、")}。暂时不能给子 Bot 添加。只有主人可以在审核卡上授权。`) };
    }
    // budget_gate: per attempt and per member per day, before anything runs.
    // Audit P2-15: only calls that ran (or are running) count; refusals and moni_find do not. Run time is metered too.
    const used = (await tx.query<{ attempt: number; day: number; ms: number }>(`SELECT
        count(*) FILTER (WHERE task_id=$4::uuid AND task_revision=$5 AND attempt=$6)::int AS attempt,
        count(*)::int AS day, coalesce(sum(ms),0)::float8 AS ms
      FROM monitor_tool_calls WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND at>clock_timestamp()-interval '1 day'
        AND outcome<>'DENIED' AND tool<>'moni_find'`,
      [...owner(tx), task?.id ?? null, task?.revision ?? null, task?.attempt ?? null])).rows[0]!;
    if (used.ms >= DAILY_RUN_MS) return { done: await deny("BUDGET_EXCEEDED", `今天工具已运行 ${Math.round(used.ms / 60_000)} 分钟，到上限了。`) };
    // Design 4.5 / 9.3: a sub-Bot call is metered against its task's token budget, from the executor's own usage
    // ledger (usage.csv by thread). When this call's result would take the thread past the budget, it is refused first.
    // shortcut: the usage read happens inside this transaction (10 s timeout); move it before the transaction if calls queue on it.
    if (task?.thread && task.maxTokens && env.origin) {
      const usage = await (env.usage ?? (async (o: string, t: string | null) => (await import("../managed-bots/runner.ts")).threadTokens(o, t)))(env.origin, task.thread);
      const ledgerUsed = usage ? usage.input + usage.output : 0;
      // Realbase P1-V3 / N7: the executor writes its usage ledger only when a turn ends, so within a turn (8 calls
      // in a row) and always under kiro (usage reported as 0) it reads stale and the budget never fired. Add a
      // per-attempt estimate — each call already made this attempt counts ~CALL_TOKEN_ESTIMATE — so repeated calls
      // accumulate and the budget can fire; the real ledger wins once it catches up. The number is marked estimated.
      const estimate = used.attempt * CALL_TOKEN_ESTIMATE;
      const u = Math.max(ledgerUsed, estimate);
      meter = { used: u, budget: task.maxTokens, estimated: ledgerUsed < estimate };
      // P2-V4: the two introspection tools (task_progress, ledger_query — the sub-Bot's base set) are never blocked
      // by the token budget: the sub-Bot needs them to read how much it has used and to write where it got to.
      // Every other tool (including other read tools such as data_query) is still blocked over budget.
      if (!BUDGET_EXEMPT.has(def.name) && u + CALL_TOKEN_ESTIMATE > task.maxTokens) return { done: await deny("TOKEN_BUDGET_EXCEEDED",
        `这项任务已用${meter.estimated ? "约 " : " "}${u} 个 token，预算 ${task.maxTokens}；再调用会超出，没有执行。停下，写清楚做到哪里。`) };
    }
    if (task && used.attempt >= ATTEMPT_CALL_LIMIT) return { done: await deny("BUDGET_EXCEEDED", `这次执行已调用工具 ${ATTEMPT_CALL_LIMIT} 次，到上限了。停下，写清楚做到哪里。`) };
    if (used.day >= DAILY_CALL_LIMIT) return { done: await deny("BUDGET_EXCEEDED", `今天的工具调用已到 ${DAILY_CALL_LIMIT} 次上限。`) };

    let dedupe: string | undefined;
    if (def.risk !== "read") {
      // A state command may be repeated after its inverse. Creation and external effects
      // instead refer to the original receipt, even if another tool ran in between.
      const once = def.effect === "outside" || ["task_dispatch", "grant_issue", "improvement_record_write"].includes(def.name);
      const caller = task?.id ?? row.bot_id;
      await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [sha(JSON.stringify(["tool-caller", ...owner(tx), caller]))]);
      const request = once && !task ? (await tx.query<{ request_id: string }>(`SELECT t.request_id FROM monitor_chat_turns t
        JOIN monitor_chats c ON c.id=t.chat_id AND c.organization_id=t.organization_id AND c.project_id=t.project_id AND c.user_id=t.user_id
        WHERE t.organization_id=$1 AND t.project_id=$2 AND t.user_id=$3 AND c.bot_id=$4
          AND t.status IN ('SUBMITTING','WORKING','WAITING_APPROVAL','SUBMIT_UNKNOWN') ORDER BY t.created_at DESC LIMIT 1`,
        [...owner(tx), "native:" + row.origin + "/bots/" + row.bot_id])).rows[0]?.request_id : undefined;
      dedupe = sha(JSON.stringify([row.bot_id, task?.id ?? request ?? null, task?.revision ?? null, task?.attempt ?? null, def.name, canonical(clean)]));
      const argsHash = sha(JSON.stringify(canonical(clean)));
      const prior = (await tx.query<{ dedupe_key: string; outcome: string; result: string | null; fresh: boolean }>(
        `SELECT dedupe_key,outcome,result,at>clock_timestamp()-make_interval(secs=>$6::double precision/1000) AS fresh
          FROM monitor_tool_calls WHERE organization_id=$1 AND project_id=$2 AND user_id=$3
          AND task_id IS NOT DISTINCT FROM $5::uuid AND (bot_id=$4 OR $5 IS NOT NULL)
          AND risk IN ('write','confirm') AND outcome IN ('OK','STARTED','UNKNOWN','NEEDS_APPROVAL')
          AND error_code IS DISTINCT FROM 'DUPLICATE'
          AND (NOT $7 OR dedupe_key=$8 OR (tool=$9 AND args_sha256=$10 AND outcome IN ('STARTED','NEEDS_APPROVAL','UNKNOWN')))
          ORDER BY ($7 AND outcome <> 'OK') DESC,at DESC,id DESC LIMIT 1`,
        [...owner(tx), row.bot_id, task?.id ?? null, env.dedupeMs ?? DEDUPE_MS, once, dedupe, def.name, argsHash])).rows[0];
      const unresolved = once && prior && prior.outcome !== "OK";
      // A grant receipt may have been answered or revoked since the last
      // call. Re-read under the task lock, still blocking unresolved calls.
      const replay = def.name !== "grant_issue" && def.name !== "task_card_edit" && prior?.dedupe_key === dedupe && (prior.fresh || (once && (task || request)));
      if (prior && (unresolved || replay)) {
        const last = prior;
        const said = { OK: "同样的调用这个任务已经做过，没有再做一次，下面是上次的结果：\n" + (last.result ?? ""),
          STARTED: "同样的调用正在执行，没有再做一次。等一会儿用查询类工具看结果。",
          UNKNOWN: "同样的调用上一次没能确认结果，为了不重复执行没有再做。先用查询类工具核对现状，再决定要不要换个做法。",
          NEEDS_APPROVAL: "同样的调用已在等主人确认（同一张卡），不用再调。" }[last.outcome as "OK"] ?? "";
        return { done: await record({ outcome: last.outcome === "OK" ? "OK" : "DENIED", code: "DUPLICATE", dedupe,
          result: { text: said, ...(last.outcome === "OK" ? {} : { isError: true as const }) } }) };
      }
    }
    // ALWAYS_CONFIRM: MonitorBot's own card (approval_create as a side effect), never the call itself.
    // "widen" (bot_configure): only a call that widens the sub-Bot's tools needs the card; its facts say so (null: no card).
    const confirmable = !!def.confirm && (def.confirm.when === "always" || def.confirm.when === "widen" || def.confirm.when.split(/,\s*/).includes(String(clean.action)));
    let facts: CardFacts | null = null;
    if (confirmable) {
      if (row.role !== "main") return { done: await deny("PERMISSION_DENIED", "这类操作要主人确认，子 Bot 不能发起。不要换条路做同一件事，停下在汇报里说明。") };
      // Audit P1-4: check the target and write the card in plain words before anything opens.
      const factsOf = CARD_FACTS[def.name];
      try {
        if (!factsOf) throw new ToolError("FAILED", "这类操作还没有确认卡的说明，不能发起。");
        facts = await factsOf(contextFor(db, env, scope, row, callId, task, tx), clean);
        if (facts && ![facts.what, facts.why, facts.impact, facts.rollback].every(s => s && s.trim())) throw new ToolError("VALIDATION_ERROR", "确认卡缺少做什么、为什么、影响或怎么回滚，没有开卡。");
      } catch (e) {
        const { code, text } = errorOf(e, def.name);
        return { done: await record({ outcome: "FAILED", code, result: { text: clip(text, 300), isError: true } }) };
      }
    }
    if (def.confirm && facts) {
      // Audit P2-1: the same call with a card still open is that card (not only when it was the latest write),
      // and at most MAX_OPEN_CARDS cards wait for the owner at once.
      const open = (await tx.query<{ same: number; n: number }>(`SELECT count(*) FILTER (WHERE dedupe_key=$4)::int AS same,count(*)::int AS n FROM monitor_tool_calls
        WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND outcome='NEEDS_APPROVAL'`, [...owner(tx), dedupe])).rows[0]!;
      if (open.same) return { done: await record({ outcome: "DENIED", code: "DUPLICATE", dedupe,
        result: { text: "同样的调用已在等主人确认（同一张卡），不用再调。", isError: true } }) };
      if (open.n >= MAX_OPEN_CARDS) return { done: await deny("BUDGET_EXCEEDED",
        `已有 ${open.n} 张确认卡在等主人处理，先等主人处理完（或过期）再发起新的。`) };
      const target = approvalTarget(def.name, clean);
      await tx.query("SAVEPOINT tool_approval");
      let holder: { id: string; receipt: string }, card: { id: string };
      try {
        holder = await approvalTask(tx, def, target, facts);
        card = await requestActionConfirmation(tx, { taskId: holder.id, action: def.confirm.action, target });
        await tx.query("RELEASE SAVEPOINT tool_approval");
      } catch (e) {
        await tx.query("ROLLBACK TO SAVEPOINT tool_approval");
        const { code, text } = errorOf(e, def.name);
        return { done: await record({ outcome: "FAILED", code, result: { text: clip(text, 300), isError: true } }) };
      }
      await appendAudit(tx, { action: "tool.approval.requested", objectType: "task", objectId: holder.id, outcome: "SUCCEEDED",
        details: { tool: def.name, callId, confirmationId: card.id } });
      return { done: await record({ outcome: "NEEDS_APPROVAL", code: "NEEDS_APPROVAL", dedupe, confirmation: card.id, approvalTask: holder.id,
        // P6 (docs/moni提示词-终版.md §2): the owner's no (or a card that expired) never comes back to the model, so it is said here.
        // Adapted from hermes-agent tools/approval.py (MIT), modified.
        result: { text: `这一步要主人确认：已在任务 ${holder.receipt} 上开了确认卡（30 分钟内有效）。主人同意后服务端会执行一次，你不用再调；告诉主人去确认即可。` +
          "主人没同意或卡片过期都算没做：不要重试、不要换说法、不要换条路达成同一结果。" } }) };
    }
    if (def.effect !== "outside") {
      await tx.query("SAVEPOINT tool_call");
      try {
        const result = await handlers[def.name]!(contextFor(db, env, scope, row, callId, task, tx), clean);
        await tx.query("RELEASE SAVEPOINT tool_call");
        return { done: await record({ outcome: "OK", dedupe, result }) };
      } catch (e) {
        await tx.query("ROLLBACK TO SAVEPOINT tool_call");
        const { code, text } = errorOf(e, def.name);
        return { done: await record({ outcome: "FAILED", code, result: { text: clip(text, 300), isError: true } }) };
      }
    }
    await record({ outcome: "STARTED", dedupe, result: { text: "" }, storeResult: false });
    return { pending: { callId, def, args: clean, ...(task ? { task } : {}), row, started } as Pending };
  });
  if (!first) return undefined;
  if ("done" in first) return first.done;
  if ("reads" in first) {
    // Release the parent connection before fan-out. Each call gets a fresh
    // transaction, token/switch/budget checks and its own ordinary audit row.
    const reads = first.reads;
    const results = await Promise.allSettled(reads.map(({ def, args }) =>
      callTool(db, env, token, "moni_call", { name: def.name, arguments: args })));
    const parts = results.map((r, i) => {
      const out = r.status === "fulfilled" ? r.value : undefined;
      const ok = out?.outcome === "OK" && !out.result.isError;
      const text = out?.result.text ?? "未取得查询回执。";
      const part = { name: reads[i]!.def.name, ok, text };
      // Bound the encoded size, without cutting a JSON string or dropping later siblings.
      const limit = Math.floor((MAX_RESULT_BYTES - 64) / results.length);
      for (let bytes = limit - 100; bytes >= 64 && Buffer.byteLength(JSON.stringify(part)) > limit; bytes = Math.floor(bytes / 2))
        part.text = cut(text, bytes);
      return part;
    });
    const allFailed = parts.every(part => !part.ok);
    // The executor clips long tool previews. Keep the ordered receipts together
    // ahead of any variable-length data, including the first tool's output.
    const text = JSON.stringify({ reads: parts.map(({ name, ok }) => ({ name, ok })), results: parts.map(p => p.text) });
    return { outcome: allFailed ? "FAILED" : "OK", result: { text, ...(allFailed ? { isError: true } : {}) } };
  }
  return runOutside(db, env, scope, first.pending, handlers);
}

/** Phase two of an outside call: run it, then close its STARTED row (the row says UNKNOWN if this never returns). */
async function runOutside(db: MonitorDatabase, env: GatewayEnv, scope: StoreScope, p: Pending, handlers: Record<string, Handler>): Promise<CallOutcome> {
  let out: CallOutcome;
  try {
    const result = await handlers[p.def.name]!(contextFor(db, env, scope, p.row, p.callId, p.task), p.args);
    out = { outcome: "OK", result: { ...result, text: cut(result.text) }, callId: p.callId };
  } catch (e) {
    const { code, text } = errorOf(e, p.def.name);
    // Both rule checks reject before any write. Preserve the reason for the
    // assistant while leaving ambiguous transport failures non-retryable.
    const rejected = ["NEEDS_OWNER", "TOO_DENSE", "VALIDATION_ERROR", "PERMISSION_DENIED", "NOT_FOUND", "CONFLICT", "DEPENDENCY_UNAVAILABLE",
      "EVIDENCE_REQUIRED", "PRECONDITION_FAILED"].includes(code) || e instanceof RequestRejected;
    const unknown = p.def.risk !== "read" && !rejected;
    out = { outcome: unknown ? "UNKNOWN" : "FAILED", code,
      result: { text: unknown ? "无法确认操作是否已生效。请先核对结果，不要重复执行。" : clip(text, 300), isError: true }, callId: p.callId };
  }
  await db.transaction(scope, tx => tx.query(`UPDATE monitor_tool_calls SET outcome=$5,error_code=$6,result=$7,result_bytes=$8,
      ms=(extract(epoch from clock_timestamp()-at)*1000)::int,finished_at=clock_timestamp()
    WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4 AND outcome='STARTED'`,
    [...owner(tx), p.callId, out.outcome, out.code ?? null, out.result.text, Buffer.byteLength(out.result.text)]));
  return out;
}

// ----- approvals: the owner's own card for an ALWAYS_CONFIRM call of the main Bot -----

/**
 * The task the card sits on: one line in the task list ("等你决定：…"), waiting for the owner, never sent to
 * any Bot. When the owner approves, the server runs the recorded call once (settleToolApproval).
 */
async function approvalTask(tx: StoreTransaction, def: RegistryEntry, target: string, facts: CardFacts) {
  const keys = owner(tx);
  const parent = await ensureMainSession(tx);
  const id = randomUUID();
  const title = clip(`等你决定：${facts.what}`, 48);
  await tx.query(`INSERT INTO monitor_work_goals (organization_id,project_id,user_id,id,chat_id,request_id,title) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [...keys, id, parent, "task:" + id, title]);
  // The card's plain words live on the task (native_run.approval); the confirmation itself stays bound to the exact call.
  const r = await tx.query<{ receipt: string }>(`INSERT INTO monitor_tasks (organization_id,project_id,user_id,id,request_id,request_digest,title,status,
      chat_id,parent_chat_id,summary,goal_id,native_run) VALUES ($1,$2,$3,$4,$5,$6,$7,'NEEDS_CONFIRM',$8,$9,$10,$4,$11::jsonb) RETURNING receipt`,
    [...keys, id, "tool-approval:" + id, sha(target), title, null, parent, clip("等你在卡片上确认，确认后由服务端执行一次：" + facts.what, 500),
      JSON.stringify({ approval: facts })]);
  await tx.query(`INSERT INTO monitor_task_revisions (organization_id,project_id,user_id,task_id,revision,spec,request_id) VALUES ($1,$2,$3,$4,1,$5,$6)`,
    [...keys, id, `moni 想${facts.what}，这一步要你确认。\n为什么：${facts.why}\n影响：${facts.impact}\n怎么回滚：${facts.rollback}`, "tool-approval:" + id]);
  return { id, receipt: r.rows[0]!.receipt };
}

/**
 * The owner answered the card of a tool approval (tasks route, after answerTaskConfirmation). Allow: the
 * approval is used up and the call runs once (STARTED first, so a crash leaves UNKNOWN, never a second run);
 * deny: the call is closed as refused. Either way the holder task ends with what happened. False when the
 * confirmation is not a tool approval's.
 */
export async function settleToolApproval(db: MonitorDatabase, scope: StoreScope, taskId: string, confirmationId: string, allow: boolean): Promise<boolean> {
  const env = gatewayEnv(db);
  const prep = await db.transaction(scope, async tx => {
    const call = (await tx.query<{ id: string; tool: string; args: Record<string, unknown>; token_id: string; runner: string | null }>(`SELECT id,tool,args,token_id
      FROM monitor_tool_calls WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND confirmation_id=$4 AND approval_task_id=$5
        AND outcome='NEEDS_APPROVAL' FOR UPDATE`, [...owner(tx), confirmationId, taskId])).rows[0];
    if (!call) return undefined;
    const end = async (status: "DONE" | "FAILED", summary: string) => tx.query(`UPDATE monitor_tasks SET status=$5,summary=$6 WHERE organization_id=$1
      AND project_id=$2 AND user_id=$3 AND id=$4`, [...owner(tx), taskId, status, clip(summary, 500)]);
    const def = entry(call.tool, env?.registry ?? REGISTRY);
    const target = approvalTarget(call.tool, call.args);
    const what = (await tx.query<{ what: string | null }>(`SELECT native_run->'approval'->>'what' AS what FROM monitor_tasks WHERE organization_id=$1
      AND project_id=$2 AND user_id=$3 AND id=$4`, [...owner(tx), taskId])).rows[0]?.what || target;
    if (!allow || !def?.confirm) {
      await tx.query(`UPDATE monitor_tool_calls SET outcome='DENIED',error_code='OWNER_DENIED',finished_at=clock_timestamp() WHERE id=$1`, [call.id]);
      await end("FAILED", "你没有同意，没有执行：" + what);
      return { done: true as const };
    }
    const row = (await tx.query<TokenRow>(`SELECT id,bot_id,server,role,origin,task_id,tools,kind,roles,task_revision,attempt
      FROM monitor_tool_tokens WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4
        AND role='main' AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>clock_timestamp()) FOR SHARE`,
      [...owner(tx), call.token_id])).rows[0];
    const constraintBlock = await isBlockedByConstraint(tx, scope, { kind: "no_execute", taskId, topic: def.name });
    const permitted = row && def.roles.includes(row.role) && (!row.tools || row.tools.includes(def.name)) && !await isOff(tx, def.name) && !constraintBlock.blocked;
    if (!permitted || !await consumeActionConfirmation(tx, { taskId, action: def.confirm.action, target })) {
      await tx.query(`UPDATE monitor_tool_calls SET outcome='DENIED',error_code=$2,finished_at=clock_timestamp() WHERE id=$1`,
        [call.id, constraintBlock.blocked ? "OWNER_CONSTRAINT_BLOCKED" : "APPROVAL_CHANGED"]);
      await tx.query(`UPDATE monitor_confirmations SET state='REVOKED',void_reason='approval_changed'
        WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4 AND state='APPROVED'`, [...owner(tx), confirmationId]);
      await end("FAILED", "权限或操作内容已变化，没有执行。请核对最新范围后重新发起。");
      return { done: true as const };
    }
    await tx.query(`UPDATE monitor_tool_calls SET outcome='STARTED',runner=$2 WHERE id=$1`, [call.id, RUNNER]);
    await tx.query(`UPDATE monitor_tasks SET status='RUNNING',summary='你已同意，正在执行' WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4`,
      [...owner(tx), taskId]);
    return { call, def, row, what };
  });
  if (!prep) return false;
  if ("done" in prep) return true;
  // No gateway env (its routes are not registered): no AppConfig to read, so nothing is learned from this call.
  const out = await runOutside(db, env ?? { secret: "", learning: false }, scope, { callId: prep.call.id, def: prep.def, args: prep.call.args, row: prep.row, started: Date.now() },
    env?.handlers ?? HANDLERS);
  await db.transaction(scope, tx => tx.query(`UPDATE monitor_tasks SET status=$5,summary=$6 WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4`,
    [...owner(tx), taskId, out.outcome === "OK" ? "DONE" : "FAILED", clip(out.outcome === "OK" ? "已按你的确认执行：" + prep.what : out.outcome === "UNKNOWN" ? "执行结果待核对：" + prep.what : `没有做成（${prep.what}）：${out.result.text}`, 500)]));
  return true;
}

/**
 * Audit P1-3 (real base): an executor that mounts its entry with an older, replaced token of the Bot fails at
 * initialize or tools/list, before any tools/call: the live token loses its "registered" mark here too, so the
 * next send writes the entry again.
 */
async function noteReplaced(db: MonitorDatabase, token: string) {
  const scope = tokenScope(token);
  if (!scope) return;
  await db.transaction(scope, async tx => {
    const changed = await tx.query<{ origin: string; bot_id: string }>(`UPDATE monitor_tool_tokens l SET registered_at=NULL FROM monitor_tool_tokens o
    WHERE o.organization_id=$1 AND o.project_id=$2 AND o.user_id=$3 AND o.token_sha256=$4 AND o.kind='bot' AND o.revoke_reason='replaced'
      AND l.organization_id=o.organization_id AND l.project_id=o.project_id AND l.user_id=o.user_id AND l.origin=o.origin AND l.bot_id=o.bot_id
      AND l.task_id IS NULL AND l.revoked_at IS NULL AND l.registered_at IS NOT NULL AND l.role='main' RETURNING l.origin,l.bot_id`,
      [...owner(tx), sha(token)]);
    for (const r of changed.rows) await gatewayFailure(tx, r.origin, r.bot_id, "凭据已更换");
  });
}

/**
 * Audit P2-3: a request too large to read (over the route's body limit) still leaves a ledger row: the Bot,
 * that it was refused and how big it was, without its content. False when the bearer is no Bot token.
 */
export async function recordOversize(db: MonitorDatabase, token: string, bytes: number): Promise<boolean> {
  const scope = tokenScope(token);
  if (!scope) return false;
  return db.transaction(scope, async tx => {
    const row = (await tx.query<{ id: string; bot_id: string; role: string }>(`SELECT id,bot_id,role FROM monitor_tool_tokens WHERE organization_id=$1
      AND project_id=$2 AND user_id=$3 AND token_sha256=$4 AND kind='bot'`, [...owner(tx), sha(token)])).rows[0];
    if (!row) return false;
    const args = JSON.stringify({ _omitted: "too large", bytes });
    await tx.query(`INSERT INTO monitor_tool_calls (id,organization_id,project_id,user_id,token_id,bot_id,role,tool,args,outcome,error_code,result_bytes,ms,
        args_sha256,runner,result,finished_at) VALUES ($1,$2,$3,$4,$5,$6,$7,'?',$8::jsonb,'FAILED','TOO_LARGE',0,0,$9,$10,$11,clock_timestamp())`,
      [randomUUID(), ...owner(tx), row.id, row.bot_id, row.role, args, sha(args), RUNNER, "请求太大，没有读取。"]);
    return true;
  });
}

/** The role a token has, for tools/list; undefined when it is not a live Bot token. */
export async function tokenRole(db: MonitorDatabase, token: string): Promise<{ role: ToolRole; tools: string[] | null } | undefined> {
  const scope = tokenScope(token);
  if (!scope) return;
  return db.transaction(scope, async tx => (await tx.query<{ role: ToolRole; tools: string[] | null }>(`SELECT role,tools FROM monitor_tool_tokens
    WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND token_sha256=$4 AND kind='bot' AND revoked_at IS NULL
      AND (expires_at IS NULL OR expires_at>clock_timestamp())`,
    [scope.organizationId, scope.projectId, scope.userId, sha(token)])).rows[0]);
}

export const PROTOCOL_VERSION = "2025-06-18";
type Rpc = { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };

/** One JSON-RPC message of the MCP streamable-HTTP transport (JSON replies only, no event stream). */
export async function handleRpc(db: MonitorDatabase, env: GatewayEnv, token: string, message: Rpc): Promise<object | undefined> {
  const id = (typeof message.id === "string" && message.id.length <= 128) || Number.isSafeInteger(message.id) ? message.id as string | number : undefined;
  const reply = (result: object) => ({ jsonrpc: "2.0", id, result });
  const fail = (code: number, text: string) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message: text } });
  if (message.jsonrpc !== "2.0" || typeof message.method !== "string") return fail(-32600, "Invalid Request");
  if (id === undefined) return; // a notification: nothing to answer
  if (message.method === "tools/call") {
    // A revoked token still reaches callTool, which records the refusal in the ledger.
    const p = (message.params ?? {}) as { name?: unknown; arguments?: unknown };
    const out = await callTool(db, env, token, p.name, p.arguments ?? {});
    if (!out) return fail(-32001, "unauthorized");
    return reply({ content: [{ type: "text", text: out.result.text }], ...(out.result.isError ? { isError: true } : {}) });
  }
  const role = await tokenRole(db, token);
  if (!role) { await noteReplaced(db, token); return fail(-32001, "unauthorized"); }
  switch (message.method) {
    case "initialize": {
      const asked = (message.params as { protocolVersion?: unknown } | undefined)?.protocolVersion;
      return reply({ protocolVersion: typeof asked === "string" && asked <= PROTOCOL_VERSION ? asked : PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } }, serverInfo: { name: "monitorbot", version: "2" } });
    }
    case "ping": return reply({});
    case "tools/list": {
      const scope = tokenScope(token);
      const off = scope ? new Set((await db.transaction(scope, tx => offTools(tx))).map(p => p.tool)) : new Set<string>();
      const list = visibleTools(role.role, role.tools, env.registry ?? REGISTRY).filter(t => !off.has(t.name));
      return reply({ tools: list });
    }
  }
  return fail(-32601, "Method not found");
}
