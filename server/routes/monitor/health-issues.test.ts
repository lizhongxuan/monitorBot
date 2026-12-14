import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMonitorApp } from "../../main.ts";
import { seedLocalFixture } from "../../monitor/seed.ts";
import { isDisposableTestDatabaseUrl } from "../../monitor/test-database.ts";
import { MonitorDatabase } from "../../monitor/store/database.ts";
import { applyMigrations } from "../../monitor/store/migrations.ts";
import { appendAudit, insertSourceEvent } from "../../monitor/store/repositories.ts";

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
