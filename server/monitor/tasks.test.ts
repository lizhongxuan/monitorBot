import { randomUUID } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import { once } from "node:events";
import { cp, mkdtemp, readdir, rm } from "node:fs/promises";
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
import { processTaskJob, reconcileInterruptedTaskDispatches, writeBack } from "./task-runner.ts";
import { mainBotId, parseSendId, SEND_ID, sendIdOf, TASK_JOB_KINDS } from "./tasks.ts";
import { ALWAYS_CONFIRM, answerConfirmation, consumeConfirmation, decide, requestConfirmation } from "./authorization.ts";
import { runJobLoop, withLeaseHeartbeat } from "../worker.ts";
import type { ChatDetail } from "../../web/monitor/src/chat-contract.ts";
import { TASK_STATUSES, type AcceptTaskResult, type SessionList, type TaskChanges, type TaskView } from "../../web/monitor/src/task-contract.ts";

const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const ORG = "00000000-0000-4000-8000-000000000001";
const PROJECT = "00000000-0000-4000-8000-000000000101";
const USER = "fixture-super-admin";
const user = { organizationId: ORG, projectId: PROJECT, userId: USER };
const worker = { organizationId: ORG, projectId: PROJECT, userId: "system:monitor-worker" };
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

const taskKeys = ["id", "receipt", "title", "status", "acceptance", "revision", "attempt", "owner", "sessionId",
  "parentSessionId", "dependsOn", "summary", "createdAt", "updatedAt"].sort();
function expectTaskShape(task: TaskView) {
  expect(Object.keys(task).sort()).toEqual(taskKeys);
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
  const opt = { hold: false, drop: false, queue: false, interruptStops: true, unavailable: new Set<string>() };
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
      if (opt.drop) { held.push(res); return; }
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
      return json({ threadId: t.id, message: line, ...(opt.queue ? { queued: true } : {}) }, 202);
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
    ask(threadId: string, requestId: string) {
      const t = threads.get(threadId)!;
      const user = lastUser(t);
      const parent = { id: "p" + (++n), at: Date.now(), role: "bot", kind: "activity", requestMessageId: user.id, tool: { name: "shell", input: "npm test" } };
      t.lines.push(parent, { id: "o" + (++n), at: Date.now() + 1, role: "bot", kind: "options", requestMessageId: user.id, parentId: parent.id,
        card: { requestType: "permission", requestId, tool: "shell", subtitle: "npm test" } } as Line);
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
  const deps = () => ({ database, config: { localTaskOrigin: origin }, pauseConfirmMs: 400 });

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
  });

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
    expect(first.sessionId).toBeTruthy();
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
    expect(session).toMatchObject({ kind: "sub", receipt: next.receipt, status: "QUEUED", parentId: next.parentSessionId });
    expect((await api("POST", "/chats/messages", { requestId: randomUUID(), chatId: next.sessionId, message: "直接问子会话" })).statusCode).toBe(403);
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
    expect(busy.json().messages.at(-1).content).toMatch(/^已受理任务 T-\d{6}/);
    expect((await api("POST", "/chats/messages", { requestId, chatId: main, message: "顺便把消息筛选也做了" })).json().id).toBe(main);
    expect(fake.sends.length).toBe(sends);
    const accepted = await database.transaction(user, tx => tx.query("SELECT parent_chat_id,status FROM monitor_tasks WHERE request_id=$1", [requestId]));
    expect(accepted.rows).toEqual([{ parent_chat_id: main, status: "QUEUED" }]);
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
    expect(ALWAYS_CONFIRM).toEqual(["scope.expand", "alert.criteria.change", "alert.recipient.change", "code.merge", "production.release"]);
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
    expect(fake.responds.slice(before)).toEqual([{ requestId: "card-1", behavior: "allow" }]);
    expect((await answer({ behavior: "allow" })).statusCode).toBe(409); // replay
    expect(fake.responds.length).toBe(before + 1);
    // A second card expires before the owner answers: it never reaches the executor.
    fake.ask(thread, "card-2");
    await tick();
    const second = (await task(t.id)).confirmation!;
    expect(second.id).not.toBe(cid);
    await database.transaction(user, tx => tx.query("UPDATE monitor_confirmations SET expires_at=now()-interval '1 second' WHERE id=$1", [second.id]));
    expect((await answer({ behavior: "deny" }, second.id)).statusCode).toBe(409);
    expect(fake.responds.length).toBe(before + 1);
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
});
