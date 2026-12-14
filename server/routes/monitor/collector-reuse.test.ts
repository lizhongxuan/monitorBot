import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMonitorApp } from "../../main.ts";
import { seedLocalFixture } from "../../monitor/seed.ts";
import { isDisposableTestDatabaseUrl } from "../../monitor/test-database.ts";
import { pollCollector } from "../../worker.ts";
import { MonitorDatabase, applyMigrations, insertSourceEvent, upsertCapability, type StoredJob } from "../../monitor/store/index.ts";

const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
describe.skipIf(!isDisposableTestDatabaseUrl(databaseUrl))("explicit collector reuse", () => {
  const schema = "reuse_" + randomUUID().replaceAll("-", "");
  const pool = new Pool({connectionString:databaseUrl,options:"-c search_path=" + schema});
  const database = new MonitorDatabase(pool);
  let app: Awaited<ReturnType<typeof createMonitorApp>>;
  let headers: Record<string,string>;
  let scope: {organizationId:string; projectId:string; userId:string};
  const path = "/api/monitor/";
  async function login(identityId: string) {
    const res = await app.inject({method:"POST",url:path+"fixture-login",payload:{identityId}});
    expect(res.statusCode).toBe(200);
    return {cookie:String(res.headers["set-cookie"]).split(";")[0]!,"x-csrf-token":String(res.json().csrfToken)};
  }
  beforeAll(async () => {
    await pool.query("CREATE SCHEMA " + schema);
    await applyMigrations(pool);
    await seedLocalFixture(pool);
    app = await createMonitorApp({database,webRoot:"/nonexistent",config:{
      nodeEnv:"test",host:"127.0.0.1",port:4170,databaseUrl:databaseUrl!,localFixtureAuth:true,
      sessionSecret:randomUUID(),botApiRateLimit:10,botApiRateWindowMs:60000,
    }});
    headers = await login("fixture-super-admin");
    scope = (await app.inject({url:path+"session",headers})).json().actor;
  },30000);
  afterAll(async () => {
    await app?.close();
    await pool.query("DROP SCHEMA " + schema + " CASCADE");
    await database.close();
  });
  async function post(route: string, body: Record<string,unknown>, status=200) {
    const res = await app.inject({method:"POST",url:path+route,headers,payload:{requestId:randomUUID(),...body}});
    expect(res.statusCode,res.body).toBe(status);
    return res.json();
  }
  async function get(route:string,id:string,auth=headers) {
    const res = await app.inject({url:path+route,headers:auth});
    expect(res.statusCode).toBe(200);
    return res.json().items.find((item:{id:string})=>item.id===id);
  }
  const fresh = () => ({happenedAt:new Date().toISOString(),ready:true});
  async function setup(samples: unknown[] = [fresh()]) {
    const capabilityId = randomUUID();
    await database.transaction(scope,tx=>upsertCapability(tx,{
      id:capabilityId,name:"release",sourceType:"DATA_SOURCE",objectType:"release",
      scope:{team:"one"},sourceRef:"fixture://reuse",freshnessSeconds:300,status:"ACTIVE",
    }));
    const definition = {capabilityId,objectType:"release"};
    async function collect(sampleEvents:unknown[]) {
      const created = await post("collectors",{name:"collector",cadenceSeconds:60,definition:{...definition,sampleEvents}},201);
      await post("collectors/"+created.id+"/versions/1/reviews",{decision:"approve",expectedVersion:1});
      await post("collectors/"+created.id+"/actions",{action:"activate",expectedVersion:1});
      return {collectorId:created.id,version:1,expectedCapabilityVersion:1,reason:"授权范围和字段一致"};
    }
    const choice = await collect(samples);
    const rule = {name:"release",definition:{...definition,scope:{team:"one"},
      checks:[{id:"ready",field:"ready",operator:"equals",value:true,outcome:"PASS"}]}};
    const {id} = await post("rules",rule,201);
    const approve = (version=1,reusedCollector=choice,status=200) =>
      post("rules/"+id+"/versions/"+version+"/reviews",{decision:"approve",expectedVersion:version,reusedCollector},status);
    const activate = (expectedVersion=1,status=200,other={}) =>
      post("rules/"+id+"/actions",{action:"activate",expectedVersion,...other},status);
    return {capabilityId,rule,choice,id,collect,approve,activate};
  }

  it("pins a verified collector even among identical candidates and never emits data during verification",async () => {
    const {capabilityId,choice,id,collect,approve,activate,rule} = await setup();
    await collect([fresh()]);
    const cv = (await get("collectors",choice.collectorId)).versions[0];
    expect(cv).toMatchObject({capabilityVersion:1,currentCapabilityVersion:1});
    await approve(1,{...choice,expectedCapabilityVersion:2},409);
    await approve();
    const replay = {requestId:randomUUID()};
    expect(await activate(1,200,replay)).toMatchObject({runningVersion:1,runningCollectorVersionId:cv.id});
    const v = (await get("rules",id)).versions[0];
    expect(v.reuse).toMatchObject({collectorId:choice.collectorId,version:1,capabilityVersion:1,
      reason:choice.reason,cadenceSeconds:60,freshnessSeconds:300});
    expect(v.verification).toMatchObject({batchId:expect.any(String),status:"PASS",records:1});
    expect(JSON.stringify(v)).not.toContain("fixture://reuse");
    await activate(1,200,replay);
    expect((await get("rules",id)).versions[0].verification.batchId).toBe(v.verification.batchId);
    const viewer = await get("rules",id,await login("fixture-viewer"));
    expect(viewer.versions[0]).not.toHaveProperty("reuse");
    expect(viewer.versions[0]).not.toHaveProperty("verification");
    const second = await post("rules",rule,201);
    await post("rules/"+second.id+"/versions/1/reviews",{decision:"approve",expectedVersion:1,reusedCollector:choice});
    await post("rules/"+second.id+"/actions",{action:"enable",expectedVersion:1});
    await database.transaction(scope,async tx=>{
      expect((await tx.query("SELECT id FROM source_events WHERE source_id=$1",[capabilityId])).rowCount).toBe(0);
      for (const [version,expected] of [[1,2],[2,0]] as const) {
        const row=await insertSourceEvent(tx,{sourceId:capabilityId,sourceEventId:randomUUID(),eventKey:randomUUID(),
          collectorVersionId:cv.id,capabilityVersion:version,payload:{ready:true}});
        const bound=(await tx.query("SELECT running_rule_version_ids AS ids FROM source_events WHERE id=$1",[row.id])).rows[0];
        expect(bound?.ids).toHaveLength(expected);
      }
    });
  });

  it("keeps old worker events and the other rule pinned when switching and rolling back",async () => {
    const sample = (ref: string) => [{...fresh(),sourceEventId:ref,objectRef:ref,objectType:"release"}];
    const {capabilityId,id,rule,choice,collect,approve,activate} = await setup(sample("first"));
    const second = await post("rules",rule,201);
    await post("rules/"+second.id+"/versions/1/reviews",{decision:"approve",expectedVersion:1,reusedCollector:choice});
    await post("rules/"+second.id+"/actions",{action:"activate",expectedVersion:1});
    await approve();
    const old = await activate();
    const poll = (collectorId:string) => pollCollector(database,scope,{payload:{collectorId}} as unknown as StoredJob);
    expect(await poll(choice.collectorId)).toMatchObject({status:"DONE",emitted:1});
    const replacement = await collect(sample("second"));
    await post("rules/"+id+"/versions",{...rule,expectedVersion:1},201);
    await approve(2,replacement);
    const next = await activate(2);
    expect(next.runningCollectorVersionId).not.toEqual(old.runningCollectorVersionId);
    expect(await poll(replacement.collectorId)).toMatchObject({status:"DONE",emitted:1});
    expect(await get("rules",second.id)).toMatchObject({runningCollectorVersionId:old.runningCollectorVersionId});
    expect(await activate(2,200,{action:"rollback",targetVersion:1})).toMatchObject({
      runningVersion:1, runningCollectorVersionId:old.runningCollectorVersionId,
    });
    const result = await database.transaction(scope,tx=>tx.query(
      `SELECT s.object_ref, s.collector_version_id, rv.rule_id, rv.version
         FROM source_events s JOIN rule_versions rv ON rv.id=ANY(s.running_rule_version_ids)
        WHERE source_id=$1`, [capabilityId]));
    expect(result.rows).toHaveLength(3);
    expect(result.rows).toEqual(expect.arrayContaining([
      {object_ref:"first",collector_version_id:old.runningCollectorVersionId,rule_id:id,version:1},
      {object_ref:"first",collector_version_id:old.runningCollectorVersionId,rule_id:second.id,version:1},
      {object_ref:"second",collector_version_id:next.runningCollectorVersionId,rule_id:id,version:2},
    ]));
  });

  it("rejects mismatched scope or a paused binding even with another valid candidate",async () => {
    const {choice,id,rule,collect,approve,activate} = await setup();
    await collect([fresh()]);
    const other = await post("rules",{...rule,definition:{...rule.definition,scope:{team:"two"}}},201);
    await post("rules/"+other.id+"/versions/1/reviews",{decision:"approve",expectedVersion:1,reusedCollector:choice},409);
    await approve();
    await post("collectors/"+choice.collectorId+"/actions",{action:"pause",expectedVersion:1});
    await activate(1,409);
    expect((await get("rules",id)).runningVersion).toBeNull();
  });

  it("checks every predicate even when a preceding condition does not match",async () => {
    const {id,rule,approve,activate} = await setup();
    const checks=[{id:"both",allOf:[
      {field:"ready",operator:"equals",value:false},
      {field:"absent",operator:"greater_than",value:0},
    ],reason:"requires both",outcome:"RISK"}];
    await post("rules/"+id+"/versions",{...rule,definition:{...rule.definition,checks},expectedVersion:1},201);
    await approve(2);
    await activate(2,409);
    expect((await get("rules",id)).versions[1].verification.reason).toContain("规则字段");
  });

  it.each([
    ["no data",[]],
    ["expired",[{...fresh(),happenedAt:new Date(Date.now()-600_000).toISOString()}]],
    ["missing field",[{happenedAt:new Date().toISOString(),different:true}]],
    ["wrong type",[{...fresh(),objectType:"other"}]],
  ] as const)("retains v1 if v2 has %s and audits the failed batch",async (_,samples)=>{
    const {id,rule,collect,approve,activate}=await setup();
    await approve();
    const live=await activate();
    const replacement=await collect([...samples]);
    await post("rules/"+id+"/versions",{...rule,expectedVersion:1},201);
    await approve(2,replacement);
    await activate(2,409);
    const current=await get("rules",id);
    expect(current).toMatchObject({approvedVersion:2,runningVersion:1,runningCollectorVersionId:live.runningCollectorVersionId});
    const failed=current.versions[1].verification;
    expect(failed).toMatchObject({status:"FAILED",records:samples.length,reason:expect.any(String)});
    const audit=await database.transaction(scope,tx=>tx.query(
      "SELECT outcome FROM audit_log WHERE object_id=$1 AND details->'verification'->>'batchId'=$2",[id,failed.batchId]));
    expect(audit.rows[0]?.outcome).toBe("FAILED");
  });

  it.each(["version=version+1","scope='{}'","output_contract='{\"mapped\":true}'","credential_ref='private-reference'",
    "refresh_seconds=60","source_ref='fixture://other'"])("rejects changed approval binding %s on rollback",async assignment=>{
    const {capabilityId,id,approve,activate}=await setup();
    await approve();
    await database.transaction(scope,tx=>tx.query("UPDATE capabilities SET "+assignment+" WHERE id=$1",[capabilityId]));
    await activate(1,409,{action:"rollback",targetVersion:1});
    const current=await get("rules",id);
    expect(current.runningVersion).toBeNull();
    expect(current.versions[0].verification.reason).toContain("重新试跑");
    expect(JSON.stringify(current)).not.toContain("private-reference");
  });
});
