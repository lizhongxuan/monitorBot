// PA-14 events, tickets and evidence for rule events. Verifies existing behaviour; gaps are marked.
// The connection-window replay (5 minutes, boundary, reset, other user, re-poll) is covered by
// server/monitor/connection-pipeline.test.ts and is not repeated here.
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

  it.fails("gap: a person reporting recovery closes a rule ticket without any recheck", async () => {
    const result = await ingest("build-manual", { passed: false });
    const eventId = String((result.results as Array<{ eventId: string }>)[0]!.eventId);
    const recover = await action(eventId, { action: "recover" });
    expect(recover.statusCode).toBe(201);
    expect((await detail(eventId)).ticket.status).not.toBe("RESOLVED");
  });

  it.fails("gap: a rule ticket cannot be rechecked with its original version", async () => {
    const result = await ingest("build-recheck", { passed: false });
    const eventId = String((result.results as Array<{ eventId: string }>)[0]!.eventId);
    expect((await action(eventId, { action: "recover" })).statusCode).toBe(201);
    const recheck = await action(eventId, { action: "recheck" });
    expect(recheck.statusCode, recheck.body).toBe(201);
    expect(recheck.json()).toMatchObject({ outcome: "UNKNOWN" });
    void ruleId;
  });
});
