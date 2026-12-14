import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AppConfig } from "../../config.ts";
import { evaluateSourceEvent } from "../../worker.ts";
import { isDisposableTestDatabaseUrl } from "../../monitor/test-database.ts";
import { MonitorDatabase, applyMigrations, insertSourceEvent, type StoredJob } from "../../monitor/store/index.ts";
import { registerConnectionRoutes } from "./connections.ts";
import { registerConfigurationRoutes } from "./configurations.ts";
import { registerEventRoutes } from "./events.ts";

const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
describe.skipIf(!isDisposableTestDatabaseUrl(databaseUrl))("T10 connection recovery", () => {
  const app = Fastify();
  const pool = new Pool({ connectionString: databaseUrl, max: 3 });
  const database = new MonitorDatabase(pool);
  const scope = { organizationId: randomUUID(), projectId: randomUUID(), userId: "recovery-fixture" };
  const config: AppConfig = {
    nodeEnv: "test", host: "127.0.0.1", port: 4170, databaseUrl: databaseUrl!,
    localFixtureAuth: true, sessionSecret: randomUUID(), botApiRateLimit: 10, botApiRateWindowMs: 60_000,
  };
  beforeAll(async () => {
    await applyMigrations(pool);
    await database.transaction(scope, async tx => {
      await tx.query("INSERT INTO organizations (id,name,slug) VALUES ($1,'Recovery',$2)", [scope.organizationId, scope.organizationId]);
      await tx.query("INSERT INTO projects (id,organization_id,name) VALUES ($1,$2,'Recovery')", [scope.projectId, scope.organizationId]);
    });
    app.decorateRequest("actor", null);
    app.addHook("onRequest", async req => {
      req.actor = { ...scope, roles: ["super_admin"], authMode: "fixture", displayName: "Fixture", csrfToken: "" };
    });
    await registerConnectionRoutes(app, { config, database });
    await registerEventRoutes(app, { config, database });
    await registerConfigurationRoutes(app, { database });
  });
  afterAll(async () => { await app.close(); await database.close(); });

  async function post(path: string, payload: Record<string, unknown>, status = 200) {
    const res = await app.inject({ method: "POST", url: "/api/monitor/" + path, payload: { requestId: randomUUID(), ...payload } });
    expect(res.statusCode, res.body).toBe(status);
    return res.json();
  }

  it.each([true, false])("requires post-report evidence and honors original recovery policy %s", async recoveryNotification => {
    const pair = await post("connections", {
      action: "new", userId: recoveryNotification ? "demo-user-01" : "demo-user-02",
      text: "Synthetic recovery", minutes: 5, count: 3, recoveryNotification,
    });
    const change = (action: string) => post("connections", {
      action, ruleId: pair.ruleId, version: 1, collectorVersion: 1,
    });
    await change("approveRule");
    await change("approveCollector");
    await change("enable");
    for (const path of ["rules/" + pair.ruleId, "collectors/" + pair.collectorId]) {
      await post(path + "/versions", { expectedVersion: 1, definition: {}, name: "split" }, 409);
      await post(path + "/actions", { expectedVersion: 1, action: "pause" }, 409);
    }
    await change("simulate");
    const job = await database.transaction(scope, async tx => (await tx.query<StoredJob>(
      `SELECT * FROM jobs WHERE organization_id=$1 AND project_id=$2
          AND kind='source.event.evaluate' AND payload->>'sourceId'=$3 LIMIT 1`,
      [scope.organizationId, scope.projectId, pair.capabilityId],
    )).rows[0]!);
    const result = await evaluateSourceEvent(database, scope, job);
    const id = (result.results as Array<{eventId: string}>)[0]!.eventId;
    const path = "events/" + id;
    const get = async () => (await app.inject({method: "GET", url: "/api/monitor/" + path})).json();
    const action = (action: string, requestId = randomUUID(), status = 201) =>
      post(path + "/actions", { action, requestId, reason: "Synthetic check" }, status);
    await action("recheck", randomUUID(), 409);
    await action("recover");
    const reported = await get();
    expect(reported.ticket.recoveryReportedAt).toBeTruthy();
    expect(reported.ticket.status).toBe("IN_PROGRESS");
    expect(reported.event.status).not.toBe("RESOLVED");
    expect(reported.notifications).toHaveLength(1);
    await database.transaction(scope, async tx => {
      for (const kind of ["wrong-user", "drill", "wrong-capability", "wrong-collector", "old"]) {
        const happenedAt = new Date((await tx.query("SELECT now() AS stamp")).rows[0]!.stamp.getTime() - (kind === "old" ? 60_000 : 0));
        await insertSourceEvent(tx, {
          sourceId: pair.capabilityId, sourceEventId: randomUUID(), eventKey: kind, happenedAt,
          capabilityVersion: pair.capabilityVersion + (kind === "wrong-capability" ? 1 : 0),
          collectorVersionId: kind === "wrong-collector" ? null : pair.collectorVersionId,
          payload: { objectType: "connection_attempt", userId: kind === "wrong-user" ? "unrelated" : pair.userId,
            attemptId: randomUUID(), result: "success", complete: true, happenedAt: happenedAt.toISOString(),
            ...(kind === "drill" ? { drillId: randomUUID() } : {}) },
        });
      }
    });
    expect(await action("recheck")).toMatchObject({ outcome: "UNKNOWN", evidenceIds: [] });
    expect((await get()).notifications).toHaveLength(1);
    // Anchor synthetic failures at distinct, fixed offsets, independent of CPU speed.
    const reference = await database.transaction(scope, async tx => (await tx.query<{stamp: Date}>(
      `UPDATE tickets SET recovery_reported_at=now()-interval '5 seconds'
         WHERE organization_id=$1 AND project_id=$2 AND id=$3 RETURNING now() AS stamp`,
      [scope.organizationId, scope.projectId, reported.ticket.id],
    )).rows[0]!.stamp);
    for (let i = 0; i < 3; i++) {
      await database.transaction(scope, async tx => {
        const happenedAt = new Date(reference.getTime() - (3 - i) * 1_000);
        await insertSourceEvent(tx, {
          sourceId: pair.capabilityId, sourceEventId: randomUUID(), eventKey: randomUUID(), happenedAt,
          collectorVersionId: pair.collectorVersionId,
          payload: { objectType: "connection_attempt", userId: pair.userId, attemptId: randomUUID(),
            result: "failed", complete: true, happenedAt: happenedAt.toISOString() },
        });
      });
    }
    const risk = await action("recheck");
    expect(risk.outcome).toBe("RISK");
    expect(risk.evidenceIds).toHaveLength(3);
    expect((await action("recheck")).evidenceIds).toEqual(risk.evidenceIds);
    await change("simulateRecovery");
    const requestId = randomUUID();
    const pass = await action("recheck", requestId);
    expect(pass).toMatchObject({ status: "RESOLVED", outcome: "PASS" });
    expect(await action("recheck", requestId)).toEqual(pass);
    await action("recheck", randomUUID(), 409);
    const recovered = await get();
    expect(recovered.ticket).toMatchObject({ status: "RESOLVED", recoveryReportedAt: null });
    expect(recovered.event).toMatchObject({ status: "RESOLVED", verdict: "PASS" });
    expect(recovered.notifications).toHaveLength(recoveryNotification ? 2 : 1);
    expect(recovered.evidence).toHaveLength(7);
  });
});
