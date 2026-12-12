import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { evaluateSourceEvent } from "../worker.ts";
import { MonitorDatabase } from "./store/database.ts";
import { applyMigrations } from "./store/migrations.ts";
import {
  createRuleWithVersion,
  insertSourceEvent,
  reviewRuleVersion,
  setRuleAction,
  type StoreScope,
  type StoredJob,
} from "./store/index.ts";

interface Scenario {
  sourceEventId: string;
  expectedOutcome: "PASS" | "RISK" | "UNKNOWN";
  payload: Record<string, unknown>;
  expectedFields: Record<string, unknown>;
}

const scenarios: Scenario[] = [
  {
    sourceEventId: "release-commit-not-in-candidate",
    expectedOutcome: "RISK",
    payload: {
      release: { inScope: true },
      commit: { merged: true },
      candidate: { association: "release-42", included: false },
    },
    expectedFields: {
      "release.inScope": true,
      "commit.merged": true,
      "candidate.association": "release-42",
      "candidate.included": false,
    },
  },
  {
    sourceEventId: "release-commit-in-candidate",
    expectedOutcome: "PASS",
    payload: {
      release: { inScope: true },
      commit: { merged: true },
      candidate: { association: "release-42", included: true },
    },
    expectedFields: {
      "release.inScope": true,
      "commit.merged": true,
      "candidate.association": "release-42",
      "candidate.included": true,
    },
  },
  {
    sourceEventId: "release-commit-association-missing",
    expectedOutcome: "UNKNOWN",
    payload: {
      release: { inScope: true },
      commit: { merged: true },
      candidate: { included: false },
    },
    expectedFields: {
      "release.inScope": true,
      "commit.merged": true,
      "candidate.association": { missing: true },
      "candidate.included": false,
    },
  },
  {
    sourceEventId: "release-commit-association-ambiguous",
    expectedOutcome: "UNKNOWN",
    payload: {
      release: { inScope: true },
      commit: { merged: true },
      candidate: { association: { ambiguous: true }, included: false },
    },
    expectedFields: {
      "release.inScope": true,
      "commit.merged": true,
      "candidate.association": { missing: true, ambiguous: true },
      "candidate.included": false,
    },
  },
  {
    sourceEventId: "release-commit-out-of-scope",
    expectedOutcome: "PASS",
    payload: {
      release: { inScope: false },
      commit: { merged: true },
      candidate: { association: "release-42", included: false },
    },
    expectedFields: {
      "release.inScope": false,
    },
  },
  {
    sourceEventId: "release-commit-not-merged",
    expectedOutcome: "PASS",
    payload: {
      release: { inScope: true },
      commit: { merged: false },
      candidate: { association: "release-42", included: false },
    },
    expectedFields: {
      "release.inScope": true,
      "commit.merged": false,
    },
  },
];

const releaseRuleDefinition = {
  objectType: "release",
  checks: [
    {
      id: "merged-but-not-in-candidate",
      allOf: [
        { field: "release.inScope", operator: "equals", value: true },
        { field: "commit.merged", operator: "equals", value: true },
        { field: "candidate.association", operator: "equals", value: "release-42" },
        { field: "candidate.included", operator: "equals", value: false },
      ],
      outcome: "RISK",
      reason: "应发范围内已合并的提交未进入候选版本。",
    },
    {
      id: "included-in-candidate",
      allOf: [
        { field: "release.inScope", operator: "equals", value: true },
        { field: "commit.merged", operator: "equals", value: true },
        { field: "candidate.association", operator: "equals", value: "release-42" },
        { field: "candidate.included", operator: "equals", value: true },
      ],
      outcome: "PASS",
      reason: "已合并提交已进入候选版本。",
    },
  ],
  defaultOutcome: "PASS",
};

function isDisposableLoopbackUrl(value: string | undefined): value is string {
  if (!value) return false;
  try {
    const url = new URL(value);
    return ["127.0.0.1", "localhost", "::1", "[::1]"].includes(url.hostname) && url.port === "55432";
  } catch {
    return false;
  }
}

const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const hasDisposableDatabase = isDisposableLoopbackUrl(databaseUrl);

(hasDisposableDatabase ? describe : describe.skip)("release rule evaluation PostgreSQL integration", () => {
  const adminPool = new Pool({
    connectionString: databaseUrl,
    max: 2,
    application_name: "monitorbot-release-rule-test-admin",
  });
  const scope: StoreScope = {
    organizationId: randomUUID(),
    projectId: randomUUID(),
    userId: "release-rule-fixture-admin",
  };
  const sourceId = "synthetic-release-candidate";
  let pool: Pool;
  let database: MonitorDatabase;
  let ruleId: string;
  let ruleVersionId: string;

  beforeAll(async () => {
    const version = await adminPool.query<{ version: string }>(
      "SELECT current_setting('server_version_num') AS version",
    );
    expect(Number(version.rows[0]?.version)).toBeGreaterThanOrEqual(180000);
    const migrations = await applyMigrations(adminPool);
    expect(migrations.applied.length + migrations.alreadyApplied.length).toBeGreaterThan(0);
    await adminPool.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'monitorbot_release_rule_test_app') THEN
        CREATE ROLE monitorbot_release_rule_test_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE;
      END IF;
    END $$`);
    await adminPool.query("GRANT USAGE ON SCHEMA public TO monitorbot_release_rule_test_app");
    await adminPool.query(
      "GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO monitorbot_release_rule_test_app",
    );
    const scopedUrl = new URL(databaseUrl!);
    scopedUrl.searchParams.set("options", "-c role=monitorbot_release_rule_test_app");
    pool = new Pool({
      connectionString: scopedUrl.toString(),
      max: 4,
      application_name: "monitorbot-release-rule-tests",
    });
    database = new MonitorDatabase(pool);
    const role = await pool.query<{ current_user: string }>("SELECT current_user");
    expect(role.rows[0]?.current_user).toBe("monitorbot_release_rule_test_app");

    await database.transaction(scope, async (tx) => {
      await tx.query("INSERT INTO organizations (id, name, slug) VALUES ($1, $2, $3)", [
        scope.organizationId,
        "Synthetic release rule organization",
        `release-rule-${scope.organizationId}`,
      ]);
      await tx.query("INSERT INTO projects (id, organization_id, name) VALUES ($1, $2, $3)", [
        scope.projectId,
        scope.organizationId,
        "Synthetic release rule project",
      ]);
      await tx.query(
        "INSERT INTO project_memberships (organization_id, project_id, user_id, role) VALUES ($1, $2, $3, 'ADMIN')",
        [scope.organizationId, scope.projectId, scope.userId],
      );

      const rule = await createRuleWithVersion(tx, {
        name: "Synthetic release candidate rule",
        summary: "Only synthetic release evidence is evaluated by this fixture.",
        content: { version: 1, definition: releaseRuleDefinition, severity: "HIGH" },
      });
      ruleId = String(rule.id);
      const initialVersion = (rule.versions as Array<{ id: string }>)[0];
      if (!initialVersion) throw new Error("Expected the synthetic rule version to be created.");
      ruleVersionId = String(initialVersion.id);

      const approved = await reviewRuleVersion(tx, {
        ruleId,
        version: 1,
        decision: "approve",
        comment: "Approved synthetic release fixture.",
      });
      if (!approved) throw new Error("Could not approve the synthetic release rule.");
      const activated = await setRuleAction(tx, {
        ruleId,
        expectedCurrentVersion: 1,
        action: "activate",
      });
      if (!activated) throw new Error("Could not activate the synthetic release rule.");

      for (const scenario of scenarios) {
        await insertSourceEvent(tx, {
          sourceId,
          sourceEventId: scenario.sourceEventId,
          eventKey: `synthetic-release:${scenario.sourceEventId}`,
          objectRef: `fixture-${scenario.sourceEventId}`,
          payload: scenario.payload,
        });
      }
    });
  });

  afterAll(async () => {
    if (database) await database.close();
    await adminPool.end();
  });

  it("persists release verdicts, evidence fields, and their approved rule version", async () => {
    for (const scenario of scenarios) {
      const sourceEvent = await database.transaction(scope, async (tx) => {
        const result = await tx.query<{ id: string }>(
          "SELECT id FROM source_events WHERE source_id = $1 AND source_event_id = $2",
          [sourceId, scenario.sourceEventId],
        );
        return result.rows[0];
      });
      if (!sourceEvent) throw new Error(`Missing synthetic source event ${scenario.sourceEventId}.`);

      const result = await evaluateSourceEvent(database, scope, {
        id: randomUUID(),
        payload: {
          sourceEventId: sourceEvent.id,
          objectType: "release",
          objectRef: `fixture-${scenario.sourceEventId}`,
        },
      } as unknown as StoredJob);
      expect(result).toMatchObject({
        status: "DONE",
        results: [{ outcome: scenario.expectedOutcome }],
      });
    }

    const persisted = await database.transaction(scope, async (tx) => {
      const result = await tx.query<{
        sourceEventId: string;
        eventId: string;
        eventRuleVersionId: string;
        verdictId: string;
        outcome: "PASS" | "RISK" | "UNKNOWN";
        verdictRuleVersionId: string;
        verdictEvidenceIds: string[];
        evidenceId: string;
        evidenceEventId: string;
        evidenceVerdictId: string;
        evidenceSourceId: string;
        evidenceSourceRef: string;
        evidenceContent: { adapter?: unknown; schemaVersion?: unknown; fields?: Record<string, unknown> };
        ruleId: string;
        ruleVersion: number;
        ruleReviewStatus: string;
      }>(
        `SELECT source.source_event_id AS "sourceEventId",
                event_row.id AS "eventId", event_row.rule_version_id AS "eventRuleVersionId",
                verdict_row.id AS "verdictId", verdict_row.outcome,
                verdict_row.rule_version_id AS "verdictRuleVersionId",
                verdict_row.evidence_ids AS "verdictEvidenceIds",
                evidence_row.id AS "evidenceId", evidence_row.event_id AS "evidenceEventId",
                evidence_row.verdict_id AS "evidenceVerdictId", evidence_row.source_id AS "evidenceSourceId",
                evidence_row.source_ref AS "evidenceSourceRef", evidence_row.content AS "evidenceContent",
                version_row.rule_id AS "ruleId", version_row.version AS "ruleVersion",
                version_row.review_status AS "ruleReviewStatus"
           FROM source_events AS source
           JOIN monitor_events AS event_row
             ON event_row.organization_id = source.organization_id
            AND event_row.project_id = source.project_id
            AND event_row.source_event_id = source.id
           JOIN verdicts AS verdict_row
             ON verdict_row.organization_id = event_row.organization_id
            AND verdict_row.project_id = event_row.project_id
            AND verdict_row.event_id = event_row.id
           JOIN evidence AS evidence_row
             ON evidence_row.organization_id = verdict_row.organization_id
            AND evidence_row.project_id = verdict_row.project_id
            AND evidence_row.event_id = verdict_row.event_id
            AND evidence_row.verdict_id = verdict_row.id
           JOIN rule_versions AS version_row
             ON version_row.organization_id = verdict_row.organization_id
            AND version_row.project_id = verdict_row.project_id
            AND version_row.id = verdict_row.rule_version_id
          WHERE source.organization_id = $1 AND source.project_id = $2
            AND source.source_id = $3 AND source.source_event_id = ANY($4::text[])
          ORDER BY source.source_event_id`,
        [scope.organizationId, scope.projectId, sourceId, scenarios.map((scenario) => scenario.sourceEventId)],
      );
      return result.rows;
    });

    expect(persisted).toHaveLength(scenarios.length);
    for (const scenario of scenarios) {
      const row = persisted.find((item) => item.sourceEventId === scenario.sourceEventId);
      expect(row).toBeDefined();
      expect(row).toMatchObject({
        outcome: scenario.expectedOutcome,
        eventRuleVersionId: ruleVersionId,
        verdictRuleVersionId: ruleVersionId,
        ruleId,
        ruleVersion: 1,
        ruleReviewStatus: "APPROVED",
        evidenceSourceId: sourceId,
        evidenceSourceRef: scenario.sourceEventId,
      });
      expect(row?.evidenceEventId).toBe(row?.eventId);
      expect(row?.evidenceVerdictId).toBe(row?.verdictId);
      expect(row?.verdictEvidenceIds).toContain(row?.evidenceId);
      expect(row?.evidenceContent).toMatchObject({
        adapter: "fixture-source",
        schemaVersion: 1,
        fields: scenario.expectedFields,
      });
      expect(row?.evidenceContent.fields).toEqual(scenario.expectedFields);
    }
  });
});
