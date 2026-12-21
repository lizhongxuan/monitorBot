import { policyInstruction } from "../../monitor/assistant-policy.ts";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { Pool } from "pg";
import * as browserSearch from "../../monitor/adapters/openmausbot/search.ts";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../../config.ts";
import { createMonitorApp } from "../../main.ts";
import { seedLocalFixture } from "../../monitor/seed.ts";
import { internalHeaders } from "../../monitor/auth.ts";
import { localActor } from "../../monitor/personal.ts";
import { isDisposableTestDatabaseUrl } from "../../monitor/test-database.ts";
import { MonitorDatabase } from "../../monitor/store/database.ts";
import { applyMigrations } from "../../monitor/store/migrations.ts";
import { enqueueInAppNotification } from "../../monitor/in-app.ts";
import { evaluateSourceEvent } from "../../worker.ts";
import type { StoredJob } from "../../monitor/store/types.ts";
import { releaseScope } from "../../monitor/request-analysis.ts";
import { insertSourceEvent, reviewRuleVersion, setRuleAction, upsertCapability, createTicket, createEvidence, createMonitorEvent, createVerdict, createOperation, enqueueJob, reserveBotApiAttempt } from "../../monitor/store/repositories.ts";
import type { ChatDetail, ChatTask } from "../../../web/monitor/src/chat-contract.ts";
import { acceptTask, ensureMainSession, getTask, taskChanges } from "../../monitor/tasks.ts";
import { beginRouting, finishRouting } from "./review-fixture.ts";
import { SLOW_TURN } from "./chat.ts";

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
      if (thread?.startsWith("quiet_")) {
        res.writeHead(202).end(JSON.stringify({ thread, status:"working" }));
        return;
      }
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
    // Validate the wire envelope before the fixture interprets the underlying chat request.
    const prefix = policyInstruction("main");
    if (!payload.message.startsWith(prefix)) { res.writeHead(400).end(); return; }
    payload.message = payload.message.slice(prefix.length);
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
    else if (payload.message === "安静等待") res.writeHead(202).end(JSON.stringify({ thread:"quiet_"+randomUUID(), status: "working" }));
    else if (payload.message === "长时间处理") res.writeHead(202).end(JSON.stringify({ thread, status: "working" }));
    else if (payload.message === "断线") res.destroy();
    else if (payload.message === "乱序响应") res.end(JSON.stringify({ thread: "wrong_thread", reply: "其他会话内容" }));
    else if (payload.message === "额度用完") res.writeHead(429).end(JSON.stringify({ error: "limited" }));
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
  const otherProject = { organizationId: "00000000-0000-4000-8000-000000000002", projectId: "00000000-0000-4000-8000-000000000201", userId: "fixture-other-org" };
  async function loginOtherProject() {
    const other = otherProject;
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

  it("displays old login failures without a dead link or a replay action", async () => {
    const id = (await send("这一轮的聊天测试")).json().id;
    await database.transaction(scope, tx => tx.query(
      "UPDATE monitor_chat_turns SET status='FAILED',answer=$2,native_run=$3 WHERE chat_id=$1",
      [id,"这一轮没能开始：模型服务没有登录，或者登录已过期。详细记录可以点「上游会话」查看。",JSON.stringify({since:1,steps:[]})]));
    const message = (await get("/"+id)).json().messages.at(-1);
    expect(message.content).not.toMatch(/上游会话|重试/);
    expect(message.startIssue).toMatchObject({detail:expect.stringContaining("登录"),retryable:false});
  });

  it("only offers startup retry on the latest plain turn, keeping the diagnosis separate from the answer", async () => {
    const id = (await send("看看今天的模型更新")).json().id;
    const detail = "Kiro · HTTP 401";
    const retryHint = "Kiro 登录已过期。请在终端运行 kiro-cli login，登录后回复「重试」。";
    await database.transaction(scope, tx => tx.query(
      "UPDATE monitor_chat_turns SET status='FAILED',answer='请重新登录。',native_run=$2 WHERE chat_id=$1",
      [id, JSON.stringify({since:1,steps:[],startIssue:{detail,retryHint}})]));
    const latest = async () => (await get("/"+id)).json().messages;
    expect((await latest()).at(-1)).toMatchObject({content:retryHint,startIssue:{detail,retryable:true}});
    await send("聊点别的",id);
    const previous = (await latest()).find((m: {startIssue?:object})=>m.startIssue);
    expect(previous).toMatchObject({content:"请重新登录。",startIssue:{detail,retryable:false}});
  });

  it("keeps the quoted message separate from the answer and sends both to the same thread", async () => {
    const id = (await send("帮我想两种方案")).json().id;
    const replyTo = {author:"moni",text:"方案一按时间，方案二按来源"};
    const payload = {chatId:id, requestId:randomUUID(), message:"用第二种", replyTo};
    const post = (body: object) => app.inject({method:"POST",url:base+"/messages",headers,payload:body});
    const sent = await post(payload);
    expect(sent.statusCode).toBe(200);
    const messages = (await get("/"+id)).json().messages;
    expect(messages.at(-2)).toMatchObject({role:"USER",content:payload.message,replyTo});
    expect(messages.at(-1).content).toContain(payload.message);
    expect(messages.at(-1).content).toContain(replyTo.text);
    expect((await post({...payload,requestId:randomUUID(),eventId:randomUUID()})).statusCode).toBe(400);
    expect((await post({...payload,requestId:randomUUID(),replyTo:{...replyTo,text:" "}})).statusCode).toBe(400);
    expect((await post({...payload,requestId:randomUUID(),replyTo:{...replyTo,text:"字".repeat(4001)}})).statusCode).toBe(400);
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
    expect(read.messages.at(-1)?.content).toContain("异常记录");
    expect((await get("")).json().items).toContainEqual(expect.objectContaining({id:started.id,status:"WAITING_APPROVAL"}));
    expect((await send("继续普通提问", started.id)).statusCode).toBe(409);
    // Retest N13: this turn still has a live thread, so a refresh after 4 minutes re-queries it (and it resolves)
    // instead of ending it FAILED at the 3-minute mark the way a thread-less SUBMIT_UNKNOWN turn does.
    await database.transaction(scope, tx => tx.query("UPDATE monitor_chat_turns SET created_at=now()-interval '4 minutes' WHERE chat_id=$1 AND status='WAITING_APPROVAL'", [started.id]));
    const done = (await refresh(started.id)).json();
    expect(done.status).toBe("READY");
    expect(done.messages.map((m: { content: string }) => m.content)).toEqual([
      "长时间处理", "只查未关闭的告警", read.messages.at(-1)?.content, "已授权并完成",
    ]);
    const stale = await app.inject({method:"POST",url:base+"/messages",headers,
      payload:{chatId:started.id, requestId:randomUUID(), localOnly:true, message:"问一个普通问题"}});
    expect(stale.statusCode).toBe(409);
    expect(stale.json().message ?? stale.json().error.message).toContain("没有发给助手");
    expect(stale.json().message ?? stale.json().error.message).not.toMatch(/告警|项目|新建对话/);
    expect((await refresh(started.id)).json()).toEqual(done);
    expect(inspections).toBe(2);
    expect(posts.length).toBe(initial + 1);
  });

  it("resumes the original thread from persisted turns without a browser or a second submission", async () => {
    const { followChats } = await import("./chat.ts");
    const before = posts.length;
    const original = (await send("长时间处理")).json<ChatDetail>();
    expect(original.status).toBe("WORKING");
    await followChats({ database, config });
    const reopened = (await get("/" + original.id)).json<ChatDetail>();
    expect(reopened.status).toBe("READY");
    expect(reopened.messages.filter(m => m.role === "ASSISTANT")).toHaveLength(1);
    expect(posts).toHaveLength(before + 1);
  });

  it("keeps the version and audit stable while the same job reports no change", async () => {
    const {id}=(await send("安静等待")).json<ChatDetail>();
    const snapshot=()=>database.transaction(scope,async t=>(await t.query(
      "SELECT version,updated_at,(SELECT count(*) FROM audit_log WHERE object_id=$1::text AND action='chat.refreshed') AS n FROM monitor_chat_turns WHERE chat_id=$1::uuid",[id])).rows);
    expect((await refresh(id)).json().status).toBe("WORKING");
    const first=await snapshot();
    expect((await refresh(id)).json().status).toBe("WORKING");
    expect(await snapshot()).toEqual(first);
  });

  it("never retries unknown POSTs, or accepts a reply for another thread", async () => {
    const initial = posts.length;
    const key = randomUUID();
    const lost = (await send("断线", undefined, key)).json<ChatDetail>();
    expect(lost.status).toBe("SUBMIT_UNKNOWN");
    expect((await send("断线", undefined, key)).json().id).toBe(lost.id);
    expect((await send("新消息", lost.id)).statusCode).toBe(409);
    expect(posts.length).toBe(initial + 1);
    // Retest E P1-8: a refresh within three minutes keeps waiting; after that the turn ends FAILED (never resent)
    // and the chat takes a new message again instead of staying read-only for good.
    expect((await refresh(lost.id)).json<ChatDetail>().status).toBe("SUBMIT_UNKNOWN");
    await database.transaction(scope, tx => tx.query("UPDATE monitor_chat_turns SET created_at=now()-interval '4 minutes' WHERE chat_id=$1", [lost.id]));
    const ended = (await refresh(lost.id)).json<ChatDetail>();
    expect(ended.status).toBe("FAILED");
    expect(JSON.stringify(ended)).toContain("一直没等到回复");
    expect(JSON.stringify(ended)).not.toContain("执行端");
    expect(posts.length).toBe(initial + 1);
    expect((await send("新消息", lost.id)).statusCode).toBe(200);
    // K3 (X6): a rate limit or used-up quota is said as such with a next step, never as "Bot 正忙".
    const limited = (await send("额度用完")).json<ChatDetail>();
    expect(limited.status).toBe("FAILED");
    expect(limited.messages.at(-1)?.content).toBe("模型额度用完了，或者请求太频繁。过一会儿再说一次，或在「Bot 设置」里换个模型。");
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

  it("paginates across a reply boundary, retaining each receipt and one system failure",async()=>{
    const requestId=randomUUID();
    const first=(await send("只查未关闭的告警",undefined,requestId)).json<ChatDetail>();
    expect(first.messages).toHaveLength(2);
    const original=first.messages[0]!.id;
    const same=(await send("只查未关闭的告警",undefined,requestId)).json<ChatDetail>();
    expect(same.messages).toEqual(first.messages);
    const second=(await send("只查未关闭的告警",first.id)).json<ChatDetail>();
    const joined=second.messages[2]!.id;
    await database.transaction(scope,tx=>tx.query("UPDATE monitor_chat_turns SET answer=NULL,routing=$2 WHERE id=$1",
      [joined,{state:"done",action:"joined"}]));
    for(let n=0;n<24;n++) expect((await send("只查未关闭的告警",first.id)).statusCode).toBe(200);
    const latest=(await get("/"+first.id)).json<ChatDetail>();
    expect(latest.nextCursor).toBe(original+"-reply");
    const early=(await get("/"+first.id+"?before="+latest.nextCursor)).json<ChatDetail>();
    expect(early.messages).toEqual([first.messages[0]]);
    const ids=[...early.messages,...latest.messages].map(m=>m.id);
    expect(new Set(ids).size).toBe(51);
    expect(ids.slice(0,3)).toEqual([original,original+"-reply",joined]);
    const last=latest.messages.at(-2)!.id;
    await database.transaction(scope,tx=>tx.query("UPDATE monitor_chat_turns SET routing=$2,answer='服务暂时不可用' WHERE id=$1",
      [last,{state:"done",action:"unavailable",inputIds:[last]}]));
    const failed=(await get("/"+first.id)).json<ChatDetail>();
    expect(failed.messages.at(-1)).toMatchObject({role:"NOTICE",responseFailure:[last],content:"服务暂时不可用"});
    expect(failed.messages.at(-1)?.invalidPlan).toBeUndefined();
    for (const detail of [
      {invalidPlan:true}, // still explains the failure after the diagnostic retention window
      {rechecked:true,planner:[{verdict:"extra_field:text"},{verdict:"bad_field",raw:"private output"}]},
    ]) {
      await database.transaction(scope,tx=>tx.query("UPDATE monitor_chat_turns SET routing=$2 WHERE id=$1",
        [last,{state:"done",action:"unavailable",inputIds:[last],...detail}]));
      const notice=(await get("/"+first.id)).json<ChatDetail>().messages.at(-1);
      expect(notice?.retryVersion).toBeUndefined(); // grouped or historical notices cannot be replayed
      expect(notice).toMatchObject({role:"NOTICE",invalidPlan:true,responseFailure:[last],
        content:"这次没能处理，尚未执行任何操作。原消息已保留。"});
      expect(JSON.stringify(notice)).not.toContain("private output");
    }
  });

  it("keeps ordinary questions with the assistant and explicit local requests on the device", async () => {
    for (const message of ["你帮我看看最近有什么小孩相关的新闻", "只看今天的新闻", "查一下最近有什么 AI 大事件", "只看前两段，帮我总结一下"]) {
      const response = (await send(message)).json<ChatDetail>();
      expect(response.messages.at(-1)?.content).toBe("回答 " + message);
    }
    const initial = posts.length;
    for (const message of ["只查本机的新闻记录", "只看今天的告警", "查一下本机的事件记录"]) {
      const result = (await send(message)).json<ChatDetail>();
      expect(result.messages.at(-1)?.content).not.toMatch(/当前项目|本项目|普通消息请|新建对话/);
    }
    expect(posts.length).toBe(initial);
  });

  it("offers a stream only for the owner's plain answer with its own receipt, never a routing decision",async()=>{
    const chat=(await send("讲个笑话")).json<ChatDetail>();
    const id=chat.messages.find(m=>m.role==="USER")!.id;
    const set=async(answerOnly:boolean,sendId:string,refuseNative:boolean)=>{
      await database.transaction(scope,tx=>tx.query("UPDATE monitor_chat_turns SET routing=$2,answer=NULL WHERE id=$1",
        [id,{state:"watch",answerOnly,thread:"thread",run:{request:"receipt",sendId,refuseNative}}]));
      return (await get("/"+chat.id)).json<ChatDetail>().streams;
    };
    expect(await set(false,id,true)).toBeUndefined();
    expect(await set(true,"another",true)).toBeUndefined();
    expect(await set(true,id,false)).toBeUndefined();
    expect(await set(true,id,true)).toEqual([{id,queued:false}]);
    expect((await get("/"+chat.id+"/stream/"+id,await login("fixture-operator"))).statusCode).toBe(404);
    await database.transaction(scope,tx=>tx.query("UPDATE monitor_chat_turns SET routing=$2,answer='答复' WHERE id=$1",[id,{state:"done",action:"answer"}]));
  });

  it("pages a lookup introduction, read receipts and a late answer independently and only for their owner", async () => {
    const operator = await login("fixture-operator");
    const first = (await send("查未关闭的告警", undefined, randomUUID(), operator)).json<ChatDetail>();
    const other = (await send("查未关闭的告警", undefined, randomUUID(), operator)).json<ChatDetail>();
    const turn = first.messages[0]!.id;
    const ack = {id:randomUUID(), text:"我去核对最新记录。", at:new Date(Date.now()+1000).toISOString()};
    const member = {...scope, userId:"fixture-operator"};
    const read = async (cursor = "") => (await get("/"+first.id+cursor, operator)).json<ChatDetail>();
    await database.transaction(member, async tx => {
      await tx.query("UPDATE monitor_chats SET kind='main' WHERE id=$1", [first.id]);
      await tx.query("UPDATE monitor_chat_turns SET answer=$2, routing=$3 WHERE id=$1",
        [turn, ack.text, {action:"lookup", state:"done", lookupAck:ack}]);
    });
    try {
      const pending = await read();
      expect(pending.messages.map(m=>m.id)).toEqual([turn, ack.id]);
      expect(pending.messages[1]).toMatchObject({role:"ASSISTANT", content:ack.text, lookupFor:turn});
      await database.transaction(member, async tx => {
        await tx.query(`INSERT INTO monitor_reminders (organization_id,project_id,user_id,id,kind,dedupe_key,
          title,body,state,created_at,read_at,shown_at,notice_event,target_type,target_id)
          SELECT $1,$2,$3,gen_random_uuid(),'NOTICE','history-'||i,'已调整间隔 '||i,'','READ',
            $4::timestamptz+i*interval '1 second',now(),now(),'SETTING_CHANGED','setting','interval'
          FROM generate_series(1,49) i`, [member.organizationId, member.projectId, member.userId, ack.at]);
        await tx.query(`UPDATE monitor_chat_turns SET answer='核对完毕',routing=routing||'{"published":true}'::jsonb,
          updated_at=$2::timestamptz + interval '1 minute' WHERE id=$1`,[turn,ack.at]);
      });
      const latest = await read();
      expect(latest.messages).toHaveLength(50);
      expect(latest.messages[0]?.reminder).toMatchObject({kind:"NOTICE",state:"READ",title:"已调整间隔 1"});
      expect(latest.messages.at(-1)).toMatchObject({id:turn+"-reply",content:"核对完毕"});
      expect((await read("?before="+latest.nextCursor)).messages).toEqual(pending.messages);
      expect((await read("?before="+ack.id)).messages).toEqual([first.messages[0]]);
      expect((await read()).messages).toEqual(latest.messages);
      expect((await get("/"+other.id, operator)).json<ChatDetail>().messages).toEqual(other.messages);
      expect((await get("/"+first.id)).statusCode).toBe(404);
    } finally {
      await database.transaction(member, async tx => {
        await tx.query("DELETE FROM monitor_reminders WHERE user_id=$1 AND dedupe_key LIKE 'history-%'",[member.userId]);
        await tx.query("UPDATE monitor_chats SET kind='sub' WHERE id=$1", [first.id]);
      });
    }
  });

  it("binds a queued lookup to its own message, then replaces it only with that task's result",async()=>{
    const message="查询演示数据";
    const chat=(await send(message)).json<ChatDetail>();
    const id=chat.messages.find(m=>m.role==="USER")!.id;
    const taskId=await database.transaction(scope,async tx=>{
      const {task}=await acceptTask(tx,{message,requestId:"follow:"+id,sessionId:chat.id},null);
      await tx.query(`UPDATE monitor_chat_turns SET routing=$2,answer='等待中' WHERE id=$1`,
        [id,{state:"done",action:"lookup",taskId:task.id}]);
      return task.id;
    });
    const read=async()=> (await get("/"+chat.id)).json<ChatDetail>();
    expect((await read()).streams).toEqual([{id,queued:true}]);
    expect((await read()).messages.map(m=>m.content)).not.toContain("等待中");
    await database.transaction(scope,tx=>tx.query(`UPDATE monitor_tasks SET status='RUNNING',thread_id='thread',
      native_run=$2 WHERE id=$1`,[taskId,{request:"receipt",sendId:"send",since:1,steps:[]}]));
    expect((await read()).streams).toEqual([{id,queued:false}]);
    expect((await get("/"+chat.id+"/stream/"+id,await login("fixture-operator"))).statusCode).toBe(404);
    await database.transaction(scope,async tx=>{
      await tx.query("UPDATE monitor_tasks SET status='DONE' WHERE id=$1",[taskId]);
      await tx.query("UPDATE monitor_chat_turns SET answer='结果已核对' WHERE id=$1",[id]);
    });
    const done=await read();
    expect(done.streams).toBeUndefined();
    expect(done.messages.at(-1)?.content).toBe("结果已核对");
  });

  it("keeps requests about concepts on the Bot and resolves lookups without using that thread", async () => {
    const chat = (await send("什么是告警？")).json<ChatDetail>();
    expect(chat.messages.at(-1)?.content).toBe("回答 什么是告警？");
    const recent = posts.length;
    const lookup = (await send("查未关闭的告警", chat.id)).json<ChatDetail>();
    expect(lookup.messages.at(-1)?.content).toContain("异常记录");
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
    expect(reply.messages.at(-1)?.content).toContain("无法查看模拟连接明细");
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
      ["查询编号为 TASK-99 的长任务", "完整的任务或异常编号"],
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
    expect(first?.content).toContain("来源 合成发版异常样本");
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
    expect(ask?.content).toContain("任务等待确认");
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

  it("introduces the selected assistant without revealing the transport, including old history", async () => {
    const initial = posts.length;
    const chat = (await send("你好，你是谁？")).json<ChatDetail>();
    expect(chat.messages.at(-1)?.content).toContain("我是 moni，你的个人助理");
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

  it("keeps personal introductions on the model path even offline or rate limited", async () => {
    const origin = config.openMausBotBaseUrl!;
    const personal = await createMonitorApp({database,webRoot:"/nonexistent",config:{
      ...config,localFixtureAuth:false,personal:"local",localTaskOrigin:origin,botApiRateLimit:1,
    }});
    const actor = localActor("local","");
    const localSend = (message:string, extra:object={}) => personal.inject({method:"POST",url:base+"/messages",
      headers:internalHeaders(personal,actor),payload:{message,requestId:randomUUID(),...extra}});
    const fetch = vi.spyOn(globalThis,"fetch").mockRejectedValue(new Error("unexpected model call"));
    try {
      const offline=await localSend("你是谁？");
      expect(offline.statusCode).toBe(409);
      expect(offline.body).toContain("本机助手服务");
      fetch.mockClear();
      await database.transaction(actor,async tx=>{
        const keys=[actor.organizationId,actor.projectId,actor.userId];
        await tx.query(`INSERT INTO monitor_native_bots(organization_id,project_id,user_id,origin,bot_id,profile)
          VALUES ($1,$2,$3,$4,'personal',$5)`,[...keys,origin,{id:"personal",name:"moni",instanceId:"test",model:"demo",intensity:""}]);
        await reserveBotApiAttempt(tx,{botId:"native:"+origin+"/bots/personal",limit:1,windowMs:60_000});
      });
      for (const message of ["你还会做什么?", "你是谁？", "你好", "你还会做什么？帮我查新闻"])
        expect((await localSend(message)).statusCode).toBe(429);
      expect((await localSend("你是谁？",{replyTo:{author:"我",text:"翻译这句"}})).statusCode).toBe(429);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      fetch.mockRestore();
      await personal.close();
    }
  });

  it("keeps native tools scoped to a bound bot, member, thread and exact send",async()=>{
    const origin="http://127.0.0.1:34569";
    const isolated=await createMonitorApp({database,webRoot:"/nonexistent",config:{...config,localTaskOrigin:origin,nativeBotIds:["approved"]}});
    const admin=await login("fixture-super-admin");
    const profile={id:"approved",name:"研究助手",approvalMode:"ask",browser:true,browserProfile:"guest",
      modelSelection:{instanceId:"local",model:"demo"},tasks:[{threadId:"abc"}],mcpServers:["local-tools"]};
    const decisions:unknown[]=[];
    const changes:{settings?:object}[]=[];
    let count=0;
    let state="running";
    let children:object[]=[];
    let lines:object[]=[];
    let respondFails=false;
    const interrupts:unknown[]=[];
    const fetcher=vi.spyOn(globalThis,"fetch").mockImplementation(async(url,init)=>{
      const path=String(url).slice(origin.length+5);
      if(path==="instances")return Response.json({instances:["kiro","codex"].map(instanceId=>({
        instanceId,driverKind:instanceId==="kiro"?"kiroAgent":"codex",displayName:instanceId,
        snapshot:{state:"available",authenticated:true},models:{options:[{id:"agent-default"}]}}))});
      if(path==="bots"||path==="bots/approved"){
        const body=JSON.parse(String(init?.body));
        changes.push(body);
        if(path==="bots")return Response.json({bot:{id:body.id,...body.settings,modelSelection:body.modelSelection}});
        Object.assign(profile,body);
        return Response.json({bot:profile});
      }
      if(path==="bots?messages=0")return Response.json({bots:[profile]});
      if(path==="bots/approved?messages=0")return Response.json({bot:profile});
      if(path==="bots/approved/tasks")return Response.json({task:profile.tasks[0]});
      if(path==="threads/abc/job"||path==="threads/def/job")return Response.json({now:100*count+1});
      if(path.startsWith("threads/abc/job?"))return Response.json({threadId:"abc",state,nodes:children});
      if(path==="files?name=test.txt")return Response.json({path:"test-upload.txt"});
      if(path==="bots/approved/messages"){
        const {sendId,text,mode,threadId}=JSON.parse(String(init?.body));
        const id="u"+(++count);
        const at=count*100-50;
        const input={id,at,sendId,kind:"text",role:"user",text};
        const tool={id:"t"+count,at:at+1,kind:"activity",role:"bot",requestMessageId:id,tool:{name:"browser_agent_browser_open",ok:true,input:'{"url":"https://example.org/"}'}};
        lines.push(input,tool,tool,{id:"r"+count,at:at+2,kind:"text",role:"bot",requestMessageId:id,turnTerminal:true,turnSucceeded:true,text:"答复"+count+" https://example.org/ https://example.net/"});
        if(mode==="goal")lines.push({id:"goal-card",role:"bot",at:at+1,kind:"goal.run",goalRun:{
          startedAt:at,coordinatorBotId:"approved",goal:text,status:"working",runId:"only-this-goal",
        }});
        return Response.json({threadId,message:input});
      }
      if(path==="threads/abc/respond"){
        if(respondFails){ respondFails=false; return new Response("busy",{status:409}); }
        const body=JSON.parse(String(init?.body));
        decisions.push(body);
        return Response.json({ok:true,outcome:body.behavior==="allow"?"allowed-once":body.behavior==="deny"?"rejected":"answered"});
      }
      if(path==="threads/abc/messages?limit=100")return Response.json({messages:lines});
      if(path.startsWith("bots/approved/requests/")){
        if(!init?.body)return Response.json({messageId:"u"+count,phase:"working",activeTurnId:"slow",activeLeafId:"leaf",executionId:"exec"});
        interrupts.push(JSON.parse(String(init.body)));return Response.json({ok:true,outcome:"stopped"});
      }
      throw Error("Unexpected endpoint "+path);
    });
    const post=(url:string,payload:object,auth=admin)=>isolated.inject({method:"POST",url:base+url,headers:auth,payload});
    try{
      expect((await post("/bots",{bind:"approved"},headers)).statusCode).toBe(403);
      expect((await post("/bots",{bind:"other"})).statusCode).toBe(403);
      // The first binding is the member's main Bot; users cannot pick another one per message.
      expect((await post("/bots",{bind:"approved"})).statusCode).toBe(200);
      const create={name:"新建",instanceId:"kiro",model:"agent-default"};
      expect((await post("/bots",create,headers)).statusCode).toBe(403);
      expect((await post("/bots",{...create,instanceId:"missing"})).statusCode).toBe(400);
      expect((await post("/bots",create)).statusCode).toBe(200);
      expect(changes[0]?.settings).toMatchObject({approvalMode:"ask",browser:true,browserProfile:"guest"});
      expect(changes[0]?.settings).not.toHaveProperty("toolScope");
      expect(changes[0]?.settings).not.toHaveProperty("computer");
      expect((await post("/bots",{id:"approved",name:"研究助手",instanceId:"codex",model:"agent-default"})).statusCode).toBe(200);
      expect(changes[1]).toMatchObject({toolScope:null,approvalMode:"ask",browser:true});
      expect(changes[1]).not.toHaveProperty("mcpServers");
      const identity=await post("/messages",{requestId:randomUUID(),message:"你能干嘛"});
      // The introduction uses the main Bot's stored name (GET /assistant), not the bound Bot's upstream name.
      expect(identity.json().messages.at(-1).content).toMatch(/^我是 moni，你的个人助理。/);
      expect(count).toBe(0);
      // Simulate the previous release's persisted profile and upstream scope.
      const adminScope={...scope,userId:"fixture-super-admin"};
      await database.transaction(adminScope,async tx=>{
        const old=await tx.query(`UPDATE monitor_native_bots SET profile=profile||'{"browser":false}'::jsonb
          WHERE origin=$1 AND bot_id='approved'`,[origin]);
        expect(old.rowCount).toBe(1);
      });
      Object.assign(profile,{browser:false,computer:"off",browserProfile:undefined,toolScope:{allow:[]}});
      const body={requestId:randomUUID(),message:"你找一下云之家的cli，仅查询公开网页"};
      expect((await post("/messages",{...body,nativeBot:"approved"})).statusCode).toBe(400);
      const chat=(await post("/messages",body)).json<ChatDetail>();
      expect(chat.status).toBe("WORKING");
      expect(changes[2]).toMatchObject({toolScope:null,computer:null,browser:true});
      await database.transaction(adminScope,async tx=>{
        const saved=await tx.query(`SELECT profile FROM monitor_native_bots WHERE origin=$1 AND bot_id='approved'`,[origin]);
        expect(saved.rows[0]!.profile).not.toHaveProperty("browser");
      });
      expect((await post("/messages",body)).json().id).toBe(chat.id);
      expect(count).toBe(1);
      const poll=async()=> (await post("/"+chat.id+"/refresh",{})).json<ChatDetail>();
      expect((await poll()).messages[0]?.steps).toHaveLength(3);
      lines.splice(1,0,{role:"bot",kind:"text",id:"lead",at:51,requestMessageId:"u1",text:"我先查一下。"});
      expect(await poll()).toMatchObject({status:"WORKING",liveProgress:"我先查一下。"});
      state="needs-input";
      expect((await poll()).status).toBe("WAITING_APPROVAL");
      const parent={role:"bot",kind:"activity",id:"tool",at:54,requestMessageId:"u1",tool:{name:"Fetch URL",input:'{"url":"https://example.org/"}'}};
      const card={role:"bot",kind:"options",id:"ask",at:55,requestMessageId:"u1",parentId:"tool",
        card:{requestType:"permission",requestId:"only-live",subtitle:"Fetch URL",tool:"tool"}};
      const upstreamAt = performance.now();
      lines.push(parent,card);
      const { followChats } = await import("./chat.ts");
      await followChats({ database, config: { ...config, localTaskOrigin: origin, nativeBotIds: ["approved"] } });
      const atRest = await database.transaction(adminScope, t => t.query("SELECT native_run->'pending' AS pending FROM monitor_chat_turns WHERE chat_id=$1", [chat.id]));
      expect(atRest.rows[0]?.pending).toMatchObject({ kind: "permission" });
      console.log("simulated upstream ready to persisted card, ms", performance.now() - upstreamAt);
      const pending=(await poll()).pending!;
      expect(pending).toMatchObject({kind:"permission",tool:"Fetch URL",canAllow:true});
      expect(JSON.stringify(pending)).not.toContain("only-live");
      const respond=(actionId:string,behavior="allow",auth=admin,message?:string)=>
        post("/"+chat.id+"/respond",{actionId,behavior,message},auth);
      expect((await respond(pending.id,"allow",headers)).statusCode).toBe(403);
      expect((await respond(pending.id,"always")).statusCode).toBe(400);
      expect((await respond(pending.id,"answer",admin,"yes")).statusCode).toBe(409);
      parent.tool.input='{"url":"https://example.net/"}';
      const changed=(await respond(pending.id)).json<ChatDetail>().pending!;
      expect(changed.id).not.toBe(pending.id);
      expect((await respond(pending.id)).statusCode).toBe(409);
      expect(decisions).toEqual([]);
      const pair=await Promise.all([respond(changed.id),respond(changed.id)]);
      expect(pair.map(r=>r.statusCode).sort()).toEqual([200,409]);
      expect(decisions).toEqual([{requestId:"only-live",behavior:"allow"}]);
      expect((await poll()).pending).toBeUndefined();
      card.card.requestId="second";
      const again=(await poll()).pending!;
      expect((await respond(again.id,"deny")).json().status).toBe("WORKING");
      expect(decisions[1]).toEqual({requestId:"second",behavior:"deny"});
      // Retest E P1-10: an answer the executor did not take is not "handled": the card comes back to the owner.
      card.card.requestId="third";
      const third=(await poll()).pending!;
      respondFails=true;
      const lostAnswer=(await respond(third.id,"deny")).json<ChatDetail>();
      expect(lostAnswer.status).toBe("WAITING_APPROVAL");
      expect(lostAnswer.pending).toMatchObject({kind:"permission",tool:"Fetch URL"});
      expect((await respond(lostAnswer.pending!.id,"deny")).json().status).toBe("WORKING");
      expect(decisions.slice(2)).toEqual([{requestId:"third",behavior:"deny"}]);
      decisions.splice(2);
      lines.push({...card,id:"question",at:56,card:{requestType:"question",requestId:"ask-user",title:"查询哪天？",options:["今天","昨天"]}});
      const question=(await poll()).pending!;
      expect(question.kind).toBe("question");
      expect((await respond(question.id)).statusCode).toBe(409);
      expect((await respond(question.id,"answer",admin," 今天 ")).json().status).toBe("WORKING");
      expect(decisions[2]).toEqual({requestId:"ask-user",behavior:"answer",message:"今天"});
      lines.splice(-3);
      state="completed";
      expect((await poll()).messages[0]?.receipts).toEqual(["已允许一次 · Fetch URL","已拒绝 · Fetch URL","已拒绝 · Fetch URL","已回答 · 查询哪天？"]);
      expect((await poll()).messages[0]?.reviews).toMatchObject([
        {id:changed.id, behavior:"allow", target:"example.net", receiptIndex:0},
        {id:again.id, behavior:"deny", receiptIndex:1},
        {id:third.id, behavior:"deny", receiptIndex:2},
        {id:question.id, behavior:"answer", answer:"今天", headline:"查询哪天？", receiptIndex:3},
      ]);
      expect((await poll()).messages.at(-1)?.content).toBe("我先查一下。\n\n答复1 https://example.org/ https://example.net/");
      const next={requestId:randomUUID(),message:"继续",chatId:chat.id};
      expect((await post("/messages",{...next,nativeBot:"other"})).statusCode).toBe(400);
      expect((await post("/messages",next)).json().status).toBe("WORKING");
      const result=await poll();
      expect(result.messages.at(-1)?.content).toMatch(/^答复2/);
      expect(result.messages.at(-2)?.steps).toHaveLength(3);
      expect(count).toBe(2);
      await post("/messages",{...next,requestId:randomUUID()});
      children=[{parentId:"parent",status:"failed"}];
      // X5: a failed step says so with a next step, never 上游会话.
      expect((await poll()).messages.at(-1)?.content).toMatch(/^这次没做完：中间有一步出错了。再说一次试试。/);
      expect((await poll()).messages.at(-1)?.content).not.toContain("上游会话");
      children=[];
      // K5: a turn the model never answers ends 15 minutes after the message, with a next step, and its upstream
      // turn is stopped; before that it keeps waiting.
      state="running";
      expect((await post("/messages",{...next,requestId:randomUUID()})).json().status).toBe("WORKING");
      // The whole chat moves back in time together, so the turns keep their order.
      const age=(minutes:number)=>database.transaction(adminScope,tx=>tx.query(
        "UPDATE monitor_chat_turns SET created_at=created_at-make_interval(mins=>$2) WHERE chat_id=$1",[chat.id,minutes]));
      await age(14);
      expect((await poll()).status).toBe("WORKING");
      await age(2);
      const slow=await poll();
      expect(slow.status).toBe("FAILED");
      expect(slow.messages.at(-1)?.content).toBe(SLOW_TURN);
      expect(interrupts).toEqual([{threadId:"abc",messageId:"u"+count,expectedTurnId:"slow",expectedActiveLeafId:"leaf",expectedExecutionId:"exec"}]);
      state="completed";
      const resume=(bot:string,auth=admin)=>isolated.inject({method:"GET",url:base+"/resume?bot="+bot,headers:auth});
      expect((await resume("approved")).json().chat.id).toBe(chat.id);
      expect((await resume("approved",headers)).statusCode).toBe(403);
      expect((await resume("not-bound")).statusCode).toBe(403);
      const goal={...next,requestId:randomUUID(),mode:"goal"};
      expect((await post("/messages",goal)).json()).toMatchObject({status:"WORKING",streams:[{id:expect.any(String),queued:false}]});
      expect((await poll()).status).toBe("WORKING");
      Object.assign((lines.at(-1) as {goalRun:object}).goalRun,{status:"completed"});
      state="running";
      expect((await poll()).status).toBe("WORKING");
      state="completed";
      expect((await poll()).status).toBe("READY");
      const attachment={name:"test.txt",mime:"text/plain",data:"bW9jaw=="};
      expect((await post("/messages",{...goal,requestId:randomUUID(),attachment})).statusCode).toBe(400);
      const file={...next,requestId:randomUUID(),attachment};
      expect((await post("/messages",file)).json()).toMatchObject({status:"WORKING",streams:[{id:expect.any(String),queued:false}]});
      expect(lines.at(-4)).toMatchObject({text:expect.stringContaining('<attached-file path="test-upload.txt" name="test.txt" />')});
      const history=await poll();
      expect(history.status).toBe("READY");
      const saved=history.messages.find(m=>m.attachment?.name===attachment.name)?.attachment;
      expect(saved).toMatchObject({id:expect.stringMatching(/^a-/),missing:false});
      const readCopy=(auth:typeof admin)=>isolated.inject({method:"GET",url:"/api/monitor/file-versions/"+saved!.id+"/content?chat="+chat.id,headers:auth});
      expect((await readCopy(admin)).body).toBe("mock");
      expect((await readCopy(headers)).statusCode).toBe(404);
      const reused={...file,requestId:randomUUID(),attachment:{...attachment,savedId:saved!.id.slice(2)}};
      expect((await post("/messages",{...reused,attachment:{...reused.attachment,data:"eHl6"}})).statusCode).toBe(409);
      expect((await post("/messages",reused)).statusCode).toBe(200);
      expect((await poll()).messages.filter(m=>m.attachment?.id===saved!.id)).toHaveLength(2);
      profile.tasks.unshift({threadId:"def"});
      const response=await post("/messages",{...body,requestId:randomUUID(),message:"今天的新闻"});
      expect(response.statusCode).toBe(200);
      const newest=response.json<ChatDetail>();
      expect(newest.status).toBe("WORKING");
      expect((await resume("approved")).json().chat.id).toBe(newest.id);
      expect((await resume("approved&preferred="+chat.id)).json().chat.id).toBe(chat.id);
      profile.approvalMode="full";
      expect((await post("/messages",{...next,requestId:randomUUID()})).json().status).toBe("FAILED");
      expect(count).toBe(8); // Includes one explicit reuse of the saved copy.
    }finally{fetcher.mockRestore();await isolated.close()}
  });

  it("lets the current bot decide on web tools even with an old search bot configured", async () => {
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
      expect(result.messages.at(-1)?.content).toBe("回答 "+message);
      expect(posts.at(-1)?.thread).toBe(originalThread);
      expect((await submit(message, requestId)).json()).toEqual(result);
      expect(posts.filter(row=>row.thread===originalThread && row.message===message)).toHaveLength(1);
      expect((await submit("只查当前告警")).statusCode).toBe(200);
      await send("继续刚才的讨论", chat.id);
      expect(originalThread).toBeTruthy();
      expect(posts.at(-1)?.thread).toBe(originalThread);
      expect(search).not.toHaveBeenCalled();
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
  it("registers an explicit monitoring demand once in the chat transaction without posting or running it", async () => {
    const message = "请帮我添加一个监控需求：支付接口 5 分钟内失败 3 次就提醒我";
    const id = randomUUID();
    const before = posts.length;
    const [a,b] = await Promise.all([send(message,undefined,id),send(message,undefined,id)]);
    expect(a.statusCode).toBe(200);
    expect(a.json()).toEqual(b.json());
    const chat = a.json<ChatDetail>();
    const ref = chat.messages.at(-1)?.references?.[0];
    expect(ref).toMatchObject({kind:"request",title:"支付接口 5 分钟内失败 3 次就提醒我"});
    const detail = (await app.inject({method:"GET",url:"/api/monitor/requests/"+ref!.id,headers})).json();
    expect(detail.request).toMatchObject({objectType:"支付接口",description:message,scope:"",timeWindow:{},status:"GAPS"});
    expect(detail.messages).toHaveLength(1);
    expect(detail.messages[0].content).toBe(message);
    expect((await send("创建监控需求：另一条",undefined,id)).statusCode).toBe(409);
    expect(posts.length).toBe(before);
    expect((await pool.query("SELECT count(*) FROM monitor_requests WHERE description=$1",[message])).rows[0].count).toBe("1");
    expect((await pool.query("SELECT count(*) FROM jobs WHERE aggregate_id=$1",[ref!.id])).rows[0].count).toBe("0");
  });

  it("folds only a linked problem in an old monitor receipt and keeps the original and its bookmark", async () => {
    const member = otherProject;
    const auth = await loginOtherProject();
    const actor: import("../../monitor/domain.ts").Actor = {...member,roles:["admin"],displayName:"测试",authMode:"fixture",csrfToken:""};
    const chat = await database.transaction(member,ensureMainSession);
    const before = await database.transaction(member,tx=>taskChanges(tx));
    const message = "每天查看测试仓库的提交";
    const {routingId} = await database.transaction(member,tx=>beginRouting(tx,actor,{
      chat,bot:"dev",message,semantic:true,primary:true,requestId:randomUUID(),digest:"b".repeat(64),targets:[]
    }));
    await database.transaction(member,tx=>finishRouting(tx,actor,"http://127.0.0.1:9",routingId,
      {action:"work",items:[{kind:"monitor",quote:message,object:"测试仓库"}]},true));
    const {task,request,gap} = await database.transaction(member,async tx=>{
      const {rows} = await tx.query<{task:string;request:string;gap:string}>(`
        UPDATE monitor_tasks t SET native_run=t.native_run-'monitorRequestId'
        FROM monitor_chat_turns c JOIN gaps g ON (c.refs->0->>'id')::uuid=ANY(g.related_request_ids)
        WHERE c.id=$1 AND t.request_id='follow:'||c.id::text
        RETURNING t.id AS task,c.refs->0->>'id' AS request,g.id AS gap`,[routingId]);
      return rows[0]!;
    });
    const old = [{kind:"gap",id:gap,title:"来源"},{kind:"request",id:request,title:message}];
    const save = (refs:typeof old) => database.transaction(member,tx=>tx.query(
      "UPDATE monitor_chat_turns SET refs=$2,answer='原始登记记录' WHERE id=$1",[routingId,JSON.stringify(refs)]));
    const read = async () => (await get("/"+chat,auth)).json<ChatDetail>().messages;
    await save(old);
    expect((await get("/"+chat)).statusCode).toBe(404);
    const messages = await read();
    expect(messages.find(m=>m.id===routingId)?.content).toBe(message);
    expect(messages.find(m=>m.id===routingId+"-reply")).toMatchObject({
      role:"NOTICE",content:"暂时读不到所需的记录，监控还没开始。",references:[old[1]]
    });
    await database.transaction(member,async tx=>{
      expect((await tx.query("SELECT answer,refs FROM monitor_chat_turns WHERE id=$1",[routingId])).rows[0])
        .toEqual({answer:"原始登记记录",refs:old});
      expect((await getTask(tx,task))?.monitorRequestId).toBe(request);
      for (const since of [undefined,before.cursor]) {
        const changes=await taskChanges(tx,since);
        expect(changes.counts).toEqual(before.counts);
        expect(changes.items.some(t=>t.id===task)).toBe(false);
      }
      await tx.query("UPDATE gaps SET version=version+1 WHERE id=$1",[gap]);
    });
    expect((await read()).find(m=>m.id===routingId+"-reply")?.content).toBe("登记时监控尚未启用。");
    const other = {kind:"gap",id:randomUUID(),title:"来源"};
    await save([other,...old]);
    expect((await read()).find(m=>m.id===routingId+"-reply")).toMatchObject({
      content:"原始登记记录",references:[other,old[1]]
    });
  });

  it("checks release sources, records one actionable gap and prepares reusable drafts only with the required fields",async()=>{
    const message="我要监控每次发版的时候检查所有用户故事是否都完成了,没有的话通知我有哪些没完成.";
    const ask = async () => (await send(message)).json<ChatDetail>().messages.at(-1)!;
    const initial=await ask();
    expect(initial.content).toContain("监控尚未启用");
    expect(initial.content).not.toContain("监控缺口");
    expect(initial.references?.map(x=>x.kind)).toEqual(["request"]);
    const problem=async (requestId:string)=>(await app.inject({method:"GET",url:"/api/monitor/requests/"+requestId,headers})).json().gaps;
    const gaps=await problem(initial.references![0]!.id);
    expect(gaps).toEqual([expect.objectContaining({status:"OPEN",id:expect.any(String)})]);
    const id=randomUUID();
    const register=(fields:Record<string,unknown>)=>database.transaction(scope,tx=>upsertCapability(tx,{
      id,name:"版本故事清单",objectType:"用户故事",scope:{description:releaseScope},
      sourceType:"DATA_SOURCE",sourceRef:"fixture://release-stories",
      outputContract:{type:"object",properties:fields}
    }));
    const pair={releaseId:{type:"string"},storyId:{type:"string"}};
    await register(pair);
    const partial=await ask();
    expect(partial.references?.map(x=>x.kind)).toEqual(["request"]);
    expect(await problem(partial.references![0]!.id)).toEqual([expect.objectContaining({id:gaps[0].id})]);
    expect(partial.content).toContain("无法完整提供");
    const first=initial.references![0]!.id, second=partial.references![0]!.id;
    const evidence=[{kind:"capability_recheck",available:false,checkedAt:new Date().toISOString(),requests:[
      {id:first,available:true,blocker:null},{id:second,available:false,blocker:"MISSING_FIELDS"}
    ]}];
    await database.transaction(scope,tx=>tx.query("UPDATE gaps SET evidence=$2 WHERE id=$1",[gaps[0].id,JSON.stringify(evidence)]));
    expect((await problem(first))[0].summary).toContain("已通过复检");
    expect((await problem(second))[0].summary).toContain("无法完整提供");
    await register({...pair,completed:{type:"boolean"}});
    expect((await ask()).content).toContain("新建采集器草稿，新建规则草稿");
    expect((await ask()).content).toContain("复用已有采集器，复用已有规则");
    const rows=await pool.query("SELECT rule_id,definition FROM rule_versions WHERE definition->>'capabilityId'=$1",[id]);
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0].definition.checks[0]).toMatchObject({field:"completed",value:false,outcome:"RISK"});
    expect((await pool.query("SELECT count(*) FROM collector_versions WHERE definition->>'capabilityId'=$1",[id])).rows[0].count).toBe("1");
    const ruleId=rows.rows[0].rule_id;
    await database.transaction(scope,async tx=>{
      expect(await reviewRuleVersion(tx,{ruleId,version:1,decision:"approve",comment:"合成数据测试"})).toBeTruthy();
      expect(await setRuleAction(tx,{ruleId,expectedCurrentVersion:1,action:"activate"})).toBeTruthy();
    });
    const pinned=(await get("")).json().items[0].id;
    for (const [storyId,completed] of [["S1",false],["S2",true]] as const) {
      const objectRef="R17/"+storyId;
      const source=await database.transaction(scope,tx=>insertSourceEvent(tx,{
        sourceId:id,sourceEventId:objectRef,eventKey:objectRef,objectRef,
        payload:{releaseId:"R17",storyId,completed}
      }));
      const job={id:randomUUID(),payload:{sourceEventId:source.id,objectType:"用户故事",objectRef}} as unknown as StoredJob;
      const evaluation=await evaluateSourceEvent(database,scope,job);
      expect(evaluation).toMatchObject({status:"DONE",results:[{outcome:completed?"PASS":"RISK"}]});
      await evaluateSourceEvent(database,scope,job);
    }
    const notices=(await get("/"+pinned)).json<ChatDetail>().messages.filter(m=>m.role==="NOTICE" && m.content.includes("R17"));
    expect(notices).toHaveLength(1);
    expect(notices[0]?.content).toContain("用户故事 S1");
    expect(notices[0]?.content).toContain("尚未完成");
    expect((await send("现在有哪些用户故事没完成？")).json().messages.at(-1).references).toEqual([]);
  });

  it("pages ten at a time, keeps a single private pin and never moves old notices",async()=>{
    const pin=(chatId?:string,auth=headers)=>app.inject({method:"POST",url:base+"/pin",headers:auth,payload:chatId?{chatId}:{}});
    const first=(await send("你好")).json<ChatDetail>().id;
    expect((await pin(first)).json()).toEqual({chatId:first});
    for(let i=0;i<20;i++) expect((await send("你好")).statusCode).toBe(200);
    const page=(await get("")).json();
    expect(page.items).toHaveLength(10);
    expect(page.items[0]).toMatchObject({pinned:true,id:first});
    const second=(await get("?before="+page.nextCursor)).json();
    expect(second.items).toHaveLength(10);
    expect(new Set([...page.items,...second.items].map(x=>x.id)).size).toBe(20);
    expect((await pin(first,await login("fixture-operator"))).statusCode).toBe(404);
    const eventId=randomUUID();
    await database.transaction(scope,async tx=>{
      const ruleId=randomUUID(), versionId=randomUUID();
      await tx.query("INSERT INTO rules (organization_id,project_id,id,name,created_by) VALUES($1,$2,$3,'置顶验证','fixture-admin')",[scope.organizationId,scope.projectId,ruleId]);
      await tx.query("INSERT INTO rule_versions (organization_id,project_id,rule_id,id,version,definition,created_by) VALUES($1,$2,$3,$4,1,'{}','fixture-admin')",[scope.organizationId,scope.projectId,ruleId,versionId]);
      await createMonitorEvent(tx,{id:eventId,title:"发版 R1",eventKey:eventId,ruleVersionId:versionId});
      const {ticket}=await createTicket(tx,{eventId,title:"用户故事 S1",severity:"HIGH"});
      await enqueueInAppNotification(tx,{ticketId:String(ticket.id),notificationKey:eventId,summary:{summary:"发版 R1",reason:"用户故事 S1 未完成"}});
    });
    const other=second.items[0].id;
    expect((await pin(other)).json()).toEqual({chatId:other});
    expect((await pin()).json()).toEqual({chatId:other});
    expect((await get("/"+first)).json().messages.at(-1)).toMatchObject({role:"NOTICE",content:"发版 R1 · 用户故事 S1 未完成",references:[{kind:"event",id:eventId}]});
    expect((await get("/"+other)).json().messages.some((m:{role:string})=>m.role==="NOTICE")).toBe(false);
  });

  it("does not let questions, read-only turns or unauthorized users write to the inbox",async()=>{
    const message="新建监控需求：候选版本缺少测试时提醒我";
    const count=async()=> (await pool.query("SELECT count(*) FROM monitor_requests")).rows[0].count;
    const before=await count();
    expect((await send(message,undefined,randomUUID(),await login("fixture-viewer"))).statusCode).toBe(403);
    const restricted=await app.inject({method:"POST",url:base+"/messages",headers,
      payload:{message,localOnly:true,requestId:randomUUID()}});
    expect(restricted.json().messages.at(-1).content).toContain("未登记");
    for (const q of ["如何新增监控需求？","不要添加监控需求","帮我写一个监控需求的示例","添加监控需求需要什么权限","添加监控需求"]) {
      expect((await send(q)).json().messages.at(-1).references).toEqual([]);
    }
    const pending = (await send("请新建一条监控需求")).json();
    expect((await send("取消",pending.id)).json().messages.at(-1).content).toContain("未登记");
    const invalid = await send("新增监控需求：库存异常，2026-02-30 至 2026-03-10");
    expect(invalid.json().messages.at(-1).content).toContain("未登记");
    expect(await count()).toBe(before);
  });

});
