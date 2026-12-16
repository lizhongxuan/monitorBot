import { isDisposableTestDatabaseUrl } from "./test-database.ts";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  deliverNotification,
  evaluateSourceEvent,
  parseBotVerdict,
  writeBotVerdicts,
  type BotJudgmentPlan,
} from "../worker.ts";
import { MonitorDatabase } from "./store/database.ts";
import { applyMigrations } from "./store/migrations.ts";
import {
  createRuleWithVersion,
  insertSourceEvent,
  reviewRuleVersion,
  setRuleAction,
  upsertCapability,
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

async function deliverRecoveryNotification(
  database: MonitorDatabase,
  scope: StoreScope,
  notificationId: string,
): Promise<Record<string, unknown>> {
  const job = await database.transaction(scope, async (tx) => {
    const result = await tx.query<{ id: string; payload: Record<string, unknown> }>(
      `SELECT id, payload FROM jobs
        WHERE organization_id = $1 AND project_id = $2
          AND kind = 'notification.deliver' AND aggregate_id = $3
        ORDER BY created_at DESC LIMIT 1`,
      [scope.organizationId, scope.projectId, notificationId],
    );
    return result.rows[0];
  });
  if (!job) throw new Error("Recovery notification delivery job was not enqueued.");
  return deliverNotification(database, scope, job as unknown as StoredJob);
}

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

const invoiceRuleDefinition = {
  objectType: "invoice",
  checks: [
    {
      id: "invoice-overdue",
      field: "invoice.status",
      operator: "equals",
      value: "overdue",
      outcome: "RISK",
      reason: "发票已逾期且尚未付款。",
    },
    {
      id: "invoice-paid",
      field: "invoice.status",
      operator: "equals",
      value: "paid",
      outcome: "PASS",
      reason: "发票已付款。",
    },
  ],
  defaultOutcome: "UNKNOWN",
};

const invoiceScenarios: Scenario[] = [
  {
    sourceEventId: "invoice-overdue",
    expectedOutcome: "RISK",
    payload: { invoice: { status: "overdue", number: "INV-1001" } },
    expectedFields: { "invoice.status": "overdue" },
  },
  {
    sourceEventId: "invoice-paid",
    expectedOutcome: "PASS",
    payload: { invoice: { status: "paid", number: "INV-1002" } },
    expectedFields: { "invoice.status": "paid" },
  },
  {
    sourceEventId: "invoice-status-missing",
    expectedOutcome: "UNKNOWN",
    payload: { invoice: { number: "INV-1003" } },
    expectedFields: { "invoice.status": { missing: true } },
  },
];

const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const hasDisposableDatabase = isDisposableTestDatabaseUrl(databaseUrl);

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
  const sourceId = randomUUID();
  const otherReleaseSourceId = randomUUID();
  const invoiceSourceId = randomUUID();
  let pool: Pool;
  let database: MonitorDatabase;
  let ruleId: string;
  let ruleVersionId: string;
  let invoiceRuleId: string;
  let invoiceRuleVersionId: string;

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
      await upsertCapability(tx, {
        id: sourceId,
        name: "Synthetic release source",
        objectType: "release",
        sourceType: "DATA_SOURCE",
        sourceRef: "fixture://release-source",
        freshnessSeconds: 3_600,
      });
      await upsertCapability(tx, {
        id: otherReleaseSourceId,
        name: "Different synthetic release source",
        objectType: "release",
        sourceType: "DATA_SOURCE",
        sourceRef: "fixture://other-release-source",
        freshnessSeconds: 3_600,
      });
      await upsertCapability(tx, {
        id: invoiceSourceId,
        name: "Synthetic invoice source",
        objectType: "invoice",
        sourceType: "DATA_SOURCE",
        sourceRef: "fixture://invoice-source",
        freshnessSeconds: 3_600,
      });

      const rule = await createRuleWithVersion(tx, {
        name: "Synthetic release candidate rule",
        summary: "Only synthetic release evidence is evaluated by this fixture.",
        content: { version: 1, definition: { ...releaseRuleDefinition, capabilityId: sourceId }, severity: "HIGH" },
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

      const otherReleaseRule = await createRuleWithVersion(tx, {
        name: "Other capability release rule",
        summary: "A same-object-type rule must not evaluate another capability's events.",
        content: { version: 1, definition: { ...releaseRuleDefinition, capabilityId: otherReleaseSourceId }, severity: "HIGH" },
      });
      const otherReleaseApproved = await reviewRuleVersion(tx, {
        ruleId: String(otherReleaseRule.id),
        version: 1,
        decision: "approve",
        comment: "Approved cross-capability isolation fixture.",
      });
      if (!otherReleaseApproved) throw new Error("Could not approve the cross-capability fixture rule.");
      const otherReleaseActivated = await setRuleAction(tx, {
        ruleId: String(otherReleaseRule.id),
        expectedCurrentVersion: 1,
        action: "activate",
      });
      if (!otherReleaseActivated) throw new Error("Could not activate the cross-capability fixture rule.");

      const invoiceRule = await createRuleWithVersion(tx, {
        name: "Synthetic invoice payment rule",
        summary: "Second synthetic domain for shared event/evidence contract replay.",
        content: { version: 1, definition: { ...invoiceRuleDefinition, capabilityId: invoiceSourceId }, severity: "HIGH" },
      });
      invoiceRuleId = String(invoiceRule.id);
      const initialInvoiceVersion = (invoiceRule.versions as Array<{ id: string }>)[0];
      if (!initialInvoiceVersion) throw new Error("Expected the synthetic invoice rule version to be created.");
      invoiceRuleVersionId = String(initialInvoiceVersion.id);
      const invoiceApproved = await reviewRuleVersion(tx, {
        ruleId: invoiceRuleId,
        version: 1,
        decision: "approve",
        comment: "Approved synthetic invoice fixture.",
      });
      if (!invoiceApproved) throw new Error("Could not approve the synthetic invoice rule.");
      const invoiceActivated = await setRuleAction(tx, {
        ruleId: invoiceRuleId,
        expectedCurrentVersion: 1,
        action: "activate",
      });
      if (!invoiceActivated) throw new Error("Could not activate the synthetic invoice rule.");

      for (const scenario of scenarios) {
        await insertSourceEvent(tx, {
          sourceId,
          sourceEventId: scenario.sourceEventId,
          eventKey: `synthetic-release:${scenario.sourceEventId}`,
          objectRef: `fixture-${scenario.sourceEventId}`,
          payload: scenario.payload,
        });
      }
      for (const scenario of invoiceScenarios) {
        await insertSourceEvent(tx, {
          sourceId: invoiceSourceId,
          sourceEventId: scenario.sourceEventId,
          eventKey: `synthetic-invoice:${scenario.sourceEventId}`,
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
        evidenceCapturedAt: Date | string;
        evidenceStaleAt: Date | string | null;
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
                evidence_row.source_ref AS "evidenceSourceRef",
                evidence_row.captured_at AS "evidenceCapturedAt", evidence_row.stale_at AS "evidenceStaleAt",
                evidence_row.content AS "evidenceContent",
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
      expect(row?.evidenceStaleAt).not.toBeNull();
      expect(new Date(row!.evidenceStaleAt!).getTime() - new Date(row!.evidenceCapturedAt).getTime()).toBe(3_600_000);
      expect(row?.evidenceContent).toMatchObject({
        adapter: "fixture-source",
        schemaVersion: 1,
        fields: scenario.expectedFields,
      });
      expect(row?.evidenceContent.fields).toEqual(scenario.expectedFields);
    }
  });

  it("does not evaluate an event with another capability's same-object-type rule", async () => {
    const sourceEventId = `release-cross-capability-${randomUUID()}`;
    const sourceEvent = await database.transaction(scope, async (tx) => insertSourceEvent(tx, {
      sourceId,
      sourceEventId,
      eventKey: `synthetic-release:${sourceEventId}`,
      objectRef: "fixture-release-cross-capability",
      payload: {
        release: { inScope: true },
        commit: { merged: true },
        candidate: { association: "release-42", included: false },
      },
    }));
    const result = await evaluateSourceEvent(database, scope, {
      id: randomUUID(),
      payload: { sourceEventId: sourceEvent.id, objectType: "release", objectRef: "fixture-release-cross-capability" },
    } as unknown as StoredJob);
    expect(result.status).toBe("DONE");
    expect(result.results).toHaveLength(1);
    const persisted = await database.transaction(scope, async (tx) => tx.query<{ count: number; ruleVersionIds: string[] }>(
      `SELECT count(DISTINCT event_row.id)::integer AS count,
              array_agg(DISTINCT event_row.rule_version_id::text) AS "ruleVersionIds"
         FROM monitor_events event_row
         JOIN source_events source_row
           ON source_row.organization_id = event_row.organization_id
          AND source_row.project_id = event_row.project_id AND source_row.id = event_row.source_event_id
        WHERE source_row.source_id = $1 AND source_row.source_event_id = $2`,
      [sourceId, sourceEventId],
    ));
    expect(persisted.rows[0]).toMatchObject({ count: 1, ruleVersionIds: [ruleVersionId] });
  });

  it("reuses the approved event and evidence contract for a second synthetic business domain", async () => {
    for (const scenario of invoiceScenarios) {
      const sourceEvent = await database.transaction(scope, async (tx) => {
        const result = await tx.query<{ id: string }>(
          "SELECT id FROM source_events WHERE source_id = $1 AND source_event_id = $2",
          [invoiceSourceId, scenario.sourceEventId],
        );
        return result.rows[0];
      });
      if (!sourceEvent) throw new Error(`Missing synthetic invoice event ${scenario.sourceEventId}.`);

      const result = await evaluateSourceEvent(database, scope, {
        id: randomUUID(),
        payload: {
          sourceEventId: sourceEvent.id,
          objectType: "invoice",
          objectRef: `fixture-${scenario.sourceEventId}`,
        },
      } as unknown as StoredJob);
      expect(result).toMatchObject({ status: "DONE", results: [{ outcome: scenario.expectedOutcome }] });
    }

    const persisted = await database.transaction(scope, async (tx) => {
      const result = await tx.query<{
        sourceEventId: string;
        objectType: string;
        outcome: string;
        eventRuleVersionId: string;
        verdictRuleVersionId: string;
        verdictEvidenceIds: string[];
        evidenceId: string;
        evidenceEventId: string;
        evidenceVerdictId: string;
        evidenceContent: { adapter?: unknown; schemaVersion?: unknown; fields?: Record<string, unknown> };
        ticketId: string | null;
        ruleId: string;
        ruleReviewStatus: string;
      }>(
        `SELECT source.source_event_id AS "sourceEventId", event_row.object_type AS "objectType",
                verdict_row.outcome, event_row.rule_version_id AS "eventRuleVersionId",
                verdict_row.rule_version_id AS "verdictRuleVersionId", verdict_row.evidence_ids AS "verdictEvidenceIds",
                evidence_row.id AS "evidenceId", evidence_row.event_id AS "evidenceEventId",
                evidence_row.verdict_id AS "evidenceVerdictId", evidence_row.content AS "evidenceContent",
                ticket_row.id AS "ticketId", version_row.rule_id AS "ruleId",
                version_row.review_status AS "ruleReviewStatus"
           FROM source_events AS source
           JOIN monitor_events AS event_row
             ON event_row.organization_id = source.organization_id
            AND event_row.project_id = source.project_id AND event_row.source_event_id = source.id
           JOIN verdicts AS verdict_row
             ON verdict_row.organization_id = event_row.organization_id
            AND verdict_row.project_id = event_row.project_id AND verdict_row.event_id = event_row.id
           JOIN evidence AS evidence_row
             ON evidence_row.organization_id = verdict_row.organization_id
            AND evidence_row.project_id = verdict_row.project_id AND evidence_row.event_id = verdict_row.event_id
            AND evidence_row.verdict_id = verdict_row.id
           JOIN rule_versions AS version_row
             ON version_row.organization_id = verdict_row.organization_id
            AND version_row.project_id = verdict_row.project_id AND version_row.id = verdict_row.rule_version_id
           LEFT JOIN tickets AS ticket_row
             ON ticket_row.organization_id = event_row.organization_id
            AND ticket_row.project_id = event_row.project_id AND ticket_row.event_id = event_row.id
          WHERE source.organization_id = $1 AND source.project_id = $2
            AND source.source_id = $3 AND source.source_event_id = ANY($4::text[])
          ORDER BY source.source_event_id`,
        [scope.organizationId, scope.projectId, invoiceSourceId, invoiceScenarios.map((scenario) => scenario.sourceEventId)],
      );
      return result.rows;
    });

    expect(persisted).toHaveLength(invoiceScenarios.length);
    for (const scenario of invoiceScenarios) {
      const row = persisted.find((item) => item.sourceEventId === scenario.sourceEventId);
      expect(row).toMatchObject({
        objectType: "invoice",
        outcome: scenario.expectedOutcome,
        eventRuleVersionId: invoiceRuleVersionId,
        verdictRuleVersionId: invoiceRuleVersionId,
        ruleId: invoiceRuleId,
        ruleReviewStatus: "APPROVED",
        evidenceContent: {
          adapter: "fixture-source",
          schemaVersion: 1,
          fields: scenario.expectedFields,
        },
      });
      expect(row?.evidenceEventId).toBeDefined();
      expect(row?.evidenceVerdictId).toBeDefined();
      expect(row?.verdictEvidenceIds).toContain(row?.evidenceId);
      expect(Boolean(row?.ticketId)).toBe(scenario.expectedOutcome !== "PASS");
    }
  });

  it("keeps an apparently passing Bot result UNKNOWN when its evidence has expired", async () => {
    const source = await database.transaction(scope, (tx) => insertSourceEvent(tx, {
      sourceId,
      sourceEventId: "t09-expired-evidence-pass",
      eventKey: "t09-expired-evidence-pass",
      objectRef: "release-t09-expired-evidence",
      payload: {
        objectType: "release",
        release: { inScope: true },
        commit: { merged: true },
        candidate: { association: "release-42", included: true },
      },
      happenedAt: new Date(),
    }));
    const evaluation = await evaluateSourceEvent(database, scope, {
      id: randomUUID(),
      payload: { sourceEventId: source.id, objectType: "release", objectRef: "release-t09-expired-evidence" },
    } as unknown as StoredJob);
    expect(evaluation).toMatchObject({ status: "DONE", results: [{ outcome: "PASS" }] });

    const targetRow = await database.transaction(scope, async (tx) => {
      const result = await tx.query<{
        eventId: string;
        evidenceId: string;
        sourceId: string;
        sourceEventId: string;
        sourceObjectRef: string;
        objectType: string;
        objectRef: string;
        receivedAt: Date | string;
        evidenceContent: { ruleVersionId?: string; fields?: Record<string, unknown> };
      }>(
        `SELECT event_row.id AS "eventId", evidence_row.id AS "evidenceId",
                source_row.source_id AS "sourceId", source_row.id AS "sourceEventId",
                source_row.object_ref AS "sourceObjectRef", event_row.object_type AS "objectType",
                event_row.object_ref AS "objectRef", source_row.received_at AS "receivedAt",
                evidence_row.content AS "evidenceContent"
           FROM source_events AS source_row
           JOIN monitor_events AS event_row
             ON event_row.organization_id = source_row.organization_id
            AND event_row.project_id = source_row.project_id AND event_row.source_event_id = source_row.id
           JOIN evidence AS evidence_row
             ON evidence_row.organization_id = event_row.organization_id
            AND evidence_row.project_id = event_row.project_id AND evidence_row.event_id = event_row.id
          WHERE source_row.organization_id = $1 AND source_row.project_id = $2
            AND source_row.id = $3 AND event_row.rule_version_id = $4`,
        [scope.organizationId, scope.projectId, source.id, ruleVersionId],
      );
      const row = result.rows[0];
      if (!row) throw new Error("Expired evidence fixture was not persisted.");
      await tx.query("UPDATE evidence SET stale_at = now() - interval '1 second' WHERE organization_id = $1 AND project_id = $2 AND id = $3",
        [scope.organizationId, scope.projectId, row.evidenceId]);
      return row;
    });

    const checkId = "synthetic-approved-pass-check";
    const plan: BotJudgmentPlan = {
      sourceEventId: targetRow.sourceEventId,
      sourceId: targetRow.sourceId,
      objectType: targetRow.objectType,
      objectRef: targetRow.objectRef,
      happenedAt: null,
      receivedAt: targetRow.receivedAt instanceof Date ? targetRow.receivedAt.toISOString() : new Date(targetRow.receivedAt).toISOString(),
      targets: [{
        eventId: targetRow.eventId,
        ruleId,
        ruleVersionId,
        ruleVersion: 1,
        severity: "HIGH",
        evidenceId: targetRow.evidenceId,
        evidence: { fields: targetRow.evidenceContent.fields ?? {} },
        checks: [{
          checkId,
          field: "candidate.included",
          operator: "equals",
          actualPresent: true,
          actualValue: true,
          expected: true,
          expectedOutcome: "PASS",
        }],
        forcedUnknown: [],
        deterministicOutcome: "PASS",
        deterministicReason: "Synthetic rule says the candidate includes the change.",
      }],
    };
    expect(targetRow.evidenceContent.ruleVersionId).toBe(ruleVersionId);
    const parsed = parseBotVerdict(JSON.stringify({
      kind: "verdict",
      items: [{ checkId, status: "PASS", reason: "The change is included.", evidenceIds: [targetRow.evidenceId] }],
    }), plan);
    expect(parsed).not.toBeNull();

    const results = await database.transaction(scope, (tx) => writeBotVerdicts(
      tx, scope, plan, parsed, "synthetic-test-bot", "1",
    ));
    expect(results).toEqual([{ eventId: targetRow.eventId, outcome: "UNKNOWN" }]);
    const persisted = await database.transaction(scope, async (tx) => {
      const result = await tx.query<{
        eventStatus: string;
        verdictOutcome: string;
        verdictEvidenceIds: string[];
        reason: string;
        ticketStatus: string;
      }>(
        `SELECT event_row.status AS "eventStatus", verdict_row.outcome AS "verdictOutcome",
                verdict_row.evidence_ids AS "verdictEvidenceIds", verdict_row.reason,
                ticket_row.status AS "ticketStatus"
           FROM monitor_events AS event_row
           JOIN verdicts AS verdict_row
             ON verdict_row.organization_id = event_row.organization_id
            AND verdict_row.project_id = event_row.project_id AND verdict_row.event_id = event_row.id
           JOIN tickets AS ticket_row
             ON ticket_row.organization_id = event_row.organization_id
            AND ticket_row.project_id = event_row.project_id AND ticket_row.event_id = event_row.id
          WHERE event_row.organization_id = $1 AND event_row.project_id = $2 AND event_row.id = $3
          ORDER BY verdict_row.created_at DESC LIMIT 1`,
        [scope.organizationId, scope.projectId, targetRow.eventId],
      );
      return result.rows[0];
    });
    expect(persisted).toMatchObject({ eventStatus: "OPEN", verdictOutcome: "UNKNOWN", verdictEvidenceIds: [], ticketStatus: "OPEN" });
    expect(persisted?.reason).toContain("已过期");
  });

  it("retains a confirmed risk when another check is UNKNOWN", async () => {
    const objectRef = "release-t09-risk-and-unknown";
    const source = await database.transaction(scope, (tx) => insertSourceEvent(tx, {
      sourceId,
      sourceEventId: "t09-risk-and-unknown",
      eventKey: "t09-risk-and-unknown",
      objectRef,
      payload: {
        objectType: "release",
        release: { inScope: true },
        commit: { merged: true },
        candidate: { association: "release-42", included: false },
      },
      happenedAt: new Date(),
    }));
    await evaluateSourceEvent(database, scope, {
      id: randomUUID(),
      payload: { sourceEventId: source.id, objectType: "release", objectRef },
    } as unknown as StoredJob);
    const row = await database.transaction(scope, async (tx) => {
      const result = await tx.query<{
        eventId: string;
        evidenceId: string;
        sourceId: string;
        sourceEventId: string;
        receivedAt: Date | string;
      }>(
        `SELECT event_row.id AS "eventId", evidence_row.id AS "evidenceId",
                source_row.source_id AS "sourceId", source_row.id AS "sourceEventId",
                source_row.received_at AS "receivedAt"
           FROM source_events source_row
           JOIN monitor_events event_row
             ON event_row.organization_id = source_row.organization_id
            AND event_row.project_id = source_row.project_id AND event_row.source_event_id = source_row.id
           JOIN evidence evidence_row
             ON evidence_row.organization_id = event_row.organization_id
            AND evidence_row.project_id = event_row.project_id AND evidence_row.event_id = event_row.id
          WHERE source_row.organization_id = $1 AND source_row.project_id = $2
            AND source_row.id = $3 AND event_row.rule_version_id = $4`,
        [scope.organizationId, scope.projectId, source.id, ruleVersionId],
      );
      if (!result.rows[0]) throw new Error("Risk/unknown fixture evidence was not persisted.");
      return result.rows[0];
    });
    const plan: BotJudgmentPlan = {
      sourceEventId: row.sourceEventId,
      sourceId: row.sourceId,
      objectType: "release",
      objectRef,
      happenedAt: null,
      receivedAt: row.receivedAt instanceof Date ? row.receivedAt.toISOString() : new Date(row.receivedAt).toISOString(),
      targets: [{
        eventId: row.eventId,
        ruleId,
        ruleVersionId,
        ruleVersion: 1,
        severity: "HIGH",
        evidenceId: row.evidenceId,
        evidence: { fields: { "candidate.included": false } },
        checks: [
          { checkId: "confirmed-risk", field: "candidate.included", operator: "equals", actualPresent: true, actualValue: false, expected: true, deterministicStatus: "RISK" },
          { checkId: "missing-data", field: "candidate.association", operator: "equals", actualPresent: false, deterministicStatus: "UNKNOWN" },
        ],
        forcedUnknown: [],
        deterministicOutcome: "UNKNOWN",
        deterministicReason: "The review contains a missing item.",
      }],
    };
    const parsed = parseBotVerdict(JSON.stringify({
      kind: "verdict",
      items: [
        { checkId: "confirmed-risk", status: "RISK", reason: "The change is missing.", evidenceIds: [row.evidenceId] },
        { checkId: "missing-data", status: "UNKNOWN", reason: "Association data is missing.", evidenceIds: [row.evidenceId] },
      ],
    }), plan);
    expect(parsed).not.toBeNull();

    const results = await database.transaction(scope, (tx) => writeBotVerdicts(
      tx, scope, plan, parsed, "synthetic-combined-bot", "1",
    ));
    expect(results).toEqual([{ eventId: row.eventId, outcome: "RISK" }]);
    const verdict = await database.transaction(scope, async (tx) => tx.query<{ outcome: string; reason: string }>(
      `SELECT outcome, reason FROM verdicts
        WHERE organization_id = $1 AND project_id = $2 AND event_id = $3 AND model_id = 'synthetic-combined-bot'
        ORDER BY created_at DESC LIMIT 1`,
      [scope.organizationId, scope.projectId, row.eventId],
    ));
    expect(verdict.rows[0]?.outcome).toBe("RISK");
    expect(verdict.rows[0]?.reason).toContain("[RISK] confirmed-risk");
    expect(verdict.rows[0]?.reason).toContain("[UNKNOWN] missing-data");
  });

  it("queues a configured recovery notice when a Bot PASS resolves an active ticket", async () => {
    const objectRef = "release-t09-bot-recovery";
    await database.transaction(scope, (tx) => tx.query(
      `UPDATE rule_versions SET notification_policy = $4::jsonb
        WHERE organization_id = $1 AND project_id = $2 AND id = $3`,
      [scope.organizationId, scope.projectId, ruleVersionId, JSON.stringify({ recoveryNotification: true })],
    ));
    const source = await database.transaction(scope, (tx) => insertSourceEvent(tx, {
      sourceId,
      sourceEventId: "t09-bot-recovery-risk",
      eventKey: "t09-bot-recovery-risk",
      objectRef,
      payload: {
        objectType: "release",
        release: { inScope: true },
        commit: { merged: true },
        candidate: { association: "release-42", included: false },
      },
      happenedAt: new Date(),
    }));
    const initial = await evaluateSourceEvent(database, scope, {
      id: randomUUID(),
      payload: { sourceEventId: source.id, objectType: "release", objectRef },
    } as unknown as StoredJob);
    expect(initial).toMatchObject({ status: "DONE", results: [{ outcome: "RISK" }] });

    const row = await database.transaction(scope, async (tx) => {
      const result = await tx.query<{
        eventId: string;
        evidenceId: string;
        sourceId: string;
        sourceEventId: string;
        receivedAt: Date | string;
        fields: Record<string, unknown>;
      }>(
        `SELECT event_row.id AS "eventId", evidence_row.id AS "evidenceId",
                source_row.source_id AS "sourceId", source_row.id AS "sourceEventId",
                source_row.received_at AS "receivedAt", evidence_row.content->'fields' AS fields
           FROM source_events source_row
           JOIN monitor_events event_row
             ON event_row.organization_id = source_row.organization_id
            AND event_row.project_id = source_row.project_id AND event_row.source_event_id = source_row.id
           JOIN evidence evidence_row
             ON evidence_row.organization_id = event_row.organization_id
            AND evidence_row.project_id = event_row.project_id AND evidence_row.event_id = event_row.id
          WHERE source_row.organization_id = $1 AND source_row.project_id = $2
            AND source_row.id = $3 AND event_row.rule_version_id = $4`,
        [scope.organizationId, scope.projectId, source.id, ruleVersionId],
      );
      if (!result.rows[0]) throw new Error("Bot recovery fixture evidence was not persisted.");
      return result.rows[0];
    });
    const checkId = "recovery-approved-check";
    const plan: BotJudgmentPlan = {
      sourceEventId: row.sourceEventId,
      sourceId: row.sourceId,
      objectType: "release",
      objectRef,
      happenedAt: null,
      receivedAt: row.receivedAt instanceof Date ? row.receivedAt.toISOString() : new Date(row.receivedAt).toISOString(),
      targets: [{
        eventId: row.eventId,
        ruleId,
        ruleVersionId,
        ruleVersion: 1,
        severity: "HIGH",
        evidenceId: row.evidenceId,
        evidence: { fields: row.fields },
        checks: [{
          checkId,
          field: "release.inScope",
          operator: "equals",
          actualPresent: true,
          actualValue: true,
          expected: true,
          expectedOutcome: "PASS",
        }],
        forcedUnknown: [],
        deterministicOutcome: "PASS",
        deterministicReason: "Synthetic Bot recovery result.",
      }],
    };
    const parsed = parseBotVerdict(JSON.stringify({
      kind: "verdict",
      items: [{ checkId, status: "PASS", reason: "Synthetic recovery verified.", evidenceIds: [row.evidenceId] }],
    }), plan);
    expect(parsed).not.toBeNull();
    const verdicts = await database.transaction(scope, (tx) => writeBotVerdicts(
      tx, scope, plan, parsed, "synthetic-recovery-bot", "1",
    ));
    expect(verdicts).toEqual([{ eventId: row.eventId, outcome: "PASS" }]);

    const notices = await database.transaction(scope, (tx) => tx.query<{ id: string; status: string; summary: Record<string, unknown> }>(
      `SELECT notification_row.id, notification_row.status, notification_row.summary
         FROM notifications notification_row
         JOIN tickets ticket_row ON ticket_row.organization_id = notification_row.organization_id
          AND ticket_row.project_id = notification_row.project_id AND ticket_row.id = notification_row.ticket_id
         JOIN monitor_events event_row ON event_row.organization_id = ticket_row.organization_id
          AND event_row.project_id = ticket_row.project_id AND event_row.id = ticket_row.event_id
        WHERE notification_row.organization_id = $1 AND notification_row.project_id = $2
          AND event_row.object_ref = $3 AND notification_row.summary->>'notificationKind' = 'RECOVERY'`,
      [scope.organizationId, scope.projectId, objectRef],
    ));
    expect(notices.rows).toHaveLength(1);
    expect(notices.rows[0]).toMatchObject({
      status: "PENDING",
      summary: { summary: `已恢复：${objectRef}`, notificationKind: "RECOVERY", outcome: "PASS" },
    });
    await expect(deliverRecoveryNotification(database, scope, notices.rows[0]!.id)).resolves.toMatchObject({ status: "DELIVERED" });
    const delivered = await database.transaction(scope, (tx) => tx.query<{ status: string; deliveryRef: string | null }>(
      `SELECT status, delivery_ref AS "deliveryRef" FROM notifications
        WHERE organization_id = $1 AND project_id = $2 AND id = $3`,
      [scope.organizationId, scope.projectId, notices.rows[0]!.id],
    ));
    expect(delivered.rows[0]).toMatchObject({ status: "DELIVERED", deliveryRef: expect.stringContaining("local-in-app:") });
  });

  it("retest B P1-3: a Bot PASS on older data that arrived late never closes the newer problem or says it recovered", async () => {
    const objectRef = "release-t09-bot-late-pass";
    const source = await database.transaction(scope, (tx) => insertSourceEvent(tx, {
      sourceId, sourceEventId: "t09-bot-late-risk", eventKey: "t09-bot-late-risk", objectRef,
      payload: { objectType: "release", release: { inScope: true }, commit: { merged: true }, candidate: { association: "release-42", included: false } },
      happenedAt: new Date(),
    }));
    expect(await evaluateSourceEvent(database, scope, { id: randomUUID(), payload: { sourceEventId: source.id, objectType: "release", objectRef } } as unknown as StoredJob))
      .toMatchObject({ status: "DONE", results: [{ outcome: "RISK" }] });
    const row = (await database.transaction(scope, (tx) => tx.query<{ eventId: string; evidenceId: string; sourceId: string; sourceEventId: string;
      receivedAt: Date; fields: Record<string, unknown> }>(
      `SELECT e.id AS "eventId", ev.id AS "evidenceId", s.source_id AS "sourceId", s.id AS "sourceEventId", s.received_at AS "receivedAt",
              ev.content->'fields' AS fields
         FROM source_events s JOIN monitor_events e ON e.organization_id = s.organization_id AND e.project_id = s.project_id AND e.source_event_id = s.id
         JOIN evidence ev ON ev.organization_id = e.organization_id AND ev.project_id = e.project_id AND ev.event_id = e.id
        WHERE s.organization_id = $1 AND s.project_id = $2 AND s.id = $3 AND e.rule_version_id = $4`,
      [scope.organizationId, scope.projectId, source.id, ruleVersionId]))).rows[0]!;
    const checkId = "late-pass-check";
    const plan: BotJudgmentPlan = {
      sourceEventId: row.sourceEventId, sourceId: row.sourceId, objectType: "release", objectRef,
      happenedAt: new Date(Date.now() - 3_600_000).toISOString(), receivedAt: new Date(row.receivedAt).toISOString(),
      targets: [{ eventId: row.eventId, ruleId, ruleVersionId, ruleVersion: 1, severity: "HIGH", evidenceId: row.evidenceId,
        evidence: { fields: row.fields }, forcedUnknown: [], deterministicOutcome: "PASS", deterministicReason: "Synthetic late pass.",
        checks: [{ checkId, field: "release.inScope", operator: "equals", actualPresent: true, actualValue: true, expected: true, expectedOutcome: "PASS" }] }],
    };
    const parsed = parseBotVerdict(JSON.stringify({ kind: "verdict", items: [{ checkId, status: "PASS", reason: "ok", evidenceIds: [row.evidenceId] }] }), plan);
    expect(await database.transaction(scope, (tx) => writeBotVerdicts(tx, scope, plan, parsed, "synthetic-late-bot", "1")))
      .toEqual([{ eventId: row.eventId, outcome: "PASS" }]);
    const after = (await database.transaction(scope, (tx) => tx.query<{ status: string; open: number; recovery: number; reason: string }>(
      `SELECT e.status,
              (SELECT count(*)::int FROM tickets t WHERE t.event_id = e.id AND t.status = 'OPEN') AS open,
              (SELECT count(*)::int FROM notifications n JOIN tickets t ON t.id = n.ticket_id WHERE t.event_id = e.id
                 AND n.summary->>'notificationKind' = 'RECOVERY') AS recovery,
              (SELECT v.reason FROM verdicts v WHERE v.event_id = e.id AND v.model_id = 'synthetic-late-bot') AS reason
         FROM monitor_events e WHERE e.organization_id = $1 AND e.project_id = $2 AND e.id = $3`,
      [scope.organizationId, scope.projectId, row.eventId]))).rows[0]!;
    expect(after).toMatchObject({ status: "OPEN", open: 1, recovery: 0 });
    expect(after.reason).toContain("迟到的旧数据");
  });

  it("retest B P1-2 / P1-5: a source event the model path linked but never judged is judged on the retry (no skipped verdict)", async () => {
    const { createOrMergeMonitorEvent, monitorEventCorrelationKey } = await import("./store/repositories.ts");
    const objectRef = "release-t09-linked-unjudged";
    const source = await database.transaction(scope, (tx) => insertSourceEvent(tx, {
      sourceId, sourceEventId: "t09-linked-unjudged", eventKey: "t09-linked-unjudged", objectRef,
      payload: { objectType: "release", release: { inScope: true }, commit: { merged: true }, candidate: { association: "release-42", included: false } },
      happenedAt: new Date(),
    }));
    // The model path's first attempt: link committed, then rescheduled (no verdict yet).
    await database.transaction(scope, (tx) => createOrMergeMonitorEvent(tx, { eventKey: `${source.id}:${ruleVersionId}`, sourceEventId: String(source.id),
      collectorVersionId: null, correlationKey: monitorEventCorrelationKey("release", objectRef), title: `release · ${objectRef}`, objectType: "release",
      objectRef, severity: "HIGH", ruleVersionId }));
    // The retry falls back to the rules (e.g. the daily model limit was reached): it must write the verdict and ticket.
    expect(await evaluateSourceEvent(database, scope, { id: randomUUID(), payload: { sourceEventId: source.id, objectType: "release", objectRef } } as unknown as StoredJob))
      .toMatchObject({ status: "DONE", results: [{ outcome: "RISK" }] });
    const judged = (await database.transaction(scope, (tx) => tx.query<{ verdicts: number; tickets: number }>(
      `SELECT (SELECT count(*)::int FROM verdicts v WHERE v.event_id = e.id) AS verdicts, (SELECT count(*)::int FROM tickets t WHERE t.event_id = e.id) AS tickets
         FROM monitor_events e WHERE e.organization_id = $1 AND e.project_id = $2 AND e.object_ref = $3`,
      [scope.organizationId, scope.projectId, objectRef]))).rows[0]!;
    expect(judged).toEqual({ verdicts: 1, tickets: 1 });
    // A second run of the same job now skips it (it has its own verdict).
    await evaluateSourceEvent(database, scope, { id: randomUUID(), payload: { sourceEventId: source.id, objectType: "release", objectRef } } as unknown as StoredJob);
    expect((await database.transaction(scope, (tx) => tx.query(`SELECT 1 FROM verdicts v JOIN monitor_events e ON e.id = v.event_id
      WHERE e.organization_id = $1 AND e.project_id = $2 AND e.object_ref = $3`, [scope.organizationId, scope.projectId, objectRef]))).rowCount).toBe(1);
  });

  it("merges sustained risk by object, resolves its ticket on PASS, and opens a new event after recurrence", async () => {
    const objectRef = "release-t09-correlated-object";
    const evaluateSample = async (sourceEventId: string, included: boolean, sampleObjectRef = objectRef) => {
      const source = await database.transaction(scope, (tx) => insertSourceEvent(tx, {
        sourceId,
        sourceEventId,
        eventKey: sourceEventId,
        objectRef: sampleObjectRef,
        payload: {
          objectType: "release",
          release: { inScope: true },
          commit: { merged: true },
          candidate: { association: "release-42", included },
        },
        happenedAt: new Date(),
      }));
      const result = await evaluateSourceEvent(database, scope, {
        id: randomUUID(),
        payload: { sourceEventId: source.id, objectType: "release", objectRef: sampleObjectRef },
      } as unknown as StoredJob);
      return { source, result };
    };

    await database.transaction(scope, (tx) => tx.query(
      `UPDATE rule_versions SET notification_policy = $4::jsonb
        WHERE organization_id = $1 AND project_id = $2 AND id = $3`,
      [scope.organizationId, scope.projectId, ruleVersionId, JSON.stringify({ recoveryNotification: false })],
    ));
    const policyDisabledRisk = await evaluateSample("t09-recovery-policy-disabled-risk", false, "release-t09-recovery-policy-disabled");
    const policyDisabledRecovery = await evaluateSample("t09-recovery-policy-disabled-pass", true, "release-t09-recovery-policy-disabled");
    expect(policyDisabledRisk.result).toMatchObject({ status: "DONE", results: [{ outcome: "RISK" }] });
    expect(policyDisabledRecovery.result).toMatchObject({ status: "DONE", results: [{ outcome: "PASS" }] });
    const disabledNotices = await database.transaction(scope, (tx) => tx.query(
      `SELECT notification_row.id
         FROM notifications notification_row
         JOIN tickets ticket_row ON ticket_row.organization_id = notification_row.organization_id
          AND ticket_row.project_id = notification_row.project_id AND ticket_row.id = notification_row.ticket_id
         JOIN monitor_events event_row ON event_row.organization_id = ticket_row.organization_id
          AND event_row.project_id = ticket_row.project_id AND event_row.id = ticket_row.event_id
        WHERE notification_row.organization_id = $1 AND notification_row.project_id = $2
          AND event_row.object_ref = $3 AND notification_row.summary->>'notificationKind' = 'RECOVERY'`,
      [scope.organizationId, scope.projectId, "release-t09-recovery-policy-disabled"],
    ));
    expect(disabledNotices.rows).toHaveLength(0);

    await database.transaction(scope, (tx) => tx.query(
      `UPDATE rule_versions SET notification_policy = $4::jsonb
        WHERE organization_id = $1 AND project_id = $2 AND id = $3`,
      [scope.organizationId, scope.projectId, ruleVersionId, JSON.stringify({ recoveryNotification: true })],
    ));

    const firstRisk = await evaluateSample("t09-risk-1", false);
    const continuedRisk = await evaluateSample("t09-risk-2", false);
    const duplicateRisk = await evaluateSourceEvent(database, scope, {
      id: randomUUID(),
      payload: { sourceEventId: continuedRisk.source.id, objectType: "release", objectRef },
    } as unknown as StoredJob);
    const recovery = await evaluateSample("t09-recovered", true);
    const duplicateRecovery = await evaluateSourceEvent(database, scope, {
      id: randomUUID(),
      payload: { sourceEventId: recovery.source.id, objectType: "release", objectRef },
    } as unknown as StoredJob);
    const recurrence = await evaluateSample("t09-risk-after-recovery", false);

    expect(firstRisk.result).toMatchObject({ status: "DONE", results: [{ outcome: "RISK" }] });
    expect(continuedRisk.result).toMatchObject({ status: "DONE", results: [{ outcome: "RISK" }] });
    expect(duplicateRisk).toMatchObject({ status: "DONE", results: [{ outcome: "RISK" }] });
    expect(recovery.result).toMatchObject({ status: "DONE", results: [{ outcome: "PASS" }] });
    expect(duplicateRecovery).toMatchObject({ status: "DONE", results: [{ outcome: "PASS" }] });
    expect(recurrence.result).toMatchObject({ status: "DONE", results: [{ outcome: "RISK" }] });

    const recoveryNotices = await database.transaction(scope, (tx) => tx.query<{
      notificationId: string;
      notificationKey: string;
      status: string;
      summary: Record<string, unknown>;
    }>(
      `SELECT notification_row.id AS "notificationId", notification_row.notification_key AS "notificationKey",
              notification_row.status, notification_row.summary
         FROM notifications notification_row
         JOIN tickets ticket_row ON ticket_row.organization_id = notification_row.organization_id
          AND ticket_row.project_id = notification_row.project_id AND ticket_row.id = notification_row.ticket_id
         JOIN monitor_events event_row ON event_row.organization_id = ticket_row.organization_id
          AND event_row.project_id = ticket_row.project_id AND event_row.id = ticket_row.event_id
        WHERE notification_row.organization_id = $1 AND notification_row.project_id = $2
          AND event_row.object_ref = $3 AND notification_row.summary->>'notificationKind' = 'RECOVERY'`,
      [scope.organizationId, scope.projectId, objectRef],
    ));
    expect(recoveryNotices.rows).toHaveLength(1);
    expect(recoveryNotices.rows[0]).toMatchObject({
      status: "PENDING",
      summary: {
        summary: `已恢复：${objectRef}`,
        outcome: "PASS",
        notificationKind: "RECOVERY",
        reason: expect.stringContaining("已合并提交已进入候选版本"),
        evidenceAt: expect.any(String),
      },
    });
    expect(recoveryNotices.rows[0]?.notificationKey).toContain(":recovery:");
    await expect(deliverRecoveryNotification(database, scope, recoveryNotices.rows[0]!.notificationId))
      .resolves.toMatchObject({ status: "DELIVERED" });

    const persisted = await database.transaction(scope, async (tx) => {
      const result = await tx.query<{
        eventId: string;
        status: string;
        occurrenceCount: number;
        ticketStatus: string | null;
        verdictCount: number;
        evidenceCount: number;
        sourceCount: number;
      }>(
        `SELECT event_row.id AS "eventId", event_row.status, event_row.occurrence_count AS "occurrenceCount",
                ticket_row.status AS "ticketStatus",
                (SELECT count(*)::integer FROM verdicts verdict_row
                  WHERE verdict_row.organization_id = event_row.organization_id
                    AND verdict_row.project_id = event_row.project_id AND verdict_row.event_id = event_row.id) AS "verdictCount",
                (SELECT count(*)::integer FROM evidence evidence_row
                  WHERE evidence_row.organization_id = event_row.organization_id
                    AND evidence_row.project_id = event_row.project_id AND evidence_row.event_id = event_row.id) AS "evidenceCount",
                (SELECT count(*)::integer FROM monitor_event_sources source_link
                  WHERE source_link.organization_id = event_row.organization_id
                    AND source_link.project_id = event_row.project_id AND source_link.event_id = event_row.id) AS "sourceCount"
           FROM monitor_events event_row
           LEFT JOIN tickets ticket_row
             ON ticket_row.organization_id = event_row.organization_id
            AND ticket_row.project_id = event_row.project_id AND ticket_row.event_id = event_row.id
          WHERE event_row.organization_id = $1 AND event_row.project_id = $2
            AND event_row.object_ref = $3 AND event_row.rule_version_id = $4
          ORDER BY event_row.first_seen_at, event_row.id`,
        [scope.organizationId, scope.projectId, objectRef, ruleVersionId],
      );
      return result.rows;
    });
    expect(persisted).toHaveLength(2);
    expect(persisted[0]).toMatchObject({ status: "RESOLVED", occurrenceCount: 3, ticketStatus: "RESOLVED", verdictCount: 3, evidenceCount: 3, sourceCount: 3 });
    expect(persisted[1]).toMatchObject({ status: "OPEN", occurrenceCount: 1, ticketStatus: "OPEN", verdictCount: 1, evidenceCount: 1, sourceCount: 1 });
  });

  it("finds the active rule after more than one page of newer unrelated rules", async () => {
    await database.transaction(scope, (tx) => tx.query(
      `INSERT INTO rules (id, organization_id, project_id, name, summary, created_by)
       SELECT gen_random_uuid(), $1, $2, 'Unrelated rule ' || number, 'unrelated:' || number, $3
         FROM generate_series(1, 120) AS gs(number)`,
      [scope.organizationId, scope.projectId, scope.userId],
    ));

    const source = await database.transaction(scope, (tx) => insertSourceEvent(tx, {
      sourceId,
      sourceEventId: "release-rule-beyond-list-page",
      eventKey: "release-rule-beyond-list-page",
      objectRef: "release-rule-beyond-list-page",
      payload: scenarios[0]!.payload,
      happenedAt: new Date(),
    }));
    const result = await evaluateSourceEvent(database, scope, {
      id: randomUUID(),
      payload: { sourceEventId: source.id, objectType: "release", objectRef: "release-rule-beyond-list-page" },
    } as unknown as StoredJob);

    expect(result).toMatchObject({ status: "DONE", results: [{ outcome: "RISK" }] });
  });
});
