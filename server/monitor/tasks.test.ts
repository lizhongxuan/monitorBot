import { backfillMainQueries, delegateMainTurn, syncMainQuery } from "./main-queries.ts";
import { randomUUID } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AppConfig } from "../config.ts";
import { createMonitorApp } from "../main.ts";
import { seedLocalFixture } from "./seed.ts";
import { isDisposableTestDatabaseUrl } from "./test-database.ts";
import { MonitorDatabase } from "./store/database.ts";
import { applyMigrations } from "./store/migrations.ts";
import { claimJobs, completeJob, enqueueJob } from "./store/repositories.ts";
import type { StoredJob } from "./store/types.ts";
import { forgetInFlightSend, processTaskJob, reconcileInterruptedTaskDispatches, SUBMIT_STALE_MS, writeBack } from "./task-runner.ts";
import { generateTaskResultReminders, listReminders } from "./local-reminders.ts";
import { readChoice } from "../routes/monitor/turn-decision.ts";
import { conversationTasks, planWork } from "../routes/monitor/assistant-actions.ts";
import { deliveryFile, readDelivery } from "./task-files.ts";
import { deliveredFiles, stageInputs, type DeliveredFile, type TaskInput } from "./task-inputs.ts";
import { requestDigest } from "../routes/monitor/shared.ts";
import { activeTargets, beginRouting, finishRouting as routeTurn, restoreLookup } from "../routes/monitor/review-fixture.ts";

// The routed turn with learning on (AppConfig.learning as loadConfig sets it by default); root: release's workspace root.
type Route = Parameters<typeof routeTurn>;
const finishRouting = (tx: Route[0], actor: Route[1], origin: Route[2], id: Route[3], choice: Route[4], root?: string) =>
  routeTurn(tx, actor, origin, id, choice, true, root);
import { acceptTask, commandTask, getTask, ensureMainSession, createMainBotSession, mainBotId, MAX_SPEC, parseSendId, revisedSpec, SEND_ID, sendIdOf, TASK_CHECK, TASK_CHECK_LOOP_KINDS, TASK_JOB_KINDS, TASK_LOOP_KINDS, TASK_WATCH_LOOP_KINDS, taskTitle } from "./tasks.ts";
import {
  ALWAYS_CONFIRM, answerConfirmation, authorizationContext, ensureTaskGrant, existingAccessOnly, consumeActionConfirmation, consumeConfirmation, decide, requestActionConfirmation, requestConfirmation,
} from "./authorization.ts";
import { runJobLoop, withLeaseHeartbeat } from "../worker.ts";
import type { ChatDetail } from "../../web/monitor/src/chat-contract.ts";
import { childRequestId } from "./dispatch-keys.ts";
import { REVISE_TOO_LONG, TASK_STATUSES, type AcceptTaskResult, type SessionList, type SessionView, type TaskChanges, type TaskView } from "../../web/monitor/src/task-contract.ts";

const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const ORG = "00000000-0000-4000-8000-000000000001";
const PROJECT = "00000000-0000-4000-8000-000000000101";
const USER = "fixture-super-admin";
const user = { organizationId: ORG, projectId: PROJECT, userId: USER };
const worker = { organizationId: ORG, projectId: PROJECT, userId: "system:monitor-worker" };
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

const taskKeys = ["id", "receipt", "title", "status", "acceptance", "revision", "attempt", "owner", "sessionId",
  "parentSessionId", "dependsOn", "summary", "request", "createdAt", "updatedAt", "progressAt", "work"].sort();
function expectTaskShape(task: TaskView) {
  expect(Object.keys(task).sort()).toEqual(taskKeys);
  expect(new Date(task.progressAt!).toISOString()).toEqual(task.progressAt);
  expect(TASK_STATUSES).toContain(task.status);
  expect(task.receipt).toMatch(/^T-\d{6,}$/);
}

// A local stand-in for OpenMausBot: it records every send by sendId, can hold
// or drop a response, queue over the thread limit, and stop one thread on interrupt.
type Line = { id: string; at: number; role: string; kind: string; sendId?: string; text?: string; turnId?: string; parentId?: string; card?: object;
  requestMessageId?: string; turnTerminal?: boolean; turnSucceeded?: boolean; tool?: object };
interface Thread { id: string; state: string; lines: Line[]; sendIds: Set<string> }
function fakeOpenMausBot() {
  const threads = new Map<string, Thread>();
  const byTaskSend = new Map<string, string>();
  const sends: { sendId: string; threadId: string; text: string }[] = [];
  const interrupts: string[] = [];
  const interruptBodies: { threadId: string; turnId?: string }[] = [];
  const responds: { requestId: string; behavior: string }[] = [];
  // What OpenMausBot shows after an interrupt: the job idles and the thread gets a "stopped:" activity line.
  const stop = (threadId: string) => {
    const t = threads.get(threadId);
    if (!t) return;
    t.state = "idle";
    t.lines.push({ id: "s" + (++n), at: Date.now(), role: "bot", kind: "activity", tool: { name: "stopped: You stopped this." } });
  };
  const unexpected: string[] = [];
  const held: ServerResponse[] = [];
  // reject: answer a send with 502 without keeping it; rejectAfterStore: keep it, then 502 (a reply lost after a timeout).
  // gate: a send lands only once the test opens it (no timing window, review P2-7).
  // failThreads: refuse this many new threads (after the send boundary, before anything is sent).
  const opt = { hold: false, drop: false, queue: false, interruptStops: true, unavailable: new Set<string>(), reject: 0, rejectAfterStore: false, slowMs: 0,
    gate: undefined as Promise<void> | undefined, failThreads: 0 };
  let n = 0;
  const bot = { id: "dev", name: "开发助手", approvalMode: "ask", browser: true, browserProfile: "guest",
    modelSelection: { instanceId: "local", model: "demo" } };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://x");
    const path = url.pathname.replace(/^\/api\//, "");
    let body = "";
    for await (const c of req) body += c;
    const input = body ? JSON.parse(body) : {};
    const json = (v: unknown, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(v)); };
    const thread = (id: string) => threads.get(id);
    if (req.method === "GET" && path === "events") return json({}, 404); // No streaming feed on this executor.
    if (req.method === "GET" && path === "bots/dev" && url.searchParams.get("messages") === "0") {
      const tasks = [...threads.values()].filter(t => !opt.unavailable.has(t.id)).map(t => ({ threadId: t.id, busy: t.state === "running" }));
      return json({ bot: { ...bot, busy: tasks.some(t => t.busy), tasks } });
    }
    // OpenMausBot's own rule (send-idempotency.ts): anything else is 400.
    if (req.method === "POST" && ["bots/dev/tasks", "bots/dev/messages"].includes(path) && !/^[A-Za-z0-9_-]{16,80}$/.test(input.sendId ?? "")) {
      unexpected.push("bad sendId " + input.sendId);
      return json({ error: "sendId must be a client-generated id" }, 400);
    }
    if (req.method === "POST" && path === "bots/dev/tasks") {
      if (opt.failThreads > 0) { opt.failThreads--; return json({ error: "cannot start a thread now" }, 500); }
      const existing = byTaskSend.get(input.sendId);
      const id = existing ?? "th" + (++n);
      if (!existing) { threads.set(id, { id, state: "idle", lines: [], sendIds: new Set() }); byTaskSend.set(input.sendId, id); }
      return json({ task: { threadId: id } });
    }
    let m = /^threads\/([\w-]+)\/job$/.exec(path);
    if (req.method === "GET" && m && !url.search) return json({ now: Date.now() - 5 });
    if (req.method === "GET" && m) {
      const t = thread(m[1]!)!;
      return json({ threadId: t.id, state: t.state, nodes: [], roots: [], conversation: { busy: t.state === "running" } });
    }
    m = /^threads\/([\w-]+)\/messages$/.exec(path);
    if (req.method === "GET" && m) return json({ messages: thread(m[1]!)!.lines, hasMore: false });
    if (req.method === "POST" && path === "bots/dev/messages") {
      // A slow executor: the message only lands after slowMs (R6 P1-1).
      if (opt.slowMs) await sleep(opt.slowMs);
      if (opt.gate) await opt.gate;
      if (opt.drop) { held.push(res); return; }
      if (opt.reject > 0) { opt.reject--; return json({ error: "upstream refused" }, 502); }
      const t = thread(input.threadId)!;
      const line = { id: "u" + (++n), at: Date.now(), role: "user", kind: "text", sendId: input.sendId, text: input.text };
      if (!t.sendIds.has(input.sendId)) {
        t.sendIds.add(input.sendId);
        sends.push({ sendId: input.sendId, threadId: t.id, text: input.text });
        t.lines.push(line);
        // A started turn shows a first Bot step carrying its turnId; a queued one shows nothing yet.
        if (!opt.queue) t.lines.push({ id: "b" + (++n), at: Date.now(), role: "bot", kind: "activity", requestMessageId: line.id,
          turnId: "turn-" + n, tool: { name: "think", ok: true, input: "{}" } });
        t.state = "running";
      }
      if (opt.hold) { held.push(res); return; }
      if (opt.rejectAfterStore) return json({ error: "gateway timeout" }, 502);
      return json({ threadId: t.id, message: line, ...(opt.queue ? { queued: true } : {}) }, 202);
    }
    if(path.startsWith("bots/dev/requests/")){
      const send=path.split("/")[3]!;
      const t=thread(input.threadId??url.searchParams.get("threadId")!)!;
      const user=t.lines.findLast(l=>l.sendId===send);
      const turn=t.lines.findLast(l=>l.requestMessageId===user?.id && l.turnId)?.turnId??null;
      if(!user || t.lines.findLast(l=>l.role==="user")!==user)return json({},409);
      if(req.method==="GET")return json({messageId:user.id,phase:t.state==="completed"?"settled":"working",
        activeTurnId:turn,executionId:"exec",activeLeafId:t.lines.at(-1)!.id});
      if(input.messageId!==user.id || input.expectedTurnId!==turn || input.expectedActiveLeafId!==t.lines.at(-1)!.id)return json({},409);
      interrupts.push(t.id);
      interruptBodies.push({threadId:t.id,...(turn?{turnId:turn}:{})});
      if(!opt.interruptStops)return json({},503);
      stop(t.id);
      return json({ok:true,outcome:"stopped"});
    }
    if (req.method === "POST" && path === "bots/dev/interrupt") {
      interrupts.push(input.threadId);
      interruptBodies.push(input);
      if (opt.interruptStops) stop(input.threadId);
      return json({ ok: true });
    }
    m = /^threads\/([\w-]+)\/respond$/.exec(path);
    if (req.method === "POST" && m) {
      responds.push(input);
      const t = thread(m[1]!)!;
      const card = t.lines.findLast(l => l.kind === "options") as Line & { card: { answered?: string } };
      if (input.requestId === "stale-review") {
        Object.assign(card.card, { answered: "unavailable", dismissed: true });
        return json({ ok: true, outcome: "unavailable" });
      }
      card.card.answered = input.behavior;
      t.state = "running";
      return json({ ok: true, outcome: input.behavior === "allow" ? "allowed-once" : "rejected" });
    }
    unexpected.push(req.method + " " + path);
    json({ error: "unexpected" }, 404);
  });
  const lastUser = (t: Thread) => t.lines.findLast(l => l.role === "user")!;

  return {
    server, threads, sends, interrupts, interruptBodies, responds, unexpected, opt, stop,
    // A live permission card for a shell command on this thread's current send.
    ask(threadId: string, requestId: string, tool = "shell", input = "npm test") {
      const t = threads.get(threadId)!;
      const user = lastUser(t);
      const parent = { id: "p" + (++n), at: Date.now(), role: "bot", kind: "activity", requestMessageId: user.id, tool: { name: tool, input } };
      t.lines.push(parent, { id: "o" + (++n), at: Date.now() + 1, role: "bot", kind: "options", requestMessageId: user.id, parentId: parent.id,
        card: { requestType: "permission", requestId, tool, subtitle: input } } as Line);
      t.state = "needs-input";
    },
    release: () => { for (const r of held.splice(0)) r.destroy(); },
    finish(threadId: string, text = "完成") {
      const t = threads.get(threadId)!;
      t.state = "completed";
      t.lines.push({ id: "r" + (++n), at: Date.now(), role: "bot", kind: "text", requestMessageId: lastUser(t).id,
        turnTerminal: true, turnSucceeded: true, text });
    },
    activity(threadId: string) {
      const t = threads.get(threadId)!;
      t.lines.push({ id: "a" + (++n), at: Date.now(), role: "bot", kind: "activity", requestMessageId: lastUser(t).id,
        tool: { name: "shell", ok: true, input: "{}" } });
    },
  };
}

describe.skipIf(!isDisposableTestDatabaseUrl(databaseUrl))("personal-assistant tasks and sessions (PA-01)", () => {
  const schema = "pa01_test_" + randomUUID().replaceAll("-", "");
  const pool = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + schema });
  const database = new MonitorDatabase(pool);
  const fake = fakeOpenMausBot();
  let origin = "";
  let app: Awaited<ReturnType<typeof createMonitorApp>>;
  let headers: Record<string, string>;
  // PA-02b tests set a real temporary workspace root; the others run without one.
  let workspaceRoot: string | undefined;
  // Tasks earlier tests leave RUNNING would fill the default local limit; the R5 limit test sets its own.
  let taskMaxRunning = 1000;
  const deps = () => ({ database, config: { localTaskOrigin: origin, taskMaxRunning, ...(workspaceRoot ? { workspaceRoot } : {}) }, pauseConfirmMs: 400 });

  async function login(identityId: string) {
    const res = await app.inject({ method: "POST", url: "/api/monitor/fixture-login", payload: { identityId } });
    return { cookie: String(res.headers["set-cookie"]).split(";")[0]!, "x-csrf-token": res.json().csrfToken as string };
  }
  const api = (method: "GET" | "POST" | "PATCH", url: string, payload?: object, auth = headers) =>
    app.inject({ method, url: "/api/monitor" + url, headers: auth, ...(payload ? { payload } : {}) });
  const accept = async (message: string, extra: object = {}) =>
    (await api("POST", "/tasks", { requestId: randomUUID(), message, ...extra })).json<AcceptTaskResult>().task;
  const task = async (id: string) => (await api("GET", "/tasks/" + id)).json<TaskView>();
  const command = (t: TaskView, kind: string, extra: object = {}) =>
    api("POST", "/tasks/" + t.id + "/commands", { requestId: randomUUID(), kind, expectedRevision: t.revision, ...extra });
  const row = async (id: string) => (await database.transaction(user, tx => tx.query(
    "SELECT thread_id,holder_seq,attempt,native_run FROM monitor_tasks WHERE id=$1", [id]))).rows[0]!;

  /** Make every queued task job due once and run it, like one pass of the task loop. */
  async function tick(max = 30) {
    await database.transaction(worker, tx => tx.query("UPDATE jobs SET available_at=now() WHERE status='QUEUED' AND kind=ANY($1)", [[...TASK_JOB_KINDS]]));
    for (let i = 0; i < max; i++) {
      const [job] = await database.transaction(worker, tx => claimJobs(tx, { workerId: "test", limit: 1, leaseMs: 30_000, kinds: [...TASK_JOB_KINDS] }));
      if (!job) return;
      await processTaskJob(deps(), worker, job);
    }
  }

  beforeAll(async () => {
    await pool.query("CREATE SCHEMA " + schema);
    await applyMigrations(pool);
    await seedLocalFixture(pool);
    fake.server.listen(0, "127.0.0.1");
    await once(fake.server, "listening");
    const addr = fake.server.address();
    if (!addr || typeof addr === "string") throw new Error("no fake upstream");
    origin = "http://127.0.0.1:" + addr.port;
    const config: AppConfig = {
      nodeEnv: "test", host: "127.0.0.1", port: 4170, databaseUrl: databaseUrl!, localFixtureAuth: true,
      sessionSecret: "pa01-test-only-session-secret-1234567890123456789",
      botApiRateLimit: 100, botApiRateWindowMs: 60_000, localTaskOrigin: origin,
    };
    app = await createMonitorApp({ database, webRoot: "/nonexistent", config });
    headers = await login(USER);
    await database.transaction(user, tx => tx.query(`INSERT INTO monitor_native_bots(organization_id,project_id,user_id,origin,bot_id,profile)
      VALUES ($1,$2,$3,$4,'dev',$5)`, [ORG, PROJECT, USER, origin, JSON.stringify({ id: "dev", name: "开发助手", instanceId: "local", model: "demo", intensity: "" })]));
  }, 30_000);

  afterAll(async () => {
    fake.release();
    if (app) await app.close();
    fake.server.close();
    try { await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE"); } finally { await database.close(); }
  });

  it("migrates legacy chats to read-only sub sessions without losing any", async () => {
    const legacy = "pa01_mig_" + randomUUID().replaceAll("-", "");
    const dir = await mkdtemp(join(tmpdir(), "pa01-mig-"));
    const source = resolve(import.meta.dirname, "../../migrations");
    for (const f of (await readdir(source)).filter(f => f < "023")) await cp(join(source, f), join(dir, f));
    const p = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + legacy });
    try {
      await p.query("CREATE SCHEMA " + legacy);
      await applyMigrations(p, dir);
      await seedLocalFixture(p);
      const db = new MonitorDatabase(p);
      const ids = [randomUUID(), randomUUID(), randomUUID()];
      await db.transaction({ ...user, userId: "fixture-admin" }, async tx => {
        for (const id of ids) {
          await tx.query(`INSERT INTO monitor_chats(organization_id,project_id,user_id,id,title,updated_at) VALUES ($1,$2,'fixture-admin',$3,'旧对话',now())`, [ORG, PROJECT, id]);
          await tx.query(`INSERT INTO monitor_chat_turns(organization_id,project_id,user_id,chat_id,id,request_id,request_digest,message,status,created_at)
            VALUES ($1,$2,'fixture-admin',$3,$4,$5,'d','你好','READY',now()-interval '1 day')`, [ORG, PROJECT, id, randomUUID(), randomUUID()]);
        }
      });
      expect((await applyMigrations(p)).applied).toContain("023_personal_tasks.sql");
      const after = await db.transaction({ ...user, userId: "fixture-admin" }, tx => tx.query<{ kind: string; old: boolean }>(
        "SELECT kind, created_at < now()-interval '23 hours' AS old FROM monitor_chats"));
      expect(after.rows).toHaveLength(3);
      expect(after.rows.every(r => r.kind === "sub" && r.old)).toBe(true);
    } finally {
      await p.query("DROP SCHEMA IF EXISTS " + legacy + " CASCADE");
      await p.end();
      await rm(dir, { recursive: true, force: true });
    }
    // Rereview P2-N10: it runs every migration twice over on a fresh schema (about 0.3 s alone). Next to the launcher's
    // process tests in a full run that took over the 5 s default, so it has its own limit: a wait, not a sleep.
  }, 60_000);

  it("creates exactly one main session under concurrency and names it after the assistant", async () => {
    const created = await Promise.all(Array.from({ length: 5 }, () => api("POST", "/sessions/main", {})));
    const ids = new Set(created.map(r => r.json().id));
    expect(ids.size).toBe(1);
    const count = await database.transaction(user, tx => tx.query("SELECT count(*)::int AS n FROM monitor_chats WHERE kind='main'"));
    expect(count.rows[0]!.n).toBe(1);
    expect((await api("GET", "/assistant")).json()).toEqual({ name: "moni" });
    for (const bad of ["", "   ", "a\u0007b", "a\u200bb", "x".repeat(33)]) expect((await api("PATCH", "/assistant", { name: bad })).statusCode).toBe(400);
    expect((await api("PATCH", "/assistant", { name: "ＡＢ" })).json()).toEqual({ name: "AB" });
    expect((await api("PATCH", "/assistant", { name: "  小莫  " })).json()).toEqual({ name: "小莫" });
    // The server-side self-introduction in the main session speaks with the stored name.
    const inMain = (await api("POST", "/chats/messages", { requestId: "intro-" + randomUUID(), chatId: [...ids][0], message: "你是谁？" })).json<ChatDetail>();
    expect(inMain.messages.at(-1)?.content).toMatch(/^我是 小莫，你的个人助理。/);
    const sessions = (await api("GET", "/sessions")).json<SessionList>();
    expect(sessions.main).toMatchObject({ id: [...ids][0], kind: "main", owner: { kind: "main", name: "小莫" } });
    expect(sessions.items.every(s => s.kind === "sub")).toBe(true);
    const audit = await database.transaction(user, tx => tx.query("SELECT count(*)::int AS n FROM audit_log WHERE action='assistant.rename'"));
    expect(audit.rows[0]!.n).toBe(2);
    await api("PATCH", "/assistant", { name: "moni" });
  });

  it("2026-12-17 left 「+」: a new session with the main Bot joins the sub list only; the main session is untouched", async () => {
    const main = (await api("POST", "/sessions/main", {})).json<SessionView>().id;
    const state = async () => (await database.transaction(user, tx => tx.query<{ turns: number; tasks: number; pin: string; updated: Date }>(
      `SELECT (SELECT count(*)::int FROM monitor_chat_turns WHERE chat_id=$1) AS turns, (SELECT count(*)::int FROM monitor_tasks) AS tasks,
        (SELECT chat_id FROM monitor_chat_pins WHERE ended_at IS NULL) AS pin, (SELECT updated_at FROM monitor_chats WHERE id=$1) AS updated`, [main]))).rows[0]!;
    const before = await state();
    const requestId = "plus-" + randomUUID();
    // A double click or a retried request is one session.
    const made = await Promise.all([1, 2].map(() => api("POST", "/sessions", { requestId })));
    expect(made.map(r => r.statusCode)).toEqual([200, 200]);
    const s = made[0]!.json<SessionView>();
    expect(made[1]!.json<SessionView>().id).toBe(s.id);
    expect(s).toMatchObject({ kind: "sub", title: "新会话", taskId: null, direct: true, owner: { kind: "main", name: "moni" } });
    expect((await api("GET", "/sessions")).json<SessionList>().items.find(i => i.id === s.id)).toMatchObject({ direct: true });
    expect((await api("POST", "/sessions", { requestId, botId: "dev" })).statusCode).toBe(400);
    expect((await api("POST", "/sessions", {})).statusCode).toBe(400);
    // Member isolation: another member neither sees nor reuses it.
    const other = await login("fixture-admin");
    expect((await api("GET", "/chats/" + s.id, undefined, other)).statusCode).toBe(404);
    expect((await api("GET", "/sessions", undefined, other)).json<SessionList>().items.some(i => i.id === s.id)).toBe(false);
    // Talking in it: answered there, named by the first message, no task and nothing in the main session.
    const reply = (await api("POST", "/chats/messages", { requestId: "plus-msg-" + randomUUID(), chatId: s.id, message: "你是谁？" })).json<ChatDetail>();
    expect(reply.id).toBe(s.id);
    expect(reply.messages.at(-1)?.content).toMatch(/^我是 moni/);
    const listed = (await api("GET", "/sessions")).json<SessionList>();
    expect(listed.items.find(i => i.id === s.id)).toMatchObject({ title: "你是谁？", direct: true });
    expect(listed.main?.id).toBe(main);
    expect(await state()).toEqual(before);
    // A later message keeps the name.
    await api("POST", "/chats/messages", { requestId: "plus-msg-" + randomUUID(), chatId: s.id, message: "你是谁" });
    expect((await api("GET", "/sessions")).json<SessionList>().items.find(i => i.id === s.id)?.title).toBe("你是谁？");
  });

  it("B1: task sendIds match OpenMausBot's ^[A-Za-z0-9_-]{16,80}$, are stable per revision and attempt, and map back", async () => {
    const id = randomUUID();
    const sendId = sendIdOf({ taskId: id, revision: 12, attempt: 3 });
    expect(sendId).toMatch(SEND_ID);
    expect(sendIdOf({ taskId: id, revision: 12, attempt: 3 })).toBe(sendId);
    expect(sendIdOf({ taskId: id, revision: 12, attempt: 4 })).not.toBe(sendId);
    expect(parseSendId(sendId)).toEqual({ taskId: id, revision: 12, attempt: 3 });
    expect(sendIdOf({ taskId: id, revision: 2_147_483_647, attempt: 2_147_483_647 })).toMatch(SEND_ID);
    for (const bad of [id + ":1:1", "x_r1_a1", id + "_r0_a1", id + "_r1_a1_x"]) expect(parseSendId(bad)).toBeUndefined();
    // End to end through the dispatcher: the fake upstream refuses any other format with 400, like OpenMausBot.
    const t = await accept("B1 回归：派得出去");
    await tick();
    expect(await task(t.id)).toMatchObject({ status: "RUNNING" });
    expect(fake.sends.find(s => s.sendId === sendIdOf({ taskId: t.id, revision: 1, attempt: 1 }))).toBeTruthy();
    expect(fake.unexpected.filter(u => u.startsWith("bad sendId"))).toEqual([]);
    fake.finish((await row(t.id)).thread_id);
    await tick();
  });

  it("accepts tasks idempotently, one row per requestId under concurrency, never an executor named by the user", async () => {
    const requestId = "accept-" + randomUUID();
    const body = { requestId, message: "做订单导出 S1" };
    const results = await Promise.all(Array.from({ length: 5 }, () => api("POST", "/tasks", body)));
    expect(results.map(r => r.statusCode)).toEqual([200, 200, 200, 200, 200]);
    const ids = new Set(results.map(r => r.json<AcceptTaskResult>().task.id));
    expect(ids.size).toBe(1);
    expect(results.filter(r => !r.json<AcceptTaskResult>().replayed)).toHaveLength(1);
    const first = results[0]!.json<AcceptTaskResult>().task;
    expectTaskShape(first);
    expect(first).toMatchObject({ status: "QUEUED", acceptance: "NONE", revision: 1, attempt: 0, owner: { kind: "main", name: "moni" } });
    expect(first.sessionId).toBeNull();
    expect((await api("POST", "/tasks", { ...body, message: "别的内容" })).statusCode).toBe(409);
    const rows = await database.transaction(user, tx => tx.query("SELECT count(*)::int AS n FROM monitor_tasks WHERE request_id=$1", [requestId]));
    expect(rows.rows[0]!.n).toBe(1);
    for (const key of ["nativeBot", "botId", "thread", "threadId"])
      expect((await api("POST", "/tasks", { requestId: randomUUID(), message: "x", [key]: "dev" })).statusCode).toBe(400);
    expect((await api("POST", "/tasks", { requestId: randomUUID(), message: "x", dependsOn: [randomUUID()] })).statusCode).toBe(400);
    const other = await login("fixture-admin");
    expect((await api("GET", "/tasks/" + first.id, undefined, other)).statusCode).toBe(404);
    expect((await api("GET", "/tasks", undefined, other)).json<TaskChanges>().items).toEqual([]);
    expect((await api("GET", "/tasks", undefined, await login("fixture-viewer"))).statusCode).toBe(403);
    // Change sets: a cursor returns later changes and the counts cover everything.
    const before = (await api("GET", "/tasks")).json<TaskChanges>();
    const next = await accept("消息筛选 S2");
    const changes = (await api("GET", "/tasks?since=" + before.cursor)).json<TaskChanges>();
    expect(changes.items.map(t => t.id)).toContain(next.id);
    // Rows changed under a still-open transaction elsewhere may repeat; none may be missed.
    expect(BigInt(changes.cursor)).toBeGreaterThanOrEqual(BigInt(before.cursor));
    expect(changes.counts.total).toBe(before.counts.total + 1);
    // A change that commits after a reader took its cursor still shows up next time.
    const late = await pool.connect();
    try {
      await late.query("BEGIN");
      await late.query("SELECT set_config('app.org',$1,true),set_config('app.project',$2,true),set_config('app.user',$3,true)", [ORG, PROJECT, USER]);
      await late.query("UPDATE monitor_tasks SET summary='晚提交' WHERE id=$1", [first.id]);
      const mid = (await api("GET", "/tasks")).json<TaskChanges>();
      await late.query("COMMIT");
      const seen = (await api("GET", "/tasks?since=" + mid.cursor)).json<TaskChanges>();
      expect(seen.items.find(t => t.id === first.id)?.summary).toBe("晚提交");
    } finally { late.release(); }
    expect(changes.counts.queued).toBeGreaterThanOrEqual(2);
    const session = (await api("GET", "/sessions")).json<SessionList>().items.find(s => s.taskId === next.id);
    expect(session).toBeUndefined();
    expect(next.sessionId).toBeNull();
  });

  it("turns a message to a busy main session into an accepted task and rejects any named executor or thread", async () => {
    const main = (await api("POST", "/sessions/main", {})).json().id as string;
    for (const key of ["nativeBot", "botId", "thread", "threadId"])
      expect((await api("POST", "/chats/messages", { requestId: randomUUID(), chatId: main, message: "x", [key]: "dev" })).statusCode).toBe(400);
    const started = await api("POST", "/chats/messages", { requestId: randomUUID(), chatId: main, message: "帮我整理一下需求" });
    expect(started.json(), started.body).toMatchObject({ status: "WORKING" });
    const sends = fake.sends.length;
    const requestId = randomUUID();
    const busy = await api("POST", "/chats/messages", { requestId, chatId: main, message: "顺便把消息筛选也做了" });
    expect(busy.statusCode).toBe(200);
    expect(busy.json().acceptedRequestIds).toEqual(expect.arrayContaining([started.json().acceptedRequestId, requestId]));
    expect(busy.json().messages.at(-1).content).toMatch(/^已受理任务 T-\d{6}/);
    expect((await api("POST", "/chats/messages", { requestId, chatId: main, message: "顺便把消息筛选也做了" })).json().id).toBe(main);
    expect(fake.sends.length).toBe(sends);
    const accepted = await database.transaction(user, tx => tx.query("SELECT parent_chat_id,status FROM monitor_tasks WHERE request_id=$1", [requestId]));
    expect(accepted.rows).toEqual([{ parent_chat_id: main, status: "QUEUED" }]);
    // Retest N10: while busy, a "记住我的偏好……" message is NOT turned into a task; it is answered in place.
    const prefReq = randomUUID();
    const pref = await api("POST", "/chats/messages", { requestId: prefReq, chatId: main, message: "记住我的偏好：以后汇报先说结论" });
    expect(pref.statusCode).toBe(200);
    expect(pref.json().messages.at(-1).content).not.toContain("已受理任务");
    expect(pref.json().messages.at(-1).content).toContain("偏好");
    expect((await database.transaction(user, tx => tx.query("SELECT 1 FROM monitor_tasks WHERE request_id=$1", [prefReq]))).rows).toEqual([]);
    // localOnly keeps its meaning: query only, never new work.
    expect((await api("POST", "/chats/messages", { requestId: randomUUID(), chatId: main, localOnly: true, message: "再做一件事" })).statusCode).toBe(409);
  });

  it("dispatches once per attempt, runs tasks of one Bot in parallel, and records completion without acceptance", async () => {
    await tick(); // drain earlier tasks
    const s1 = await accept("S1 并行");
    const s2 = await accept("S2 并行");
    await tick();
    const [t1, t2] = [await row(s1.id), await row(s2.id)];
    expect((await task(s1.id)).status).toBe("RUNNING");
    expect((await task(s2.id)).status).toBe("RUNNING");
    expect(t1.thread_id).not.toBe(t2.thread_id);
    expect(fake.sends.filter(s => s.sendId === sendIdOf({ taskId: s1.id, revision: 1, attempt: 1 }))).toHaveLength(1);
    fake.finish(t1.thread_id);
    await tick();
    expect(await task(s1.id)).toMatchObject({ status: "DONE", acceptance: "NONE", attempt: 1 });
    expect((await task(s2.id)).status).toBe("RUNNING");
    await tick();
    expect(fake.sends.filter(s => s.sendId.startsWith(s1.id))).toHaveLength(1);
  });

  it("never dispatches twice when a lease expires and a second worker claims the job", async () => {
    const t = await accept("租约过期");
    const claim = (id: string, leaseMs: number) => database.transaction(worker, async tx => {
      const jobs = await tx.query<StoredJob>("SELECT * FROM jobs WHERE kind='task.dispatch' AND aggregate_id=$1", [t.id]);
      const all = await claimJobs(tx, { workerId: id, limit: 10, leaseMs, kinds: ["task.dispatch"] });
      return all.find(j => j.id === jobs.rows[0]!.id);
    });
    const a = await claim("worker-a", 1_000);
    expect(a).toBeTruthy();
    await sleep(1_100);
    const b = await claim("worker-b", 30_000);
    expect(b?.lease_token).not.toBe(a!.lease_token);
    await processTaskJob(deps(), worker, b!);
    await processTaskJob(deps(), worker, a!);
    expect(fake.sends.filter(s => s.sendId.startsWith(t.id))).toHaveLength(1);
    expect((await task(t.id)).status).toBe("RUNNING");
  });

  it("keeps a long job leased while its heartbeat renews it", async () => {
    const enqueue = (id: string) => database.transaction(worker, tx => enqueueJob(tx, { id, kind: "lease.test", aggregateType: "test" }));
    const claimOne = (owner: string, kind = "lease.test") => database.transaction(worker, tx => claimJobs(tx, { workerId: owner, limit: 1, leaseMs: 1_000, kinds: [kind] }));
    await enqueue(randomUUID());
    const [job] = await claimOne("a");
    let stolen: StoredJob[] = [];
    await withLeaseHeartbeat(database, worker, job!, async () => { await sleep(1_500); stolen = await claimOne("b"); await sleep(500); },
      { heartbeatMs: 250, leaseMs: 1_000 });
    expect(stolen).toEqual([]);
    expect(await database.transaction(worker, tx => completeJob(tx, { jobId: job!.id, leaseToken: job!.lease_token! }))).toBe(true);
    await enqueue(randomUUID());
    const [unrenewed] = await claimOne("a");
    await sleep(1_200);
    const [taken] = await claimOne("b");
    expect(taken?.id).toBe(unrenewed!.id);
  });

  // A crashed process forgets its send and stops renewing the send lease.
  const crash = async (jobId: string, taskId: string) => {
    forgetInFlightSend(jobId);
    await database.transaction(user, tx => tx.query("UPDATE monitor_tasks SET send_lease_until=now()-interval '1 second' WHERE id=$1", [taskId]));
  };

  it("P1-4: a stale job is not judged dead while its send lease runs or this process still sends it", async () => {
    const t = await accept("P1-4 睡眠后恢复");
    const [job] = await database.transaction(worker, async tx =>
      (await claimJobs(tx, { workerId: "sleepy", limit: 50, leaseMs: 30_000, kinds: ["task.dispatch"] })).filter(j => j.aggregate_id === t.id));
    fake.opt.hold = true;
    const sending = processTaskJob(deps(), worker, job!);
    while (!fake.sends.some(s => s.sendId.startsWith(t.id))) await sleep(20);
    // The laptop slept: the job looks a minute old, but this process is still sending it.
    const age = () => database.transaction(worker, tx => tx.query(`UPDATE jobs SET updated_at=now()-interval '60 seconds' WHERE id=$1`, [job!.id]));
    await age();
    expect(await reconcileInterruptedTaskDispatches(database, worker, SUBMIT_STALE_MS)).toBe(0);
    // Another process (not in this one's memory) with a live send lease is not taken over either.
    forgetInFlightSend(job!.id);
    await age();
    expect(await reconcileInterruptedTaskDispatches(database, worker, SUBMIT_STALE_MS)).toBe(0);
    expect((await task(t.id)).status).not.toBe("UNKNOWN");
    fake.opt.hold = false;
    fake.release();
    await sending;
  });

  it("P1-5: a resend after an interrupted 'continue' keeps the original thread and message kind", async () => {
    const t = await accept("P1-5 续做重发");
    const [job] = await database.transaction(worker, async tx =>
      (await claimJobs(tx, { workerId: "dead", limit: 50, leaseMs: 30_000, kinds: ["task.dispatch"] })).filter(j => j.aggregate_id === t.id));
    await database.transaction(worker, tx => tx.query(`UPDATE jobs SET status='SUBMITTING',lease_owner=NULL,lease_token=NULL,lease_until=NULL,
      payload=payload||'{"continueThread":"thread-kept","reason":"resume"}'::jsonb,updated_at=now()-interval '1 minute' WHERE id=$1`, [job!.id]));
    await database.transaction(user, tx => tx.query("UPDATE monitor_tasks SET holder=$2 WHERE id=$1", [t.id, job!.id]));
    expect(await reconcileInterruptedTaskDispatches(database, worker, SUBMIT_STALE_MS)).toBe(1);
    const payloads = async (kind: string) => (await database.transaction(worker, tx => tx.query<{ payload: Record<string, unknown> }>(
      "SELECT payload FROM jobs WHERE kind=$1 AND aggregate_id=$2 ORDER BY created_at", [kind, t.id]))).rows.map(r => r.payload);
    expect((await payloads("task.refresh")).at(-1)).toMatchObject({ verify: true, continueThread: "thread-kept", reason: "resume" });
    await tick(); // verify: the send is not upstream -> one resend
    expect((await payloads("task.dispatch")).find(p => p.resend === 1)).toMatchObject({ continueThread: "thread-kept", reason: "resume" });
  });

  it("after a crash with the send delivered, checks upstream and never sends again", async () => {
    const t = await accept("崩溃但已送达");
    const [job] = await database.transaction(worker, async tx => {
      const all = await claimJobs(tx, { workerId: "doomed", limit: 50, leaseMs: 30_000, kinds: ["task.dispatch"] });
      return all.filter(j => j.aggregate_id === t.id);
    });
    fake.opt.hold = true;
    const doomed = processTaskJob(deps(), worker, job!);
    while (!fake.sends.some(s => s.sendId.startsWith(t.id))) await sleep(20);
    fake.opt.hold = false;
    // P1-4: while this process still holds the send it is never taken over.
    expect(await reconcileInterruptedTaskDispatches(database, worker, 0)).toBe(0);
    await crash(job!.id, t.id);
    expect(await reconcileInterruptedTaskDispatches(database, worker, 0)).toBe(1);
    expect((await task(t.id)).status).toBe("UNKNOWN");
    await tick();
    expect(await task(t.id)).toMatchObject({ status: "RUNNING", attempt: 1 });
    const holder = (await row(t.id)).holder_seq;
    fake.release(); // the old process wakes up late
    await doomed;
    expect((await row(t.id)).holder_seq).toBe(holder);
    await tick();
    expect(fake.sends.filter(s => s.sendId.startsWith(t.id))).toHaveLength(1);
  });

  it("after a crash with the send lost, resends exactly once with the same sendId", async () => {
    const t = await accept("崩溃且未送达");
    const [job] = await database.transaction(worker, async tx =>
      (await claimJobs(tx, { workerId: "doomed", limit: 50, leaseMs: 30_000, kinds: ["task.dispatch"] })).filter(j => j.aggregate_id === t.id));
    fake.opt.drop = true;
    const doomed = processTaskJob(deps(), worker, job!);
    while (!(await row(t.id)).thread_id) await sleep(20);
    await sleep(100);
    fake.opt.drop = false;
    await crash(job!.id, t.id);
    await reconcileInterruptedTaskDispatches(database, worker, 0);
    await tick(); // verify: not found -> queue one resend
    await tick(); // the resend
    const mine = fake.sends.filter(s => s.sendId.startsWith(t.id));
    expect(mine.map(s => s.sendId)).toEqual([sendIdOf({ taskId: t.id, revision: 1, attempt: 1 })]);
    expect((await task(t.id)).status).toBe("RUNNING");
    fake.release();
    await doomed;
    await tick();
    expect(fake.sends.filter(s => s.sendId.startsWith(t.id))).toHaveLength(1);
  });

  it("B3: a live send keeps its job fresh; a crashed one is taken over after seconds, not a minute", async () => {
    const t = await accept("B3 崩溃后多久核对");
    const [job] = await database.transaction(worker, async tx =>
      (await claimJobs(tx, { workerId: "slow", limit: 50, leaseMs: 30_000, kinds: ["task.dispatch"] })).filter(j => j.aggregate_id === t.id));
    fake.opt.hold = true;
    const sending = processTaskJob(deps(), worker, job!);
    while (!fake.sends.some(s => s.sendId.startsWith(t.id))) await sleep(20);
    await sleep(4_000); // the send is still in flight and its job was touched meanwhile
    expect(await reconcileInterruptedTaskDispatches(database, worker, 3_500)).toBe(0);
    fake.opt.hold = false;
    fake.release();
    await sending;
    expect(SUBMIT_STALE_MS).toBeLessThanOrEqual(15_000);
    // A process that died mid-send stops touching: its job is reconciled once it is SUBMIT_STALE_MS old.
    const dead = await accept("B3 进程已死");
    const [orphan] = await database.transaction(worker, async tx =>
      (await claimJobs(tx, { workerId: "dead", limit: 50, leaseMs: 30_000, kinds: ["task.dispatch"] })).filter(j => j.aggregate_id === dead.id));
    await database.transaction(worker, tx => tx.query(`UPDATE jobs SET status='SUBMITTING',lease_owner=NULL,lease_token=NULL,lease_until=NULL,
      updated_at=now()-make_interval(secs=>$2::double precision/1000+1) WHERE id=$1`, [orphan!.id, SUBMIT_STALE_MS]));
    await database.transaction(user, tx => tx.query("UPDATE monitor_tasks SET holder=$2 WHERE id=$1", [dead.id, orphan!.id]));
    expect(await reconcileInterruptedTaskDispatches(database, worker, SUBMIT_STALE_MS)).toBe(1);
    expect((await task(dead.id)).status).toBe("UNKNOWN");
    await tick();
    await tick();
    expect((await task(dead.id)).status).toBe("RUNNING"); // not found upstream -> resent once
    expect(fake.sends.filter(s => s.sendId.startsWith(dead.id))).toHaveLength(1);
  }, 20_000);

  it("B2: a send the executor refused is checked again and resent with the same sendId, never left UNKNOWN", async () => {
    const t = await accept("B2 发送被拒");
    fake.opt.reject = 2; // the first send and the first resend are refused
    await tick(); // dispatch: the reply was an error, the outcome is unknown
    await tick(); // refresh: the send is not in the thread
    expect((await task(t.id)).status).toBe("UNKNOWN"); // not in the thread: checked later, not given up
    const jobs = await database.transaction(worker, tx => tx.query<{ kind: string; status: string; payload: { verify?: boolean } }>(
      "SELECT kind,status,payload FROM jobs WHERE aggregate_id=$1 ORDER BY created_at", [t.id]));
    expect(jobs.rows.filter(j => j.status === "QUEUED")).toEqual([expect.objectContaining({ kind: "task.refresh", payload: expect.objectContaining({ verify: true }) })]);
    for (let i = 0; i < 12 && !fake.sends.some(s => s.sendId.startsWith(t.id)); i++) await tick();
    await tick();
    expect(await task(t.id)).toMatchObject({ status: "RUNNING", attempt: 1 });
    expect(fake.opt.reject).toBe(0);
    expect(fake.sends.filter(s => s.sendId.startsWith(t.id)).map(s => s.sendId)).toEqual([sendIdOf({ taskId: t.id, revision: 1, attempt: 1 })]);
    fake.finish((await row(t.id)).thread_id);
    await tick();
    expect((await task(t.id)).status).toBe("DONE");
  });

  it("R2b follow-up: a send that fails after the boundary is retried as one more submission; each answer lands on its own row", async () => {
    const t = await accept("R2b 边界后失败重试");
    fake.opt.failThreads = 1;
    await tick(); // the boundary is crossed, the thread cannot be made: nothing sent, a retry is queued
    expect(fake.opt.failThreads).toBe(0);
    expect(fake.sends.filter(s => s.sendId.startsWith(t.id))).toHaveLength(0);
    for (let i = 0; i < 6 && (await task(t.id)).status !== "RUNNING"; i++) await tick();
    expect((await task(t.id)).status).toBe("RUNNING");
    const sent = fake.sends.filter(s => s.sendId.startsWith(t.id));
    expect(sent.map(s => s.sendId)).toEqual([sendIdOf({ taskId: t.id, revision: 1, attempt: 1 })]);
    const rows = (await database.transaction(user, tx => tx.query(`SELECT attempt,submission_seq AS seq,parent_seq AS parent,thread_mode AS mode,reason,
        receipt_state AS receipt,message_ref IS NOT NULL AS ref FROM monitor_context_deliveries WHERE task_id=$1 ORDER BY attempt,submission_seq`, [t.id]))).rows;
    expect(rows).toEqual([
      { attempt: 1, seq: 1, parent: null, mode: "fresh", reason: "dispatch", receipt: "not_sent", ref: false },
      { attempt: 1, seq: 2, parent: 1, mode: "fresh", reason: "retry", receipt: "accepted", ref: true }]);
    // Polling the running send adds no submission and moves no receipt.
    await tick();
    expect((await database.transaction(user, tx => tx.query("SELECT receipt_state FROM monitor_context_deliveries WHERE task_id=$1 ORDER BY submission_seq",
      [t.id]))).rows.map(r => r.receipt_state)).toEqual(["not_sent", "accepted"]);
    fake.finish((await row(t.id)).thread_id);
    await tick();
    expect((await task(t.id)).status).toBe("DONE");
  });

  it("B2: a send that landed although the reply failed is found, not resent", async () => {
    const t = await accept("B2 回包丢失");
    fake.opt.rejectAfterStore = true;
    await tick();
    fake.opt.rejectAfterStore = false;
    for (let i = 0; i < 6; i++) await tick();
    expect((await task(t.id)).status).toBe("RUNNING");
    expect(fake.sends.filter(s => s.sendId.startsWith(t.id))).toHaveLength(1);
  });

  it("B2: a send the executor never accepts ends FAILED after a bounded number of resends", async () => {
    const t = await accept("B2 一直被拒");
    fake.opt.reject = 1_000;
    for (let i = 0; i < 40 && (await task(t.id)).status !== "FAILED"; i++) await tick();
    fake.opt.reject = 0;
    expect(await task(t.id)).toMatchObject({ status: "FAILED", summary: expect.stringContaining("已停止重试") });
    expect(fake.sends.filter(s => s.sendId.startsWith(t.id))).toHaveLength(0);
    const due = await database.transaction(worker, tx => tx.query("SELECT 1 FROM jobs WHERE aggregate_id=$1 AND status='QUEUED'", [t.id]));
    expect(due.rowCount).toBe(0);
  });

  it("revise voids the old acceptance; late results of the old revision or a retired holder are only archived", async () => {
    const t = await accept("S1 订单导出");
    await tick();
    const old = await row(t.id);
    await database.transaction(user, tx => tx.query("UPDATE monitor_tasks SET acceptance='PASSED' WHERE id=$1", [t.id]));
    const conf = await database.transaction(user, async tx => {
      const id = await requestConfirmation(tx, { taskId: t.id, revision: 1, action: "code.merge", actionDigest: "a", targetDigest: "b", ttlMs: 60_000 });
      expect(await answerConfirmation(tx, id, true)).toBe(true);
      return id;
    });
    expect(conf).toBeTruthy();
    expect((await command({ ...t, revision: 2 }, "revise", { message: "加客户列" })).statusCode).toBe(409);
    const revised = await command(t, "revise", { message: "S1 加客户名称列" });
    // The old revision is still running upstream: stop it before the new one starts.
    expect(revised.json().task).toMatchObject({ revision: 2, acceptance: "NONE", status: "PAUSING", attempt: 1 });
    expect(revised.json().command).toMatchObject({ kind: "revise", status: "ACCEPTED" });
    fake.opt.interruptStops = false;
    await tick(); // interrupt sent, stop not confirmed yet: nothing new is sent
    expect(fake.interrupts.at(-1)).toBe(old.thread_id);
    expect(fake.sends.filter(s => s.sendId.startsWith(t.id + "_r2_"))).toHaveLength(0);
    fake.opt.interruptStops = true;
    fake.stop(old.thread_id);
    fake.finish(old.thread_id, "旧版本完成");
    const late = await database.transaction(user, tx => writeBack(tx, { taskId: t.id, revision: 1, holderSeq: Number(old.holder_seq) }, { status: "DONE", summary: "旧版本完成" }));
    expect(late).toBe(false);
    const archived = await database.transaction(user, tx => tx.query("SELECT revision,archived FROM monitor_task_revisions WHERE task_id=$1 ORDER BY revision", [t.id]));
    expect(archived.rows[0]!.archived.map((a: { kind: string }) => a.kind)).toEqual(["superseded", "late_receipt"]);
    expect(archived.rows[1]!.archived).toEqual([]);
    expect((await task(t.id)).acceptance).toBe("NONE");
    expect(await database.transaction(user, tx => consumeConfirmation(tx, { taskId: t.id, revision: 1, action: "code.merge", actionDigest: "a", targetDigest: "b" }))).toBe(false);
    await tick(); // stop confirmed by the "stopped:" line -> new revision queued, then sent
    await tick();
    expect(await task(t.id)).toMatchObject({ revision: 2, status: "RUNNING", acceptance: "NONE", attempt: 2, sessionId: t.sessionId });
    const next = fake.sends.filter(s => s.sendId === sendIdOf({ taskId: t.id, revision: 2, attempt: 2 }));
    expect(next).toHaveLength(1);
    expect(next[0]!.threadId).toBe(old.thread_id);
    expect(next[0]!.text).toContain("需求已更新为第 2 版");
    const cmds = (await api("GET", "/tasks/" + t.id + "/commands")).json().items;
    expect(cmds[0]).toMatchObject({ kind: "revise", status: "APPLIED" });
  });

  // R3 P2-1 (r19e S9a/S9b, r2a2): in the same thread the sub-Bot got only the change and three first drafts of three
  // picked 甲 by the new rule and 乙 by the old one. The message opens with the whole rule of this revision.
  it("R3 P2-1: a revise in the same thread opens with the whole current rule of a row-checked task", async () => {
    const t = await accept("按客户分组，按更新时间取最新，时间相同时取序号最小，缺失单行核对。输出行标到 result.json。\n" +
      "行标|客户|序号|下单时间|更新时间\nA|甲|1|2026-01-01T00:00Z|2026-01-02T00:00Z\nB|乙|2|2026-01-01T00:00Z|2026-01-03T00:00Z");
    await tick();
    const old = await row(t.id);
    expect((await command(t, "revise", { message: "改成按下单时间取最新" })).statusCode).toBe(200);
    fake.stop(old.thread_id);
    await tick();
    await tick();
    const [next] = fake.sends.filter(s => s.sendId === sendIdOf({ taskId: t.id, revision: 2, attempt: 2 }));
    expect(next!.threadId).toBe(old.thread_id);
    const rule = "按「客户」分组，比较「下单时间」，取最新的一行";
    expect(next!.text).toContain(rule);
    // Before the change itself, and said to replace the old rule for every group.
    expect(next!.text.indexOf(rule)).toBeLessThan(next!.text.indexOf("改成按下单时间取最新"));
    expect(next!.text).toContain("每一组都按它重新选");
    // A task with no row rule gets the change only, as before (its neighbour above).
  });

  it("B4: a revise keeps the original requirement, so a new thread still gets all of it", async () => {
    const t = await accept("S1 订单导出：把订单导出成 orders.csv，列为订单号、日期、金额");
    await tick();
    const old = await row(t.id);
    fake.finish(old.thread_id);
    await tick();
    expect((await task(t.id)).status).toBe("DONE");
    fake.opt.unavailable.add(old.thread_id); // the old thread can no longer be continued
    try {
      expect((await command(await task(t.id), "revise", { message: "加客户名称列" })).statusCode).toBe(200);
      await tick();
      const sent = fake.sends.find(s => s.sendId === sendIdOf({ taskId: t.id, revision: 2, attempt: 2 }))!;
      expect(sent.threadId).not.toBe(old.thread_id);
      expect(sent.text).toContain("把订单导出成 orders.csv");
      expect(sent.text).toContain("加客户名称列");
      expect(sent.text).not.toContain("旧需求作废");
      const specs = await database.transaction(user, tx => tx.query<{ spec: string }>(
        "SELECT spec FROM monitor_task_revisions WHERE task_id=$1 ORDER BY revision", [t.id]));
      expect(specs.rows[1]!.spec).toBe(revisedSpec(specs.rows[0]!.spec, 2, "加客户名称列"));
    } finally { fake.opt.unavailable.delete(old.thread_id); }
  });

  it("X20 (S4): an overflowing revise needs a consolidation that replaces the spec and loses nothing", async () => {
    const t = await accept("做一张考勤表");
    // Pad the stored requirement to just under the cap so the next change would overflow.
    await database.transaction(user, tx => tx.query(
      "UPDATE monitor_task_revisions SET spec=$2 WHERE task_id=$1 AND revision=1", [t.id, "甲".repeat(MAX_SPEC - 10)]));
    // No consolidation: the would-overflow revise is refused with the signal the composer reroutes on — never a demand to rewrite.
    await expect(database.transaction(user, tx => commandTask(tx, t.id,
      { requestId: randomUUID(), kind: "revise", expectedRevision: 1, message: "再加一列部门" }))).rejects.toThrow(REVISE_TOO_LONG);
    // With a consolidation: the new revision's spec is exactly the rewrite, and the full pre-consolidation version stays in history.
    await database.transaction(user, tx => commandTask(tx, t.id,
      { requestId: randomUUID(), kind: "revise", expectedRevision: 1, message: "再加一列部门" }, { consolidated: "考勤表：八行，含工号、部门两列。" }));
    const specs = await database.transaction(user, tx => tx.query<{ spec: string }>(
      "SELECT spec FROM monitor_task_revisions WHERE task_id=$1 ORDER BY revision", [t.id]));
    expect(specs.rows.length).toBe(2);
    expect(specs.rows[1]!.spec).toBe("考勤表：八行，含工号、部门两列。");
    expect(specs.rows[0]!.spec.length).toBe(MAX_SPEC - 10);
    // A blank or over-cap consolidation is rejected, not stored.
    await expect(database.transaction(user, tx => commandTask(tx, t.id,
      { requestId: randomUUID(), kind: "revise", expectedRevision: 2, message: "x" }, { consolidated: "   " }))).rejects.toThrow("整理后的需求无效");
    await expect(database.transaction(user, tx => commandTask(tx, t.id,
      { requestId: randomUUID(), kind: "revise", expectedRevision: 2, message: "x" }, { consolidated: "甲".repeat(MAX_SPEC + 1) }))).rejects.toThrow("整理后的需求无效");
  });

  it("a revise during PAUSING supersedes the pause visibly instead of leaving it ACCEPTED", async () => {
    const t = await accept("暂停中又改需求");
    await tick();
    const thread = (await row(t.id)).thread_id;
    fake.opt.interruptStops = false;
    try {
      await command(await task(t.id), "pause");
      await tick();
      expect((await task(t.id)).status).toBe("PAUSING");
      const revised = await command(await task(t.id), "revise", { message: "改成导出 CSV" });
      expect(revised.json().task).toMatchObject({ status: "PAUSING", revision: 2 });
      const cmds = (await api("GET", "/tasks/" + t.id + "/commands")).json().items;
      expect(cmds.map((c: { kind: string; status: string }) => c.kind + ":" + c.status)).toEqual(["revise:ACCEPTED", "pause:SUPERSEDED"]);
      expect(cmds[1].ackedAt).toBeTruthy();
    } finally { fake.opt.interruptStops = true; }
    fake.stop(thread);
    await tick();
    await tick();
    expect(await task(t.id)).toMatchObject({ status: "RUNNING", revision: 2 });
    const cmds = (await api("GET", "/tasks/" + t.id + "/commands")).json().items;
    expect(cmds.map((c: { kind: string; status: string }) => c.kind + ":" + c.status)).toEqual(["revise:APPLIED", "pause:SUPERSEDED"]);
  });

  it("pauses one task by interrupting only its thread, and resumes it as the next attempt in the same session", async () => {
    const s1 = await accept("S1 继续跑");
    const s2 = await accept("S2 要暂停");
    await tick();
    const [r1, r2] = [await row(s1.id), await row(s2.id)];
    const paused = await command(await task(s2.id), "pause");
    expect(paused.json()).toMatchObject({ task: { status: "PAUSING" }, command: { status: "ACCEPTED", ackedAt: null } });
    await tick();
    expect(fake.interrupts).toContain(r2.thread_id);
    expect(fake.interrupts).not.toContain(r1.thread_id);
    expect(fake.interruptBodies.at(-1)).toMatchObject({ threadId: r2.thread_id, turnId: expect.any(String) });
    expect(await task(s2.id)).toMatchObject({ status: "PAUSED" });
    fake.finish(r1.thread_id);
    fake.finish(r2.thread_id, "暂停后迟到完成"); // a late completion must not undo the pause
    await tick();
    expect((await task(s1.id)).status).toBe("DONE");
    expect((await task(s2.id)).status).toBe("PAUSED");
    expect(fake.unexpected).toEqual([]); // never turns/stop or a Bot-wide stop
    const p2 = await task(s2.id);
    expect((await command(p2, "pause")).statusCode).toBe(409);
    const resumed = await command(p2, "resume");
    expect(resumed.json().task).toMatchObject({ status: "QUEUED", attempt: 1 });
    await tick();
    const after = await task(s2.id);
    expect(after).toMatchObject({ status: "RUNNING", attempt: 2, sessionId: s2.sessionId });
    const second = fake.sends.find(s => s.sendId === sendIdOf({ taskId: s2.id, revision: 1, attempt: 2 }))!;
    expect(second.threadId).toBe(r2.thread_id);
    expect(second.text).toContain("继续完成这项任务");
    expect(second.text).not.toContain("断点");
    // 飞轮 P1-01: one row per real submission; a task without a managed brief carries no lessons, and the resume in the
    // same thread is written as "same" (only the change goes).
    expect((await database.transaction(user, tx => tx.query(`SELECT attempt,submission_seq AS seq,thread_mode AS mode,reason,carry,receipt_state AS receipt,
        manifest IS NULL AS bare FROM monitor_context_deliveries WHERE task_id=$1 ORDER BY attempt,submission_seq`, [s2.id]))).rows)
      .toEqual([{ attempt: 1, seq: 1, mode: "fresh", reason: "dispatch", carry: "none", receipt: "accepted", bare: true },
        { attempt: 2, seq: 1, mode: "same", reason: "resume", carry: "none", receipt: "accepted", bare: true }]);
    // The late completion seen by the holder retired by the pause is archived, never applied.
    expect(await database.transaction(user, tx => writeBack(tx, { taskId: s2.id, revision: 1, holderSeq: Number(r2.holder_seq) },
      { status: "DONE", summary: "暂停后迟到完成" }))).toBe(false);
    const archive = await database.transaction(user, tx => tx.query("SELECT archived FROM monitor_task_revisions WHERE task_id=$1", [s2.id]));
    expect(archive.rows[0]!.archived).toContainEqual(expect.objectContaining({ kind: "late_receipt", status: "DONE" }));
    // TaskView.archived (PA-05 contract): the confirmed pause and the late receipt, oldest first.
    const history = (await task(s2.id)).archived!;
    expect(history[0]).toMatchObject({ revision: 1, attempt: 1, reason: "paused", summary: "已暂停，产物已保留" });
    expect(history.find(a => a.reason === "late_receipt")).toMatchObject({ revision: 1, attempt: 0, summary: "暂停后迟到完成" });
    expect(history.every(a => Object.keys(a).every(k => ["revision", "attempt", "reason", "summary", "at"].includes(k)) && !Number.isNaN(Date.parse(a.at)))).toBe(true);
    expect((await task(s2.id)).status).toBe("RUNNING");
    // If the paused thread is gone, the next attempt opens a new thread that names the kept work.
    await command(await task(s2.id), "pause");
    await tick();
    fake.opt.unavailable.add(r2.thread_id);
    await command(await task(s2.id), "resume");
    await tick();
    const third = fake.sends.find(s => s.sendId === sendIdOf({ taskId: s2.id, revision: 1, attempt: 3 }))!;
    expect(third.threadId).not.toBe(r2.thread_id);
    expect(third.text).toContain("已完成的产物都保留");
    expect(await task(s2.id)).toMatchObject({ status: "RUNNING", attempt: 3, sessionId: s2.sessionId });
  });

  it("R6 P1-1: a pause during the send waits for it, then stops what really runs (first send and a resume)", async () => {
    // Waits for the database condition (the send is held at the gate, so it cannot pass by unseen); the bound only catches a hang.
    const submitting = async (id: string) => {
      const until = Date.now() + 20_000;
      while (Date.now() < until) {
        const r = await database.transaction(worker, tx => tx.query("SELECT 1 FROM jobs WHERE kind='task.dispatch' AND status='SUBMITTING' AND payload->>'taskId'=$1", [id]));
        if (r.rowCount) return;
        await new Promise(r => setImmediate(r));
      }
      throw new Error("never SUBMITTING");
    };
    let open = () => {};
    // Run only this task's dispatch, so other tests' leftover jobs do not take the turn.
    const dispatchOnly = async (id: string) => {
      await database.transaction(worker, tx => tx.query(`UPDATE jobs SET available_at=CASE WHEN kind='task.dispatch' AND payload->>'taskId'=$1
        THEN now() ELSE now()+interval '1 hour' END WHERE status='QUEUED'`, [id]));
      const [job] = await database.transaction(worker, tx => claimJobs(tx, { workerId: "test", limit: 1, leaseMs: 30_000, kinds: ["task.dispatch"] }));
      if (job) await processTaskJob(deps(), worker, job);
    };
    const t = await accept("派发中暂停");
    try {
      for (const round of [1, 2]) {
        fake.opt.gate = new Promise<void>(r => { open = r; });
        const sending = dispatchOnly(t.id);
        await submitting(t.id);
        const r = await command(await task(t.id), "pause");
        // Not PAUSED while the message may still land.
        expect(r.json()).toMatchObject({ task: { status: "PAUSING" }, command: { status: "ACCEPTED" } });
        await tick(); // the pause job sees the send in flight and waits
        expect((await task(t.id)).status).toBe("PAUSING");
        open();
        fake.opt.gate = undefined;
        await sending;
        await tick();
        const after = await task(t.id);
        const { thread_id } = await row(t.id);
        expect(after.status, `round ${round}`).toBe("PAUSED");
        expect(fake.threads.get(thread_id)!.state).toBe("idle");
        expect(fake.sends.filter(s => s.sendId === sendIdOf({ taskId: t.id, revision: 1, attempt: round }))).toHaveLength(1);
        const audit = await database.transaction(user, tx => tx.query("SELECT details FROM audit_log WHERE action='task.dispatch.late_send' AND object_id=$1", [t.id]));
        expect(audit.rowCount).toBe(round);
        if (round === 1) expect((await command(after, "resume")).json().task).toMatchObject({ status: "QUEUED" });
      }
    } finally { open(); fake.opt.gate = undefined; }
  });

  it("R6 P1-3: without sub-Bot management a monitor is refused on /tasks and handed over as a plain task, with no schedule promised", async () => {
    const refused = await api("POST", "/tasks", { requestId: randomUUID(), message: "每 5 分钟监控本机测试", kind: "monitor" });
    expect(refused.statusCode).toBe(409);
    expect(refused.body).toContain("MONITOR_MANAGED_BOTS");
    const main = (await api("POST", "/sessions/main", {})).json<{ id: string }>().id;
    const requestId = randomUUID();
    const sent = await api("POST", "/chats/messages", { requestId, chatId: main, message: "帮我同时做两件事：1) 导出订单 2) 每 5 分钟监控本机测试" });
    expect(sent.statusCode, sent.body).toBe(200);
    expect(sent.json<ChatDetail>().messages.at(-1)!.content).not.toContain("自动检查");
    // P0-13: the items' keys come from the whole parent key; the mapping keeps their order.
    const kinds = await database.transaction(user, tx => tx.query<{ kind: string }>(`SELECT t.kind FROM monitor_tasks t JOIN monitor_dispatch_children c
      ON c.child_request_id=t.request_id AND c.user_id=t.user_id WHERE c.parent_request_id=$1 ORDER BY c.ordinal`, [requestId]));
    expect(kinds.rows.map(r => r.kind)).toEqual(["task", "task"]);
    const many = await api("POST", "/chats/messages", { requestId: randomUUID(), chatId: main,
      message: "帮我做十三件事：" + Array.from({ length: 13 }, (_, i) => `${i + 1}) 事${i + 1}`).join(" ") });
    expect(many.statusCode).toBe(400);
    expect(many.body).toContain("一次最多交代 12 件事");
    // X10 (F1): a hand-over the server splits itself carries the earlier turns, so "它" can be resolved.
    await database.transaction(user, tx => tx.query(`INSERT INTO monitor_chat_turns
        (organization_id,project_id,user_id,chat_id,id,request_id,request_digest,message,status,answer)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'READY',$9)`, [user.organizationId, user.projectId, user.userId, main, randomUUID(), randomUUID(),
      "x".repeat(64), "订单表在 ~/work/orders.xlsx，先别动", "好，记下了：订单表在 ~/work/orders.xlsx。"]));
    const it = randomUUID();
    expect((await api("POST", "/chats/messages", { requestId: it, chatId: main, message: "交办：把它导出成 csv" })).statusCode).toBe(200);
    const spec = (await database.transaction(user, tx => tx.query<{ spec: string }>(`SELECT r.spec FROM monitor_task_revisions r
      JOIN monitor_tasks t ON t.id=r.task_id WHERE t.request_id=$1 AND r.revision=1`, [childRequestId(it, "task", 1)]))).rows[0]!.spec;
    expect(spec).toContain("用户在主会话里最后说：「把它导出成 csv」");
    expect(spec).toContain("订单表在 ~/work/orders.xlsx");
    // R3 P1-3 (design P0-02): the earlier two-item hand-over is named in one line; its words do not go along.
    expect(spec).toMatch(/\n（T-\d{6}「[^」\n]+」、T-\d{6}「[^」\n]+」已交办）\n/);
    expect(spec).not.toContain("帮我同时做两件事");
    // D14: the same words again while that task is open make no second task; moni says it is already being done.
    const count = async () => (await database.transaction(user, tx => tx.query<{ n: number }>("SELECT count(*)::int AS n FROM monitor_tasks"))).rows[0]!.n;
    expect((await api("POST", "/chats/messages", { requestId: randomUUID(), chatId: main, message: "交办：把订单表导出成 csv" })).statusCode).toBe(200);
    const before = await count();
    const again = await api("POST", "/chats/messages", { requestId: randomUUID(), chatId: main, message: "交办：把订单表导出成 CSV。" });
    expect(again.json<ChatDetail>().messages.at(-1)!.content).toMatch(/^「.+」已经在做了，做好告诉你。$/);
    expect(await count()).toBe(before);
    // Flywheel S8 (real base r12b, r15b): once that task is done, the same words again made a second task (design D14:
    // the result is delivered once). Now moni says it is done and how to ask for another; 「这个再做一份」 makes exactly
    // one new task with the same requirement (its latest version) and the same owner's words.
    const twin = (await database.transaction(user, tx => tx.query<{ id: string; title: string; spec: string }>(`SELECT t.id,t.title,r.spec FROM monitor_tasks t
      JOIN monitor_task_revisions r ON r.task_id=t.id AND r.revision=t.revision WHERE r.spec LIKE '%把订单表导出成 csv%' ORDER BY t.created_at LIMIT 1`))).rows[0]!;
    // Finished now, so it is the newest finished task of this session (the update trigger stamps updated_at).
    await database.transaction(user, tx => tx.query(`UPDATE monitor_tasks SET status='DONE',acceptance='PASSED' WHERE id=$1`, [twin.id]));
    const repeat = await api("POST", "/chats/messages", { requestId: randomUUID(), chatId: main, message: "交办：把订单表导出成 csv" });
    expect(repeat.json<ChatDetail>().messages.at(-1)!.content).toBe(`「${twin.title}」已经做好了，结果在上面。要重新做一份，就说「再做一份」。`);
    expect(await count()).toBe(before);
    const more = await api("POST", "/chats/messages", { requestId: randomUUID(), chatId: main, message: "这个再做一份" });
    expect(more.statusCode, more.body).toBe(200);
    expect(await count()).toBe(before + 1);
    const redo = (await database.transaction(user, tx => tx.query<{ id: string; title: string; spec: string; request_id: string }>(`SELECT t.id,t.title,r.spec,t.request_id
      FROM monitor_tasks t JOIN monitor_task_revisions r ON r.task_id=t.id AND r.revision=1 ORDER BY t.created_at DESC LIMIT 1`))).rows[0]!;
    // 「这个」 is the newest finished task of this session (all were finished together; the newest made is the 订单表 one).
    expect(redo.spec).toBe(twin.spec);
    expect(redo.title).toBe(`${twin.title}（再做一份）`);
    expect(redo.request_id).toMatch(/^dispatch-v1#task#/);
    expect(more.json<ChatDetail>().messages.at(-1)!.content).toBe(`好，「${twin.title}」再做一份，做好告诉你。原来那份不动。`);
    // The owner's words of the original go with the copy, and 「这个再做一份」 is recorded as context.
    const said = (await database.transaction(user, tx => tx.query<{ speaker: string; role: string; body: string }>(`SELECT speaker,role,body FROM monitor_task_sources
      WHERE task_id=$1 ORDER BY seq`, [redo.id]))).rows;
    expect(said.some(s => s.speaker === "user" && s.role === "requirement" && s.body === "把订单表导出成 csv")).toBe(true);
    expect(said.at(-1)).toMatchObject({ speaker: "user", role: "context", body: "这个再做一份" });
    // Said again while the copy is open: it is already being done, nothing new.
    const twice = await api("POST", "/chats/messages", { requestId: randomUUID(), chatId: main, message: "这个再做一份" });
    expect(twice.json<ChatDetail>().messages.at(-1)!.content).toBe(`「${redo.title}」已经在做了，做好告诉你。`);
    expect(await count()).toBe(before + 1);
    await database.transaction(user, tx => tx.query(`UPDATE monitor_tasks SET status='CANCELLED' WHERE status NOT IN ('DONE','FAILED','CANCELLED')`));
    // Words that point back (它) mean something new each time: never a repeat.
    await api("POST", "/chats/messages", { requestId: randomUUID(), chatId: main, message: "交办：把它导出成 csv" });
    expect(await count()).toBe(before + 2);
    // A line with a password in the history is left out of later briefs, so the next hand-over is not refused.
    await database.transaction(user, tx => tx.query(`INSERT INTO monitor_chat_turns
        (organization_id,project_id,user_id,chat_id,id,request_id,request_digest,message,status,answer)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'READY',$9)`, [user.organizationId, user.projectId, user.userId, main, randomUUID(), randomUUID(),
      "x".repeat(64), "密码：abc123 记一下", "这句里有密码"]));
    const after = await api("POST", "/chats/messages", { requestId: randomUUID(), chatId: main, message: "交办：写一个 hello.txt" });
    expect(after.statusCode, after.body).toBe(200);
    expect(await count()).toBe(before + 3);
  });

  it("R6 P2-3: a task under acceptance can be paused; the result is dropped", async () => {
    const t = await accept("验收中暂停");
    await database.transaction(user, tx => tx.query("UPDATE monitor_tasks SET status='CHECKING' WHERE id=$1", [t.id]));
    const r = await command(await task(t.id), "pause");
    expect(r.json()).toMatchObject({ task: { status: "PAUSED" }, command: { status: "APPLIED" } });
  });

  it("R6 P1-1: a pause before the first send reaches the executor ends PAUSED with nothing sent", async () => {
    const t = await accept("还没发出去");
    const r = await command(t, "pause");
    expect(r.json()).toMatchObject({ task: { status: "PAUSED" } });
    await tick();
    expect(fake.sends.filter(s => s.sendId.startsWith(t.id))).toHaveLength(0);
  });

  it("reports UNKNOWN, never PAUSED, when the stop is not confirmed in time, and never resends", async () => {
    const t = await accept("停不下来");
    await tick();
    fake.opt.interruptStops = false;
    try {
      await command(await task(t.id), "pause");
      await tick();
      expect((await task(t.id)).status).toBe("PAUSING");
      await sleep(450);
      await tick();
      expect((await task(t.id)).status).toBe("UNKNOWN");
      const cmd = await database.transaction(user, tx => tx.query("SELECT status FROM monitor_task_commands WHERE task_id=$1", [t.id]));
      expect(cmd.rows[0]!.status).toBe("UNKNOWN");
      expect(fake.sends.filter(s => s.sendId.startsWith(t.id))).toHaveLength(1);
      expect((await command(await task(t.id), "resume")).statusCode).toBe(409);
    } finally { fake.opt.interruptStops = true; }
  });

  it("retest C P1-7: a cancel whose stop was not confirmed says so, and a later revise is a revise (never read as the old cancel)", async () => {
    const t = await accept("取消没停下又改需求");
    await tick();
    const thread = (await row(t.id)).thread_id;
    fake.opt.interruptStops = false;
    try {
      await database.transaction(user, tx => tx.query("UPDATE monitor_tasks SET cancel_reason='不做了' WHERE id=$1", [t.id]));
      await command(await task(t.id), "pause");
      await tick();
      await sleep(450);
      await tick();
      expect(await task(t.id)).toMatchObject({ status: "UNKNOWN", summary: expect.stringContaining("取消未得到确认") });
    } finally { fake.opt.interruptStops = true; }
    const revised = await command(await task(t.id), "revise", { message: "改成导出 CSV" });
    expect(revised.statusCode, revised.body).toBe(200);
    await tick();
    await tick();
    await tick();
    expect((await row(t.id)).thread_id).toBe(thread);
    const after = await task(t.id);
    expect({ status: after.status, revision: after.revision }, after.summary).toEqual({ status: "RUNNING", revision: 2 });
    expect((await database.transaction(user, tx => tx.query<{ r: string | null }>("SELECT cancel_reason AS r FROM monitor_tasks WHERE id=$1", [t.id]))).rows[0]!.r).toBeNull();
  });

  it("pauses an undispatched task at once and maps an executor queue to QUEUED until it starts", async () => {
    const waiting = await accept("还没派发");
    expect((await command(waiting, "pause")).json()).toMatchObject({ task: { status: "PAUSED" }, command: { status: "APPLIED" } });
    await tick();
    expect(fake.sends.filter(s => s.sendId.startsWith(waiting.id))).toHaveLength(0);
    fake.opt.queue = true;
    const queued = await accept("上游排队");
    try { await tick(); } finally { fake.opt.queue = false; }
    expect(await task(queued.id)).toMatchObject({ status: "QUEUED", attempt: 1, summary: "执行端排队中" });
    await tick();
    expect((await task(queued.id)).status).toBe("QUEUED");
    fake.activity((await row(queued.id)).thread_id);
    await tick();
    expect((await task(queued.id)).status).toBe("RUNNING");
  });

  it("PA-02a: decide always asks, and an approval is single-use, revision-bound and expires", async () => {
    expect(ALWAYS_CONFIRM).toEqual(["scope.expand", "alert.criteria.change", "alert.recipient.change", "code.merge", "production.release", "bot.tools.widen"]);
    for (const kind of [...ALWAYS_CONFIRM, "tool.permission", "file.write"]) expect(decide({ kind }, { id: "t", revision: 1 })).toBe("ask");
    const t = await accept("合并前确认");
    const target = { taskId: t.id, revision: 1, action: "code.merge", actionDigest: "merge", targetDigest: "branch-a" };
    await database.transaction(user, async tx => {
      const id = await requestConfirmation(tx, { ...target, ttlMs: 60_000 });
      expect(await requestConfirmation(tx, { ...target, ttlMs: 60_000 })).toBe(id);
      expect(await consumeConfirmation(tx, target)).toBe(false); // not yet approved
      expect(await answerConfirmation(tx, id, true)).toBe(true);
      expect(await answerConfirmation(tx, id, false)).toBe(false);
      expect(await consumeConfirmation(tx, { ...target, targetDigest: "branch-b" })).toBe(false);
      expect(await consumeConfirmation(tx, target)).toBe(true);
      expect(await consumeConfirmation(tx, target)).toBe(false); // replay
      const denied = await requestConfirmation(tx, { ...target, ttlMs: 60_000 });
      await answerConfirmation(tx, denied, false);
      expect(await consumeConfirmation(tx, target)).toBe(false);
      const expired = await requestConfirmation(tx, { ...target, ttlMs: 60_000 });
      await answerConfirmation(tx, expired, true);
      await tx.query("UPDATE monitor_confirmations SET expires_at=now()-interval '1 second' WHERE id=$1", [expired]);
      expect(await consumeConfirmation(tx, target)).toBe(false);
    });
  });

  it("does not report PAUSED for an idle thread without the stopped: receipt", async () => {
    const t = await accept("只空闲不算停");
    await tick();
    const thread = (await row(t.id)).thread_id;
    fake.opt.interruptStops = false;
    try {
      await command(await task(t.id), "pause");
      fake.threads.get(thread)!.state = "idle"; // job idles, but the thread has no stopped: line
      await tick();
      expect((await task(t.id)).status).toBe("PAUSING");
      await sleep(450);
      await tick();
      expect((await task(t.id)).status).toBe("UNKNOWN");
    } finally { fake.opt.interruptStops = true; }
  });

  it("lets the owner answer a task's card once from the main session, bound to revision, target and expiry", async () => {
    const t = await accept("需要确认的任务");
    await tick();
    const thread = (await row(t.id)).thread_id;
    fake.ask(thread, "card-1");
    await tick();
    const waiting = await task(t.id);
    expect(waiting.status).toBe("NEEDS_CONFIRM");
    expect(waiting.confirmation).toMatchObject({ revision: 1, action: { kind: "permission", tool: "shell", input: "npm test", canAllow: true } });
    const cid = waiting.confirmation!.id;
    const answer = (body: object, id = cid) => api("POST", "/tasks/" + t.id + "/confirmations/" + id, body);
    expect((await answer({ behavior: "allow" }, randomUUID())).statusCode).toBe(409);
    expect((await answer({ behavior: "answer", message: "好" })).statusCode).toBe(409);
    expect((await answer({ behavior: "allow", always: true })).statusCode).toBe(400);
    const before = fake.responds.length;
    const ok = await answer({ behavior: "allow" });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json()).toMatchObject({ status: "RUNNING" });
    expect(ok.json().confirmation).toBeUndefined();
    const review = ok.json<TaskView>().reviews?.[0];
    expect(review).toMatchObject({ id: cid, revision: 1, tool: "shell", target: "npm test", behavior: "allow",
      createdAt: waiting.confirmation!.createdAt, decidedAt: expect.any(String) });
    expect(review).not.toHaveProperty("deliveryIssue");
    expect((await task(t.id)).reviews).toEqual([review]);
    expect(fake.responds.slice(before)).toEqual([{ requestId: "card-1", behavior: "allow" }]);
    expect((await answer({ behavior: "allow" })).statusCode).toBe(409); // replay
    expect(fake.responds.length).toBe(before + 1);
    // A second card expires before the owner answers: it never reaches the executor.
    fake.ask(thread, "card-2");
    await tick();
    const second = (await task(t.id)).confirmation!;
    expect(second.id).not.toBe(cid);
    expect((await task(t.id)).reviews).toEqual([review]);
    await database.transaction(user, tx => tx.query("UPDATE monitor_confirmations SET expires_at=now()-interval '1 second' WHERE id=$1", [second.id]));
    expect((await answer({ behavior: "deny" }, second.id)).statusCode).toBe(409);
    expect((await task(t.id)).reviews).toEqual([review]);
    expect(fake.responds.length).toBe(before + 1);
    // Before snapshots, only the authorized thread and the matching digest identify this exact operation.
    await database.transaction(user, tx => tx.query("UPDATE monitor_confirmations SET decision=decision-'review' WHERE id=$1", [cid]));
    const lookup = (id: string) => api("GET", "/tasks/" + t.id + "/confirmations/" + id + "/review");
    // Receipt wording is display-only. A second open request for the same command cannot stand in for the original.
    await database.transaction(user, tx => tx.query("UPDATE monitor_tasks SET native_run=native_run-'receipts' WHERE id=$1", [t.id]));
    expect((await lookup(cid)).json()).toMatchObject({ content: { tool: "shell", target: "npm test" } });
    expect((await lookup(second.id)).json()).not.toHaveProperty("content");
    const original = fake.threads.get(thread)!.lines.find(l => l.kind === "options")!;
    const card = original.card!;
    for (const change of [{ answered: "deny" }, { answered: "unavailable" }, { autoApplied: true },
      { answeredBy: { kind: "bot" } }, { requestId: "foreign" }]) {
      original.card = { ...card, ...change };
      expect((await lookup(cid)).json()).not.toHaveProperty("content");
    }
    original.card = card;
    original.requestMessageId = "unrelated";
    expect((await lookup(cid)).json()).not.toHaveProperty("content");
  });

  it("keeps the owner's choice but shows when the original OpenMausBot request was already closed", async () => {
    const t = await accept("处理期间失效的审核卡");
    await tick();
    fake.ask((await row(t.id)).thread_id, "stale-review");
    await tick();
    const cid = (await task(t.id)).confirmation!.id;
    const url = "/tasks/" + t.id + "/confirmations/" + cid;
    const response = await api("POST", url, { behavior: "allow" });
    expect(response.statusCode).toBe(200);
    expect((await task(t.id)).reviews).toMatchObject([{ id: cid, target: "npm test", behavior: "allow", deliveryIssue: "请求已失效" }]);
    expect((await task(t.id)).confirmation).toBeUndefined();
    expect((await api("POST", url, { behavior: "allow" })).statusCode).toBe(409);
  });

  it("records the main Bot once and never re-derives it from binding order", async () => {
    const admin = { ...user, userId: "fixture-admin" };
    await database.transaction(admin, async tx => {
      for (const [id, at] of [["later", "2026-12-15"], ["earlier", "2026-12-14"]])
        await tx.query(`INSERT INTO monitor_native_bots(organization_id,project_id,user_id,origin,bot_id,profile,created_at)
          VALUES ($1,$2,'fixture-admin',$3,$4,'{}',$5)`, [ORG, PROJECT, origin, id, at]);
    });
    const picks = await Promise.all(Array.from({ length: 5 }, () => database.transaction(admin, tx => mainBotId(tx, origin))));
    expect(new Set(picks)).toEqual(new Set(["earlier"]));
    const stored = await database.transaction(admin, tx => tx.query("SELECT main_bot_id FROM monitor_assistant_profiles WHERE user_id='fixture-admin'"));
    expect(stored.rows).toEqual([{ main_bot_id: "earlier" }]);
    await database.transaction(admin, tx => tx.query(`INSERT INTO monitor_native_bots(organization_id,project_id,user_id,origin,bot_id,profile,created_at)
      VALUES ($1,$2,'fixture-admin',$3,'oldest','{}','2000-01-01')`, [ORG, PROJECT, origin]));
    expect(await database.transaction(admin, tx => mainBotId(tx, origin))).toBe("earlier");
    // A recorded Bot that is gone is not silently replaced.
    await database.transaction(admin, tx => tx.query("DELETE FROM monitor_native_bots WHERE bot_id='earlier'"));
    expect(await database.transaction(admin, tx => mainBotId(tx, origin))).toBeUndefined();
  });

  it("keeps alerts on the main session and rejects unknown fields on every route", async () => {
    const main = (await api("POST", "/sessions/main", {})).json().id as string;
    const legacy = (await api("POST", "/chats/messages", { requestId: randomUUID(), message: "你是谁" })).json().id as string;
    expect(legacy).not.toBe(main);
    expect((await api("POST", "/chats/pin", { chatId: legacy })).statusCode).toBe(409);
    expect((await api("POST", "/chats/pin", {})).json()).toEqual({ chatId: main });
    // Even a stray pin left on another chat returns to main.
    await database.transaction(user, tx => tx.query(`WITH closed AS (UPDATE monitor_chat_pins SET ended_at=clock_timestamp()
        WHERE user_id=$1 AND ended_at IS NULL RETURNING ended_at)
      INSERT INTO monitor_chat_pins(organization_id,project_id,user_id,chat_id,pinned_at) VALUES ($2,$3,$1,$4,(SELECT ended_at FROM closed))`, [USER, ORG, PROJECT, legacy]));
    expect((await api("POST", "/chats/pin", {})).json()).toEqual({ chatId: main });
    const active = await database.transaction(user, tx => tx.query("SELECT chat_id FROM monitor_chat_pins WHERE ended_at IS NULL AND user_id=$1", [USER]));
    expect(active.rows).toEqual([{ chat_id: main }]);
    // Fields are refused, not silently dropped.
    expect((await api("POST", "/chats/pin", { chatId: main, extra: 1 })).statusCode).toBe(400);
    expect((await api("GET", "/chats?foo=1")).statusCode).toBe(400);
    expect((await api("GET", "/tasks?foo=1")).statusCode).toBe(400);
    expect((await api("POST", "/chats/" + main + "/refresh", { x: 1 })).statusCode).toBe(400);
    expect((await api("POST", "/chats/" + main + "/refresh", {})).statusCode).toBe(200);
    expect((await api("POST", "/requests", { requestId: randomUUID(), title: "t", description: "d", objectType: "o", scope: "s",
      timeWindow: {}, unknownField: true })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: "/api/monitor/logout", headers: await login("fixture-viewer") })).statusCode).toBeLessThan(400);
  });

  it("a slow task does not hold up monitoring jobs", async () => {
    let stopping = false;
    let monitoredAt = 0;
    let taskStarted = 0;
    const started = Date.now();
    await database.transaction(worker, tx => tx.query("UPDATE jobs SET status='DONE',lease_owner=NULL,lease_token=NULL,lease_until=NULL WHERE kind=ANY($1) AND status IN ('QUEUED','RUNNING')", [[...TASK_JOB_KINDS]]));
    await accept("慢上游");
    await database.transaction(worker, tx => enqueueJob(tx, { id: randomUUID(), kind: "collector.poll", aggregateType: "test", dedupeKey: "slow-test:" + randomUUID() }));
    const loops = [
      runJobLoop({ database, scopes: [worker], schedulerKey: "t-mon-" + started, kinds: ["collector.poll"], idleMs: 20, leaseMs: 5_000, stopped: () => stopping,
        handle: async (scope, job) => { monitoredAt = Date.now(); await database.transaction(scope, tx => completeJob(tx, { jobId: job.id, leaseToken: job.lease_token! })); } }),
      runJobLoop({ database, scopes: [worker], schedulerKey: "t-task-" + started, kinds: [...TASK_JOB_KINDS], idleMs: 20, leaseMs: 5_000, stopped: () => stopping,
        handle: async () => { taskStarted ||= Date.now(); await sleep(3_000); } }),
    ];
    while (!monitoredAt && Date.now() - started < 5_000) await sleep(20);
    stopping = true;
    await Promise.all(loops);
    expect(taskStarted).toBeGreaterThan(0);
    expect(monitoredAt - started).toBeLessThan(1_500);
  }, 15_000);

  // ---------------------------------------------------------------- PA-02b
  async function withRoot(work: (root: string, outside: string) => Promise<void>) {
    const base = await realpath(await mkdtemp(join(tmpdir(), "pa02-db-")));
    workspaceRoot = join(base, "ws");
    const outside = join(base, "outside");
    await mkdir(outside);
    try { await work(workspaceRoot, outside); } finally { workspaceRoot = undefined; await rm(base, { recursive: true, force: true }); }
  }
  const audits = async (taskId: string, action: string) => (await database.transaction(user, tx => tx.query<{ details: Record<string, unknown>; outcome: string }>(
    "SELECT details,outcome FROM audit_log WHERE object_id=$1 AND action=$2 ORDER BY occurred_at", [taskId, action]))).rows;
  const answerCard = (taskId: string, cid: string, behavior = "allow") => api("POST", "/tasks/" + taskId + "/confirmations/" + cid, { behavior });
  const writeCard = (path: string) => JSON.stringify({ path, content: "x" });
  const running = async (message: string) => {
    const t = await accept(message);
    await tick();
    const r = (await database.transaction(user, tx => tx.query<{ thread_id: string; workspace_path: string }>(
      "SELECT thread_id,workspace_path FROM monitor_tasks WHERE id=$1", [t.id]))).rows[0]!;
    return { t, thread: r.thread_id, home: r.workspace_path };
  };

  it("PA-02b: answers a card inside the task folder with an audit, and shows a card outside it", () => withRoot(async (root, outside) => {
    const { t, thread, home } = await running("在任务文件夹里写文件");
    expect(home).toBe(join(root, t.id));
    expect((await stat(home)).mode & 0o777).toBe(0o700);
    const before = fake.responds.length;
    fake.ask(thread, "in-1", "fs_write", writeCard(join(home, "out.txt")));
    await tick();
    expect(fake.responds.slice(before)).toEqual([{ requestId: "in-1", behavior: "allow" }]);
    expect((await task(t.id)).status).toBe("RUNNING");
    const [audit] = await audits(t.id, "task.permission.auto");
    expect(audit).toMatchObject({ outcome: "ALLOWED", details: { tool: "fs_write", kind: "file.write", paths: [join(home, "out.txt")], grantIds: [] } });
    // A link inside the folder that points outside is outside.
    await symlink(outside, join(home, "link"));
    fake.ask(thread, "link-1", "fs_write", writeCard(join(home, "link", "x.txt")));
    await tick();
    const linked = await task(t.id);
    expect(linked).toMatchObject({ status: "NEEDS_CONFIRM", confirmation: { category: "permission", target: "fs_write：" + join(outside, "x.txt") } });
    // The executor replaces its card: the old confirmation is voided with a reason, never silently gone.
    fake.ask(thread, "out-1", "fs_write", writeCard(join(home, "..", "..", "outside", "y.txt")));
    await tick();
    const out = await task(t.id);
    expect(out.status).toBe("NEEDS_CONFIRM");
    expect(out.confirmation).toMatchObject({ category: "permission", target: "fs_write：" + join(outside, "y.txt") });
    expect(out.confirmation!.id).not.toBe(linked.confirmation!.id);
    expect(out.lastConfirmation).toMatchObject({ state: "voided", reason: "执行端要你决定的事已变化" });
    expect(fake.responds.length).toBe(before + 1);
    expect(await audits(t.id, "task.permission.auto")).toHaveLength(1);
    // The owner answers it; the task leaves NEEDS_CONFIRM and the answer is recorded.
    expect((await answerCard(t.id, out.confirmation!.id, "deny")).statusCode).toBe(200);
    expect((await task(t.id)).lastConfirmation).toMatchObject({ state: "rejected" });
  }));

  async function setAccess(id: string, mode: "existing" | "ask", evidence?: string) {
    const { withQuestions } = await import("../routes/monitor/assistant-actions.ts");
    const actor = {...user,displayName:"test",authMode:"fixture",csrfToken:"",roles:["super_admin"]} satisfies import("./domain.ts").Actor;
    await database.transaction(user, async tx => {
      const chat = await ensureMainSession(tx);
      const targets = await withQuestions(tx, await activeTargets(tx,chat,true));
      const target = targets.findIndex(t=>t.id===id)+1;
      expect(target).toBeGreaterThan(0);
      const message = mode==="existing" ? "这次别为了读取反复问我了" : "恢复询问";
      const {routingId} = await beginRouting(tx,actor,{chat,message,bot:"dev",semantic:true,primary:true,
        targets,requestId:randomUUID(),digest:"a".repeat(64)});
      const choice = {action:"task_access" as const,target,mode,evidence:evidence ?? message,ack:"测试回执"};
      await finishRouting(tx,actor,origin,routingId,choice);
      await finishRouting(tx,actor,origin,routingId,choice);
    });
  }

  it("retires only the pending read and skips new uncovered reads without impersonating the owner", () => withRoot(async (_root, outside) => {
    const { t, thread, home } = await running("核对清单");
    const read = async (id:string, path:string) => {
      fake.ask(thread,id,"Read File",JSON.stringify({path}));
      await tick();
      return task(t.id);
    };
    const path = join(outside,"a.csv");
    await writeFile(path,"1");
    const first = (await read("outside",path)).confirmation!;
    expect(first.optionalRead).toBe(true);
    await setAccess(t.id,"existing");
    expect(await audits(t.id, "task.access.preference")).toHaveLength(1);
    const before = fake.responds.length;
    await tick();
    expect((await task(t.id)).status).toBe("RUNNING");
    expect((await answerCard(t.id,first.id)).statusCode).toBe(409);
    expect((await read("repeat",path)).confirmation).toBeUndefined();
    expect((await read("inside",join(home,"totals.csv"))).confirmation).toBeUndefined();
    expect(fake.responds.slice(before)).toEqual([
      {requestId:"outside",behavior:"deny"}, {requestId:"repeat",behavior:"deny"}, {requestId:"inside",behavior:"allow"}]);
    expect(await audits(t.id,"task.permission.skipped")).toHaveLength(2);
    expect(await audits(t.id,"task.confirmation.answered")).toHaveLength(0);
    expect((await api("GET", "/grants?taskId=" + t.id)).json().items).toEqual([]);
    const closed = await database.transaction(user,tx=>tx.query("SELECT state,decision FROM monitor_confirmations WHERE task_id=$1",[t.id]));
    expect(closed.rows).toEqual([{state:"REVOKED",decision:null}]);
    await setAccess(t.id,"ask");
    expect((await read("again",path)).confirmation?.id).toBeTruthy();
  }));

  it("skips a pending data_query if its executor binding cannot be verified, without widening the data grant", () => withRoot(async () => {
    const { t, thread } = await running("核对测试记录");
    const grant = await api("POST","/grants",{taskId:t.id,kind:"action",scope:{action:"query",sources:["events"]}});
    expect((await answerCard(t.id,grant.json().confirmation.id)).statusCode).toBe(200);
    const list = async () => (await api("GET","/grants?taskId="+t.id)).json().items;
    const before = await list();
    fake.ask(thread,"gateway-read","data_query",JSON.stringify({source:"events"}));
    await tick();
    const card = (await task(t.id)).confirmation!;
    expect(card.optionalRead).toBe(true);
    await setAccess(t.id,"existing");
    await tick();
    expect((await task(t.id)).status).toBe("RUNNING");
    expect(fake.responds.at(-1)).toEqual({requestId:"gateway-read",behavior:"deny"});
    expect(await list()).toEqual(before);
    expect((await answerCard(t.id,card.id)).statusCode).toBe(409);
  }));

  it("cannot change access through a paraphrased quote or a replaced permission card", () => withRoot(async (_root,outside) => {
    const { t, thread } = await running("检查录入表");
    fake.ask(thread,"old","Read File",JSON.stringify({path:join(outside,"a.csv")}));
    await tick();
    const actor = {...user,displayName:"test",authMode:"fixture",csrfToken:"",roles:["super_admin"]} satisfies import("./domain.ts").Actor;
    const {withQuestions} = await import("../routes/monitor/assistant-actions.ts");
    const message = "能用现有的就用现有的";
    const {routingId,target}=await database.transaction(user,async tx=>{
      const chat=await ensureMainSession(tx);
      const targets=await withQuestions(tx,await activeTargets(tx,chat,true));
      const {routingId}=await beginRouting(tx,actor,{chat,message,bot:"dev",semantic:true,primary:true,
        targets,requestId:randomUUID(),digest:"a".repeat(64)});
      return {routingId,target:targets.findIndex(item=>item.id===t.id)+1};
    });
    fake.ask(thread,"replacement","Read File",JSON.stringify({path:join(outside,"b.csv")}));
    await tick();
    await database.transaction(user,tx=>finishRouting(tx,actor,origin,routingId,
      {action:"task_access",target,evidence:message,mode:"existing",ack:"测试"}));
    expect(await audits(t.id,"task.access.preference")).toHaveLength(0);
    await setAccess(t.id,"existing","别再问我");
    expect(await database.transaction(user,tx=>existingAccessOnly(tx,t.id))).toBe(false);
    expect((await task(t.id)).confirmation?.target).toContain("b.csv");
  }));

  it("keeps the scope local to this revision, respects essential cards and never converts it to an approval", () => withRoot(async (_root,outside) => {
    const { t, thread } = await running("汇总记录");
    const other = await accept("独立的另一件事");
    await setAccess(t.id,"existing");
    await database.transaction(user,async tx=>{
      expect(await existingAccessOnly(tx,other.id,1)).toBe(false);
      const request={taskId:t.id,kind:"action",scope:{action:"query",sources:["events"]}};
      expect(await ensureTaskGrant(tx,request)).toEqual({restricted:true});
      expect((await ensureTaskGrant(tx,request,"owner")).card?.category).toBe("expand_scope");
    });
    fake.ask(thread,"outside-write","fs_write",writeCard(join(outside,"total.txt")));
    await tick();
    expect((await task(t.id)).confirmations?.map(c=>c.category)).toEqual(["permission","expand_scope"]);
    expect(fake.responds.some(r=>r.requestId==="outside-write")).toBe(false);
    expect((await command(await task(t.id),"revise",{message:"按月统计"})).statusCode).toBe(200);
    expect(await database.transaction(user,tx=>existingAccessOnly(tx,t.id,2))).toBe(false);
  }));

  it("shares one confirmed read across fresh call IDs, without expanding the target or reusing an old choice", () => withRoot(async (_root, outside) => {
    const { confirmBody } = await import("../../web/monitor/src/task-control.ts");
    const { t, thread, home } = await running("反复核对原表");
    const path = join(home, "source");
    const original = join(outside, "source.csv");
    await writeFile(original, "1");
    await symlink(original, path);
    const ask = async (id: string, args: object) => {
      fake.ask(thread, id, "Read File", JSON.stringify(args));
      await tick();
      return task(t.id);
    };
    const first = (await ask("read1", { path, limit: 2 })).confirmation!;
    expect(first.taskRead).toMatchObject({ targets: [original], hours: 8 });
    const post = (card: typeof first) => api("POST", "/tasks/" + t.id + "/confirmations/" + card.id, confirmBody(card, true));
    const swap = async (target: string) => { await rm(path); await symlink(target, path); };
    await swap(join(outside, "other.csv"));
    expect((await post(first)).statusCode).toBe(409);
    await swap(original);
    const ok = await post(first);
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json().reviews.find((r: {id:string}) => r.id === first.id)).toMatchObject({ taskRead: true });
    expect((await post(first)).statusCode).toBe(409);
    const grants = (await api("GET", "/grants?taskId=" + t.id)).json().items;
    expect(grants).toHaveLength(1);
    const [grant] = grants;
    expect(grant).toMatchObject({ state: "active", sourceConfirmationId: first.id, scope: { action: "inspect", readKey: first.taskRead!.key } });
    const before = fake.responds.length;
    expect((await ask("read2", { limit: 2, path })).status).toBe("RUNNING");
    expect(fake.responds.slice(before)).toEqual([{ requestId: "read2", behavior: "allow" }]);
    expect((await audits(t.id, "task.permission.auto")).at(-1)!.details).toMatchObject({ grantIds: [grant.id] });
    // Long turns keep the same read permission, but the implicit cap still
    // applies to workspace writes and unapproved operations.
    for (let i = 0; i < 24; i++) expect((await ask("again-" + i, { path, limit: 2 })).status).toBe("RUNNING");
    expect(fake.responds.slice(before)).toHaveLength(25);
    const changed = await ask("read3", { path, limit: 5 });
    expect(changed.status).toBe("NEEDS_CONFIRM");
    expect((await answerCard(t.id, changed.confirmation!.id)).statusCode).toBe(200);
    expect((await ask("read4", { path, limit: 5 })).status).toBe("NEEDS_CONFIRM"); // legacy allow-once
    expect((await answerCard(t.id, (await task(t.id)).confirmation!.id)).statusCode).toBe(200);
    await swap(join(outside, "other.csv"));
    expect((await ask("read5", { path, limit: 2 })).status).toBe("NEEDS_CONFIRM");
    expect((await answerCard(t.id, (await task(t.id)).confirmation!.id)).statusCode).toBe(200);
    await swap(original);
    expect((await api("POST", "/grants/" + grant.id + "/revoke", {})).statusCode).toBe(200);
    expect((await ask("read6", { limit: 2, path })).confirmation).toBeUndefined();
    expect(fake.responds.at(-1)).toEqual({ requestId: "read6", behavior: "deny" });
    expect((await api("GET", "/grants?taskId=" + t.id)).json().items).toEqual([expect.objectContaining({ state: "revoked" })]);
  }));

  it("never remembers a read without a matching executor receipt, or accepts a read key for a write", () => withRoot(async (_root, outside) => {
    const { t, thread } = await running("回执丢失");
    const path = join(outside, "data");
    fake.ask(thread, "stale-review", "read", JSON.stringify({ path }));
    await tick();
    const card = (await task(t.id)).confirmation!;
    const allow = (cid: string) => api("POST", "/tasks/" + t.id + "/confirmations/" + cid, { behavior: "allow", readKey: card.taskRead!.key });
    expect((await allow(card.id)).statusCode).toBe(200);
    expect((await api("GET", "/grants?taskId=" + t.id)).json().items).toEqual([]);
    fake.ask(thread, "write1", "fs_write", writeCard(path));
    await tick();
    const write = (await task(t.id)).confirmation!;
    expect(write.taskRead).toBeUndefined();
    expect((await allow(write.id)).statusCode).toBe(409);
    expect(fake.responds.map(r => r.requestId)).not.toContain("write1");
    expect((await answerCard(t.id, write.id, "deny")).statusCode).toBe(200);
    fake.ask(thread, "write2", "fs_write", JSON.stringify({ content: "x", path }));
    await tick();
    expect((await task(t.id)).confirmation).toBeUndefined();
    expect(fake.responds.at(-1)).toEqual({ requestId: "write2", behavior: "deny" });
  }));

  it("serializes simultaneous owner requests and reuses the active scope without renewal", async () => {
    const t = await accept("重复申请同一授权");
    const request = (hours: number) => api("POST", "/grants", { taskId: t.id, kind: "action",
      scope: { action: "query", sources: ["events"] }, expiresInMs: hours * 3_600_000 });
    const [a, b] = await Promise.all([request(1), request(2)]);
    expect(a.statusCode).toBe(202);
    expect(b.json().confirmation).toEqual(a.json().confirmation);
    expect((await answerCard(t.id, a.json().confirmation.id)).statusCode).toBe(200);
    const [grant] = (await api("GET", "/grants?taskId=" + t.id)).json().items;
    const again = await request(24);
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual({ alreadyAuthorized: true, grant });
    expect((await task(t.id)).confirmation).toBeUndefined();
  });

  it("PA-02b: a wider scope needs one approval, covers only that task, and ends on revoke", () => withRoot(async (_root, outside) => {
    const { t, thread } = await running("需要写外部文件夹");
    const other = await running("另一个任务");
    for (const bad of [{ kind: "action", scope: { action: "code.merge" } }, { kind: "path", scope: { path: "/", access: "write" } },
      { kind: "path", scope: { path: "rel", access: "write" } }, { kind: "path", scope: { path: outside, access: "all" } },
      { kind: "path", scope: { path: outside, access: "write", extra: 1 } }, { kind: "path", scope: { path: outside, access: "write" }, extra: 1 }])
      expect((await api("POST", "/grants", { taskId: t.id, ...bad })).statusCode, JSON.stringify(bad)).toBe(400);
    const asked = await api("POST", "/grants", { taskId: t.id, kind: "path", scope: { path: outside, access: "write" } });
    expect(asked.statusCode).toBe(202);
    const confirmation = asked.json().confirmation;
    expect(confirmation).toMatchObject({ taskId: t.id, category: "expand_scope", revision: 1 });
    // Asking again returns the same open request.
    expect((await api("POST", "/grants", { taskId: t.id, kind: "path", scope: { path: outside, access: "write" } })).json().confirmation.id).toBe(confirmation.id);
    const shown = await task(t.id);
    expect(shown.confirmation).toMatchObject({ id: confirmation.id, category: "expand_scope", target: "读写 " + outside + "，8 小时",
      action: { kind: "permission", tool: "scope.expand", canAllow: true } });
    expect((await api("GET", "/grants?taskId=" + t.id)).json().items).toEqual([]);
    expect((await answerCard(t.id, confirmation.id, "answer")).statusCode).toBe(409);
    const ok = await answerCard(t.id, confirmation.id);
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json().confirmation).toBeUndefined();
    expect(ok.json().lastConfirmation).toMatchObject({ state: "approved" });
    expect((await answerCard(t.id, confirmation.id)).statusCode).toBe(409); // replay
    const grants = (await api("GET", "/grants?taskId=" + t.id)).json().items;
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({ kind: "path", scope: { path: outside, access: "write" }, state: "active", revision: 1, sourceConfirmationId: confirmation.id });
    // Covered now, with the grant named in the audit; the other task is not covered.
    const before = fake.responds.length;
    fake.ask(thread, "g-1", "fs_write", writeCard(join(outside, "a.txt")));
    fake.ask(other.thread, "g-2", "fs_write", writeCard(join(outside, "a.txt")));
    await tick();
    expect(fake.responds.slice(before)).toEqual([{ requestId: "g-1", behavior: "allow" }]);
    expect((await audits(t.id, "task.permission.auto")).at(-1)!.details).toMatchObject({ grantIds: [grants[0].id] });
    expect((await task(other.t.id)).status).toBe("NEEDS_CONFIRM");
    // Revoke: idempotent, open confirmations end with it, and the next card asks.
    const pending = (await api("POST", "/grants", { taskId: t.id, kind: "action", scope: { action: "test" } })).json().confirmation;
    const revoked = await api("POST", "/grants/" + grants[0].id + "/revoke", {});
    expect(revoked.statusCode, revoked.body).toBe(200);
    expect(revoked.json()).toMatchObject({ state: "revoked", reason: "授权已撤销" });
    expect((await api("POST", "/grants/" + grants[0].id + "/revoke", { reason: "再次" })).json()).toMatchObject({ state: "revoked", reason: "授权已撤销" });
    expect((await api("POST", "/grants/" + randomUUID() + "/revoke", {})).statusCode).toBe(404);
    expect((await answerCard(t.id, pending.id)).statusCode).toBe(409);
    expect((await task(t.id)).lastConfirmation).toMatchObject({ state: "voided", reason: "授权已撤销" });
    fake.ask(thread, "g-3", "fs_write", writeCard(join(outside, "b.txt")));
    await tick();
    expect((await task(t.id)).status).toBe("NEEDS_CONFIRM");
    expect(fake.responds.map(r => r.requestId)).not.toContain("g-3");
    // Denied and expired requests never become grants.
    const denied = (await api("POST", "/grants", { taskId: other.t.id, kind: "project", scope: { project: "orders" } })).json().confirmation;
    expect((await answerCard(other.t.id, denied.id, "deny")).json().lastConfirmation).toMatchObject({ state: "rejected" });
    const late = (await api("POST", "/grants", { taskId: other.t.id, kind: "project", scope: { project: "orders" } })).json().confirmation;
    expect(late.id).not.toBe(denied.id);
    await database.transaction(user, tx => tx.query("UPDATE monitor_confirmations SET expires_at=clock_timestamp() WHERE id=$1", [late.id]));
    expect((await answerCard(other.t.id, late.id)).statusCode).toBe(409);
    const expired = await task(other.t.id);
    expect(expired.lastConfirmation).toMatchObject({ state: "expired", reason: "超过有效期未处理" });
    expect(expired.confirmation?.category).not.toBe("expand_scope");
    expect((await api("GET", "/grants?taskId=" + other.t.id)).json().items).toEqual([]);
  }));

  it("PA-02b: a new revision or another executor ends grants and open confirmations", () => withRoot(async (_root, outside) => {
    const approve = async (taskId: string, scope: object) => {
      const c = (await api("POST", "/grants", { taskId, kind: "path", scope })).json().confirmation;
      expect((await answerCard(taskId, c.id)).statusCode).toBe(200);
    };
    const revised = await running("会被修改的任务");
    await approve(revised.t.id, { path: outside, access: "read" });
    const release = await database.transaction(user, tx => requestActionConfirmation(tx, {
      taskId: revised.t.id, action: "production.release", target: "v1.2",
    }));
    expect((await answerCard(revised.t.id, release.id)).statusCode).toBe(200);
    const receipt = (await task(revised.t.id)).reviews!.find(r => r.id === release.id)!;
    expect(receipt).toMatchObject({ behavior: "allow", target: "v1.2", decidedAt: expect.any(String) });
    const open = (await api("POST", "/grants", { taskId: revised.t.id, kind: "path", scope: { path: outside, access: "write" } })).json().confirmation;
    expect((await command(await task(revised.t.id), "revise", { message: "改需求" })).statusCode).toBe(200);
    expect((await api("GET", "/grants?taskId=" + revised.t.id)).json().items[0]).toMatchObject({ state: "revoked", reason: "任务需求已改为第 2 版" });
    expect((await answerCard(revised.t.id, open.id)).statusCode).toBe(409);
    expect((await task(revised.t.id)).lastConfirmation).toMatchObject({ state: "voided", reason: "任务需求已改为第 2 版" });
    expect((await task(revised.t.id)).reviews!.find(r => r.id === release.id)).toMatchObject({
      ...receipt, note: expect.stringContaining("第 2 版"),
    });

    const moved = await running("会被改派的任务");
    await approve(moved.t.id, { path: outside, access: "write" });
    const pending = (await api("POST", "/grants", { taskId: moved.t.id, kind: "action", scope: { action: "test" } })).json().confirmation;
    // PA-05 reassigns by changing the executor; whatever code does it, the trigger ends the old authorizations.
    await database.transaction(user, tx => tx.query("UPDATE monitor_tasks SET managed_bot_id='sub-other',owner_kind='sub' WHERE id=$1", [moved.t.id]));
    expect((await api("GET", "/grants?taskId=" + moved.t.id)).json().items[0]).toMatchObject({ state: "revoked", reason: "任务已改派给其他执行者" });
    expect((await answerCard(moved.t.id, pending.id)).statusCode).toBe(409);
    expect((await task(moved.t.id)).lastConfirmation).toMatchObject({ state: "voided", reason: "任务已改派给其他执行者" });
  }));

  it.each(["allow","deny"])("publishes standalone %s to the other task and chat views", async behavior => {
    const { t } = await running("核对授权回执");
    const grant = await api("POST", "/grants", { taskId:t.id, kind:"action", scope:{action:"test"} });
    const id = grant.json().confirmation.id;
    const before = (await api("GET","/tasks")).json<TaskChanges>();
    const prior = before.items.find(item=>item.id===t.id)!;
    expect(prior.confirmation?.id).toBe(id);
    expect((await answerCard(t.id,id,behavior)).statusCode).toBe(200);
    const delta = (await api("GET","/tasks?since="+before.cursor)).json<TaskChanges>();
    const changed = delta.items.find(item=>item.id===t.id);
    expect(changed).toMatchObject({status:prior.status,revision:prior.revision});
    expect(changed?.confirmation).toBeFalsy();
    expect(changed?.reviews?.find(review=>review.id===id)?.behavior).toBe(behavior);
    expect((await answerCard(t.id,id,behavior)).statusCode).toBe(409);
  });

  it("does not authorize another target sharing the first 200 characters", async () => {
    const { t } = await running("审核目标版本");
    const short = { taskId: t.id, action: "production.release" as const, target: "v".repeat(200) };
    const different = { ...short, target: short.target + "-extra" };
    const card = await database.transaction(user, tx => requestActionConfirmation(tx, short));
    expect((await answerCard(t.id, card.id)).statusCode).toBe(200);
    await expect(database.transaction(user, tx => requestActionConfirmation(tx, different))).rejects.toThrow();
    expect(await database.transaction(user, tx => consumeActionConfirmation(tx, different))).toBe(false);
    expect(await database.transaction(user, tx => consumeActionConfirmation(tx, short))).toBe(true);
  });

  it("PA-02b: code merge asks every time, even after three approvals in a row", async () => {
    const { t } = await running("合并分支");
    const merge = { taskId: t.id, action: "code.merge" as const, target: "feat/x → release", branch: "feat/x" };
    for (let i = 1; i <= 3; i++) {
      const c = await database.transaction(user, tx => requestActionConfirmation(tx, merge));
      expect((await task(t.id)).confirmation).toMatchObject({ id: c.id, category: "code_merge", target: "feat/x → release" });
      expect((await answerCard(t.id, c.id)).statusCode).toBe(200);
      expect(await database.transaction(user, tx => consumeActionConfirmation(tx, merge))).toBe(true);
      expect(await database.transaction(user, tx => consumeActionConfirmation(tx, merge))).toBe(false); // replay
    }
    // The fourth time: no grant, preference or history turns it automatic.
    const loaded = (await database.transaction(user, tx => authorizationContext(tx, "/tmp", t.id)))!;
    expect(decide({ kind: "code.merge", branch: "feat/x" }, loaded.task, loaded.ctx)).toBe("ask");
    expect(await database.transaction(user, tx => consumeActionConfirmation(tx, merge))).toBe(false);
    const fourth = await database.transaction(user, tx => requestActionConfirmation(tx, merge));
    expect((await task(t.id)).confirmation).toMatchObject({ id: fourth.id, category: "code_merge" });
    expect(new Set((await task(t.id)).reviews?.map(r => r.id)).size).toBe(3);
    expect((await answerCard(t.id, fourth.id)).statusCode).toBe(200);
    // Another branch cannot use it; the approved branch can, once.
    expect(await database.transaction(user, tx => consumeActionConfirmation(tx, { ...merge, branch: "feat/y" }))).toBe(false);
    expect(await database.transaction(user, tx => consumeActionConfirmation(tx, merge))).toBe(true);
    expect((await task(t.id)).lastConfirmation).toMatchObject({ state: "approved" });
    const recipient = await database.transaction(user, tx => requestActionConfirmation(tx, { taskId: t.id, action: "alert.recipient.change", target: "告警发给 张三" }));
    expect((await task(t.id)).confirmation).toMatchObject({ id: recipient.id, category: "alert_recipient" });
    const release = await database.transaction(user, tx => requestActionConfirmation(tx, { taskId: t.id, action: "production.release", target: "v1.2" }));
    const rule = await database.transaction(user, tx => requestActionConfirmation(tx, { taskId: t.id, action: "alert.criteria.change", target: "阈值 3→5" }));
    expect([release.category, rule.category]).toEqual(["prod_release", "alert_rule"]);
    await expect(database.transaction(user, tx => requestActionConfirmation(tx, { taskId: t.id, action: "scope.expand", target: "x" }))).rejects.toThrow();
  });

  it("PA-02b: refuses to dispatch a task whose folder is outside the root", () => withRoot(async (_root, outside) => {
    const t = await accept("文件夹被改到外面");
    await database.transaction(user, tx => tx.query("UPDATE monitor_tasks SET workspace_path=$2 WHERE id=$1", [t.id, outside]));
    await tick();
    expect(await task(t.id)).toMatchObject({ status: "FAILED", summary: "任务文件夹不在授权范围内，未派发" });
    // tick also runs unrelated jobs that just became due. No attempt of this task may reach the executor.
    expect(fake.sends.filter(s => s.sendId.startsWith(t.id))).toHaveLength(0);
    expect(await audits(t.id, "task.dispatch.refused")).toHaveLength(1);
  }));

  // ---------------------------------------------------------------- R5 line H
  const clearTaskJobs = () => database.transaction(worker, tx => tx.query(`UPDATE jobs SET status='DONE',lease_owner=NULL,lease_token=NULL,
    lease_until=NULL WHERE kind=ANY($1) AND status IN ('QUEUED','RUNNING')`, [[...TASK_JOB_KINDS]]));

  it("R5: an acceptance check stuck for 300 s does not hold up another task's pause", async () => {
    expect([...TASK_LOOP_KINDS, ...TASK_CHECK_LOOP_KINDS, ...TASK_WATCH_LOOP_KINDS].sort()).toEqual([...TASK_JOB_KINDS].sort());
    expect(TASK_LOOP_KINDS.filter(k => (TASK_CHECK_LOOP_KINDS as readonly string[]).includes(k))).toEqual([]);
    await clearTaskJobs();
    const t = await accept("R5 暂停不被验收卡住");
    await tick();
    expect((await task(t.id)).status).toBe("RUNNING");
    const other = randomUUID();
    await database.transaction(user, tx => enqueueJob(tx, { id: randomUUID(), kind: TASK_CHECK, aggregateType: "task", aggregateId: other,
      dedupeKey: "r5-check:" + other, payload: { taskId: other, userId: USER, revision: 1, holderSeq: 0, attempt: 1 } }));
    let stopping = false, checkStarted = 0, checkEnded = 0;
    let release!: () => void;
    const held = new Promise<void>(r => { release = r; });
    const started = Date.now();
    // The check stands in for a frozen command that runs its full 300 s.
    const handle = async (scope: typeof worker, job: StoredJob, signal: AbortSignal) => {
      if ((TASK_CHECK_LOOP_KINDS as readonly string[]).includes(job.kind)) {
        checkStarted ||= Date.now();
        await Promise.race([held, sleep(300_000)]);
        checkEnded = Date.now();
        await database.transaction(scope, tx => completeJob(tx, { jobId: job.id, leaseToken: job.lease_token! }));
        return;
      }
      await processTaskJob(deps(), scope, job, signal);
    };
    const opts = { database, scopes: [worker], idleMs: 20, leaseMs: 5_000, heartbeatMs: 1_000, stopped: () => stopping, handle };
    const loops = [
      runJobLoop({ ...opts, schedulerKey: "t-r5-tasks-" + started, kinds: [...TASK_LOOP_KINDS] }),
      runJobLoop({ ...opts, schedulerKey: "t-r5-checks-" + started, kinds: [...TASK_CHECK_LOOP_KINDS] }),
    ];
    try {
      while (!checkStarted && Date.now() - started < 5_000) await sleep(20);
      expect(checkStarted).toBeGreaterThan(0);
      const asked = Date.now();
      expect((await command(await task(t.id), "pause")).json()).toMatchObject({ task: { status: "PAUSING" } });
      while ((await task(t.id)).status !== "PAUSED" && Date.now() - asked < 10_000) await sleep(50);
      expect(await task(t.id)).toMatchObject({ status: "PAUSED" });
      expect(Date.now() - asked).toBeLessThan(5_000);
      expect(checkEnded).toBe(0); // the check is still running
    } finally {
      stopping = true;
      release();
      await Promise.all(loops);
    }
  }, 30_000);

  it("R5: pause and revise jobs are claimed before ordinary dispatches and polls", async () => {
    await clearTaskJobs();
    const a = await accept("R5 优先 a");
    await tick();
    const b = await accept("R5 优先 b");
    const c = await accept("R5 优先 c");
    await command(await task(a.id), "pause");
    await command(await task(b.id), "revise", { message: "改一下" });
    await database.transaction(worker, tx => tx.query("UPDATE jobs SET available_at=now()-interval '1 minute' WHERE status='QUEUED' AND kind=ANY($1)", [[...TASK_LOOP_KINDS]]));
    const claimed: { kind: string; taskId: string }[] = [];
    for (let i = 0; i < 5; i++) {
      const [job] = await database.transaction(worker, tx => claimJobs(tx, { workerId: "test", limit: 1, leaseMs: 30_000, kinds: [...TASK_LOOP_KINDS] }));
      if (job) claimed.push({ kind: job.kind, taskId: (job.payload as { taskId: string }).taskId });
    }
    // The pause of a and the revise dispatch of b come before c's first dispatch and a's poll.
    expect(claimed.slice(0, 2).map(j => j.taskId).sort()).toEqual([a.id, b.id].sort());
    expect(claimed.slice(0, 2).map(j => j.kind).sort()).toEqual(["task.dispatch", "task.pause"]);
    expect(claimed.slice(2).map(j => j.taskId)).toContain(c.id);
    await database.transaction(worker, tx => tx.query("UPDATE jobs SET status='QUEUED',lease_token=NULL,lease_owner=NULL,lease_until=NULL WHERE lease_owner='test' AND status='RUNNING'"));
    await tick();
  });

  it("R5: with a local limit of 8, 22 tasks show 8 running and 14 queued; paused and waiting ones free their slot", async () => {
    await clearTaskJobs();
    // Only these 22 tasks may be live for this member.
    await database.transaction(user, tx => tx.query("UPDATE monitor_tasks SET status='DONE' WHERE status NOT IN ('DONE','FAILED')"));
    taskMaxRunning = 8;
    try {
      const ids: string[] = [];
      for (let i = 0; i < 22; i++) ids.push((await accept(`R5 限额 ${i + 1}`)).id);
      const sent = fake.sends.length;
      await tick(400);
      expect(fake.sends.length - sent).toBe(8);
      const counts = async () => (await api("GET", "/tasks")).json<TaskChanges>().counts;
      expect(await counts()).toMatchObject({ running: 8, queued: 14 });
      const views = await Promise.all(ids.map(task));
      expect(views.filter(v => v.status === "QUEUED").every(v => v.summary === "本地排队：同时运行已达 8 项上限")).toBe(true);
      // A paused task gives its slot to the next queued one.
      const first = views.find(v => v.status === "RUNNING")!;
      await command(first, "pause");
      await tick(400);
      await tick(400);
      expect((await task(first.id)).status).toBe("PAUSED");
      expect(await counts()).toMatchObject({ running: 8, paused: 1, queued: 13 });
      // So does a task waiting for the owner's approval.
      const second = (await Promise.all(ids.map(task))).find(v => v.status === "RUNNING")!;
      fake.ask((await row(second.id)).thread_id, "r5-limit-card");
      await tick(400);
      await tick(400);
      expect((await task(second.id)).status).toBe("NEEDS_CONFIRM");
      expect(await counts()).toMatchObject({ running: 8, paused: 1, needsConfirm: 1, queued: 12 });
      expect(fake.sends.length - sent).toBe(10);
    } finally {
      taskMaxRunning = 1000;
    }
  }, 60_000);

  it("carries local clarification turns into the native conversation without executing them again", async () => {
    const actor = {...user,displayName:"test",authMode:"fixture",csrfToken:"",roles:["super_admin"]} satisfies import("./domain.ts").Actor;
    await database.transaction(user, async tx => {
      const chat=await ensureMainSession(tx);
      await tx.query("SAVEPOINT clarify_context");
      // This suite also exercises a deliberately occupied main thread. Model a free slot for this exchange.
      await tx.query("UPDATE monitor_chat_turns SET status='READY' WHERE chat_id=$1 AND status NOT IN ('READY','FAILED')",[chat]);
      await tx.query("UPDATE monitor_chats SET bot_id=$2 WHERE id=$1",[chat,"native:"+origin+"/bots/dev"]);
      const begin=async (message:string) => (await beginRouting(tx,actor,{chat,message,bot:"dev",
        semantic:true,primary:true,targets:await activeTargets(tx,chat,true),requestId:randomUUID(),digest:"a".repeat(64)})).routingId;
      const object="west wing", first="Track "+object, condition="above 65 dB";
      await finishRouting(tx,actor,origin,await begin(first),{action:"ask",text:"What level?"});
      const request=await begin(condition);
      await finishRouting(tx,actor,origin,request,{action:"work",items:[{kind:"monitor",object,quote:condition}]});
      const reply=await finishRouting(tx,actor,origin,await begin("Translate both."),{action:"chat"});
      expect(reply?.message).toContain(first);
      expect(reply?.message).toContain(condition);
      expect(reply?.message).toContain("Translate both.");
      const records=await tx.query("SELECT description FROM monitor_requests WHERE object_type=$1",[object]);
      expect(records.rows).toEqual([{description:first+"\n"+condition}]);
      expect((await tx.query("SELECT status,summary FROM monitor_tasks WHERE native_run->>'mainTurn'=$1",[request])).rows)
        .toEqual([{status:"DONE",summary:"需求已登记，监控尚未启用"}]);
      await tx.query("ROLLBACK TO SAVEPOINT clarify_context");
    });
  });

  it("binds first-turn work and spoken controls to live scoped tasks exactly once", async () => {
    const actor = {...user,displayName:"test",authMode:"fixture",csrfToken:"",roles:["super_admin"]} satisfies import("./domain.ts").Actor;
    await database.transaction(user, async tx => {
      const chat=await ensureMainSession(tx);
      await tx.query("SAVEPOINT spoken");
      const begin=async (message:string) => (await beginRouting(tx,actor,{chat,message,bot:"dev",
        semantic:true,primary:true,targets:await activeTargets(tx,chat,true),requestId:randomUUID(),digest:"a".repeat(64)})).routingId;
      const words="Create a file containing Ω";
      const first=await begin(words);
      const plan={action:"work",items:[{kind:"task",quote:words}]} as const;
      for (let i=0;i<2;i++) await finishRouting(tx,actor,origin,first,readChoice(JSON.stringify(plan)));
      const tasks=await activeTargets(tx,chat,true);
      const matches=tasks.filter(t=>t.spec.includes(words));
      expect(matches).toHaveLength(1);
      const id=matches[0]!.id, target=tasks.findIndex(t=>t.id===id)+1;
      const pause=await begin("Hold Ω");
      await finishRouting(tx,actor,origin,await begin("What does hold mean?"),{action:"pause",target,evidence:"Hold Ω"});
      expect((await getTask(tx,id))?.status).toBe("QUEUED");
      await finishRouting(tx,actor,origin,pause,{action:"pause",target,evidence:"Hold Ω"});
      // Deliver the stale snapshot without scheduling a second pending chat turn ahead of it.
      const stale=(await beginRouting(tx,actor,{chat,message:"Cancel Ω",bot:"dev",semantic:true,primary:true,targets:tasks,
        requestId:randomUUID(),digest:"a".repeat(64)})).routingId;
      await finishRouting(tx,actor,origin,stale,{action:"cancel",target,evidence:"Cancel Ω"});
      expect((await getTask(tx,id))?.status).toBe("PAUSED");
      const resume=await begin("Ωを再開");
      await finishRouting(tx,actor,origin,resume,{action:"resume",target:1,evidence:"Ωを再開"});
      expect((await getTask(tx,id))?.status).toBe("QUEUED");
      await tx.query("ROLLBACK TO SAVEPOINT spoken");
    });
  });

  it("grounds both reply paths in the latest task revision and rejects a stale in-flight answer", async () => {
    const actor = {...user,displayName:"test",authMode:"fixture",csrfToken:"",roles:["super_admin"]} satisfies import("./domain.ts").Actor;
    await database.transaction(user, async tx => {
      await tx.query("SAVEPOINT chat_receipt");
      const chat=await createMainBotSession(tx,randomUUID());
      const sibling=await createMainBotSession(tx,randomUUID());
      await tx.query("UPDATE monitor_chats SET bot_id=$2 WHERE id=$1",[chat,"native:"+origin+"/bots/dev"]);
      const begin=async (message:string) => (await beginRouting(tx,actor,{chat,message,bot:"dev",
        semantic:true,primary:true,targets:await activeTargets(tx,chat,true),requestId:randomUUID(),digest:"a".repeat(64)})).routingId;
      const request="生成一张随机表格";
      await finishRouting(tx,actor,origin,await begin(request),{action:"work",items:[{kind:"task",quote:request}]});
      const [task]=await activeTargets(tx,chat,true);
      const id=task!.id;
      const pending=await conversationTasks(tx,chat);
      expect(pending.未结束).toMatchObject([{status:"QUEUED"}]);
      const check=await begin("手头忙吗");
      await tx.query(`UPDATE monitor_chat_turns SET routing=routing||jsonb_build_object('shortAnswer',true,'taskDigest',$2::text)
        WHERE id=$1`,[check,requestDigest(pending)]);
      const keys=[ORG,PROJECT,USER,id];
      await tx.query(`INSERT INTO monitor_task_acceptance_criteria (organization_id,project_id,user_id,task_id,task_revision,checks,rework_budget,workspace_path)
        VALUES ($1,$2,$3,$4,1,'[{"kind":"file_exists","path":"private/example.csv"}]',1,'/tmp/private')`,keys);
      await tx.query(`INSERT INTO monitor_task_acceptance_results (organization_id,project_id,user_id,task_id,id,task_revision,attempt,verdict,checks)
        VALUES ($1,$2,$3,$4,gen_random_uuid(),1,1,'PASSED','[]')`,keys);
      await tx.query("UPDATE monitor_tasks SET status='DONE',attempt=1,acceptance='PASSED',summary='验收通过' WHERE id=$1",[id]);
      const current=await conversationTasks(tx,chat);
      expect(current).toEqual({未结束:[],最近结束:[{title:task!.title,status:"DONE",已验收文件:["example.csv"]}]});
      expect(await conversationTasks(tx,sibling)).toEqual({未结束:[],最近结束:[]});
      expect(await activeTargets(tx,chat,true)).toEqual([]);
      await finishRouting(tx,actor,origin,check,{action:"answer",text:"还在生成表格。"});
      const reread=await tx.query("SELECT answer,routing FROM monitor_chat_turns WHERE id=$1",[check]);
      expect(reread.rows[0]).toMatchObject({answer:null,routing:{state:"start",rechecked:true}});
      await finishRouting(tx,actor,origin,check,{action:"list"});
      const reply=await finishRouting(tx,actor,origin,await begin("回顾一下"),{action:"chat"});
      expect(reply?.message).toContain('我来做「生成一张随机表格」');
      expect(reply?.message).toContain("当前没有进行中或暂停的任务");
      expect(reply?.message).toContain("example.csv");
      expect(reply?.message).not.toContain("private/");
      await tx.query(`INSERT INTO monitor_task_revisions (organization_id,project_id,user_id,task_id,revision,spec,request_id)
        VALUES ($1,$2,$3,$4,2,'改列名',$5)`,[...keys,randomUUID()]);
      await tx.query("UPDATE monitor_tasks SET status='QUEUED',revision=2,acceptance='NONE' WHERE id=$1",[id]);
      expect(await conversationTasks(tx,chat)).toEqual(pending);
      await tx.query("ROLLBACK TO SAVEPOINT chat_receipt");
    });
  });

  it("follows up on the linked failed task in place, without exposing it to another conversation", async () => {
    const actor = { ...user, displayName:"test", authMode:"fixture", csrfToken:"", roles:["super_admin"] } satisfies import("./domain.ts").Actor;
    await database.transaction(user, async tx => {
      await tx.query("SAVEPOINT task_chat");
      const parent = await ensureMainSession(tx);
      const chat = randomUUID();
      const {task} = await acceptTask(tx, {message:"整理会议记录", requestId:randomUUID(), sessionId:parent}, null);
      await tx.query(`INSERT INTO monitor_chats (organization_id,project_id,user_id,id,title,kind,task_id,owner_bot,parent_chat_id)
        SELECT organization_id,project_id,user_id,$2,title,'sub',id,'notes',parent_chat_id FROM monitor_tasks WHERE id=$1`, [task.id,chat]);
      await tx.query("UPDATE monitor_tasks SET chat_id=$2,owner_kind='sub',status='FAILED',summary='缺少原文' WHERE id=$1", [task.id,chat]);
      expect((await activeTargets(tx,parent,true)).some(t => t.id === task.id)).toBe(false);
      expect(await activeTargets(tx,chat,true)).toMatchObject([{id:task.id,linked:true}]);
      const begin = async (message:string) => (await beginRouting(tx,actor,{chat,message,bot:"dev",
        semantic:true,primary:true,targets:await activeTargets(tx,chat,true),requestId:randomUUID(),digest:"a".repeat(64)})).routingId;
      await finishRouting(tx,actor,origin,await begin("怎么没做成？"),{action:"progress",target:1});
      expect(await getTask(tx,task.id)).toMatchObject({status:"FAILED",revision:1});
      const delta = "只列三条结论";
      const update = await begin(delta);
      await finishRouting(tx,actor,origin,update,{action:"update",target:1,delta});
      expect(await getTask(tx,task.id)).toMatchObject({status:"QUEUED",revision:2,sessionId:chat,originalRequest:"整理会议记录",request:expect.stringContaining(delta)});
      expect((await activeTargets(tx,chat,true)).map(t=>t.id)).toEqual([task.id]);
      await tx.query("ROLLBACK TO SAVEPOINT task_chat");
    });
  });

  it("keeps delivered versions readable and binds edits and new tasks to the exact verified file in this chat", () => withRoot(async root => {
    const actor={...user,displayName:"test",authMode:"fixture",csrfToken:"",roles:["super_admin"]} satisfies import("./domain.ts").Actor;
    await database.transaction(user,async tx=>{
      await tx.query("SAVEPOINT versions");
      const chat=await createMainBotSession(tx,randomUUID()), other=await createMainBotSession(tx,randomUUID());
      const {task}=await acceptTask(tx,{requestId:randomUUID(),sessionId:chat,message:"制作表格"},null);
      const keys=[ORG,PROJECT,USER,task.id], child=randomUUID(), name="random.csv";
      await tx.query(`INSERT INTO monitor_chats (organization_id,project_id,user_id,id,title,kind,task_id,owner_bot,parent_chat_id)
        VALUES ($1,$2,$3,$5,'表格','sub',$4,'test',$6)`,[...keys,child,chat]);
      const deliver=async (revision:number,folder:string,text:string)=>{
        await writeFile(join(folder,name),text);
        await tx.query(`INSERT INTO monitor_task_acceptance_criteria (organization_id,project_id,user_id,task_id,task_revision,checks,rework_budget,workspace_path)
          VALUES ($1,$2,$3,$4,$5,$6,1,$7)`,[...keys,revision,JSON.stringify([{kind:"file_exists",path:name}]),folder]);
        await tx.query(`INSERT INTO monitor_task_acceptance_results (organization_id,project_id,user_id,task_id,id,task_revision,attempt,verdict,checks)
          VALUES ($1,$2,$3,$4,$5,$6,$6,'PASSED','[]')`,[...keys,randomUUID(),revision]);
        await tx.query(`UPDATE monitor_tasks SET status='DONE',acceptance='PASSED',attempt=$2,workspace_path=$3,owner_kind='sub',chat_id=$4
          WHERE id=$1`,[task.id,revision,folder,child]);
        return (await deliveredFiles(tx,chat))[0]!;
      };
      const original=join(root,task.id);
      await mkdir(original,{recursive:true});
      const first=await deliver(1,original,"id\n1");
      expect(first).toMatchObject({taskId:task.id,name,revision:1});
      expect(await deliveredFiles(tx,other,first)).toEqual([]);
      const read=async (f:DeliveredFile)=>(await readDelivery(root,(await deliveryFile(tx,f.deliveryId,f.index,chat))!))?.bytes.toString();
      const begin=async (message:string,quote?:DeliveredFile,session=chat)=>{
        const reply=quote && {author:"moni",text:"文件："+quote.name,file:{deliveryId:quote.deliveryId,index:quote.index}};
        const {routingId:id}=await beginRouting(tx,actor,{chat:session,bot:"dev",message,semantic:true,primary:true,
          ...(reply ? {reply} : {}),targets:await activeTargets(tx,session,true),requestId:randomUUID(),digest:"a".repeat(64)});
        const files=await deliveredFiles(tx,chat,quote);
        await tx.query("UPDATE monitor_chat_turns SET routing=routing||$2::jsonb WHERE id=$1",[id,{files}]);
        return id;
      };
      const revisionOf=async (id:string)=>(await tx.query<{workspace_id:string;file_inputs:TaskInput[];spec:string}>(`
        SELECT workspace_id,file_inputs,spec FROM monitor_task_revisions WHERE task_id=$1 ORDER BY revision DESC LIMIT 1`,[id])).rows[0]!;
      const edit=(id:string,quote:string,source=1)=>finishRouting(tx,actor,origin,id,{action:"work",items:[{kind:"edit",source,quote}]});
      const change="多一列 city";
      await edit(await begin(change,undefined,other),change);
      await edit(await begin(change),change,99);
      expect((await getTask(tx,task.id))?.revision).toBe(1);
      const id=await begin(change);
      await edit(id,change);
      await edit(id,change);
      expect(await getTask(tx,task.id)).toMatchObject({revision:2,status:"QUEUED"});
      const rev=await revisionOf(task.id);
      expect(rev.workspace_id).not.toBe(task.id);
      expect(rev.file_inputs).toMatchObject([{deliveryId:first.deliveryId,path:name,revision:1,edit:true}]);
      const folder=await stageInputs(tx,root,rev.workspace_id,rev.file_inputs);
      expect(await readFile(join(folder,name),"utf8")).toBe("id\n1");
      expect((await stat(join(folder,name))).mtimeMs).toBe(0);
      const second=await deliver(2,folder,"id,city\n1,杭州");
      expect(await read(first)).toBe("id\n1");
      expect(await read(second)).toBe("id,city\n1,杭州");
      const preview=await begin("查一下旧表的表头");
      await finishRouting(tx,actor,origin,preview,{action:"file",source:2,view:"columns"},root);
      const viewed=(await tx.query("SELECT routing FROM monitor_chat_turns WHERE id=$1",[preview])).rows[0]!.routing;
      expect(viewed).toMatchObject({action:"file",filePreview:"id",viewedFile:{file:{deliveryId:first.deliveryId,index:0}}});
      const conflict=await begin("看表头",first);
      await finishRouting(tx,actor,origin,conflict,{action:"file",source:2,view:"columns"},root);
      expect((await tx.query("SELECT routing FROM monitor_chat_turns WHERE id=$1",[conflict])).rows[0]!.routing)
        .toMatchObject({state:"start",rechecked:true});
      const quote="单独导出清单";
      const separate=async (turn:string,source:number)=>finishRouting(tx,actor,origin,turn,{action:"work",items:[{kind:"task",quote,inputs:[source]}]});
      await separate(await begin(quote,first),2); // Conflicts with the explicitly quoted v1.
      expect(await activeTargets(tx,chat,true)).toHaveLength(0);
      await separate(await begin(quote),1);
      const [next]=await activeTargets(tx,chat,true);
      expect(next!.id).not.toBe(task.id);
      const {file_inputs}=await revisionOf(next!.id);
      expect(file_inputs).toMatchObject([{deliveryId:second.deliveryId,revision:2,edit:false}]);
      const copy=await stageInputs(tx,root,next!.id,file_inputs);
      expect(await readFile(join(copy,file_inputs[0]!.path),"utf8")).toBe("id,city\n1,杭州");
      const branch="基于本次引用的旧版加备注";
      await edit(await begin(branch,first),branch);
      expect((await getTask(tx,task.id))?.revision).toBe(3);
      const third=await revisionOf(task.id);
      expect(third.spec).not.toContain(change);
      expect(third.file_inputs[0]!.deliveryId).toBe(first.deliveryId);
      await sleep(10);
      await writeFile(join(original,name),"replacement");
      await expect(stageInputs(tx,root,third.workspace_id,third.file_inputs)).rejects.toThrow("INPUT_UNAVAILABLE");
      await expect(stat(join(root,third.workspace_id))).rejects.toMatchObject({code:"ENOENT"});
      expect(await read(second)).toBe("id,city\n1,杭州");
      await tx.query("ROLLBACK TO SAVEPOINT versions");
    });
  }));

  it("rechecks new work against unseen or revised tasks, updates the same result and keeps independent work separate", async () => {
    const actor={...user,displayName:"test",authMode:"fixture",csrfToken:"",roles:["super_admin"]} satisfies import("./domain.ts").Actor;
    await database.transaction(user,async tx=>{
      await tx.query("SAVEPOINT intent");
      const chat=await createMainBotSession(tx,randomUUID());
      await tx.query("UPDATE monitor_chats SET bot_id=$2 WHERE id=$1",[chat,"native:"+origin+"/bots/dev"]);
      const begin=async (message:string)=>(await beginRouting(tx,actor,{chat,bot:"dev",message,semantic:true,primary:true,
        targets:await activeTargets(tx,chat,true),requestId:randomUUID(),digest:"a".repeat(64)})).routingId;
      const first=await begin("核对两份报表");
      const beforeFirst=await activeTargets(tx,chat,true);
      const pending=async (id:string)=>(await tx.query("SELECT routing FROM monitor_chat_turns WHERE id=$1",[id])).rows[0]?.routing;
      await finishRouting(tx,actor,origin,first,{action:"inspect"});
      // Deliver the stale snapshot without scheduling a second pending chat turn ahead of it.
      const change=(await beginRouting(tx,actor,{chat,message:"按更新时间去重",bot:"dev",semantic:true,primary:true,targets:beforeFirst,
        requestId:randomUUID(),digest:"a".repeat(64)})).routingId;
      await finishRouting(tx,actor,origin,change,{action:"lookup"});
      expect(await pending(change)).toMatchObject({state:"start",rechecked:true});
      const beforeRevision=await activeTargets(tx,chat,true);
      const id=(await activeTargets(tx,chat,true))[0]!.id;
      await finishRouting(tx,actor,origin,change,{action:"update",target:1,delta:"按更新时间去重"});
      expect(await pending(change)).toMatchObject({action:"update",taskId:id});
      // Deliver the stale snapshot without scheduling a second pending chat turn ahead of it.
      const separate=(await beginRouting(tx,actor,{chat,message:"另存一份说明",bot:"dev",semantic:true,primary:true,targets:beforeRevision,
        requestId:randomUUID(),digest:"a".repeat(64)})).routingId;
      const plan={action:"work",items:[{kind:"task",quote:"另存一份说明"}]} as const;
      await finishRouting(tx,actor,origin,separate,readChoice(JSON.stringify(plan)));
      expect(await pending(separate)).toMatchObject({state:"start",rechecked:true});
      await finishRouting(tx,actor,origin,await begin("只保留更新较晚的记录"),{action:"same",target:1,evidence:"按更新时间去重"});
      expect(await activeTargets(tx,chat,true)).toMatchObject([{id,revision:2,spec:expect.stringContaining("按更新时间去重")}]);
      await finishRouting(tx,actor,origin,separate,readChoice(JSON.stringify(plan)));
      expect(await activeTargets(tx,chat,true)).toHaveLength(2);
      const delta="原表增加来源列",fresh="导出另一份清单";
      const target=(await activeTargets(tx,chat,true)).findIndex(t=>t.id===id)+1;
      const mixed=await begin(delta+"。"+fresh);
      const decide=(index:number)=>readChoice(JSON.stringify({action:"work",items:[
        {kind:"update",target:index,quote:delta},{kind:"task",quote:fresh}]}));
      await finishRouting(tx,actor,origin,mixed,decide(99));
      expect(await activeTargets(tx,chat,true)).toHaveLength(2);
      expect((await getTask(tx,id))?.revision).toBe(2);
      await finishRouting(tx,actor,origin,mixed,decide(target));
      const tasks=await activeTargets(tx,chat,true);
      expect(tasks).toHaveLength(3);
      const revised=tasks.find(t=>t.id===id)!;
      expect(revised.revision).toBe(3);
      expect(revised.spec).toContain(delta);
      expect(revised.spec).not.toContain(fresh);
      await tx.query("ROLLBACK TO SAVEPOINT intent");
    });
  });

  // Merge of release ba912c3 (X20): a consolidated update is still a change the owner said, so its revision records them.
  it("X20 merge: a consolidated update records the owner's words as the new revision's requirement", async () => {
    const actor={...user,displayName:"test",authMode:"fixture",csrfToken:"",roles:["super_admin"]} satisfies import("./domain.ts").Actor;
    await database.transaction(user,async tx=>{
      await tx.query("SAVEPOINT x20");
      const chat=await createMainBotSession(tx,randomUUID());
      await tx.query("UPDATE monitor_chats SET bot_id=$2 WHERE id=$1",[chat,"native:"+origin+"/bots/dev"]);
      const {task}=await acceptTask(tx,{requestId:randomUUID(),sessionId:chat,message:"做一张考勤表"},null);
      await tx.query("UPDATE monitor_task_revisions SET spec=$2 WHERE task_id=$1 AND revision=1",[task.id,"甲".repeat(MAX_SPEC-10)]);
      const said="再加一列部门";
      const {routingId:turn}=await beginRouting(tx,actor,{chat,bot:"dev",message:said,semantic:true,primary:true,
        targets:await activeTargets(tx,chat,true),requestId:randomUUID(),digest:"a".repeat(64)});
      await finishRouting(tx,actor,origin,turn,{action:"update",target:1,delta:said,consolidated:"考勤表：含工号、部门两列。"});
      expect((await tx.query("SELECT answer FROM monitor_chat_turns WHERE id=$1",[turn])).rows[0]!.answer).toBe("好，加上了。");
      expect((await tx.query("SELECT spec FROM monitor_task_revisions WHERE task_id=$1 AND revision=2",[task.id])).rows[0]!.spec).toBe("考勤表：含工号、部门两列。");
      expect((await tx.query("SELECT source_id,speaker,role,body FROM monitor_task_sources WHERE task_id=$1 AND revision=2",[task.id])).rows)
        .toContainEqual({source_id:turn,speaker:"user",role:"requirement",body:said});
      await tx.query("ROLLBACK TO SAVEPOINT x20");
    });
  });

  it("a repeat binds one numbered delivery and cannot also select input files", () => {
    const item = { kind:"task", quote:"用原表重新算一份", repeatOf:2 };
    const decode = (fields:object) => readChoice(JSON.stringify({action:"work",items:[{...item,...fields}]}));
    expect(decode({})).toEqual({action:"work",items:[item]});
    for (const fields of [{repeatOf:"2"},{repeatOf:0},{repeatOf:1.5},{inputs:[1]}]) expect(decode(fields)).toBeUndefined();
  });

  // The real Pa2/Pb probes cover the semantic decision. Here the router supplies
  // its action explicitly and we check which task, version, and input it executes.
  it("probe Pa2: executes a file task while chat answers create no task", async () => {
    const actor={...user,displayName:"test",authMode:"fixture",csrfToken:"",roles:["super_admin"]} satisfies import("./domain.ts").Actor;
    await database.transaction(user,async tx=>{
      await tx.query("SAVEPOINT pa2");
      const chat=await createMainBotSession(tx,randomUUID());
      await tx.query("UPDATE monitor_chats SET bot_id=$2 WHERE id=$1",[chat,"native:"+origin+"/bots/dev"]);
      const table="\n客户|行标|序号|更新时间\n甲|V1|12|2026-12-03T02:00Z\n甲|V2|9|2026-12-03T10:00+08:00";
      const said=async (message:string,work=false)=>{
        const {routingId:turn}=await beginRouting(tx,actor,{chat,bot:"dev",message,semantic:true,primary:true,
          targets:await activeTargets(tx,chat,true),requestId:randomUUID(),digest:"a".repeat(64)});
        await finishRouting(tx,actor,origin,turn,work ? {action:"work",items:[{kind:"task",quote:message}]} : {action:"chat"});
        // A chat reply would hold the conversation; the next message is routed on its own.
        return (await tx.query("UPDATE monitor_chat_turns SET status='READY' WHERE id=$1 RETURNING routing->>'action' AS action",[turn])).rows[0]!.action;
      };
      expect(await said("帮我把下面的表按客户去重：按更新时间取最新，时间相同时取序号最小，缺失单行核对。输出行标到 result.json。"+table,true)).toBe("work");
      expect((await activeTargets(tx,chat,true)).map(t=>t.spec)).toEqual([expect.stringContaining("甲|V2|9|")]);
      // A table to talk about, a .json question without a table, and a table to show here stay in chat.
      expect(await said("这张表里有几个客户？"+table)).toBe("chat");
      expect(await said("result.json 一般写成什么格式？")).toBe("chat");
      expect(await said("把下面的表按客户去重，直接发给我看"+table)).toBe("chat");
      expect(await activeTargets(tx,chat,true)).toHaveLength(1);
      await tx.query("ROLLBACK TO SAVEPOINT pa2");
    });
  });

  it("probe Pb: independent outputs keep the original task and distinguish a quoted input from an edit", () => withRoot(async root => {
    const actor={...user,displayName:"test",authMode:"fixture",csrfToken:"",roles:["super_admin"]} satisfies import("./domain.ts").Actor;
    await database.transaction(user,async tx=>{
      await tx.query("SAVEPOINT pb");
      const chat=await createMainBotSession(tx,randomUUID());
      const {task}=await acceptTask(tx,{requestId:randomUUID(),sessionId:chat,message:"按客户分组取最新，输出行标到 result.json"},null);
      const keys=[ORG,PROJECT,USER,task.id], child=randomUUID(), folder=join(root,task.id);
      await tx.query(`INSERT INTO monitor_chats (organization_id,project_id,user_id,id,title,kind,task_id,owner_bot,parent_chat_id)
        VALUES ($1,$2,$3,$5,'选行','sub',$4,'test',$6)`,[...keys,child,chat]);
      await mkdir(folder,{recursive:true});
      await writeFile(join(folder,"result.json"),'{"keep":["U1"]}');
      await tx.query(`INSERT INTO monitor_task_acceptance_criteria (organization_id,project_id,user_id,task_id,task_revision,checks,rework_budget,workspace_path)
        VALUES ($1,$2,$3,$4,1,$5,1,$6)`,[...keys,JSON.stringify([{kind:"file_exists",path:"result.json"}]),folder]);
      await tx.query(`INSERT INTO monitor_task_acceptance_results (organization_id,project_id,user_id,task_id,id,task_revision,attempt,verdict,checks)
        VALUES ($1,$2,$3,$4,$5,1,1,'PASSED','[]')`,[...keys,randomUUID()]);
      await tx.query(`UPDATE monitor_tasks SET status='DONE',acceptance='PASSED',attempt=1,workspace_path=$2,owner_kind='sub',chat_id=$3
        WHERE id=$1`,[task.id,folder,child]);
      const [file]=await deliveredFiles(tx,chat);
      // A visible file by itself proves neither the source table nor an independently verified rule.
      expect(file).toBeDefined();
      const message="用原表重新算一份";
      expect(await planWork(tx,actor,{id:randomUUID(),chat_id:chat,message,reply_to:null,
        routing:{candidates:[],files:[file!]}},[{kind:"task",quote:message,repeatOf:1}],"dev")).toBeUndefined();
      const route=async (message:string,kind:"task"|"edit",quote?:DeliveredFile)=>{
        const reply=quote && {author:"moni",text:"文件："+quote.name,file:{deliveryId:quote.deliveryId,index:quote.index}};
        const {routingId:id}=await beginRouting(tx,actor,{chat,bot:"dev",message,semantic:true,primary:true,...(reply ? {reply} : {}),
          targets:await activeTargets(tx,chat,true),requestId:randomUUID(),digest:"a".repeat(64)});
        await tx.query("UPDATE monitor_chat_turns SET routing=routing||$2::jsonb WHERE id=$1",[id,{files:await deliveredFiles(tx,chat,quote)}]);
        await finishRouting(tx,actor,origin,id,{action:"work",items:[kind==="edit" ? {kind,source:1,quote:message} : {kind,quote:message,...(quote ? {inputs:[1]} : {})}]});
        return (await tx.query("SELECT routing->>'action' AS action FROM monitor_chat_turns WHERE id=$1",[id])).rows[0]!.action;
      };
      const newTasks=async ()=>(await tx.query<{id:string;spec:string;file_inputs:TaskInput[]}>(`SELECT t.id,r.spec,r.file_inputs FROM monitor_tasks t
        JOIN monitor_task_revisions r ON r.task_id=t.id AND r.revision=t.revision WHERE t.parent_chat_id=$1 AND t.id<>$2 ORDER BY t.created_at`,[chat,task.id])).rows;
      // A file-only task has no user-supplied table or grouping to inherit. Request a new
      // planning decision, without creating a task that would have only structural checks.
      expect(await route("同一张表，改按下单时间取最新，时间相同时取序号最小，缺失单行核对，再做一份，输出行标到 result.json。","task")).toBeNull();
      expect(await newTasks()).toHaveLength(0);
      expect(await route("按客户分组，按下单时间取最新，时间相同时取序号最小，缺失单行核对。输出行标到 result.json。\n客户|行标|序号|下单时间\n甲|U1|1|2026-12-01T09:00Z","task")).toBe("work");
      expect(await getTask(tx,task.id)).toMatchObject({revision:1,status:"DONE"});
      expect((await newTasks()).map(t=>[t.spec.includes("按下单时间取最新"),t.file_inputs])).toEqual([[true,[]]]);
      // 再做一份 on a quoted file card: a new task with that file as its input copy (the delivered file stays).
      expect(await route("这个再做一份英文版","task",file)).toBe("work");
      expect((await newTasks()).at(-1)!.file_inputs).toMatchObject([{deliveryId:file!.deliveryId,edit:false}]);
      expect(await getTask(tx,task.id)).toMatchObject({revision:1,status:"DONE"});
      // Words that change that result (no 再做一份) still edit it.
      expect(await route("多一列 city","edit")).toBe("update");
      expect((await getTask(tx,task.id))?.revision).toBe(2);
      await tx.query("ROLLBACK TO SAVEPOINT pb");
    });
  }));

  it("records unexpected tool use once, even after a failed poll or a handover, and skips plain text", async () => {
    const actor={...user,displayName:"test",authMode:"fixture",csrfToken:"",roles:["super_admin"]} satisfies import("./domain.ts").Actor;
    await database.transaction(user,async tx=>{
      await tx.query("SAVEPOINT main_tools");
      const chat=await createMainBotSession(tx,randomUUID());
      await tx.query("UPDATE monitor_chats SET bot_id=$2 WHERE id=$1",[chat,"native:"+origin+"/bots/dev"]);
      for (const mode of ["text","failure","transfer"]) {
        const {routingId:turn}=await beginRouting(tx,actor,{chat,bot:"dev",message:mode,semantic:true,primary:true,
          targets:await activeTargets(tx,chat,true),requestId:randomUUID(),digest:"a".repeat(64)});
        await finishRouting(tx,actor,origin,turn,{action:"chat"});
        const receipt=async()=> (await tx.query("SELECT id,status FROM monitor_tasks WHERE request_id=$1",["main-query:"+turn])).rows;
        expect(await receipt()).toEqual([]);
        await tx.query("UPDATE monitor_chat_turns SET status='WORKING',native_run=$2 WHERE id=$1",
          [turn,{steps:mode==="text"?[]:[{tool:"read_file",label:"读取文件"}]}]);
        await syncMainQuery(tx,turn);
        if (mode==="text") expect(await receipt()).toEqual([]);
        else {
          const task=(await receipt())[0]!;
          expect(task.status).toBe("RUNNING");
          if (mode==="transfer") {
            expect((await delegateMainTurn(tx,chat,turn,mode))?.id).toBe(task.id);
            expect(await delegateMainTurn(tx,chat,turn,mode)).toBeUndefined();
            expect((await tx.query("SELECT 1 FROM jobs WHERE payload->>'taskId'=$1",[task.id])).rowCount).toBe(1);
          }
        }
        await tx.query("UPDATE monitor_chat_turns SET status='FAILED',native_run=NULL WHERE id=$1",[turn]);
        await syncMainQuery(tx,turn);
        expect((await receipt()).map(t=>t.status)).toEqual(mode==="text"?[]:[mode==="failure"?"FAILED":"QUEUED"]);
      }
      await tx.query("ROLLBACK TO SAVEPOINT main_tools");
    });
  });

  it.each(["main", "manual"])("recovers a pre-upgrade streamed lookup through revision in a %s chat, ignores stale polls and recovers only actual searches", async kind => {
    const actor = { ...user, displayName:"test", authMode:"fixture", csrfToken:"", roles:["super_admin"] } satisfies import("./domain.ts").Actor;
    await database.transaction(user, async tx => {
      await tx.query("SAVEPOINT main_query");
      const main = await ensureMainSession(tx);
      const chat = kind === "main" ? main : await createMainBotSession(tx, randomUUID());
      await tx.query("UPDATE monitor_chat_turns SET status='READY' WHERE chat_id=$1 AND status NOT IN ('READY','FAILED')",[chat]);
      await tx.query("UPDATE monitor_chats SET bot_id=$2,thread_id=$3 WHERE id=$1",[chat,"native:"+origin+"/bots/dev",randomUUID()]);
      const begin = async (message: string, original?: string) => (await beginRouting(tx,actor,{message,chat,bot:"dev",...(original ? {original} : {}),
        primary:!original,semantic:true,targets:await activeTargets(tx,chat,true),requestId:randomUUID(),digest:"a".repeat(64)})).routingId;
      // Already-running main-thread queries from before research delegation still finish in place.
      const legacyStart = async (message:string) => {
        const id = await begin(message);
        await tx.query(`UPDATE monitor_chat_turns SET status='WORKING', routing='{"action":"search","state":"done"}' WHERE id=$1`,[id]);
        await syncMainQuery(tx,id);
        return id;
      };
      const first = await legacyStart("What happened this week?");
      const receipt = async (turn: string) => (await tx.query<{id:string;status:string;revision:number;chat_id:string|null}>(
        "SELECT id,status,revision,chat_id FROM monitor_tasks WHERE native_run->>'mainTurn'=$1",[turn])).rows;
      const [task] = await receipt(first);
      expect(task).toMatchObject({status:"RUNNING",revision:1,chat_id:null});
      expect((await tx.query("SELECT parent_chat_id FROM monitor_tasks WHERE id=$1",[task!.id])).rows).toEqual([{parent_chat_id:chat}]);
      if (kind === "manual") expect((await activeTargets(tx, main, true)).some(t => t.id === task!.id)).toBe(false);
      expect((await activeTargets(tx,chat,true)).some(t=>t.id===task!.id)).toBe(false);
      const run = {publicLookup:true,conversation:true,request:randomUUID(),since:1,steps:[{tool:"web_search",label:"搜索网页"}]};
      await tx.query("UPDATE monitor_chat_turns SET status='WORKING',native_run=$2 WHERE id=$1",[first,run]);
      await syncMainQuery(tx, first);
      const edit = await begin("按时间排序",first);
      // The semantic router independently reviews the relation before it can amend.
      await finishRouting(tx,actor,origin,edit,{action:"refine",order:"desc"});
      const replacement = await finishRouting(tx,actor,origin,edit,{action:"refine",order:"desc"});
      expect(replacement).toMatchObject({original:first});
      await tx.query("UPDATE monitor_chat_turns SET status='WORKING',native_run=$2 WHERE id=$1",[edit,run]);
      await syncMainQuery(tx, edit);
      await syncMainQuery(tx, first);
      await tx.query("UPDATE monitor_chat_turns SET status='READY',answer='查询结果' WHERE id=$1",[edit]);
      await syncMainQuery(tx, edit);
      expect(await receipt(edit)).toEqual([{...task,status:"DONE",revision:2}]);
      expect(await receipt(first)).toHaveLength(0);
      expect(await getTask(tx,task!.id)).toMatchObject({mainQuery:true,request:expect.stringContaining("按时间排序")});
      expect((await tx.query("SELECT 1 FROM jobs WHERE payload->>'taskId'=$1",[task!.id])).rowCount).toBe(0);

      const legacy = randomUUID(), plain = randomUUID();
      for (const id of [legacy,plain]) {
        await tx.query(`INSERT INTO monitor_chat_turns
          (organization_id,project_id,user_id,chat_id,id,request_id,request_digest,message,status,answer,native_run)
          VALUES ($1,$2,$3,$4,$5,$6,$7,'新闻','READY','有结果',$8)`,
          [ORG,PROJECT,USER,chat,id,randomUUID(),"a".repeat(64),{steps:id===legacy ? run.steps : []}]);
      }
      await backfillMainQueries(tx);
      await backfillMainQueries(tx);
      expect(await receipt(legacy)).toMatchObject([{status:"DONE",revision:1}]);
      expect(await receipt(plain)).toHaveLength(0);
      expect(await receipt(edit)).toHaveLength(1);

      const failed = await legacyStart("Find the latest release");
      await tx.query("UPDATE monitor_chat_turns SET status='FAILED',answer='连接中断',native_run=NULL WHERE id=$1",[failed]);
      await syncMainQuery(tx, failed);
      expect(await receipt(failed)).toMatchObject([{status:"FAILED",revision:1}]);
      await tx.query("ROLLBACK TO SAVEPOINT main_query");
    });
  });

  it("revises an active public lookup in place, fencing out late replies and duplicate routing", async () => {
    const actor = { ...user, displayName:"test", authMode:"fixture", csrfToken:"", roles:["super_admin"] } satisfies import("./domain.ts").Actor;
    await database.transaction(user, async tx => {
      const chat = await ensureMainSession(tx);
      await tx.query("SAVEPOINT lookup_test");
      const original = randomUUID();
      const thread = randomUUID();
      await tx.query("UPDATE monitor_chats SET bot_id=$2,thread_id=$3 WHERE id=$1",[chat,"native:"+origin+"/bots/dev",thread]);
      const run = {conversation:true,request:"first-request",since:1,steps:[{label:"搜索网页",result:"成功"}]};
      await tx.query(`INSERT INTO monitor_chat_turns
        (organization_id,project_id,user_id,chat_id,id,request_id,request_digest,message,status,native_run)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'WORKING',$9)`,[ORG,PROJECT,USER,chat,original,randomUUID(),"a".repeat(64),"查最近的 AI 大事件",run]);
      const follow = async (message: string) => (await beginRouting(tx,actor,{message,chat,bot:"dev",original,
        targets:await activeTargets(tx,chat),requestId:randomUUID(),digest:"a".repeat(64)})).routingId;
      const independent = await follow("杭州明天的天气如何？");
      await finishRouting(tx,actor,origin,independent,{action:"lookup"});
      const id = await follow("只看国内的，按时间排序");
      const revise = (turn:string) => finishRouting(tx,actor,origin,turn,{action:"refine",order:"desc"});
      const next = await revise(id);
      expect(next).toMatchObject({id:chat,thread,turnId:id,original,replaceRequest:run.request,publicLookup:true,order:"desc"});
      expect(next?.message).toContain("查最近的 AI 大事件");
      expect(next?.message).toContain("只看国内的，按时间排序");
      expect(await revise(id)).toBeUndefined();
      expect(await revise(await follow("再按公司分组"))).toBeUndefined();
      expect((await tx.query("SELECT status,superseded_by FROM monitor_chat_turns WHERE id=$1",[original])).rows[0])
        .toEqual({status:"READY",superseded_by:id});
      expect((await tx.query("UPDATE monitor_chat_turns SET answer='旧结果' WHERE id=$1 AND version=1",[original])).rowCount).toBe(0);
      expect((await tx.query("SELECT 1 FROM monitor_tasks WHERE request_id=$1",["follow:"+id])).rowCount).toBe(0);
      await restoreLookup(tx,id); // Still submitting, so no restoration.
      expect((await tx.query("SELECT status FROM monitor_chat_turns WHERE id=$1",[original])).rows[0]!.status).toBe("READY");
      await tx.query("UPDATE monitor_chat_turns SET status='FAILED' WHERE id=$1",[id]);
      await restoreLookup(tx,id);
      expect((await tx.query("SELECT status,superseded_by FROM monitor_chat_turns WHERE id=$1",[original])).rows[0])
        .toEqual({status:"WORKING",superseded_by:null});
      expect((await tx.query("SELECT revision,request_id FROM monitor_tasks WHERE request_id=$1",["follow:"+independent])).rows)
        .toEqual([{revision:1,request_id:"follow:"+independent}]);
      await tx.query("ROLLBACK TO SAVEPOINT lookup_test");
    });
  });

  it("preserves each lookup id while displaying both requests and replies in arrival order", async () => {
    const actor = { ...user, displayName:"test", authMode:"fixture", csrfToken:"", roles:["super_admin"] } satisfies import("./domain.ts").Actor;
    const chat = await database.transaction(user, ensureMainSession);
    const lookup = (message: string) => database.transaction(user, async tx => {
      const { routingId } = await beginRouting(tx, actor, { message, chat, bot: "dev", targets: await activeTargets(tx, chat),
        requestId: randomUUID(), digest: "a".repeat(64) });
      await finishRouting(tx, actor, origin, routingId, { action: "lookup" });
      const { rows: [turn] } = await tx.query("SELECT routing FROM monitor_chat_turns WHERE id=$1", [routingId]);
      expect(turn!.routing.action).toBe("lookup");
      return { id: routingId, taskId: turn!.routing.taskId as string };
    });
    const first = await lookup("你帮我看看最近有什么AI大事件");
    const second = await lookup("你帮我看看最近有什么小孩相关的新闻");
    const history = async () => (await api("GET", "/chats/" + chat)).json<ChatDetail>();
    const publish = (taskId: string, lookupAnswer: string, holderSeq = 0) => database.transaction(user, tx =>
      writeBack(tx, { taskId, revision: 1, holderSeq }, { status: "DONE", summary: "查询完成", lookupAnswer }));
    expect((await history()).lookingUp).toBe(true);
    expect(await publish(second.taskId, "迟到的回执", 99)).toBe(false);
    const answer = "儿童新闻".repeat(200);
    expect(await publish(second.taskId, answer)).toBe(true);
    expect((await history()).lookingUp).toBe(true);
    expect(await publish(first.taskId, "AI 动态")).toBe(true);
    const final = await history();
    expect(final.lookingUp).toBeFalsy();
    expect(final.messages.slice(-4).map(m => [m.id,m.content])).toEqual([
      [first.id,"你帮我看看最近有什么AI大事件"], [second.id,"你帮我看看最近有什么小孩相关的新闻"],
      [second.id+"-reply",answer], [first.id+"-reply","AI 动态"]
    ]);
  });

  it("keeps distinct work separate, deduplicates retries and rechecks only a later stale change", async () => {
    const actor = { ...user, displayName:"test", authMode:"fixture", csrfToken:"", roles:["super_admin"] } satisfies import("./domain.ts").Actor;
    const chat = await database.transaction(user, ensureMainSession);
    const original = await database.transaction(user, async tx => (await acceptTask(tx,
      {requestId:randomUUID(), sessionId:chat, message:"按客户汇总订单"},null)).task);
    const begin = (message:string) => database.transaction(user, async tx => {
      const targets = await activeTargets(tx, chat);
      const target = targets.findIndex(t=>t.id===original.id)+1;
      expect(target).toBeGreaterThan(0);
      const {routingId:id} = await beginRouting(tx,actor,{message,chat,bot:"dev",targets,requestId:randomUUID(),digest:"a".repeat(64)});
      return {id,target};
    });
    const decide = (id:string, choice:object) => database.transaction(user,
      tx=>finishRouting(tx,actor,origin,id,readChoice(JSON.stringify(choice))));
    const state = async (id:string) => (await pool.query("SELECT routing FROM monitor_chat_turns WHERE id=$1",[id])).rows[0].routing;
    const older = await begin("不要退款金额");
    const first = await begin("加上退款金额");
    const next = await begin("再加上下单时间");
    const another = await begin("做一个围棋教学助手");
    const update = {action:"update",target:first.target,delta:"加上退款金额"};
    await Promise.all([decide(first.id,update),decide(first.id,update),decide(another.id,{action:"new"})]);
    await decide(older.id,{...update,target:older.target,delta:"不要退款金额"});
    expect(await state(older.id)).toMatchObject({state:"done",action:"ask"});
    expect((await task(original.id)).revision).toBe(2);
    const other = (await state(another.id)).taskId;
    expect(other).not.toBe(original.id);
    await decide(next.id,{action:"update",target:next.target,delta:"加上下单时间"});
    const retry = await state(next.id);
    expect(retry).toMatchObject({state:"start",rechecked:true});
    const target = retry.candidates.findIndex((t:{id:string})=>t.id===original.id)+1;
    await decide(next.id,{action:"update",target,delta:"加上下单时间"});
    expect(await task(original.id)).toMatchObject({revision:3,request:expect.stringMatching(/汇总订单.*退款金额.*下单时间/s)});
    const repeated = await begin("再加上下单时间");
    await decide(repeated.id,{action:"same",target:repeated.target,evidence:"下单时间"});
    expect(await state(repeated.id)).toMatchObject({action:"same"});
    const invented = await begin("Which fields are included?");
    await decide(invented.id,{action:"update",target:invented.target,delta:"Add a contact column"});
    expect(await state(invented.id)).toMatchObject({state:"start",rechecked:true});
    const ambiguous = await begin("改一下");
    await decide(ambiguous.id,{...update,target:999});
    expect(await state(ambiguous.id)).toMatchObject({action:"ask"});
    expect((await task(original.id)).revision).toBe(3);
    expect((await task(other)).revision).toBe(1);
  });
  it("delivers a revised task after the follow-up only in that chat, once across reloads and reminder scans", async () => {
    const actor = { ...user, displayName:"test", authMode:"fixture", csrfToken:"", roles:["super_admin"] } satisfies import("./domain.ts").Actor;
    const parent = await database.transaction(user, ensureMainSession);
    const sibling = await database.transaction(user, tx => createMainBotSession(tx,randomUUID()));
    const chat = randomUUID();
    const first = await accept("准备一份徒步清单");
    const scan = () => generateTaskResultReminders(database,worker,{ledger:true});
    await scan();
    await database.transaction(user, async tx => {
      await tx.query(`INSERT INTO monitor_chats (organization_id,project_id,user_id,id,title,kind,task_id,owner_bot,parent_chat_id)
        SELECT organization_id,project_id,user_id,$2,title,'sub',id,'notes',parent_chat_id FROM monitor_tasks WHERE id=$1`,[first.id,chat]);
      await tx.query("UPDATE monitor_tasks SET chat_id=$2,owner_kind='sub',status='DONE',summary='第一版已完成' WHERE id=$1",[first.id,chat]);
    });
    await scan();
    const notices = async () => (await database.transaction(user,tx => listReminders(tx,100))).items.filter(m=>m.task?.id===first.id);
    const before = await notices();
    expect(before).toHaveLength(1);
    const history = async (id: string) => (await api("GET","/chats/"+id)).json<ChatDetail>().messages;
    const otherMessages = await Promise.all([parent,sibling].map(history));
    const delta = "增加雨天备选方案";
    await database.transaction(user, async tx => {
      const {routingId}=await beginRouting(tx,actor,{chat,message:delta,bot:"dev",semantic:true,primary:true,
        targets:await activeTargets(tx,chat,true),requestId:randomUUID(),digest:"a".repeat(64)});
      await finishRouting(tx,actor,origin,routingId,{action:"update",target:1,delta});
      await tx.query("UPDATE monitor_tasks SET status='DONE',title='雨天清单',summary='第二版已验收' WHERE id=$1 AND revision=2",[first.id]);
      await tx.query("UPDATE monitor_tasks SET status='DONE',summary='重复回执' WHERE id=$1",[first.id]);
    });
    await scan();
    await scan();
    const messages=await history(chat);
    expect(messages.map(m=>m.role)).toEqual(["ASSISTANT","USER","ASSISTANT","ASSISTANT"]);
    expect(messages[0]?.content).toContain("第一版已完成");
    expect(messages[1]?.content).toBe(delta);
    expect(messages.at(-1)?.content).toContain("第二版已验收");
    expect(await history(chat)).toEqual(messages);
    expect(await Promise.all([parent,sibling].map(history))).toEqual(otherMessages);
    expect(await notices()).toEqual(before);
    const other = await login("fixture-admin");
    expect((await api("GET","/chats/"+chat,undefined,other)).statusCode).toBe(404);
  });

});

describe("B5: task titles made from the request", () => {
  it("drops local paths, links and openers and keeps the first short clause", () => {
    expect(taskTitle("在目录 /Users/me/.kiro/crew/workspace/reports/realbase/workspace/s4 里写一个 note.txt，内容是 hello")).toBe("在目录 s4 里写一个 note.txt");
    expect(taskTitle("请帮我把今天的消息里需要我回复的筛出来，按紧急程度排序")).toBe("把今天的消息里需要我回复的筛出来，按紧急程度排序");
    expect(taskTitle("S1 订单导出：把订单导出成 orders.csv，列为订单号、日期、金额")).toBe("S1 订单导出");
    expect(taskTitle("moni，看下 https://example.com/a/b 的报错。顺便总结")).toBe("看下 b 的报错");
    // R8: sibling tasks keep apart by the link's last part.
    expect(taskTitle("从 https://r8.invalid/a.csv 下载文件，存成任务文件夹里的 a.csv")).toBe("从 a.csv 下载文件");
    expect(taskTitle("看下 https://example.com 首页")).toBe("看下 example.com 首页");
    expect(taskTitle("x".repeat(80))).toBe("x".repeat(23) + "…");
    expect(taskTitle(" \n\n ")).toBe("新任务");
    // R2e item 4 (u1): the hand-over's starter word is not the task's name.
    expect(taskTitle("交办：按客户分组，按更新时间取最新，时间相同时取序号最小")).toBe("按客户分组");
    expect(taskTitle("新任务: 写一个 note.txt")).toBe("写一个 note.txt");
    expect(taskTitle("交办的那件怎么样了")).toBe("交办的那件怎么样了");
    expect(taskTitle("C:\\Users\\me\\proj 跑测试")).toBe("proj 跑测试");
  });
});
