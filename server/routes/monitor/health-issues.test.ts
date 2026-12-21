import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMonitorApp } from "../../main.ts";
import { seedLocalFixture } from "../../monitor/seed.ts";
import { isDisposableTestDatabaseUrl } from "../../monitor/test-database.ts";
import { MonitorDatabase } from "../../monitor/store/database.ts";
import { applyMigrations } from "../../monitor/store/migrations.ts";
import { appendAudit, getHealthSummary, insertSourceEvent } from "../../monitor/store/repositories.ts";

const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
describe.skipIf(!isDisposableTestDatabaseUrl(databaseUrl))("health recovery drilldown", () => {
  const schema = "health_test_" + randomUUID().replaceAll("-", "");
  const pool = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + schema });
  const database = new MonitorDatabase(pool);
  const scope = { organizationId: "00000000-0000-4000-8000-000000000001", projectId: "00000000-0000-4000-8000-000000000101", userId: "fixture-admin" };
  const tenant = [scope.organizationId, scope.projectId];
  let app: Awaited<ReturnType<typeof createMonitorApp>>;
  async function login(identityId: string) {
    const res = await app.inject({ method: "POST", url: "/api/monitor/fixture-login", payload: { identityId } });
    expect(res.statusCode).toBe(200);
    return { cookie: String(res.headers["set-cookie"]).split(";")[0]!, "x-csrf-token": res.json().csrfToken as string };
  }
  let admin: Awaited<ReturnType<typeof login>>;
  type Group = { category: string; total: number; items: { id: string; subject: string; expectedVersion: number | null; ruleVersions: number[] }[] };
  async function read(headers = admin, query = "") {
    const response = await app.inject({ method: "GET", url: "/api/monitor/health/issues" + query, headers });
    expect(response.statusCode).toBe(200);
    expect(response.body).not.toContain("NEVER_EXPOSE");
    return Object.fromEntries(response.json<{ groups: Group[] }>().groups.map(g => [g.category, g]));
  }
  beforeAll(async () => {
    await pool.query("CREATE SCHEMA " + schema);
    await applyMigrations(pool);
    await seedLocalFixture(pool);
    app = await createMonitorApp({
      database, webRoot: "/nonexistent", config: {
        nodeEnv: "test", host: "127.0.0.1", port: 4170, databaseUrl: databaseUrl!, localFixtureAuth: true,
        sessionSecret: "health-test-only-session-secret-12345678901234567890", botApiRateLimit: 10, botApiRateWindowMs: 60_000,
      }
    });
    admin = await login("fixture-admin");
  }, 30000);
  afterAll(async () => {
    if (app) await app.close();
    try { await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE"); }
    finally { await database.close(); }
  });

  it("checks the live branch on its own schedule, keeps push freshness and excludes paused or private monitors", async () => {
    await database.transaction(scope, async tx => {
      await tx.query("SAVEPOINT checks");
      const old = randomUUID(), live = randomUUID(), push = randomUUID(), collector = randomUUID();
      await tx.query(`INSERT INTO capabilities(organization_id,project_id,id,name,source_type,source_ref,refresh_seconds,created_by,owner_user_id)
        VALUES ($1,$2,$3,'旧分支','DATA_SOURCE','fixture://old',300,$6,NULL),
               ($1,$2,$4,'当前分支','DATA_SOURCE','fixture://live',300,$6,NULL),
               ($1,$2,$5,'直接推送','DATA_SOURCE','fixture://push',300,$6,NULL),
               ($1,$2,gen_random_uuid(),'其他成员','DATA_SOURCE','fixture://private',300,'another','another')`,
        [...tenant, old, live, push, scope.userId]);
      for (const sourceId of [old, live, push]) {
        await insertSourceEvent(tx, { sourceId, sourceEventId: randomUUID(), eventKey: randomUUID(), objectRef: "example", payload: {} });
      }
      await tx.query("UPDATE source_events SET received_at=now()-interval '2 days' WHERE source_id IN ($1,$2,$3)", [old, live, push]);
      await tx.query(`INSERT INTO collectors(organization_id,project_id,id,name,source_type,created_by)
        VALUES ($1,$2,$3,'分支监控','API',$4)`, [...tenant, collector, scope.userId]);
      for (const [index, capabilityId] of [old, live].entries()) {
        await tx.query(`INSERT INTO collector_versions(organization_id,project_id,id,collector_id,version,definition,cadence_seconds,review_status,created_by)
          VALUES ($1,$2,gen_random_uuid(),$3,$4,$5,3600,'APPROVED',$6)`,
          [...tenant, collector, index+1, JSON.stringify({ capabilityId }), scope.userId]);
      }
      await tx.query(`UPDATE collectors SET current_version=2,approved_version=2,running_version=2,status='ACTIVE',
        updated_at=now()-interval '3 hours' WHERE id=$1`, [collector]);
      await tx.query(`INSERT INTO collector_poll_cursors(organization_id,project_id,collector_id,collector_version,capability_id,source_fingerprint,last_success_at)
        VALUES ($1,$2,$3,2,$4,repeat('a',64),now()-interval '25 minutes')`, [...tenant, collector, live]);
      await tx.query(`INSERT INTO jobs(organization_id,project_id,id,kind,aggregate_type,aggregate_id,payload,available_at)
        VALUES ($1,$2,gen_random_uuid(),'collector.poll','collector',$3,'{"collectorVersion":2}',now()+interval '35 minutes')`,
        [...tenant, collector]);
      const current = await getHealthSummary(tx);
      expect(current.sourceChecks).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: "当前分支", state: "fresh", poll: true, collectorId: collector }),
        expect.objectContaining({ name: "直接推送", state: "late", poll: false }),
      ]));
      expect(current.sourceChecks).not.toContainEqual(expect.objectContaining({ name: "旧分支" }));
      expect(current.sourceChecks).not.toContainEqual(expect.objectContaining({ name: "其他成员" }));
      await tx.query("UPDATE jobs SET available_at=now()-interval '5 minutes' WHERE aggregate_id=$1", [collector]);
      await appendAudit(tx, { action:"collector.poll", objectType:"collector", objectId:collector, outcome:"FAILED",
        details:{errorCode:"SOURCE_CREDENTIAL_INVALID"} });
      const late = await getHealthSummary(tx);
      expect(late.sourceChecks).toContainEqual(expect.objectContaining({name:"当前分支", state:"late"}));
      expect(late.staleDataSources).toBe(Number(current.staleDataSources) + 1);
      expect(late.currentInvalidSourceCredentials).toBe(Number(current.currentInvalidSourceCredentials) + 1);
      await tx.query("UPDATE collectors SET status='PAUSED' WHERE id=$1", [collector]);
      const paused = await getHealthSummary(tx);
      expect(paused.sourceChecks).toContainEqual(expect.objectContaining({name:"当前分支", state:"paused", nextAt:null}));
      expect(paused.activeDataSources).toBe(Number(current.activeDataSources) - 1);
      expect(paused.staleDataSources).toBe(current.staleDataSources);
      expect(paused.currentInvalidSourceCredentials).toBe(current.currentInvalidSourceCredentials);
      // One collector can be shared by two independent requests.
      await tx.query("UPDATE collectors SET status='ACTIVE' WHERE id=$1", [collector]);
      for (const status of ["PAUSED", "ACTIVE"]) {
        const request = randomUUID();
        await tx.query(`INSERT INTO monitor_requests(organization_id,project_id,id,submitted_by,title,description)
          VALUES ($1,$2,$3,$4,'共享检查','读取项目动态')`, [...tenant, request, scope.userId]);
        await tx.query(`INSERT INTO monitor_strategies(organization_id,project_id,id,request_id,capability_id,collector_id,
          mode,chosen_by,expected_latency_seconds,polls_per_day,model_calls_per_day,reason,status,created_by,updated_by)
          VALUES ($1,$2,gen_random_uuid(),$3,$4,$5,'POLL','USER',3600,24,0,'共享检查',$6,$7,$7)`,
          [...tenant, request, live, collector, status, scope.userId]);
        const shared = await getHealthSummary(tx);
        expect(shared.sourceChecks).toContainEqual(expect.objectContaining({
          name:"当前分支", state:status === "ACTIVE" ? "late" : "paused",
        }));
        expect(shared.currentInvalidSourceCredentials).toBe(
          status === "ACTIVE" ? late.currentInvalidSourceCredentials : paused.currentInvalidSourceCredentials);
      }
      await tx.query("ROLLBACK TO checks");
    });
  });

  it("keeps due, future and future rate-limited jobs disjoint, paginates and tracks original IDs as timers expire", async () => {
    const delayed = randomUUID();
    await database.transaction(scope, async tx => {
      await tx.query(`INSERT INTO jobs(organization_id,project_id,id,kind,aggregate_type,available_at,last_error)
        VALUES ($1,$2,$3,'request.trial','request',now()+interval '30 minutes','{"code":"BOT_API_RATE_LIMITED","reason":"NEVER_EXPOSE"}'),
               ($1,$2,gen_random_uuid(),'request.trial','request',now()-interval '5 minutes',NULL)`, [...tenant, delayed]);
      await tx.query(`INSERT INTO jobs(organization_id,project_id,id,kind,aggregate_type,available_at)
        SELECT $1,$2,gen_random_uuid(),'collector.poll','collector',now()+interval '2 hours'
        FROM generate_series(1,11)`, tenant);
    });
    const groups = await read();
    expect(groups.limited!.items[0]!.id).toBe(delayed);
    expect(groups.future!.total).toBe(11);
    expect(groups.due!.total).toBe(1);
    const next = await read(admin, "?category=future&offset=10");
    expect(next.future!.items).toHaveLength(1);
    expect(groups.future!.items.map(row => row.id)).not.toContain(next.future!.items[0]!.id);
    await database.transaction(scope, tx => tx.query("UPDATE jobs SET available_at=now() WHERE id=$1", [delayed]));
    const due = await read();
    expect(due.limited!.total).toBe(0);
    expect(due.due!.items.map(row => row.id)).toContain(delayed);
  });

  it("uses latest scoped collector audit, hides sensitive data, and leaves unresolved failures untouched", async () => {
    const a = randomUUID(), b = randomUUID();
    await database.transaction(scope, async tx => {
      await tx.query(`INSERT INTO collectors(organization_id,project_id,id,name,source_type,created_by) VALUES
        ($1,$2,$3,'采集器甲','API','test'),($1,$2,$4,'采集器乙','API','test')`, [...tenant, a, b]);
      for (const id of [a, b]) await appendAudit(tx, {
        action: "collector.poll", objectType: "collector", objectId: id,
        outcome: "FAILED", details: { errorCode: id === a ? "SOURCE_CREDENTIAL_INVALID" : "SOURCE_UNAVAILABLE", error: "NEVER_EXPOSE" }
      });
    });
    const current = await read();
    expect(current.credential!.items[0]!.subject).toBe("采集器甲");
    expect(current.source!.items[0]!.subject).toBe("采集器乙");
    await database.transaction(scope, tx => appendAudit(tx, { action: "collector.poll", objectType: "collector", objectId: a, outcome: "SUCCEEDED" }));
    const recovered = await read();
    expect(recovered.credential!.total).toBe(0);
    expect(recovered.source!.total).toBe(1);
  });

  it("offers manual retry only to admins for an eligible verified failure, preserving unknown submissions and project boundaries", async () => {
    const unknown = randomUUID(), failed = randomUUID(), sourceId = "10000000-0000-4000-8000-000000000001";
    await database.transaction(scope, async tx => {
      const source = await insertSourceEvent(tx, { sourceId, sourceEventId: randomUUID(), eventKey: randomUUID(), objectRef: "demo", payload: { objectType: "release" } });
      const result = { sourceEventId: source.id, judgmentPlan: { sourceEventId: source.id, sourceId, objectType: "release", objectRef: "demo", targets: [{ ruleVersion: 4, evidence: "NEVER_EXPOSE" }] } };
      for (const id of [unknown, failed]) {
        await tx.query(`INSERT INTO operations (organization_id,project_id,id,user_id,operation_type,status,input,result,error)
          VALUES($1,$2,$3,'fixture-admin','source.event.evaluate',$4,$5::jsonb,$6::jsonb,'{"code":"BOT_UNAVAILABLE"}')`,
          [...tenant, id, id === failed ? "FAILED" : "SUBMIT_UNKNOWN", JSON.stringify({ sourceEventId: source.id }), JSON.stringify(result)]);
      }
    });
    const issues = await read();
    expect(issues.unknown!.items[0]).toMatchObject({ expectedVersion: null, id: unknown });
    expect(issues.failed!.items[0]).toMatchObject({ expectedVersion: 1, id: failed, ruleVersions: [4] });
    expect((await read(await login("fixture-operator"))).failed!.items[0]!.expectedVersion).toBeNull();
    const viewer = await login("fixture-viewer");
    expect((await app.inject({ method: "GET", url: "/api/monitor/health/issues", headers: viewer })).statusCode).toBe(403);
    const other = { organizationId: "00000000-0000-4000-8000-000000000002", projectId: "00000000-0000-4000-8000-000000000201", userId: "fixture-other-org" };
    await database.transaction(other, tx => tx.query("UPDATE project_memberships SET role='ADMIN' WHERE organization_id=$1 AND project_id=$2 AND user_id=$3", [other.organizationId, other.projectId, other.userId]));
    const remote = await read(await login("fixture-other-org"));
    expect(Object.values(remote).every(g => g.total === 0)).toBe(true);
    const retry = (id: string) => app.inject({
      method: "POST", url: "/api/monitor/operations/" + id + "/retries", headers: admin,
      payload: { requestId: randomUUID(), expectedVersion: 1, confirmResubmission: true }
    });
    expect((await retry(unknown)).statusCode).toBe(409);
    expect((await retry(failed)).statusCode).toBe(202);
    const refreshed = await read();
    expect(refreshed.failed!.total).toBe(0);
    expect(refreshed.unknown!.total).toBe(1);
  });
});
