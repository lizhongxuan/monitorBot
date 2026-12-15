import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { requestIntent } from "../../../web/monitor/src/request-intent.ts";
import { createMonitorApp } from "../../main.ts";
import { seedLocalFixture } from "../../monitor/seed.ts";
import { isDisposableTestDatabaseUrl } from "../../monitor/test-database.ts";
import { pollCollector } from "../../worker.ts";
import {
  MonitorDatabase, applyMigrations, createCollectorWithVersion, reviewCollectorVersion, setCollectorAction,
  upsertCapability, type StoredJob,
} from "../../monitor/store/index.ts";

// Line B1 step 1: what release c3307e0 already does for PA-09, PA-10, PA-11 and
// PA-13. These pass on the base commit; the gaps they leave are in the B1 report.

describe("PA-10 existing: a question never registers a monitor", () => {
  it("rejects questions and examples, accepts a direct instruction", () => {
    for (const text of ["最近有哪些告警？", "支付接口失败了吗", "怎么监控发布？", "仅供参考：监控支付接口失败"]) {
      expect(requestIntent(text), text).toBeUndefined();
    }
    expect(requestIntent("持续监控支付接口，5 分钟内失败 3 次时提醒我")?.content).toContain("支付接口");
  });
});

const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
describe.skipIf(!isDisposableTestDatabaseUrl(databaseUrl))("line B1 existing capabilities", () => {
  const schema = "b1base_" + randomUUID().replaceAll("-", "");
  const pool = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + schema });
  const database = new MonitorDatabase(pool);
  let app: Awaited<ReturnType<typeof createMonitorApp>>;
  let headers: Record<string, string>;
  let scope: { organizationId: string; projectId: string; userId: string };

  beforeAll(async () => {
    await pool.query("CREATE SCHEMA " + schema);
    await applyMigrations(pool);
    await seedLocalFixture(pool);
    app = await createMonitorApp({ database, webRoot: "/nonexistent", config: {
      nodeEnv: "test", host: "127.0.0.1", port: 4170, databaseUrl: databaseUrl!, localFixtureAuth: true,
      sessionSecret: randomUUID(), botApiRateLimit: 10, botApiRateWindowMs: 60000,
    } });
    const login = await app.inject({ method: "POST", url: "/api/monitor/fixture-login", payload: { identityId: "fixture-super-admin" } });
    headers = { cookie: String(login.headers["set-cookie"]).split(";")[0]!, "x-csrf-token": String(login.json().csrfToken) };
    scope = (await app.inject({ url: "/api/monitor/session", headers })).json().actor;
  }, 30_000);
  afterAll(async () => {
    await app?.close();
    await pool.query("DROP SCHEMA " + schema + " CASCADE");
    await database.close();
  });

  async function collectorFor(capabilityId: string, sampleEvents: unknown[]) {
    return database.transaction(scope, async (tx) => {
      const collector = await createCollectorWithVersion(tx, {
        name: "b1-" + randomUUID(), sourceType: "DATA_SOURCE",
        content: { version: 1, cadenceSeconds: 60, definition: { capabilityId, objectType: "release", sampleEvents } },
      });
      await reviewCollectorVersion(tx, { collectorId: String(collector.id), version: 1, decision: "approve" });
      await setCollectorAction(tx, { collectorId: String(collector.id), expectedCurrentVersion: 1, action: "activate" });
      return String(collector.id);
    });
  }
  const poll = (collectorId: string, db = database) => pollCollector(db, scope, { id: randomUUID(), payload: { collectorId } } as unknown as StoredJob);

  it("PA-09: the same event pushed and polled is stored once; an unavailable source refuses pushes", async () => {
    const capabilityId = randomUUID();
    const offId = randomUUID();
    await database.transaction(scope, async (tx) => {
      await upsertCapability(tx, { id: capabilityId, name: "release", sourceType: "DATA_SOURCE", objectType: "release",
        scope: { team: "b1" }, sourceRef: "fixture://b1-base", freshnessSeconds: 300, status: "ACTIVE" });
      await upsertCapability(tx, { id: offId, name: "off", sourceType: "DATA_SOURCE", objectType: "release",
        scope: { team: "b1" }, sourceRef: "fixture://b1-off", freshnessSeconds: 300, status: "UNAVAILABLE" });
    });
    const event = { sourceEventId: "evt-1", objectType: "release", objectRef: "r1", payload: { riskFlag: true } };
    const pushed = await app.inject({ method: "POST", url: `/api/monitor/sources/${capabilityId}/events`, headers,
      payload: { requestId: randomUUID(), ...event } });
    expect(pushed.statusCode, pushed.body).toBe(202);
    const collectorId = await collectorFor(capabilityId, [{ sourceEventId: "evt-1", objectType: "release", objectRef: "r1", riskFlag: true }]);
    // The poll sees the same source event id; dedupe is by (source, sourceEventId), but the
    // pushed payload differs from the polled one, so the store refuses a silent overwrite.
    await expect(poll(collectorId)).rejects.toThrow(/different content/);
    const refused = await app.inject({ method: "POST", url: `/api/monitor/sources/${offId}/events`, headers,
      payload: { requestId: randomUUID(), ...event } });
    expect(refused.statusCode).toBe(403);
    const list = (await app.inject({ url: "/api/monitor/capabilities", headers })).json().items as Array<Record<string, unknown>>;
    expect(list.find((item) => item.id === offId)?.status).toBe("UNAVAILABLE");
  });

  it("PA-13: duplicates are dropped by source event id and a paused collector stays paused after restart", async () => {
    const capabilityId = randomUUID();
    await database.transaction(scope, (tx) => upsertCapability(tx, { id: capabilityId, name: "release", sourceType: "DATA_SOURCE",
      objectType: "release", scope: { team: "b1-13" }, sourceRef: "fixture://b1-13", freshnessSeconds: 300, status: "ACTIVE" }));
    const happenedAt = "2026-12-14T15:59:59.000Z";
    const collectorId = await collectorFor(capabilityId, [
      { sourceEventId: "b", objectType: "release", objectRef: "r2", happenedAt: "2026-12-14T16:00:01.000Z", riskFlag: false },
      { sourceEventId: "a", objectType: "release", objectRef: "r1", happenedAt, riskFlag: true },
    ]);
    expect(await poll(collectorId)).toMatchObject({ status: "DONE", emitted: 2 });
    expect(await poll(collectorId)).toMatchObject({ status: "DONE", emitted: 0 });
    const rows = await database.transaction(scope, async (tx) => (await tx.query<{ id: string; happened: Date; received: Date }>(
      `SELECT source_event_id AS id, happened_at AS happened, received_at AS received FROM source_events
        WHERE organization_id=$1 AND project_id=$2 AND source_id=$3 ORDER BY source_event_id`,
      [scope.organizationId, scope.projectId, capabilityId])).rows);
    expect(rows.map((row) => row.id)).toEqual(["a", "b"]);
    expect(rows[0]!.happened.toISOString()).toBe(happenedAt);
    expect(rows[0]!.received.getTime()).toBeGreaterThan(rows[0]!.happened.getTime());

    await database.transaction(scope, (tx) => setCollectorAction(tx, { collectorId, expectedCurrentVersion: 1, action: "pause" }));
    const restarted = new MonitorDatabase(new Pool({ connectionString: databaseUrl, options: "-c search_path=" + schema }));
    try {
      expect(await poll(collectorId, restarted)).toMatchObject({ status: "SKIPPED" });
    } finally {
      await restarted.close();
    }
  });
});
