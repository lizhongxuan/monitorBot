import { createHash, randomUUID } from "node:crypto";
import { readGapSql } from "../incident.ts";
import type {
  ClaimJobsOptions,
  BotApiAttemptReservation,
  EnqueueJobInput,
  ExternalSubmissionOperationStatus,
  IdempotencyIdentity,
  IdempotencyReservation,
  OperationStatus,
  StoreScope,
  StoreTransaction,
  StoredJob,
} from "./types.ts";
import type { SkillSnapshot } from "../skill.ts";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

export interface InsertSourceEventInput {
  snapshotSequence?: number;
  id?: string;
  sourceId: string;
  capabilityVersion?: number | null;
  collectorVersionId?: string | null;
  sourceEventId: string;
  eventKey: string;
  objectRef?: string;
  happenedAt?: Date | null;
  payload: Record<string, unknown>;
}

export interface InsertSourceEventResult {
  inserted: boolean;
  id: string;
  sourceId: string;
  sourceEventId: string;
  payload: Record<string, unknown>;
}

export interface CreateOperationInput {
  id?: string;
  operationType: string;
  input?: Record<string, unknown>;
}

export interface OutboxInput {
  id?: string;
  eventType: string;
  aggregateType: string;
  aggregateId: string;
  dedupeKey: string;
  payload: Record<string, unknown>;
}

export interface CreateMonitorRequestInput {
  id?: string;
  title: string;
  description: string;
  businessDomain?: string;
  objectType?: string;
  scope?: Record<string, unknown>;
  timeWindow?: Record<string, unknown>;
  desiredRisk?: string;
  desiredLatency?: string;
  source?: string;
  status?: string;
  groupKey?: string | null;
}

export interface CreateMonitorRequestMessageInput {
  id?: string;
  requestId: string;
  role: "USER" | "ASSISTANT";
  content: string;
  createdBy?: string | null;
  requestVersion: number;
  operationId?: string | null;
  metadata?: Record<string, unknown>;
}

export interface UpsertCapabilityInput {
  id: string;
  name: string;
  businessDomain?: string;
  objectType?: string;
  tags?: string[];
  sourceType: string;
  sourceRef?: string;
  skillContent?: string;
  scope?: Record<string, unknown>;
  inputContract?: Record<string, unknown>;
  outputContract?: Record<string, unknown>;
  freshnessSeconds?: number | null;
  credentialRef?: string | null;
  ownerUserId?: string | null;
  status?: string;
  /** PA-09 source profile. Omitted keeps the stored profile; null clears it. */
  sourceProfile?: Record<string, unknown> | null;
}

export interface UpsertGapInput {
  id?: string;
  gapKey: string;
  kind: string;
  title: string;
  reason: string;
  impact?: string;
  recommendation?: string;
  relatedRequestIds?: string[];
  evidence?: unknown[];
  status?: string;
}

export interface VersionContentInput {
  version: number;
  definition: Record<string, unknown>;
  severity?: string;
  skillRef?: string | null;
  skillSnapshot?: SkillSnapshot | null;
  notificationPolicy?: Record<string, unknown>;
  credentialRef?: string | null;
  cadenceSeconds?: number | null;
}

export interface CreateMonitorEventInput {
  id?: string;
  eventKey: string;
  sourceEventId?: string | null;
  correlationKey?: string | null;
  title: string;
  objectType?: string;
  objectRef?: string;
  severity?: string;
  ruleVersionId: string;
  collectorVersionId?: string | null;
  observedAt?: Date;
}

/** Length-framed UTF-8 key keeps object type and business reference unambiguous. */
export function monitorEventCorrelationKey(objectType: string, objectRef: string): string | null {
  if (!objectType.trim() || !objectRef.trim()) return null;
  return `${Buffer.byteLength(objectType)}:${objectType}${Buffer.byteLength(objectRef)}:${objectRef}`;
}

export async function reserveIdempotencyKey(
  tx: StoreTransaction,
  identity: IdempotencyIdentity,
): Promise<IdempotencyReservation> {
  const inserted = await tx.query<{ request_id: string }>(
    `INSERT INTO idempotency_keys
       (organization_id, project_id, user_id, operation_type, request_id, request_sha256)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT DO NOTHING
     RETURNING request_id`,
    [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId,
      identity.operationType, identity.requestId, identity.requestSha256],
  );
  if (inserted.rowCount) return { kind: "NEW" };

  const previous = await tx.query<{
    request_sha256: string;
    response_status: number | null;
    response_body: unknown;
    resource_type: string | null;
    resource_id: string | null;
  }>(
    `SELECT request_sha256, response_status, response_body, resource_type, resource_id
       FROM idempotency_keys
      WHERE organization_id = $1 AND project_id = $2 AND user_id = $3
        AND operation_type = $4 AND request_id = $5
      FOR UPDATE`,
    [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId,
      identity.operationType, identity.requestId],
  );
  const row = previous.rows[0];
  if (!row) throw new Error("Idempotency row was not visible in the caller's tenant scope");
  if (row.request_sha256.trim() !== identity.requestSha256) return { kind: "CONFLICT" };
  if (row.response_status !== null && row.response_body !== null) {
    return {
      kind: "REPLAY",
      responseStatus: row.response_status,
      responseBody: row.response_body,
      resourceType: row.resource_type,
      resourceId: row.resource_id,
    };
  }
  return { kind: "IN_PROGRESS" };
}

export async function completeIdempotencyKey(
  tx: StoreTransaction,
  identity: Pick<IdempotencyIdentity, "operationType" | "requestId">,
  response: { status: number; body: unknown; resourceType?: string | null; resourceId?: string | null },
): Promise<void> {
  const result = await tx.query(
    `UPDATE idempotency_keys
        SET response_status = $6, response_body = $7::jsonb,
            resource_type = $8, resource_id = $9, completed_at = now()
      WHERE organization_id = $1 AND project_id = $2 AND user_id = $3
        AND operation_type = $4 AND request_id = $5 AND completed_at IS NULL`,
    [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId,
      identity.operationType, identity.requestId, response.status,
      JSON.stringify(response.body), response.resourceType ?? null, response.resourceId ?? null],
  );
  if (result.rowCount !== 1) throw new Error("Idempotency key was missing or already completed");
}

export async function insertSourceEvent(
  tx: StoreTransaction,
  input: InsertSourceEventInput,
): Promise<InsertSourceEventResult> {
  const id = input.id ?? randomUUID();
  let capabilityVersion = input.capabilityVersion;
  if (capabilityVersion === undefined) {
    const capability = await tx.query<{ version: number }>(
      `SELECT version FROM capabilities
        WHERE organization_id = $1 AND project_id = $2 AND id::text = $3
        FOR SHARE`,
      [tx.scope.organizationId, tx.scope.projectId, input.sourceId],
    );
    capabilityVersion = capability.rowCount === 1 ? Number(capability.rows[0]?.version) : null;
  }
  if (capabilityVersion !== null && (!Number.isSafeInteger(capabilityVersion) || capabilityVersion < 1)) {
    throw new Error("SOURCE_CAPABILITY_VERSION_INVALID");
  }
  const result = await tx.query<InsertSourceEventResult>(
    `INSERT INTO source_events
       (id, organization_id, project_id, source_id, source_event_id, event_key,
        object_ref, happened_at, payload, capability_version, collector_version_id, snapshot_sequence, running_rule_version_ids)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12, ARRAY(
       SELECT rv.id FROM rules r JOIN rule_versions rv
         ON rv.organization_id = r.organization_id AND rv.project_id = r.project_id
        AND rv.rule_id = r.id AND rv.version = r.running_version
        WHERE r.organization_id = $2 AND r.project_id = $3
          AND r.status = 'ACTIVE' AND rv.review_status = 'APPROVED'
          AND rv.definition->>'capabilityId' = $4
          AND (rv.reused_collector_version_id IS NULL OR (
            rv.reused_collector_version_id = $11 AND rv.reused_capability_version = $10
          ))
          AND ($11::uuid IS NULL OR r.running_collector_version_id IS NULL OR r.running_collector_version_id = $11)
     ))
     ON CONFLICT (organization_id, project_id, source_id, source_event_id) DO NOTHING
     RETURNING id, source_id AS "sourceId", source_event_id AS "sourceEventId", payload`,
    [id, tx.scope.organizationId, tx.scope.projectId, input.sourceId, input.sourceEventId,
      input.eventKey, input.objectRef ?? "", input.happenedAt ?? null, JSON.stringify(input.payload), capabilityVersion, input.collectorVersionId ?? null, input.snapshotSequence ?? null],
  );
  const row = result.rows[0];
  if (row) return { ...row, inserted: true };

  const existing = await tx.query<InsertSourceEventResult>(
    `SELECT id, source_id AS "sourceId", source_event_id AS "sourceEventId", payload,
            event_key, object_ref, happened_at
       FROM source_events
      WHERE organization_id = $1 AND project_id = $2 AND source_id = $3 AND source_event_id = $4`,
    [tx.scope.organizationId, tx.scope.projectId, input.sourceId, input.sourceEventId],
  );
  const duplicate = existing.rows[0];
  if (!duplicate) throw new Error("Duplicate source event was not visible in the caller's tenant scope");
  const stored = duplicate as InsertSourceEventResult & { event_key?: string; object_ref?: string; happened_at?: Date | string | null };
  // Before runtime snapshots, polls keyed identical records by collector ID and version.
  // Accept that legacy key only for an internal poll, never for external pushes.
  const legacyPrefix = stored.event_key?.match(/^[a-f0-9-]{36}:[1-9]\d*:/i)?.[0];
  const legacyPoll = input.collectorVersionId && input.eventKey === `poll:${input.sourceId}:${input.sourceEventId}`
    && legacyPrefix && stored.event_key === legacyPrefix + input.sourceEventId;
  // PA-09/PA-13: a source that pushes and is also polled for backfill delivers the
  // same event through both channels. Push and poll key it differently; identical
  // content under the same source event id is the same event.
  const pollKey = `poll:${input.sourceId}:${input.sourceEventId}`;
  const crossChannel = (input.eventKey === pollKey) !== (stored.event_key === pollKey);
  if ((!legacyPoll && !crossChannel && stored.event_key !== input.eventKey) || stored.object_ref !== (input.objectRef ?? "")
    || stableJson(stored.payload) !== stableJson(input.payload)
    || (stored.happened_at ? new Date(stored.happened_at).toISOString() : null)
      !== (input.happenedAt ? input.happenedAt.toISOString() : null)) {
    throw new Error("Source event id was reused with different content");
  }
  return { ...duplicate, inserted: false };
}

export async function createOperation(
  tx: StoreTransaction,
  input: CreateOperationInput,
): Promise<{ id: string; status: "QUEUED"; version: number }> {
  const id = input.id ?? randomUUID();
  const result = await tx.query<{ id: string; status: "QUEUED"; version: number }>(
    `INSERT INTO operations (id, organization_id, project_id, user_id, operation_type, input)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb)
     RETURNING id, status, version`,
    [id, tx.scope.organizationId, tx.scope.projectId, tx.scope.userId,
      input.operationType, JSON.stringify(input.input ?? {})],
  );
  const row = result.rows[0];
  if (!row) throw new Error("Operation insert returned no row");
  return row;
}

export class SourceEventCapacityExceededError extends Error {
  readonly limit: number;

  constructor(limit: number) {
    super("SOURCE_EVENT_CAPACITY_REACHED");
    this.name = "SourceEventCapacityExceededError";
    this.limit = limit;
  }
}

/**
 * Serialize admission for new source events within one project, so concurrent
 * pushes cannot exceed the configured number of unfinished evaluations.
 * Call after inserting a new source event and before creating its operation;
 * the surrounding transaction rolls that event back when capacity is full.
 */
export async function assertSourceEventCapacity(tx: StoreTransaction, limit: number): Promise<void> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100_000) {
    throw new Error("Source event capacity must be an integer from 1 to 100000");
  }
  const scopeKey = `monitor-source-event-capacity:${tx.scope.organizationId}:${tx.scope.projectId}`;
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [scopeKey]);
  const result = await tx.query<{ count: number }>(
    `SELECT count(*)::integer AS count
       FROM operations
      WHERE organization_id = $1 AND project_id = $2
        AND operation_type = 'source.event.evaluate'
        AND status NOT IN ('DONE', 'FAILED')`,
    [tx.scope.organizationId, tx.scope.projectId],
  );
  if ((result.rows[0]?.count ?? 0) >= limit) throw new SourceEventCapacityExceededError(limit);
}

export async function getOperation(tx: StoreTransaction, operationId: string): Promise<Record<string, unknown> | null> {
  const result = await tx.query<Record<string, unknown>>(
    `SELECT id, operation_type, status, input, result, error, progress, version,
            created_at, updated_at, completed_at
       FROM operations
      WHERE organization_id = $1 AND project_id = $2 AND id = $3`,
    [tx.scope.organizationId, tx.scope.projectId, operationId],
  );
  return result.rows[0] ?? null;
}

export async function setOperationStatus(
  tx: StoreTransaction,
  input: {
    operationId: string;
    status: OperationStatus;
    expectedVersion: number;
    result?: unknown;
    error?: unknown;
    progress?: unknown;
  },
): Promise<boolean> {
  const resultProvided = input.result !== undefined;
  const errorProvided = input.error !== undefined;
  const progressProvided = input.progress !== undefined;
  const result = await tx.query(
    `UPDATE operations
        SET status = $4,
            result = CASE WHEN $5 THEN $6::jsonb ELSE result END,
            error = CASE WHEN $7 THEN $8::jsonb ELSE error END,
            progress = CASE WHEN $9 THEN $10::jsonb ELSE progress END,
            version = version + 1,
            updated_at = now(),
            completed_at = CASE WHEN $4 IN ('DONE', 'FAILED') THEN now() ELSE NULL END
      WHERE organization_id = $1 AND project_id = $2 AND id = $3 AND version = $11`,
    [tx.scope.organizationId, tx.scope.projectId, input.operationId, input.status,
      resultProvided, resultProvided ? JSON.stringify(input.result) : null,
      errorProvided, errorProvided ? JSON.stringify(input.error) : null,
      progressProvided, progressProvided ? JSON.stringify(input.progress) : null,
      input.expectedVersion],
  );
  return result.rowCount === 1;
}

export async function enqueueJob(tx: StoreTransaction, input: EnqueueJobInput): Promise<{ job: StoredJob; inserted: boolean }> {
  const id = input.id;
  if (!id) throw new Error("Job id is required");
  const result = await tx.query<StoredJob>(
    `INSERT INTO jobs
       (id, organization_id, project_id, operation_id, kind, aggregate_type, aggregate_id,
        dedupe_key, payload, priority, available_at, max_attempts, last_error)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, COALESCE($11, now()), $12, $13::jsonb)
     ON CONFLICT (organization_id, project_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
     RETURNING *`,
    [id, tx.scope.organizationId, tx.scope.projectId, input.operationId ?? null,
      input.kind, input.aggregateType, input.aggregateId ?? null, input.dedupeKey ?? null,
      JSON.stringify(input.payload ?? {}), input.priority ?? 0, input.availableAt ?? null,
      input.maxAttempts ?? 8, input.lastError === undefined ? null : JSON.stringify(input.lastError)],
  );
  if (result.rows[0]) return { job: result.rows[0], inserted: true };

  if (!input.dedupeKey) throw new Error("Job insert did not succeed");
  const previous = await tx.query<StoredJob>(
    `SELECT * FROM jobs
      WHERE organization_id = $1 AND project_id = $2 AND dedupe_key = $3`,
    [tx.scope.organizationId, tx.scope.projectId, input.dedupeKey],
  );
  const existing = previous.rows[0];
  if (!existing) throw new Error("Dedupe job was not visible in the caller's tenant scope");
  if (existing.kind !== input.kind || existing.aggregate_type !== input.aggregateType
    || existing.aggregate_id !== (input.aggregateId ?? null)
    || existing.operation_id !== (input.operationId ?? null)
    || stableJson(existing.payload) !== stableJson(input.payload ?? {})) {
    throw new Error("Job dedupe key was reused with different content");
  }
  return { job: existing, inserted: false };
}

/**
 * Atomically allocate one equal-weight organization turn and rotate projects
 * within that organization. Only the caller-provided trusted scope metadata is
 * considered here; jobs are always claimed separately under the selected RLS
 * scope. The scheduler tables contain no business records and intentionally
 * coordinate workers across tenant transactions.
 */
export async function claimFairScopeTurn(
  tx: StoreTransaction,
  input: { schedulerKey: string; scopes: readonly StoreScope[] },
): Promise<StoreScope> {
  const schedulerKey = input.schedulerKey.trim();
  if (!schedulerKey || schedulerKey.length > 128) throw new Error("schedulerKey must be 1 to 128 characters");
  if (!input.scopes.length) throw new Error("At least one trusted scheduler scope is required");

  const scopesByOrganization = new Map<string, Map<string, StoreScope>>();
  for (const scope of input.scopes) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(scope.organizationId)
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(scope.projectId)) {
      throw new Error("Scheduler scopes must use valid organization and project UUIDs");
    }
    const organizationId = scope.organizationId.toLowerCase();
    const projectId = scope.projectId.toLowerCase();
    let projects = scopesByOrganization.get(organizationId);
    if (!projects) {
      projects = new Map<string, StoreScope>();
      scopesByOrganization.set(organizationId, projects);
    }
    if (!projects.has(projectId)) projects.set(projectId, scope);
  }

  const organizationIds = [...scopesByOrganization.keys()].sort();
  await tx.query(
    `INSERT INTO monitor_scheduler_state (scheduler_key, last_organization_id)
     VALUES ($1, NULL) ON CONFLICT (scheduler_key) DO NOTHING`,
    [schedulerKey],
  );
  const state = await tx.query<{ last_organization_id: string | null }>(
    `SELECT last_organization_id FROM monitor_scheduler_state
      WHERE scheduler_key = $1 FOR UPDATE`,
    [schedulerKey],
  );
  const currentLastOrganization = state.rows[0]?.last_organization_id ?? null;
  const organizationId = organizationIds.find((candidate) => currentLastOrganization === null || candidate > currentLastOrganization)
    ?? organizationIds[0]!;

  await tx.query(
    `INSERT INTO monitor_scheduler_project_state (scheduler_key, organization_id, last_project_id)
     VALUES ($1, $2, NULL) ON CONFLICT (scheduler_key, organization_id) DO NOTHING`,
    [schedulerKey, organizationId],
  );
  const projectState = await tx.query<{ last_project_id: string | null }>(
    `SELECT last_project_id FROM monitor_scheduler_project_state
      WHERE scheduler_key = $1 AND organization_id = $2 FOR UPDATE`,
    [schedulerKey, organizationId],
  );
  const projects = scopesByOrganization.get(organizationId)!;
  const projectIds = [...projects.keys()].sort();
  const currentLastProject = projectState.rows[0]?.last_project_id ?? null;
  const projectId = projectIds.find((candidate) => currentLastProject === null || candidate > currentLastProject)
    ?? projectIds[0]!;

  await tx.query(
    `UPDATE monitor_scheduler_state
        SET last_organization_id = $2, updated_at = now()
      WHERE scheduler_key = $1`,
    [schedulerKey, organizationId],
  );
  await tx.query(
    `UPDATE monitor_scheduler_project_state
        SET last_project_id = $3, updated_at = now()
      WHERE scheduler_key = $1 AND organization_id = $2`,
    [schedulerKey, organizationId, projectId],
  );

  return projects.get(projectId)!;
}

// Final failure, including a crashed worker's last lease, must leave a retry
// button for this exact check. Never reopen a newer check or a resolved gap.
const reopenFailedRechecks = `
  UPDATE gaps g SET status='OPEN', version=g.version+1, updated_at=now(),
    evidence=jsonb_build_array(jsonb_build_object('kind','recheck_interrupted','checkedAt',clock_timestamp()))
  FROM exhausted j WHERE j.status='FAILED' AND j.kind='gap.recheck'
    AND g.organization_id=j.organization_id AND g.project_id=j.project_id AND g.id=j.aggregate_id
    AND g.status='RECHECKING' AND g.version::text=j.payload->>'version'`;

export async function claimJobs(tx: StoreTransaction, options: ClaimJobsOptions): Promise<StoredJob[]> {
  const limit = Math.max(1, Math.min(100, Math.trunc(options.limit)));
  const leaseMs = Math.max(1_000, Math.min(300_000, Math.trunc(options.leaseMs)));
  await tx.query(
    `WITH exhausted AS (
       UPDATE jobs
          SET status = 'FAILED', lease_owner = NULL, lease_token = NULL, lease_until = NULL,
              last_error = COALESCE(last_error, '{"code":"LEASE_EXHAUSTED"}'::jsonb),
              version = version + 1, updated_at = now()
        WHERE organization_id = $1 AND project_id = $2
          AND status = 'RUNNING' AND lease_until <= now() AND attempts >= max_attempts
        RETURNING organization_id, project_id, operation_id, status, kind, aggregate_id, payload
     ), reopened AS (${reopenFailedRechecks})
     UPDATE operations AS operation SET status = 'FAILED',
       error = COALESCE(operation.error, '{"code":"LEASE_EXHAUSTED"}'::jsonb),
       version = version + 1, updated_at = now(), completed_at = now()
       FROM exhausted
      WHERE operation.organization_id = exhausted.organization_id
        AND operation.project_id = exhausted.project_id
        AND operation.id = exhausted.operation_id
        AND operation.status NOT IN ('DONE', 'FAILED')`,
    [tx.scope.organizationId, tx.scope.projectId],
  );
  const result = await tx.query<StoredJob>(
    `WITH candidates AS (
       SELECT id
         FROM jobs
        WHERE organization_id = $1 AND project_id = $2
          AND ((status = 'QUEUED' AND available_at <= now())
            OR (status = 'RUNNING' AND lease_until <= now() AND attempts < max_attempts))
          AND ($5::text[] IS NULL OR kind = ANY($5::text[]))
        ORDER BY priority DESC, available_at, created_at
        LIMIT $3
        FOR UPDATE SKIP LOCKED
     )
     UPDATE jobs AS job
        SET status = 'RUNNING', lease_owner = $4, lease_token = gen_random_uuid(),
            lease_until = now() + make_interval(secs => $6::double precision / 1000.0),
            attempts = job.attempts + 1, version = job.version + 1, updated_at = now()
       FROM candidates
      WHERE job.id = candidates.id
     RETURNING job.*`,
    [tx.scope.organizationId, tx.scope.projectId, limit, options.workerId,
      options.kinds?.length ? options.kinds : null, leaseMs],
  );
  return result.rows;
}

export async function renewJobLease(
  tx: StoreTransaction,
  input: { jobId: string; leaseToken: string; leaseMs: number },
): Promise<boolean> {
  const leaseMs = Math.max(1_000, Math.min(300_000, Math.trunc(input.leaseMs)));
  const result = await tx.query(
    `UPDATE jobs
        SET lease_until = now() + make_interval(secs => $5::double precision / 1000.0),
            version = version + 1, updated_at = now()
      WHERE organization_id = $1 AND project_id = $2 AND id = $3
        AND lease_token = $4 AND status = 'RUNNING' AND lease_until > now()`,
    [tx.scope.organizationId, tx.scope.projectId, input.jobId, input.leaseToken, leaseMs],
  );
  return result.rowCount === 1;
}

export async function completeJob(
  tx: StoreTransaction,
  input: { jobId: string; leaseToken: string; result?: unknown },
): Promise<boolean> {
  const update = await tx.query<{ operation_id: string | null }>(
    `UPDATE jobs
        SET status = 'DONE', lease_owner = NULL, lease_token = NULL, lease_until = NULL,
            last_error = NULL, version = version + 1, updated_at = now()
      WHERE organization_id = $1 AND project_id = $2 AND id = $3
        AND lease_token = $4 AND status = 'RUNNING' AND lease_until > now()
      RETURNING operation_id`,
    [tx.scope.organizationId, tx.scope.projectId, input.jobId, input.leaseToken],
  );
  if (!update.rowCount) return false;
  const operationId = update.rows[0]?.operation_id;
  if (operationId) {
    await tx.query(
      `UPDATE operations
          SET status = 'DONE', result = COALESCE($4::jsonb, result), error = NULL,
              version = version + 1, updated_at = now(), completed_at = now()
        WHERE organization_id = $1 AND project_id = $2 AND id = $3
          AND status NOT IN ('DONE', 'FAILED')`,
      [tx.scope.organizationId, tx.scope.projectId, operationId,
        input.result === undefined ? null : JSON.stringify(input.result)],
    );
  }
  return true;
}

export async function rescheduleJob(
  tx: StoreTransaction,
  input: { jobId: string; leaseToken: string; delayMs: number; error?: unknown },
): Promise<boolean> {
  const delayMs = Math.max(0, Math.min(86_400_000, Math.trunc(input.delayMs)));
  const result = await tx.query<{ status: "QUEUED" | "FAILED"; operation_id: string | null }>(
    `WITH exhausted AS (
       UPDATE jobs
        SET status = CASE WHEN attempts >= max_attempts THEN 'FAILED' ELSE 'QUEUED' END,
            available_at = now() + make_interval(secs => $5::double precision / 1000.0),
            lease_owner = NULL, lease_token = NULL, lease_until = NULL,
            last_error = $6::jsonb, version = version + 1, updated_at = now()
      WHERE organization_id = $1 AND project_id = $2 AND id = $3
        AND lease_token = $4 AND status = 'RUNNING' AND lease_until > now()
      RETURNING organization_id, project_id, operation_id, status, kind, aggregate_id, payload
     ), reopened AS (${reopenFailedRechecks})
     SELECT status, operation_id FROM exhausted`,
    [tx.scope.organizationId, tx.scope.projectId, input.jobId, input.leaseToken, delayMs,
      input.error === undefined ? null : JSON.stringify(input.error)],
  );
  const row = result.rows[0];
  if (!row) return false;
  if (row.status === "FAILED" && row.operation_id) {
    await tx.query(
      `UPDATE operations
          SET status = 'FAILED', error = $4::jsonb, version = version + 1,
              updated_at = now(), completed_at = now()
        WHERE organization_id = $1 AND project_id = $2 AND id = $3
          AND status NOT IN ('DONE', 'FAILED')`,
      [tx.scope.organizationId, tx.scope.projectId, row.operation_id,
        input.error === undefined ? null : JSON.stringify(input.error)],
    );
  }
  return true;
}

export async function markSubmissionUnknown(
  tx: StoreTransaction,
  input: { jobId: string; leaseToken: string; detail?: unknown },
): Promise<boolean> {
  const result = await tx.query<{ operation_id: string | null }>(
    `UPDATE jobs
        SET status = 'SUBMIT_UNKNOWN', lease_owner = NULL, lease_token = NULL, lease_until = NULL,
            last_error = $5::jsonb, version = version + 1, updated_at = now()
      WHERE organization_id = $1 AND project_id = $2 AND id = $3
        AND lease_token = $4 AND status = 'RUNNING' AND lease_until > now()
      RETURNING operation_id`,
    [tx.scope.organizationId, tx.scope.projectId, input.jobId, input.leaseToken,
      input.detail === undefined ? JSON.stringify({ code: "SUBMIT_UNKNOWN" }) : JSON.stringify(input.detail)],
  );
  const operationId = result.rows[0]?.operation_id;
  if (!result.rowCount) return false;
  if (operationId) {
    await tx.query(
      `UPDATE operations SET status = 'SUBMIT_UNKNOWN', error = $4::jsonb,
          version = version + 1, updated_at = now()
        WHERE organization_id = $1 AND project_id = $2 AND id = $3
          AND status NOT IN ('DONE', 'FAILED')`,
      [tx.scope.organizationId, tx.scope.projectId, operationId,
        input.detail === undefined ? JSON.stringify({ code: "SUBMIT_UNKNOWN" }) : JSON.stringify(input.detail)],
    );
  }
  return true;
}

interface LockedSubmissionJob {
  operation_id: string | null;
}

async function lockSubmittingJob(tx: StoreTransaction, jobId: string): Promise<LockedSubmissionJob | null> {
  const job = await tx.query<LockedSubmissionJob>(
    `SELECT operation_id FROM jobs
      WHERE organization_id = $1 AND project_id = $2 AND id = $3
        AND status = 'SUBMITTING' AND lease_owner IS NULL AND lease_token IS NULL AND lease_until IS NULL
      FOR UPDATE`,
    [tx.scope.organizationId, tx.scope.projectId, jobId],
  );
  return job.rows[0] ?? null;
}

async function lockSubmittingOperation(tx: StoreTransaction, operationId: string | null): Promise<boolean> {
  if (!operationId) return true;
  const operation = await tx.query<{ status: OperationStatus }>(
    `SELECT status FROM operations
      WHERE organization_id = $1 AND project_id = $2 AND id = $3
      FOR UPDATE`,
    [tx.scope.organizationId, tx.scope.projectId, operationId],
  );
  return operation.rows[0]?.status === "SUBMITTING";
}

/** Persist the irreversible boundary before calling the external Bot API. */
export async function beginExternalSubmission(
  tx: StoreTransaction,
  input: { jobId: string; leaseToken: string },
): Promise<boolean> {
  const locked = await tx.query<LockedSubmissionJob>(
    `SELECT operation_id FROM jobs
      WHERE organization_id = $1 AND project_id = $2 AND id = $3
        AND status = 'RUNNING' AND lease_token = $4 AND lease_until > now()
      FOR UPDATE`,
    [tx.scope.organizationId, tx.scope.projectId, input.jobId, input.leaseToken],
  );
  const job = locked.rows[0];
  if (!job) return false;

  if (job.operation_id) {
    const operation = await tx.query<{ status: OperationStatus }>(
      `SELECT status FROM operations
        WHERE organization_id = $1 AND project_id = $2 AND id = $3
        FOR UPDATE`,
      [tx.scope.organizationId, tx.scope.projectId, job.operation_id],
    );
    if (!operation.rows[0] || !["QUEUED", "RUNNING"].includes(operation.rows[0].status)) return false;
  }

  const updated = await tx.query(
    `UPDATE jobs SET status = 'SUBMITTING', lease_owner = NULL, lease_token = NULL, lease_until = NULL,
         version = version + 1, updated_at = now()
      WHERE organization_id = $1 AND project_id = $2 AND id = $3
        AND status = 'RUNNING' AND lease_token = $4 AND lease_until > now()`,
    [tx.scope.organizationId, tx.scope.projectId, input.jobId, input.leaseToken],
  );
  if (updated.rowCount !== 1) return false;
  if (job.operation_id) {
    const operation = await tx.query(
      `UPDATE operations SET status = 'SUBMITTING', error = NULL, version = version + 1,
           updated_at = now(), completed_at = NULL
        WHERE organization_id = $1 AND project_id = $2 AND id = $3
          AND status IN ('QUEUED', 'RUNNING')`,
      [tx.scope.organizationId, tx.scope.projectId, job.operation_id],
    );
    if (operation.rowCount !== 1) throw new Error("Submission operation changed after it was locked");
  }
  return true;
}

/** Record a definitive external submission result and release the send step. */
export async function finishExternalSubmission(
  tx: StoreTransaction,
  input: {
    jobId: string;
    operationStatus: ExternalSubmissionOperationStatus;
    result?: unknown;
    error?: unknown;
  },
): Promise<boolean> {
  const job = await lockSubmittingJob(tx, input.jobId);
  if (!job || !(await lockSubmittingOperation(tx, job.operation_id))) return false;

  const finished = await tx.query(
    `UPDATE jobs SET status = 'DONE', last_error = NULL,
         version = version + 1, updated_at = now()
      WHERE organization_id = $1 AND project_id = $2 AND id = $3 AND status = 'SUBMITTING'
        AND lease_owner IS NULL AND lease_token IS NULL AND lease_until IS NULL`,
    [tx.scope.organizationId, tx.scope.projectId, input.jobId],
  );
  if (finished.rowCount !== 1) return false;

  if (job.operation_id) {
    const operation = await tx.query(
      `UPDATE operations SET status = $4,
           result = CASE WHEN $5 THEN $6::jsonb ELSE result END,
           error = $7::jsonb, version = version + 1, updated_at = now(),
           completed_at = CASE WHEN $4 IN ('DONE', 'FAILED') THEN now() ELSE NULL END
        WHERE organization_id = $1 AND project_id = $2 AND id = $3 AND status = 'SUBMITTING'`,
      [tx.scope.organizationId, tx.scope.projectId, job.operation_id, input.operationStatus,
        input.result !== undefined, input.result === undefined ? null : JSON.stringify(input.result),
        input.error === undefined ? null : JSON.stringify(input.error)],
    );
    if (operation.rowCount !== 1) throw new Error("Submission operation changed after it was locked");
  }
  return true;
}

/** Preserve ambiguous sends for reconciliation; it is deliberately never re-queued. */
export async function markExternalSubmissionUnknown(
  tx: StoreTransaction,
  input: { jobId: string; detail: unknown },
): Promise<boolean> {
  const job = await lockSubmittingJob(tx, input.jobId);
  if (!job || !(await lockSubmittingOperation(tx, job.operation_id))) return false;
  const detail = JSON.stringify(input.detail ?? { code: "SUBMIT_UNKNOWN" });

  const updated = await tx.query(
    `UPDATE jobs SET status = 'SUBMIT_UNKNOWN', last_error = $4::jsonb,
         version = version + 1, updated_at = now()
      WHERE organization_id = $1 AND project_id = $2 AND id = $3 AND status = 'SUBMITTING'
        AND lease_owner IS NULL AND lease_token IS NULL AND lease_until IS NULL`,
    [tx.scope.organizationId, tx.scope.projectId, input.jobId, detail],
  );
  if (updated.rowCount !== 1) return false;
  if (job.operation_id) {
    const operation = await tx.query(
      `UPDATE operations SET status = 'SUBMIT_UNKNOWN', error = $4::jsonb,
           version = version + 1, updated_at = now(), completed_at = NULL
        WHERE organization_id = $1 AND project_id = $2 AND id = $3 AND status = 'SUBMITTING'`,
      [tx.scope.organizationId, tx.scope.projectId, job.operation_id, detail],
    );
    if (operation.rowCount !== 1) throw new Error("Submission operation changed after it was locked");
  }
  return true;
}

/** Convert sends interrupted between durable SUBMITTING and response persistence to UNKNOWN. */
export async function markStaleExternalSubmissionsUnknown(
  tx: StoreTransaction,
  input: { olderThanMs: number },
): Promise<number> {
  const olderThanMs = Math.max(1, Math.trunc(input.olderThanMs));
  const stale = await tx.query<{ operation_id: string | null }>(
    `WITH candidates AS (
       SELECT id FROM jobs
        WHERE organization_id = $1 AND project_id = $2 AND status = 'SUBMITTING'
          AND updated_at <= clock_timestamp() - make_interval(secs => $3::double precision / 1000.0)
        ORDER BY updated_at, id
        FOR UPDATE SKIP LOCKED
     )
     UPDATE jobs AS job SET status = 'SUBMIT_UNKNOWN',
       last_error = '{"code":"SUBMISSION_INTERRUPTED"}'::jsonb,
       version = job.version + 1, updated_at = clock_timestamp()
       FROM candidates WHERE job.id = candidates.id
     RETURNING job.operation_id`,
    [tx.scope.organizationId, tx.scope.projectId, olderThanMs],
  );
  if (stale.rowCount === 0) return 0;

  const operationIds = [...new Set(stale.rows.flatMap((row) => row.operation_id ? [row.operation_id] : []))];
  for (const operationId of operationIds) {
    const operation = await tx.query(
      `UPDATE operations SET status = 'SUBMIT_UNKNOWN',
           error = '{"code":"SUBMISSION_INTERRUPTED"}'::jsonb,
           version = version + 1, updated_at = clock_timestamp(), completed_at = NULL
        WHERE organization_id = $1 AND project_id = $2 AND id = $3 AND status = 'SUBMITTING'`,
      [tx.scope.organizationId, tx.scope.projectId, operationId],
    );
    if (operation.rowCount !== 1) throw new Error("Stale submission operation changed while being reconciled");
  }
  return stale.rowCount ?? stale.rows.length;
}

/** Reserve a per-bot rolling-window slot in audit_log while serializing competing workers. */
export async function reserveBotApiAttempt(
  tx: StoreTransaction,
  input: { botId: string; limit: number; windowMs: number },
): Promise<BotApiAttemptReservation> {
  if (!input.botId || input.botId.length > 512) throw new Error("botId is required and must be at most 512 characters");
  if (!Number.isInteger(input.limit) || input.limit < 1) throw new Error("limit must be a positive integer");
  if (!Number.isInteger(input.windowMs) || input.windowMs < 1 || input.windowMs > 86_400_000) throw new Error("windowMs must be between 1ms and 24h");

  const lockKey = `monitorbot:bot-api:${input.botId}`;
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [lockKey]);

  await tx.query(
    `DELETE FROM bot_api_attempts
      WHERE bot_key = $1
        AND reserved_at <= clock_timestamp() - make_interval(secs => $2::double precision / 1000.0)`,
    [input.botId, input.windowMs],
  );
  const usage = await tx.query<{ reservations: number; retry_after_ms: number }>(
    `SELECT count(*)::integer AS reservations,
            COALESCE(GREATEST(1, CEIL(EXTRACT(EPOCH FROM (
              min(reserved_at) + make_interval(secs => $2::double precision / 1000.0) - clock_timestamp()
            )) * 1000))::integer, 0) AS retry_after_ms
       FROM bot_api_attempts
      WHERE bot_key = $1
        AND reserved_at > clock_timestamp() - make_interval(secs => $2::double precision / 1000.0)`,
    [input.botId, input.windowMs],
  );
  const row = usage.rows[0];
  const reservations = Number(row?.reservations ?? 0);
  if (reservations >= input.limit) {
    const retryAfterMs = Math.max(1, Number(row?.retry_after_ms ?? input.windowMs));
    await appendAudit(tx, {
      action: "bot_api.attempt_rate_limited",
      objectType: "bot-api",
      objectId: input.botId,
      outcome: "DENIED",
      details: { botId: input.botId, limit: input.limit, windowMs: input.windowMs, retryAfterMs },
    });
    return { reserved: false, retryAfterMs };
  }

  await tx.query(
    "INSERT INTO bot_api_attempts (id, bot_key) VALUES ($1, $2)",
    [randomUUID(), input.botId],
  );
  await appendAudit(tx, {
    action: "bot_api.attempt_reserved",
    objectType: "bot-api",
    objectId: input.botId,
    outcome: "ALLOWED",
    details: { botId: input.botId, limit: input.limit, windowMs: input.windowMs },
  });
  return { reserved: true, retryAfterMs: 0 };
}

export async function appendOutboxEvent(tx: StoreTransaction, input: OutboxInput): Promise<{ id: string; inserted: boolean }> {
  const id = input.id ?? randomUUID();
  const result = await tx.query<{ id: string }>(
    `INSERT INTO outbox_events
       (id, organization_id, project_id, event_type, aggregate_type, aggregate_id, dedupe_key, payload)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
     ON CONFLICT (organization_id, project_id, dedupe_key) DO NOTHING
     RETURNING id`,
    [id, tx.scope.organizationId, tx.scope.projectId, input.eventType, input.aggregateType,
      input.aggregateId, input.dedupeKey, JSON.stringify(input.payload)],
  );
  if (result.rows[0]) return { id: result.rows[0].id, inserted: true };
  const previous = await tx.query<{ id: string; event_type: string; aggregate_type: string; aggregate_id: string; payload: Record<string, unknown> }>(
    `SELECT id, event_type, aggregate_type, aggregate_id, payload FROM outbox_events
      WHERE organization_id = $1 AND project_id = $2 AND dedupe_key = $3`,
    [tx.scope.organizationId, tx.scope.projectId, input.dedupeKey],
  );
  const row = previous.rows[0];
  if (!row) throw new Error("Outbox event was not visible in the caller's tenant scope");
  if (row.event_type !== input.eventType || row.aggregate_type !== input.aggregateType
    || row.aggregate_id !== input.aggregateId || stableJson(row.payload) !== stableJson(input.payload)) {
    throw new Error("Outbox dedupe key was reused with different content");
  }
  return { id: row.id, inserted: false };
}

const REQUEST_COLUMNS = `id, organization_id AS "organizationId", project_id AS "projectId",
  submitted_by AS "createdBy", title, description, business_domain AS "businessDomain",
  object_type AS "objectType", scope, time_window AS "timeWindow", desired_risk AS "desiredRisk",
  desired_latency AS "desiredLatency", source, status, group_key AS "groupKey", clarifications, version,
  created_at AS "createdAt", updated_at AS "updatedAt"`;

export async function createMonitorRequest(
  tx: StoreTransaction,
  input: CreateMonitorRequestInput,
): Promise<Record<string, unknown>> {
  const result = await tx.query(
    `INSERT INTO monitor_requests
       (id, organization_id, project_id, submitted_by, title, description, business_domain,
        object_type, scope, time_window, desired_risk, desired_latency, source, status, group_key)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11, $12, $13, $14, $15)
     RETURNING ${REQUEST_COLUMNS}`,
    [input.id ?? randomUUID(), tx.scope.organizationId, tx.scope.projectId, tx.scope.userId,
      input.title, input.description, input.businessDomain ?? "", input.objectType ?? "",
      JSON.stringify(input.scope ?? {}), JSON.stringify(input.timeWindow ?? {}),
      input.desiredRisk ?? "", input.desiredLatency ?? "", input.source ?? "workbench",
      input.status ?? "RECEIVED", input.groupKey ?? null],
  );
  const row = result.rows[0];
  if (!row) throw new Error("Monitor request insert returned no row");
  return row;
}

// A failed worker can leave the request in TRIAGED. Read the last operation
// so a reload still distinguishes a retryable failure from an in-flight trial.
const REQUEST_READ_COLUMNS = `${REQUEST_COLUMNS},
  CASE WHEN status='TRIAGED' THEN (
    SELECT o.status FROM monitor_request_messages m
    JOIN operations o ON o.id=m.operation_id AND o.organization_id=m.organization_id AND o.project_id=m.project_id
    WHERE m.organization_id=monitor_requests.organization_id AND m.project_id=monitor_requests.project_id
      AND m.request_id=monitor_requests.id AND m.role='SYSTEM' AND o.operation_type='request.trial'
    ORDER BY m.created_at DESC, m.id DESC LIMIT 1
  ) END AS "trialStatus"`;

export async function listMonitorRequests(
  tx: StoreTransaction,
  options: { limit?: number; status?: string; groupKey?: string; ids?: readonly string[] } = {},
): Promise<Record<string, unknown>[]> {
  if (options.ids?.some((id) => !isUuid(id))) return [];
  const hasExactSelector = options.groupKey !== undefined || options.ids !== undefined;
  const limit = options.limit === undefined && hasExactSelector
    ? null
    : Math.max(1, Math.min(200, Math.trunc(options.limit ?? 100)));
  const result = await tx.query(
    `SELECT ${REQUEST_READ_COLUMNS} FROM monitor_requests
      WHERE organization_id = $1 AND project_id = $2
        AND ($3::text IS NULL OR status = $3)
        AND ($4::text IS NULL OR group_key = $4)
        AND ($5::uuid[] IS NULL OR id = ANY($5::uuid[]))
      ORDER BY created_at DESC, id DESC LIMIT $6`,
    [tx.scope.organizationId, tx.scope.projectId, options.status ?? null,
      options.groupKey ?? null, options.ids ?? null, limit],
  );
  return result.rows;
}

export async function getMonitorRequest(tx: StoreTransaction, id: string): Promise<Record<string, unknown> | null> {
  const result = await tx.query(
    `SELECT ${REQUEST_READ_COLUMNS} FROM monitor_requests
      WHERE organization_id = $1 AND project_id = $2 AND id = $3`,
    [tx.scope.organizationId, tx.scope.projectId, id],
  );
  return result.rows[0] ?? null;
}

const REQUEST_MESSAGE_COLUMNS = `id, request_id AS "requestId", role, content, created_by AS "createdBy",
  request_version AS "requestVersion", operation_id AS "operationId", metadata,
  created_at AS "createdAt", updated_at AS "updatedAt"`;

export async function createMonitorRequestMessage(
  tx: StoreTransaction,
  input: CreateMonitorRequestMessageInput,
): Promise<Record<string, unknown>> {
  const inserted = await tx.query(
    `INSERT INTO monitor_request_messages
       (id, organization_id, project_id, request_id, role, content, created_by, request_version, operation_id, metadata)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)
     ${input.role === "ASSISTANT" ? "ON CONFLICT DO NOTHING" : ""}
     RETURNING ${REQUEST_MESSAGE_COLUMNS}`,
    [input.id ?? randomUUID(), tx.scope.organizationId, tx.scope.projectId, input.requestId, input.role,
      input.content, input.createdBy === undefined ? tx.scope.userId : input.createdBy, input.requestVersion, input.operationId ?? null,
      JSON.stringify(input.metadata ?? {})],
  );
  if (inserted.rows[0]) return inserted.rows[0];
  if (input.role === "ASSISTANT" && input.operationId) {
    const existing = await tx.query(
      `SELECT ${REQUEST_MESSAGE_COLUMNS} FROM monitor_request_messages
        WHERE organization_id = $1 AND project_id = $2 AND operation_id = $3 AND role = 'ASSISTANT'`,
      [tx.scope.organizationId, tx.scope.projectId, input.operationId],
    );
    if (existing.rows[0]) return existing.rows[0];
  }
  throw new Error("Monitor request message insert returned no row");
}

export async function upsertMonitorRequestStatusMessage(
  tx: StoreTransaction,
  input: Omit<CreateMonitorRequestMessageInput, "role">,
): Promise<Record<string, unknown>> {
  if (!input.operationId) throw new Error("Request status message requires an operation id");
  const result = await tx.query(
    `INSERT INTO monitor_request_messages
       (id, organization_id, project_id, request_id, role, content, created_by, request_version, operation_id, metadata)
     VALUES ($1, $2, $3, $4, 'SYSTEM', $5, $6, $7, $8, $9::jsonb)
     ON CONFLICT (organization_id, project_id, operation_id)
       WHERE role = 'SYSTEM' AND operation_id IS NOT NULL
     DO UPDATE SET content = EXCLUDED.content, created_by = EXCLUDED.created_by,
                   request_version = EXCLUDED.request_version, metadata = EXCLUDED.metadata,
                   updated_at = now()
     RETURNING ${REQUEST_MESSAGE_COLUMNS}`,
    [input.id ?? randomUUID(), tx.scope.organizationId, tx.scope.projectId, input.requestId,
      input.content, input.createdBy === undefined ? tx.scope.userId : input.createdBy, input.requestVersion, input.operationId,
      JSON.stringify(input.metadata ?? {})],
  );
  if (!result.rows[0]) throw new Error("Monitor request status message upsert returned no row");
  return result.rows[0];
}

export async function listMonitorRequestMessages(
  tx: StoreTransaction,
  requestId: string,
): Promise<Record<string, unknown>[]> {
  const result = await tx.query(
    `SELECT ${REQUEST_MESSAGE_COLUMNS} FROM monitor_request_messages
      WHERE organization_id = $1 AND project_id = $2 AND request_id = $3
      ORDER BY created_at ASC, id ASC LIMIT 500`,
    [tx.scope.organizationId, tx.scope.projectId, requestId],
  );
  return result.rows;
}

export async function updateMonitorRequestStatus(
  tx: StoreTransaction,
  input: { id: string; status: string; expectedVersion: number },
): Promise<Record<string, unknown> | null> {
  const result = await tx.query(
    `UPDATE monitor_requests SET status = $4, version = version + 1, updated_at = now()
      WHERE organization_id = $1 AND project_id = $2 AND id = $3 AND version = $5
      RETURNING ${REQUEST_COLUMNS}`,
    [tx.scope.organizationId, tx.scope.projectId, input.id, input.status, input.expectedVersion],
  );
  return result.rows[0] ?? null;
}

export async function recordMonitorRequestClarification(
  tx: StoreTransaction,
  input: { id: string; expectedVersion: number; clarificationId: string; answer: string },
): Promise<Record<string, unknown> | null> {
  const result = await tx.query(
    `UPDATE monitor_requests
        SET description = concat_ws(E'\\n\\n', NULLIF(description, ''), '用户补充：' || $6),
            clarifications = clarifications || jsonb_build_array(jsonb_build_object(
              'id', $5::text, 'answer', $6::text, 'submittedBy', $7::text,
              'submittedAt', now(), 'previousDescription', description)),
            status = 'TRIAGED', version = version + 1, updated_at = now()
      WHERE organization_id = $1 AND project_id = $2 AND id = $3 AND version = $4
        AND status IN ('GAPS', 'NEEDS_CLARIFICATION')
      RETURNING ${REQUEST_COLUMNS}`,
    [tx.scope.organizationId, tx.scope.projectId, input.id, input.expectedVersion,
      input.clarificationId, input.answer, tx.scope.userId],
  );
  return result.rows[0] ?? null;
}

const CAPABILITY_COLUMNS = `id, organization_id AS "organizationId", project_id AS "projectId",
  name, business_domain AS domain, object_type AS "objectType", tags, source_type AS "sourceType",
  source_ref AS "sourceRef", skill_content AS "skillContent", scope, input_contract AS "inputContract", output_contract AS "outputContract",
  refresh_seconds AS "freshnessSeconds", credential_ref AS "credentialRef", owner_user_id AS "ownerUserId",
  status, version, source_profile AS "sourceProfile",
  created_by AS "createdBy", created_at AS "createdAt", updated_at AS "updatedAt"`;

export async function listCapabilities(
  tx: StoreTransaction,
  options: { limit?: number; status?: string; domain?: string; objectType?: string; tag?: string; scope?: Record<string, unknown> } = {},
): Promise<Record<string, unknown>[]> {
  const limit = options.limit === undefined && options.scope !== undefined
    ? null
    : Math.max(1, Math.min(200, Math.trunc(options.limit ?? 100)));
  const result = await tx.query(
    `SELECT ${CAPABILITY_COLUMNS} FROM capabilities
      WHERE organization_id = $1 AND project_id = $2
        AND ($3::text IS NULL OR status = $3)
        AND ($4::text IS NULL OR business_domain = $4)
        AND ($5::text IS NULL OR object_type = $5)
        AND ($6::text IS NULL OR $6 = ANY(tags))
        AND ($7::jsonb IS NULL OR scope = $7::jsonb)
      ORDER BY business_domain, name LIMIT $8`,
    [tx.scope.organizationId, tx.scope.projectId, options.status ?? null,
      options.domain ?? null, options.objectType ?? null, options.tag ?? null,
      options.scope === undefined ? null : JSON.stringify(options.scope), limit],
  );
  return result.rows;
}

export async function hasRegisteredActiveSkill(tx: StoreTransaction, skillRef: string): Promise<boolean> {
  return (await getActiveSkillSnapshot(tx, skillRef)) !== null;
}

export async function getActiveSkillSnapshot(tx: StoreTransaction, skillRef: string): Promise<SkillSnapshot | null> {
  const result = await tx.query<{ id: string; version: number; sourceRef: string; skillContent: string }>(
    `SELECT id, version, source_ref AS "sourceRef", skill_content AS "skillContent"
       FROM capabilities
      WHERE organization_id = $1 AND project_id = $2
        AND source_type = 'SKILL' AND source_ref = $3 AND status = 'ACTIVE'
      ORDER BY version DESC, id LIMIT 1 FOR SHARE`,
    [tx.scope.organizationId, tx.scope.projectId, skillRef],
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    skillRef: row.sourceRef,
    capabilityId: String(row.id),
    capabilityVersion: Number(row.version),
    contentSha256: createHash("sha256").update(row.skillContent).digest("hex"),
    content: row.skillContent,
  };
}

export async function upsertCapability(
  tx: StoreTransaction,
  input: UpsertCapabilityInput,
): Promise<Record<string, unknown>> {
  const result = await tx.query(
    `INSERT INTO capabilities
       (id, organization_id, project_id, name, business_domain, object_type, tags, source_type,
        source_ref, skill_content, scope, input_contract, output_contract, refresh_seconds, credential_ref,
        owner_user_id, status, created_by, source_profile)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12::jsonb, $13::jsonb, $14, $15, $16, $17, $18, $19::jsonb)
     ON CONFLICT (organization_id, project_id, id) DO UPDATE SET
       source_profile = CASE WHEN $20::boolean THEN EXCLUDED.source_profile ELSE capabilities.source_profile END,
       name = EXCLUDED.name, business_domain = EXCLUDED.business_domain,
       object_type = EXCLUDED.object_type, tags = EXCLUDED.tags, source_type = EXCLUDED.source_type,
       source_ref = EXCLUDED.source_ref, skill_content = EXCLUDED.skill_content, scope = EXCLUDED.scope,
       input_contract = EXCLUDED.input_contract, output_contract = EXCLUDED.output_contract,
       refresh_seconds = EXCLUDED.refresh_seconds, credential_ref = EXCLUDED.credential_ref,
       owner_user_id = EXCLUDED.owner_user_id, status = EXCLUDED.status,
       version = capabilities.version + 1, updated_at = now()
     RETURNING ${CAPABILITY_COLUMNS}`,
    [input.id, tx.scope.organizationId, tx.scope.projectId, input.name, input.businessDomain ?? "",
      input.objectType ?? "", input.tags ?? [], input.sourceType, input.sourceRef ?? "", input.skillContent ?? "",
      JSON.stringify(input.scope ?? {}), JSON.stringify(input.inputContract ?? {}),
      JSON.stringify(input.outputContract ?? {}), input.freshnessSeconds ?? null,
      input.credentialRef ?? null, input.ownerUserId ?? null, input.status ?? "ACTIVE", tx.scope.userId,
      input.sourceProfile ? JSON.stringify(input.sourceProfile) : null, input.sourceProfile !== undefined],
  );
  const row = result.rows[0];
  if (!row) throw new Error("Capability upsert returned no row");
  return row;
}

const GAP_COLUMNS = `id, organization_id AS "organizationId", project_id AS "projectId",
  gap_key AS "gapKey", kind, title, reason, impact, recommendation,
  related_request_ids AS "requestIds", evidence, status, version,
  created_by AS "createdBy", created_at AS "createdAt", updated_at AS "updatedAt"`;

export async function listGaps(
  tx: StoreTransaction,
  options: { limit?: number; status?: string; id?: string; gapKey?: string; requestId?: string } = {},
): Promise<Record<string, unknown>[]> {
  if ((options.id !== undefined && !isUuid(options.id))
    || (options.requestId !== undefined && !isUuid(options.requestId))) return [];
  const hasExactSelector = options.id !== undefined || options.gapKey !== undefined || options.requestId !== undefined;
  const limit = options.limit === undefined && hasExactSelector
    ? null
    : Math.max(1, Math.min(200, Math.trunc(options.limit ?? 100)));
  const result = await tx.query(
    `SELECT ${GAP_COLUMNS} FROM gaps
      WHERE organization_id = $1 AND project_id = $2
        AND ($3::text IS NULL OR status = $3)
        AND ($4::uuid IS NULL OR id = $4::uuid)
        AND ($5::text IS NULL OR gap_key = $5)
        AND ($6::uuid IS NULL OR $6::uuid = ANY(related_request_ids))
      ORDER BY updated_at DESC, id LIMIT $7`,
    [tx.scope.organizationId, tx.scope.projectId, options.status ?? null,
      options.id ?? null, options.gapKey ?? null, options.requestId ?? null, limit],
  );
  return result.rows;
}

export async function upsertGap(tx: StoreTransaction, input: UpsertGapInput): Promise<Record<string, unknown>> {
  const id = input.id ?? randomUUID();
  const result = await tx.query(
    `INSERT INTO gaps
       (id, organization_id, project_id, gap_key, kind, title, reason, impact,
        recommendation, related_request_ids, evidence, status, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::uuid[], $11::jsonb, $12, $13)
     ON CONFLICT (organization_id, project_id, gap_key) DO UPDATE SET
       kind = EXCLUDED.kind, title = EXCLUDED.title, reason = EXCLUDED.reason,
       impact = EXCLUDED.impact, recommendation = EXCLUDED.recommendation,
       related_request_ids = EXCLUDED.related_request_ids, evidence = EXCLUDED.evidence,
       status = EXCLUDED.status, version = gaps.version + 1, updated_at = now()
     RETURNING ${GAP_COLUMNS}`,
    [id, tx.scope.organizationId, tx.scope.projectId, input.gapKey, input.kind, input.title,
      input.reason, input.impact ?? "", input.recommendation ?? "",
      input.relatedRequestIds ?? [], JSON.stringify(input.evidence ?? []), input.status ?? "OPEN", tx.scope.userId],
  );
  const row = result.rows[0];
  if (!row) throw new Error("Gap upsert returned no row");
  return row;
}

const VERSIONED_CONFIG_COLUMNS = `config.id, config.organization_id AS "organizationId", config.project_id AS "projectId",
  config.name, config.summary, config.status, config.current_version AS "currentVersion",
  config.approved_version AS "approvedVersion", config.running_version AS "runningVersion",
  config.running_collector_version_id AS "runningCollectorVersionId", config.owner_user_id AS "ownerUserId",
  config.created_by AS "createdBy", config.created_at AS "createdAt", config.updated_at AS "updatedAt",
  config.closed_events AS "closedEvents", config.false_positives AS "falsePositives"`;

export interface ListRulesOptions {
  limit?: number;
  id?: string;
  summary?: string;
  activeCapability?: { capabilityId: string; objectType: string };
}

export async function listRules(tx: StoreTransaction, input: number | ListRulesOptions = 100): Promise<Record<string, unknown>[]> {
  const options = typeof input === "number" ? { limit: input } : input;
  if (options.id !== undefined && !isUuid(options.id)) return [];
  const hasExactSelector = options.id !== undefined || options.summary !== undefined || options.activeCapability !== undefined;
  const limit = options.limit === undefined && hasExactSelector
    ? null
    : Math.max(1, Math.min(200, Math.trunc(options.limit ?? 100)));
  if (options.activeCapability && (!options.activeCapability.capabilityId || !options.activeCapability.objectType)) {
    throw new Error("Active rule lookup requires a capability and object type");
  }
  const result = await tx.query(
    `SELECT ${VERSIONED_CONFIG_COLUMNS},
            EXISTS (SELECT 1 FROM rule_versions v JOIN connection_trials t
              ON t.rule_version_id=v.id AND t.organization_id=v.organization_id AND t.project_id=v.project_id
              WHERE v.organization_id=config.organization_id AND v.project_id=config.project_id
                AND v.rule_id=config.id AND v.version=config.current_version) AS "connectionManaged",
            COALESCE(jsonb_agg(jsonb_build_object(
              'id', version_row.id, 'version', version_row.version,
              'status', CASE version_row.review_status WHEN 'PENDING' THEN 'PENDING_REVIEW' ELSE version_row.review_status END,
              'severity', version_row.severity, 'definition', version_row.definition,
              'skillRef', version_row.skill_ref, 'skillSnapshot', version_row.skill_snapshot,
              'notificationPolicy', version_row.notification_policy,
              'createdAt', version_row.created_at, 'reviewedBy', version_row.reviewed_by,
              'reviewComment', version_row.review_comment,
              'reusedCollectorVersionId', version_row.reused_collector_version_id,
              'reusedCapabilityVersion', version_row.reused_capability_version,
              'reuse', version_row.reuse_snapshot->'summary',
              'verification', version_row.reuse_verification
            ) ORDER BY version_row.version) FILTER (WHERE version_row.id IS NOT NULL), '[]'::jsonb) AS versions
       FROM rules AS config
       LEFT JOIN rule_versions AS version_row
         ON version_row.organization_id = config.organization_id
        AND version_row.project_id = config.project_id AND version_row.rule_id = config.id
      WHERE config.organization_id = $1 AND config.project_id = $2
        AND ($3::uuid IS NULL OR config.id = $3::uuid)
        AND ($4::text IS NULL OR config.summary = $4)
        AND ($5::text IS NULL OR (
          config.status = 'ACTIVE' AND config.running_version IS NOT NULL AND EXISTS (
            SELECT 1 FROM rule_versions AS active_version
             WHERE active_version.organization_id = config.organization_id
               AND active_version.project_id = config.project_id
               AND active_version.rule_id = config.id
               AND active_version.version = config.running_version
               AND active_version.review_status = 'APPROVED'
               -- An arrival check evaluates one complete snapshot, never a single record.
               AND NOT (active_version.definition ? 'expectedArrival')
               AND active_version.definition->>'capabilityId' = $5
               AND active_version.definition->>'objectType' = $6
          )
        ))
      GROUP BY config.id ORDER BY config.updated_at DESC, config.id LIMIT $7`,
    [tx.scope.organizationId, tx.scope.projectId, options.id ?? null, options.summary ?? null,
      options.activeCapability?.capabilityId ?? null, options.activeCapability?.objectType ?? null, limit],
  );
  return result.rows;
}

export async function createRuleWithVersion(
  tx: StoreTransaction,
  input: { id?: string; name: string; summary?: string; content: VersionContentInput },
): Promise<Record<string, unknown>> {
  const id = input.id ?? randomUUID();
  await tx.query(
    `INSERT INTO rules (id, organization_id, project_id, name, summary, created_by)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [id, tx.scope.organizationId, tx.scope.projectId, input.name, input.summary ?? "", tx.scope.userId],
  );
  const version = await tx.query(
    `INSERT INTO rule_versions
       (id, organization_id, project_id, rule_id, version, definition, severity,
        skill_ref, skill_snapshot, notification_policy, created_by)
     VALUES ($1, $2, $3, $4, 1, $5::jsonb, $6, $7, $8::jsonb, $9::jsonb, $10)
     RETURNING id, rule_id AS "ruleId", version, definition,
       review_status AS "reviewStatus", created_at AS "createdAt"`,
    [randomUUID(), tx.scope.organizationId, tx.scope.projectId, id,
      JSON.stringify(input.content.definition), input.content.severity ?? "MEDIUM",
      input.content.skillRef ?? null, input.content.skillSnapshot ? JSON.stringify(input.content.skillSnapshot) : null,
      JSON.stringify(input.content.notificationPolicy ?? {}), tx.scope.userId],
  );
  const row = version.rows[0];
  if (!row) throw new Error("Rule version insert returned no row");
  return { id, name: input.name, summary: input.summary ?? "", currentVersion: 1, status: "DRAFT", versions: [row] };
}

export async function createRuleVersion(
  tx: StoreTransaction,
  input: { ruleId: string; expectedCurrentVersion: number; content: VersionContentInput },
): Promise<Record<string, unknown> | null> {
  const nextVersion = input.expectedCurrentVersion + 1;
  if (input.content.version !== nextVersion) return null;
  const parent = await tx.query(
    `UPDATE rules SET current_version = $4, updated_at = now()
      WHERE organization_id = $1 AND project_id = $2 AND id = $3 AND current_version = $5
      RETURNING id`,
    [tx.scope.organizationId, tx.scope.projectId, input.ruleId, nextVersion, input.expectedCurrentVersion],
  );
  if (!parent.rowCount) return null;
  const result = await tx.query(
    `INSERT INTO rule_versions
       (id, organization_id, project_id, rule_id, version, definition, severity,
        skill_ref, skill_snapshot, notification_policy, created_by)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9::jsonb, $10::jsonb, $11)
     RETURNING id, rule_id AS "ruleId", version, definition, review_status AS "reviewStatus", created_at AS "createdAt"`,
    [randomUUID(), tx.scope.organizationId, tx.scope.projectId, input.ruleId, nextVersion,
      JSON.stringify(input.content.definition), input.content.severity ?? "MEDIUM",
      input.content.skillRef ?? null, input.content.skillSnapshot ? JSON.stringify(input.content.skillSnapshot) : null,
      JSON.stringify(input.content.notificationPolicy ?? {}), tx.scope.userId],
  );
  return result.rows[0] ?? null;
}

export async function reviewRuleVersion(
  tx: StoreTransaction,
  input: { ruleId: string; version: number; decision: "approve" | "reject"; comment?: string },
): Promise<Record<string, unknown> | null> {
  const locked = await tx.query(
    `SELECT id FROM rules WHERE organization_id = $1 AND project_id = $2
      AND id = $3 AND current_version = $4 FOR UPDATE`,
    [tx.scope.organizationId, tx.scope.projectId, input.ruleId, input.version],
  );
  if (!locked.rowCount) return null;
  const reviewStatus = input.decision === "approve" ? "APPROVED" : "REJECTED";
  const result = await tx.query(
    `UPDATE rule_versions SET review_status = $5, review_comment = $6,
         reviewed_by = $7, reviewed_at = now()
      WHERE organization_id = $1 AND project_id = $2 AND rule_id = $3
        AND version = $4 AND review_status = 'PENDING'
      RETURNING id, rule_id AS "ruleId", version, review_status AS "reviewStatus",
        review_comment AS "reviewComment", reviewed_by AS "reviewedBy", reviewed_at AS "reviewedAt"`,
    [tx.scope.organizationId, tx.scope.projectId, input.ruleId, input.version,
      reviewStatus, input.comment ?? "", tx.scope.userId],
  );
  const row = result.rows[0];
  if (!row) return null;
  if (input.decision === "approve") {
    await tx.query(
      `UPDATE rules SET approved_version = $4, updated_at = now()
        WHERE organization_id = $1 AND project_id = $2 AND id = $3 AND current_version = $4`,
      [tx.scope.organizationId, tx.scope.projectId, input.ruleId, input.version],
    );
  }
  return row;
}

export async function setRuleAction(
  tx: StoreTransaction,
  input: { ruleId: string; expectedCurrentVersion: number; collectorVersionId?: string; action: "activate" | "pause" | "rollback"; targetVersion?: number },
): Promise<Record<string, unknown> | null> {
  if (input.action === "rollback") {
    if (input.targetVersion === undefined) return null;
    const result = await tx.query(
      `UPDATE rules AS config SET status = 'ACTIVE', running_version = $4, running_collector_version_id = $6,
           updated_at = now()
        WHERE config.organization_id = $1 AND config.project_id = $2 AND config.id = $3
          AND config.current_version = $5
          AND EXISTS (SELECT 1 FROM rule_versions version_row
            WHERE version_row.organization_id = config.organization_id
              AND version_row.project_id = config.project_id AND version_row.rule_id = config.id
              AND version_row.version = $4 AND version_row.review_status = 'APPROVED')
        RETURNING ${VERSIONED_CONFIG_COLUMNS}`,
      [tx.scope.organizationId, tx.scope.projectId, input.ruleId, input.targetVersion, input.expectedCurrentVersion, input.collectorVersionId ?? null],
    );
    return result.rows[0] ?? null;
  }
  const status = input.action === "activate" ? "ACTIVE" : "PAUSED";
  const result = await tx.query(
    `UPDATE rules AS config SET status = $4, updated_at = now(),
           running_version = CASE WHEN $4 = 'ACTIVE' THEN config.current_version ELSE config.running_version END,
           running_collector_version_id = CASE WHEN $4 = 'ACTIVE' THEN $6 ELSE config.running_collector_version_id END
      WHERE config.organization_id = $1 AND config.project_id = $2 AND config.id = $3
        AND config.current_version = $5
        AND ($4 <> 'ACTIVE' OR (config.approved_version = config.current_version AND EXISTS (
          SELECT 1 FROM rule_versions version_row WHERE version_row.organization_id = config.organization_id
            AND version_row.project_id = config.project_id AND version_row.rule_id = config.id
            AND version_row.version = config.approved_version AND version_row.review_status = 'APPROVED')))
      RETURNING ${VERSIONED_CONFIG_COLUMNS}`,
    [tx.scope.organizationId, tx.scope.projectId, input.ruleId, status, input.expectedCurrentVersion, input.collectorVersionId ?? null],
  );
  return result.rows[0] ?? null;
}

export async function listCollectors(
  tx: StoreTransaction,
  input: number | { limit?: number; name?: string } = 100,
): Promise<Record<string, unknown>[]> {
  const options = typeof input === "number" ? { limit: input } : input;
  const limit = options.limit === undefined && options.name !== undefined
    ? null
    : Math.max(1, Math.min(200, Math.trunc(options.limit ?? 100)));
  const result = await tx.query(
    `SELECT config.id, config.organization_id AS "organizationId", config.project_id AS "projectId",
            config.name, config.source_type AS "sourceType", config.status,
            config.current_version AS "currentVersion", config.approved_version AS "approvedVersion",
            config.running_version AS "runningVersion",
            EXISTS (SELECT 1 FROM collector_versions v JOIN connection_trials t
              ON t.collector_version_id=v.id AND t.organization_id=v.organization_id AND t.project_id=v.project_id
              WHERE v.organization_id=config.organization_id AND v.project_id=config.project_id
                AND v.collector_id=config.id AND v.version=config.current_version) AS "connectionManaged",
            COALESCE(jsonb_agg(jsonb_build_object(
              'id', version_row.id, 'version', version_row.version,
              'status', CASE version_row.review_status WHEN 'PENDING' THEN 'PENDING_REVIEW' ELSE version_row.review_status END,
              'definition', version_row.definition, 'cadenceSeconds', version_row.cadence_seconds,
              'capabilityVersion', version_row.approved_capability_version,
              'currentCapabilityVersion', CASE WHEN cap.status='ACTIVE' THEN cap.version END,
              'credentialRef', version_row.credential_ref,
              'createdAt', version_row.created_at
            ) ORDER BY version_row.version) FILTER (WHERE version_row.id IS NOT NULL), '[]'::jsonb) AS versions
       FROM collectors AS config LEFT JOIN collector_versions AS version_row
         ON version_row.organization_id = config.organization_id
        AND version_row.project_id = config.project_id AND version_row.collector_id = config.id
       LEFT JOIN capabilities cap
         ON cap.organization_id = config.organization_id AND cap.project_id = config.project_id
        AND cap.id::text = version_row.definition->>'capabilityId'
      WHERE config.organization_id = $1 AND config.project_id = $2
        AND ($3::text IS NULL OR config.name = $3)
      GROUP BY config.id ORDER BY config.updated_at DESC, config.id LIMIT $4`,
    [tx.scope.organizationId, tx.scope.projectId, options.name ?? null, limit],
  );
  return result.rows;
}

export async function createCollectorWithVersion(
  tx: StoreTransaction,
  input: { id?: string; name: string; sourceType: string; content: VersionContentInput },
): Promise<Record<string, unknown>> {
  const id = input.id ?? randomUUID();
  await tx.query(
    `INSERT INTO collectors (id, organization_id, project_id, name, source_type, created_by)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [id, tx.scope.organizationId, tx.scope.projectId, input.name, input.sourceType, tx.scope.userId],
  );
  const result = await tx.query(
    `INSERT INTO collector_versions
       (id, organization_id, project_id, collector_id, version, definition,
        credential_ref, cadence_seconds, created_by)
     VALUES ($1, $2, $3, $4, 1, $5::jsonb, $6, $7, $8)
     RETURNING id, collector_id AS "collectorId", version, definition,
       review_status AS "reviewStatus", created_at AS "createdAt"`,
    [randomUUID(), tx.scope.organizationId, tx.scope.projectId, id, JSON.stringify(input.content.definition),
      input.content.credentialRef ?? null, input.content.cadenceSeconds ?? null, tx.scope.userId],
  );
  const version = result.rows[0];
  if (!version) throw new Error("Collector version insert returned no row");
  return { id, name: input.name, sourceType: input.sourceType, currentVersion: 1, status: "DRAFT", versions: [version] };
}

export async function createCollectorVersion(
  tx: StoreTransaction,
  input: { collectorId: string; expectedCurrentVersion: number; content: VersionContentInput },
): Promise<Record<string, unknown> | null> {
  const nextVersion = input.expectedCurrentVersion + 1;
  if (input.content.version !== nextVersion) return null;
  const parent = await tx.query(
      `UPDATE collectors SET current_version = $4, updated_at = now()
      WHERE organization_id = $1 AND project_id = $2 AND id = $3 AND current_version = $5
      RETURNING id`,
    [tx.scope.organizationId, tx.scope.projectId, input.collectorId, nextVersion, input.expectedCurrentVersion],
  );
  if (!parent.rowCount) return null;
  const result = await tx.query(
    `INSERT INTO collector_versions
       (id, organization_id, project_id, collector_id, version, definition,
        credential_ref, cadence_seconds, created_by)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9)
     RETURNING id, collector_id AS "collectorId", version, definition,
       review_status AS "reviewStatus", created_at AS "createdAt"`,
    [randomUUID(), tx.scope.organizationId, tx.scope.projectId, input.collectorId, nextVersion,
      JSON.stringify(input.content.definition), input.content.credentialRef ?? null,
      input.content.cadenceSeconds ?? null, tx.scope.userId],
  );
  return result.rows[0] ?? null;
}

export async function reviewCollectorVersion(
  tx: StoreTransaction,
  input: { collectorId: string; version: number; decision: "approve" | "reject"; comment?: string },
): Promise<Record<string, unknown> | null> {
  const locked = await tx.query(
    `SELECT id FROM collectors WHERE organization_id = $1 AND project_id = $2
      AND id = $3 AND current_version = $4 FOR UPDATE`,
    [tx.scope.organizationId, tx.scope.projectId, input.collectorId, input.version],
  );
  if (!locked.rowCount) return null;
  const result = await tx.query(
    `UPDATE collector_versions SET review_status = $5, review_comment = $6,
         approved_capability_version = CASE WHEN $5 = 'APPROVED' THEN (
           SELECT cap.version FROM capabilities cap
           WHERE cap.organization_id=$1 AND cap.project_id=$2
             AND cap.id::text=collector_versions.definition->>'capabilityId' AND cap.status='ACTIVE'
           FOR SHARE
         ) END,
         reviewed_by = $7, reviewed_at = now()
      WHERE organization_id = $1 AND project_id = $2 AND collector_id = $3
        AND version = $4 AND review_status = 'PENDING'
      RETURNING id, collector_id AS "collectorId", version, review_status AS "reviewStatus",
        review_comment AS "reviewComment", reviewed_by AS "reviewedBy", reviewed_at AS "reviewedAt"`,
    [tx.scope.organizationId, tx.scope.projectId, input.collectorId, input.version,
      input.decision === "approve" ? "APPROVED" : "REJECTED", input.comment ?? "", tx.scope.userId],
  );
  const row = result.rows[0];
  if (!row) return null;
  if (input.decision === "approve") {
    await tx.query(
      `UPDATE collectors SET approved_version = $4, updated_at = now()
        WHERE organization_id = $1 AND project_id = $2 AND id = $3 AND current_version = $4`,
      [tx.scope.organizationId, tx.scope.projectId, input.collectorId, input.version],
    );
  }
  return row;
}

export async function setCollectorAction(
  tx: StoreTransaction,
  input: { collectorId: string; expectedCurrentVersion: number; action: "activate" | "pause" | "rollback"; targetVersion?: number },
): Promise<Record<string, unknown> | null> {
  if (input.action === "rollback") {
    if (input.targetVersion === undefined) return null;
    const result = await tx.query(
      `UPDATE collectors AS config SET status = 'ACTIVE', running_version = $4,
           updated_at = now()
        WHERE config.organization_id = $1 AND config.project_id = $2 AND config.id = $3
          AND config.current_version = $5
          AND EXISTS (SELECT 1 FROM collector_versions version_row
            WHERE version_row.organization_id = config.organization_id
              AND version_row.project_id = config.project_id AND version_row.collector_id = config.id
              AND version_row.version = $4 AND version_row.review_status = 'APPROVED')
        RETURNING id, name, source_type AS "sourceType", status, current_version AS "currentVersion",
          approved_version AS "approvedVersion", running_version AS "runningVersion"`,
      [tx.scope.organizationId, tx.scope.projectId, input.collectorId, input.targetVersion, input.expectedCurrentVersion],
    );
    return result.rows[0] ?? null;
  }
  const status = input.action === "activate" ? "ACTIVE" : "PAUSED";
  const result = await tx.query(
    `UPDATE collectors AS config SET status = $4, updated_at = now(),
           running_version = CASE WHEN $4 = 'ACTIVE' THEN config.current_version ELSE config.running_version END
      WHERE config.organization_id = $1 AND config.project_id = $2 AND config.id = $3
        AND config.current_version = $5
        AND ($4 <> 'ACTIVE' OR (config.approved_version = config.current_version AND EXISTS (
          SELECT 1 FROM collector_versions version_row WHERE version_row.organization_id = config.organization_id
            AND version_row.project_id = config.project_id AND version_row.collector_id = config.id
            AND version_row.version = config.approved_version AND version_row.review_status = 'APPROVED')))
      RETURNING id, name, source_type AS "sourceType", status, current_version AS "currentVersion",
        approved_version AS "approvedVersion", running_version AS "runningVersion"`,
    [tx.scope.organizationId, tx.scope.projectId, input.collectorId, status, input.expectedCurrentVersion],
  );
  return result.rows[0] ?? null;
}

const MONITOR_EVENT_COLUMNS = `event_row.id, event_row.organization_id AS "organizationId",
  event_row.project_id AS "projectId", event_row.event_key AS "eventKey",
  event_row.source_event_id AS "sourceEventId", event_row.title, event_row.object_type AS "objectType",
  event_row.object_ref AS "objectRef", event_row.severity, event_row.status,
  event_row.rule_version_id AS "ruleVersionId", event_row.collector_version_id AS "collectorVersionId",
  event_row.first_seen_at AS "firstSeenAt", event_row.last_seen_at AS "lastSeenAt",
  event_row.occurrence_count AS "occurrenceCount", event_row.version,
  latest_verdict.outcome AS verdict, latest_verdict.reason AS "verdictReason",
  latest_ticket.id AS "ticketId", latest_ticket.status AS "ticketStatus",
  COALESCE(evidence_totals.evidence_count, 0)::integer AS "evidenceCount"`;

const MONITOR_EVENT_JOINS = `LEFT JOIN LATERAL (
    SELECT outcome, reason FROM verdicts AS verdict_row
     WHERE verdict_row.organization_id = event_row.organization_id
       AND verdict_row.project_id = event_row.project_id AND verdict_row.event_id = event_row.id
     ORDER BY verdict_row.created_at DESC, verdict_row.id DESC LIMIT 1
  ) AS latest_verdict ON true
  LEFT JOIN LATERAL (
    SELECT id, status FROM tickets AS ticket_row
     WHERE ticket_row.organization_id = event_row.organization_id
       AND ticket_row.project_id = event_row.project_id AND ticket_row.event_id = event_row.id
     ORDER BY ticket_row.created_at DESC, ticket_row.id DESC LIMIT 1
  ) AS latest_ticket ON true
  LEFT JOIN LATERAL (
    SELECT count(*) AS evidence_count FROM evidence AS evidence_row
     WHERE evidence_row.organization_id = event_row.organization_id
       AND evidence_row.project_id = event_row.project_id AND evidence_row.event_id = event_row.id
  ) AS evidence_totals ON true`;

export async function createMonitorEvent(
  tx: StoreTransaction,
  input: CreateMonitorEventInput,
): Promise<{ event: Record<string, unknown>; inserted: boolean }> {
  const result = await tx.query(
    `INSERT INTO monitor_events
       (id, organization_id, project_id, event_key, source_event_id, correlation_key, title, object_type,
        object_ref, severity, rule_version_id, collector_version_id, first_seen_at, last_seen_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12,
             COALESCE($13, now()), COALESCE($13, now()))
     ON CONFLICT (organization_id, project_id, event_key, rule_version_id) DO NOTHING
     RETURNING id`,
    [input.id ?? randomUUID(), tx.scope.organizationId, tx.scope.projectId, input.eventKey,
      input.sourceEventId ?? null, input.correlationKey ?? null, input.title,
      input.objectType ?? "", input.objectRef ?? "", input.severity ?? "MEDIUM",
      input.ruleVersionId, input.collectorVersionId ?? null, input.observedAt ?? null],
  );
  const inserted = result.rowCount === 1;
  let eventId = result.rows[0]?.id as string | undefined;
  if (!eventId) {
    const existing = await tx.query(
      `UPDATE monitor_events SET last_seen_at = GREATEST(last_seen_at, COALESCE($5, now())),
           occurrence_count = occurrence_count + 1, updated_at = now(), version = version + 1
        WHERE organization_id = $1 AND project_id = $2 AND event_key = $3 AND rule_version_id = $4
        RETURNING id`,
      [tx.scope.organizationId, tx.scope.projectId, input.eventKey, input.ruleVersionId, input.observedAt ?? null],
    );
    eventId = existing.rows[0]?.id as string | undefined;
  }
  if (!eventId) throw new Error("Monitor event could not be created or found");
  const detail = await getMonitorEvent(tx, eventId);
  if (!detail) throw new Error("Created monitor event is not visible in the caller's tenant scope");
  return { event: detail, inserted };
}

export async function createOrMergeMonitorEvent(
  tx: StoreTransaction,
  input: CreateMonitorEventInput & { sourceEventId: string; correlationKey: string | null },
): Promise<{ event: Record<string, unknown>; inserted: boolean; duplicate: boolean }> {
  const { organizationId, projectId } = tx.scope;
  const lockKey = `${organizationId}:${projectId}:${input.ruleVersionId}:${input.correlationKey ?? `source:${input.sourceEventId}`}`;
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [lockKey]);

  const existingLink = await tx.query<{ eventId: string }>(
    `SELECT event_id AS "eventId" FROM monitor_event_sources
      WHERE organization_id = $1 AND project_id = $2 AND source_event_id = $3 AND rule_version_id = $4`,
    [organizationId, projectId, input.sourceEventId, input.ruleVersionId],
  );
  if (existingLink.rows[0]) {
    const event = await getMonitorEvent(tx, existingLink.rows[0].eventId);
    if (!event) throw new Error("Linked monitor event is not visible in the caller's tenant scope");
    return { event, inserted: false, duplicate: true };
  }

  let eventId: string | undefined;
  let inserted = false;
  if (input.correlationKey) {
    const active = await tx.query<{ id: string }>(
      `SELECT id FROM monitor_events
        WHERE organization_id = $1 AND project_id = $2 AND correlation_key = $3
          AND rule_version_id = $4 AND status IN ('OPEN', 'ACKNOWLEDGED', 'SILENCED')
        ORDER BY first_seen_at, id LIMIT 1 FOR UPDATE`,
      [organizationId, projectId, input.correlationKey, input.ruleVersionId],
    );
    if (active.rows[0]) {
      const updated = await tx.query<{ id: string }>(
        `UPDATE monitor_events
            SET last_seen_at = GREATEST(last_seen_at, COALESCE($4, now())),
                occurrence_count = occurrence_count + 1,
                severity = CASE WHEN array_position(ARRAY['INFO','LOW','MEDIUM','HIGH','CRITICAL'], $5::text)
                                      > array_position(ARRAY['INFO','LOW','MEDIUM','HIGH','CRITICAL'], severity)
                                THEN $5 ELSE severity END,
                updated_at = now(), version = version + 1
          WHERE organization_id = $1 AND project_id = $2 AND id = $3
          RETURNING id`,
        [organizationId, projectId, active.rows[0].id,
          input.observedAt ?? null, input.severity ?? "MEDIUM"],
      );
      eventId = updated.rows[0]?.id;
    }
  }

  if (!eventId) {
    const created = await createMonitorEvent(tx, input);
    eventId = String(created.event.id);
    inserted = created.inserted;
  }

  const linked = await tx.query<{ eventId: string }>(
    `INSERT INTO monitor_event_sources (organization_id, project_id, event_id, source_event_id, rule_version_id)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (organization_id, project_id, source_event_id, rule_version_id) DO NOTHING
     RETURNING event_id AS "eventId"`,
    [organizationId, projectId, eventId, input.sourceEventId, input.ruleVersionId],
  );
  if (!linked.rowCount) {
    const raced = await tx.query<{ eventId: string }>(
      `SELECT event_id AS "eventId" FROM monitor_event_sources
        WHERE organization_id = $1 AND project_id = $2 AND source_event_id = $3 AND rule_version_id = $4`,
      [organizationId, projectId, input.sourceEventId, input.ruleVersionId],
    );
    const racedId = raced.rows[0]?.eventId;
    if (!racedId) throw new Error("Monitor event source link could not be created or found");
    const event = await getMonitorEvent(tx, racedId);
    if (!event) throw new Error("Linked monitor event is not visible in the caller's tenant scope");
    return { event, inserted: false, duplicate: true };
  }

  const event = await getMonitorEvent(tx, eventId);
  if (!event) throw new Error("Created monitor event is not visible in the caller's tenant scope");
  return { event, inserted, duplicate: false };
}

export async function listMonitorEvents(
  tx: StoreTransaction,
  options: { limit?: number; status?: string; severity?: string } = {},
): Promise<Record<string, unknown>[]> {
  const limit = Math.max(1, Math.min(200, Math.trunc(options.limit ?? 100)));
  const result = await tx.query(
    `SELECT ${MONITOR_EVENT_COLUMNS} FROM monitor_events AS event_row
     ${MONITOR_EVENT_JOINS}
     WHERE event_row.organization_id = $1 AND event_row.project_id = $2
       AND ($3::text IS NULL OR event_row.status = $3)
       AND ($4::text IS NULL OR event_row.severity = $4)
     ORDER BY event_row.last_seen_at DESC, event_row.id DESC LIMIT $5`,
    [tx.scope.organizationId, tx.scope.projectId, options.status ?? null, options.severity ?? null, limit],
  );
  return result.rows;
}

export async function getMonitorEvent(tx: StoreTransaction, eventId: string): Promise<Record<string, unknown> | null> {
  const result = await tx.query(
    `SELECT ${MONITOR_EVENT_COLUMNS} FROM monitor_events AS event_row
     ${MONITOR_EVENT_JOINS}
     WHERE event_row.organization_id = $1 AND event_row.project_id = $2 AND event_row.id = $3`,
    [tx.scope.organizationId, tx.scope.projectId, eventId],
  );
  return result.rows[0] ?? null;
}

export async function createTicket(
  tx: StoreTransaction,
  input: { id?: string; eventId: string; businessKey?: string; title: string; severity: string; assigneeUserId?: string | null },
): Promise<{ ticket: Record<string, unknown>; inserted: boolean }> {
  const businessKey = input.businessKey ?? "primary";
  const result = await tx.query(
    `INSERT INTO tickets (id, organization_id, project_id, event_id, business_key, title, severity, assignee_user_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (organization_id, project_id, event_id, business_key) DO NOTHING
     RETURNING id`,
    [input.id ?? randomUUID(), tx.scope.organizationId, tx.scope.projectId,
      input.eventId, businessKey, input.title, input.severity, input.assigneeUserId ?? null],
  );
  const inserted = result.rowCount === 1;
  const ticketId = result.rows[0]?.id as string | undefined;
  const selected = ticketId
    ? await tx.query(`SELECT * FROM tickets WHERE organization_id = $1 AND project_id = $2 AND id = $3`,
      [tx.scope.organizationId, tx.scope.projectId, ticketId])
    : await tx.query(
      `SELECT * FROM tickets WHERE organization_id = $1 AND project_id = $2 AND event_id = $3 AND business_key = $4`,
      [tx.scope.organizationId, tx.scope.projectId, input.eventId, businessKey],
    );
  const row = selected.rows[0];
  if (!row) throw new Error("Ticket could not be created or found");
  return { ticket: row, inserted };
}

export async function listTickets(
  tx: StoreTransaction,
  options: { limit?: number; status?: string } = {},
): Promise<Record<string, unknown>[]> {
  const limit = Math.max(1, Math.min(200, Math.trunc(options.limit ?? 100)));
  const result = await tx.query(
    `SELECT ticket_row.id, ticket_row.organization_id AS "organizationId",
            ticket_row.project_id AS "projectId", ticket_row.event_id AS "eventId",
            event_row.title, event_row.object_type AS "objectType", event_row.object_ref AS "objectRef",
            ticket_row.business_key AS "businessKey", ticket_row.severity, ticket_row.status,
            ticket_row.assignee_user_id AS "assigneeUserId", ticket_row.version,
            ticket_row.opened_at AS "openedAt", ticket_row.resolved_at AS "resolvedAt",
            ticket_row.created_at AS "createdAt", ticket_row.updated_at AS "updatedAt"
       FROM tickets AS ticket_row JOIN monitor_events AS event_row
         ON event_row.organization_id = ticket_row.organization_id
        AND event_row.project_id = ticket_row.project_id AND event_row.id = ticket_row.event_id
      WHERE ticket_row.organization_id = $1 AND ticket_row.project_id = $2
        AND ($3::text IS NULL OR ticket_row.status = $3)
      ORDER BY ticket_row.updated_at DESC, ticket_row.id DESC LIMIT $4`,
    [tx.scope.organizationId, tx.scope.projectId, options.status ?? null, limit],
  );
  return result.rows;
}

export async function getTicket(tx: StoreTransaction, ticketId: string): Promise<Record<string, unknown> | null> {
  const result = await tx.query(
    `SELECT ticket_row.id, ticket_row.organization_id AS "organizationId",
            ticket_row.project_id AS "projectId", ticket_row.event_id AS "eventId",
            event_row.title, event_row.object_type AS "objectType", event_row.object_ref AS "objectRef",
            event_row.severity AS "eventSeverity", ticket_row.business_key AS "businessKey",
            ticket_row.severity, ticket_row.status, ticket_row.assignee_user_id AS "assigneeUserId",
            ticket_row.version, ticket_row.opened_at AS "openedAt", ticket_row.resolved_at AS "resolvedAt",
            ticket_row.created_at AS "createdAt", ticket_row.updated_at AS "updatedAt",
            COALESCE(action_rows.actions, '[]'::jsonb) AS actions,
            COALESCE(evidence_rows.evidence, '[]'::jsonb) AS evidence
       FROM tickets AS ticket_row JOIN monitor_events AS event_row
         ON event_row.organization_id = ticket_row.organization_id
        AND event_row.project_id = ticket_row.project_id AND event_row.id = ticket_row.event_id
       LEFT JOIN LATERAL (
         SELECT jsonb_agg(jsonb_build_object('id', action_row.id, 'userId', action_row.user_id,
           'action', action_row.action, 'comment', action_row.comment, 'createdAt', action_row.created_at)
           ORDER BY action_row.created_at) AS actions
           FROM ticket_actions AS action_row WHERE action_row.organization_id = ticket_row.organization_id
             AND action_row.project_id = ticket_row.project_id AND action_row.ticket_id = ticket_row.id
       ) AS action_rows ON true
       LEFT JOIN LATERAL (
         SELECT jsonb_agg(jsonb_build_object('id', evidence_row.id, 'sourceId', evidence_row.source_id,
           'sourceRef', evidence_row.source_ref, 'capturedAt', evidence_row.captured_at,
           'content', evidence_row.content, 'contentSha256', evidence_row.content_sha256,
           'authorizationRef', evidence_row.authorization_ref)
           ORDER BY evidence_row.captured_at DESC) AS evidence
           FROM evidence AS evidence_row WHERE evidence_row.organization_id = ticket_row.organization_id
             AND evidence_row.project_id = ticket_row.project_id AND evidence_row.ticket_id = ticket_row.id
       ) AS evidence_rows ON true
      WHERE ticket_row.organization_id = $1 AND ticket_row.project_id = $2 AND ticket_row.id = $3`,
    [tx.scope.organizationId, tx.scope.projectId, ticketId],
  );
  return result.rows[0] ?? null;
}

export async function applyTicketAction(
  tx: StoreTransaction,
  input: { ticketId: string; action: "ACKNOWLEDGE" | "START" | "SILENCE" | "RESOLVE" | "REOPEN" | "COMMENT"; comment?: string; expectedVersion: number },
): Promise<Record<string, unknown> | null> {
  const ticket = await tx.query(
    `UPDATE tickets SET
       status = CASE $4 WHEN 'ACKNOWLEDGE' THEN 'ACKNOWLEDGED' WHEN 'START' THEN 'IN_PROGRESS'
         WHEN 'SILENCE' THEN 'SILENCED' WHEN 'RESOLVE' THEN 'RESOLVED' WHEN 'REOPEN' THEN 'OPEN' ELSE status END,
       resolved_at = CASE $4 WHEN 'RESOLVE' THEN now() WHEN 'REOPEN' THEN NULL ELSE resolved_at END,
       version = version + 1, updated_at = now()
      WHERE organization_id = $1 AND project_id = $2 AND id = $3 AND version = $5
      RETURNING id, event_id AS "eventId", status, version, updated_at AS "updatedAt"`,
    [tx.scope.organizationId, tx.scope.projectId, input.ticketId, input.action, input.expectedVersion],
  );
  const row = ticket.rows[0];
  if (!row) return null;
  await tx.query(
    `INSERT INTO ticket_actions (id, organization_id, project_id, ticket_id, user_id, action, comment, expected_version)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [randomUUID(), tx.scope.organizationId, tx.scope.projectId, input.ticketId,
      tx.scope.userId, input.action, input.comment ?? "", input.expectedVersion],
  );
  if (input.action !== "COMMENT" && input.action !== "START") {
    const eventStatus = input.action === "ACKNOWLEDGE" ? "ACKNOWLEDGED"
      : input.action === "SILENCE" ? "SILENCED" : input.action === "RESOLVE" ? "RESOLVED" : "OPEN";
    await tx.query(
      `UPDATE monitor_events SET status = $4, version = version + 1, updated_at = now()
        WHERE organization_id = $1 AND project_id = $2 AND id = $3`,
      [tx.scope.organizationId, tx.scope.projectId, row.eventId, eventStatus],
    );
  }
  return row;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const objectValue = value as Record<string, unknown>;
    return `{${Object.keys(objectValue).sort((left, right) => left.localeCompare(right))
      .map((key) => `${JSON.stringify(key)}:${stableJson(objectValue[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export async function createVerdict(
  tx: StoreTransaction,
  input: {
    id?: string; eventId: string; ticketId?: string | null; ruleVersionId?: string | null;
    outcome: "PASS" | "RISK" | "UNKNOWN"; reason: string; modelId?: string | null;
    modelVersion?: string | null; evidenceIds?: string[];
  },
): Promise<Record<string, unknown>> {
  const result = await tx.query(
    `INSERT INTO verdicts
       (id, organization_id, project_id, event_id, ticket_id, rule_version_id,
        outcome, reason, model_id, model_version, evidence_ids)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::uuid[])
     RETURNING id, event_id AS "eventId", ticket_id AS "ticketId",
       rule_version_id AS "ruleVersionId", outcome, reason, model_id AS "modelId",
       model_version AS "modelVersion", evidence_ids AS "evidenceIds", created_at AS "createdAt"`,
    [input.id ?? randomUUID(), tx.scope.organizationId, tx.scope.projectId,
      input.eventId, input.ticketId ?? null, input.ruleVersionId ?? null, input.outcome,
      input.reason, input.modelId ?? null, input.modelVersion ?? null, input.evidenceIds ?? []],
  );
  const row = result.rows[0];
  if (!row) throw new Error("Verdict insert returned no row");
  return row;
}

export async function createEvidence(
  tx: StoreTransaction,
  input: {
    id?: string; eventId: string; ticketId?: string | null; verdictId?: string | null;
    sourceId: string; sourceRef?: string; capturedAt: Date; content: unknown;
    staleAt?: Date | null; authorizationRef: string;
  },
): Promise<Record<string, unknown>> {
  const { createHash } = await import("node:crypto");
  const contentJson = stableJson(input.content);
  const contentSha256 = createHash("sha256").update(contentJson).digest("hex");
  const result = await tx.query(
    `INSERT INTO evidence
       (id, organization_id, project_id, event_id, ticket_id, verdict_id, source_id,
        source_ref, captured_at, content, content_sha256, stale_at, authorization_ref, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12, $13, $14)
     RETURNING id, event_id AS "eventId", ticket_id AS "ticketId", verdict_id AS "verdictId",
       source_id AS "sourceId", source_ref AS "sourceRef", captured_at AS "capturedAt",
       observed_at AS "observedAt", content, content_sha256 AS "contentSha256",
       stale_at AS "staleAt", authorization_ref AS "authorizationRef", created_at AS "createdAt"`,
    [input.id ?? randomUUID(), tx.scope.organizationId, tx.scope.projectId, input.eventId,
      input.ticketId ?? null, input.verdictId ?? null, input.sourceId, input.sourceRef ?? "",
      input.capturedAt, contentJson, contentSha256, input.staleAt ?? null,
      input.authorizationRef, tx.scope.userId],
  );
  const row = result.rows[0];
  if (!row) throw new Error("Evidence insert returned no row");
  return row;
}

export async function listEvidence(
  tx: StoreTransaction,
  options: { eventId?: string; ticketId?: string; limit?: number } = {},
): Promise<Record<string, unknown>[]> {
  const limit = Math.max(1, Math.min(500, Math.trunc(options.limit ?? 100)));
  const result = await tx.query(
    `SELECT id, organization_id AS "organizationId", project_id AS "projectId",
            event_id AS "eventId", ticket_id AS "ticketId", verdict_id AS "verdictId",
            source_id AS "sourceId", source_ref AS "sourceRef", captured_at AS "capturedAt",
            observed_at AS "observedAt", content, content_sha256 AS "contentSha256",
            stale_at AS "staleAt", authorization_ref AS "authorizationRef",
            created_by AS "createdBy", created_at AS "createdAt"
       FROM evidence WHERE organization_id = $1 AND project_id = $2
         AND ($3::uuid IS NULL OR event_id = $3) AND ($4::uuid IS NULL OR ticket_id = $4)
       ORDER BY captured_at DESC, id LIMIT $5`,
    [tx.scope.organizationId, tx.scope.projectId, options.eventId ?? null, options.ticketId ?? null, limit],
  );
  return result.rows;
}

/** 076: 风险告警 / 人工复核提醒 / 恢复通知, from the verdict the notice carries (the same rule backfilled old rows). */
export type NotificationKind = "RISK_ALERT" | "REVIEW_REMINDER" | "RECOVERY";
export function notificationKind(summary: Record<string, unknown>): NotificationKind {
  if (summary.notificationKind === "RECOVERY" || summary.outcome === "PASS") return "RECOVERY";
  return summary.outcome === "UNKNOWN" ? "REVIEW_REMINDER" : "RISK_ALERT";
}

export async function createNotification(
  tx: StoreTransaction,
  input: { id?: string; ticketId: string; notificationKey: string; channel: string; summary: Record<string, unknown>; kind?: NotificationKind },
): Promise<{ notification: Record<string, unknown>; inserted: boolean }> {
  const result = await tx.query(
    `INSERT INTO notifications
       (id, organization_id, project_id, ticket_id, notification_key, channel, summary, kind)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)
     ON CONFLICT (organization_id, project_id, notification_key) DO NOTHING
     RETURNING id`,
    [input.id ?? randomUUID(), tx.scope.organizationId, tx.scope.projectId,
      input.ticketId, input.notificationKey, input.channel, JSON.stringify(input.summary), input.kind ?? notificationKind(input.summary)],
  );
  const inserted = result.rowCount === 1;
  const notificationId = result.rows[0]?.id as string | undefined;
  const selected = notificationId
    ? await tx.query(`SELECT * FROM notifications WHERE organization_id = $1 AND project_id = $2 AND id = $3`,
      [tx.scope.organizationId, tx.scope.projectId, notificationId])
    : await tx.query(`SELECT * FROM notifications WHERE organization_id = $1 AND project_id = $2 AND notification_key = $3`,
      [tx.scope.organizationId, tx.scope.projectId, input.notificationKey]);
  const row = selected.rows[0];
  if (!row) throw new Error("Notification could not be created or found");
  if (!inserted && (row.ticket_id !== input.ticketId || row.channel !== input.channel
    || stableJson(row.summary) !== stableJson(input.summary))) {
    throw new Error("Notification key was reused with different content");
  }
  return { notification: row, inserted };
}

export async function listNotifications(
  tx: StoreTransaction,
  options: { limit?: number; status?: string } = {},
): Promise<Record<string, unknown>[]> {
  const limit = Math.max(1, Math.min(200, Math.trunc(options.limit ?? 100)));
  const result = await tx.query(
    `SELECT notification_row.id, notification_row.organization_id AS "organizationId",
            notification_row.project_id AS "projectId", ticket_row.event_id AS "eventId",
            event_row.title AS "eventTitle", event_row.object_type AS "objectType",
            event_row.object_ref AS "objectRef", event_row.severity,
            latest_verdict.reason AS "verdictReason",
            notification_row.ticket_id AS "ticketId", notification_row.notification_key AS "notificationKey",
            notification_row.channel, notification_row.status, notification_row.summary, notification_row.kind,
            notification_row.delivery_ref AS "deliveryRef", notification_row.attempt_count AS "attemptCount",
            notification_row.last_error AS "lastError", notification_row.created_at AS "createdAt",
            notification_row.sent_at AS "sentAt", notification_row.updated_at AS "updatedAt"
       FROM notifications AS notification_row JOIN tickets AS ticket_row
         ON ticket_row.organization_id = notification_row.organization_id
        AND ticket_row.project_id = notification_row.project_id AND ticket_row.id = notification_row.ticket_id
       JOIN monitor_events AS event_row
         ON event_row.organization_id = ticket_row.organization_id
        AND event_row.project_id = ticket_row.project_id AND event_row.id = ticket_row.event_id
       LEFT JOIN LATERAL (
         SELECT reason FROM verdicts AS verdict_row
          WHERE verdict_row.organization_id = event_row.organization_id
            AND verdict_row.project_id = event_row.project_id AND verdict_row.event_id = event_row.id
            AND verdict_row.created_at <= notification_row.created_at
          ORDER BY verdict_row.created_at DESC, verdict_row.id DESC LIMIT 1
       ) AS latest_verdict ON true
      WHERE notification_row.organization_id = $1 AND notification_row.project_id = $2
        AND NOT ${readGapSql("event_row")}
        AND ($3::text IS NULL OR notification_row.status = $3)
      ORDER BY notification_row.created_at DESC, notification_row.id LIMIT $4`,
    [tx.scope.organizationId, tx.scope.projectId, options.status ?? null, limit],
  );
  return result.rows;
}

export async function updateNotificationStatus(
  tx: StoreTransaction,
  input: { id: string; status: "PENDING" | "SENDING" | "DELIVERED" | "FAILED" | "UNKNOWN" | "SILENCED"; deliveryRef?: string | null; error?: string | null },
): Promise<Record<string, unknown> | null> {
  const result = await tx.query(
    `UPDATE notifications SET status = $4, delivery_ref = COALESCE($5, delivery_ref),
         last_error = $6, attempt_count = attempt_count + CASE WHEN $4 = 'SENDING' THEN 1 ELSE 0 END,
         sent_at = CASE WHEN $4 = 'DELIVERED' THEN now() ELSE sent_at END, updated_at = now()
      WHERE organization_id = $1 AND project_id = $2 AND id = $3
      RETURNING id, ticket_id AS "ticketId", status, delivery_ref AS "deliveryRef",
        attempt_count AS "attemptCount", last_error AS "lastError", sent_at AS "sentAt", updated_at AS "updatedAt"`,
    [tx.scope.organizationId, tx.scope.projectId, input.id, input.status,
      input.deliveryRef ?? null, input.error ?? null],
  );
  return result.rows[0] ?? null;
}

export async function appendAudit(
  tx: StoreTransaction,
  input: { action: string; objectType: string; objectId: string; outcome: "ALLOWED" | "DENIED" | "SUCCEEDED" | "FAILED"; authorizationRef?: string; details?: Record<string, unknown> },
): Promise<string> {
  const id = randomUUID();
  await tx.query(
    `INSERT INTO audit_log
       (id, organization_id, project_id, user_id, action, object_type, object_id,
        outcome, authorization_ref, details)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)`,
    [id, tx.scope.organizationId, tx.scope.projectId, tx.scope.userId, input.action,
      input.objectType, input.objectId, input.outcome, input.authorizationRef ?? "",
      JSON.stringify(input.details ?? {})],
  );
  return id;
}

export async function listAudit(
  tx: StoreTransaction,
  options: { limit?: number; objectType?: string; objectId?: string; action?: string; groupGrowth?: boolean } = {},
): Promise<Record<string, unknown>[]> {
  const limit = Math.max(1, Math.min(500, Math.trunc(options.limit ?? 100)));
  const result = await tx.query(
    `SELECT id, user_id AS "userId", action, object_type AS "objectType", object_id AS "objectId",
            outcome, authorization_ref AS "authorizationRef", details, occurred_at AS "occurredAt"
       FROM audit_log a WHERE organization_id = $1 AND project_id = $2
         AND ($3::text IS NULL OR object_type = $3) AND ($4::text IS NULL OR object_id = $4)
         AND ($5::text IS NULL OR action = $5)
         AND (NOT $7::boolean OR a.action <> 'growth.model.request' OR NOT EXISTS (
           SELECT 1 FROM audit_log newer
            WHERE newer.organization_id=$1 AND newer.project_id=$2 AND newer.action=a.action
              AND newer.object_id=a.object_id AND (newer.occurred_at,newer.id) > (a.occurred_at,a.id)
         ))
       ORDER BY occurred_at DESC, id DESC LIMIT $6`,
    [tx.scope.organizationId, tx.scope.projectId, options.objectType ?? null,
      options.objectId ?? null, options.action ?? null, limit, options.groupGrowth ?? false],
  );
  return result.rows;
}

export async function getHealthSummary(tx: StoreTransaction): Promise<Record<string, unknown>> {
  const result = await tx.query(
    `SELECT now() AS "observedAt",
       (SELECT count(*) FROM source_events WHERE organization_id = $1 AND project_id = $2)::integer AS "sourceEventCount",
       (SELECT max(received_at) FROM source_events WHERE organization_id = $1 AND project_id = $2) AS "latestSourceEventAt",
       (SELECT count(*) FROM capabilities WHERE organization_id = $1 AND project_id = $2
          AND source_type = 'DATA_SOURCE' AND status = 'ACTIVE')::integer AS "activeDataSources",
       (SELECT count(*) FROM capabilities capability WHERE capability.organization_id = $1 AND capability.project_id = $2
          AND capability.source_type = 'DATA_SOURCE' AND capability.status = 'ACTIVE'
          AND capability.refresh_seconds IS NOT NULL
          AND (SELECT max(source_event.received_at) FROM source_events source_event
                WHERE source_event.organization_id = capability.organization_id
                  AND source_event.project_id = capability.project_id
                  AND source_event.source_id = capability.id::text)
              >= now() - capability.refresh_seconds * interval '1 second')::integer AS "freshDataSources",
       (SELECT count(*) FROM capabilities capability WHERE capability.organization_id = $1 AND capability.project_id = $2
          AND capability.source_type = 'DATA_SOURCE' AND capability.status = 'ACTIVE'
          AND capability.refresh_seconds IS NOT NULL
          AND (SELECT max(source_event.received_at) FROM source_events source_event
                WHERE source_event.organization_id = capability.organization_id
                  AND source_event.project_id = capability.project_id
                  AND source_event.source_id = capability.id::text)
              < now() - capability.refresh_seconds * interval '1 second')::integer AS "staleDataSources",
       (SELECT count(*) FROM capabilities capability WHERE capability.organization_id = $1 AND capability.project_id = $2
          AND capability.source_type = 'DATA_SOURCE' AND capability.status = 'ACTIVE'
          AND (capability.refresh_seconds IS NULL
            OR NOT EXISTS (SELECT 1 FROM source_events source_event
                WHERE source_event.organization_id = capability.organization_id
                  AND source_event.project_id = capability.project_id
                  AND source_event.source_id = capability.id::text)))::integer AS "unknownFreshnessDataSources",
       (SELECT count(*)::integer FROM audit_log
          WHERE organization_id = $1 AND project_id = $2 AND action = 'collector.poll'
            AND outcome IN ('SUCCEEDED', 'FAILED') AND occurred_at >= now() - interval '24 hours') AS "collectorPollJobs24h",
       (SELECT count(*)::integer FROM audit_log
          WHERE organization_id = $1 AND project_id = $2 AND action = 'collector.poll'
            AND outcome = 'SUCCEEDED' AND occurred_at >= now() - interval '24 hours') AS "successfulCollectorPollJobs24h",
       (SELECT count(*)::integer FROM audit_log
          WHERE organization_id = $1 AND project_id = $2 AND action = 'collector.poll'
            AND outcome = 'FAILED' AND occurred_at >= now() - interval '24 hours') AS "failedCollectorPollJobs24h",
       (SELECT CASE WHEN count(*) = 0 THEN NULL
              ELSE round(100.0 * count(*) FILTER (WHERE outcome = 'SUCCEEDED') / count(*), 1)
          END
          FROM audit_log WHERE organization_id = $1 AND project_id = $2 AND action = 'collector.poll'
            AND outcome IN ('SUCCEEDED', 'FAILED') AND occurred_at >= now() - interval '24 hours') AS "collectorSuccessRate24h",
       (SELECT count(*)::integer FROM (
          SELECT DISTINCT ON (object_id) object_id, outcome
            FROM audit_log
           WHERE organization_id = $1 AND project_id = $2 AND action = 'collector.poll'
             AND outcome IN ('SUCCEEDED', 'FAILED')
           ORDER BY object_id, occurred_at DESC, id DESC
        ) AS latest_collector_poll
        WHERE outcome = 'FAILED') AS "currentCollectorPollFailures",
       (SELECT count(*)::integer FROM (
          SELECT DISTINCT ON (object_id) object_id, outcome, details->>'errorCode' AS error_code
            FROM audit_log
           WHERE organization_id = $1 AND project_id = $2 AND action = 'collector.poll'
             AND outcome IN ('SUCCEEDED', 'FAILED')
           ORDER BY object_id, occurred_at DESC, id DESC
        ) AS latest_credential_poll
        WHERE outcome = 'FAILED' AND error_code = 'SOURCE_CREDENTIAL_INVALID') AS "currentInvalidSourceCredentials",
       (SELECT count(*)::integer FROM (
          SELECT DISTINCT ON (result->>'botId') result->>'botId' AS bot_id, status, error->>'code' AS error_code
            FROM operations
           WHERE organization_id = $1 AND project_id = $2
             AND NULLIF(result->>'botId', '') IS NOT NULL
             AND status IN ('DONE', 'FAILED', 'SUBMIT_UNKNOWN')
           ORDER BY result->>'botId', updated_at DESC, id DESC
        ) AS latest_bot_operation
        WHERE error_code IN ('BOT_BOT_FAILED', 'BOT_UNAVAILABLE')) AS "currentUnavailableBots",
       (SELECT count(*) FROM jobs WHERE organization_id = $1 AND project_id = $2
          AND status = 'QUEUED' AND available_at <= now())::integer AS "queuedJobs",
       (SELECT count(*) FROM jobs WHERE organization_id = $1 AND project_id = $2
          AND status = 'QUEUED' AND available_at > now())::integer AS "scheduledJobs",
       COALESCE((SELECT floor(GREATEST(0, EXTRACT(EPOCH FROM (now() - min(created_at)))))::integer
          FROM jobs WHERE organization_id = $1 AND project_id = $2
            AND status = 'QUEUED' AND available_at <= now()), 0)::integer AS "oldestReadyJobWaitSeconds",
       (SELECT count(*) FROM jobs WHERE organization_id = $1 AND project_id = $2
          AND status = 'QUEUED' AND last_error->>'code' = 'BOT_API_RATE_LIMITED')::integer AS "botRateLimitedJobs",
       (SELECT count(*) FROM audit_log WHERE organization_id = $1 AND project_id = $2
          AND action = 'bot_api.attempt_rate_limited' AND occurred_at >= now() - interval '24 hours')::integer AS "botRateLimitEvents24h",
       (SELECT min(available_at) FROM jobs WHERE organization_id = $1 AND project_id = $2
          AND status = 'QUEUED' AND last_error->>'code' = 'BOT_API_RATE_LIMITED'
          AND available_at > now()) AS "botNextRetryAt",
       (SELECT count(*) FROM jobs WHERE organization_id = $1 AND project_id = $2 AND status = 'RUNNING')::integer AS "runningJobs",
       (SELECT count(*) FROM jobs WHERE organization_id = $1 AND project_id = $2 AND status = 'RUNNING' AND lease_until <= now())::integer AS "expiredLeases",
       (SELECT count(*) FROM jobs WHERE organization_id = $1 AND project_id = $2 AND status = 'FAILED')::integer AS "failedJobs",
       (SELECT count(*) FROM operations WHERE organization_id = $1 AND project_id = $2 AND status IN ('QUEUED','RUNNING','SUBMITTING','WAITING_APPROVAL'))::integer AS "activeOperations",
       (SELECT count(*) FROM operations WHERE organization_id = $1 AND project_id = $2 AND status = 'SUBMIT_UNKNOWN')::integer AS "unknownSubmissions",
       (SELECT count(*) FROM operations WHERE organization_id = $1 AND project_id = $2 AND status = 'FAILED')::integer AS "failedOperations",
       (SELECT count(*) FROM operations WHERE organization_id = $1 AND project_id = $2
          AND status = 'FAILED' AND updated_at >= now() - interval '24 hours')::integer AS "failedOperations24h",
       (SELECT count(*) FROM notifications WHERE organization_id = $1 AND project_id = $2
          AND status <> 'SILENCED' AND created_at >= now() - interval '24 hours')::integer AS "notifications24h",
       (SELECT count(*) FROM notifications WHERE organization_id = $1 AND project_id = $2
          AND status = 'DELIVERED' AND created_at >= now() - interval '24 hours')::integer AS "deliveredNotifications24h",
       (SELECT count(*) FROM notifications WHERE organization_id = $1 AND project_id = $2 AND status IN ('PENDING','SENDING'))::integer AS "pendingNotifications",
       (SELECT count(*) FROM notifications WHERE organization_id = $1 AND project_id = $2 AND status = 'FAILED')::integer AS "failedNotifications",
       (SELECT count(*) FROM notifications WHERE organization_id = $1 AND project_id = $2 AND status = 'UNKNOWN')::integer AS "unknownNotifications",
       (SELECT count(*) FROM tickets WHERE organization_id = $1 AND project_id = $2 AND status IN ('OPEN','ACKNOWLEDGED','IN_PROGRESS'))::integer AS "openTickets",
       (SELECT count(*) FROM gaps WHERE organization_id = $1 AND project_id = $2 AND status IN ('OPEN','RECHECKING'))::integer AS "openGaps",
       (SELECT count(DISTINCT version.rule_id)::integer FROM monitor_events event_row
          JOIN rule_versions version ON version.organization_id = event_row.organization_id
            AND version.project_id = event_row.project_id AND version.id = event_row.rule_version_id
          WHERE event_row.organization_id = $1 AND event_row.project_id = $2
            AND event_row.status IN ('OPEN', 'ACKNOWLEDGED')) AS "affectedRules"`,
    [tx.scope.organizationId, tx.scope.projectId],
  );
  return result.rows[0] ?? {};
}
