import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMonitorApp } from "../main.ts";
import { deliverNotification, evaluateSourceEvent, pollCollector } from "../worker.ts";
import { SimulatedUserSourceAdapter } from "./adapters/source/simulated-user.ts";
import { FixtureSourceAdapter } from "./adapters/source/fixture.ts";
import { CONNECTION_TYPE, type Attempt } from "./connection.ts";
import { seedLocalFixture } from "./seed.ts";
import { MonitorDatabase, applyMigrations, claimJobs, completeJob, type StoredJob } from "./store/index.ts";
import { isDisposableTestDatabaseUrl } from "./test-database.ts";

const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const userId = "demo-user-01";
type Sample = Partial<Omit<Attempt, "happenedAt">> & { minute: number; attemptId: string };
const a = { minute: 0, attemptId: "A-001" };
const b = { minute: 2, attemptId: "A-002" };
const c = { minute: 4, attemptId: "A-003" };
const gap = { ...b, complete: false };
const success: Sample = { minute: 3, result: "success", attemptId: "B-001" };

describe.skipIf(!isDisposableTestDatabaseUrl(databaseUrl))("3.4 approved collector → connection evaluation → in-app receipt", () => {
  let schema: string;
  let pool: Pool;
  let db: MonitorDatabase;
  let app: Awaited<ReturnType<typeof createMonitorApp>>;
  let scope: { organizationId: string; projectId: string; userId: string };
  let pair: { capabilityId: string; collectorVersionId: string; ruleVersionId: string };
  let poll: StoredJob;
  let origin: number;

  async function claim(kind: string) {
    return db.transaction(scope, tx => claimJobs(tx, {
      workerId: "pipeline", kinds: [kind], limit: 100, leaseMs: 30000,
    }));
  }
  async function finish(job: StoredJob, result: unknown) {
    expect(await db.transaction(scope, tx => completeJob(tx, {
      jobId: job.id, leaseToken: job.lease_token!, result,
    }))).toBe(true);
  }

  beforeEach(async () => {
    schema = "pipeline_" + randomUUID().replaceAll("-", "");
    pool = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + schema });
    db = new MonitorDatabase(pool);
    await pool.query("CREATE SCHEMA " + schema);
    await applyMigrations(pool);
    await seedLocalFixture(pool);
    app = await createMonitorApp({ database: db, webRoot: "/nonexistent", config: {
      nodeEnv: "test", host: "127.0.0.1", port: 4170, databaseUrl: databaseUrl!, localFixtureAuth: true,
      sessionSecret: randomUUID(), botApiRateLimit: 10, botApiRateWindowMs: 60000,
    } });
    const login = await app.inject({ method: "POST", url: "/api/monitor/fixture-login",
      payload: { identityId: "fixture-super-admin" } });
    expect(login.statusCode).toBe(200);
    const headers = { cookie: String(login.headers["set-cookie"]).split(";")[0]!,
      "x-csrf-token": login.json().csrfToken as string };
    scope = (await app.inject({ url: "/api/monitor/session", headers })).json().actor;
    async function submit(action: string, fields: object) {
      const response = await app.inject({ method: "POST", url: "/api/monitor/connections", headers,
        payload: { requestId: randomUUID(), action, ...fields } });
      expect(response.statusCode, response.body).toBe(200);
      return response.json();
    }
    const draft = await submit("new", {
      userId, minutes: 5, count: 3, text: "模拟用户在 5 分钟内连续 3 次连接失败时，提醒管理员。",
    });
    const target = { ruleId: draft.ruleId, version: draft.ruleVersion, collectorVersion: draft.collectorVersion };
    await submit("approveRule", target);
    await submit("approveCollector", target);
    const live = await submit("enable", target);
    expect(live.active).toBe(true);
    pair = live;
    poll = (await claim("collector.poll"))[0]!;
    origin = Date.now() - 7 * 60_000;
  }, 30000);

  afterEach(async () => {
    vi.restoreAllMocks();
    await app?.close();
    await pool.query("DROP SCHEMA " + schema + " CASCADE");
    await db.close();
  });

  async function collect(samples: Sample[], batch = "first", emitted = samples.length) {
    const records = samples.map(({ minute, ...sample }, index) => {
      const happenedAt = new Date(origin + minute * 60_000).toISOString();
      return {
        sourceEventId: batch + "-" + index, objectType: CONNECTION_TYPE,
        objectRef: sample.attemptId, happenedAt,
        payload: { complete: true, result: "failed", userId, ...sample, happenedAt },
      };
    });
    // Only the connector's data is controlled. Keep real scope checks, cursors, admission and evaluation.
    const adapter = new FixtureSourceAdapter({ sourceId: pair.capabilityId, scope: { userId },
      records, observedAt: new Date().toISOString(), freshnessSeconds: 600 });
    const read = vi.spyOn(SimulatedUserSourceAdapter.prototype, "readPage")
      .mockImplementation(input => adapter.readPage({ ...input, limit: 2 }));
    const result = await pollCollector(db, scope, poll);
    read.mockRestore();
    expect(result).toMatchObject({ status: "DONE", pages: Math.ceil(samples.length / 2), emitted });
    const jobs = await claim("source.event.evaluate");
    expect(jobs).toHaveLength(emitted);
    for (const job of jobs) {
      const assessment = await evaluateSourceEvent(db, scope, job);
      await finish(job, assessment);
    }
    for (const job of await claim("notification.deliver")) {
      const receipt = await deliverNotification(db, scope, job);
      expect(receipt.status).toBe("DELIVERED");
      await finish(job, receipt);
    }
    return jobs;
  }

  async function snapshot() {
    return db.transaction(scope, async tx => {
      const counts = (await tx.query(`SELECT
        (SELECT count(*)::int FROM monitor_events) events,
        (SELECT count(*)::int FROM tickets) tickets,
        (SELECT count(*)::int FROM notifications) notices,
        (SELECT count(*)::int FROM notifications WHERE status='DELIVERED' AND attempt_count=1) delivered,
        (SELECT count(*)::int FROM operations WHERE status='DONE' AND operation_type='source.event.evaluate') evaluated`)).rows[0];
      const verdicts = (await tx.query(`SELECT outcome, reason FROM verdicts ORDER BY created_at`)).rows;
      const evidence = (await tx.query(`SELECT e.source_ref, e.source_id, m.rule_version_id, m.collector_version_id,
          (e.content->'attempt'->>'receivedAt')::timestamptz=e.captured_at AND e.stale_at IS NOT NULL AS freshness
        FROM evidence e JOIN monitor_events m ON m.id=e.event_id JOIN tickets t ON t.id=e.ticket_id AND t.event_id=m.id
        JOIN verdicts v ON v.event_id=m.id AND e.id=ANY(v.evidence_ids)
        WHERE v.outcome='RISK' ORDER BY e.source_ref`)).rows;
      return { ...counts, verdicts, evidence };
    });
  }

  const matrix: [string, Sample[], "RISK" | "PASS" | "UNKNOWN"][] = [
    ["three failures", [a, b, c], "RISK"],
    ["inclusive 5 minutes", [a, b, { ...c, minute: 5 }], "RISK"],
    ["6 minutes", [a, b, { ...c, minute: 6 }], "PASS"],
    ["interrupted by success", [a, b, success, c], "PASS"],
    ["different user", [a, b, { ...c, userId: "demo-user-02" }], "PASS"],
    ["same attempt under another source ID", [a, b, b], "PASS"],
    ["latest request succeeded", [a, b, success], "PASS"],
    ["unordered pages", [c, a, b], "RISK"],
    ["incomplete", [a, gap, c], "UNKNOWN"],
    ["conflicting result", [a, b, { ...b, result: "success" }, c], "UNKNOWN"],
    ["ambiguous order", [a, b, { ...c, minute: 2 }], "UNKNOWN"],
    ["expired sample", [{ ...a, minute: -4 }, b, c], "UNKNOWN"],
  ];
  it.each(matrix)("%s", async (_, samples, expected) => {
    const jobs = await collect(samples);
    await collect(samples, "first", 0);
    for (const job of jobs) await evaluateSourceEvent(db, scope, job);
    const state = await snapshot();
    const count = expected === "PASS" ? 0 : 1;
    expect(state).toMatchObject({ evaluated: samples.length, events: count, tickets: count, notices: count, delivered: count });
    expect(state.verdicts.map(row => row.outcome)).toEqual(count ? [expected] : []);
    if (expected === "UNKNOWN") expect(state.verdicts[0]?.reason).toMatch(/缺段|冲突|先后|过期/);
    expect(state.evidence).toEqual(expected === "RISK" ? [a, b, c].map(sample => ({
      source_ref: sample.attemptId, source_id: pair.capabilityId, freshness: true,
      rule_version_id: pair.ruleVersionId, collector_version_id: pair.collectorVersionId,
    })) : []);
  });

  it("reevaluates the original window when the middle request arrives in a later poll", async () => {
    await collect([a, c]);
    expect(await snapshot()).toMatchObject({ events: 0, tickets: 0 });
    await collect([b], "late");
    expect(await snapshot()).toMatchObject({ events: 1, tickets: 1, delivered: 1, verdicts: [{ outcome: "RISK" }] });
  });

  it("fills an explicit gap on the original ticket without duplicating the notification", async () => {
    await collect([a, gap, c]);
    expect(await snapshot()).toMatchObject({ verdicts: [{ outcome: "UNKNOWN" }] });
    const [job] = await collect([b], "filled");
    await evaluateSourceEvent(db, scope, job!);
    expect(await snapshot()).toMatchObject({
      events: 1, tickets: 1, notices: 1, delivered: 1,
      verdicts: [{ outcome: "UNKNOWN" }, { outcome: "RISK" }], evidence: [{}, {}, {}],
    });
  });

  it("records a non-hit after a complete repair without issuing a new ticket", async () => {
    await collect([a, gap, success]);
    const [job] = await collect([b], "filled");
    await evaluateSourceEvent(db, scope, job!);
    expect(await snapshot()).toMatchObject({
      events: 1, tickets: 1, notices: 1, delivered: 1,
      verdicts: [{ outcome: "UNKNOWN" }, { outcome: "PASS" }],
    });
  });

  it("does not treat a contradictory replacement as a completed gap", async () => {
    await collect([a, gap, c]);
    await collect([{ ...b, result: "success" }], "conflict");
    expect(await snapshot()).toMatchObject({ events: 1, tickets: 1, notices: 1, verdicts: [{ outcome: "UNKNOWN" }] });
  });

  it("revises a prior hit when a conflicting observation arrives late", async () => {
    await collect([a, b, c]);
    await collect([{ ...b, result: "success" }], "conflict");
    expect(await snapshot()).toMatchObject({
      events: 1, tickets: 1, notices: 1, delivered: 1,
      verdicts: [{ outcome: "RISK" }, { outcome: "UNKNOWN" }],
    });
  });
});
