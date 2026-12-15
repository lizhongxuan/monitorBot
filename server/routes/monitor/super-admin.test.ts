import { isDisposableTestDatabaseUrl } from "../../monitor/test-database.ts";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { AppConfig } from "../../config.ts";
import { createMonitorApp } from "../../main.ts";
import { seedLocalFixture } from "../../monitor/seed.ts";
import { createMonitorEvent, createNotification, createTicket, createVerdict, enqueueJob } from "../../monitor/store/repositories.ts";
import type { StoredJob } from "../../monitor/store/types.ts";
import { MonitorDatabase } from "../../monitor/store/database.ts";
import { applyMigrations } from "../../monitor/store/migrations.ts";
import { deliverNotification, processTicketSilenceExpiry } from "../../worker.ts";

const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const hasDisposableDatabase = isDisposableTestDatabaseUrl(databaseUrl);
const organizationId = "00000000-0000-4000-8000-000000000002";
const projectId = "00000000-0000-4000-8000-000000000201";
const superAdminScope = {
  organizationId: "00000000-0000-4000-8000-000000000001",
  projectId: "00000000-0000-4000-8000-000000000101",
  userId: "fixture-super-admin",
};

(hasDisposableDatabase ? describe : describe.skip)("super administrator permissions", () => {
  const adminPool = new Pool({ connectionString: databaseUrl, max: 2, application_name: "monitorbot-super-admin-test-admin" });
  const database = new MonitorDatabase(new Pool({ connectionString: databaseUrl, max: 4, application_name: "monitorbot-super-admin-test" }));
  const otherCapabilityId = randomUUID();
  const requestIds = new Set<string>();
  const previewSourceEventIds: string[] = [];
  const requestResourceIds: string[] = [];
  let createdCapabilityId: string | undefined;
  let previewCapabilityId: string | undefined;
  let simulatedCapabilityId: string | undefined;
  let createdRuleId: string | undefined;
  let previewRuleId: string | undefined;
  let createdCollectorId: string | undefined;
  let simulatedCollectorId: string | undefined;
  let createdEventId: string | undefined;
  let createdTicketId: string | undefined;
  let createdNotificationId: string | undefined;
  let app: Awaited<ReturnType<typeof createMonitorApp>>;

  function nextRequestId(label: string): string {
    const requestId = `super-admin-${label}-${randomUUID()}`;
    requestIds.add(requestId);
    return requestId;
  }

  beforeAll(async () => {
    await applyMigrations(adminPool);
    await seedLocalFixture(adminPool);
    await database.transaction({ organizationId, projectId, userId: "fixture-other-org" }, (tx) => tx.query(
      `INSERT INTO capabilities (id, organization_id, project_id, name, source_type, source_ref, scope, created_by)
       VALUES ($1, $2, $3, 'Other organization synthetic capability', 'DATA_SOURCE', 'fixture://other-org-capability', '{}'::jsonb, 'fixture-other-org')`,
      [otherCapabilityId, organizationId, projectId],
    ));

    const config: AppConfig = {
      nodeEnv: "test",
      host: "127.0.0.1",
      port: 4170,
      databaseUrl: databaseUrl!,
      sessionSecret: "super-admin-test-session-secret-that-is-long-enough-0123456789",
      localFixtureAuth: true,
      botApiRateLimit: 10,
      botApiRateWindowMs: 60_000,
    };
    app = await createMonitorApp({ config, database, webRoot: "/nonexistent-monitorbot-test-web-root" });
  });

  afterAll(async () => {
    if (app) await app.close();
    if (database) {
      await database.transaction(superAdminScope, async (tx) => {
        if (previewSourceEventIds.length > 0) {
          await tx.query("DELETE FROM source_events WHERE organization_id = $1 AND project_id = $2 AND id = ANY($3::uuid[])", [superAdminScope.organizationId, superAdminScope.projectId, previewSourceEventIds]);
        }
        if (previewRuleId) {
          await tx.query("DELETE FROM audit_log WHERE organization_id = $1 AND project_id = $2 AND action = 'rule.preview' AND object_id = $3", [superAdminScope.organizationId, superAdminScope.projectId, previewRuleId]);
        }
        if (createdEventId) {
          const notificationIds = await tx.query<{ id: string }>(
            "SELECT id FROM notifications WHERE organization_id = $1 AND project_id = $2 AND ticket_id = $3",
            [superAdminScope.organizationId, superAdminScope.projectId, createdTicketId],
          );
          const ids = notificationIds.rows.map((row) => row.id);
          if (ids.length > 0) {
            await tx.query("DELETE FROM outbox_events WHERE organization_id = $1 AND project_id = $2 AND aggregate_type = 'notification' AND aggregate_id = ANY($3::uuid[])", [superAdminScope.organizationId, superAdminScope.projectId, ids]);
            await tx.query("DELETE FROM jobs WHERE organization_id = $1 AND project_id = $2 AND aggregate_id = ANY($3::uuid[])", [superAdminScope.organizationId, superAdminScope.projectId, ids]);
            await tx.query("DELETE FROM notifications WHERE organization_id = $1 AND project_id = $2 AND id = ANY($3::uuid[])", [superAdminScope.organizationId, superAdminScope.projectId, ids]);
          }
          await tx.query("DELETE FROM outbox_events WHERE organization_id = $1 AND project_id = $2 AND aggregate_type = 'ticket' AND aggregate_id = $3", [superAdminScope.organizationId, superAdminScope.projectId, createdTicketId]);
          await tx.query("DELETE FROM jobs WHERE organization_id = $1 AND project_id = $2 AND aggregate_type = 'ticket' AND aggregate_id = $3", [superAdminScope.organizationId, superAdminScope.projectId, createdTicketId]);
          await tx.query("DELETE FROM ticket_actions WHERE organization_id = $1 AND project_id = $2 AND ticket_id = $3", [superAdminScope.organizationId, superAdminScope.projectId, createdTicketId]);
          await tx.query("DELETE FROM verdicts WHERE organization_id = $1 AND project_id = $2 AND event_id = $3", [superAdminScope.organizationId, superAdminScope.projectId, createdEventId]);
          await tx.query("DELETE FROM tickets WHERE organization_id = $1 AND project_id = $2 AND id = $3", [superAdminScope.organizationId, superAdminScope.projectId, createdTicketId]);
          await tx.query("DELETE FROM monitor_events WHERE organization_id = $1 AND project_id = $2 AND id = $3", [superAdminScope.organizationId, superAdminScope.projectId, createdEventId]);
          await tx.query("DELETE FROM audit_log WHERE organization_id = $1 AND project_id = $2 AND object_id = ANY($3::text[])", [superAdminScope.organizationId, superAdminScope.projectId, [createdEventId, createdTicketId]]);
        }
        if (createdCollectorId) {
          await tx.query("DELETE FROM jobs WHERE organization_id = $1 AND project_id = $2 AND aggregate_id = $3", [superAdminScope.organizationId, superAdminScope.projectId, createdCollectorId]);
          await tx.query("DELETE FROM collector_poll_cursors WHERE organization_id = $1 AND project_id = $2 AND collector_id = $3", [superAdminScope.organizationId, superAdminScope.projectId, createdCollectorId]);
          await tx.query("DELETE FROM collector_versions WHERE organization_id = $1 AND project_id = $2 AND collector_id = $3", [superAdminScope.organizationId, superAdminScope.projectId, createdCollectorId]);
          await tx.query("DELETE FROM collectors WHERE organization_id = $1 AND project_id = $2 AND id = $3", [superAdminScope.organizationId, superAdminScope.projectId, createdCollectorId]);
        }
        if (simulatedCollectorId) {
          await tx.query("DELETE FROM jobs WHERE organization_id = $1 AND project_id = $2 AND aggregate_id = $3", [superAdminScope.organizationId, superAdminScope.projectId, simulatedCollectorId]);
          await tx.query("DELETE FROM collector_poll_cursors WHERE organization_id = $1 AND project_id = $2 AND collector_id = $3", [superAdminScope.organizationId, superAdminScope.projectId, simulatedCollectorId]);
          await tx.query("DELETE FROM collector_versions WHERE organization_id = $1 AND project_id = $2 AND collector_id = $3", [superAdminScope.organizationId, superAdminScope.projectId, simulatedCollectorId]);
          await tx.query("DELETE FROM collectors WHERE organization_id = $1 AND project_id = $2 AND id = $3", [superAdminScope.organizationId, superAdminScope.projectId, simulatedCollectorId]);
        }
        if (createdRuleId) {
          await tx.query("DELETE FROM rule_versions WHERE organization_id = $1 AND project_id = $2 AND rule_id = $3", [superAdminScope.organizationId, superAdminScope.projectId, createdRuleId]);
          await tx.query("DELETE FROM rules WHERE organization_id = $1 AND project_id = $2 AND id = $3", [superAdminScope.organizationId, superAdminScope.projectId, createdRuleId]);
        }
        if (previewRuleId) {
          await tx.query("DELETE FROM rule_versions WHERE organization_id = $1 AND project_id = $2 AND rule_id = $3", [superAdminScope.organizationId, superAdminScope.projectId, previewRuleId]);
          await tx.query("DELETE FROM rules WHERE organization_id = $1 AND project_id = $2 AND id = $3", [superAdminScope.organizationId, superAdminScope.projectId, previewRuleId]);
        }
        if (previewCapabilityId) {
          await tx.query("DELETE FROM capabilities WHERE organization_id = $1 AND project_id = $2 AND id = $3", [superAdminScope.organizationId, superAdminScope.projectId, previewCapabilityId]);
        }
        if (requestResourceIds.length > 0) {
          await tx.query("DELETE FROM monitor_requests WHERE organization_id = $1 AND project_id = $2 AND id = ANY($3::uuid[])", [superAdminScope.organizationId, superAdminScope.projectId, requestResourceIds]);
        }
        const objectIds = [createdCapabilityId, previewCapabilityId, simulatedCapabilityId, createdRuleId, previewRuleId, createdCollectorId, simulatedCollectorId, createdEventId, createdNotificationId, ...requestResourceIds].filter((id): id is string => Boolean(id));
        if (objectIds.length > 0) {
          await tx.query("DELETE FROM audit_log WHERE organization_id = $1 AND project_id = $2 AND user_id = $3 AND object_id = ANY($4::text[])", [superAdminScope.organizationId, superAdminScope.projectId, superAdminScope.userId, objectIds]);
        }
        if (requestIds.size > 0) {
          await tx.query("DELETE FROM idempotency_keys WHERE organization_id = $1 AND project_id = $2 AND user_id = $3 AND request_id = ANY($4::text[])", [superAdminScope.organizationId, superAdminScope.projectId, superAdminScope.userId, [...requestIds]]);
        }
        if (createdCapabilityId) {
          await tx.query("DELETE FROM capabilities WHERE organization_id = $1 AND project_id = $2 AND id = $3", [superAdminScope.organizationId, superAdminScope.projectId, createdCapabilityId]);
        }
        if (simulatedCapabilityId) {
          await tx.query("DELETE FROM capabilities WHERE organization_id = $1 AND project_id = $2 AND id = $3", [superAdminScope.organizationId, superAdminScope.projectId, simulatedCapabilityId]);
        }
      });
      await database.transaction({ organizationId, projectId, userId: "fixture-other-org" }, (tx) => tx.query(
        "DELETE FROM capabilities WHERE organization_id = $1 AND project_id = $2 AND id = $3",
        [organizationId, projectId, otherCapabilityId],
      ));
    }
    await database.close();
    await adminPool.end();
  });

  it("has all configured actions within its project, keeps its audit role, and cannot read another organization", async () => {
    const login = await app.inject({ method: "POST", url: "/api/monitor/fixture-login", payload: { identityId: "fixture-super-admin" } });
    expect(login.statusCode).toBe(200);
    const session = login.json<{ actor: { roles: string[] }; csrfToken: string }>();
    const cookie = String(login.headers["set-cookie"]).split(";")[0];

    const currentSession = await app.inject({ method: "GET", url: "/api/monitor/session", headers: { cookie } });
    expect(currentSession.json()).toMatchObject({ actor: { roles: ["super_admin"] } });

    const skillRef = `fixture://skill/${randomUUID()}`;
    const catalogTag = `catalog-filter-${randomUUID()}`;
    const created = await app.inject({
      method: "POST",
      url: "/api/monitor/capabilities",
      headers: { cookie, "x-csrf-token": session.csrfToken },
      payload: {
        requestId: nextRequestId("capability"), name: "Super admin test Skill", sourceType: "SKILL",
        domain: "catalog-filter-domain", objectType: "catalog_filter_object", tags: [catalogTag],
        sourceRef: skillRef, skillContent: "Use only the approved checks and evidence.",
      },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ sourceType: "SKILL", skillContent: "Use only the approved checks and evidence." });
    createdCapabilityId = created.json<{ id: string }>().id;

    const skillVersion = await app.inject({
      method: "POST",
      url: "/api/monitor/capabilities",
      headers: { cookie, "x-csrf-token": session.csrfToken },
      payload: {
        requestId: nextRequestId("skill-version"), name: "Super admin test Skill", sourceType: "SKILL",
        sourceRef: skillRef, skillContent: "Version two guidance stays bound to new rule versions.",
      },
    });
    expect(skillVersion.statusCode).toBe(200);
    expect(skillVersion.json()).toMatchObject({ id: createdCapabilityId, version: 2, skillContent: "Version two guidance stays bound to new rule versions." });

    const listed = await app.inject({ method: "GET", url: "/api/monitor/capabilities", headers: { cookie } });
    const items = listed.json<{ items: Array<{ id: string; version?: number; skillContent?: string }> }>().items;
    expect(items.some((item) => item.id === createdCapabilityId && item.version === 2 && item.skillContent === "Version two guidance stays bound to new rule versions.")).toBe(true);
    expect(items.some((item) => item.id === otherCapabilityId)).toBe(false);

    const filtered = await app.inject({
      method: "GET",
      url: `/api/monitor/capabilities?domain=catalog-filter-domain&objectType=catalog_filter_object&tag=${encodeURIComponent(catalogTag)}&status=AVAILABLE`,
      headers: { cookie },
    });
    expect(filtered.statusCode).toBe(200);
    expect(filtered.json<{ items: Array<{ id: string; status: string }> }>().items).toEqual([
      expect.objectContaining({ id: createdCapabilityId, status: "AVAILABLE" }),
    ]);
    const noMatch = await app.inject({
      method: "GET",
      url: `/api/monitor/capabilities?tag=${encodeURIComponent(catalogTag)}-other`,
      headers: { cookie },
    });
    expect(noMatch.json<{ items: unknown[] }>().items).toEqual([]);
    const invalidStatus = await app.inject({ method: "GET", url: "/api/monitor/capabilities?status=ACTIVE", headers: { cookie } });
    expect(invalidStatus.statusCode).toBe(400);

    const viewerLogin = await app.inject({ method: "POST", url: "/api/monitor/fixture-login", payload: { identityId: "fixture-viewer" } });
    const viewerCookie = String(viewerLogin.headers["set-cookie"]).split(";")[0];
    const viewerCapabilities = await app.inject({ method: "GET", url: "/api/monitor/capabilities", headers: { cookie: viewerCookie } });
    const viewerSkill = viewerCapabilities.json<{ items: Array<{ id: string; skillContent?: string; skillRef?: string }> }>().items.find((item) => item.id === createdCapabilityId);
    expect(viewerSkill?.skillContent).toBeUndefined();
    expect(viewerSkill?.skillRef).toBeUndefined();

    const simulatedRequestId = nextRequestId("simulated-user-collector");
    const simulatedPayload = { requestId: simulatedRequestId, userId: "demo-test-user", cadenceSeconds: 60 };
    const simulated = await app.inject({
      method: "POST",
      url: "/api/monitor/simulated-user-collectors",
      headers: { cookie, "x-csrf-token": session.csrfToken },
      payload: simulatedPayload,
    });
    expect(simulated.statusCode).toBe(201);
    const simulatedBody = simulated.json<{
      capability: { id: string; objectType: string };
      collector: { id: string; status: string; currentVersion: number };
      reviewRequired: boolean;
    }>();
    simulatedCapabilityId = simulatedBody.capability.id;
    simulatedCollectorId = simulatedBody.collector.id;
    expect(simulatedBody).toMatchObject({
      capability: { objectType: "user_activity" },
      collector: { status: "DRAFT", currentVersion: 1 },
      reviewRequired: true,
    });

    const replay = await app.inject({
      method: "POST",
      url: "/api/monitor/simulated-user-collectors",
      headers: { cookie, "x-csrf-token": session.csrfToken },
      payload: simulatedPayload,
    });
    expect(replay.statusCode).toBe(201);
    expect(replay.json()).toEqual(simulatedBody);
    const persisted = await database.transaction(superAdminScope, async (tx) => {
      const capability = await tx.query<{ sourceRef: string; scope: { userId: string } }>(
        `SELECT source_ref AS "sourceRef", scope FROM capabilities
          WHERE organization_id = $1 AND project_id = $2 AND id = $3`,
        [superAdminScope.organizationId, superAdminScope.projectId, simulatedCapabilityId],
      );
      const collector = await tx.query<{ definition: Record<string, unknown>; cadenceSeconds: number }>(
        `SELECT definition, cadence_seconds AS "cadenceSeconds" FROM collector_versions
          WHERE organization_id = $1 AND project_id = $2 AND collector_id = $3 AND version = 1`,
        [superAdminScope.organizationId, superAdminScope.projectId, simulatedCollectorId],
      );
      return { capability: capability.rows[0], collector: collector.rows[0] };
    });
    expect(persisted.capability).toMatchObject({ sourceRef: "fixture://simulated-user/demo-test-user", scope: { userId: "demo-test-user" } });
    expect(persisted.collector).toMatchObject({
      definition: { capabilityId: simulatedCapabilityId, objectType: "user_activity", sampleEvents: [], parameters: {} },
      cadenceSeconds: 60,
    });

    const audit = await database.transaction(superAdminScope, (tx) => tx.query<{ authorization_ref: string }>(
      `SELECT authorization_ref FROM audit_log
        WHERE organization_id = $1 AND project_id = $2 AND user_id = $3 AND action = 'capability.create' AND object_id = $4`,
      [superAdminScope.organizationId, superAdminScope.projectId, superAdminScope.userId, createdCapabilityId],
    ));
    expect(audit.rows[0]?.authorization_ref).toBe("fixture-or-session:super_admin");

    const submittedRequest = await app.inject({
      method: "POST",
      url: "/api/monitor/requests",
      headers: { cookie, "x-csrf-token": session.csrfToken },
      payload: {
        requestId: nextRequestId("request"),
        title: "Super admin test request",
        description: "Synthetic request created to verify administrative access.",
        objectType: "release",
        scope: "synthetic project",
        timeWindow: { from: "2026-01-01T00:00:00.000Z", to: "2026-01-02T00:00:00.000Z" },
      },
    });
    expect(submittedRequest.statusCode).toBe(201);
    const requestId = submittedRequest.json<{ id: string }>().id;
    requestResourceIds.push(requestId);
    const visibleRequest = await app.inject({ method: "GET", url: `/api/monitor/requests/${requestId}`, headers: { cookie } });
    expect(visibleRequest.statusCode).toBe(200);
    expect(visibleRequest.json()).toMatchObject({
      messages: [{
        role: "USER",
        content: "Synthetic request created to verify administrative access.",
        requestVersion: 1,
        operationId: null,
      }],
    });

    const collector = await app.inject({
      method: "POST",
      url: "/api/monitor/collectors",
      headers: { cookie, "x-csrf-token": session.csrfToken },
      payload: {
        requestId: nextRequestId("collector"),
        name: "Super admin synthetic collector",
        sourceType: "DATA_SOURCE",
        cadenceSeconds: 60,
        definition: { capabilityId: "10000000-0000-4000-8000-000000000001", objectType: "release",
          sampleEvents: [{ sourceEventId: "review-first", happenedAt: new Date().toISOString(), synthetic: true }] },
      },
    });
    expect(collector.statusCode).toBe(201);
    const collectorBody = collector.json<{ id: string; versions: Array<{ id: string; version: number }> }>();
    createdCollectorId = collectorBody.id;
    const collectorVersion = collectorBody.versions[0];
    expect(collectorVersion).toBeDefined();

    const collectorReview = await app.inject({
      method: "POST",
      url: `/api/monitor/collectors/${createdCollectorId}/versions/${collectorVersion!.version}/reviews`,
      headers: { cookie, "x-csrf-token": session.csrfToken },
      payload: { requestId: nextRequestId("collector-review"), expectedVersion: collectorVersion!.version, decision: "approve" },
    });
    expect(collectorReview.statusCode).toBe(200);
    expect(collectorReview.json()).toMatchObject({ reviewStatus: "APPROVED" });

    const collectorActivation = await app.inject({
      method: "POST",
      url: `/api/monitor/collectors/${createdCollectorId}/actions`,
      headers: { cookie, "x-csrf-token": session.csrfToken },
      payload: { requestId: nextRequestId("collector-activate"), expectedVersion: collectorVersion!.version, action: "activate" },
    });
    expect(collectorActivation.statusCode).toBe(200);
    expect(collectorActivation.json()).toMatchObject({ status: "ACTIVE" });

    previewCapabilityId = randomUUID();
    await database.transaction(superAdminScope, (tx) => tx.query(
      `INSERT INTO capabilities
        (id, organization_id, project_id, name, object_type, source_type, source_ref, scope, status, created_by)
       VALUES ($1, $2, $3, 'Super admin rule preview source', 'release', 'DATA_SOURCE',
         'fixture://super-admin-rule-preview', '{}'::jsonb, 'ACTIVE', $4)`,
      [previewCapabilityId, superAdminScope.organizationId, superAdminScope.projectId, superAdminScope.userId],
    ));
    const rule = await app.inject({
      method: "POST",
      url: "/api/monitor/rules",
      headers: { cookie, "x-csrf-token": session.csrfToken },
      payload: {
        requestId: nextRequestId("rule"),
        name: "Super admin synthetic rule",
        definition: {
          capabilityId: "10000000-0000-4000-8000-000000000001",
          objectType: "release",
          checks: [{ id: "super-admin-isolated", field: "synthetic", operator: "equals", value: true, outcome: "PASS" }],
        },
        severity: "HIGH",
      },
    });
    expect(rule.statusCode).toBe(201);
    const ruleBody = rule.json<{ id: string; versions: Array<{ id: string; version: number }> }>();
    createdRuleId = ruleBody.id;
    const ruleVersion = ruleBody.versions[0];
    expect(ruleVersion).toBeDefined();

    const previewRule = await app.inject({
      method: "POST",
      url: "/api/monitor/rules",
      headers: { cookie, "x-csrf-token": session.csrfToken },
      payload: {
        requestId: nextRequestId("preview-rule"),
        name: "Super admin rule preview",
        definition: {
          capabilityId: previewCapabilityId,
          objectType: "release",
          defaultOutcome: "PASS",
          checks: [{ id: "super-admin-risk-preview", field: "risk", operator: "equals", value: true, outcome: "RISK" }],
        },
        severity: "HIGH",
      },
    });
    expect(previewRule.statusCode).toBe(201);
    const previewRuleBody = previewRule.json<{ id: string; versions: Array<{ id: string; version: number }> }>();
    previewRuleId = previewRuleBody.id;
    const previewRuleVersion = previewRuleBody.versions[0];
    expect(previewRuleVersion).toBeDefined();

    const previewSamples = [
      { outcome: "RISK", payload: { risk: true } },
      { outcome: "PASS", payload: { risk: false } },
      { outcome: "UNKNOWN", payload: { evidence: "missing risk field" } },
    ];
    await database.transaction(superAdminScope, async (tx) => {
      for (const [index, sample] of previewSamples.entries()) {
        const id = randomUUID();
        previewSourceEventIds.push(id);
        const sampleIdentity = `preview-${sample.outcome.toLowerCase()}-${randomUUID()}`;
        await tx.query(
          `INSERT INTO source_events
            (id, organization_id, project_id, source_id, source_event_id, event_key, object_ref, payload)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
          [id, superAdminScope.organizationId, superAdminScope.projectId,
            previewCapabilityId, sampleIdentity, sampleIdentity,
            `preview-release-${index}`, JSON.stringify(sample.payload)],
        );
      }
    });
    const sideEffectsBefore = await database.transaction(superAdminScope, async (tx) => {
      const rows = await tx.query<{ sourceEvents: string; monitorEvents: string; notifications: string; operations: string; jobs: string }>(
        `SELECT (SELECT count(*)::text FROM source_events WHERE organization_id = $1 AND project_id = $2 AND source_id = $3) AS "sourceEvents",
                (SELECT count(*)::text FROM monitor_events WHERE organization_id = $1 AND project_id = $2 AND rule_version_id = $4) AS "monitorEvents",
                (SELECT count(*)::text FROM notifications notification
                   JOIN tickets ticket ON ticket.organization_id = notification.organization_id
                    AND ticket.project_id = notification.project_id AND ticket.id = notification.ticket_id
                   JOIN monitor_events event ON event.organization_id = ticket.organization_id
                    AND event.project_id = ticket.project_id AND event.id = ticket.event_id
                  WHERE event.organization_id = $1 AND event.project_id = $2 AND event.rule_version_id = $4) AS notifications,
                (SELECT count(*)::text FROM operations WHERE organization_id = $1 AND project_id = $2
                  AND input->>'sourceEventId' = ANY($5::text[])) AS operations,
                (SELECT count(*)::text FROM jobs WHERE organization_id = $1 AND project_id = $2
                  AND aggregate_type = 'source_event' AND aggregate_id = ANY($6::uuid[])) AS jobs`,
        [superAdminScope.organizationId, superAdminScope.projectId, previewCapabilityId,
          previewRuleVersion!.id, previewSourceEventIds, previewSourceEventIds],
      );
      return rows.rows[0];
    });
    const preview = await app.inject({
      method: "GET",
      url: `/api/monitor/rules/${previewRuleId}/preview?version=1`,
      headers: { cookie },
    });
    expect(preview.statusCode).toBe(200);
    expect(preview.json()).toMatchObject({
      ruleId: previewRuleId,
      ruleVersion: 1,
      capabilityId: previewCapabilityId,
      sampledSourceEvents: 3,
      totalSourceEvents: 3,
      truncated: false,
      counts: { RISK: 1, PASS: 1, UNKNOWN: 1 },
      potentialAlertCount: 1,
      sideEffects: false,
    });
    expect(preview.json()).not.toHaveProperty("rawPayload");
    const sideEffectsAfter = await database.transaction(superAdminScope, async (tx) => {
      const rows = await tx.query<{ sourceEvents: string; monitorEvents: string; notifications: string; operations: string; jobs: string }>(
        `SELECT (SELECT count(*)::text FROM source_events WHERE organization_id = $1 AND project_id = $2 AND source_id = $3) AS "sourceEvents",
                (SELECT count(*)::text FROM monitor_events WHERE organization_id = $1 AND project_id = $2 AND rule_version_id = $4) AS "monitorEvents",
                (SELECT count(*)::text FROM notifications notification
                   JOIN tickets ticket ON ticket.organization_id = notification.organization_id
                    AND ticket.project_id = notification.project_id AND ticket.id = notification.ticket_id
                   JOIN monitor_events event ON event.organization_id = ticket.organization_id
                    AND event.project_id = ticket.project_id AND event.id = ticket.event_id
                  WHERE event.organization_id = $1 AND event.project_id = $2 AND event.rule_version_id = $4) AS notifications,
                (SELECT count(*)::text FROM operations WHERE organization_id = $1 AND project_id = $2
                  AND input->>'sourceEventId' = ANY($5::text[])) AS operations,
                (SELECT count(*)::text FROM jobs WHERE organization_id = $1 AND project_id = $2
                  AND aggregate_type = 'source_event' AND aggregate_id = ANY($6::uuid[])) AS jobs`,
        [superAdminScope.organizationId, superAdminScope.projectId, previewCapabilityId,
          previewRuleVersion!.id, previewSourceEventIds, previewSourceEventIds],
      );
      return rows.rows[0];
    });
    expect(sideEffectsAfter).toEqual(sideEffectsBefore);
    const overflow = await database.transaction(superAdminScope, (tx) => tx.query<{ id: string }>(
      `INSERT INTO source_events
        (id, organization_id, project_id, source_id, source_event_id, event_key, object_ref, payload)
       SELECT gen_random_uuid(), $1, $2, $3, 'preview-overflow-' || sample::text,
              'preview-overflow-' || sample::text, 'overflow-' || sample::text, '{"risk":true}'::jsonb
         FROM generate_series(1, 501) AS sample
       RETURNING id`,
      [superAdminScope.organizationId, superAdminScope.projectId, previewCapabilityId],
    ));
    previewSourceEventIds.push(...overflow.rows.map((row) => String(row.id)));
    const truncatedPreview = await app.inject({
      method: "GET",
      url: `/api/monitor/rules/${previewRuleId}/preview?version=1`,
      headers: { cookie },
    });
    expect(truncatedPreview.statusCode).toBe(200);
    const truncatedBody = truncatedPreview.json<{
      totalSourceEvents: number; sampledSourceEvents: number; sampleLimit: number;
      truncated: boolean; potentialAlertCount: number; samples: unknown[];
    }>();
    expect(truncatedBody).toMatchObject({ totalSourceEvents: 504, sampledSourceEvents: 500, sampleLimit: 500, truncated: true });
    expect(truncatedBody.potentialAlertCount).toBeGreaterThanOrEqual(499);
    expect(truncatedBody.samples).toHaveLength(25);
    const previewViewerLogin = await app.inject({ method: "POST", url: "/api/monitor/fixture-login", payload: { identityId: "fixture-viewer" } });
    const previewViewerCookie = String(previewViewerLogin.headers["set-cookie"]).split(";")[0];
    const viewerPreview = await app.inject({
      method: "GET",
      url: `/api/monitor/rules/${previewRuleId}/preview?version=1`,
      headers: { cookie: previewViewerCookie },
    });
    expect(viewerPreview.statusCode).toBe(403);

    const mismatchedReuse = await app.inject({
      method: "POST",
      url: `/api/monitor/rules/${createdRuleId}/versions/${ruleVersion!.version}/reviews`,
      headers: { cookie, "x-csrf-token": session.csrfToken },
      payload: {
        requestId: nextRequestId("rule-review-stale-reuse"), expectedVersion: ruleVersion!.version, decision: "approve",
        reusedCollector: { collectorId: createdCollectorId, version: collectorVersion!.version + 1, reason: "The stale version must be rejected." },
      },
    });
    expect(mismatchedReuse.statusCode).toBe(409);

    const ruleReview = await app.inject({
      method: "POST",
      url: `/api/monitor/rules/${createdRuleId}/versions/${ruleVersion!.version}/reviews`,
      headers: { cookie, "x-csrf-token": session.csrfToken },
      payload: {
        requestId: nextRequestId("rule-review"), expectedVersion: ruleVersion!.version, decision: "approve",
        reusedCollector: { collectorId: createdCollectorId, version: collectorVersion!.version, reason: "It reads the same authorized release scope and fields." },
      },
    });
    expect(ruleReview.statusCode).toBe(200);
    expect(ruleReview.json()).toMatchObject({
      reviewStatus: "APPROVED",
      reviewComment: expect.stringContaining(`复用已核验采集器 ${createdCollectorId} v${collectorVersion!.version}`),
    });

    const reuseAudit = await database.transaction(superAdminScope, (tx) => tx.query<{
      details: Record<string, unknown>;
    }>(
      `SELECT details FROM audit_log
        WHERE organization_id = $1 AND project_id = $2 AND action = 'rule.review' AND object_id = $3
          AND details->>'version' = $4 AND details ? 'reusedCollectorId'
        ORDER BY occurred_at DESC LIMIT 1`,
      [superAdminScope.organizationId, superAdminScope.projectId, createdRuleId, String(ruleVersion!.version)],
    ));
    expect(reuseAudit.rows[0]?.details).toMatchObject({
      reusedCollectorId: createdCollectorId,
      reusedCollectorVersion: collectorVersion!.version,
      reuseReason: "It reads the same authorized release scope and fields.",
    });

    const ruleActivation = await app.inject({
      method: "POST",
      url: `/api/monitor/rules/${createdRuleId}/actions`,
      headers: { cookie, "x-csrf-token": session.csrfToken },
      payload: { requestId: nextRequestId("rule-activate"), expectedVersion: ruleVersion!.version, action: "activate" },
    });
    expect(ruleActivation.statusCode).toBe(200);
    expect(ruleActivation.json()).toMatchObject({ status: "ACTIVE" });

    const event = await database.transaction(superAdminScope, async (tx) => {
      const createdEvent = await createMonitorEvent(tx, {
        eventKey: `super-admin-test-${randomUUID()}`,
        title: "Super admin synthetic event",
        objectType: "release",
        objectRef: "release-123",
        severity: "HIGH",
        ruleVersionId: ruleVersion!.id,
        collectorVersionId: collectorVersion!.id,
      });
      const createdTicket = await createTicket(tx, {
        eventId: String(createdEvent.event.id),
        title: "Super admin synthetic ticket",
        severity: "HIGH",
      });
      await createVerdict(tx, {
        eventId: String(createdEvent.event.id),
        ticketId: String(createdTicket.ticket.id),
        ruleVersionId: ruleVersion!.id,
        outcome: "RISK",
        reason: "Synthetic risk remains active for the timed silence test.",
        modelId: "super-admin-test",
        modelVersion: "1",
      });
      return { eventId: String(createdEvent.event.id), ticketId: String(createdTicket.ticket.id) };
    });
    createdEventId = event.eventId;
    createdTicketId = event.ticketId;

    const eventAction = await app.inject({
      method: "POST",
      url: `/api/monitor/events/${createdEventId}/actions`,
      headers: { cookie, "x-csrf-token": session.csrfToken },
      payload: { requestId: nextRequestId("event-review"), action: "review", reason: "Verified by the super administrator integration test." },
    });
    expect(eventAction.statusCode).toBe(201);
    expect(eventAction.json()).toMatchObject({ ticketId: createdTicketId, status: "ACKNOWLEDGED" });

    const reviewedDetail = await app.inject({
      method: "GET",
      url: `/api/monitor/events/${createdEventId}`,
      headers: { cookie },
    });
    expect(reviewedDetail.statusCode).toBe(200);
    expect(reviewedDetail.json()).toMatchObject({
      event: { status: "ACKNOWLEDGED" },
      ticket: { status: "ACKNOWLEDGED" },
    });

    const pendingNotification = await database.transaction(superAdminScope, async (tx) => {
      const notification = await createNotification(tx, {
        ticketId: createdTicketId!,
        notificationKey: `super-admin-silence-${randomUUID()}`,
        channel: "in-app",
        summary: { summary: "Pending synthetic notification.", synthetic: true },
      });
      const queued = await enqueueJob(tx, {
        id: randomUUID(),
        kind: "notification.deliver",
        aggregateType: "notification",
        aggregateId: String(notification.notification.id),
        dedupeKey: `super-admin-notification-${randomUUID()}`,
        payload: { notificationId: notification.notification.id },
        priority: 2,
      });
      return { id: String(notification.notification.id), job: queued.job };
    });
    createdNotificationId = pendingNotification.id;

    const silence = await app.inject({
      method: "POST",
      url: `/api/monitor/events/${createdEventId}/actions`,
      headers: { cookie, "x-csrf-token": session.csrfToken },
      payload: { requestId: nextRequestId("event-silence"), action: "silence", reason: "Silence synthetic alert.", silenceMinutes: 15 },
    });
    expect(silence.statusCode).toBe(201);
    const silenceBody = silence.json<{ ticketId: string; status: string; silencedUntil: string }>();
    expect(silenceBody).toMatchObject({ ticketId: createdTicketId, status: "SILENCED" });
    expect(Date.parse(silenceBody.silencedUntil)).toBeGreaterThan(Date.now());

    const silencedDetail = await app.inject({
      method: "GET",
      url: `/api/monitor/events/${createdEventId}`,
      headers: { cookie },
    });
    expect(silencedDetail.statusCode).toBe(200);
    expect(silencedDetail.json()).toMatchObject({
      event: { status: "SILENCED" },
      ticket: { status: "SILENCED", silencedUntil: silenceBody.silencedUntil },
      notifications: [expect.objectContaining({ id: pendingNotification.id, status: "SILENCED" })],
    });

    const expiryJob = await database.transaction(superAdminScope, async (tx) => {
      const expiredAt = new Date(Date.now() - 1_000).toISOString();
      const leaseToken = randomUUID();
      return tx.query<StoredJob>(
        `UPDATE jobs SET available_at = $4::timestamptz, status = 'RUNNING', lease_owner = 'test:timed-silence',
                lease_token = $5, lease_until = now() + interval '30 seconds',
                payload = jsonb_set(payload, '{silencedUntil}', to_jsonb($4::text)), version = version + 1, updated_at = now()
          WHERE organization_id = $1 AND project_id = $2 AND kind = 'ticket.silence.expire'
            AND aggregate_id = $3 AND status = 'QUEUED'
          RETURNING *`,
        [superAdminScope.organizationId, superAdminScope.projectId, createdTicketId, expiredAt, leaseToken],
      );
    });
    expect(expiryJob.rows).toHaveLength(1);
    await database.transaction(superAdminScope, (tx) => tx.query(
      "UPDATE tickets SET silenced_until = $4::timestamptz WHERE organization_id = $1 AND project_id = $2 AND id = $3",
      [superAdminScope.organizationId, superAdminScope.projectId, createdTicketId, expiryJob.rows[0]!.payload.silencedUntil],
    ));
    await processTicketSilenceExpiry(database, { ...superAdminScope, userId: "monitor-worker:timed-silence-test" }, expiryJob.rows[0]!);
    const expiredDetail = await app.inject({ method: "GET", url: `/api/monitor/events/${createdEventId}`, headers: { cookie } });
    expect(expiredDetail.statusCode).toBe(200);
    expect(expiredDetail.json()).toMatchObject({
      event: { status: "ACKNOWLEDGED" },
      ticket: { status: "ACKNOWLEDGED", silencedUntil: null },
    });
    expect(expiredDetail.json<{ notifications: Array<{ title: string; status: string }> }>().notifications)
      .toEqual(expect.arrayContaining([expect.objectContaining({ title: expect.stringContaining("静默结束，仍需关注"), status: "PENDING" })]));

    let notificationSendCount = 0;
    await expect(deliverNotification(database, superAdminScope, pendingNotification.job as StoredJob, {
      async send() {
        notificationSendCount += 1;
        return { status: "DELIVERED", deliveryRef: "unexpected-silenced-send" };
      },
    })).resolves.toEqual({ status: "SILENCED" });
    expect(notificationSendCount).toBe(0);

    const recover = await app.inject({
      method: "POST",
      url: `/api/monitor/events/${createdEventId}/actions`,
      headers: { cookie, "x-csrf-token": session.csrfToken },
      payload: { requestId: nextRequestId("event-recover"), action: "recover", reason: "Resolve synthetic alert." },
    });
    expect(recover.statusCode).toBe(201);
    // PA-14: a reported recovery waits for a recheck; it does not close the ticket.
    expect(recover.json()).toMatchObject({ ticketId: createdTicketId, status: "IN_PROGRESS" });
    const close = await app.inject({
      method: "POST",
      url: `/api/monitor/events/${createdEventId}/actions`,
      headers: { cookie, "x-csrf-token": session.csrfToken },
      payload: { requestId: nextRequestId("event-close"), action: "close", reason: "Close synthetic alert." },
    });
    expect(close.json()).toMatchObject({ ticketId: createdTicketId, status: "CLOSED" });

    const recoveredDetail = await app.inject({
      method: "GET",
      url: `/api/monitor/events/${createdEventId}`,
      headers: { cookie },
    });
    expect(recoveredDetail.statusCode).toBe(200);
    expect(recoveredDetail.json()).toMatchObject({
      event: { status: "RESOLVED" },
      ticket: { status: "CLOSED" },
    });
  });

  it("does not grant the super administrator role to viewers", async () => {
    const login = await app.inject({ method: "POST", url: "/api/monitor/fixture-login", payload: { identityId: "fixture-viewer" } });
    expect(login.statusCode).toBe(200);
    const session = login.json<{ csrfToken: string }>();
    const cookie = String(login.headers["set-cookie"]).split(";")[0];
    const denied = await app.inject({
      method: "POST",
      url: "/api/monitor/capabilities",
      headers: { cookie, "x-csrf-token": session.csrfToken },
      payload: { requestId: `viewer-denied-${randomUUID()}`, name: "Viewer should not create", sourceType: "API" },
    });
    expect(denied.statusCode).toBe(403);
    const simulatedDenied = await app.inject({
      method: "POST",
      url: "/api/monitor/simulated-user-collectors",
      headers: { cookie, "x-csrf-token": session.csrfToken },
      payload: { requestId: nextRequestId("viewer-simulated-denied"), userId: "demo-viewer" },
    });
    expect(simulatedDenied.statusCode).toBe(403);
  });
});
