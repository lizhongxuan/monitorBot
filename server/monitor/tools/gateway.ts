import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { MonitorDatabase } from "../store/database.ts";
import type { StoreScope, StoreTransaction } from "../store/types.ts";
import { commandTask, getTask, taskChanges } from "../tasks.ts";
import { getHealthSummary, listAudit } from "../store/repositories.ts";
import { buildHealthResponse } from "../../routes/monitor/health.ts";
import type { TaskView } from "../../../web/monitor/src/task-contract.ts";

// Tool registry L2: MonitorBot's own tools for its Bots, served as one MCP
// server per Bot (the server entry upstream is bound to that Bot). The design
// keeps the first version small on purpose (review P1-i): six tools, listed
// directly, no search or meta tool; the registry is this constant, not a table.
//
// Identity is the Bot, never the task (review P0-B: the executor sends a tool
// call as {name, arguments} only). A token names one member and one Bot; it is
// checked against the database on every call, so a revoked token is refused on
// the very next call. No tool here is one that must always ask the owner
// (ALWAYS_CONFIRM: widening access, alert criteria or recipients, merge,
// release); those stay behind the owner's own cards and never become tools.

export type ToolRole = "main" | "sub";
interface ToolDef {
  name: string;
  roles: readonly ToolRole[];
  /**
   * read: no change. write: a change the owner can undo in one step (pause/resume). confirm: an ALWAYS_CONFIRM
   * action; the gateway never runs it, it raises the owner's own card instead (no such tool is listed yet).
   */
  risk: "read" | "write" | "confirm";
  description: string;
  inputSchema: Record<string, unknown>;
}

const taskArg = { type: "string", minLength: 1, maxLength: 64, description: "The task's receipt (T-000001) or id." };
const none = { type: "object", properties: {}, additionalProperties: false };
export const TOOLS: readonly ToolDef[] = [
  { name: "task_progress", roles: ["main"], risk: "read",
    description: "MonitorBot tasks the owner handed over: without task, counts and the 10 most recent; with task, its status, latest report and last steps. 查任务进度。",
    inputSchema: { type: "object", properties: { task: taskArg }, additionalProperties: false } },
  { name: "ledger_query", roles: ["main"], risk: "read",
    description: "One task's status history (who changed it and when), newest last, at most 20 entries. 查任务经过。",
    inputSchema: { type: "object", required: ["task"], properties: { task: taskArg }, additionalProperties: false } },
  { name: "task_pause", roles: ["main"], risk: "write",
    description: "Pause one running or queued task when the owner asked to stop or wait. task_resume undoes it. 暂停任务。",
    inputSchema: { type: "object", required: ["task"], properties: { task: taskArg }, additionalProperties: false } },
  { name: "task_resume", roles: ["main"], risk: "write",
    description: "Resume one paused task when the owner asked to go on. 继续任务。",
    inputSchema: { type: "object", required: ["task"], properties: { task: taskArg }, additionalProperties: false } },
  { name: "monitor_status", roles: ["main"], risk: "read",
    description: "The owner's continuous monitors: how often each checks, its last result and next run. 查持续监控。",
    inputSchema: none },
  { name: "asset_health", roles: ["main"], risk: "read",
    description: "What is wrong right now in MonitorBot (executor offline, failed tasks, stale sources, failed notifications). 查健康状况。",
    inputSchema: none },
];

export const TOKEN_PREFIX = "mtk1";
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const b64 = (s: string) => Buffer.from(s).toString("base64url");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The member a token names, from its readable part; only the database row says whether it is valid. */
export function tokenScope(token: string): StoreScope | undefined {
  const parts = token.split(".");
  if (parts.length !== 5 || parts[0] !== TOKEN_PREFIX || !UUID.test(parts[1]!) || !UUID.test(parts[2]!) || parts[4]!.length < 40) return;
  const userId = Buffer.from(parts[3]!, "base64url").toString();
  if (!userId || userId.length > 200 || b64(userId) !== parts[3]) return;
  return { organizationId: parts[1]!, projectId: parts[2]!, userId };
}

export interface TokenRow { id: string; bot_id: string; server: string; role: ToolRole; origin: string; task_id: string | null; tools: string[] | null }
/** Which token: a Bot's own (taskId absent) or one task's on that Bot (next step, per-task authorization). */
export interface TokenOwner { origin: string; botId: string; taskId?: string }

/**
 * A new token for one Bot or one task of it (any older live token of the same owner is revoked in the same
 * transaction). tools narrows the role's tools; expiresAt ends it without a revoke.
 */
export async function issueToken(tx: StoreTransaction, input: TokenOwner & { server: string; role: ToolRole; taskRevision?: number;
  tools?: string[]; expiresAt?: Date }) {
  const { organizationId, projectId, userId } = tx.scope;
  await revokeTokens(tx, input, "replaced");
  const token = [TOKEN_PREFIX, organizationId, projectId, b64(userId), randomBytes(32).toString("base64url")].join(".");
  const id = randomUUID();
  await tx.query(`INSERT INTO monitor_tool_tokens (id,organization_id,project_id,user_id,origin,bot_id,server,role,task_id,task_revision,tools,expires_at,token_sha256)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`, [id, organizationId, projectId, userId, input.origin, input.botId, input.server, input.role,
    input.taskId ?? null, input.taskRevision ?? null, input.tools ?? null, input.expiresAt ?? null, sha(token)]);
  return { id, token };
}

export async function revokeTokens(tx: StoreTransaction, which: TokenOwner, reason: string) {
  const r = await tx.query(`UPDATE monitor_tool_tokens SET revoked_at=clock_timestamp(),revoke_reason=$7
    WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND origin=$4 AND bot_id=$5 AND task_id IS NOT DISTINCT FROM $6::uuid AND revoked_at IS NULL`,
    [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId, which.origin, which.botId, which.taskId ?? null, reason.slice(0, 80)]);
  return r.rowCount ?? 0;
}

export async function liveToken(tx: StoreTransaction, which: TokenOwner) {
  return (await tx.query<TokenRow>(`SELECT id,bot_id,server,role,origin,task_id,tools FROM monitor_tool_tokens
    WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND origin=$4 AND bot_id=$5 AND task_id IS NOT DISTINCT FROM $6::uuid
      AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>clock_timestamp())`,
    [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId, which.origin, which.botId, which.taskId ?? null])).rows[0];
}

export const visibleTools = (role: ToolRole) => TOOLS.filter(t => t.roles.includes(role))
  .map(({ name, description, inputSchema, risk }) => ({ name, description, inputSchema, annotations: { readOnlyHint: risk === "read" } }));

type Result = { text: string; isError?: true };
class ToolError extends Error {
  readonly code: string;
  constructor(code: string, message: string) { super(message); this.code = code; }
}

const clip = (s: string | undefined | null, n: number) => { const t = (s ?? "").replace(/\s+/g, " ").trim(); return t.length > n ? t.slice(0, n) + "…" : t; };
async function findTask(tx: StoreTransaction, ref: unknown): Promise<TaskView> {
  const want = typeof ref === "string" ? ref.trim() : "";
  if (UUID.test(want)) { const t = await getTask(tx, want); if (t) return t; }
  const hit = (await taskChanges(tx)).items.find(t => t.receipt === want.toUpperCase());
  if (!hit) throw new ToolError("NOT_FOUND", `没有找到任务 ${clip(want, 40)}。先用 task_progress 看有哪些任务。`);
  return (await getTask(tx, hit.id)) ?? hit;
}
const line = (t: TaskView) => `${t.receipt}「${clip(t.title, 40)}」 ${t.status} · 更新于 ${t.updatedAt}`;

async function run(tx: StoreTransaction, name: string, args: Record<string, unknown>, callId: string): Promise<Result> {
  switch (name) {
    case "task_progress": {
      if (args.task === undefined) {
        const { items, counts } = await taskChanges(tx);
        const recent = [...items].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 10);
        return { text: JSON.stringify({ counts, recent: recent.map(line) }) };
      }
      const t = await findTask(tx, args.task);
      return { text: JSON.stringify({ task: line(t), revision: t.revision, attempt: t.attempt, summary: clip(t.summary, 300),
        ...(t.report ? { report: { status: t.report.status, summary: clip(t.report.summary, 300) } } : {}),
        ...(t.confirmation ? { waitingForOwner: true } : {}),
        steps: (t.steps ?? []).slice(-3).map(s => clip([s.label, s.target].filter(Boolean).join(" "), 120)), stepCount: t.stepCount ?? 0,
        ...(t.monitor ? { monitor: { everyMinutes: t.monitor.everyMinutes, lastOk: t.monitor.lastOk ?? null, nextAt: t.monitor.nextAt ?? null } } : {}) }) };
    }
    case "ledger_query": {
      const t = await findTask(tx, args.task);
      const rows = (await tx.query<{ from_status: string | null; to_status: string; actor: string; at: Date }>(`SELECT from_status,to_status,actor,at
        FROM monitor_task_events WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND task_id=$4 ORDER BY id DESC LIMIT 20`,
        [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId, t.id])).rows.reverse();
      return { text: JSON.stringify({ task: line(t), history: rows.map(r => `${r.at.toISOString()} ${r.from_status ?? "新建"}→${r.to_status}（${r.actor}）`) }) };
    }
    case "task_pause": case "task_resume": {
      const t = await findTask(tx, args.task);
      // The main Bot acts on the owner's words: its changes are recorded as actor "moni" in the task events.
      await tx.query("SELECT set_config('app.actor','moni',true)");
      const kind = name === "task_pause" ? "pause" : "resume";
      const { task, command } = await commandTask(tx, t.id, { requestId: "tool:" + callId, kind, expectedRevision: t.revision });
      return { text: JSON.stringify({ task: line(task), command: command.status }) };
    }
    case "monitor_status": {
      const { items } = await taskChanges(tx);
      const monitors = items.filter(t => t.monitor);
      return { text: JSON.stringify({ monitors: monitors.slice(0, 20).map(t => ({ task: line(t), everyMinutes: t.monitor!.everyMinutes,
        paused: !!t.monitor!.paused, runs: t.monitor!.runs, lastOk: t.monitor!.lastOk ?? null, lastRunAt: t.monitor!.lastRunAt ?? null,
        nextAt: t.monitor!.nextAt ?? null })), total: monitors.length }) };
    }
    case "asset_health": {
      const summary = await getHealthSummary(tx);
      const audit = await listAudit(tx, { limit: 1 });
      const failed = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM monitor_tasks WHERE organization_id=$1 AND project_id=$2
        AND user_id=$3 AND status='FAILED' AND updated_at >= now() - interval '24 hours'`, [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId]);
      const view = buildHealthResponse(summary, audit, { failedTasks24h: failed.rows[0]?.n ?? 0 });
      return { text: JSON.stringify({ issues: view.issues.map(i => `${i.title}：${i.message}`), failedTasks24h: view.metrics.failedTasks24h }) };
    }
  }
  throw new ToolError("UNKNOWN_TOOL", "没有这个工具。");
}

/** Arguments a schema of this file allows: only the listed keys, task a short string. */
function checkArgs(def: ToolDef, args: unknown): Record<string, unknown> {
  if (!args || typeof args !== "object" || Array.isArray(args)) throw new ToolError("VALIDATION_ERROR", "arguments 必须是对象。");
  const a = args as Record<string, unknown>;
  const allowed = Object.keys((def.inputSchema.properties ?? {}) as object);
  const extra = Object.keys(a).filter(k => !allowed.includes(k));
  if (extra.length) throw new ToolError("VALIDATION_ERROR", "不支持的参数：" + extra.join(","));
  for (const k of (def.inputSchema.required ?? []) as string[]) if (a[k] === undefined) throw new ToolError("VALIDATION_ERROR", "缺少参数：" + k);
  if (a.task !== undefined && (typeof a.task !== "string" || !a.task.trim() || a.task.length > 64)) throw new ToolError("VALIDATION_ERROR", "task 要写任务编号，如 T-000001。");
  return a;
}

export interface CallOutcome { result: Result; outcome: "OK" | "FAILED" | "DENIED"; code?: string }

/**
 * One tools/call. The token row, the tool's work and its ledger row share one
 * transaction: a crash leaves neither the change nor the row, so nothing is
 * ever done without being recorded. A failure rolls back to a savepoint and is
 * then recorded as FAILED; a refusal as DENIED.
 */
export async function callTool(db: MonitorDatabase, token: string, name: unknown, args: unknown): Promise<CallOutcome | undefined> {
  const scope = tokenScope(token);
  if (!scope) return;
  return db.transaction(scope, async tx => {
    const row = (await tx.query<TokenRow & { revoked_at: Date | null; expired: boolean }>(`SELECT id,bot_id,server,role,origin,task_id,tools,revoked_at,
        coalesce(expires_at<=clock_timestamp(),false) AS expired FROM monitor_tool_tokens
      WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND token_sha256=$4`,
      [scope.organizationId, scope.projectId, scope.userId, sha(token)])).rows[0];
    if (!row) return undefined;
    const tool = typeof name === "string" ? name.slice(0, 64) : "";
    const callId = randomUUID();
    const started = Date.now();
    const record = (o: CallOutcome) => tx.query(`INSERT INTO monitor_tool_calls (id,organization_id,project_id,user_id,token_id,bot_id,role,task_id,tool,args,outcome,error_code,result_bytes,ms)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$14,$8,$9::jsonb,$10,$11,$12,$13)`,
      [callId, scope.organizationId, scope.projectId, scope.userId, row.id, row.bot_id, row.role, tool || "?",
        JSON.stringify(args && typeof args === "object" ? args : {}).slice(0, 4000), o.outcome, o.code ?? null,
        Buffer.byteLength(o.result.text), Date.now() - started, row.task_id]).then(() => o);
    const deny = (code: string, text: string) => record({ outcome: "DENIED", code, result: { text, isError: true } });
    if (row.revoked_at) return deny("TOKEN_REVOKED", "这个工具连接已收回，不能再用。");
    if (row.expired) return deny("TOKEN_EXPIRED", "这个工具连接已过期，不能再用。");
    const def = TOOLS.find(t => t.name === tool);
    if (!def || !def.roles.includes(row.role) || (row.tools && !row.tools.includes(def.name))) return deny("PERMISSION_DENIED", "你没有这个工具。");
    await tx.query("SAVEPOINT tool_call");
    try {
      const result = await run(tx, def.name, checkArgs(def, args), callId);
      await tx.query("RELEASE SAVEPOINT tool_call");
      return record({ outcome: "OK", result });
    } catch (e) {
      await tx.query("ROLLBACK TO SAVEPOINT tool_call");
      const code = e instanceof ToolError ? e.code : (e as { statusCode?: number })?.statusCode === 409 ? "CONFLICT" : "FAILED";
      const text = e instanceof ToolError || (e as { statusCode?: number })?.statusCode ? (e as Error).message : "工具执行失败。";
      return record({ outcome: "FAILED", code, result: { text: clip(text, 300), isError: true } });
    }
  });
}

/** The role a token has, for tools/list; undefined when it is not a live token. */
export async function tokenRole(db: MonitorDatabase, token: string): Promise<{ role: ToolRole; tools: string[] | null } | undefined> {
  const scope = tokenScope(token);
  if (!scope) return;
  return db.transaction(scope, async tx => (await tx.query<{ role: ToolRole; tools: string[] | null }>(`SELECT role,tools FROM monitor_tool_tokens
    WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND token_sha256=$4 AND revoked_at IS NULL
      AND (expires_at IS NULL OR expires_at>clock_timestamp())`,
    [scope.organizationId, scope.projectId, scope.userId, sha(token)])).rows[0]);
}

export const PROTOCOL_VERSION = "2025-06-18";
type Rpc = { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };

/** One JSON-RPC message of the MCP streamable-HTTP transport (JSON replies only, no event stream). */
export async function handleRpc(db: MonitorDatabase, token: string, message: Rpc): Promise<object | undefined> {
  const id = (typeof message.id === "string" && message.id.length <= 128) || Number.isSafeInteger(message.id) ? message.id as string | number : undefined;
  const reply = (result: object) => ({ jsonrpc: "2.0", id, result });
  const fail = (code: number, text: string) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message: text } });
  if (message.jsonrpc !== "2.0" || typeof message.method !== "string") return fail(-32600, "Invalid Request");
  if (id === undefined) return; // a notification: nothing to answer
  if (message.method === "tools/call") {
    // A revoked token still reaches callTool, which records the refusal in the ledger.
    const p = (message.params ?? {}) as { name?: unknown; arguments?: unknown };
    const out = await callTool(db, token, p.name, p.arguments ?? {});
    if (!out) return fail(-32001, "unauthorized");
    return reply({ content: [{ type: "text", text: out.result.text }], ...(out.result.isError ? { isError: true } : {}) });
  }
  const role = await tokenRole(db, token);
  if (!role) return fail(-32001, "unauthorized");
  switch (message.method) {
    case "initialize": {
      const asked = (message.params as { protocolVersion?: unknown } | undefined)?.protocolVersion;
      return reply({ protocolVersion: typeof asked === "string" && asked <= PROTOCOL_VERSION ? asked : PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } }, serverInfo: { name: "monitorbot", version: "1" } });
    }
    case "ping": return reply({});
    case "tools/list": return reply({ tools: visibleTools(role.role).filter(t => !role.tools || role.tools.includes(t.name)) });
  }
  return fail(-32601, "Method not found");
}
