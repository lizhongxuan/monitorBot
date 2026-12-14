import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AppConfig } from "../../config.ts";
import { createMonitorApp } from "../../main.ts";
import { seedLocalFixture } from "../../monitor/seed.ts";
import { isDisposableTestDatabaseUrl } from "../../monitor/test-database.ts";
import { MonitorDatabase } from "../../monitor/store/database.ts";
import { applyMigrations } from "../../monitor/store/migrations.ts";
import { createMonitorEvent, createVerdict, createOperation, enqueueJob } from "../../monitor/store/repositories.ts";
import type { ChatDetail } from "../../../web/monitor/src/chat-contract.ts";

const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
describe.skipIf(!isDisposableTestDatabaseUrl(databaseUrl))("ordinary chat and scoped read-only lookup", () => {
  const schema = "chat_test_" + randomUUID().replaceAll("-", "");
  const pool = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + schema });
  const database = new MonitorDatabase(pool);
  const scope = { organizationId: "00000000-0000-4000-8000-000000000001", projectId: "00000000-0000-4000-8000-000000000101", userId: "fixture-admin" };
  const posts: { thread?: string; message: string }[] = [];
  let inspections = 0;
  let config: AppConfig;
  const server = createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    const url = new URL(req.url!, "http://127.0.0.1");
    if (req.method === "GET") {
      inspections++;
      const thread = url.searchParams.get("thread");
      if (inspections === 1) res.writeHead(202).end(JSON.stringify({ thread, status: "needs_approval" }));
      else res.end(JSON.stringify({ thread, reply: "已授权并完成" }));
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body);
    posts.push(payload);
    const thread = payload.thread || "thread_" + randomUUID();
    if (payload.message === "单独会话") {
      const routed = url.pathname === "/hooks/api/bots/chat-only/messages" && req.headers.authorization === "Bearer chat-only-fixture";
      res.end(JSON.stringify({ thread, reply: routed ? "独立 Bot" : "默认 Bot" }));
    }
    else if (payload.message === "长时间处理") res.writeHead(202).end(JSON.stringify({ thread, status: "working" }));
    else if (payload.message === "断线") res.destroy();
    else if (payload.message === "乱序响应") res.end(JSON.stringify({ thread: "wrong_thread", reply: "其他会话内容" }));
    else res.end(JSON.stringify({ thread, reply: "回答 " + payload.message }));
  });
  let app: Awaited<ReturnType<typeof createMonitorApp>>;
  type Auth = { cookie: string; "x-csrf-token": string };
  let headers: Auth;
  async function login(identityId: string) {
    const res = await app.inject({ method: "POST", url: "/api/monitor/fixture-login", payload: { identityId } });
    expect(res.statusCode).toBe(200);
    return { cookie: String(res.headers["set-cookie"]).split(";")[0]!, "x-csrf-token": res.json().csrfToken as string };
  }
  const base = "/api/monitor/chats";
  const get = (path: string, auth = headers) => app.inject({ method: "GET", url: base + path, headers: auth });
  const send = (message: string, chatId?: string, requestId: string = randomUUID(), auth = headers) =>
    app.inject({ method: "POST", url: base + "/messages", headers: auth, payload: { message, chatId, requestId } });
  const refresh = (id: string) => app.inject({ method: "POST", url: base + "/" + id + "/refresh", headers, payload: {} });
  beforeAll(async () => {
    await pool.query("CREATE SCHEMA " + schema);
    await applyMigrations(pool);
    await seedLocalFixture(pool);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("failed to start local bot stub");
    config = {
      nodeEnv: "test", host: "127.0.0.1", port: 4170, databaseUrl: databaseUrl!, localFixtureAuth: true,
      sessionSecret: "chat-test-only-session-secret-12345678901234567890",
      botApiRateLimit: 100, botApiRateWindowMs: 60_000,
      openMausBotBaseUrl: "http://127.0.0.1:" + addr.port, openMausBotBotId: "chat-test", openMausBotApiKey: "fixture",
    };
    app = await createMonitorApp({ database, webRoot: "/nonexistent", config });
    headers = await login(scope.userId);
  }, 30000);

  afterAll(async () => {
    if (app) await app.close();
    server.close();
    try { await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE"); }
    finally { await database.close(); }
  });

  it("retries one turn without reposting and keeps chats separate from each other, other users and viewers", async () => {
    const key = randomUUID();
    const current = posts.length;
    const [a, b] = await Promise.all([send("你好", undefined, key), send("你好", undefined, key)]);
    expect(a.statusCode).toBe(200);
    const id = a.json<ChatDetail>().id;
    expect(b.json().id).toBe(id);
    expect(posts.length).toBe(current + 1);
    expect((await send("不同内容", undefined, key)).statusCode).toBe(409);
    expect((await send("帮我总结", id)).json().messages.at(-1).content).toBe("回答 帮我总结");
    expect(posts.at(-1)?.thread).toBeTruthy();
    const next = (await send("另起一段")).json();
    expect(next.id).not.toBe(id);
    expect(posts.at(-1)?.thread).toBeUndefined();
    expect((await get("")).json().items.length).toBeGreaterThanOrEqual(2);
    for (const actor of ["fixture-operator", "fixture-super-admin"]) {
      const auth = await login(actor);
      expect((await get("/" + id, auth)).statusCode).toBe(404);
      expect((await send("续聊", id, randomUUID(), auth)).statusCode).toBe(404);
      expect((await get("", auth)).json().items).toEqual([]);
    }
    const viewer = await login("fixture-viewer");
    expect((await get("/tasks", viewer)).statusCode).toBe(403);
    expect((await send("查告警", undefined, randomUUID(), viewer)).statusCode).toBe(403);
    expect((await send("你好", undefined, randomUUID(), { ...headers, "x-csrf-token": "invalid" })).statusCode).toBe(403);
    expect(JSON.stringify((await get("/" + id)).json())).not.toContain("thread_");
  });

  it("reconciles working and needs_approval by inspecting the original thread only", async () => {
    const initial = posts.length;
    const started = (await send("长时间处理")).json<ChatDetail>();
    expect(started.status).toBe("WORKING");
    expect((await send("不能重复发", started.id)).statusCode).toBe(409);
    expect((await refresh(started.id)).json().status).toBe("WAITING_APPROVAL");
    expect((await get("/" + started.id)).json().status).toBe("WAITING_APPROVAL");
    const done = (await refresh(started.id)).json();
    expect(done.status).toBe("READY");
    expect(done.messages.map((m: { content: string }) => m.content)).toEqual(["长时间处理", "已授权并完成"]);
    expect((await refresh(started.id)).json()).toEqual(done);
    expect(inspections).toBe(2);
    expect(posts.length).toBe(initial + 1);
  });

  it("never retries unknown POSTs, or accepts a reply for another thread", async () => {
    const initial = posts.length;
    const key = randomUUID();
    const lost = (await send("断线", undefined, key)).json<ChatDetail>();
    expect(lost.status).toBe("SUBMIT_UNKNOWN");
    expect((await send("断线", undefined, key)).json().id).toBe(lost.id);
    expect((await send("新消息", lost.id)).statusCode).toBe(409);
    expect(posts.length).toBe(initial + 1);
    const normal = (await send("正常")).json<ChatDetail>();
    const mismatch = (await send("乱序响应", normal.id)).json();
    expect(mismatch.status).toBe("SUBMIT_UNKNOWN");
    expect(JSON.stringify(mismatch)).not.toContain("其他会话内容");
  });

  it("looks up real project rows and follows their exact references without any business writes or model requests", async () => {
    const initial = posts.length;
    const task = randomUUID(), event = randomUUID();
    await database.transaction(scope, async tx => {
      const ids = [scope.organizationId, scope.projectId, randomUUID(), randomUUID()];
      await tx.query("INSERT INTO rules (organization_id,project_id,id,name,created_by) VALUES($1,$2,$3,'演练','fixture-admin')", ids.slice(0, 3));
      await tx.query("INSERT INTO rule_versions (organization_id,project_id,rule_id,id,version,definition,created_by) VALUES($1,$2,$3,$4,1,'{}','fixture-admin')", ids);
      await createMonitorEvent(tx, { id: event, title: "BUG-1842", eventKey: event, ruleVersionId: ids[3]! });
      await createVerdict(tx, { eventId: event, outcome: "RISK", reason: "当前版本遗漏提交" });
      await createOperation(tx, { id: task, operationType: "request.trial", input: {} });
      await enqueueJob(tx, { id: randomUUID(), kind: "request.trial", operationId: task, aggregateType: "request", aggregateId: randomUUID(), payload: {} });
    });
    const counts = () => database.transaction(scope, async tx => (await tx.query(
      "SELECT (SELECT count(*) FROM monitor_requests) requests,(SELECT count(*) FROM monitor_events) events,(SELECT count(*) FROM operations) operations,(SELECT count(*) FROM jobs) jobs,(SELECT count(*) FROM notifications) notifications,(SELECT count(*) FROM rules) rules")).rows[0]);
    const before = await counts();
    const report = (await send("不要监控，只查未关闭的告警")).json<ChatDetail>();
    expect(report.messages.at(-1)?.references?.[0]?.id).toBe(event);
    const follow = (await send("第一条为什么告警？", report.id)).json<ChatDetail>();
    expect(follow.messages.at(-1)?.content).toContain("当前版本遗漏提交");
    expect((await send("查一下 BUG-1842")).json().messages.at(-1).references[0].id).toBe(event);
    const tasks = (await send("查看长任务")).json<ChatDetail>();
    expect(tasks.messages.at(-1)?.references?.[0]?.id).toBe(task);
    const page = (await get("/tasks")).json();
    expect(page.items[0].steps[0].title).toBe("监控需求试跑");
    expect((await get("/tasks/" + task)).json()).toEqual(page.items[0]);
    expect((await get("/tasks/" + randomUUID())).statusCode).toBe(404);
    expect(posts.length).toBe(initial);
    expect(await counts()).toEqual(before);
  });
  it("looks up running rules, never draft versions, paused rules or another project", async () => {
    const initial = posts.length;
    await database.transaction(scope, async tx => {
      for (const [name, status] of [["演练运行版", "ACTIVE"], ["已暂停规则", "PAUSED"], ["草稿规则", "DRAFT"]]) {
        const ids = [scope.organizationId, scope.projectId, randomUUID(), name, status];
        await tx.query(`INSERT INTO rules (organization_id,project_id,id,name,status,created_by,current_version)
         VALUES($1,$2,$3,$4,$5,'fixture-admin',2)`, ids);
        await tx.query(`INSERT INTO rule_versions (organization_id,project_id,rule_id,id,version,definition,created_by,review_status)
         SELECT $1,$2,$3,gen_random_uuid(),v,'{}','fixture-admin',CASE WHEN v=1 THEN 'APPROVED' ELSE 'PENDING' END FROM generate_series(1,2) v`, ids.slice(0, 3));
        if (status !== "DRAFT") await tx.query("UPDATE rules SET running_version=1,approved_version=1 WHERE id=$1", [ids[2]]);
      }
    });
    const live = (await send("有哪些正在运行的监控？")).json<ChatDetail>();
    expect(live.messages.at(-1)?.content).toContain("演练运行版 · v1");
    expect(live.messages.at(-1)?.content).not.toMatch(/草稿规则|已暂停规则|v2/);
    const otherScope = { organizationId: "00000000-0000-4000-8000-000000000002", projectId: "00000000-0000-4000-8000-000000000201", userId: "fixture-other-org" };
    await database.transaction(otherScope, tx => tx.query(
      "UPDATE project_memberships SET role='ADMIN' WHERE organization_id=$1 AND project_id=$2 AND user_id=$3",
      [otherScope.organizationId, otherScope.projectId, otherScope.userId],
    ));
    const other = await login(otherScope.userId);
    expect((await get("/" + live.id, other)).statusCode).toBe(404);
    const remote = (await send("有哪些正在运行的监控？", undefined, randomUUID(), other)).json<ChatDetail>();
    expect(remote.messages.at(-1)?.content).toContain("共 0 项");
    expect((await get("/tasks", other)).json().items).toEqual([]);
    expect(posts.length).toBe(initial);
  });

  it("paginates the same chat without repeating or skipping a turn and rechecks active membership", async () => {
    const operator = await login("fixture-operator");
    const first = (await send("查一下今天的告警", undefined, randomUUID(), operator)).json<ChatDetail>();
    for (let i = 0; i < 25; i++) {
      const result = await send("查未关闭的告警", first.id, randomUUID(), operator);
      expect(result.statusCode).toBe(200);
    }
    const latest = (await get("/" + first.id, operator)).json<ChatDetail>();
    expect(latest.messages).toHaveLength(50);
    expect(latest.nextCursor).toBeTruthy();
    const early = (await get("/" + first.id + "?before=" + latest.nextCursor, operator)).json<ChatDetail>();
    expect(early.messages).toEqual(first.messages);
    expect(early.nextCursor).toBeUndefined();
    await database.transaction(scope, async tx => {
      await tx.query("UPDATE project_memberships SET status='REVOKED' WHERE organization_id=$1 AND project_id=$2 AND user_id='fixture-operator'", [scope.organizationId, scope.projectId]);
    });
    expect((await get("/" + first.id, operator)).statusCode).toBe(403);
    expect((await send("继续", first.id, randomUUID(), operator)).statusCode).toBe(403);
    await database.transaction(scope, async tx => {
      await tx.query("UPDATE project_memberships SET status='ACTIVE' WHERE organization_id=$1 AND project_id=$2 AND user_id='fixture-operator'", [scope.organizationId, scope.projectId]);
    });
  });

  it("keeps requests about concepts on the Bot and resolves lookups without using that thread", async () => {
    const chat = (await send("什么是告警？")).json<ChatDetail>();
    expect(chat.messages.at(-1)?.content).toBe("回答 什么是告警？");
    const recent = posts.length;
    const lookup = (await send("查未关闭的告警", chat.id)).json<ChatDetail>();
    expect(lookup.messages.at(-1)?.content).toContain("当前项目");
    expect(posts).toHaveLength(recent);
    await send("用一句话总结", chat.id);
    expect(posts.at(-1)?.thread).toBeTruthy();
    expect(posts.at(-1)?.message).toBe("用一句话总结");
  });

  it("binds new chats to the configured chat-only identity without silently changing existing Bot threads", async () => {
    const original = (await send("单独会话")).json<ChatDetail>();
    expect(original.messages.at(-1)?.content).toBe("默认 Bot");
    const chatOnly = await createMonitorApp({
      database, webRoot: "/nonexistent", config: {
        ...config, chatBotId: "chat-only", chatBotApiKey: "chat-only-fixture",
      }
    });
    const ask = (chatId?: string) => chatOnly.inject({
      method: "POST", url: base + "/messages", headers, payload: { message: "单独会话", requestId: randomUUID(), chatId },
    });
    try {
      const existing = posts.length;
      expect((await ask(original.id)).statusCode).toBe(409);
      expect(posts).toHaveLength(existing);
      const created = (await ask()).json<ChatDetail>();
      expect(created.messages.at(-1)?.content).toBe("独立 Bot");
      expect((await ask(created.id)).json().messages.at(-1).content).toBe("独立 Bot");
      expect(posts.at(-1)?.thread).toBeTruthy();
      expect((await send("单独会话", created.id)).statusCode).toBe(409);
      expect(config.openMausBotBotId).toBe("chat-test");
    } finally { await chatOnly.close(); }
  });
});
