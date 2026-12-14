import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { createMonitorApp } from "../../main.ts";
import { seedLocalFixture } from "../../monitor/seed.ts";
import { isDisposableTestDatabaseUrl } from "../../monitor/test-database.ts";
import { MonitorDatabase, applyMigrations, insertSourceEvent, type StoredJob } from "../../monitor/store/index.ts";
import { evaluateSourceEvent, pollCollector } from "../../worker.ts";

const databaseUrl=process.env.MONITOR_TEST_DATABASE_URL??process.env.DATABASE_URL;
describe.skipIf(!isDisposableTestDatabaseUrl(databaseUrl))("authorized connection workflow",()=>{
  const schema="attempt_test_"+randomUUID().replaceAll("-","");
  const pool=new Pool({connectionString:databaseUrl,options:"-c search_path="+schema});
  const database=new MonitorDatabase(pool);
  let app:Awaited<ReturnType<typeof createMonitorApp>>;
  let headers:Record<string,string>;
  let scope:{organizationId:string;projectId:string;userId:string};
  const path="/api/monitor/connections";
  async function login(identityId:string){
    const res=await app.inject({method:"POST",url:"/api/monitor/fixture-login",payload:{identityId}});
    expect(res.statusCode).toBe(200);
    return {cookie:String(res.headers["set-cookie"]).split(";")[0]!,"x-csrf-token":String(res.json().csrfToken)};
  }
  beforeAll(async()=>{
    await pool.query("CREATE SCHEMA "+schema);
    await applyMigrations(pool);
    await seedLocalFixture(pool);
    app=await createMonitorApp({database,webRoot:"/nonexistent",config:{
      nodeEnv:"test",host:"127.0.0.1",port:4170,databaseUrl:databaseUrl!,localFixtureAuth:true,
      sessionSecret:randomUUID(),botApiRateLimit:10,botApiRateWindowMs:60000,
    }});
    headers=await login("fixture-super-admin");
    const actor=(await app.inject({url:"/api/monitor/session",headers})).json().actor;
    scope={organizationId:actor.organizationId,projectId:actor.projectId,userId:actor.userId};
  },30000);
  afterAll(async()=>{
    await app?.close();
    await pool.query("DROP SCHEMA "+schema+" CASCADE");
    await database.close();
  });
  const input={userId:"demo-user-01",minutes:5,count:3,text:"模拟用户在 5 分钟内连续 3 次连接失败时，提醒管理员。"};
  async function post(action:string, fields:Record<string,unknown>, expected=200) {
    const res=await app.inject({url:path,method:"POST",headers,payload:{requestId:randomUUID(),action,...fields}});
    expect(res.statusCode,res.body).toBe(expected);
    return res.json();
  }
  it("denies a viewer, validates the target and isolates the second user",async()=>{
    const viewer=await login("fixture-viewer");
    const payload={...input,action:"new",requestId:randomUUID()};
    expect((await app.inject({url:path,method:"POST",headers:viewer,payload})).statusCode).toBe(403);
    await post("new",{...input,userId:"unknown"},400);
    await post("new",{...input,minutes:-1},400);
    const p=await post("new",{...input,userId:"demo-user-02",text:"demo-user-02 5 分钟连续 3 次"});
    expect(p.active).toBe(false);
    await post("merge",{...input,ruleId:p.ruleId,version:1,collectorVersion:1},409);
    await post("approveRule",{ruleId:p.ruleId,version:1,collectorVersion:1});
    await post("enable",{ruleId:p.ruleId,version:1,collectorVersion:1},409);
    await post("rejectCollector",{ruleId:p.ruleId,version:1,collectorVersion:1},409);
    const rejected=await post("rejectCollector",{ruleId:p.ruleId,version:1,collectorVersion:1,comment:"请重跑"});
    expect(rejected.collectorStatus).toBe("REJECTED");
  });
  it("keeps both running bindings on stale authorization; freezes jobs, evidence and tickets across cutover",async()=>{
    const requestId=randomUUID();
    const first=await post("new",{...input,requestId});
    expect((await post("new",{...input,requestId})).ruleId).toBe(first.ruleId);
    await post("new",input,409);
    const target=(version:number)=>({ruleId:first.ruleId,version,collectorVersion:version});
    const action=(name:string,v:number,status=200)=>post(name,target(v),status);
    await post("merge",{...input,...target(1)});
    await action("approveRule",1);
    await action("approveRule",1,409);
    await action("approveCollector",1);
    expect((await action("enable",1)).active).toBe(true);
    await action("simulate",1);
    const jobs=()=>database.transaction(scope,async tx=>(await tx.query<StoredJob>(
      "SELECT * FROM jobs WHERE kind='source.event.evaluate' AND payload->>'sourceId'=$1 ORDER BY created_at,id",[first.capabilityId])).rows);
    const old=await jobs();
    expect(old).toHaveLength(3);
    const edited=await post("edit",{...input,...target(1),minutes:6,text:"改为六分钟内连续三次"});
    expect(edited).toMatchObject({active:false,runningMinutes:5,ruleVersion:2,runningVersion:1});
    await action("approveRule",1,409);
    expect((await action("approveRule",2)).runningVersion).toBe(1);
    await action("approveCollector",2);
    await database.transaction(scope,async tx=>{await tx.query("UPDATE capabilities SET status='DISABLED' WHERE id=$1",[first.capabilityId]);});
    await action("enable",2,409);
    const restored=await database.transaction(scope,async tx=>{
      const row=(await tx.query(`SELECT r.running_version AS rule,c.running_version AS collector,
          t.verification->>'failure' AS reason FROM connection_trials t, rules r, collectors c
         WHERE t.rule_version_id=$1 AND r.id=$2 AND c.id=$3`,[edited.ruleVersionId,first.ruleId,first.collectorId])).rows[0];
      await tx.query("UPDATE capabilities SET status='ACTIVE' WHERE id=$1",[first.capabilityId]);
      return row;
    });
    expect(restored).toMatchObject({rule:1,collector:1,reason:expect.stringContaining("来源")});
    const retried = (await app.inject({url:path,headers})).json().find((x:{ruleId:string})=>x.ruleId===first.ruleId);
    const live=await post("enable",{...target(2),previousBatchId:retried.verificationBatchId});
    expect(live).toMatchObject({runningVersion:2,eventId:null});
    for(const job of [...old,old[0]!])await evaluateSourceEvent(database,scope,job);
    const results=await database.transaction(scope,async tx=>(await tx.query(
      `SELECT rule_version_id,collector_version_id,occurrence_count FROM monitor_events WHERE object_ref=$1`,[input.userId])).rows);
    expect(results).toEqual([{rule_version_id:first.ruleVersionId,collector_version_id:first.collectorVersionId,occurrence_count:1}]);
    const all=(await app.inject({url:path,headers})).json();
    expect(all.find((x:{ruleId:string})=>x.ruleId===first.ruleId).eventId).toBeNull();
    expect((await action("pause",2)).paused).toBe(true);
    await action("simulate",2,409);
    await post("resume",{...target(2),previousBatchId:live.verificationBatchId});
    // Each attempt arrives in a separate transaction. The middle attempt is delayed.
    const end=Date.now()-500;
    for (const offset of [0,5,2]) {
      const happenedAt=new Date(end-(5-offset)*60000);
      const row=await database.transaction(scope,tx=>insertSourceEvent(tx,{sourceId:live.capabilityId,
        collectorVersionId:live.collectorVersionId,sourceEventId:"late-"+offset,eventKey:"late-"+offset,happenedAt,
        payload:{userId:input.userId,happenedAt:happenedAt.toISOString(),attemptId:"attempt-"+offset,
          complete:true,result:"failed",objectType:"connection_attempt"}}));
      const result=await evaluateSourceEvent(database,scope,{...old[0]!,payload:{...old[0]!.payload,sourceEventId:row.id}});
      expect(result.results).toMatchObject([{outcome:offset===2?"RISK":"PASS"}]);
    }
    const v2=await action("simulate",2);
    expect(v2.eventId).toBeTruthy();
    expect(await jobs()).toHaveLength(3);
    const counts=await database.transaction(scope,async tx=>(await tx.query(
      `SELECT (SELECT count(*) FROM tickets) tickets,(SELECT count(*) FROM notifications) notices,
               (SELECT count(*) FROM evidence) evidence`)).rows[0]);
    expect(counts).toEqual({tickets:"2",notices:"2",evidence:"6"});

    // Check the same event as both roles after an internal note exists.
    const url = "/api/monitor/events/" + v2.eventId;
    const reason = "内部跟进记录 " + randomUUID();
    const note = await app.inject({method:"POST", url:url+"/actions", headers,
      payload:{requestId:randomUUID(), action:"action", reason}});
    expect(note.statusCode, note.body).toBe(201);
    const admin = (await app.inject({url, headers})).json();
    expect(admin.ticket.status).toBe("IN_PROGRESS");
    expect(admin.actions[0].reason).toBe(reason);
    expect(admin.notifications).toHaveLength(1);
    expect(admin.evidence).toHaveLength(3);
    const viewer = await login("fixture-viewer");
    const detail = await app.inject({url, headers:viewer});
    expect(detail.statusCode).toBe(200);
    expect(detail.json()).toMatchObject({event:admin.event, evidence:admin.evidence, verdicts:admin.verdicts,
      ticket:null, notifications:[], actions:[]});
    expect(detail.body).not.toContain(reason);
    expect(detail.body).not.toContain(admin.ticket.id);
    expect(detail.body).not.toContain(admin.notifications[0].id);
  });
  it("preserves failed batches across sessions and rejects stale activation after resampling or revocation", async () => {
    const first = await post("new", { ...input, minutes: 9, text: "9 分钟内连续 3 次提醒" });
    const target = { ruleId: first.ruleId, version: 1, collectorVersion: 1 };
    const refreshed = await login("fixture-super-admin");
    const read = async () => (await app.inject({ url: path, headers: refreshed })).json()
      .find((row: {ruleId: string}) => row.ruleId === first.ruleId);
    for (const [kind, id] of [["rules", first.ruleId], ["collectors", first.collectorId]]) {
      const direct = await app.inject({ method: "POST", headers, url: `/api/monitor/${kind}/${id}/versions/1/reviews`,
        payload: { decision: "approve", expectedVersion: 1, requestId: randomUUID() } });
      expect(direct.statusCode).toBe(409);
      expect(direct.body).toContain("CONNECTION_PAIR_REQUIRED");
    }
    await post("approveCollector", target);
    await post("approveRule", target);
    await post("sample", { ...target, sampleMode: "expired" });
    await post("enable", target, 409);
    const expired = { ...target, sampleRevision: 1 };
    const requestId = randomUUID();
    await post("enable", { ...expired, requestId }, 409);
    const failed = await read();
    expect(failed).toMatchObject({ active: false, runningVersion: null, sampleMode: "expired",
      verificationBatchId: expect.any(String), failure: expect.stringContaining("过期") });
    const previousBatchId = failed.verificationBatchId;
    await post("enable", { ...expired, previousBatchId }, 409);
    expect((await read()).verificationBatchId).toBe(previousBatchId);
    await post("sample", { ...expired, sampleMode: "missing" }, 409);
    await post("sample", { ...expired, previousBatchId, sampleMode: "missing" });
    await post("enable", { ...expired, previousBatchId }, 409);
    await post("enable", { ...target, previousBatchId, sampleRevision: 2 }, 409);
    const missing = await read();
    expect(missing.failure).toContain("请求编号");
    expect(missing.verificationBatchId).not.toBe(previousBatchId);
    const retry = { ...target, previousBatchId: missing.verificationBatchId, sampleRevision: 3 };
    await post("sample", { ...retry, sampleRevision: 2, sampleMode: "live" });
    expect(await read()).toMatchObject({active: false, failure: missing.failure});
    const membership = (status:string) => database.transaction(scope, tx =>
      tx.query("UPDATE project_memberships SET status=$4 WHERE organization_id=$1 AND project_id=$2 AND user_id=$3",
        [scope.organizationId, scope.projectId, scope.userId, status]));
    await membership("REVOKED");
    try {
      const denied = await app.inject({method:"POST", url:path,headers:refreshed,
        payload:{action:"enable", ...retry, requestId: randomUUID()}});
      expect([401,403]).toContain(denied.statusCode);
    } finally { await membership("ACTIVE"); }
    expect((await read()).active).toBe(false);
    const enabled = await post("enable", retry);
    expect(enabled).toMatchObject({active:true, failure:null, verifiedAt:expect.any(String)});
    expect(enabled.verificationBatchId).not.toBe(missing.verificationBatchId);
    await post("enable", { ...expired, requestId }, 409);
    expect((await read()).verificationBatchId).toBe(enabled.verificationBatchId);
  });
  it("continues polling after a cutover within the same source window without replaying v1", async () => {
    const data = { ...input, minutes: 12, text: "模拟用户在 12 分钟内连续 3 次连接失败时，提醒管理员。" };
    const first = await post("new", data);
    const target = (version: number) => ({ ruleId: first.ruleId, version, collectorVersion: version });
    async function enable(version: number) {
      for (const step of ["approveRule", "approveCollector", "enable"]) await post(step, target(version));
      return database.transaction(scope, async tx => (await tx.query<StoredJob>(
        "SELECT * FROM jobs WHERE kind='collector.poll' AND aggregate_id=$1 AND payload->>'collectorVersion'=$2",
        [first.collectorId, String(version)])).rows[0]!);
    }
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    try {
      const v1 = await enable(1);
      expect(await pollCollector(database, scope, v1)).toMatchObject({status: "DONE", emitted: 5});
      await post("edit", { ...data, ...target(1), minutes: 13, text: "改为 13 分钟" });
      const v2 = await enable(2);
      expect(await pollCollector(database, scope, v2)).toMatchObject({status: "DONE", emitted: 0, read: 5});
      const next = await database.transaction(scope, async tx => (await tx.query<StoredJob>(
        "SELECT * FROM jobs WHERE kind='collector.poll' AND aggregate_id=$1 AND payload->>'collectorVersion'='2' AND payload ? 'scheduledFor'",
        [first.collectorId])).rows[0]!);
      expect(next).toBeDefined();
      vi.setSystemTime(Date.now() + 300_000);
      expect(await pollCollector(database, scope, next)).toMatchObject({status: "DONE", emitted: 5});
      const snapshots = await database.transaction(scope, async tx => (await tx.query(
        "SELECT collector_version_id, count(*)::int AS n FROM source_events WHERE source_id=$1 GROUP BY collector_version_id",
        [first.capabilityId])).rows);
      expect(snapshots).toHaveLength(2);
      expect(snapshots).toContainEqual({collector_version_id: first.collectorVersionId, n: 5});
      expect(snapshots.every(row => row.n === 5)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
