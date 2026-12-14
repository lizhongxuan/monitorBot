import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { Pool } from "pg";
import * as browserSearch from "../../monitor/adapters/openmausbot/search.ts";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../../config.ts";
import { createMonitorApp } from "../../main.ts";
import { seedLocalFixture } from "../../monitor/seed.ts";
import { isDisposableTestDatabaseUrl } from "../../monitor/test-database.ts";
import { MonitorDatabase } from "../../monitor/store/database.ts";
import { applyMigrations } from "../../monitor/store/migrations.ts";
import { createEvidence, createMonitorEvent, createVerdict, createOperation, enqueueJob } from "../../monitor/store/repositories.ts";
import type { ChatDetail, ChatTask } from "../../../web/monitor/src/chat-contract.ts";

const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
describe.skipIf(!isDisposableTestDatabaseUrl(databaseUrl))("ordinary chat and scoped read-only lookup", () => {
  const schema = "chat_test_" + randomUUID().replaceAll("-", "");
  const pool = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + schema });
  const database = new MonitorDatabase(pool);
  const scope = { organizationId: "00000000-0000-4000-8000-000000000001", projectId: "00000000-0000-4000-8000-000000000101", userId: "fixture-admin" };
  const posts: { thread?: string; message: string }[] = [];
  let inspections = 0;
  let delayed: (() => void) | undefined;
  let reportPending: (() => void) | undefined;
  const inspected: string[] = [];
  let config: AppConfig;
  const server = createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    const url = new URL(req.url!, "http://127.0.0.1");
    if (req.method === "GET") {
      inspections++;
      const thread = url.searchParams.get("thread");
      if (thread?.startsWith("target_")) {
        inspected.push(thread);
        res.end(JSON.stringify({ thread, reply: "原线程已完成" }));
        return;
      }
      if (inspections === 1) res.writeHead(202).end(JSON.stringify({ thread, status: "needs_approval" }));
      else res.end(JSON.stringify({ thread, reply: "已授权并完成" }));
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body);
    posts.push(payload);
    const thread = payload.thread || "thread_" + randomUUID();
    if (payload.message.endsWith("\n等待核验授权")) {
      res.writeHead(202).end(JSON.stringify({thread:"target_"+randomUUID(),status:"needs_approval"}));
    } else if (payload.message.endsWith("\n延迟核验")) {
      delayed = () => res.writeHead(202).end(JSON.stringify({thread:"target_"+randomUUID(),status:"working"}));
      reportPending?.();
    } else if (payload.message.endsWith("\n丢失核验回执")) res.destroy();
    else if (payload.message === "单独会话") {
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
  async function loginOtherProject() {
    const other = { organizationId: "00000000-0000-4000-8000-000000000002", projectId: "00000000-0000-4000-8000-000000000201", userId: "fixture-other-org" };
    await database.transaction(other, tx => tx.query(
      "UPDATE project_memberships SET role='ADMIN' WHERE organization_id=$1 AND project_id=$2 AND user_id=$3",
      [other.organizationId, other.projectId, other.userId],
    ));
    return login(other.userId);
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
    const read = (await send("只查未关闭的告警", started.id)).json<ChatDetail>();
    expect(read.status).toBe("WAITING_APPROVAL");
    expect(read.messages.at(-1)?.content).toContain("当前项目");
    expect((await get("")).json().items[0].status).toBe("WAITING_APPROVAL");
    expect((await send("继续普通提问", started.id)).statusCode).toBe(409);
    const done = (await refresh(started.id)).json();
    expect(done.status).toBe("READY");
    expect(done.messages.map((m: { content: string }) => m.content)).toEqual([
      "长时间处理", "已授权并完成", "只查未关闭的告警", read.messages.at(-1)?.content,
    ]);
    const stale = await app.inject({method:"POST",url:base+"/messages",headers,
      payload:{chatId:started.id, requestId:randomUUID(), localOnly:true, message:"问一个普通问题"}});
    expect(stale.statusCode).toBe(409);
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
    const other = await loginOtherProject();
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

  it("keeps synthetic connection history local and limited to demo administrators", async () => {
    const before = posts.length;
    const question = "查一下 demo-user-01 最近的连接记录";
    const operator = await login("fixture-operator");
    const reply = (await send(question, undefined, randomUUID(), operator)).json<ChatDetail>();
    expect(reply.messages.at(-1)?.content).toContain("不能查看模拟连接明细");
    const empty = (await send(question)).json<ChatDetail>();
    expect(empty.messages.at(-1)?.content).toContain("暂无匹配记录");
    expect((await send("查询 demo-user-01 和 demo-user-02 的连接记录")).json<ChatDetail>()
      .messages.at(-1)?.content).toContain("请指定一位");
    expect(posts.length).toBe(before);
  });

  it("routes clear project lookups locally and distinguishes an empty search from a missing source", async () => {
    const question = (await send("为什么连接失败？")).json<ChatDetail>();
    expect(question.messages.at(-1)?.content).toBe("回答 为什么连接失败？");
    const initial = posts.length;
    for (const [message, expected] of [
      ["查一下连接失败", "尚未接入"],
      ["不要监控，只查记录", "哪类记录"],
      ["查询 BUG-979979", "没有匹配"],
      ["查询编号为 TASK-99 的长任务", "完整的任务或事件编号"],
      ["只查昨天的告警", "暂不能"],
    ] as const) {
      const reply = (await send(message, question.id)).json<ChatDetail>().messages.at(-1);
      expect(reply?.content).toContain(expected);
      expect(reply?.references).toEqual([]);
    }
    expect(posts.length).toBe(initial);
  });

  it("resolves successive ordinals by the original IDs after resorting and labels stale snapshots", async () => {
    const initial = posts.length;
    const events = [randomUUID(), randomUUID(), randomUUID()];
    const ruleId = randomUUID(), versionId = randomUUID();
    const addRisk = async (index: number) => database.transaction(scope, async tx => {
      const id = events[index]!;
      if (!index) {
        const ids = [scope.organizationId, scope.projectId, ruleId, versionId];
        await tx.query("INSERT INTO rules (organization_id,project_id,id,name,created_by) VALUES($1,$2,$3,'样例','fixture-admin')", ids.slice(0, 3));
        await tx.query("INSERT INTO rule_versions (organization_id,project_id,rule_id,id,version,definition,created_by) VALUES($1,$2,$3,$4,1,'{}','fixture-admin')", ids);
      }
      await createMonitorEvent(tx, { id, title: "BUG-5511", eventKey: id, ruleVersionId: versionId,
        observedAt: new Date(Date.now() - (3-index)*60000) });
      const evidence = await createEvidence(tx, {
        eventId: id, sourceId: "10000000-0000-4000-8000-000000000001", sourceRef: "private-internal-locator",
        capturedAt: new Date(Date.now() - 120000), staleAt: new Date(Date.now() - 1000),
        content: { raw: "private-raw-data" }, authorizationRef: "project:" + scope.projectId,
      });
      await createVerdict(tx, { eventId: id, outcome: "RISK", reason: "原因-" + index, evidenceIds: [String(evidence.id)] });
    });
    await addRisk(0);
    await addRisk(1);
    const chat = (await send("查询 BUG-5511")).json<ChatDetail>();
    expect(chat.messages.at(-1)?.references?.map(row => row.id)).toEqual([events[1],events[0]]);
    await addRisk(2);
    const first = (await send("第一条为什么告警？", chat.id)).json<ChatDetail>().messages.at(-1);
    expect(first?.content).toContain("原因-1");
    expect(first?.content).toContain("证据已过期");
    expect(first?.content).toContain("来源 合成发版事件样本");
    expect(first?.content).toContain("采集于");
    expect(first?.content).not.toContain("private-");
    const second = (await send("第二条呢？", chat.id)).json<ChatDetail>().messages.at(-1);
    expect(second?.content).toContain("原因-0");
    expect(second?.references?.[0]?.id).toBe(events[0]);
    const third = (await send("第三条为什么告警？", chat.id)).json<ChatDetail>().messages.at(-1);
    expect(third?.references).toEqual([]);
    const other = await loginOtherProject();
    const inaccessible = (await send("查告警 " + events[1], undefined, randomUUID(), other)).json<ChatDetail>();
    expect(inaccessible.messages.at(-1)?.content).toContain("无权");
    expect(inaccessible.messages.at(-1)?.references).toEqual([]);
    expect(inaccessible.messages.at(-1)?.content).not.toContain("BUG-5511");
    expect(posts.length).toBe(initial);
  });

  it("filters long tasks before taking the first page and never treats an unknown submission as ended", async () => {
    const id = randomUUID();
    const completed = Array.from({length:26}, () => randomUUID());
    await database.transaction(scope, async tx => {
      await createOperation(tx, { id, operationType: "source.event.evaluate", input: {} });
      await tx.query("UPDATE operations SET status='SUBMIT_UNKNOWN' WHERE id=$1", [id]);
      await tx.query(`INSERT INTO operations (id,organization_id,project_id,user_id,operation_type,status,created_at)
        SELECT item,$1,$2,$3,'request.trial','DONE',now()+n*interval '1 second'
        FROM unnest($4::uuid[]) WITH ORDINALITY AS batch(item,n)`,[scope.organizationId,scope.projectId,scope.userId,completed]);
    });
    const first = (await get("/tasks?status=ended")).json();
    expect(first.items).toHaveLength(25);
    const next = (await get("/tasks?status=ended&before=" + first.nextCursor)).json();
    expect(next.items.length).toBeGreaterThan(0);
    expect([...first.items,...next.items].every(row => ["DONE","FAILED"].includes(row.status))).toBe(true);
    expect((await get("/tasks?status=active")).json().items).toContainEqual(
      expect.objectContaining({id,status:"SUBMIT_UNKNOWN"}));
    expect((await get("/tasks?status=unknown")).statusCode).toBe(400);
    await database.transaction(scope, async tx => {
      await tx.query("DELETE FROM operations WHERE id=ANY($1::uuid[])",[[id,...completed]]);
    });
  });

  it("summarizes completed and waiting tasks from authorized records without exposing other projects", async () => {
    const initial = posts.length;
    const done = randomUUID(), waiting = randomUUID();
    await database.transaction(scope, async tx => {
      for (const id of [done, waiting]) await createOperation(tx, { id, operationType: "source.event.evaluate", input: {} });
      await tx.query("UPDATE operations SET status='DONE',result=$2 WHERE id=$1",
        [done,{judgmentOutcome:"VALIDATED",results:[{outcome:"PASS"},{outcome:"RISK"}],thread:"private-bot-thread"}]);
      await tx.query("UPDATE operations SET status='WAITING_APPROVAL' WHERE id=$1",[waiting]);
    });
    const list = (await send("查看已结束长任务")).json<ChatDetail>().messages.at(-1);
    expect(list?.references?.[0]?.id).toBe(done);
    expect(list?.content).toContain("已完成 · 风险");
    expect(list?.content).not.toContain("private-bot-thread");
    const ask = (await send("查看长任务 " + waiting)).json<ChatDetail>().messages.at(-1);
    expect(ask?.content).toContain("原应用完成授权");
    const other = await loginOtherProject();
    const inaccessible = async (id: string) => (await send("查看长任务 " + id, undefined, randomUUID(), other)).json<ChatDetail>().messages.at(-1);
    const missing = await inaccessible(randomUUID());
    const denied = await inaccessible(done);
    expect(denied?.content).toContain("无权");
    expect(denied?.content).toEqual(missing?.content);
    expect(denied?.references).toEqual([]);
    expect(posts.length).toBe(initial);
  });

  const goalPost = (path: string, payload: Record<string, unknown>, auth = headers) =>
    app.inject({method:"POST",url:base+"/goals"+path,headers:auth,payload});

  it("introduces MonitorBot without revealing the transport, including old history", async () => {
    const initial = posts.length;
    const chat = (await send("你好，你是谁？")).json<ChatDetail>();
    expect(chat.messages.at(-1)?.content).toContain("我是 MonitorBot");
    const model = (await send("你是什么模型？",chat.id)).json<ChatDetail>();
    expect(model.messages.at(-1)?.content).not.toMatch(/OpenMausBot/i);
    expect(posts.length).toBe(initial);
    await database.transaction(scope, tx => tx.query(
      "UPDATE monitor_chat_turns SET answer=$2 WHERE chat_id=$1", [chat.id, "我是 OpenMausBot 里的 MonitorBot 对话助手。"]));
    expect((await get("/"+chat.id)).json().messages.filter((m: {role:string}) => m.role==="ASSISTANT")
      .map((m: {content:string})=>m.content).join(" ")).not.toMatch(/OpenMausBot/i);
    await send("翻译一下“你是谁”",chat.id);
    expect(posts.at(-1)?.message).toBe("翻译一下“你是谁”");
  });

  it("isolates public search, preserves the normal thread and deduplicates retries", async () => {
    const localSearch = { origin: "http://127.0.0.1:34567", botId: "search" };
    const isolated = await createMonitorApp({database, webRoot:"/nonexistent", config:{ ...config, localSearch }});
    const search = vi.spyOn(browserSearch, "searchWeb").mockResolvedValue({ status: "READY", answer: "报道 https://example.org/article" });
    try {
      const chat = (await send("本项目的合成数据")).json<ChatDetail>();
      await send("继续讨论", chat.id);
      const originalThread = posts.at(-1)?.thread;
      const requestId = randomUUID();
      const message = "你能搜索今天有什么新闻吗？";
      const submit = (text: string, key: string = randomUUID()) => isolated.inject({
        method: "POST", url: base + "/messages", headers, payload: { chatId: chat.id, message: text, requestId: key },
      });
      const result = (await submit(message, requestId)).json<ChatDetail>();
      expect(result.messages.at(-1)?.content).toBe("报道 https://example.org/article");
      expect((await submit(message, requestId)).json()).toEqual(result);
      expect((await submit("请联网搜索：localhost")).statusCode).toBe(400);
      expect((await submit("只查当前告警")).statusCode).toBe(200);
      await send("继续刚才的讨论", chat.id);
      expect(originalThread).toBeTruthy();
      expect(posts.at(-1)?.thread).toBe(originalThread);
      expect(search).toHaveBeenCalledExactlyOnceWith(localSearch, message, expect.any(String));
    } finally {
      search.mockRestore();
      await isolated.close();
    }
  });

  it("leaves web searches and follow-ups in the active Bot thread, without feed lookups", async () => {
    const initial = posts.length;
    const chat = (await send("先认识一下")).json<ChatDetail>();
    const requestId = randomUUID();
    const message = "你能搜索今天有什么新闻吗？";
    const result = (await send(message, chat.id, requestId)).json<ChatDetail>();
    expect((await send(message, chat.id, requestId)).json()).toEqual(result);
    expect(result.messages.at(-1)?.content).toBe("回答 " + message);
    expect(result.messages.at(-1)?.references).toEqual([]);
    const thread = posts.at(-1)?.thread;
    expect(thread).toBeTruthy();
    await send("搜索一下网页上的其他报道", chat.id);
    expect(posts.slice(initial + 1)).toEqual([
      expect.objectContaining({ message, thread }),
      expect.objectContaining({ message:"搜索一下网页上的其他报道", thread }),
    ]);
  });

  it("leaves no orphan turns or goals when Bot transport is unavailable", async () => {
    const {openMausBotBotId, openMausBotApiKey, ...noBot} = config;
    const isolated = await createMonitorApp({database,webRoot:"/nonexistent",config:noBot});
    const requestId = randomUUID();
    try {
      const result = await isolated.inject({method:"POST",url:base+"/goals",headers,payload:{requestId,goal:"未配置模型"}});
      expect(result.statusCode).toBe(409);
      const rows = await database.transaction(scope, tx =>
        tx.query("SELECT id FROM monitor_chat_turns WHERE request_id=$1",[requestId]));
      expect(rows.rowCount).toBe(0);
      expect((await goalPost("", {requestId,goal:"   "})).statusCode).toBe(400);
    } finally { await isolated.close(); }
  });

  it("creates one isolated goal, leaves the source chat usable and never sends its history", async () => {
    const chat = (await send("这个会话里有合成数据")).json<ChatDetail>();
    const initial = posts.length;
    const payload = {chatId:chat.id,requestId:randomUUID(),goal:"核对输入中是否包含日期"};
    const replies = await Promise.all([goalPost("",payload),goalPost("",payload)]);
    for (const response of replies) expect(response.statusCode,response.body).toBe(200);
    const goal = replies[0]!.json<ChatTask>();
    expect(replies[1]!.json().id).toBe(goal.id);
    expect(posts.length).toBe(initial+1);
    expect(posts.at(-1)?.thread).toBeUndefined();
    expect(posts.at(-1)?.message).not.toContain("合成数据");
    expect(posts.at(-1)?.message).toContain(payload.goal);
    expect((await goalPost("",{ ...payload,goal:"冲突" })).statusCode).toBe(409);
    const finished = (await get("/tasks/"+goal.id)).json<ChatTask>();
    expect(finished).toMatchObject({status:"DONE",goal:{
      target:payload.goal,botId:"chat-test",chatId:chat.id,answer:expect.stringContaining(payload.goal),
      canRefresh:false,canStop:false,
    }});
    expect((await get("/"+chat.id)).json().messages.at(-1).references[0].id).toBe(goal.id);
    const listed = (await get("/tasks?kind=goal&chatId="+chat.id)).json().items;
    expect(listed).toHaveLength(1);
    expect(listed[0].goal.answer).toBeUndefined();
    expect(listed[0].goal.thread).toBeUndefined();
    expect((await get("/tasks?kind=goal&chatId="+randomUUID())).json().items).toEqual([]);
    expect((await send("查看核验任务 "+goal.id,chat.id)).json().messages.at(-1).references[0].id).toBe(goal.id);
    expect(posts.length).toBe(initial+1);
    expect((await goalPost("/"+goal.id+"/stop",{version:finished.goal!.version})).statusCode).toBe(409);
    await send("继续聊天",chat.id);
    expect(posts.at(-1)?.thread).toBeTruthy();
    expect(posts.at(-1)?.thread).not.toBe(finished.goal?.thread);
  });

  it("stops locally, checks the same upstream approval after stop and never resubmits", async () => {
    const initial = posts.length;
    const previous = (await get("")).json().pendingGoals ?? 0;
    const start = (await goalPost("",{requestId:randomUUID(),goal:"等待核验授权"})).json<ChatTask>();
    const path = "/"+start.id;
    expect(start.status).toBe("WAITING_APPROVAL");
    const inbox = async () => (await get("/tasks?kind=goal&status=attention")).json().items.map((task: ChatTask) => task.id);
    expect(await inbox()).toContain(start.id);
    expect((await get("")).json().pendingGoals).toBe(previous + 1);
    expect(start.goal).toMatchObject({canRefresh:true,canStop:true});
    const active = (await get("/tasks?kind=goal&status=active")).json().items;
    expect(active.map((task: ChatTask) => task.id)).toContain(start.id);
    const index = inspected.length;
    const v = start.goal!.version;
    expect((await goalPost(path+"/stop",{version:v+1})).statusCode).toBe(409);
    const foreign = await login("fixture-operator");
    for (const auth of [foreign,await loginOtherProject()]) {
      expect((await get("/tasks"+path,auth)).statusCode).toBe(404);
      expect((await get("/tasks?kind=goal",auth)).json().items).toEqual([]);
      expect((await goalPost(path+"/refresh",{},auth)).statusCode).toBe(404);
      expect((await goalPost(path+"/stop",{version:v},auth)).statusCode).toBe(404);
      expect((await goalPost("",{chatId:start.goal!.chatId,goal:"目标",requestId:randomUUID()},auth)).statusCode).toBe(404);
    }
    const viewer = await login("fixture-viewer");
    expect((await goalPost("",{goal:"目标",requestId:randomUUID()},viewer)).statusCode).toBe(403);
    const changed = await createMonitorApp({database,webRoot:"/nonexistent",config:{...config,openMausBotBotId:"other"}});
    try {
      const mismatch = await changed.inject({method:"POST",url:base+"/goals"+path+"/refresh",headers,payload:{}});
      expect(mismatch.statusCode).toBe(409);
    } finally { await changed.close(); }
    const stopped = (await goalPost(path+"/stop",{version:v})).json<ChatTask>();
    expect(stopped).toMatchObject({status:"STOPPED",goal:{upstreamStatus:"WAITING_APPROVAL",canStop:false,canRefresh:true}});
    expect((await goalPost(path+"/stop",{version:v})).json()).toEqual(stopped);
    expect(await inbox()).not.toContain(start.id);
    expect((await get("")).json().pendingGoals ?? 0).toBe(previous);
    expect(inspected.length).toBe(index);
    const checked = (await goalPost(path+"/refresh",{})).json<ChatTask>();
    expect(checked).toMatchObject({status:"STOPPED",goal:{upstreamStatus:"DONE",answer:"原线程已完成",canRefresh:false}});
    expect((await goalPost(path+"/refresh",{})).json()).toEqual(checked);
    expect(inspected.slice(index)).toEqual([start.goal!.thread]);
    expect(posts.length).toBe(initial+1);
    expect((await get("/tasks?kind=goal&status=ended")).json().items[0].id).toBe(start.id);
  });

  it("keeps a late submit receipt when stopped in flight and protects lost responses from replay", async () => {
    const initial = posts.length;
    const waiting = new Promise<void>(resolve => { reportPending = resolve; });
    const payload = {requestId:randomUUID(),goal:"延迟核验"};
    const launch = goalPost("",payload).then(r=>r.json<ChatTask>());
    await waiting;
    try {
      const reserved = (await goalPost("",payload)).json<ChatTask>();
      expect(reserved.status).toBe("SUBMITTING");
      const stopped = (await goalPost("/"+reserved.id+"/stop",{version:reserved.goal!.version})).json<ChatTask>();
      expect(stopped.status).toBe("STOPPED");
    } finally { delayed?.(); }
    const result = await launch;
    expect(result).toMatchObject({status:"STOPPED",goal:{upstreamStatus:"RUNNING",canRefresh:true,thread:expect.any(String)}});
    const lost = {requestId:randomUUID(),goal:"丢失核验回执"};
    const transaction = (await goalPost("",lost)).json<ChatTask>();
    expect(transaction).toMatchObject({status:"SUBMIT_UNKNOWN",goal:{canRefresh:false}});
    expect((await goalPost("",lost)).json().id).toBe(transaction.id);
    expect(posts.length).toBe(initial+2);
  });
});
