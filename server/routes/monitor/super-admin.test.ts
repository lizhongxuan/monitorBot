import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { AppConfig } from "../../config.ts";
import { createMonitorApp } from "../../main.ts";
import { seedLocalFixture } from "../../monitor/seed.ts";
import { createMonitorEvent, createNotification, createTicket, enqueueJob } from "../../monitor/store/repositories.ts";
import type { StoredJob } from "../../monitor/store/types.ts";
import { MonitorDatabase } from "../../monitor/store/database.ts";
import { applyMigrations } from "../../monitor/store/migrations.ts";
import { deliverNotification } from "../../worker.ts";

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
  const requestResourceIds: string[] = [];
  let createdCapabilityId: string | undefined;
  let simulatedCapabilityId: string | undefined;
  let createdRuleId: string | undefined;
  let createdCollectorId: string | undefined;
  let simulatedCollectorId: string | undefined;
  let createdEventId: string | undefined;
  let createdTicketId: string | undefined;
  let createdNotificationId: string | undefined;
  let createdNotificationJobId: string | undefined;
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
        if (createdEventId) {
          await tx.query("DELETE FROM ticket_actions WHERE organization_id = $1 AND project_id = $2 AND ticket_id = $3", [superAdminScope.organizationId, superAdminScope.projectId, createdTicketId]);
          if (createdNotificationId) {
            await tx.query("DELETE FROM outbox_events WHERE organization_id = $1 AND project_id = $2 AND aggregate_type = 'notification' AND aggregate_id = $3", [superAdminScope.organizationId, superAdminScope.projectId, createdNotificationId]);
          }
          if (createdNotificationJobId) {
            await tx.query("DELETE FROM jobs WHERE organization_id = $1 AND project_id = $2 AND id = $3", [superAdminScope.organizationId, superAdminScope.projectId, createdNotificationJobId]);
          }
          if (createdNotificationId) {
            await tx.query("DELETE FROM notifications WHERE organization_id = $1 AND project_id = $2 AND id = $3", [superAdminScope.organizationId, superAdminScope.projectId, createdNotificationId]);
          }
          await tx.query("DELETE FROM tickets WHERE organization_id = $1 AND project_id = $2 AND id = $3", [superAdminScope.organizationId, superAdminScope.projectId, createdTicketId]);
          await tx.query("DELETE FROM monitor_events WHERE organization_id = $1 AND project_id = $2 AND id = $3", [superAdminScope.organizationId, superAdminScope.projectId, createdEventId]);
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
        if (requestResourceIds.length > 0) {
          await tx.query("DELETE FROM monitor_requests WHERE organization_id = $1 AND project_id = $2 AND id = ANY($3::uuid[])", [superAdminScope.organizationId, superAdminScope.projectId, requestResourceIds]);
        }
        const objectIds = [createdCapabilityId, simulatedCapabilityId, createdRuleId, createdCollectorId, simulatedCollectorId, createdEventId, createdNotificationId, ...requestResourceIds].filter((id): id is string => Boolean(id));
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

    const created = await app.inject({
      method: "POST",
      url: "/api/monitor/capabilities",
      headers: { cookie, "x-csrf-token": session.csrfToken },
      payload: { requestId: nextRequestId("capability"), name: "Super admin test capability", sourceType: "API" },
    });
    expect(created.statusCode).toBe(201);
    createdCapabilityId = created.json<{ id: string }>().id;

    const listed = await app.inject({ method: "GET", url: "/api/monitor/capabilities", headers: { cookie } });
    const items = listed.json<{ items: Array<{ id: string }> }>().items;
    expect(items.some((item) => item.id === createdCapabilityId)).toBe(true);
    expect(items.some((item) => item.id === otherCapabilityId)).toBe(false);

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

    const collector = await app.inject({
      method: "POST",
      url: "/api/monitor/collectors",
      headers: { cookie, "x-csrf-token": session.csrfToken },
      payload: {
        requestId: nextRequestId("collector"),
        name: "Super admin synthetic collector",
        sourceType: "DATA_SOURCE",
        cadenceSeconds: 60,
        definition: { capabilityId: "10000000-0000-4000-8000-000000000001", objectType: "release", sampleEvents: [] },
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

    const rule = await app.inject({
      method: "POST",
      url: "/api/monitor/rules",
      headers: { cookie, "x-csrf-token": session.csrfToken },
      payload: {
        requestId: nextRequestId("rule"),
        name: "Super admin synthetic rule",
        definition: {
          capabilityId: "10000000-0000-4000-8000-000000000001",
          objectType: "super_admin_test_event",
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

    const ruleReview = await app.inject({
      method: "POST",
      url: `/api/monitor/rules/${createdRuleId}/versions/${ruleVersion!.version}/reviews`,
      headers: { cookie, "x-csrf-token": session.csrfToken },
      payload: { requestId: nextRequestId("rule-review"), expectedVersion: ruleVersion!.version, decision: "approve" },
    });
    expect(ruleReview.statusCode).toBe(200);
    expect(ruleReview.json()).toMatchObject({ reviewStatus: "APPROVED" });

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
        objectType: "super_admin_test_event",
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
    createdNotificationJobId = pendingNotification.job.id;

    const silence = await app.inject({
      method: "POST",
      url: `/api/monitor/events/${createdEventId}/actions`,
      headers: { cookie, "x-csrf-token": session.csrfToken },
      payload: { requestId: nextRequestId("event-silence"), action: "silence", reason: "Silence synthetic alert." },
    });
    expect(silence.statusCode).toBe(201);
    expect(silence.json()).toMatchObject({ ticketId: createdTicketId, status: "SILENCED" });

    const silencedDetail = await app.inject({
      method: "GET",
      url: `/api/monitor/events/${createdEventId}`,
      headers: { cookie },
    });
    expect(silencedDetail.statusCode).toBe(200);
    expect(silencedDetail.json()).toMatchObject({
      event: { status: "SILENCED" },
      ticket: { status: "SILENCED" },
      notifications: [expect.objectContaining({ id: pendingNotification.id, status: "SILENCED" })],
    });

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
    expect(recover.json()).toMatchObject({ ticketId: createdTicketId, status: "RESOLVED" });

    const recoveredDetail = await app.inject({
      method: "GET",
      url: `/api/monitor/events/${createdEventId}`,
      headers: { cookie },
    });
    expect(recoveredDetail.statusCode).toBe(200);
    expect(recoveredDetail.json()).toMatchObject({
      event: { status: "RESOLVED" },
      ticket: { status: "RESOLVED" },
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
