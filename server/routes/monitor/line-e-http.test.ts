// R5 merge: HTTP tests for the line E routes (PA-16 patrol, PA-17 field-remap
// grants, POST /requests with taskId). The functions behind them are tested in
// server/monitor/line-e.test.ts; this file checks schemas, roles, idempotency and
// error codes as the workbench sees them.
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createMonitorApp } from "../../main.ts";
import { seedLocalFixture } from "../../monitor/seed.ts";
import { acceptTask } from "../../monitor/tasks.ts";
import { isDisposableTestDatabaseUrl } from "../../monitor/test-database.ts";
import {
  MonitorDatabase, applyMigrations, createCollectorWithVersion, createRuleWithVersion, reviewCollectorVersion,
  reviewRuleVersion, setCollectorAction, setRuleAction,
} from "../../monitor/store/index.ts";

const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
describe.skipIf(!isDisposableTestDatabaseUrl(databaseUrl))("line E HTTP routes", () => {
  const schema = "lehttp_" + randomUUID().replaceAll("-", "");
  const pool = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + schema });
  const database = new MonitorDatabase(pool);
  let app: Awaited<ReturnType<typeof createMonitorApp>>;
  const sessions: Record<string, { headers: Record<string, string>; scope: { organizationId: string; projectId: string; userId: string } }> = {};

  beforeAll(async () => {
    await pool.query("CREATE SCHEMA " + schema);
    await applyMigrations(pool);
    await seedLocalFixture(pool);
    app = await createMonitorApp({ database, webRoot: "/nonexistent", config: {
      nodeEnv: "test", host: "127.0.0.1", port: 4170, databaseUrl: databaseUrl!, localFixtureAuth: true,
      sessionSecret: "line-e-http-secret-0123456789abcdef", botApiRateLimit: 10, botApiRateWindowMs: 60000,
    } });
    for (const id of ["fixture-admin", "fixture-operator", "fixture-viewer"]) {
      const login = await app.inject({ method: "POST", url: "/api/monitor/fixture-login", payload: { identityId: id } });
      const headers = { cookie: String(login.headers["set-cookie"]).split(";")[0]!, "x-csrf-token": String(login.json().csrfToken) };
      const actor = (await app.inject({ url: "/api/monitor/session", headers })).json().actor;
      sessions[id] = { headers, scope: { organizationId: actor.organizationId, projectId: actor.projectId, userId: actor.userId } };
    }
  }, 30_000);
  afterAll(async () => {
    await app?.close();
    await pool.query("DROP SCHEMA " + schema + " CASCADE");
    await database.close();
  });

  const call = async (who: string, method: "GET" | "POST", url: string, payload?: Record<string, unknown>) => {
    const res = await app.inject({ method, url: "/api/monitor/" + url, headers: sessions[who]!.headers, ...(payload ? { payload } : {}) });
    return { status: res.statusCode, body: res.json() };
  };

  async function runningRule(): Promise<string> {
    return database.transaction(sessions["fixture-admin"]!.scope, async (tx) => {
      const collector = await createCollectorWithVersion(tx, { name: "col-" + randomUUID(), sourceType: "DATA_SOURCE",
        content: { version: 1, cadenceSeconds: 60, definition: { objectType: "build", sampleEvents: [] } } });
      const collectorId = String(collector.id);
      await reviewCollectorVersion(tx, { collectorId, version: 1, decision: "approve" });
      await setCollectorAction(tx, { collectorId, expectedCurrentVersion: 1, action: "activate" });
      const versionId = (await tx.query<{ id: string }>("SELECT id FROM collector_versions WHERE collector_id=$1 AND version=1", [collectorId])).rows[0]!.id;
      const rule = await createRuleWithVersion(tx, { name: "规则-" + randomUUID().slice(0, 8), summary: "构建耗时",
        content: { version: 1, severity: "HIGH", definition: { objectType: "build", defaultOutcome: "UNKNOWN",
          checks: [{ id: "slow", field: "durationMs", operator: "greater_than", value: 1000, outcome: "RISK", reason: "慢" }] } } });
      const ruleId = String(rule.id);
      await reviewRuleVersion(tx, { ruleId, version: 1, decision: "approve" });
      await setRuleAction(tx, { ruleId, expectedCurrentVersion: 1, action: "activate", collectorVersionId: versionId });
      return ruleId;
    });
  }

  it("GET /patrol and /patrol/faults/:id/remap-runs answer with the contract shape and validate input", async () => {
    const patrol = await call("fixture-viewer", "GET", "patrol");
    expect(patrol.status).toBe(200);
    expect(patrol.body).toMatchObject({ faults: [] });
    expect(patrol.body).toHaveProperty("latest");
    expect((await call("fixture-viewer", "GET", "patrol?status=OPEN")).status).toBe(200);
    expect((await call("fixture-viewer", "GET", "patrol?status=BROKEN")).status).toBe(400);
    expect((await call("fixture-viewer", "GET", "patrol?extra=1")).status).toBe(400);
    const runs = await call("fixture-viewer", "GET", `patrol/faults/${randomUUID()}/remap-runs`);
    expect(runs).toEqual({ status: 200, body: { items: [] } });
    expect((await call("fixture-viewer", "GET", "patrol/faults/not-a-uuid/remap-runs")).status).toBe(400);
  });

  it("POST /rules/:id/field-remap-grants: admin only, fields must be the rule's, idempotent; revoke once", async () => {
    const ruleId = await runningRule();
    const body = (fields: string[], requestId = randomUUID()) => ({ requestId, fields });
    // Roles: a viewer and an operator cannot widen what runs without asking.
    expect((await call("fixture-viewer", "POST", `rules/${ruleId}/field-remap-grants`, body(["durationMs"]))).status).toBe(403);
    expect((await call("fixture-operator", "POST", `rules/${ruleId}/field-remap-grants`, body(["durationMs"]))).status).toBe(403);
    // Input checks.
    expect((await call("fixture-admin", "POST", `rules/${ruleId}/field-remap-grants`, body([]))).status).toBe(400);
    expect((await call("fixture-admin", "POST", `rules/${ruleId}/field-remap-grants`, { requestId: randomUUID(), fields: ["durationMs"], extra: 1 })).status).toBe(400);
    expect((await call("fixture-admin", "POST", `rules/${randomUUID()}/field-remap-grants`, body(["durationMs"]))).body.error.code).toBe("NOT_FOUND");
    const unknownField = await call("fixture-admin", "POST", `rules/${ruleId}/field-remap-grants`, body(["elapsedMs"]));
    expect(unknownField.status).toBe(409);
    expect(unknownField.body.error.code).toBe("FIELDS_NOT_IN_RULE");
    // Create, replay with the same requestId, list.
    const requestId = randomUUID();
    const created = await call("fixture-admin", "POST", `rules/${ruleId}/field-remap-grants`, body(["durationMs"], requestId));
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body).toMatchObject({ ruleId, fields: ["durationMs"], ruleVersion: 1, status: "ACTIVE" });
    const replay = await call("fixture-admin", "POST", `rules/${ruleId}/field-remap-grants`, body(["durationMs"], requestId));
    expect(replay.body.id).toBe(created.body.id);
    const listed = await call("fixture-viewer", "GET", `rules/${ruleId}/field-remap-grants`);
    expect(listed.body.items.map((g: { id: string }) => g.id)).toEqual([created.body.id]);
    // Revoke: viewer refused, operator allowed, a second revoke is 409.
    expect((await call("fixture-viewer", "POST", `field-remap-grants/${created.body.id}/revoke`, { requestId: randomUUID() })).status).toBe(403);
    const revoked = await call("fixture-operator", "POST", `field-remap-grants/${created.body.id}/revoke`, { requestId: randomUUID() });
    expect(revoked.status).toBe(200);
    expect(revoked.body.status).toBe("REVOKED");
    const again = await call("fixture-admin", "POST", `field-remap-grants/${created.body.id}/revoke`, { requestId: randomUUID() });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe("GRANT_NOT_ACTIVE");
  });

  it("POST /requests with taskId: own task is stored, someone else's or a missing task is 404 TASK_NOT_FOUND", async () => {
    const admin = sessions["fixture-admin"]!.scope;
    const own = (await database.transaction(admin, (tx) => acceptTask(tx, { requestId: "task-" + randomUUID(), message: "做个构建" }, null))).task;
    const other = (await database.transaction(sessions["fixture-operator"]!.scope, (tx) =>
      acceptTask(tx, { requestId: "task-" + randomUUID(), message: "别人的任务" }, null))).task;
    const demand = (taskId: string) => ({ requestId: randomUUID(), title: "构建耗时", description: "监控构建耗时", objectType: "build",
      scope: "本机", timeWindow: { from: "2026-12-01T00:00:00Z", to: "2026-12-31T00:00:00Z" }, taskId });
    const linked = await call("fixture-admin", "POST", "requests", demand(own.id));
    expect(linked.status, JSON.stringify(linked.body)).toBe(201);
    expect(linked.body.taskId).toBe(own.id);
    const stored = await pool.query("SELECT task_id FROM monitor_requests WHERE id=$1", [linked.body.id]);
    expect(stored.rows[0].task_id).toBe(own.id);
    for (const taskId of [other.id, randomUUID()]) {
      const res = await call("fixture-admin", "POST", "requests", demand(taskId));
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe("TASK_NOT_FOUND");
    }
    expect((await call("fixture-admin", "POST", "requests", demand("not-a-uuid"))).status).toBe(400);
    // Nothing was written for the refused ones.
    const count = await pool.query("SELECT count(*)::int AS n FROM monitor_requests WHERE task_id IS NOT NULL");
    expect(count.rows[0].n).toBe(1);
  });
});
