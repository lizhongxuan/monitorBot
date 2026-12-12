import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Pool } from "pg";

import { loadConfig } from "./config.ts";
import { createPool, verifyPostgres18 } from "./db.ts";
import { fixtureIdentities } from "./monitor/auth.ts";
import { seedLocalFixture } from "./monitor/seed.ts";
import type { Actor } from "./monitor/domain.ts";
import { MonitorDatabase } from "./monitor/store/database.ts";
import {
  appendAudit,
  appendOutboxEvent,
  claimJobs,
  completeJob,
  createCollectorWithVersion,
  createCollectorVersion,
  createEvidence,
  createMonitorEvent,
  createNotification,
  createOperation,
  createRuleWithVersion,
  createRuleVersion,
  createTicket,
  createVerdict,
  enqueueJob,
  getMonitorRequest,
  insertSourceEvent,
  listCapabilities,
  listCollectors,
  listGaps,
  listMonitorRequests,
  listRules,
  markSubmissionUnknown,
  rescheduleJob,
  updateNotificationStatus,
  updateMonitorRequestStatus,
  upsertGap,
} from "./monitor/store/repositories.ts";
import type { StoreScope, StoredJob } from "./monitor/store/types.ts";

const workerId = `monitor-worker:${process.pid}:${randomUUID()}`;
const pollMs = Number(process.env.WORKER_POLL_MS ?? 500);
const leaseMs = 30_000;

function fixtureScopes(): StoreScope[] {
  const seen = new Set<string>();
  return fixtureIdentities.flatMap((identity) => {
    const key = `${identity.organizationId}:${identity.projectId}`;
    if (seen.has(key)) return [];
    seen.add(key);
    return [{ organizationId: identity.organizationId, projectId: identity.projectId, userId: "system:monitor-worker" }];
  });
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function safeText(value: unknown, max = 500): string {
  return typeof value === "string" ? value.slice(0, max) : "";
}

function getPath(value: unknown, path: unknown): unknown {
  if (typeof path !== "string" || !path || path.length > 200) return undefined;
  let current: unknown = value;
  for (const part of path.split(".")) {
    if (!part || ["__proto__", "prototype", "constructor"].includes(part) || !current || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

type VerdictResult = { outcome: "PASS" | "RISK" | "UNKNOWN"; reason: string };

function evaluateDefinition(definition: unknown, payload: Record<string, unknown>): VerdictResult {
  const checks = record(definition).checks;
  if (!Array.isArray(checks) || checks.length === 0) return { outcome: "UNKNOWN", reason: "规则版本没有可执行的受限检查项。" };
  const results: VerdictResult[] = [];
  for (const raw of checks.slice(0, 100)) {
    const check = record(raw);
    const actual = getPath(payload, check.field);
    const expected = check.value;
    let matched: boolean | undefined;
    switch (check.operator) {
      case "exists": matched = actual !== undefined && actual !== null; break;
      case "equals": matched = actual === expected; break;
      case "not_equals": matched = actual !== expected; break;
      case "contains": matched = Array.isArray(actual) ? actual.includes(expected) : typeof actual === "string" && typeof expected === "string" ? actual.includes(expected) : undefined; break;
      default: matched = undefined;
    }
    if (matched === undefined) {
      results.push({ outcome: "UNKNOWN", reason: safeText(check.reason) || "检查项缺少可判定字段或使用了不支持的操作符。" });
    } else if (matched && (check.outcome === "PASS" || check.outcome === "RISK" || check.outcome === "UNKNOWN")) {
      results.push({ outcome: check.outcome, reason: safeText(check.reason) || "命中规则检查项。" });
    }
  }
  if (results.some((result) => result.outcome === "RISK")) return results.find((result) => result.outcome === "RISK")!;
  if (results.some((result) => result.outcome === "UNKNOWN")) return results.find((result) => result.outcome === "UNKNOWN")!;
  if (results.some((result) => result.outcome === "PASS")) return results.find((result) => result.outcome === "PASS")!;
  return { outcome: "UNKNOWN", reason: "没有检查项与当前证据匹配。" };
}

function requestGroupKey(row: Record<string, unknown>): string | null {
  return typeof row.groupKey === "string" ? row.groupKey : null;
}

async function trialRequest(database: MonitorDatabase, scope: StoreScope, job: StoredJob): Promise<Record<string, unknown>> {
  const requestId = safeText(record(job.payload).requestId, 80);
  return database.transaction(scope, async (tx) => {
    const request = await getMonitorRequest(tx, requestId);
    if (!request) return { status: "FAILED", reason: "需求记录不存在。" };
    const groupKey = requestGroupKey(request);
    const related = (await listMonitorRequests(tx, { limit: 200 }))
      .filter((item) => item.groupKey === groupKey);
    const requestIds = related.map((item) => String(item.id));
    const capabilities = await listCapabilities(tx, { limit: 200, objectType: String(request.objectType ?? "") });
    const scopeDescription = record(request.scope).description;
    const available = capabilities.find((capability) => {
      if (capability.status !== "ACTIVE") return false;
      if (capability.objectType && capability.objectType !== request.objectType) return false;
      const capScope = record(capability.scope).description;
      return !scopeDescription || !capScope || capScope === scopeDescription;
    });
    const groupId = groupKey ?? String(request.id);
    const gapKey = `request-capability:${groupId}`;
    const gaps: string[] = [];
    if (!available) {
      const gap = await upsertGap(tx, {
        gapKey,
        kind: "PERMISSION",
        title: `缺少 ${String(request.objectType)} 数据能力`,
        reason: "能力目录中没有与需求对象和范围匹配的已启用数据源。",
        impact: "无法验证需求中的监控目标；不能把缺少数据解释为没有风险。",
        recommendation: "由管理员登记并验证最小范围的数据源或样本能力，再按原范围复检。",
        relatedRequestIds: requestIds,
        evidence: [{ kind: "capability_lookup", objectType: request.objectType, scope: request.scope }],
      });
      gaps.push(String(gap.id));
    } else {
      const existingGap = (await listGaps(tx, { limit: 200 })).find((candidate) => candidate.gapKey === gapKey);
      if (existingGap && existingGap.status !== "RESOLVED") {
        await upsertGap(tx, {
          id: String(existingGap.id), gapKey, kind: String(existingGap.kind), title: String(existingGap.title),
          reason: String(existingGap.reason), impact: String(existingGap.impact ?? ""), recommendation: String(existingGap.recommendation ?? ""),
          relatedRequestIds: requestIds, evidence: Array.isArray(existingGap.evidence) ? existingGap.evidence : [], status: "RESOLVED",
        });
      }
    }

    const rules = await listRules(tx);
    const ruleName = `自动草稿 · ${String(request.title).slice(0, 140)}`;
    const ruleDefinition = {
      origin: "local_synthetic_trial",
      objectType: request.objectType,
      ...(available ? { capabilityId: available.id } : {}),
      checks: [
        { id: "risk-flag-true", field: "riskFlag", operator: "equals", value: true, outcome: "RISK", reason: "来源证据将该对象标记为需要关注。" },
        { id: "risk-flag-false", field: "riskFlag", operator: "equals", value: false, outcome: "PASS", reason: "来源证据明确标记为无风险。" },
      ],
    };
    const rulePolicy = { channel: "in-app", mode: "manual-review" };
    let rule = rules.find((candidate) => candidate.summary === `request-group:${groupId}`);
    if (!rule) {
      rule = await createRuleWithVersion(tx, {
        name: ruleName,
        summary: `request-group:${groupId}`,
        content: {
          version: 1,
          severity: "HIGH",
          skillRef: "fixture://release-risk-review",
          definition: ruleDefinition,
          notificationPolicy: rulePolicy,
        },
      });
    } else if (available) {
      const versions = Array.isArray(rule.versions) ? rule.versions as Array<Record<string, unknown>> : [];
      const currentVersion = Number(rule.currentVersion ?? 1);
      const currentDefinition = record(versions.find((version) => Number(version.version) === currentVersion)?.definition);
      if (currentDefinition.capabilityId !== available.id) {
        const next = await createRuleVersion(tx, {
          ruleId: String(rule.id), expectedCurrentVersion: currentVersion,
          content: { version: currentVersion + 1, severity: "HIGH", skillRef: "fixture://release-risk-review", definition: ruleDefinition, notificationPolicy: rulePolicy },
        });
        if (!next) throw new Error("RULE_VERSION_CONFLICT");
        rule = { ...rule, currentVersion: currentVersion + 1, versions: [...versions, next] };
      }
    }

    const collectors = await listCollectors(tx);
    const collectorName = `自动采集器 · ${groupId.slice(0, 12)}`;
    let collector = collectors.find((candidate) => candidate.name === collectorName);
    if (!collector) {
      collector = await createCollectorWithVersion(tx, {
        name: collectorName,
        sourceType: "DATA_SOURCE",
        content: {
          version: 1,
          cadenceSeconds: 60,
          definition: {
            origin: "local_synthetic_trial",
            objectType: request.objectType,
            ...(available ? { capabilityId: available.id } : {}),
            timeWindow: request.timeWindow,
            sampleEvents: [],
          },
        },
      });
    } else if (available) {
      const versions = Array.isArray(collector.versions) ? collector.versions as Array<Record<string, unknown>> : [];
      const currentVersion = Number(collector.currentVersion ?? 1);
      const currentDefinition = record(versions.find((version) => Number(version.version) === currentVersion)?.definition);
      if (currentDefinition.capabilityId !== available.id) {
        const next = await createCollectorVersion(tx, {
          collectorId: String(collector.id), expectedCurrentVersion: currentVersion,
          content: {
            version: currentVersion + 1,
            cadenceSeconds: 60,
            definition: { origin: "local_synthetic_trial", objectType: request.objectType, capabilityId: available.id, timeWindow: request.timeWindow, sampleEvents: [] },
          },
        });
        if (!next) throw new Error("COLLECTOR_VERSION_CONFLICT");
        collector = { ...collector, currentVersion: currentVersion + 1, versions: [...versions, next] };
      }
    }

    const finalStatus = available ? "READY" : "NEEDS_CLARIFICATION";
    for (const item of related.length ? related : [request]) {
      const current = Number(item.version ?? request.version);
      await updateMonitorRequestStatus(tx, { id: String(item.id), status: finalStatus, expectedVersion: current });
    }
    await appendAudit(tx, { action: "request.trial.complete", objectType: "request", objectId: requestId, outcome: "SUCCEEDED", details: { status: available ? "READY" : "GAPS", capabilityId: available?.id ?? null, gapIds: gaps, ruleId: rule.id } });
    return { status: available ? "READY" : "GAPS", capabilityId: available?.id ?? null, gapIds: gaps, ruleId: rule.id, ruleVersion: rule.currentVersion, collectorId: collector.id, collectorVersion: collector.currentVersion, collectorName };
  });
}

async function recheckGap(database: MonitorDatabase, scope: StoreScope, job: StoredJob): Promise<Record<string, unknown>> {
  const gapId = safeText(record(job.payload).gapId, 80);
  return database.transaction(scope, async (tx) => {
    const gap = (await listGaps(tx, { limit: 200 })).find((item) => item.id === gapId);
    if (!gap) return { status: "FAILED", reason: "缺口记录不存在。" };
    const requestIds = Array.isArray(gap.requestIds) ? gap.requestIds.filter((id): id is string => typeof id === "string") : [];
    const requests = await listMonitorRequests(tx, { limit: 200 });
    const request = requests.find((candidate) => requestIds.includes(String(candidate.id)));
    const capabilities = await listCapabilities(tx, { limit: 200, objectType: String(request?.objectType ?? "") });
    const scopeDescription = record(request?.scope).description;
    const available = capabilities.some((capability) => capability.status === "ACTIVE"
      && (!capability.objectType || capability.objectType === request?.objectType)
      && (!scopeDescription || !record(capability.scope).description || record(capability.scope).description === scopeDescription));
    const updated = await upsertGap(tx, {
      id: gapId, gapKey: String(gap.gapKey), kind: String(gap.kind), title: String(gap.title),
      reason: available ? "复检通过：范围内已发现启用的数据能力。" : String(gap.reason),
      impact: String(gap.impact ?? ""), recommendation: String(gap.recommendation ?? ""),
      relatedRequestIds: requestIds, evidence: [{ kind: "capability_recheck", available, checkedAt: new Date().toISOString() }],
      status: available ? "RESOLVED" : "OPEN",
    });
    if (available) {
      for (const candidate of requests.filter((item) => requestIds.includes(String(item.id)))) {
        await updateMonitorRequestStatus(tx, { id: String(candidate.id), status: "READY", expectedVersion: Number(candidate.version) });
      }
    }
    await appendAudit(tx, { action: "gap.recheck.complete", objectType: "gap", objectId: gapId, outcome: "SUCCEEDED", details: { available, status: updated.status } });
    return { status: updated.status, available };
  });
}

async function evaluateSourceEvent(database: MonitorDatabase, scope: StoreScope, job: StoredJob): Promise<Record<string, unknown>> {
  const payload = record(job.payload);
  const sourceEventId = safeText(payload.sourceEventId, 80);
  const objectType = safeText(payload.objectType, 120);
  const objectRef = safeText(payload.objectRef, 500);
  return database.transaction(scope, async (tx) => {
    const sourceResult = await tx.query<Record<string, unknown>>(
      `SELECT id, source_id AS "sourceId", source_event_id AS "sourceEventId", payload, happened_at AS "happenedAt"
         FROM source_events WHERE organization_id = $1 AND project_id = $2 AND id = $3`,
      [scope.organizationId, scope.projectId, sourceEventId],
    );
    const source = sourceResult.rows[0];
    if (!source) return { status: "FAILED", reason: "来源事件不存在。" };
    const eventPayload = record(source.payload);
    const rules = await listRules(tx);
    const activeRules = rules.filter((item) => item.status === "ACTIVE" && Array.isArray(item.versions));
    const matching: Array<{ config: Record<string, unknown>; version: Record<string, unknown> }> = [];
    for (const config of activeRules) {
      const versions = config.versions as unknown[];
      const chosen = versions.map(record).find((version) => Number(version.version) === Number(config.approvedVersion) && version.status === "APPROVED");
      if (!chosen) continue;
      const definition = record(chosen.definition);
      if (!definition.objectType || definition.objectType === objectType) matching.push({ config, version: chosen });
    }
    if (!matching.length) return { status: "GAPS", reason: "没有已批准并启用的匹配规则，来源事件已保留。" };

    const results: Array<{ eventId: string; outcome: string }> = [];
    for (const { config, version } of matching) {
      const ruleVersionId = safeText(version.id, 80);
      if (!ruleVersionId) continue;
      const definition = record(version.definition);
      const verdict = evaluateDefinition(definition, eventPayload);
      const event = await createMonitorEvent(tx, {
        eventKey: `${source.id}:${ruleVersionId}`,
        sourceEventId: String(source.id),
        title: `${objectType} · ${objectRef}`,
        objectType,
        objectRef,
        severity: safeText(version.severity, 20) || "MEDIUM",
        ruleVersionId,
        ...(source.happenedAt instanceof Date ? { observedAt: source.happenedAt } : {}),
      });
      if (!event.inserted) {
        results.push({ eventId: String(event.event.id), outcome: verdict.outcome });
        continue;
      }
      if (verdict.outcome === "PASS") {
        await tx.query(`UPDATE monitor_events SET status = 'RESOLVED' WHERE organization_id = $1 AND project_id = $2 AND id = $3`, [scope.organizationId, scope.projectId, event.event.id]);
      }
      const ticketResult = verdict.outcome === "PASS" ? null : await createTicket(tx, {
        eventId: String(event.event.id),
        businessKey: "primary",
        title: verdict.outcome === "RISK" ? `需处置：${objectRef}` : `待确认：${objectRef}`,
        severity: safeText(version.severity, 20) || "MEDIUM",
      });
      const verdictRow = await createVerdict(tx, {
        eventId: String(event.event.id),
        ...(ticketResult ? { ticketId: String(ticketResult.ticket.id) } : {}),
        ruleVersionId,
        outcome: verdict.outcome,
        reason: verdict.reason,
        evidenceIds: [],
        modelId: "deterministic-rule-evaluator",
        modelVersion: "1",
      });
      const evidence = await createEvidence(tx, {
        eventId: String(event.event.id),
        ...(ticketResult ? { ticketId: String(ticketResult.ticket.id) } : {}),
        verdictId: String(verdictRow.id),
        sourceId: String(source.sourceId),
        sourceRef: String(source.sourceEventId),
        capturedAt: source.happenedAt instanceof Date ? source.happenedAt : new Date(),
        content: { summary: safeText(eventPayload.summary) || `已接收 ${objectType} 的合成来源证据。`, fields: Object.keys(eventPayload).filter((key) => !["__proto__", "prototype", "constructor"].includes(key)).slice(0, 40) },
        authorizationRef: `project:${scope.projectId}`,
      });
      await tx.query(`UPDATE verdicts SET evidence_ids = ARRAY[$4::uuid] WHERE organization_id = $1 AND project_id = $2 AND id = $3`, [scope.organizationId, scope.projectId, verdictRow.id, evidence.id]);
      if (ticketResult && verdict.outcome !== "PASS") {
        const notification = await createNotification(tx, {
          ticketId: String(ticketResult.ticket.id),
          notificationKey: `event:${event.event.id}:initial`,
          channel: "in-app",
          summary: { summary: `${verdict.outcome === "RISK" ? "确认风险" : "待确认"}：${objectRef}`, outcome: verdict.outcome, reason: verdict.reason, evidenceAt: new Date().toISOString() },
        });
        await appendOutboxEvent(tx, {
          eventType: "monitor.notification.created",
          aggregateType: "notification",
          aggregateId: String(notification.notification.id),
          dedupeKey: `notification.created:${notification.notification.id}`,
          payload: { notificationId: notification.notification.id },
        });
        await enqueueJob(tx, {
          id: randomUUID(),
          kind: "notification.deliver",
          aggregateType: "notification",
          aggregateId: String(notification.notification.id),
          dedupeKey: `notification.deliver:${notification.notification.id}`,
          payload: { notificationId: notification.notification.id },
          priority: 2,
        });
      }
      results.push({ eventId: String(event.event.id), outcome: verdict.outcome });
      await appendAudit(tx, { action: "event.evaluate", objectType: "event", objectId: String(event.event.id), outcome: "SUCCEEDED", details: { ruleId: config.id, ruleVersion: version.version, outcome: verdict.outcome } });
    }
    return { status: "DONE", results };
  });
}

async function deliverNotification(database: MonitorDatabase, scope: StoreScope, job: StoredJob): Promise<Record<string, unknown>> {
  const notificationId = safeText(record(job.payload).notificationId, 80);
  return database.transaction(scope, async (tx) => {
    const result = await updateNotificationStatus(tx, { id: notificationId, status: "DELIVERED", deliveryRef: "local-in-app" });
    if (!result) return { status: "FAILED", reason: "通知记录不存在。" };
    await appendOutboxEvent(tx, {
      eventType: "monitor.notification.delivered",
      aggregateType: "notification",
      aggregateId: notificationId,
      dedupeKey: `notification.delivered:${notificationId}`,
      payload: { notificationId },
    });
    await appendAudit(tx, { action: "notification.deliver", objectType: "notification", objectId: notificationId, outcome: "SUCCEEDED", details: { channel: "in-app" } });
    return { status: "DELIVERED" };
  });
}

async function pollCollector(database: MonitorDatabase, scope: StoreScope, job: StoredJob, pool: Pool): Promise<Record<string, unknown>> {
  const collectorId = safeText(record(job.payload).collectorId, 80);
  return database.transaction(scope, async (tx) => {
    const result = await tx.query<Record<string, unknown>>(
      `SELECT collector.id, collector.status, collector.approved_version AS "approvedVersion",
              version_row.id AS "versionId", version_row.version, version_row.definition, version_row.cadence_seconds AS "cadenceSeconds"
         FROM collectors collector JOIN collector_versions version_row
           ON version_row.organization_id = collector.organization_id AND version_row.project_id = collector.project_id
          AND version_row.collector_id = collector.id AND version_row.version = collector.approved_version
        WHERE collector.organization_id = $1 AND collector.project_id = $2 AND collector.id = $3
          AND collector.status = 'ACTIVE' AND version_row.review_status = 'APPROVED'`,
      [scope.organizationId, scope.projectId, collectorId],
    );
    const collector = result.rows[0];
    if (!collector) return { status: "SKIPPED", reason: "采集器未启用或版本未批准。" };
    const definition = record(collector.definition);
    const sampleEvents = Array.isArray(definition.sampleEvents) ? definition.sampleEvents.slice(0, 100) : [];
    let emitted = 0;
    for (const [index, rawEvent] of sampleEvents.entries()) {
      const sample = record(rawEvent);
      const sourceId = safeText(definition.capabilityId, 80);
      if (!sourceId) continue;
      const eventKey = `${collector.id}:${collector.version}:${Math.floor(Date.now() / 1000)}:${index}`;
      const inserted = await insertSourceEvent(tx, {
        sourceId,
        sourceEventId: eventKey,
        eventKey,
        objectRef: safeText(sample.objectRef, 500) || `sample-${index}`,
        payload: { ...sample, objectType: definition.objectType },
      });
      if (!inserted.inserted) continue;
      const operation = await createOperation(tx, { operationType: "source.event.evaluate", input: { sourceEventId: inserted.id } });
      await enqueueJob(tx, {
        id: randomUUID(), operationId: operation.id, kind: "source.event.evaluate", aggregateType: "source_event", aggregateId: inserted.id,
        dedupeKey: `source.event.evaluate:${inserted.id}`, payload: { sourceEventId: inserted.id, sourceId, objectType: definition.objectType, objectRef: sample.objectRef }, priority: 20,
      });
      emitted += 1;
    }
    const cadenceSeconds = Math.max(10, Math.min(86_400, Number(collector.cadenceSeconds ?? 60)));
    const nextRunAt = new Date(Date.now() + cadenceSeconds * 1000);
    await enqueueJob(tx, {
      id: randomUUID(), kind: "collector.poll", aggregateType: "collector", aggregateId: collectorId,
      dedupeKey: `collector.poll:${collectorId}:${collector.version}:${nextRunAt.toISOString()}`,
      payload: { collectorId, scheduledFor: nextRunAt.toISOString() }, priority: 1, availableAt: nextRunAt,
    });
    await appendAudit(tx, { action: "collector.poll", objectType: "collector", objectId: collectorId, outcome: "SUCCEEDED", details: { emitted } });
    return { status: "DONE", emitted, nextRunAt: nextRunAt.toISOString() };
  });
}

async function processJob(database: MonitorDatabase, scope: StoreScope, job: StoredJob, pool: Pool): Promise<void> {
  if (!job.lease_token) throw new Error("LEASE_MISSING");
  if (job.kind === "request.trial") {
    const result = await trialRequest(database, scope, job);
    const done = await database.transaction(scope, (tx) => completeJob(tx, { jobId: job.id, leaseToken: job.lease_token!, result }));
    if (!done) throw new Error("LEASE_LOST");
    return;
  }
  if (job.kind === "gap.recheck") {
    const result = await recheckGap(database, scope, job);
    const done = await database.transaction(scope, (tx) => completeJob(tx, { jobId: job.id, leaseToken: job.lease_token!, result }));
    if (!done) throw new Error("LEASE_LOST");
    return;
  }
  if (job.kind === "source.event.evaluate") {
    const result = await evaluateSourceEvent(database, scope, job);
    const done = await database.transaction(scope, (tx) => completeJob(tx, { jobId: job.id, leaseToken: job.lease_token!, result }));
    if (!done) throw new Error("LEASE_LOST");
    return;
  }
  if (job.kind === "notification.deliver") {
    const result = await deliverNotification(database, scope, job);
    const done = await database.transaction(scope, (tx) => completeJob(tx, { jobId: job.id, leaseToken: job.lease_token!, result }));
    if (!done) throw new Error("LEASE_LOST");
    return;
  }
  if (job.kind === "collector.poll") {
    const result = await pollCollector(database, scope, job, pool);
    const done = await database.transaction(scope, (tx) => completeJob(tx, { jobId: job.id, leaseToken: job.lease_token!, result }));
    if (!done) throw new Error("LEASE_LOST");
    return;
  }
  await database.transaction(scope, (tx) => rescheduleJob(tx, {
    jobId: job.id, leaseToken: job.lease_token!, delayMs: 60_000, error: { code: "UNKNOWN_JOB_KIND" },
  }));
}

async function run(): Promise<void> {
  const config = loadConfig();
  const pool = createPool(config);
  const database = new MonitorDatabase(pool);
  await verifyPostgres18(pool);
  if (config.localFixtureAuth) await seedLocalFixture(pool);
  const scopes = fixtureScopes();
  if (!config.localFixtureAuth) throw new Error("Worker tenant discovery is not configured; use only explicit local fixture mode until OIDC/tenant registry is implemented");
  process.stdout.write(`monitor worker ${workerId} started for ${scopes.length} synthetic project scopes\n`);
  let stopping = false;
  process.once("SIGINT", () => { stopping = true; });
  process.once("SIGTERM", () => { stopping = true; });
  while (!stopping) {
    let processed = 0;
    for (const scope of scopes) {
      const jobs = await database.transaction(scope, (tx) => claimJobs(tx, { workerId, limit: 5, leaseMs }));
      for (const job of jobs) {
        try {
          await processJob(database, scope, job, pool);
          processed += 1;
        } catch (error) {
          const code = error instanceof Error && /^[A-Z_]{3,40}$/.test(error.message) ? error.message : "WORKER_ERROR";
          await database.transaction(scope, (tx) => rescheduleJob(tx, {
            jobId: job.id,
            leaseToken: job.lease_token ?? "",
            delayMs: Math.min(60_000, Math.max(1_000, job.attempts * 2_000)),
            error: { code },
          }));
          process.stderr.write(`job ${job.kind} failed (${code})\n`);
        }
      }
    }
    if (processed === 0) await delay(pollMs);
  }
  await database.close();
}

run().catch((error: unknown) => {
  process.stderr.write(`monitor worker failed to start: ${error instanceof Error ? error.message : "unknown error"}\n`);
  process.exitCode = 1;
});
