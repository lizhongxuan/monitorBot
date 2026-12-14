import { isDisposableTestDatabaseUrl } from "./test-database.ts";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll } from "vitest";
import { Pool } from "pg";
import { describe, expect, it } from "vitest";

import {
  InAppNotificationAdapter,
  deliverNotification,
  invokeNotificationAdapter,
  notificationAttemptTransition,
  notificationCanStartDelivery,
  reconcileInterruptedNotifications,
  type NotificationDeliveryAdapter,
  type NotificationDeliveryInput,
} from "../worker.ts";
import { MonitorDatabase } from "./store/database.ts";
import { applyMigrations } from "./store/migrations.ts";
import {
  createMonitorEvent,
  createEvidence,
  createNotification,
  createRuleWithVersion,
  createTicket,
  createVerdict,
  enqueueJob,
  insertSourceEvent,
  type StoreScope,
  type StoredJob,
} from "./store/index.ts";

const notification: NotificationDeliveryInput = {
  notificationId: "notification-fixture",
  ticketId: "ticket-fixture",
  notificationKey: "event:fixture:initial",
  channel: "in-app",
  summary: { summary: "Synthetic notice." },
};

function adapter(send: NotificationDeliveryAdapter["send"]): NotificationDeliveryAdapter {
  return { send };
}

describe("notification delivery contract", () => {
  it("uses only the configured local in-app adapter by default", async () => {
    await expect(invokeNotificationAdapter(new InAppNotificationAdapter(), notification)).resolves.toEqual({
      status: "DELIVERED",
      deliveryRef: "local-in-app:notification-fixture",
    });
  });

  it("does not report an external channel as a local in-app receipt", async () => {
    await expect(invokeNotificationAdapter(new InAppNotificationAdapter(), { ...notification, channel: "unconfigured" }))
      .resolves.toEqual({ status: "FAILED", errorCode: "CHANNEL_UNCONFIGURED" });
  });

  it("preserves a definitive adapter failure without converting it to success", async () => {
    await expect(invokeNotificationAdapter(adapter(async () => ({
      status: "FAILED", errorCode: "CHANNEL_REJECTED",
    })), notification)).resolves.toEqual({ status: "FAILED", errorCode: "CHANNEL_REJECTED" });
  });

  it("preserves unknown outcomes and converts thrown or malformed results to UNKNOWN", async () => {
    await expect(invokeNotificationAdapter(adapter(async () => ({
      status: "UNKNOWN", errorCode: "RECEIPT_TIMEOUT",
    })), notification)).resolves.toEqual({ status: "UNKNOWN", errorCode: "RECEIPT_TIMEOUT" });
    await expect(invokeNotificationAdapter(adapter(async () => { throw new Error("transport lost"); }), notification))
      .resolves.toEqual({ status: "UNKNOWN", errorCode: "ADAPTER_EXCEPTION" });
    await expect(invokeNotificationAdapter(adapter(async () => ({ status: "SENT" } as never)), notification))
      .resolves.toEqual({ status: "UNKNOWN", errorCode: "INVALID_ADAPTER_RESULT" });
  });

  it("starts a send only from PENDING and never retries a terminal or in-flight state", () => {
    expect(notificationCanStartDelivery("PENDING")).toBe(true);
    for (const status of ["SENDING", "DELIVERED", "FAILED", "UNKNOWN", "SILENCED"]) {
      expect(notificationCanStartDelivery(status)).toBe(false);
    }
  });

  it("maps an active attempt to delivered, failed, or unknown", () => {
    expect(notificationAttemptTransition("SENDING", {
      status: "DELIVERED", deliveryRef: "receipt-fixture",
    })).toEqual({ status: "DELIVERED", deliveryRef: "receipt-fixture", errorCode: null });
    expect(notificationAttemptTransition("SENDING", {
      status: "FAILED", errorCode: "CHANNEL_REJECTED",
    })).toEqual({ status: "FAILED", deliveryRef: null, errorCode: "CHANNEL_REJECTED" });
    expect(notificationAttemptTransition("SENDING", {
      status: "UNKNOWN", errorCode: "RECEIPT_TIMEOUT",
    })).toEqual({ status: "UNKNOWN", deliveryRef: null, errorCode: "RECEIPT_TIMEOUT" });
  });

  it("does not allow a late receipt to reopen a terminal result", () => {
    const delivered = { status: "DELIVERED", deliveryRef: "receipt-fixture" } as const;
    const unknown = { status: "UNKNOWN", errorCode: "RECEIPT_TIMEOUT" } as const;
    expect(notificationAttemptTransition("DELIVERED", delivered)).toBeNull();
    expect(notificationAttemptTransition("UNKNOWN", delivered)).toBeNull();
    expect(notificationAttemptTransition("FAILED", unknown)).toBeNull();
    expect(notificationAttemptTransition("PENDING", delivered)).toBeNull();
  });
});

const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const hasDisposableDatabase = isDisposableTestDatabaseUrl(databaseUrl);

(hasDisposableDatabase ? describe : describe.skip)("notification delivery persistence", () => {
  const adminPool = new Pool({ connectionString: databaseUrl, max: 2, application_name: "monitorbot-notification-test-admin" });
  const scope: StoreScope = { organizationId: randomUUID(), projectId: randomUUID(), userId: "notification-fixture-admin" };
  let pool: Pool;
  let database: MonitorDatabase;

  beforeAll(async () => {
    await applyMigrations(adminPool);
    await adminPool.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'monitorbot_notification_test_app') THEN
        CREATE ROLE monitorbot_notification_test_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE;
      END IF;
    END $$`);
    await adminPool.query("GRANT USAGE ON SCHEMA public TO monitorbot_notification_test_app");
    await adminPool.query("GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO monitorbot_notification_test_app");
    const scopedUrl = new URL(databaseUrl!);
    scopedUrl.searchParams.set("options", "-c role=monitorbot_notification_test_app");
    pool = new Pool({ connectionString: scopedUrl.toString(), max: 4, application_name: "monitorbot-notification-tests" });
    database = new MonitorDatabase(pool);
    await database.transaction(scope, async (tx) => {
      await tx.query("INSERT INTO organizations (id, name, slug) VALUES ($1, $2, $3)",
        [scope.organizationId, "Notification fixture organization", `notification-${scope.organizationId}`]);
      await tx.query("INSERT INTO projects (id, organization_id, name) VALUES ($1, $2, $3)",
        [scope.projectId, scope.organizationId, "Notification fixture project"]);
      await tx.query("INSERT INTO project_memberships (organization_id, project_id, user_id, role) VALUES ($1, $2, $3, 'ADMIN')",
        [scope.organizationId, scope.projectId, scope.userId]);
    });
  });

  afterAll(async () => {
    if (database) await database.close();
    await adminPool.end();
  });

  async function createFixtureNotification(label: string): Promise<{
    notificationId: string;
    eventId: string;
    evidenceId: string;
    verdictId: string;
    job: StoredJob;
  }> {
    return database.transaction(scope, async (tx) => {
      const rule = await createRuleWithVersion(tx, {
        name: `Synthetic notification rule ${label}`,
        content: { version: 1, definition: { objectType: "fixture" } },
      });
      const ruleVersion = (rule.versions as Array<{ id: string }>)[0];
      if (!ruleVersion) throw new Error("Expected a fixture rule version");
      const source = await insertSourceEvent(tx, {
        sourceId: "notification-fixture-source",
        sourceEventId: randomUUID(),
        eventKey: `notification-${label}-${randomUUID()}`,
        payload: { synthetic: true },
      });
      const event = await createMonitorEvent(tx, {
        eventKey: `notification-event-${label}-${randomUUID()}`,
        sourceEventId: source.id,
        title: `Synthetic notification ${label}`,
        severity: "HIGH",
        ruleVersionId: ruleVersion.id,
      });
      const ticket = await createTicket(tx, {
        eventId: String(event.event.id),
        title: `Synthetic notification ticket ${label}`,
        severity: "HIGH",
      });
      const verdictId = randomUUID();
      const evidenceId = randomUUID();
      await createVerdict(tx, {
        id: verdictId,
        eventId: String(event.event.id),
        ticketId: String(ticket.ticket.id),
        ruleVersionId: ruleVersion.id,
        outcome: "RISK",
        reason: `Synthetic ${label} risk sample.`,
        evidenceIds: [evidenceId],
      });
      await createEvidence(tx, {
        id: evidenceId,
        eventId: String(event.event.id),
        ticketId: String(ticket.ticket.id),
        verdictId,
        sourceId: "notification-fixture-source",
        sourceRef: source.sourceEventId,
        capturedAt: new Date(),
        content: {
          adapter: "fixture-source",
          schemaVersion: 1,
          fields: { "fixture.risk": true },
        },
        authorizationRef: "fixture://notification-contract",
      });
      const notification = await createNotification(tx, {
        ticketId: String(ticket.ticket.id),
        notificationKey: `notification-${label}-${randomUUID()}`,
        channel: "fixture-external",
        summary: { summary: `Synthetic ${label}`, synthetic: true },
      });
      const jobId = randomUUID();
      await enqueueJob(tx, {
        id: jobId,
        kind: "notification.deliver",
        aggregateType: "notification",
        aggregateId: String(notification.notification.id),
        dedupeKey: `notification-deliver-${label}-${randomUUID()}`,
        payload: { notificationId: notification.notification.id },
      });
      await tx.query(
        `UPDATE jobs SET status = 'RUNNING', lease_owner = 'notification-worker-fixture',
             lease_token = $2, lease_until = clock_timestamp() - interval '1 minute', attempts = 1
          WHERE organization_id = $1 AND project_id = $3 AND id = $4`,
        [scope.organizationId, randomUUID(), scope.projectId, jobId],
      );
      return {
        notificationId: String(notification.notification.id),
        eventId: String(event.event.id),
        evidenceId,
        verdictId,
        job: { id: jobId, payload: { notificationId: notification.notification.id } } as unknown as StoredJob,
      };
    });
  }

  it("records one attempt and recovers an interrupted send to UNKNOWN without retrying", async () => {
    const fixture = await createFixtureNotification("interrupted");
    let markSendStarted: (() => void) | undefined;
    let finishSend: ((value: { status: "DELIVERED"; deliveryRef: string }) => void) | undefined;
    const sendStarted = new Promise<void>((resolve) => { markSendStarted = resolve; });
    const pendingReceipt = new Promise<{ status: "DELIVERED"; deliveryRef: string }>((resolve) => { finishSend = resolve; });
    let sends = 0;
    const adapter: NotificationDeliveryAdapter = {
      async send() {
        sends += 1;
        markSendStarted?.();
        return pendingReceipt;
      },
    };

    const delivering = deliverNotification(database, scope, fixture.job, adapter);
    await sendStarted;
    const started = await database.transaction(scope, async (tx) => tx.query<{
      status: string; delivery_ref: string; attempt_count: number;
    }>("SELECT status, delivery_ref, attempt_count FROM notifications WHERE id = $1", [fixture.notificationId]));
    expect(started.rows[0]).toMatchObject({ status: "SENDING", attempt_count: 1 });
    expect(started.rows[0]?.delivery_ref).toMatch(/^attempt:/);

    await database.transaction(scope, async (tx) => {
      await tx.query("UPDATE notifications SET updated_at = clock_timestamp() - interval '2 minutes' WHERE id = $1", [fixture.notificationId]);
    });
    expect(await reconcileInterruptedNotifications(database, scope, 60_000)).toBe(1);
    const recovered = await database.transaction(scope, async (tx) => tx.query<{
      status: string; delivery_ref: string | null; attempt_count: number; last_error: string | null;
    }>("SELECT status, delivery_ref, attempt_count, last_error FROM notifications WHERE id = $1", [fixture.notificationId]));
    expect(recovered.rows[0]).toMatchObject({
      status: "UNKNOWN", delivery_ref: null, attempt_count: 1, last_error: "NOTIFICATION_DELIVERY_INTERRUPTED",
    });

    finishSend?.({ status: "DELIVERED", deliveryRef: "late-fixture-receipt" });
    await expect(delivering).resolves.toMatchObject({ status: "UNKNOWN" });
    await expect(deliverNotification(database, scope, fixture.job, adapter)).resolves.toEqual({ status: "UNKNOWN" });
    expect(sends).toBe(1);
  });

  it("reconciles the original ambiguous attempt by read-only receipt lookup, even with competing checks", async () => {
    const { notificationId, job } = await createFixtureNotification("receipt");
    let sends = 0;
    let queries = 0;
    const channel = "fixture-external";
    const adapter: NotificationDeliveryAdapter = {
      async send(input) {
        sends++;
        expect(input).toMatchObject({ notificationId, channel, attempt: 1 });
        return { status: "UNKNOWN", errorCode: "RECEIPT_TIMEOUT" };
      },
      async lookupReceipt(identity) {
        queries++;
        const receipt = { ...identity, status: "DELIVERED" as const, deliveryRef: "mock-receipt" };
        switch (queries) {
          case 1: throw new Error("synthetic query timeout");
          case 2: return { status: "UNKNOWN" };
          case 3: return { ...receipt, notificationId: randomUUID() };
          case 4: return { ...receipt, attempt: 2 };
          case 5: return { ...receipt, channel: "different-channel" };
          case 6: return { ...receipt, deliveryRef: " " };
          default: return receipt;
        }
      },
    };
    const inspect = () => deliverNotification(database, scope, job, adapter);
    expect(await inspect()).toEqual({ status: "UNKNOWN", errorCode: "RECEIPT_TIMEOUT" });
    expect(queries).toBe(0);
    for (let i = 0; i < 6; i++) expect(await inspect()).toEqual({ status: "UNKNOWN" });
    // A different adapter without read access cannot use a new send to guess the outcome.
    expect(await deliverNotification(database, scope, job)).toEqual({ status: "UNKNOWN" });
    expect(queries).toBe(6);
    expect(await Promise.all([inspect(), inspect()])).toEqual([{ status: "DELIVERED" }, { status: "DELIVERED" }]);
    const atDelivery = queries;
    expect(await inspect()).toEqual({ status: "DELIVERED" });
    expect(queries).toBe(atDelivery);
    expect(sends).toBe(1);
    const row = await database.transaction(scope, async tx => (await tx.query(
      `SELECT n.id, n.status, n.delivery_ref, n.attempt_count, n.last_error, n.sent_at IS NOT NULL AS confirmed,
              (SELECT count(*)::int FROM audit_log WHERE object_id=n.id::text AND action='notification.receipt.delivered') AS audits,
              (SELECT count(*)::int FROM outbox_events WHERE aggregate_id=n.id AND event_type='monitor.notification.delivered') AS receipts
         FROM notifications n WHERE n.id=$1`, [notificationId],
    )).rows[0]);
    expect(row).toEqual({ id: notificationId, status: "DELIVERED", delivery_ref: "mock-receipt",
      attempt_count: 1, last_error: null, confirmed: true, audits: 1, receipts: 1 });
  });

  it("persists a definitive failure and does not automatically send it again", async () => {
    const fixture = await createFixtureNotification("failure");
    let sends = 0;
    const adapter: NotificationDeliveryAdapter = {
      async send() {
        sends += 1;
        return { status: "FAILED", errorCode: "CHANNEL_REJECTED" };
      },
    };
    await expect(deliverNotification(database, scope, fixture.job, adapter)).resolves.toMatchObject({
      status: "FAILED", errorCode: "CHANNEL_REJECTED",
    });
    const saved = await database.transaction(scope, async (tx) => tx.query<{ status: string; attempt_count: number; last_error: string | null }>(
      "SELECT status, attempt_count, last_error FROM notifications WHERE id = $1", [fixture.notificationId],
    ));
    expect(saved.rows[0]).toMatchObject({ status: "FAILED", attempt_count: 1, last_error: "CHANNEL_REJECTED" });
    await expect(deliverNotification(database, scope, fixture.job, adapter)).resolves.toEqual({ status: "FAILED" });
    expect(sends).toBe(1);
  });

  it("keeps the same risk evidence chain when a notification channel adapter is replaced", async () => {
    const fixture = await createFixtureNotification("replacement-channel");
    let receivedChannel = "";
    const replacementAdapter: NotificationDeliveryAdapter = {
      async send(input) {
        receivedChannel = input.channel;
        return { status: "DELIVERED", deliveryRef: "fixture-replacement:receipt-1" };
      },
    };

    await expect(deliverNotification(database, scope, fixture.job, replacementAdapter)).resolves.toEqual({
      status: "DELIVERED",
    });

    const saved = await database.transaction(scope, async (tx) => tx.query<{
      status: string;
      channel: string;
      deliveryRef: string | null;
      eventId: string;
      verdictId: string;
      outcome: string;
      verdictEvidenceIds: string[];
      evidenceId: string;
      evidenceEventId: string;
      evidenceVerdictId: string;
      evidenceContent: { adapter?: unknown; schemaVersion?: unknown; fields?: Record<string, unknown> };
    }>(
      `SELECT notification.status, notification.channel,
              notification.delivery_ref AS "deliveryRef", ticket.event_id AS "eventId",
              verdict.id AS "verdictId", verdict.outcome, verdict.evidence_ids AS "verdictEvidenceIds",
              evidence.id AS "evidenceId", evidence.event_id AS "evidenceEventId",
              evidence.verdict_id AS "evidenceVerdictId", evidence.content AS "evidenceContent"
         FROM notifications AS notification
         JOIN tickets AS ticket
           ON ticket.organization_id = notification.organization_id
          AND ticket.project_id = notification.project_id AND ticket.id = notification.ticket_id
         JOIN verdicts AS verdict
           ON verdict.organization_id = ticket.organization_id
          AND verdict.project_id = ticket.project_id AND verdict.event_id = ticket.event_id
         JOIN evidence
           ON evidence.organization_id = verdict.organization_id
          AND evidence.project_id = verdict.project_id AND evidence.event_id = verdict.event_id
          AND evidence.verdict_id = verdict.id
        WHERE notification.organization_id = $1 AND notification.project_id = $2
          AND notification.id = $3 AND verdict.id = $4 AND evidence.id = $5`,
      [scope.organizationId, scope.projectId, fixture.notificationId, fixture.verdictId, fixture.evidenceId],
    ));
    expect(receivedChannel).toBe("fixture-external");
    expect(saved.rows).toHaveLength(1);
    expect(saved.rows[0]).toMatchObject({
      status: "DELIVERED",
      channel: "fixture-external",
      deliveryRef: "fixture-replacement:receipt-1",
      eventId: fixture.eventId,
      verdictId: fixture.verdictId,
      outcome: "RISK",
      verdictEvidenceIds: [fixture.evidenceId],
      evidenceId: fixture.evidenceId,
      evidenceEventId: fixture.eventId,
      evidenceVerdictId: fixture.verdictId,
      evidenceContent: {
        adapter: "fixture-source",
        schemaVersion: 1,
        fields: { "fixture.risk": true },
      },
    });
  });
});
