import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { evaluateSourceEvent, pollCollector } from "../worker.ts";
import { FixtureSourceAdapter } from "./adapters/source/fixture.ts";
import { isDisposableTestDatabaseUrl } from "./test-database.ts";
import {
  MonitorDatabase, applyMigrations, createCollectorVersion, createCollectorWithVersion,
  createRuleVersion, createRuleWithVersion, listRules, listCollectors, reviewCollectorVersion,
  reviewRuleVersion, setCollectorAction, setRuleAction, upsertCapability, type StoredJob,
} from "./store/index.ts";

const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL ?? process.env.DATABASE_URL;

describe.skipIf(!isDisposableTestDatabaseUrl(databaseUrl))("T06 runtime cutover", () => {
  const pool = new Pool({ connectionString: databaseUrl, max: 3 });
  const db = new MonitorDatabase(pool);
  const scope = { organizationId: randomUUID(), projectId: randomUUID(), userId: "runtime-fixture" };
  const capabilityId = randomUUID(), collectorId = randomUUID(), ruleId = randomUUID();
  const binding = { capabilityId, objectType: "release" };
  const collector = (version: number) => ({ version, definition: binding, cadenceSeconds: 60 });
  const rule = (version: number) => ({ version, definition: {
    ...binding, checks: [{ id: "flag", field: "riskFlag", operator: "equals", value: true, outcome: "RISK" }],
  } });

  beforeAll(async () => {
    await applyMigrations(pool);
    await db.transaction(scope, async tx => {
      await tx.query("INSERT INTO organizations (id, name, slug) VALUES ($1, 'Runtime fixture', $2)",
        [scope.organizationId, scope.organizationId]);
      await tx.query("INSERT INTO projects (id, organization_id, name) VALUES ($1,$2,'Cutover')",
        [scope.projectId, scope.organizationId]);
      await upsertCapability(tx, { id: capabilityId, name: "Release", sourceType: "DATA_SOURCE",
        sourceRef: "fixture://runtime", status: "ACTIVE", freshnessSeconds: 300, objectType: "release" });
      await createCollectorWithVersion(tx, { id: collectorId, name: "Collector", sourceType: "DATA_SOURCE", content: collector(1) });
      await createRuleWithVersion(tx, { id: ruleId, name: "Rule", content: rule(1) });
      await reviewCollectorVersion(tx, { collectorId, version: 1, decision: "approve" });
      await reviewRuleVersion(tx, { ruleId, version: 1, decision: "approve" });
    });
  });
  afterAll(() => db.close());

  async function cutover(version: number, expected: number, stale = false) {
    await db.transaction(scope, async tx => {
      const action = expected === version ? "activate" : "rollback";
      const cv = await tx.query<{id:string}>(
        "SELECT id FROM collector_versions WHERE organization_id=$1 AND project_id=$2 AND collector_id=$3 AND version=$4",
        [scope.organizationId, scope.projectId, collectorId, version]);
      const activated = await setCollectorAction(tx, { collectorId, action, targetVersion: version, expectedCurrentVersion: expected });
      if (!activated) throw new Error("Collector changed during activation");
      const result = await setRuleAction(tx, {
        ruleId, action, targetVersion: version, expectedCurrentVersion: stale ? expected - 1 : expected,
        collectorVersionId: cv.rows[0]!.id,
      });
      if (!result) throw new Error("Rule changed during activation");
    });
  }

  async function deliver(ref: string) {
    const result = await pollCollector(db, scope, { payload: { collectorId } } as unknown as StoredJob, {
      createAdapter: options => new FixtureSourceAdapter({ ...options, records: [
        { sourceEventId: ref, objectType: "release", objectRef: ref, riskFlag: true },
      ] }),
    });
    expect(result).toMatchObject({ status: "DONE", emitted: 1 });
    const job = await db.transaction(scope, async tx => (await tx.query<StoredJob>(
      "SELECT * FROM jobs WHERE organization_id=$1 AND project_id=$2 AND kind='source.event.evaluate' AND payload->>'objectRef'=$3",
      [scope.organizationId, scope.projectId, ref],
    )).rows[0]!);
    expect(await evaluateSourceEvent(db, scope, job)).toMatchObject({ status: "DONE", results: [{ outcome: "RISK" }] });
    return job;
  }

  it("freezes each event at ingestion, rolls back failed paired writes and switches only when enabled", async () => {
    expect(await pollCollector(db, scope, { payload: { collectorId } } as unknown as StoredJob)).toMatchObject({status: "SKIPPED"});
    await cutover(1, 1);
    await db.transaction(scope, async tx => {
      await createCollectorVersion(tx, { collectorId, expectedCurrentVersion: 1, content: collector(2) });
      await createRuleVersion(tx, { ruleId, expectedCurrentVersion: 1, content: rule(2) });
    });
    const approvals = await Promise.all([1, 2].map(() => db.transaction(scope, tx =>
      reviewRuleVersion(tx, { ruleId, version: 2, decision: "approve" }))));
    expect(approvals.filter(Boolean)).toHaveLength(1);
    const first = await deliver("1-approved-rule");
    await db.transaction(scope, tx => reviewCollectorVersion(tx, { collectorId, version: 2, decision: "approve" }));
    await expect(cutover(2, 2, true)).rejects.toThrow("Rule changed during activation");
    await deliver("2-stale-cutover");
    await cutover(2, 2);
    await deliver("3-success");
    expect(await evaluateSourceEvent(db, scope, first)).toMatchObject({ status: "GAPS" });
    expect(await pollCollector(db, scope, { payload: { collectorId, collectorVersion: 1 } } as unknown as StoredJob))
      .toMatchObject({ status: "SKIPPED" });
    const snapshots = await db.transaction(scope, async tx => (await tx.query(
      `SELECT e.object_ref, rv.version AS rule, cv.version AS collector, s.collector_version_id = cv.id AS exact
         FROM monitor_events e
         JOIN rule_versions rv ON rv.id=e.rule_version_id
         JOIN collector_versions cv ON cv.id=e.collector_version_id
         JOIN source_events s ON s.id=e.source_event_id
        WHERE e.organization_id=$1 AND e.project_id=$2 ORDER BY e.object_ref`,
      [scope.organizationId, scope.projectId],
    )).rows);
    expect(snapshots).toEqual([
      { object_ref: "1-approved-rule", rule: 1, collector: 1, exact: true },
      { object_ref: "2-stale-cutover", rule: 1, collector: 1, exact: true },
      { object_ref: "3-success", rule: 2, collector: 2, exact: true },
    ]);
    await db.transaction(scope, async tx => {
      await setCollectorAction(tx, { collectorId, expectedCurrentVersion: 2, action: "pause" });
      await setRuleAction(tx, { ruleId, expectedCurrentVersion: 2, action: "pause" });
      expect(await listRules(tx, { activeCapability: binding })).toEqual([]);
    });
    await cutover(1, 2);
    await db.transaction(scope, async tx => {
      for (const entity of [(await listRules(tx))[0], (await listCollectors(tx))[0]]) {
        expect(entity).toMatchObject({ status: "ACTIVE", currentVersion: 2, approvedVersion: 2, runningVersion: 1 });
      }
    });
  });
});
