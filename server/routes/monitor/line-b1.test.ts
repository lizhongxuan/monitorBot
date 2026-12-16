import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createMonitorApp } from "../../main.ts";
import { SourceAdapterError, type SourceAdapter } from "../../monitor/adapters/source/contract.ts";
import { FixtureSourceAdapter } from "../../monitor/adapters/source/fixture.ts";
import { activateCombination } from "../../monitor/config-combinations.ts";
import { chooseStrategy, parseLatencySeconds } from "../../monitor/monitor-strategy.ts";
import { seedLocalFixture } from "../../monitor/seed.ts";
import { parseSourceProfile, sourceDelivery } from "../../monitor/source-profile.ts";
import { isDisposableTestDatabaseUrl } from "../../monitor/test-database.ts";
import { pollCollector } from "../../worker.ts";
import {
  MonitorDatabase, applyMigrations, createCollectorVersion, createCollectorWithVersion, createMonitorRequest,
  createRuleVersion, createRuleWithVersion, reviewCollectorVersion, reviewRuleVersion, setCollectorAction, setRuleAction,
  upsertCapability, type StoredJob,
} from "../../monitor/store/index.ts";

const RELIABLE = { push: "RELIABLE", incrementalQuery: true, historyRetentionSeconds: 86_400, rateLimitPerHour: 600, identityScope: "只读服务账号" };
const QUERY_ONLY = { push: "NONE", incrementalQuery: true, historyRetentionSeconds: 86_400, rateLimitPerHour: 60, identityScope: "本人账号" };
const NOTHING = { push: "NONE", incrementalQuery: false, historyRetentionSeconds: null, rateLimitPerHour: null, identityScope: "本人账号" };

describe("PA-09 source profile rules", () => {
  it("validates the profile and labels every unusable source 未启用", () => {
    expect(parseSourceProfile({ ...RELIABLE, extra: 1 }).ok).toBe(false);
    expect(parseSourceProfile({ ...RELIABLE, push: "MAYBE" }).ok).toBe(false);
    expect(parseSourceProfile({ ...RELIABLE, identityScope: "" }).ok).toBe(false);
    const base = { status: "ACTIVE", sourceType: "DATA_SOURCE", sourceRef: "fixture://x" };
    expect(sourceDelivery({ ...base, sourceProfile: RELIABLE })).toMatchObject({ mode: "SUBSCRIBE", backfill: true });
    expect(sourceDelivery({ ...base, sourceProfile: QUERY_ONLY })).toMatchObject({ mode: "POLL", label: "只可查询" });
    expect(sourceDelivery({ ...base, sourceProfile: NOTHING })).toMatchObject({ mode: "UNAVAILABLE", label: "未启用" });
    expect(sourceDelivery({ ...base, status: "UNAVAILABLE", sourceProfile: RELIABLE })).toMatchObject({ label: "未启用" });
    expect(sourceDelivery({ ...base, sourceRef: "https://x", sourceProfile: QUERY_ONLY })).toMatchObject({ label: "未启用" });
  });
});

describe("PA-10 strategy choice is a fixed rule", () => {
  const delivery = (profile: unknown) => sourceDelivery({ status: "ACTIVE", sourceType: "DATA_SOURCE", sourceRef: "fixture://x", sourceProfile: profile });
  it("subscribes to reliable push, polls otherwise, and never plans model calls", () => {
    const push = chooseStrategy({ delivery: delivery(RELIABLE), sourceProfile: RELIABLE, freshnessSeconds: 600, desiredLatencySeconds: null });
    expect(push).toMatchObject({ ok: true, plan: { mode: "SUBSCRIBE", pollsPerDay: 0, modelCallsPerDay: 0 } });
    const poll = chooseStrategy({ delivery: delivery(QUERY_ONLY), sourceProfile: QUERY_ONLY, freshnessSeconds: 600, desiredLatencySeconds: 300 });
    expect(poll).toMatchObject({ ok: true, plan: { mode: "POLL", cadenceSeconds: 300, pollsPerDay: 288, modelCallsPerDay: 0 } });
  });
  it("explains a preference it cannot meet and respects the source rate limit", () => {
    const forced = chooseStrategy({ delivery: delivery(QUERY_ONLY), sourceProfile: QUERY_ONLY, freshnessSeconds: 600,
      desiredLatencySeconds: 30, preferredMode: "SUBSCRIBE", cadenceSeconds: 10 });
    expect(forced.ok && forced.plan.mode).toBe("POLL");
    expect(forced.ok && forced.plan.cadenceSeconds).toBe(60);
    expect(forced.ok && forced.plan.notes.join()).toMatch(/无法按订阅.*每小时最多 60 次/s);
    expect(chooseStrategy({ delivery: delivery(NOTHING), sourceProfile: NOTHING, freshnessSeconds: null, desiredLatencySeconds: null }))
      .toMatchObject({ ok: false });
    expect(parseLatencySeconds("5 分钟")).toBe(300);
    expect(parseLatencySeconds("尽快")).toBeNull();
  });
});

const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
describe.skipIf(!isDisposableTestDatabaseUrl(databaseUrl))("line B1 PostgreSQL", () => {
  const schema = "b1_" + randomUUID().replaceAll("-", "");
  const connect = () => new Pool({ connectionString: databaseUrl, options: "-c search_path=" + schema });
  const pool = connect();
  const database = new MonitorDatabase(pool);
  let app: Awaited<ReturnType<typeof createMonitorApp>>;
  let headers: Record<string, string>;
  let scope: { organizationId: string; projectId: string; userId: string };
  const config = () => ({
    nodeEnv: "test" as const, host: "127.0.0.1", port: 4170, databaseUrl: databaseUrl!, localFixtureAuth: true,
    sessionSecret: "b1-session-secret-0123456789abcdef", botApiRateLimit: 10, botApiRateWindowMs: 60000,
  });

  beforeAll(async () => {
    await pool.query("CREATE SCHEMA " + schema);
    await applyMigrations(pool);
    await seedLocalFixture(pool);
    app = await createMonitorApp({ database, webRoot: "/nonexistent", config: config() });
    const login = await app.inject({ method: "POST", url: "/api/monitor/fixture-login", payload: { identityId: "fixture-super-admin" } });
    headers = { cookie: String(login.headers["set-cookie"]).split(";")[0]!, "x-csrf-token": String(login.json().csrfToken) };
    scope = (await app.inject({ url: "/api/monitor/session", headers })).json().actor;
  }, 30_000);
  afterAll(async () => {
    await app?.close();
    await pool.query("DROP SCHEMA " + schema + " CASCADE");
    await database.close();
  });

  async function call(method: "GET" | "POST", url: string, body?: Record<string, unknown>) {
    const res = await app.inject({ method, url: "/api/monitor/" + url, headers, ...(body ? { payload: { requestId: randomUUID(), ...body } } : {}) });
    return { status: res.statusCode, body: res.json() };
  }
  const tx = <T>(work: Parameters<typeof database.transaction<T>>[1]) => database.transaction(scope, work);
  const count = async (sql: string, values: unknown[]) => Number((await pool.query(sql, values)).rows[0].count);
  const poll = (collectorId: string, adapter?: SourceAdapter, db = database) => pollCollector(db, scope,
    { id: randomUUID(), payload: { collectorId } } as unknown as StoredJob, adapter ? { createAdapter: () => adapter } : {});
  const fixture = (capabilityId: string, records: unknown[]) => new FixtureSourceAdapter({
    sourceId: capabilityId, scope: { team: "b1" }, records, observedAt: new Date().toISOString(), freshnessSeconds: 3600,
  });
  async function capability(profile: unknown, extra: Record<string, unknown> = {}) {
    const res = await call("POST", "capabilities", {
      name: "src-" + randomUUID().slice(0, 8), objectType: "release", sourceType: "DATA_SOURCE",
      sourceRef: "fixture://b1", scope: { team: "b1" }, freshnessSeconds: 600, sourceProfile: profile, ...extra,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return String(res.body.id);
  }
  async function activeCollector(capabilityId: string, sampleEvents: unknown[], cadenceSeconds = 60, requestIds?: string[]) {
    return tx(async (t) => {
      const created = await createCollectorWithVersion(t, { name: "col-" + randomUUID(), sourceType: "DATA_SOURCE",
        content: { version: 1, cadenceSeconds, definition: { capabilityId, objectType: "release", sampleEvents, ...(requestIds ? { requestIds } : {}) } } });
      const id = String(created.id);
      await reviewCollectorVersion(t, { collectorId: id, version: 1, decision: "approve" });
      await setCollectorAction(t, { collectorId: id, expectedCurrentVersion: 1, action: "activate" });
      return id;
    });
  }
  const eventRows = (capabilityId: string) => count("SELECT count(*) FROM source_events WHERE source_id=$1", [capabilityId]);
  const sample = { sourceEventId: "evt-E", objectType: "release", objectRef: "r1", riskFlag: true };
  const push = (capabilityId: string) => call("POST", `sources/${capabilityId}/events`,
    { sourceEventId: "evt-E", objectType: "release", objectRef: "r1", payload: { riskFlag: true } });

  it("PA-09: one event through reliable push, query-only and unavailable sources", async () => {
    expect((await call("POST", "capabilities", { name: "bad", sourceType: "DATA_SOURCE", sourceProfile: { push: "x" } })).status).toBe(422);
    const reliable = await capability(RELIABLE);
    const queryOnly = await capability(QUERY_ONLY);
    const nothing = await capability(NOTHING);

    expect((await push(reliable)).status).toBe(202);
    const backfill = await poll(await activeCollector(reliable, [sample]));
    expect(backfill).toMatchObject({ status: "DONE", emitted: 0 });
    expect(await eventRows(reliable)).toBe(1);

    expect((await push(queryOnly)).body.error.code).toBe("SOURCE_PUSH_NOT_SUPPORTED");
    expect(await poll(await activeCollector(queryOnly, [sample]))).toMatchObject({ status: "DONE", emitted: 1 });

    expect((await push(nothing)).status).toBe(409);
    expect(await poll(await activeCollector(nothing, [sample]))).toMatchObject({ status: "UNKNOWN" });
    expect(await eventRows(nothing)).toBe(0);

    const items = (await call("GET", "capabilities")).body.items as Array<Record<string, any>>;
    const byId = (id: string) => items.find((item) => item.id === id)!;
    expect(byId(reliable).delivery).toMatchObject({ mode: "SUBSCRIBE", label: "可靠推送" });
    expect(byId(reliable).sourceProfile).toMatchObject({ identityScope: "只读服务账号", rateLimitPerHour: 600 });
    expect(byId(queryOnly).delivery).toMatchObject({ mode: "POLL", label: "只可查询" });
    expect(byId(nothing).delivery).toMatchObject({ mode: "UNAVAILABLE", label: "未启用" });
  });

  it("PA-10: proposes and keeps a strategy, reuses a running collector, pause stops polling across restart", async () => {
    const capabilityId = await capability(QUERY_ONLY, { scope: { description: "b1 订单" } });
    const created = await call("POST", "requests", {
      title: "订单失败", description: "持续监控订单失败", objectType: "release", scope: "b1 订单",
      timeWindow: { from: "2026-12-01T00:00:00Z", to: "2027-01-01T00:00:00Z" }, desiredLatency: "2 分钟",
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const requestId = String(created.body.id);
    const shared = await tx(async (t) => {
      const c = await createCollectorWithVersion(t, { name: "shared-" + randomUUID(), sourceType: "DATA_SOURCE",
        content: { version: 1, cadenceSeconds: 90, definition: { capabilityId, objectType: "release", sampleEvents: [sample] } } });
      await reviewCollectorVersion(t, { collectorId: String(c.id), version: 1, decision: "approve" });
      await setCollectorAction(t, { collectorId: String(c.id), expectedCurrentVersion: 1, action: "activate" });
      return String(c.id);
    });

    const proposal = (await call("GET", `requests/${requestId}/strategy`)).body;
    expect(proposal.strategy).toBeNull();
    expect(proposal.proposal).toMatchObject({ collectorId: shared, reused: true, plan: { mode: "POLL", cadenceSeconds: 90, pollsPerDay: 0, modelCallsPerDay: 0 } });

    const saved = await call("POST", `requests/${requestId}/strategy`, {});
    expect(saved.body).toMatchObject({ version: 1, chosenBy: "AUTO", unchanged: false });
    expect((await call("POST", `requests/${requestId}/strategy`, {})).body).toMatchObject({ version: 1, unchanged: true });
    const conflict = await call("POST", `requests/${requestId}/strategy`, { expectedVersion: 9, mode: "POLL" });
    expect(conflict.status).toBe(409);

    // Restart: a fresh app on a fresh pool still has the strategy.
    const pool2 = connect();
    const app2 = await createMonitorApp({ database: new MonitorDatabase(pool2), webRoot: "/nonexistent", config: config() });
    try {
      const reread = await app2.inject({ url: `/api/monitor/requests/${requestId}/strategy`, headers });
      expect(reread.json().strategy).toMatchObject({ version: 1, mode: "POLL", collectorId: shared, status: "ACTIVE" });
    } finally {
      await app2.close();
      await pool2.end().catch(() => undefined);
    }

    const paused = await call("POST", `requests/${requestId}/strategy/actions`, { expectedVersion: 1, action: "pause" });
    expect(paused.body).toMatchObject({ status: "PAUSED", version: 2 });
    const restarted = new MonitorDatabase(connect());
    try {
      expect(await poll(shared, undefined, restarted)).toMatchObject({ status: "SKIPPED" });
    } finally {
      await restarted.close();
    }
    const queued = () => count("SELECT count(*) FROM jobs WHERE aggregate_id=$1 AND kind='collector.poll' AND status='QUEUED'", [shared]);
    const before = await queued();
    const resumed = await call("POST", `requests/${requestId}/strategy/actions`, { expectedVersion: 2, action: "resume" });
    expect(resumed.body).toMatchObject({ status: "ACTIVE", version: 3 });
    expect(await queued()).toBe(before + 1);
    expect((await call("POST", `requests/${requestId}/strategy/actions`, { expectedVersion: 3, action: "cancel" })).body.status).toBe("CANCELLED");
    expect((await call("POST", `requests/${requestId}/strategy/actions`, { expectedVersion: 4, action: "resume" })).status).toBe(409);
  });

  it("retest F P1-11: a trial that failed after a clarification can be run again", async () => {
    const id = await tx(async (t) => String((await createMonitorRequest(t, { title: "补充后重试", description: "x", objectType: "release", scope: {}, status: "GAPS" })).id));
    const clarified = await call("POST", `requests/${id}/clarifications`, { answer: "只看 release 分支" });
    expect(clarified.status, JSON.stringify(clarified.body)).toBe(202);
    // That trial failed in the worker: the request stays TRIAGED with a FAILED trial.
    await pool.query("UPDATE operations SET status='FAILED' WHERE id=$1", [clarified.body.operationId]);
    await pool.query("UPDATE monitor_requests SET status='TRIAGED' WHERE id=$1", [id]);
    const retried = await call("POST", `requests/${id}/trials`, {});
    expect(retried.status, JSON.stringify(retried.body)).toBe(202);
    expect(await count("SELECT count(*) FROM jobs WHERE kind='request.trial' AND aggregate_id=$1", [id])).toBe(2);
  });

  it("retest G1 P1-12: pausing the request that reused a collector does not stop a monitor that runs on it directly", async () => {
    const { pollPausedByUser } = await import("../../monitor/collector-coverage.ts");
    const capabilityId = await capability(QUERY_ONLY);
    const collectorId = await activeCollector(capabilityId, [sample]);
    const [cv] = (await pool.query("SELECT id FROM collector_versions WHERE collector_id=$1", [collectorId])).rows;
    const request = await tx(async (t) => String((await createMonitorRequest(t, { title: "复用", description: "x", objectType: "release", scope: {} })).id));
    await pool.query(`INSERT INTO monitor_strategies (id,organization_id,project_id,request_id,capability_id,collector_id,reused_collector,mode,chosen_by,
      expected_latency_seconds,polls_per_day,reason,status,created_by,updated_by) VALUES ($1,$2,$3,$4,$5,$6,true,'POLL','AUTO',60,1,'r','PAUSED','u','u')`,
      [randomUUID(), scope.organizationId, scope.projectId, request, capabilityId, collectorId]);
    expect(await tx(t => pollPausedByUser(t, collectorId))).toBe(true);
    // A monitor made on the 监控 page runs on the same collector: it keeps the collector polling.
    const rule = await tx(t => createRuleWithVersion(t, { name: "direct-" + randomUUID().slice(0, 6),
      content: { version: 1, definition: { capabilityId, objectType: "release", checks: [{ id: "c", field: "riskFlag", operator: "equals", value: true, outcome: "RISK" }] } } }));
    await pool.query("UPDATE rules SET status='ACTIVE',running_collector_version_id=$2 WHERE id=$1", [rule.id, cv.id]);
    expect(await tx(t => pollPausedByUser(t, collectorId))).toBe(false);
  });

  it("PA-10: a request missing its scope asks only for that", async () => {
    const id = await tx(async (t) => String((await createMonitorRequest(t, { title: "x", description: "x", objectType: "release", scope: {} })).id));
    const proposal = (await call("GET", `requests/${id}/strategy`)).body.proposal;
    expect(proposal.missing).toEqual(["监控范围"]);
    expect(proposal.plan).toBeNull();
  });

  describe("PA-11 rule and collector combinations", () => {
    let capabilityId: string, collectorId: string, ruleId: string;
    const checks = (field: string) => [
      { id: "risk", field, operator: "equals", value: true, outcome: "RISK" },
      { id: "pass", field, operator: "equals", value: false, outcome: "PASS" },
    ];
    beforeAll(async () => {
      capabilityId = await capability(QUERY_ONLY);
      ({ collectorId, ruleId } = await tx(async (t) => {
        const collector = await createCollectorWithVersion(t, { name: "combo-col", sourceType: "DATA_SOURCE",
          content: { version: 1, cadenceSeconds: 60, definition: { capabilityId, objectType: "release",
            sampleEvents: [{ ...sample }, { ...sample, sourceEventId: "evt-F", riskFlag: false }] } } });
        await reviewCollectorVersion(t, { collectorId: String(collector.id), version: 1, decision: "approve" });
        const rule = await createRuleWithVersion(t, { name: "combo-rule", content: { version: 1, definition: { capabilityId, objectType: "release", checks: checks("riskFlag") } } });
        await reviewRuleVersion(t, { ruleId: String(rule.id), version: 1, decision: "approve" });
        return { collectorId: String(collector.id), ruleId: String(rule.id) };
      }));
    });
    const propose = (ruleVersion: number, collectorVersion: number, ttlMinutes?: number) => call("POST", `rules/${ruleId}/combinations`,
      { ruleVersion, collectorId, collectorVersion, ...(ttlMinutes ? { ttlMinutes } : {}) });
    const act = (id: string, version: number) => call("POST", `combinations/${id}/actions`, { expectedVersion: version, action: "activate" });
    const running = async () => (await pool.query(
      `SELECT r.running_version AS rule, c.running_version AS collector, r.status FROM rules r, collectors c WHERE r.id=$1 AND c.id=$2`,
      [ruleId, collectorId])).rows[0];

    it("activates v1, refuses an unapproved v2, survives an interrupted switch, expires, switches and rolls back", async () => {
      const first = await propose(1, 1);
      expect(first.status, JSON.stringify(first.body)).toBe(201);
      expect(first.body.precheck.every((item: { ok: boolean }) => item.ok), JSON.stringify(first.body.precheck)).toBe(true);
      expect((await act(first.body.id, 1)).body.status).toBe("ACTIVE");
      expect(await running()).toMatchObject({ rule: 1, collector: 1, status: "ACTIVE" });

      await tx(async (t) => {
        await createRuleVersion(t, { ruleId, expectedCurrentVersion: 1, content: { version: 2, severity: "HIGH",
          definition: { capabilityId, objectType: "release", checks: checks("riskFlag") } } });
        await reviewRuleVersion(t, { ruleId, version: 2, decision: "approve" });
        await createCollectorVersion(t, { collectorId, expectedCurrentVersion: 1, content: { version: 2, cadenceSeconds: 120,
          definition: { capabilityId, objectType: "release", sampleEvents: [{ ...sample }] } } });
      });
      const unapproved = await propose(2, 2);
      expect(unapproved.body.diff.map((change: { path: string }) => change.path)).toEqual(expect.arrayContaining(["/rule/severity", "/collector/cadenceSeconds"]));
      expect(unapproved.body.precheck.find((item: { id: string }) => item.id === "approval.collector").ok).toBe(false);
      const refused = await act(unapproved.body.id, 1);
      expect(refused.body.error.code).toBe("PRECHECK_FAILED");
      expect(await running()).toMatchObject({ rule: 1, collector: 1 });

      await tx((t) => reviewCollectorVersion(t, { collectorId, version: 2, decision: "approve" }));
      const candidate = await propose(2, 2);
      await expect(database.transaction(scope, (t) => activateCombination(t, candidate.body.id, {
        beforeCommit: async () => { throw new Error("process killed during switch"); },
      }))).rejects.toThrow("process killed");
      expect(await running()).toMatchObject({ rule: 1, collector: 1, status: "ACTIVE" });
      expect((await pool.query("SELECT status FROM monitor_config_combinations WHERE id=$1", [candidate.body.id])).rows[0].status).toBe("CANDIDATE");

      await pool.query("UPDATE monitor_config_combinations SET expires_at = now() - interval '1 second' WHERE id=$1", [candidate.body.id]);
      expect((await act(candidate.body.id, 1)).body.error.code).toBe("CANDIDATE_EXPIRED");

      const fresh = await propose(2, 2);
      expect((await act(fresh.body.id, 1)).body.status).toBe("ACTIVE");
      expect(await running()).toMatchObject({ rule: 2, collector: 2 });
      expect((await call("POST", `rules/${ruleId}/combinations/rollback`, {})).body.status).toBe("ACTIVE");
      expect(await running()).toMatchObject({ rule: 1, collector: 1 });
      const history = (await call("GET", `rules/${ruleId}/combinations`)).body.items.map((item: { status: string }) => item.status);
      expect(history).toEqual(expect.arrayContaining(["ACTIVE", "SUPERSEDED", "EXPIRED", "FAILED"]));
    });

    it("refuses to move a collector another running rule still uses, and replays an old event under its own rule version", async () => {
      const other = await tx(async (t) => {
        const rule = await createRuleWithVersion(t, { name: "other-rule", content: { version: 1, definition: { capabilityId, objectType: "release", checks: checks("riskFlag") } } });
        await reviewRuleVersion(t, { ruleId: String(rule.id), version: 1, decision: "approve" });
        const cv = await t.query<{ id: string }>("SELECT id FROM collector_versions WHERE collector_id=$1 AND version=1", [collectorId]);
        await setRuleAction(t, { ruleId: String(rule.id), expectedCurrentVersion: 1, action: "activate", collectorVersionId: cv.rows[0]!.id });
        return String(rule.id);
      });
      const blocked = await propose(2, 2);
      expect(blocked.body.precheck.find((item: { id: string }) => item.id === "shared_collector")).toMatchObject({ ok: false });
      expect(blocked.body.precheck.find((item: { id: string }) => item.id === "shared_collector").detail).toContain("other-rule");

      expect(await poll(collectorId)).toMatchObject({ status: "DONE" });
      const event = (await pool.query("SELECT id FROM source_events WHERE source_id=$1 AND source_event_id='evt-E'", [capabilityId])).rows[0].id;
      await pool.query("UPDATE rules SET status='PAUSED' WHERE id=$1", [other]);
      const fresh = await propose(2, 2);
      expect((await act(fresh.body.id, 1)).body.status).toBe("ACTIVE");
      const replay = (await call("GET", `source-events/${event}/replay`)).body;
      expect(replay.results.find((item: { ruleId: string }) => item.ruleId === ruleId)).toMatchObject({ ruleVersion: 1, outcome: "RISK" });
    });
  });

  it("PA-13: offline gaps are backfilled once or shown as missing; an older success never reads as current", async () => {
    const backfillable = await capability(QUERY_ONLY);
    const collectorId = await activeCollector(backfillable, []);
    const a = { sourceEventId: "a", objectType: "release", objectRef: "r", happenedAt: "2026-12-14T15:59:59Z", riskFlag: true };
    const b = { sourceEventId: "b", objectType: "release", objectRef: "r", happenedAt: "2026-12-14T16:00:01Z", riskFlag: false };
    const naive = { sourceEventId: "n", objectType: "release", objectRef: "r", happenedAt: "2026-12-14T23:59:59", riskFlag: false };
    expect(await poll(collectorId, fixture(backfillable, [a]))).toMatchObject({ emitted: 1 });
    // Laptop asleep for two hours: shift the last successful poll back.
    const sleep = () => pool.query("UPDATE audit_log SET occurred_at = occurred_at - interval '2 hours' WHERE object_id=$1 AND action='collector.poll'", [collectorId]);
    await sleep();
    expect(await poll(collectorId, fixture(backfillable, [b, a, naive]))).toMatchObject({ status: "DONE", emitted: 2 });
    let coverage = (await call("GET", `collectors/${collectorId}/coverage`)).body;
    expect(coverage.current).toBe("OK");
    expect(coverage.gaps).toHaveLength(1);
    expect(coverage.gaps[0]).toMatchObject({ status: "BACKFILLED", cause: "OFFLINE", backfilledEvents: 2 });
    expect(await poll(collectorId, fixture(backfillable, [b, a, naive]))).toMatchObject({ emitted: 0 });
    const naiveRow = (await pool.query("SELECT happened_at FROM source_events WHERE source_id=$1 AND source_event_id='n'", [backfillable])).rows[0];
    expect(naiveRow.happened_at).toBeNull();

    const failing: SourceAdapter = {
      verify: async () => ({ status: "READY", sourceId: backfillable, authorizedScope: {}, observedAt: null, freshnessSeconds: null, reason: null }),
      readPage: async () => { throw new SourceAdapterError("SOURCE_UNAVAILABLE", "down"); },
    };
    expect(await poll(collectorId, failing)).toMatchObject({ status: "UNKNOWN" });
    coverage = (await call("GET", `collectors/${collectorId}/coverage`)).body;
    expect(coverage).toMatchObject({ current: "UNKNOWN", lastAttemptOutcome: "FAILED" });
    expect(coverage.lastTrustedAt).not.toBeNull();

    // R8: the same id again with other content keeps the first version and does not stop the collector.
    const changed = { ...a, riskFlag: false };
    const c = { sourceEventId: "c", objectType: "release", objectRef: "r", happenedAt: "2026-12-14T16:30:00Z", riskFlag: true };
    expect(await poll(collectorId, fixture(backfillable, [changed, c]))).toMatchObject({ status: "DONE", emitted: 1 });
    expect((await pool.query("SELECT payload->>'riskFlag' AS flag FROM source_events WHERE source_id=$1 AND source_event_id='a'", [backfillable])).rows[0].flag).toBe("true");
    expect((await pool.query("SELECT details->>'conflictingRepeats' AS n FROM audit_log WHERE object_id=$1 AND action='collector.poll' ORDER BY occurred_at DESC LIMIT 1", [collectorId])).rows[0].n).toBe("1");

    const undeclared = await capability(null);
    const missingCollector = await activeCollector(undeclared, []);
    await poll(missingCollector, fixture(undeclared, [a]));
    await pool.query("UPDATE audit_log SET occurred_at = occurred_at - interval '2 hours' WHERE object_id=$1 AND action='collector.poll'", [missingCollector]);
    await poll(missingCollector, fixture(undeclared, [a, b]));
    const missing = (await call("GET", `collectors/${missingCollector}/coverage`)).body.gaps[0];
    expect(missing).toMatchObject({ status: "MISSING" });
    expect(missing.reason).toContain("未声明历史保留");
    expect(Date.parse(missing.gapEnd) - Date.parse(missing.gapStart)).toBeGreaterThan(7_000_000);
  });
});
