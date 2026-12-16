// The owner's window onto what the Bots really did upstream: every message,
// tool call and confirmation-card result of the executor threads behind one
// MonitorBot session. The executor starts Kiro (and other engines) itself, so
// nothing outside MonitorBot lists these runs; this is the one entry.
//
// Read-only. A thread is shown only when it belongs to a Bot this member owns
// (their main Bot or one of their sub-Bots, see catalog()) and to the session
// asked about. Thread and message ids stay server-side: ids and cursors are opaque.
import { createHmac } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { AppConfig } from "../../config.ts";
import type { MonitorDatabase } from "../../monitor/store/database.ts";
import type { UpstreamEntry, UpstreamSession, UpstreamSessionList, UpstreamTranscript } from "../../../web/monitor/src/upstream-contract.ts";
import type { BotTask } from "../../../web/monitor/src/bot-task.ts";
import { enabled } from "./native-bots.ts";
import { EXECUTOR_RETRY, plainStartError } from "./native-run.ts";
import { catalog, modelLabel, read, type Task } from "./bot-tasks.ts";
import { errorBody, requestActor, storeScope } from "./shared.ts";
import { conclusion, key, stamp, stateOf, taskText, validId } from "./task-model.ts";

const TEXT_MAX = 20_000;
const IO_MAX = 6_000;
const PAGE = 100;

interface Message {
  id: string; at: number; kind: string; role: string; text?: string; sendId?: string; turnTerminal?: boolean; turnSucceeded?: boolean;
  tool?: { name?: string; ok?: boolean; input?: string; output?: string; clipped?: boolean; step?: { activity?: string; target?: string; detail?: string } };
  card?: { title?: string; subtitle?: string; requestType?: string; answered?: unknown; dismissed?: boolean; answeredBy?: { kind?: string } };
}

const cut = (s: unknown, max: number) => typeof s === "string" ? (s.length > max ? s.slice(0, max) + "…" : s) : undefined;

/** The executor's notes about the run itself, said plainly. */
const NOTES: Record<string, string> = {
  "Resuming after a restart": "重启后恢复执行",
  "stopped: You stopped this.": "已停止",
  "notice: Kiro answered after a slow start.": "Kiro 启动较慢，已恢复响应",
};

/** One upstream message as the owner reads it. Digests and internal bookkeeping lines are left out. */
export function upstreamEntry(m: Message): UpstreamEntry | undefined {
  if (!validId(m.id) || !stamp(m.at)) return;
  const base = { id: key(m.id), at: m.at };
  // The executor's own automatic retry of a failed start is not something MonitorBot sent.
  if (m.kind === "text" && m.role === "user" && typeof m.text === "string" && m.text.startsWith(EXECUTOR_RETRY))
    return { ...base, kind: "note", text: "本机助手服务自动重试了一次" };
  // P0-1: MonitorBot's own resend of the same message at the default thinking level.
  if (m.kind === "text" && m.role === "user" && typeof m.sendId === "string" && m.sendId.endsWith("-default"))
    return { ...base, kind: "note", text: "没设上思考强度，MonitorBot 用默认强度把这条消息重发了一次" };
  if (m.kind === "text" && m.role === "user" && typeof m.text === "string") return { ...base, kind: "sent", text: cut(m.text, TEXT_MAX)! };
  if (m.kind === "text" && m.role === "bot" && typeof m.text === "string") {
    // DeepSeek's raw tool-call markup is not a reply.
    const text = m.text.split("<｜DSML｜")[0]!.trim();
    if (!text) return;
    return { ...base, kind: "reply", text: cut(text, TEXT_MAX)!, final: m.turnTerminal === true, ...(m.turnSucceeded === false ? { failed: true } : {}) };
  }
  if (m.kind === "activity" && m.tool) {
    const name = typeof m.tool.name === "string" ? m.tool.name.slice(0, 200) : "";
    const note = NOTES[name];
    if (note) return { ...base, kind: "note", text: note };
    // The executor reports a failed turn start as an activity named "error: …".
    // Final review P1-2: said in plain Chinese (the executor writes English); an unknown error keeps its own words.
    if (name.startsWith("error: ")) return { ...base, kind: "note", text: "这一轮没能开始：" + plainStartError(name.slice(7, 200)) };
    const repeated = /^Same call repeated (\d{1,4})×/.exec(name);
    if (repeated) return { ...base, kind: "note", text: `同一操作重复了 ${repeated[1]} 次，可能卡住了` };
    const target = cut(m.tool.step?.detail || m.tool.step?.target, 500);
    const input = cut(m.tool.input, IO_MAX), output = cut(m.tool.output, IO_MAX);
    return { ...base, kind: "tool", name: name || "工具",
      ...(typeof m.tool.step?.activity === "string" ? { activity: m.tool.step.activity.slice(0, 40) } : {}),
      ...(target ? { target } : {}), ...(typeof m.tool.ok === "boolean" ? { ok: m.tool.ok } : {}),
      ...(input !== undefined ? { input } : {}), ...(output !== undefined ? { output } : {}),
      ...(m.tool.clipped === true || (m.tool.output?.length ?? 0) > IO_MAX || (m.tool.input?.length ?? 0) > IO_MAX ? { clipped: true } : {}) };
  }
  if (m.kind === "options" && m.card) {
    const c = m.card;
    const permission = c.requestType === "permission";
    // A permission card names its tool in the subtitle; another card (a schedule to confirm) in its title.
    const title = cut((permission ? c.subtitle || c.title : c.title || c.subtitle)?.split("\n")[0], 200) || "确认";
    const answer = c.answered === "allow" ? "allow" : c.answered === "deny" ? "deny" : c.answered !== undefined && c.answered !== null ? "allow"
      : c.dismissed ? "dismissed" : "open";
    // loopback: MonitorBot's server answered it (an automatic rule, or the owner's click in MonitorBot).
    const by = answer === "open" || answer === "dismissed" ? undefined : c.answeredBy?.kind === "loopback" ? "monitorbot" as const : "person" as const;
    return { ...base, kind: "card", title, permission, answer, ...(by ? { by } : {}) };
  }
  if (m.kind === "approval") return { ...base, kind: "card", title: "请求授权", permission: true, answer: "open" };
}

const startError = (m: Message | undefined) => m?.kind === "activity" && typeof m.tool?.name === "string" && m.tool.name.startsWith("error: ");
const executorRetry = (m: Message | undefined) => m?.kind === "text" && m.role === "user" && typeof m.text === "string" && m.text.startsWith(EXECUTOR_RETRY);

/**
 * A page of upstream messages (oldest first) as the owner reads it. Final verify P2-6: a start that failed and
 * that the executor's own retry got going is one note that says it started; only a retry that failed too
 * (or has not been answered yet) keeps "这一轮没能开始".
 */
export function upstreamEntries(messages: readonly Message[]): UpstreamEntry[] {
  const out: UpstreamEntry[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!, retry = messages[i + 1], after = messages[i + 2];
    if (startError(m) && executorRetry(retry) && after && !startError(after) && validId(m.id) && stamp(m.at)) {
      out.push({ id: key(m.id), at: m.at, kind: "note", text: "本机助手服务自动重试了一次，已开始。第一次是因为" + plainStartError(m.tool!.name!.slice(7, 200)) });
      i++;
      continue;
    }
    const e = upstreamEntry(m);
    if (e) out.push(e);
  }
  return out;
}

/** Final review P2-2: "第 2 版安排", "第 1 版重新安排（第 2 次）", "第 1 版返工判断". */
export const planRole = (p: { task_revision: number; purpose: string; round: number }) =>
  `第 ${p.task_revision} 版${p.purpose === "improve" ? "返工判断" : p.round ? `重新安排（第 ${p.round + 1} 次）` : "安排"}`;

type Catalog = Awaited<ReturnType<typeof catalog>>;
interface Thread { thread: string; role: string; title?: string }

export function registerUpstreamSessions(routes: FastifyInstance, config: AppConfig, db: MonitorDatabase) {
  const path = "/api/monitor/chats/upstream";
  const owner = "organization_id=$1 AND project_id=$2 AND user_id=$3";
  const uuid = { type: "string", format: "uuid" };

  /** The threads behind a chat (its own) or a task (planning, trials, work), oldest first. */
  async function threadsOf(actor: ReturnType<typeof requestActor>, q: { chat?: string | undefined; task?: string | undefined }): Promise<Thread[] | undefined> {
    return db.transaction(storeScope(actor), async tx => {
      const keys = [actor.organizationId, actor.projectId, actor.userId];
      let task = q.task;
      const out: Thread[] = [];
      if (q.chat) {
        const c = (await tx.query<{ thread_id: string | null; task_id: string | null; kind: string | null }>(
          `SELECT thread_id,task_id,kind FROM monitor_chats WHERE ${owner} AND id=$4`, [...keys, q.chat])).rows[0];
        if (!c) return;
        if (c.task_id) task = c.task_id;
        else if (c.thread_id) out.push({ thread: c.thread_id, role: c.kind === "main" ? "主会话" : "对话" });
      }
      if (task) {
        const t = (await tx.query<{ thread_id: string | null; title: string }>(`SELECT thread_id,title FROM monitor_tasks WHERE ${owner} AND id=$4`, [...keys, task])).rows[0];
        if (!t) return q.chat ? out : undefined;
        // Final review P2-2: each plan says which revision (and redesign round) it was for, under the task's title,
        // so two plans never look the same (their upstream title is the prompt's first line).
        const plans = await tx.query<{ thread_id: string; task_revision: number; purpose: string; round: number }>(`SELECT thread_id,task_revision,purpose,round
          FROM monitor_task_plans WHERE ${owner} AND task_id=$4 AND thread_id IS NOT NULL ORDER BY created_at,seq`, [...keys, task]);
        for (const p of plans.rows) out.push({ thread: p.thread_id, title: t.title, role: planRole(p) });
        const runs = await tx.query<{ thread_id: string; kind: string }>(`SELECT thread_id,kind FROM monitor_managed_bot_runs WHERE ${owner}
          AND task_id=$4 AND thread_id IS NOT NULL ORDER BY started_at`, [...keys, task]);
        // Final verify P2-2: trials and work are named by the task too (their upstream title is the prompt's start).
        for (const r of runs.rows) out.push({ thread: r.thread_id, title: t.title, role: r.kind === "task" ? "执行" : "试跑" });
        if (t.thread_id) out.push({ thread: t.thread_id, title: t.title, role: "执行" });
      }
      const seen = new Set<string>();
      return out.filter(t => validId(t.thread) && !seen.has(t.thread) && !!seen.add(t.thread));
    });
  }
  const view = (c: Catalog, thread: string, role: string, title?: string): UpstreamSession | undefined => {
    const s = c.allowed.get(thread);
    if (!s) return;
    const model = c.models.get(thread);
    return { id: s.task.id, bot: s.task.bot, role, title: (title && taskText(title)) || s.task.title, ...(model ? { model } : {}), live: c.busy.has(thread), updatedAt: s.task.updatedAt };
  };

  routes.get<{ Querystring: { chat?: string; task?: string } }>(path, { schema: { querystring: { type: "object", additionalProperties: false,
    properties: { chat: uuid, task: uuid } } } }, async (request, reply) => {
    const actor = requestActor(request);
    reply.header("Cache-Control", "no-store");
    const { chat, task } = request.query;
    if (!chat === !task) return reply.code(400).send(errorBody("BAD_REQUEST", "请指定一个会话"));
    if (!enabled(config, actor)) return { items: [], missing: 0, warning: "暂未连接本机助手服务" } satisfies UpstreamSessionList;
    const threads = await threadsOf(actor, { chat, task });
    if (!threads) return reply.code(404).send(errorBody("NOT_FOUND", "会话不存在或不可见"));
    let c: Catalog;
    try { c = await catalog(config, db, actor); }
    catch { return reply.code(502).send(errorBody("UPSTREAM_UNAVAILABLE", "本机助手服务连不上，暂时读不到上游会话")); }
    remember(actor, c);
    const items = threads.flatMap(t => view(c, t.thread, t.role, t.title) ?? []);
    const missing = threads.length - items.length;
    return { items, missing, ...(c.partial ? { warning: "部分记录暂时读不到，请稍后刷新" } : {}) } satisfies UpstreamSessionList;
  });

  // Opaque continuation cursors, bound to the member and the session (as bot-tasks does).
  const pages = new Map<string, { scope: string; before: string }>();
  // Final review P2-4: where each listed session lives, so a transcript (read every 4 s while it runs) checks
  // only its own Bot's thread list instead of every Bot's. A miss (a restart, never listed) reads the full catalog.
  const known = new Map<string, { member: string; botId: string; thread: string; bot: string }>();
  const memberOf = (actor: ReturnType<typeof requestActor>) => key(actor.organizationId, actor.projectId, actor.userId);
  const remember = (actor: ReturnType<typeof requestActor>, c: Catalog) => {
    for (const s of c.allowed.values()) {
      if (known.size >= 4096) known.delete(known.keys().next().value!);
      known.set(s.task.id, { member: memberOf(actor), botId: s.botId, thread: s.thread, bot: s.task.bot });
    }
  };
  /** One Bot's read, shaped as a catalog holding just this thread; undefined when it is not there any more. */
  async function single(actor: ReturnType<typeof requestActor>, id: string): Promise<Catalog | undefined> {
    const at = known.get(id);
    if (!at || at.member !== memberOf(actor) || !validId(at.botId)) return;
    const { bot } = await read<{ bot: { id: string; tasks: Task[] } }>(config.localTaskOrigin!, "/bots/" + at.botId + "?messages=0");
    const t = bot.id === at.botId ? bot.tasks.find(x => x.threadId === at.thread) : undefined;
    if (!t || !stamp(t.createdAt) || !stamp(t.updatedAt) || key(at.botId, t.threadId) !== id) return;
    const state = stateOf(t.busy && (!t.activity || t.activity === "idle") ? "working" : t.activity);
    const task: BotTask = { id, bot: at.bot, title: taskText(t.title) || "任务记录", state, summary: conclusion(state), kind: "线程", createdAt: t.createdAt, updatedAt: t.updatedAt };
    return { allowed: new Map([[t.threadId, { botId: at.botId, task, thread: t.threadId }]]), partial: false, bots: new Map([[at.botId, at.bot]]),
      origin: config.localTaskOrigin!, models: new Map(t.modelSelection?.model ? [[t.threadId, modelLabel(t.modelSelection)]] : []),
      busy: new Set(t.busy ? [t.threadId] : []) };
  }
  routes.get<{ Params: { id: string }; Querystring: { before?: string } }>(path + "/:id", { schema: {
    params: { type: "object", required: ["id"], additionalProperties: false, properties: { id: { type: "string", pattern: "^[a-f0-9]{32}$" } } },
    querystring: { type: "object", additionalProperties: false, properties: { before: { type: "string", pattern: "^[a-f0-9]{64}$" } } } } },
  async (request, reply) => {
    const actor = requestActor(request);
    reply.header("Cache-Control", "no-store");
    const missing = () => reply.code(404).send(errorBody("NOT_FOUND", "上游会话不存在或不可见"));
    if (!enabled(config, actor)) return missing();
    let c: Catalog;
    try {
      c = await single(actor, request.params.id).catch(() => undefined) ?? await catalog(config, db, actor);
      remember(actor, c);
    } catch { return reply.code(502).send(errorBody("UPSTREAM_UNAVAILABLE", "本机助手服务连不上，暂时读不到上游会话")); }
    const source = [...c.allowed.values()].find(s => s.task.id === request.params.id);
    if (!source) return c.partial ? reply.code(502).send(errorBody("UPSTREAM_UNAVAILABLE", "暂时读不到这个上游会话，请重试")) : missing();
    const scope = key(actor.organizationId, actor.projectId, actor.userId, source.task.id);
    const earlier = request.query.before ? pages.get(request.query.before) : undefined;
    if (request.query.before && earlier?.scope !== scope) return reply.code(400).send(errorBody("BAD_REQUEST", "记录位置已失效，请刷新"));
    let page: { messages: Message[]; hasMore?: boolean };
    try {
      const response = await fetch(c.origin + "/api/threads/" + source.thread + "/messages?limit=" + PAGE + (earlier ? "&before=" + earlier.before : ""), {
        headers: { Origin: c.origin }, signal: AbortSignal.timeout(6000), redirect: "error", credentials: "omit" });
      if (!response.ok) throw Error("read failed");
      page = await response.json() as typeof page;
    } catch { return reply.code(502).send(errorBody("UPSTREAM_UNAVAILABLE", "暂时读不到这个上游会话，请重试")); }
    const messages = (Array.isArray(page.messages) ? page.messages : []).filter(m => validId(m?.id) && stamp(m?.at)).sort((a, b) => a.at - b.at);
    let before: string | undefined;
    const first = messages[0];
    if (page.hasMore && first) {
      before = createHmac("sha256", config.sessionSecret).update(key(scope, first.id)).digest("hex");
      if (pages.size >= 2048) pages.delete(pages.keys().next().value!);
      pages.set(before, { scope, before: first.id });
    }
    const role = "上游会话";
    const session = view(c, source.thread, role)!;
    return { session, entries: upstreamEntries(messages), ...(before ? { before } : {}) } satisfies UpstreamTranscript;
  });
}
