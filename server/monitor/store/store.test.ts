import { isDisposableTestDatabaseUrl } from "../test-database.ts";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { MonitorDatabase, validateScope } from "./database.ts";
import { applyMigrations } from "./migrations.ts";
import {
  appendOutboxEvent,
  appendAudit,
  applyTicketAction,
  claimJobs,
  completeIdempotencyKey,
  completeJob,
  createMonitorEvent,
  createMonitorRequest,
  createOperation,
  createRuleWithVersion,
  createRuleVersion,
  createCollectorWithVersion,
  createCollectorVersion,
  createTicket,
  createVerdict,
  createEvidence,
  createNotification,
  enqueueJob,
  getHealthSummary,
  hasRegisteredActiveSkill,
  getActiveSkillSnapshot,
  getOperation,
  insertSourceEvent,
  listAudit,
  listCapabilities,
  listCollectors,
  listEvidence,
  listGaps,
  listMonitorRequests,
  listNotifications,
  listRules,
  reserveIdempotencyKey,
  reviewCollectorVersion,
  reviewRuleVersion,
  setCollectorAction,
  setRuleAction,
  updateNotificationStatus,
  upsertCapability,
  upsertGap,
  type StoreScope,
} from "./index.ts";
import {
  beginExternalSubmission,
  finishExternalSubmission,
  markExternalSubmissionUnknown,
  markStaleExternalSubmissionsUnknown,
  reserveBotApiAttempt,
} from "./repositories.ts";

const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const hasDisposableDatabase = isDisposableTestDatabaseUrl(databaseUrl);

describe("monitor store scope", () => {
  it("rejects a missing or malformed tenant scope before checkout", () => {
    expect(() => validateScope({ organizationId: "org", projectId: randomUUID(), userId: "u" })).toThrow();
  });
});

(hasDisposableDatabase ? describe : describe.skip)("monitor store PostgreSQL fixture", () => {
  const adminPool = new Pool({ connectionString: databaseUrl, max: 2, application_name: "monitorbot-store-test-admin" });
  let pool: Pool;
  let database: MonitorDatabase;
  const scopeA: StoreScope = { organizationId: randomUUID(), projectId: randomUUID(), userId: "fixture-user-a" };
  const scopeB: StoreScope = { organizationId: randomUUID(), projectId: randomUUID(), userId: "fixture-user-b" };
  const scopeC: StoreScope = { organizationId: randomUUID(), projectId: randomUUID(), userId: "fixture-health-user" };

  async function seedScope(scope: StoreScope): Promise<void> {
    await database.transaction(scope, async (tx) => {
      await tx.query("INSERT INTO organizations (id, name, slug) VALUES ($1, $2, $3)",
        [scope.organizationId, "Synthetic organization", `synthetic-${scope.organizationId}`]);
      await tx.query("INSERT INTO projects (id, organization_id, name) VALUES ($1, $2, $3)",
        [scope.projectId, scope.organizationId, `Synthetic project ${scope.projectId}`]);
      await tx.query("INSERT INTO project_memberships (organization_id, project_id, user_id, role) VALUES ($1, $2, $3, 'ADMIN')",
        [scope.organizationId, scope.projectId, scope.userId]);
    });
  }

  beforeAll(async () => {
    const version = await adminPool.query<{ version: string }>("SELECT current_setting('server_version_num') AS version");
    expect(Number(version.rows[0]?.version)).toBeGreaterThanOrEqual(180000);
    const migrations = await applyMigrations(adminPool);
    expect(migrations.applied.length + migrations.alreadyApplied.length).toBeGreaterThan(0);
    await adminPool.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'monitorbot_store_test_app') THEN
        CREATE ROLE monitorbot_store_test_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE;
      END IF;
    END $$`);
    await adminPool.query("GRANT USAGE ON SCHEMA public TO monitorbot_store_test_app");
    await adminPool.query("GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO monitorbot_store_test_app");
    const scopedUrl = new URL(databaseUrl!);
    scopedUrl.searchParams.set("options", "-c role=monitorbot_store_test_app");
    pool = new Pool({ connectionString: scopedUrl.toString(), max: 6, application_name: "monitorbot-store-tests" });
    database = new MonitorDatabase(pool);
    const role = await pool.query<{ current_user: string; session_user: string }>(
      "SELECT current_user, session_user",
    );
    expect(role.rows[0]?.current_user).toBe("monitorbot_store_test_app");
    await seedScope(scopeA);
    await seedScope(scopeB);
    await seedScope(scopeC);
  });

  afterAll(async () => {
    if (database) await database.close();
    await adminPool.end();
  });

  it("keeps requests isolated by org and project and rejects cross-scope inserts", async () => {
    const requestA = await database.transaction(scopeA, (tx) => createMonitorRequest(tx, {
      title: "Synthetic request A", description: "Fixture only", objectType: "build",
    }));
    await database.transaction(scopeB, (tx) => createMonitorRequest(tx, {
      title: "Synthetic request B", description: "Fixture only", objectType: "build",
    }));

    const visibleA = await database.transaction(scopeA, (tx) => listMonitorRequests(tx));
    expect(visibleA.map((row) => row.id)).toContain(requestA.id);
    expect(visibleA.some((row) => row.title === "Synthetic request B")).toBe(false);

    await expect(database.transaction(scopeA, (tx) => createMonitorRequest(tx, {
      title: "Cross-scope insert", description: "Must be rejected",
      id: randomUUID(),
    }).then(async () => {
      await tx.query("UPDATE monitor_requests SET organization_id = $1, project_id = $2 WHERE title = $3",
        [scopeB.organizationId, scopeB.projectId, "Cross-scope insert"]);
    }))).rejects.toThrow();
  });

  it("replays same idempotency payload and conflicts on changed payload", async () => {
    const identity = { operationType: "request.create", requestId: randomUUID(), requestSha256: "a".repeat(64) };
    const first = await database.transaction(scopeA, async (tx) => {
      const reserved = await reserveIdempotencyKey(tx, identity);
      await completeIdempotencyKey(tx, identity, { status: 201, body: { id: "synthetic-result" }, resourceType: "request" });
      return reserved;
    });
    expect(first.kind).toBe("NEW");

    const replay = await database.transaction(scopeA, (tx) => reserveIdempotencyKey(tx, identity));
    expect(replay).toMatchObject({ kind: "REPLAY", responseStatus: 201, responseBody: { id: "synthetic-result" } });

    const conflict = await database.transaction(scopeA, (tx) => reserveIdempotencyKey(tx, {
      ...identity, requestSha256: "b".repeat(64),
    }));
    expect(conflict.kind).toBe("CONFLICT");
  });

  it("reclaims expired work but rejects a stale lease token", async () => {
    const operationId = randomUUID();
    const jobId = randomUUID();
    const first = await database.transaction(scopeA, async (tx) => {
      const operation = await createOperation(tx, { id: operationId, operationType: "fixture.run" });
      await enqueueJob(tx, { id: jobId, operationId, kind: "fixture.run", aggregateType: "fixture", payload: { synthetic: true } });
      const [job] = await claimJobs(tx, { workerId: "worker-a", limit: 1, leaseMs: 60_000 });
      if (!job) throw new Error("Expected fixture job to be claimed");
      await tx.query("UPDATE jobs SET lease_until = now() - interval '1 second' WHERE id = $1", [job.id]);
      const [reclaimed] = await claimJobs(tx, { workerId: "worker-b", limit: 1, leaseMs: 60_000 });
      if (!reclaimed) throw new Error("Expected expired fixture job to be reclaimed");
      return { oldToken: job.lease_token, currentToken: reclaimed.lease_token, operationId: operation.id, jobId: job.id };
    });

    await database.transaction(scopeA, async (tx) => {
      expect(await completeJob(tx, { jobId: first.jobId, leaseToken: first.oldToken! })).toBe(false);
      expect(await completeJob(tx, { jobId: first.jobId, leaseToken: first.currentToken! })).toBe(true);
      const operation = await getOperation(tx, first.operationId);
      expect(operation?.status).toBe("DONE");
    });
  });

  it("deduplicates source and monitor events, then records ticket actions", async () => {
    const scenario = await database.transaction(scopeA, async (tx) => {
      const rule = await createRuleWithVersion(tx, {
        name: "Synthetic rule",
        content: { version: 1, definition: { condition: "fixture-only" } },
      });
      const version = (rule.versions as Array<{ id: string }>)[0];
      if (!version) throw new Error("Expected seeded rule version");
      const source = await insertSourceEvent(tx, {
        sourceId: "fixture-source", sourceEventId: randomUUID(), eventKey: "fixture-key",
        payload: { synthetic: true },
      });
      const duplicateSource = await insertSourceEvent(tx, {
        sourceId: "fixture-source", sourceEventId: source.sourceEventId,
        eventKey: "fixture-key", payload: { synthetic: true },
      });
      const eventInput = {
        eventKey: "fixture-event", sourceEventId: source.id,
        title: "Synthetic event", objectType: "build", ruleVersionId: version.id,
      };
      const event1 = await createMonitorEvent(tx, eventInput);
      const event2 = await createMonitorEvent(tx, eventInput);
      const ticket = await createTicket(tx, {
        eventId: String(event1.event.id), title: "Synthetic ticket", severity: "LOW",
      });
      const action = await applyTicketAction(tx, {
        ticketId: String(ticket.ticket.id), action: "ACKNOWLEDGE", expectedVersion: 1,
      });
      return { source, duplicateSource, event1, event2, action };
    });

    expect(scenario.duplicateSource.inserted).toBe(false);
    expect(scenario.duplicateSource.id).toBe(scenario.source.id);
    expect(scenario.event1.inserted).toBe(true);
    expect(scenario.event2.inserted).toBe(false);
    expect(scenario.event2.event.occurrenceCount).toBe(2);
    expect(scenario.action?.status).toBe("ACKNOWLEDGED");
    await expect(database.transaction(scopeA, (tx) => insertSourceEvent(tx, {
      sourceId: "fixture-source", sourceEventId: scenario.source.sourceEventId,
      eventKey: "different-key", payload: { synthetic: false },
    }))).rejects.toThrow("Source event id was reused with different content");
  });

  it("persists versions, reviews, evidence, notifications, audit, and health", async () => {
    const result = await database.transaction(scopeA, async (tx) => {
      const capability = await upsertCapability(tx, {
        id: randomUUID(), name: "Synthetic source", sourceType: "DATA_SOURCE",
        businessDomain: "release", objectType: "build", tags: ["fixture"],
      });
      const gap = await upsertGap(tx, {
        gapKey: `gap-${randomUUID()}`, kind: "PERMISSION", title: "Synthetic gap",
        reason: "Fixture only", relatedRequestIds: [],
      });
      const rule = await createRuleWithVersion(tx, {
        name: "Synthetic approved rule",
        content: { version: 1, definition: { threshold: 1 } },
      });
      const ruleVersion = (rule.versions as Array<{ id: string }>)[0];
      if (!ruleVersion) throw new Error("Expected rule version");
      const ruleReview = await reviewRuleVersion(tx, {
        ruleId: String(rule.id), version: 1, decision: "approve", comment: "Fixture approval",
      });
      const activatedRule = await setRuleAction(tx, {
        ruleId: String(rule.id), expectedCurrentVersion: 1, action: "activate",
      });
      const ruleDraft = await createRuleVersion(tx, {
        ruleId: String(rule.id), expectedCurrentVersion: 1,
        content: { version: 2, definition: { threshold: 2 } },
      });
      const prematureRuleActivation = await setRuleAction(tx, {
        ruleId: String(rule.id), expectedCurrentVersion: 2, action: "activate",
      });
      const collector = await createCollectorWithVersion(tx, {
        name: "Synthetic collector", sourceType: "FIXTURE",
        content: { version: 1, definition: { rows: [] }, cadenceSeconds: 60 },
      });
      const collectorReview = await reviewCollectorVersion(tx, {
        collectorId: String(collector.id), version: 1, decision: "approve",
      });
      const activatedCollector = await setCollectorAction(tx, {
        collectorId: String(collector.id), expectedCurrentVersion: 1, action: "activate",
      });
      const collectorDraft = await createCollectorVersion(tx, {
        collectorId: String(collector.id), expectedCurrentVersion: 1,
        content: { version: 2, definition: { rows: ["new fixture"] }, cadenceSeconds: 60 },
      });
      const prematureCollectorActivation = await setCollectorAction(tx, {
        collectorId: String(collector.id), expectedCurrentVersion: 2, action: "activate",
      });
      const source = await insertSourceEvent(tx, {
        sourceId: "fixture-source", sourceEventId: randomUUID(), eventKey: "risk-fixture",
        payload: { synthetic: true },
      });
      const event = await createMonitorEvent(tx, {
        eventKey: `risk-${randomUUID()}`, sourceEventId: source.id,
        title: "Synthetic risk", severity: "HIGH", ruleVersionId: ruleVersion.id,
      });
      const ticket = await createTicket(tx, {
        eventId: String(event.event.id), title: "Synthetic ticket", severity: "HIGH",
      });
      const verdict = await createVerdict(tx, {
        eventId: String(event.event.id), ticketId: String(ticket.ticket.id),
        ruleVersionId: ruleVersion.id, outcome: "RISK", reason: "Fixture rule matched",
        modelId: "synthetic", modelVersion: "fixture-v1",
      });
      const evidence = await createEvidence(tx, {
        eventId: String(event.event.id), ticketId: String(ticket.ticket.id),
        verdictId: String(verdict.id), sourceId: "fixture-source", capturedAt: new Date(),
        content: { synthetic: true, value: 42 }, authorizationRef: "fixture-authorized",
      });
      const notification = await createNotification(tx, {
        ticketId: String(ticket.ticket.id), notificationKey: `notice-${randomUUID()}`,
        channel: "in-app", summary: { synthetic: true, title: "Synthetic risk" },
      });
      await appendOutboxEvent(tx, {
        eventType: "notification.created", aggregateType: "notification",
        aggregateId: String(notification.notification.id), dedupeKey: `outbox-${randomUUID()}`,
        payload: { synthetic: true },
      });
      const delivered = await updateNotificationStatus(tx, {
        id: String(notification.notification.id), status: "DELIVERED", deliveryRef: "fixture-receipt",
      });
      await appendAudit(tx, {
        action: "fixture.verify", objectType: "event", objectId: String(event.event.id),
        outcome: "SUCCEEDED", details: { synthetic: true },
      });
      return {
        capability, gap, rule, ruleReview, activatedRule, ruleDraft, prematureRuleActivation,
        collector, collectorReview, activatedCollector, collectorDraft,
        prematureCollectorActivation, event, verdict, evidence, notification, delivered,
      };
    });

    expect(result.capability.status).toBe("ACTIVE");
    expect(result.gap.status).toBe("OPEN");
    expect(result.ruleReview?.reviewStatus).toBe("APPROVED");
    expect(result.activatedRule?.status).toBe("ACTIVE");
    expect(result.ruleDraft?.version).toBe(2);
    expect(result.prematureRuleActivation).toBeNull();
    expect(result.collectorReview?.reviewStatus).toBe("APPROVED");
    expect(result.activatedCollector?.status).toBe("ACTIVE");
    expect(result.collectorDraft?.version).toBe(2);
    expect(result.prematureCollectorActivation).toBeNull();
    expect(result.verdict.outcome).toBe("RISK");
    expect(result.evidence.contentSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(result.delivered?.status).toBe("DELIVERED");

    const summaries = await database.transaction(scopeA, async (tx) => ({
      capabilities: await listCapabilities(tx),
      gaps: await listGaps(tx),
      rules: await listRules(tx),
      collectors: await listCollectors(tx),
      evidence: await listEvidence(tx, { eventId: String(result.event.event.id) }),
      notifications: await listNotifications(tx),
      audit: await listAudit(tx),
      health: await getHealthSummary(tx),
    }));
    expect(summaries.capabilities.some((row) => row.id === result.capability.id)).toBe(true);
    expect(summaries.gaps.some((row) => row.id === result.gap.id)).toBe(true);
    expect(summaries.rules.some((row) => row.id === result.rule.id)).toBe(true);
    expect(summaries.collectors.some((row) => row.id === result.collector.id)).toBe(true);
    expect(summaries.evidence).toHaveLength(1);
    expect(summaries.notifications.some((row) => row.id === result.notification.notification.id)).toBe(true);
    expect(summaries.audit.some((row) => row.objectId === result.event.event.id)).toBe(true);
    expect(Number(summaries.health.openTickets)).toBeGreaterThanOrEqual(1);
  });

  it("aggregates queue, collection, Bot throttling and affected-rule health within the selected project", async () => {
    await database.transaction(scopeC, async (tx) => {
      const rule = await createRuleWithVersion(tx, {
        name: "Health synthetic affected rule",
        content: { version: 1, definition: { checks: [] } },
      });
      const ruleVersion = (rule.versions as Array<{ id: string }>)[0];
      if (!ruleVersion) throw new Error("Expected health fixture rule version");
      await createMonitorEvent(tx, {
        eventKey: `health-event-${randomUUID()}`,
        title: "Open health fixture event",
        severity: "HIGH",
        ruleVersionId: ruleVersion.id,
      });

      const successfulPoll = await enqueueJob(tx, {
        id: randomUUID(), kind: "collector.poll", aggregateType: "collector", dedupeKey: `health-success-${randomUUID()}`,
      });
      const failedPoll = await enqueueJob(tx, {
        id: randomUUID(), kind: "collector.poll", aggregateType: "collector", dedupeKey: `health-failure-${randomUUID()}`,
      });
      await tx.query("UPDATE jobs SET status = 'DONE', updated_at = now() WHERE id = $1", [successfulPoll.job.id]);
      await tx.query("UPDATE jobs SET status = 'FAILED', updated_at = now() WHERE id = $1", [failedPoll.job.id]);
      await appendAudit(tx, {
        action: "collector.poll", objectType: "collector", objectId: "health-successful-collector",
        outcome: "SUCCEEDED", details: { synthetic: true },
      });
      await appendAudit(tx, {
        action: "collector.poll", objectType: "collector", objectId: "health-failed-collector",
        outcome: "FAILED", details: { synthetic: true, errorCode: "SOURCE_UNAVAILABLE" },
      });
      await appendAudit(tx, {
        action: "collector.poll", objectType: "collector", objectId: "health-old-failed-collector",
        outcome: "FAILED", details: { synthetic: true, errorCode: "SOURCE_UNAVAILABLE" },
      });
      await tx.query(
        `UPDATE audit_log SET occurred_at = now() - interval '25 hours'
          WHERE organization_id = $1 AND project_id = $2 AND action = 'collector.poll'
            AND object_id = 'health-old-failed-collector'`,
        [tx.scope.organizationId, tx.scope.projectId],
      );

      const readyJob = await enqueueJob(tx, {
        id: randomUUID(), kind: "source.event.evaluate", aggregateType: "source_event", dedupeKey: `health-queue-${randomUUID()}`,
      });
      await tx.query(
        "UPDATE jobs SET created_at = clock_timestamp() - interval '91 seconds' WHERE id = $1",
        [readyJob.job.id],
      );
      const queueBeforeFutureJob = await getHealthSummary(tx);
      const rateLimitedJob = await enqueueJob(tx, {
        id: randomUUID(), kind: "source.event.bot_submit", aggregateType: "source_event",
        dedupeKey: `health-rate-limit-${randomUUID()}`, availableAt: new Date(Date.now() + 120_000),
      });
      await tx.query(
        "UPDATE jobs SET last_error = '{\"code\":\"BOT_API_RATE_LIMITED\"}'::jsonb WHERE id = $1",
        [rateLimitedJob.job.id],
      );
      const queueAfterFutureJob = await getHealthSummary(tx);
      expect(Number(queueAfterFutureJob.queuedJobs)).toBe(Number(queueBeforeFutureJob.queuedJobs));
      expect(Number(queueAfterFutureJob.scheduledJobs) - Number(queueBeforeFutureJob.scheduledJobs)).toBe(1);
      await appendAudit(tx, {
        action: "bot_api.attempt_rate_limited", objectType: "bot-api", objectId: "synthetic-bot",
        outcome: "DENIED", details: { synthetic: true },
      });

      const botFailure = await createOperation(tx, { operationType: "source.event.evaluate", input: { synthetic: true } });
      await tx.query(
        `UPDATE operations SET status = 'FAILED', result = $4::jsonb, error = $5::jsonb,
             updated_at = clock_timestamp() - interval '1 second'
          WHERE organization_id = $1 AND project_id = $2 AND id = $3`,
        [scopeC.organizationId, scopeC.projectId, botFailure.id,
          JSON.stringify({ botId: "synthetic-health-bot" }), JSON.stringify({ code: "BOT_BOT_FAILED" })],
      );
    });

    const ownSummary = await database.transaction(scopeC, getHealthSummary);
    const otherSummary = await database.transaction(scopeB, getHealthSummary);

    expect(Number(ownSummary.collectorPollJobs24h)).toBe(2);
    expect(Number(ownSummary.successfulCollectorPollJobs24h)).toBe(1);
    expect(Number(ownSummary.failedCollectorPollJobs24h)).toBe(1);
    expect(Number(ownSummary.collectorSuccessRate24h)).toBe(50);
    expect(Number(ownSummary.currentCollectorPollFailures)).toBe(2);
    expect(Number(ownSummary.oldestReadyJobWaitSeconds)).toBeGreaterThanOrEqual(90);
    expect(Number(ownSummary.botRateLimitedJobs)).toBe(1);
    expect(Number(ownSummary.botRateLimitEvents24h)).toBe(1);
    expect(Number(ownSummary.currentUnavailableBots)).toBe(1);
    expect(Date.parse(String(ownSummary.botNextRetryAt))).toBeGreaterThan(Date.now());
    expect(Number(ownSummary.affectedRules)).toBe(1);
    expect(Number(otherSummary.collectorPollJobs24h)).toBe(0);
    expect(Number(otherSummary.currentCollectorPollFailures)).toBe(0);
    expect(Number(otherSummary.botRateLimitedJobs)).toBe(0);
    expect(Number(otherSummary.botRateLimitEvents24h)).toBe(0);
    expect(Number(otherSummary.currentUnavailableBots)).toBe(0);
    expect(Number(otherSummary.affectedRules)).toBe(0);

    const recoveredSummary = await database.transaction(scopeC, async (tx) => {
      const botRecovery = await createOperation(tx, { operationType: "source.event.evaluate", input: { synthetic: true } });
      await tx.query(
        `UPDATE operations SET status = 'DONE', result = $4::jsonb, error = NULL,
             updated_at = clock_timestamp()
          WHERE organization_id = $1 AND project_id = $2 AND id = $3`,
        [scopeC.organizationId, scopeC.projectId, botRecovery.id, JSON.stringify({ botId: "synthetic-health-bot" })],
      );
      return getHealthSummary(tx);
    });
    expect(Number(recoveredSummary.currentUnavailableBots)).toBe(0);
  });

  it("accepts only active Skill references registered in the current project", async () => {
    const activeRef = `fixture://skill/${randomUUID()}`;
    const inactiveRef = `fixture://skill/${randomUUID()}`;
    const otherProjectRef = `fixture://skill/${randomUUID()}`;
    await database.transaction(scopeA, async (tx) => {
      await upsertCapability(tx, {
        id: randomUUID(), name: "Registered Skill", sourceType: "SKILL", sourceRef: activeRef, status: "ACTIVE",
      });
      await upsertCapability(tx, {
        id: randomUUID(), name: "Inactive Skill", sourceType: "SKILL", sourceRef: inactiveRef, status: "DISABLED",
      });
    });
    await database.transaction(scopeB, async (tx) => {
      await upsertCapability(tx, {
        id: randomUUID(), name: "Other project Skill", sourceType: "SKILL", sourceRef: otherProjectRef, status: "ACTIVE",
      });
    });

    expect(await database.transaction(scopeA, (tx) => hasRegisteredActiveSkill(tx, activeRef))).toBe(true);
    expect(await database.transaction(scopeA, (tx) => hasRegisteredActiveSkill(tx, inactiveRef))).toBe(false);
    expect(await database.transaction(scopeA, (tx) => hasRegisteredActiveSkill(tx, otherProjectRef))).toBe(false);
    expect(await database.transaction(scopeB, (tx) => hasRegisteredActiveSkill(tx, otherProjectRef))).toBe(true);
  });

  it("snapshots the active Skill content into a rule version and keeps it stable after the Skill changes", async () => {
    const capabilityId = randomUUID();
    const skillRef = `fixture://skill/${randomUUID()}`;
    const initialContent = "Review only the approved release checks.";
    const ruleId = randomUUID();

    const beforeUpdate = await database.transaction(scopeA, async (tx) => {
      await upsertCapability(tx, {
        id: capabilityId, name: "Versioned Skill", sourceType: "SKILL", sourceRef: skillRef,
        skillContent: initialContent, status: "ACTIVE",
      });
      const snapshot = await getActiveSkillSnapshot(tx, skillRef);
      expect(snapshot).toMatchObject({ skillRef, capabilityId, capabilityVersion: 1, content: initialContent });
      await createRuleWithVersion(tx, {
        id: ruleId,
        name: "Skill snapshot fixture",
        content: {
          version: 1, skillRef, skillSnapshot: snapshot,
          definition: { capabilityId: randomUUID(), objectType: "release", checks: [] },
        },
      });
      return snapshot;
    });
    expect(beforeUpdate?.contentSha256).toMatch(/^[a-f0-9]{64}$/);

    const saved = await database.transaction(scopeA, async (tx) => {
      await upsertCapability(tx, {
        id: capabilityId, name: "Versioned Skill", sourceType: "SKILL", sourceRef: skillRef,
        skillContent: "Changed guidance must affect only a new rule version.", status: "ACTIVE",
      });
      const active = await getActiveSkillSnapshot(tx, skillRef);
      const rules = await listRules(tx);
      return { active, rule: rules.find((candidate) => candidate.id === ruleId) };
    });
    expect(saved.active).toMatchObject({ capabilityVersion: 2, content: "Changed guidance must affect only a new rule version." });
    expect(saved.rule?.versions).toEqual(expect.arrayContaining([
      expect.objectContaining({
        version: 1,
        skillSnapshot: beforeUpdate,
      }),
    ]));
  });

  it("keeps business writes and their outbox intent in one rollback boundary", async () => {
    const key = randomUUID();
    await expect(database.transaction(scopeA, async (tx) => {
      await createMonitorRequest(tx, { id: key, title: "Rollback fixture", description: "synthetic" });
      await appendOutboxEvent(tx, {
        eventType: "fixture.created", aggregateType: "request", aggregateId: key,
        dedupeKey: `rollback-${key}`, payload: { synthetic: true },
      });
      throw new Error("synthetic rollback");
    })).rejects.toThrow("synthetic rollback");

    const exists = await database.transaction(scopeA, (tx) =>
      tx.query("SELECT 1 FROM monitor_requests WHERE id = $1", [key]));
    expect(exists.rowCount).toBe(0);
  });

  it("claims jobs concurrently without overlap and fails exhausted leases", async () => {
    const operationId = randomUUID();
    const jobIds = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await database.transaction(scopeA, async (tx) => {
      await createOperation(tx, { id: operationId, operationType: "fixture.parallel" });
      for (const id of jobIds) {
        await enqueueJob(tx, {
          id, operationId, kind: "fixture.parallel", aggregateType: "fixture",
          dedupeKey: id, payload: { id },
        });
      }
    });
    const [left, right] = await Promise.all([
      database.transaction(scopeA, (tx) => claimJobs(tx, { workerId: "worker-left", limit: 2, leaseMs: 60_000 })),
      database.transaction(scopeA, (tx) => claimJobs(tx, { workerId: "worker-right", limit: 2, leaseMs: 60_000 })),
    ]);
    const claimed = [...left, ...right];
    expect(claimed).toHaveLength(4);
    expect(new Set(claimed.map((job) => job.id)).size).toBe(4);

    const terminalOperationId = randomUUID();
    const terminalJobId = randomUUID();
    const exhausted = await database.transaction(scopeA, async (tx) => {
      await createOperation(tx, { id: terminalOperationId, operationType: "fixture.exhaust" });
      await enqueueJob(tx, {
        id: terminalJobId, operationId: terminalOperationId, kind: "fixture.exhaust",
        aggregateType: "fixture", maxAttempts: 1,
      });
      const [firstClaim] = await claimJobs(tx, { workerId: "worker-first", limit: 1, leaseMs: 60_000, kinds: ["fixture.exhaust"] });
      if (!firstClaim) throw new Error("Expected attempt 1");
      await tx.query("UPDATE jobs SET lease_until = now() - interval '1 second' WHERE id = $1", [terminalJobId]);
      const secondClaims = await claimJobs(tx, { workerId: "worker-second", limit: 1, leaseMs: 60_000, kinds: ["fixture.exhaust"] });
      const operation = await getOperation(tx, terminalOperationId);
      return { secondClaims, operation };
    });
    expect(exhausted.secondClaims).toHaveLength(0);
    expect(exhausted.operation?.status).toBe("FAILED");
  });

  it("durably transitions external submission before and after the HTTP call", async () => {
    const operationId = randomUUID();
    const jobId = randomUUID();
    const lease = await database.transaction(scopeA, async (tx) => {
      await createOperation(tx, { id: operationId, operationType: "fixture.external.accepted" });
      await enqueueJob(tx, { id: jobId, operationId, kind: "fixture.external.accepted", aggregateType: "fixture" });
      const [claimed] = await claimJobs(tx, { workerId: "worker-submit", limit: 1, leaseMs: 60_000, kinds: ["fixture.external.accepted"] });
      if (!claimed?.lease_token) throw new Error("Expected an external submission lease");
      return claimed.lease_token;
    });

    await database.transaction(scopeA, async (tx) => {
      expect(await beginExternalSubmission(tx, { jobId, leaseToken: "00000000-0000-4000-8000-000000000000" })).toBe(false);
      expect(await beginExternalSubmission(tx, { jobId, leaseToken: lease })).toBe(true);
      expect(await beginExternalSubmission(tx, { jobId, leaseToken: lease })).toBe(false);
      const state = await tx.query<{ job_status: string; operation_status: string; lease_token: string | null }>(
        `SELECT job.status AS job_status, operation.status AS operation_status, job.lease_token
           FROM jobs AS job JOIN operations AS operation
             ON operation.organization_id = job.organization_id AND operation.project_id = job.project_id
            AND operation.id = job.operation_id
          WHERE job.organization_id = $1 AND job.project_id = $2 AND job.id = $3`,
        [scopeA.organizationId, scopeA.projectId, jobId],
      );
      expect(state.rows[0]).toMatchObject({ job_status: "SUBMITTING", operation_status: "SUBMITTING", lease_token: null });
      expect(await claimJobs(tx, { workerId: "worker-other", limit: 1, leaseMs: 60_000, kinds: ["fixture.external.accepted"] })).toHaveLength(0);
    });

    await database.transaction(scopeA, async (tx) => {
      expect(await finishExternalSubmission(tx, {
        jobId, operationStatus: "RUNNING", result: { thread: "synthetic-thread", status: "working" },
      })).toBe(true);
      expect(await finishExternalSubmission(tx, { jobId, operationStatus: "DONE" })).toBe(false);
      expect(await markExternalSubmissionUnknown(tx, { jobId, detail: { code: "late" } })).toBe(false);
      const result = await tx.query<{ job_status: string; operation_status: string; operation_result: unknown; completed_at: Date | null }>(
        `SELECT job.status AS job_status, operation.status AS operation_status,
                operation.result AS operation_result, operation.completed_at
           FROM jobs AS job JOIN operations AS operation
             ON operation.organization_id = job.organization_id AND operation.project_id = job.project_id
            AND operation.id = job.operation_id
          WHERE job.organization_id = $1 AND job.project_id = $2 AND job.id = $3`,
        [scopeA.organizationId, scopeA.projectId, jobId],
      );
      expect(result.rows[0]).toMatchObject({ job_status: "DONE", operation_status: "RUNNING", completed_at: null });
      expect(result.rows[0]?.operation_result).toEqual({ thread: "synthetic-thread", status: "working" });
    });
  });

  it("records approval, terminal failure, and ambiguous results without automatic retry", async () => {
    const fixtures = await database.transaction(scopeA, async (tx) => {
      const result: Array<{ jobId: string; operationId: string; token: string }> = [];
      for (const [kind, operationType] of [
        ["fixture.external.approval", "fixture.external.approval"],
        ["fixture.external.failure", "fixture.external.failure"],
        ["fixture.external.unknown", "fixture.external.unknown"],
      ] as const) {
        const operationId = randomUUID();
        const jobId = randomUUID();
        await createOperation(tx, { id: operationId, operationType });
        await enqueueJob(tx, { id: jobId, operationId, kind, aggregateType: "fixture" });
        const [claimed] = await claimJobs(tx, { workerId: "worker-submit", limit: 1, leaseMs: 60_000, kinds: [kind] });
        if (!claimed?.lease_token) throw new Error(`Expected a lease for ${kind}`);
        expect(await beginExternalSubmission(tx, { jobId, leaseToken: claimed.lease_token })).toBe(true);
        result.push({ jobId, operationId, token: claimed.lease_token });
      }
      return result;
    });

    await database.transaction(scopeA, async (tx) => {
      expect(await finishExternalSubmission(tx, {
        jobId: fixtures[0]!.jobId, operationStatus: "WAITING_APPROVAL",
        result: { status: "needs_approval" },
      })).toBe(true);
      expect(await finishExternalSubmission(tx, {
        jobId: fixtures[1]!.jobId, operationStatus: "FAILED", error: { code: "BOT_UNAVAILABLE" },
      })).toBe(true);
      expect(await markExternalSubmissionUnknown(tx, {
        jobId: fixtures[2]!.jobId, detail: { code: "RESPONSE_LOST", attemptId: "synthetic-attempt" },
      })).toBe(true);
      expect(await markExternalSubmissionUnknown(tx, {
        jobId: fixtures[2]!.jobId, detail: { code: "again" },
      })).toBe(false);
      expect(await finishExternalSubmission(tx, {
        jobId: fixtures[2]!.jobId, operationStatus: "DONE",
      })).toBe(false);
      expect(await claimJobs(tx, { workerId: "worker-no-retry", limit: 10, leaseMs: 60_000,
        kinds: ["fixture.external.approval", "fixture.external.failure", "fixture.external.unknown"] })).toHaveLength(0);
    });

    const statuses = await database.transaction(scopeA, async (tx) => {
      const rows = [];
      for (const fixture of fixtures) {
        const row = await tx.query(
          `SELECT job.status AS job_status, job.last_error, operation.status AS operation_status,
                  operation.error AS operation_error, operation.completed_at
             FROM jobs AS job JOIN operations AS operation
               ON operation.organization_id = job.organization_id AND operation.project_id = job.project_id
              AND operation.id = job.operation_id
            WHERE job.organization_id = $1 AND job.project_id = $2 AND job.id = $3`,
          [scopeA.organizationId, scopeA.projectId, fixture.jobId],
        );
        rows.push(row.rows[0]);
      }
      return rows;
    });
    expect(statuses[0]).toMatchObject({ job_status: "DONE", operation_status: "WAITING_APPROVAL", completed_at: null });
    expect(statuses[1]).toMatchObject({ job_status: "DONE", operation_status: "FAILED" });
    expect(statuses[1]?.completed_at).not.toBeNull();
    expect(statuses[2]).toMatchObject({
      job_status: "SUBMIT_UNKNOWN", operation_status: "SUBMIT_UNKNOWN",
      last_error: { code: "RESPONSE_LOST", attemptId: "synthetic-attempt" },
      operation_error: { code: "RESPONSE_LOST", attemptId: "synthetic-attempt" },
    });
    expect(statuses[2]?.completed_at).toBeNull();
  });

  it("marks only stale submitting rows unknown after a worker interruption", async () => {
    const fixtures = await database.transaction(scopeA, async (tx) => {
      const result: Array<{ jobId: string; operationId: string }> = [];
      for (const kind of ["fixture.external.stale", "fixture.external.fresh"]) {
        const operationId = randomUUID();
        const jobId = randomUUID();
        await createOperation(tx, { id: operationId, operationType: kind });
        await enqueueJob(tx, { id: jobId, operationId, kind, aggregateType: "fixture" });
        const [claimed] = await claimJobs(tx, { workerId: "worker-crashed", limit: 1, leaseMs: 60_000, kinds: [kind] });
        if (!claimed?.lease_token) throw new Error(`Expected a lease for ${kind}`);
        expect(await beginExternalSubmission(tx, { jobId, leaseToken: claimed.lease_token })).toBe(true);
        result.push({ jobId, operationId });
      }
      await tx.query("UPDATE jobs SET updated_at = clock_timestamp() - interval '10 minutes' WHERE id = $1", [result[0]!.jobId]);
      return result;
    });

    const changed = await database.transaction(scopeA, (tx) =>
      markStaleExternalSubmissionsUnknown(tx, { olderThanMs: 5 * 60_000 }));
    expect(changed).toBe(1);
    const secondPass = await database.transaction(scopeA, (tx) =>
      markStaleExternalSubmissionsUnknown(tx, { olderThanMs: 5 * 60_000 }));
    expect(secondPass).toBe(0);

    const rows = await database.transaction(scopeA, async (tx) => {
      const output = [];
      for (const fixture of fixtures) {
        output.push(await tx.query(
          `SELECT job.status AS job_status, operation.status AS operation_status,
                  job.last_error, operation.error AS operation_error
             FROM jobs AS job JOIN operations AS operation
               ON operation.organization_id = job.organization_id AND operation.project_id = job.project_id
              AND operation.id = job.operation_id
            WHERE job.organization_id = $1 AND job.project_id = $2 AND job.id = $3`,
          [scopeA.organizationId, scopeA.projectId, fixture.jobId],
        ));
      }
      expect(await claimJobs(tx, { workerId: "worker-no-retry", limit: 10, leaseMs: 60_000,
        kinds: ["fixture.external.stale", "fixture.external.fresh"] })).toHaveLength(0);
      return output.map((item) => item.rows[0]);
    });
    expect(rows[0]).toMatchObject({
      job_status: "SUBMIT_UNKNOWN", operation_status: "SUBMIT_UNKNOWN",
      last_error: { code: "SUBMISSION_INTERRUPTED" }, operation_error: { code: "SUBMISSION_INTERRUPTED" },
    });
    expect(rows[1]).toMatchObject({ job_status: "SUBMITTING", operation_status: "SUBMITTING" });
  });

  it("serializes rolling-window reservations across concurrent workers per bot", async () => {
    const botId = `synthetic-bot-${randomUUID()}`;
    const reservations = await Promise.all(Array.from({ length: 9 }, (_, index) =>
      database.transaction(index % 2 === 0 ? scopeA : scopeB,
        (tx) => reserveBotApiAttempt(tx, { botId, limit: 3, windowMs: 60_000 }))));
    expect(reservations.filter((reservation) => reservation.reserved)).toHaveLength(3);
    expect(reservations.filter((reservation) => !reservation.reserved)).toHaveLength(6);
    expect(reservations.filter((reservation) => !reservation.reserved).every((reservation) => reservation.retryAfterMs > 0)).toBe(true);

    const audit = await database.transaction(scopeA, (tx) => tx.query<{ action: string; details: Record<string, unknown> }>(
      `SELECT action, details FROM audit_log WHERE organization_id = $1 AND project_id = $2
        AND object_type = 'bot-api' AND object_id = $3`,
      [scopeA.organizationId, scopeA.projectId, botId],
    ));
    const reservationsInDatabase = await database.transaction(scopeB, (tx) => tx.query<{ count: number }>(
      "SELECT count(*)::integer AS count FROM bot_api_attempts WHERE bot_key = $1", [botId],
    ));
    expect(reservationsInDatabase.rows[0]?.count).toBe(3);
    expect(audit.rows.every((row) => ["bot_api.attempt_reserved", "bot_api.attempt_rate_limited"].includes(row.action))).toBe(true);
    expect(audit.rows.every((row) => !JSON.stringify(row.details).toLowerCase().includes("apikey"))).toBe(true);
  });
});
