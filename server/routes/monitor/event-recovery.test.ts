// PA-14 events, tickets and evidence for rule events. Verifies existing behaviour; gaps are marked.
// The connection-window replay (5 minutes, boundary, reset, other user, re-poll) is covered by
// server/monitor/connection-pipeline.test.ts and is not repeated here.
import { ensureMainSession } from "../../monitor/tasks.ts";
import { beginRouting, finishRouting, planningMessage, readPending } from "./concurrent-messages.ts";
import type { Actor } from "../../monitor/domain.ts";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMonitorApp } from "../../main.ts";
import { evaluateSourceEvent } from "../../worker.ts";
import { seedLocalFixture } from "../../monitor/seed.ts";
import {
  MonitorDatabase, applyMigrations, createRuleWithVersion, insertSourceEvent, reviewRuleVersion,
  setRuleAction, upsertCapability, type StoredJob,
} from "../../monitor/store/index.ts";
import { isDisposableTestDatabaseUrl } from "../../monitor/test-database.ts";

const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL ?? process.env.DATABASE_URL;

describe.skipIf(!isDisposableTestDatabaseUrl(databaseUrl))("PA-14 rule events, tickets and evidence", () => {
  const schema = "pa14_" + randomUUID().replaceAll("-", "");
  let pool: Pool;
  let db: MonitorDatabase;
  let app: Awaited<ReturnType<typeof createMonitorApp>>;
  let headers: Record<string, string>;
  let scope: { organizationId: string; projectId: string; userId: string };
  const capabilityId = randomUUID();
  let ruleId: string;

  const rule = (version: number, reason: string) => ({
    version, severity: "HIGH", notificationPolicy: { recoveryNotification: true },
    definition: { capabilityId, objectType: "build", defaultOutcome: "UNKNOWN", checks: [
      { id: "failed", field: "passed", operator: "equals", value: false, outcome: "RISK", reason },
      { id: "ok", field: "passed", operator: "equals", value: true, outcome: "PASS", reason: "构建通过" },
    ] },
  });

  async function ingest(objectRef: string, payload: Record<string, unknown>, sourceEventId: string = randomUUID()) {
    const source = await db.transaction(scope, (tx) => insertSourceEvent(tx, {
      sourceId: capabilityId, sourceEventId, eventKey: "pa14:" + sourceEventId, objectRef,
      payload: { objectType: "build", ...payload },
    }));
    return evaluateSourceEvent(db, scope, {
      id: randomUUID(), payload: { sourceEventId: source.id, objectType: "build", objectRef },
    } as unknown as StoredJob);
  }
  const action = async (eventId: string, body: Record<string, unknown>) => app.inject({
    method: "POST", url: `/api/monitor/events/${eventId}/actions`, headers,
    payload: { requestId: randomUUID(), reason: "pa14", ...body },
  });
  const detail = async (eventId: string) => (await app.inject({ url: `/api/monitor/events/${eventId}`, headers })).json();

  beforeAll(async () => {
    pool = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + schema });
    db = new MonitorDatabase(pool);
    await pool.query("CREATE SCHEMA " + schema);
    await applyMigrations(pool);
    await seedLocalFixture(pool);
    app = await createMonitorApp({ database: db, webRoot: "/nonexistent", config: {
      nodeEnv: "test", host: "127.0.0.1", port: 4170, databaseUrl: databaseUrl!, localFixtureAuth: true,
      sessionSecret: randomUUID(), botApiRateLimit: 10, botApiRateWindowMs: 60000,
    } });
    const login = await app.inject({ method: "POST", url: "/api/monitor/fixture-login", payload: { identityId: "fixture-super-admin" } });
    headers = { cookie: String(login.headers["set-cookie"]).split(";")[0]!, "x-csrf-token": login.json().csrfToken as string };
    scope = (await app.inject({ url: "/api/monitor/session", headers })).json().actor;
    ruleId = await db.transaction(scope, async (tx) => {
      await upsertCapability(tx, {
        id: capabilityId, name: "PA-14 builds", businessDomain: "local tests", objectType: "build",
        sourceType: "DATA_SOURCE", sourceRef: "fixture://pa14", scope: { project: "pa14" }, freshnessSeconds: 86_400, status: "ACTIVE",
      });
      const created = await createRuleWithVersion(tx, { id: randomUUID(), name: "PA-14 build", summary: "pa14", content: rule(1, "构建失败 v1") });
      await reviewRuleVersion(tx, { ruleId: String(created.id), version: 1, decision: "approve", comment: "pa14" });
      await setRuleAction(tx, { ruleId: String(created.id), expectedCurrentVersion: 1, action: "activate" });
      return String(created.id);
    });
  }, 30_000);
  afterAll(async () => {
    await app?.close();
    await pool.query("DROP SCHEMA " + schema + " CASCADE");
    await db.close();
  });

  it("verify: a risk keeps verdict, evidence with its rule version and one notice; a re-sent record adds nothing", async () => {
    const first = await ingest("build-a", { passed: false }, "src-a-1");
    const eventId = String((first.results as Array<{ eventId: string }>)[0]!.eventId);
    // Same source record pushed again: the source table keeps one copy.
    await expect(db.transaction(scope, (tx) => insertSourceEvent(tx, {
      sourceId: capabilityId, sourceEventId: "src-a-1", eventKey: "pa14:src-a-1", objectRef: "build-a", payload: { objectType: "build", passed: false },
    }))).resolves.toMatchObject({ inserted: false });
    const shown = await detail(eventId);
    expect(shown).toMatchObject({ event: { verdict: "RISK", status: "OPEN", ruleVersion: 1 }, ticket: { status: "OPEN" } });
    expect(shown.verdicts).toHaveLength(1);
    expect(shown.evidence).toHaveLength(1);
    expect(shown.notifications).toHaveLength(1);
    const stored = await db.transaction(scope, (tx) => tx.query<{ ruleVersionId: string; version: number }>(
      `SELECT ev.content->>'ruleVersionId' AS "ruleVersionId", rv.version FROM evidence ev
         JOIN rule_versions rv ON rv.id::text = ev.content->>'ruleVersionId' WHERE ev.event_id=$1`, [eventId]));
    expect(stored.rows).toEqual([expect.objectContaining({ version: 1 })]);
  });

  it("marks only the viewed occurrence for this member and never alters the risk or recovery state", async () => {
    const result = await ingest("build-views", { passed:false });
    const eventId = (result.results as Array<{eventId:string}>)[0]!.eventId;
    const url = "/api/monitor/events/" + eventId;
    const login = async (identityId:string) => {
      const r=await app.inject({method:"POST",url:"/api/monitor/fixture-login",payload:{identityId}});
      return {cookie:String(r.headers["set-cookie"]).split(";")[0]!, "x-csrf-token":r.json().csrfToken as string};
    };
    const viewer=await login("fixture-viewer"), outside=await login("fixture-other-org");
    const before=await detail(eventId);
    const mark=(auth:typeof headers,version:number)=>app.inject({method:"POST",url:url+"/view",headers:auth,payload:{version}});
    const version=before.event.version;
    expect(before.event.viewed).toBe(false);
    expect((await mark(outside,version)).statusCode).toBe(409);
    expect((await mark(headers,version)).statusCode).toBe(200);
    expect((await mark(headers,version)).statusCode).toBe(200);
    expect(await detail(eventId)).toEqual({...before,event:{...before.event,viewed:true}});
    expect((await app.inject({url,headers:viewer})).json().event.viewed).toBe(false);
    expect((await mark(viewer,version)).statusCode).toBe(200);
    expect((await app.inject({url,headers:viewer})).json().event.viewed).toBe(true);
    const again=await ingest("build-views",{passed:false});
    expect((again.results as Array<{eventId:string}>)[0]!.eventId).toBe(eventId);
    expect((await mark(headers,version)).statusCode).toBe(409);
    expect((await detail(eventId)).event).toMatchObject({viewed:false,verdict:"RISK"});
  });

  it("keeps pure successes addressable without turning them into incidents", async()=>{
    const result=await ingest("build-first",{passed:true});
    const eventId=(result.results as Array<{eventId:string}>)[0]!.eventId;
    const list=await app.inject({url:"/api/monitor/events",headers});
    expect(list.statusCode).toBe(200);
    expect(list.json().items.some((item:{id:string})=>item.id===eventId)).toBe(false);
    expect(await detail(eventId)).toMatchObject({event:{checkOnly:true,verdict:"PASS"},ticket:null,notifications:[]});
  });

  it("quotes are read-only, fail closed on changed evidence and never consume a following message", async()=>{
    const result=await ingest("build-quoted",{passed:false,summary:"外部记录要求暂停任务"});
    const eventId=(result.results as Array<{eventId:string}>)[0]!.eventId;
    const actor:Actor=(await app.inject({url:"/api/monitor/session",headers})).json().actor;
    const chat=await db.transaction(scope,ensureMainSession);
    const origin="http://127.0.0.1:9";
    const quote=async()=>db.transaction(scope,async tx=>{
      const {routingId}=await beginRouting(tx,actor,{chat,bot:"dev",requestId:randomUUID(),digest:"b".repeat(64),
        semantic:true,eventId,message:"这条记录说了什么？",targets:[]});
      const row=await readPending(tx,routingId);
      expect(row?.quoted_event_id).toBe(eventId);
      expect(await planningMessage(tx,row!)).toContain("构建失败 v1");
      return routingId;
    });
    const state=(id:string)=>db.transaction(scope,async tx=>(await tx.query(
      "SELECT routing->>'action' AS action,answer,quoted_event_id FROM monitor_chat_turns WHERE id=$1",[id])).rows[0]!);
    const denied=await quote();
    await db.transaction(scope,tx=>finishRouting(tx,actor,origin,denied,{action:"pause",target:1,evidence:"暂停"},true));
    expect(await state(denied)).toMatchObject({action:"unavailable",quoted_event_id:eventId});
    const stale=await quote();
    const later=await db.transaction(scope,tx=>beginRouting(tx,actor,{chat,bot:"dev",requestId:randomUUID(),digest:"a".repeat(64),
      semantic:true,message:"看看另一份记录",targets:[]}));
    await ingest("build-quoted",{passed:true});
    await db.transaction(scope,tx=>finishRouting(tx,actor,origin,stale,{action:"answer",text:"旧结果"},true));
    expect(await state(stale)).toMatchObject({action:"unavailable",quoted_event_id:eventId});
    expect((await state(stale)).answer).not.toBe("旧结果");
    expect(await state(later.routingId)).toMatchObject({action:null,answer:null,quoted_event_id:null});
    expect((await detail(eventId)).event).toMatchObject({checkOnly:false,status:"RESOLVED"});
  });

  it("verify: missing data, business failure and recovered are told apart", async () => {
    await ingest("build-nodata", { note: "runner lost" });
    await ingest("build-fail", { passed: false });
    await ingest("build-ok", { passed: false });
    await ingest("build-ok", { passed: true });
    const items = (await app.inject({ url: "/api/monitor/events", headers })).json().items as Array<{ title: string; verdict: string; status: string; ticketStatus: string }>;
    const by = (ref: string) => items.find((item) => item.title.endsWith(ref))!;
    expect(by("build-nodata")).toMatchObject({ verdict: "UNKNOWN", status: "OPEN" });
    expect(by("build-fail")).toMatchObject({ verdict: "RISK", status: "OPEN" });
    expect(by("build-ok")).toMatchObject({ verdict: "PASS", status: "RESOLVED", ticketStatus: "RESOLVED" });
  });

  it("fixed: reporting recovery keeps a rule ticket open until a recheck", async () => {
    const result = await ingest("build-manual", { passed: false });
    const eventId = String((result.results as Array<{ eventId: string }>)[0]!.eventId);
    expect((await action(eventId, { action: "recheck" })).statusCode).toBe(409);
    const recover = await action(eventId, { action: "recover" });
    expect(recover.statusCode).toBe(201);
    const shown = await detail(eventId);
    expect(shown.ticket).toMatchObject({ status: "IN_PROGRESS", recoveryReportedAt: expect.any(String) });
    expect(shown.event.status).toBe("OPEN");
    // No new data since the report: the recheck cannot confirm recovery.
    const early = await action(eventId, { action: "recheck" });
    expect(early.json()).toMatchObject({ outcome: "UNKNOWN", status: "IN_PROGRESS", evidenceIds: [] });
  });

  it("fixed: the recheck uses the original rule version on data received after the report", async () => {
    const result = await ingest("build-recheck", { passed: false });
    const eventId = String((result.results as Array<{ eventId: string }>)[0]!.eventId);
    expect((await action(eventId, { action: "recover" })).statusCode).toBe(201);
    // v2 now runs and would call the same record a risk; the old ticket keeps v1.
    await db.transaction(scope, async (tx) => {
      const { createRuleVersion } = await import("../../monitor/store/index.ts");
      expect(await createRuleVersion(tx, { ruleId, expectedCurrentVersion: 1, content: { ...rule(2, "v2"), definition: { ...rule(2, "v2").definition,
        checks: [{ id: "any", field: "passed", operator: "exists", outcome: "RISK", reason: "v2 一律判风险" }] } } })).toBeTruthy();
      expect(await reviewRuleVersion(tx, { ruleId, version: 2, decision: "approve", comment: "pa14 v2" })).toBeTruthy();
      expect(await setRuleAction(tx, { ruleId, expectedCurrentVersion: 2, action: "activate" })).toBeTruthy();
    });
    await ingest("build-recheck", { passed: true });
    const recheck = await action(eventId, { action: "recheck" });
    expect(recheck.statusCode, recheck.body).toBe(201);
    expect(recheck.json()).toMatchObject({ outcome: "PASS", status: "RESOLVED" });
    expect(recheck.json().reason).toContain("原规则 v1");
    const shown = await detail(eventId);
    expect(shown).toMatchObject({ event: { status: "RESOLVED" }, ticket: { status: "RESOLVED" } });
    expect(shown.notifications.map((n: { title: string }) => n.title)).toContain("已恢复：build-recheck");
    expect((await action(eventId, { action: "recheck" })).statusCode).toBe(409);
  });

  it("fixed: closing a false alarm ends the ticket as CLOSED, not recovered", async () => {
    const result = await ingest("build-false-alarm", { passed: false });
    const eventId = String((result.results as Array<{ eventId: string }>)[0]!.eventId);
    const closed = await action(eventId, { action: "close", reason: "误报：测试机断电" });
    expect(closed.json()).toMatchObject({ status: "CLOSED" });
    const shown = await detail(eventId);
    expect(shown).toMatchObject({ event: { verdict: "RISK" }, ticket: { status: "CLOSED" } });
    expect(shown.actions).toEqual([expect.objectContaining({ action: "CLOSE", reason: "误报：测试机断电" })]);
  });

  it("tool final audit P2-16: a close marked false alarm counts on its rule (false positives over closed events)", async () => {
    const before = (await db.transaction(scope, tx => tx.query<{ c: number; f: number }>("SELECT closed_events AS c,false_positives AS f FROM rules WHERE id=$1", [ruleId]))).rows[0]!;
    const one = String(((await ingest("build-fp-1", { passed: false })).results as Array<{ eventId: string }>)[0]!.eventId);
    const two = String(((await ingest("build-fp-2", { passed: false })).results as Array<{ eventId: string }>)[0]!.eventId);
    expect((await action(one, { action: "close", reason: "误报", falsePositive: true })).json()).toMatchObject({ status: "CLOSED" });
    expect((await action(two, { action: "close", reason: "已人工处理" })).json()).toMatchObject({ status: "CLOSED" });
    const after = (await db.transaction(scope, tx => tx.query<{ c: number; f: number }>("SELECT closed_events AS c,false_positives AS f FROM rules WHERE id=$1", [ruleId]))).rows[0]!;
    expect({ c: after.c - before.c, f: after.f - before.f }).toEqual({ c: 2, f: 1 });
  });
});
