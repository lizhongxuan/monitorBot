import type { QueryResult, QueryResultRow } from "pg";
import type { StoreScope } from "./store/types.ts";

export interface Queryable {
  query<Row extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: readonly unknown[],
  ): Promise<QueryResult<Row>>;
}

export type CommitmentStatus =
  | "queued"
  | "running"
  | "waiting_evidence"
  | "waiting_owner"
  | "paused"
  | "done"
  | "stopped"
  | "failed";

export interface TaskCommitmentRow {
  id: string;
  taskId: string;
  taskRevision: number;
  stepKey: string;
  title: string;
  status: CommitmentStatus;
  executor: string | null;
  dependsOn: string[];
  waitingFor: string | null;
  sourceVerified: boolean;
  permissionVerified: boolean;
  scheduleVerified: boolean;
  lastProgressAt: Date | null;
  nextCheckAt: Date | null;
  latestActionAt: Date | null;
  stopAt: Date | null;
  budgetLeft: number;
  stopReason: string | null;
  deadlinePlan: unknown;
  createdAt: Date;
  updatedAt: Date;
}

export interface UpsertCommitmentInput {
  taskId: string;
  taskRevision?: number;
  stepKey: string;
  title: string;
  status?: CommitmentStatus;
  executor?: string | null;
  dependsOn?: string[];
  waitingFor?: string | null;
  sourceVerified?: boolean;
  permissionVerified?: boolean;
  scheduleVerified?: boolean;
  lastProgressAt?: Date | string | null;
  nextCheckAt?: Date | string | null;
  latestActionAt?: Date | string | null;
  stopAt?: Date | string | null;
  budgetLeft?: number;
  stopReason?: string | null;
  deadlinePlan?: unknown;
}

export class CommitmentNotReadyError extends Error {
  readonly missing: string[];
  constructor(stepKey: string, missing: string[]) {
    super(`Commitment "${stepKey}" cannot be marked active/promised; missing: ${missing.join(", ")}`);
    this.name = "CommitmentNotReadyError";
    this.missing = missing;
  }
}

const ACTIVE_PROMISED_STATUSES = new Set<CommitmentStatus>(["running", "waiting_evidence"]);
const TERMINAL_OR_PAUSED_STATUSES = new Set<CommitmentStatus>(["done", "stopped", "failed", "paused"]);

const COMMITMENT_SELECT_COLUMNS = `
  id,
  task_id AS "taskId",
  task_revision AS "taskRevision",
  step_key AS "stepKey",
  title,
  status,
  executor,
  depends_on AS "dependsOn",
  waiting_for AS "waitingFor",
  source_verified AS "sourceVerified",
  permission_verified AS "permissionVerified",
  schedule_verified AS "scheduleVerified",
  last_progress_at AS "lastProgressAt",
  next_check_at AS "nextCheckAt",
  latest_action_at AS "latestActionAt",
  stop_at AS "stopAt",
  budget_left AS "budgetLeft",
  stop_reason AS "stopReason",
  deadline_plan AS "deadlinePlan",
  created_at AS "createdAt",
  updated_at AS "updatedAt"
`;

function toDateOrNull(value: Date | string | null | undefined): Date | null {
  if (value == null) return null;
  const d = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(d.getTime())) throw new Error(`Invalid timestamp: ${String(value)}`);
  return d;
}

function toDate(value: Date | string): Date {
  const d = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(d.getTime())) throw new Error(`Invalid timestamp: ${String(value)}`);
  return d;
}

function normalizeRow(raw: TaskCommitmentRow): TaskCommitmentRow {
  return {
    ...raw,
    dependsOn: Array.isArray(raw.dependsOn) ? raw.dependsOn.map(String) : [],
    lastProgressAt: raw.lastProgressAt ? new Date(raw.lastProgressAt) : null,
    nextCheckAt: raw.nextCheckAt ? new Date(raw.nextCheckAt) : null,
    latestActionAt: raw.latestActionAt ? new Date(raw.latestActionAt) : null,
    stopAt: raw.stopAt ? new Date(raw.stopAt) : null,
    createdAt: new Date(raw.createdAt),
    updatedAt: new Date(raw.updatedAt),
  };
}

function missingReadinessReasons(c: {
  sourceVerified: boolean;
  permissionVerified: boolean;
  scheduleVerified: boolean;
  nextCheckAt: Date | null;
}): string[] {
  const missing: string[] = [];
  if (!c.sourceVerified) missing.push("source_verified");
  if (!c.permissionVerified) missing.push("permission_verified");
  if (!c.scheduleVerified) missing.push("schedule_verified");
  if (c.nextCheckAt == null) missing.push("next_check_at");
  return missing;
}

/**
 * OPT-03: Upsert a verifiable task commitment row (RLS-scoped).
 * Enforces that a follow-up commitment cannot be marked active/promised
 * (`running` or `waiting_evidence`) unless `source_verified`, `permission_verified`,
 * `schedule_verified`, and `next_check_at` are all verified/present.
 */
export async function upsertCommitment(
  tx: Queryable,
  scope: StoreScope,
  input: UpsertCommitmentInput,
): Promise<TaskCommitmentRow> {
  const status: CommitmentStatus = input.status ?? "queued";
  const sourceVerified = Boolean(input.sourceVerified);
  const permissionVerified = Boolean(input.permissionVerified);
  const scheduleVerified = Boolean(input.scheduleVerified);
  const nextCheckAt = toDateOrNull(input.nextCheckAt);

  if (ACTIVE_PROMISED_STATUSES.has(status)) {
    const missing = missingReadinessReasons({
      sourceVerified,
      permissionVerified,
      scheduleVerified,
      nextCheckAt,
    });
    if (missing.length > 0) {
      throw new CommitmentNotReadyError(input.stepKey, missing);
    }
  }

  const taskRevision = input.taskRevision ?? 1;
  const dependsOn = input.dependsOn ?? [];
  const lastProgressAt = toDateOrNull(input.lastProgressAt);
  const latestActionAt = toDateOrNull(input.latestActionAt);
  const stopAt = toDateOrNull(input.stopAt);
  const budgetLeft = input.budgetLeft ?? 2;

  const result = await tx.query<TaskCommitmentRow>(
    `INSERT INTO monitor_task_commitments (
       organization_id, project_id, user_id,
       task_id, task_revision, step_key, title, status,
       executor, depends_on, waiting_for,
       source_verified, permission_verified, schedule_verified,
       last_progress_at, next_check_at, latest_action_at, stop_at,
       budget_left, stop_reason, deadline_plan
     )
     VALUES (
       $1, $2, $3,
       $4, $5, $6, $7, $8,
       $9, $10::jsonb, $11,
       $12, $13, $14,
       $15, $16, $17, $18,
       $19, $20, $21::jsonb
     )
     ON CONFLICT (organization_id, project_id, user_id, task_id, task_revision, step_key)
     DO UPDATE SET
       title = EXCLUDED.title,
       status = EXCLUDED.status,
       executor = EXCLUDED.executor,
       depends_on = EXCLUDED.depends_on,
       waiting_for = EXCLUDED.waiting_for,
       source_verified = EXCLUDED.source_verified,
       permission_verified = EXCLUDED.permission_verified,
       schedule_verified = EXCLUDED.schedule_verified,
       last_progress_at = EXCLUDED.last_progress_at,
       next_check_at = EXCLUDED.next_check_at,
       latest_action_at = EXCLUDED.latest_action_at,
       stop_at = EXCLUDED.stop_at,
       budget_left = LEAST(monitor_task_commitments.budget_left, EXCLUDED.budget_left),
       stop_reason = EXCLUDED.stop_reason,
       deadline_plan = EXCLUDED.deadline_plan,
       updated_at = clock_timestamp()
     RETURNING ${COMMITMENT_SELECT_COLUMNS}`,
    [
      scope.organizationId,
      scope.projectId,
      scope.userId,
      input.taskId,
      taskRevision,
      input.stepKey,
      input.title,
      status,
      input.executor ?? null,
      JSON.stringify(dependsOn),
      input.waitingFor ?? null,
      sourceVerified,
      permissionVerified,
      scheduleVerified,
      lastProgressAt,
      nextCheckAt,
      latestActionAt,
      stopAt,
      budgetLeft,
      input.stopReason ?? null,
      input.deadlinePlan == null ? null : JSON.stringify(input.deadlinePlan),
    ],
  );

  return normalizeRow(result.rows[0]!);
}

export interface HandoffReadinessResult {
  ready: boolean;
  missing: Array<{ stepKey: string; reasons: string[] }>;
  commitments: TaskCommitmentRow[];
}

/**
 * OPT-03: Verifies whether a task revision is ready to promise ongoing follow-up.
 * Requires at least one commitment and all non-terminal/non-paused commitments
 * to have `source_verified && permission_verified && schedule_verified && next_check_at != null`.
 */
export async function verifyHandoffReady(
  tx: Queryable,
  scope: StoreScope,
  taskId: string,
  revision: number,
): Promise<HandoffReadinessResult> {
  const result = await tx.query<TaskCommitmentRow>(
    `SELECT ${COMMITMENT_SELECT_COLUMNS}
       FROM monitor_task_commitments
      WHERE organization_id = $1 AND project_id = $2 AND user_id = $3
        AND task_id = $4 AND task_revision = $5
      ORDER BY created_at ASC, step_key ASC`,
    [scope.organizationId, scope.projectId, scope.userId, taskId, revision],
  );
  const commitments = result.rows.map(normalizeRow);
  if (commitments.length === 0) {
    return {
      ready: false,
      missing: [{ stepKey: "*", reasons: ["no_commitments"] }],
      commitments: [],
    };
  }

  const missing: Array<{ stepKey: string; reasons: string[] }> = [];
  if (commitments.every(c=>TERMINAL_OR_PAUSED_STATUSES.has(c.status)))
    missing.push({stepKey:"*",reasons:["no_active_step"]});
  for (const c of commitments) {
    if (TERMINAL_OR_PAUSED_STATUSES.has(c.status)) continue;
    const reasons = missingReadinessReasons(c);
    if (reasons.length > 0) {
      missing.push({ stepKey: c.stepKey, reasons });
    }
  }

  return {
    ready: missing.length === 0,
    missing,
    commitments,
  };
}

/**
 * OPT-03: Event-driven wakeup — wakes ONLY steps in `waiting_evidence` whose
 * `waiting_for === evidenceKey` or whose `depends_on` includes `evidenceKey`
 * (and all other dependencies in `depends_on` are already `done`).
 * Never scans unrelated tasks.
 */
export async function wakeDependentSteps(
  tx: Queryable,
  scope: StoreScope,
  evidenceKey: string,
  taskId: string,
  now: Date | string = new Date(),
): Promise<TaskCommitmentRow[]> {
  const nowDate = toDate(now);
  const candidatesResult = await tx.query<TaskCommitmentRow>(
    `SELECT ${COMMITMENT_SELECT_COLUMNS}
       FROM monitor_task_commitments
      WHERE organization_id = $1 AND project_id = $2 AND user_id = $3
        AND status = 'waiting_evidence'
        AND (waiting_for = $4 OR depends_on ? $4)
        AND task_id=$5 AND (stop_at IS NULL OR stop_at>$6)
        AND step_key NOT IN ('execution','watch')
        AND EXISTS (SELECT 1 FROM monitor_tasks t WHERE t.organization_id=$1 AND t.project_id=$2 AND t.user_id=$3
          AND t.id=$5 AND t.revision=task_revision AND t.status IN ('RUNNING','QUEUED','CHECKING'))
      ORDER BY created_at ASC, step_key ASC FOR UPDATE`,
    [scope.organizationId, scope.projectId, scope.userId, evidenceKey, taskId, nowDate],
  );

  const candidates = candidatesResult.rows.map(normalizeRow);
  if (candidates.length === 0) return [];

  const eligibleIds: string[] = [];
  for (const step of candidates) {
    if (step.taskId !== taskId || (step.waitingFor && step.waitingFor !== evidenceKey)) continue;
    const remainingDeps = step.dependsOn.filter((dep) => dep !== evidenceKey);
    if (remainingDeps.length === 0) {
      eligibleIds.push(step.id);
      continue;
    }
    const doneResult = await tx.query<{ stepKey: string }>(
      `SELECT step_key AS "stepKey"
         FROM monitor_task_commitments
        WHERE organization_id = $1 AND project_id = $2 AND user_id = $3
          AND task_id = $4 AND task_revision = $5
          AND step_key = ANY($6::text[])
          AND status = 'done'`,
      [scope.organizationId, scope.projectId, scope.userId, step.taskId, step.taskRevision, remainingDeps],
    );
    const doneSet = new Set(doneResult.rows.map((r) => r.stepKey));
    if (remainingDeps.every((dep) => doneSet.has(dep))) {
      eligibleIds.push(step.id);
    }
  }

  if (eligibleIds.length === 0) return [];

  const updated = await tx.query<TaskCommitmentRow>(
    `UPDATE monitor_task_commitments
        SET status = 'queued',
            waiting_for = CASE WHEN waiting_for = $4 THEN NULL ELSE waiting_for END,
            last_progress_at = $5, next_check_at = $5, schedule_verified=false,
            updated_at = clock_timestamp()
      WHERE organization_id = $1 AND project_id = $2 AND user_id = $3
        AND id = ANY($6::uuid[])
        AND status = 'waiting_evidence'
      RETURNING ${COMMITMENT_SELECT_COLUMNS}`,
    [scope.organizationId, scope.projectId, scope.userId, evidenceKey, nowDate, eligibleIds],
  );

  return updated.rows.map(normalizeRow);
}

export type StallReason =
  | "unclaimed"
  | "missing_next_check"
  | "heartbeat_stale"
  | "past_due_unclosed";

export interface StalledCommitment {
  commitment: TaskCommitmentRow;
  reasons: StallReason[];
}

/**
 * OPT-03: Finds stalled commitments within the member's RLS scope:
 * - `unclaimed`: queued with no executor and due (or missing next_check_at)
 * - `missing_next_check`: active (`queued`/`running`/`waiting_evidence`) without `next_check_at`
 * - `heartbeat_stale`: `running`/`waiting_evidence` with `last_progress_at` missing or older than `staleMs`
 * - `past_due_unclosed`: non-terminal/non-paused step whose `stop_at <= now`
 */
export async function findStalledCommitments(
  tx: Queryable,
  scope: StoreScope,
  now: Date | string,
  staleMs: number,
): Promise<StalledCommitment[]> {
  if (!Number.isFinite(staleMs) || staleMs < 0) {
    throw new Error("staleMs must be a non-negative finite number");
  }
  const nowDate = toDate(now);
  const nowMs = nowDate.getTime();
  const staleCutoff = new Date(nowMs - staleMs);

  const result = await tx.query<TaskCommitmentRow>(
    `SELECT ${COMMITMENT_SELECT_COLUMNS}
       FROM monitor_task_commitments
      WHERE organization_id = $1 AND project_id = $2 AND user_id = $3
        AND status IN ('queued', 'running', 'waiting_evidence', 'waiting_owner')
        AND (
          (status = 'queued' AND (executor IS NULL OR executor = '') AND (next_check_at IS NULL OR next_check_at <= $4))
          OR (status IN ('queued', 'running', 'waiting_evidence') AND next_check_at IS NULL)
          OR ((status='running' OR (status='waiting_evidence' AND next_check_at <= $4)) AND (last_progress_at IS NULL OR last_progress_at <= $5))
          OR (stop_at IS NOT NULL AND stop_at <= $4)
        )
      ORDER BY COALESCE(stop_at, next_check_at, created_at) ASC, step_key ASC`,
    [scope.organizationId, scope.projectId, scope.userId, nowDate, staleCutoff],
  );

  const stalled: StalledCommitment[] = [];
  for (const raw of result.rows) {
    const c = normalizeRow(raw);
    const reasons: StallReason[] = [];
    if (
      c.status === "queued" &&
      (!c.executor || !c.executor.trim()) &&
      (c.nextCheckAt === null || c.nextCheckAt.getTime() <= nowMs)
    ) {
      reasons.push("unclaimed");
    }
    if (
      (c.status === "queued" || c.status === "running" || c.status === "waiting_evidence") &&
      c.nextCheckAt === null
    ) {
      reasons.push("missing_next_check");
    }
    if (
      (c.status === "running" || (c.status === "waiting_evidence" && c.nextCheckAt && c.nextCheckAt <= nowDate)) &&
      (c.lastProgressAt === null || nowMs - c.lastProgressAt.getTime() >= staleMs)
    ) {
      reasons.push("heartbeat_stale");
    }
    if (c.stopAt !== null && c.stopAt.getTime() <= nowMs) {
      reasons.push("past_due_unclosed");
    }
    if (reasons.length > 0) {
      stalled.push({ commitment: c, reasons });
    }
  }
  return stalled;
}

export interface RestartReconciliationResult {
  stoppedExpired: TaskCommitmentRow[];
  markedForVerification: TaskCommitmentRow[];
}

/**
 * OPT-03: On restart, stops expired commitments (`stop_at <= now`) and marks
 * in-flight (`running`) steps for verification (`queued`, `executor = NULL`,
 * `stop_reason = 'needs_restart_verification'`), without ever reopening
 * `paused`, `stopped`, `done`, or `failed` commitments.
 */
export async function reconcileCommitmentsOnRestart(
  tx: Queryable,
  scope: StoreScope,
  now: Date | string = new Date(),
): Promise<RestartReconciliationResult> {
  const nowDate = toDate(now);

  const stoppedResult = await tx.query<TaskCommitmentRow>(
    `UPDATE monitor_task_commitments
        SET status = 'stopped',
            stop_reason = COALESCE(stop_reason, 'expired_before_restart'),
            updated_at = clock_timestamp()
      WHERE organization_id = $1 AND project_id = $2 AND user_id = $3
        AND status IN ('queued', 'running', 'waiting_evidence', 'waiting_owner')
        AND stop_at IS NOT NULL
        AND stop_at <= $4
      RETURNING ${COMMITMENT_SELECT_COLUMNS}`,
    [scope.organizationId, scope.projectId, scope.userId, nowDate],
  );

  const verifyResult = await tx.query<TaskCommitmentRow>(
    `UPDATE monitor_task_commitments
        SET status = 'queued',
            executor = NULL,
            stop_reason = 'needs_restart_verification', schedule_verified=false,
            next_check_at = LEAST(COALESCE(next_check_at, $4), $4),
            updated_at = clock_timestamp()
      WHERE organization_id = $1 AND project_id = $2 AND user_id = $3
        AND status = 'running'
        AND (stop_at IS NULL OR stop_at > $4)
      RETURNING ${COMMITMENT_SELECT_COLUMNS}`,
    [scope.organizationId, scope.projectId, scope.userId, nowDate],
  );

  return {
    stoppedExpired: stoppedResult.rows.map(normalizeRow),
    markedForVerification: verifyResult.rows.map(normalizeRow),
  };
}

export type BudgetKind = "read" | "rework" | "format" | "review_veto";

export interface TaskBudgetRow {
  readRetryCount: number;
  reworkRetryCount: number;
  formatRetryCount: number;
  reviewVetoCount: number;
  lastFailureDigest: string | null;
  totalDeadlineAt: Date | null;
}

export type BudgetDecisionReason =
  | "ok"
  | "deadline_exceeded"
  | "duplicate_failure_without_new_evidence"
  | "budget_exhausted";

export interface BudgetCheckInput {
  taskId: string;
  kind: BudgetKind;
  approvedLimit?: number;
  failureDigest?: string | null;
  hasNewEvidence?: boolean;
  now?: Date | string;
}

export interface BudgetCheckResult {
  allowed: boolean;
  reason: BudgetDecisionReason;
  kind: BudgetKind;
  currentCount: number;
  effectiveLimit: number;
  remaining: number;
  lastFailureDigest: string | null;
  totalDeadlineAt: Date | null;
}

export interface RecordBudgetFailureInput {
  taskId: string;
  kind: BudgetKind;
  failureDigest: string;
  approvedLimit?: number;
  hasNewEvidence?: boolean;
  now?: Date | string;
}

export interface RecordBudgetFailureResult {
  kind: BudgetKind;
  previousCount: number;
  newCount: number;
  effectiveLimit: number;
  remaining: number;
  earlyStopped: boolean;
  canRetryNext: boolean;
  stopReason: BudgetDecisionReason;
  lastFailureDigest: string;
  totalDeadlineAt: Date | null;
  counts: {
    read: number;
    rework: number;
    format: number;
    review_veto: number;
  };
}

const BUDGET_COLUMN: Record<BudgetKind, string> = {
  read: "read_retry_count",
  rework: "rework_retry_count",
  format: "format_retry_count",
  review_veto: "review_veto_count",
};

function computeEffectiveLimit(kind: BudgetKind, approvedLimit?: number): number {
  const limit = approvedLimit ?? 2;
  if (!Number.isInteger(limit) || limit < 0) {
    throw new Error(`Invalid approvedLimit: ${String(limit)}`);
  }
  if (kind === "read" || kind === "rework") {
    return Math.min(2, limit);
  }
  return limit;
}

function getKindCount(row: TaskBudgetRow, kind: BudgetKind): number {
  switch (kind) {
    case "read":
      return row.readRetryCount;
    case "rework":
      return row.reworkRetryCount;
    case "format":
      return row.formatRetryCount;
    case "review_veto":
      return row.reviewVetoCount;
  }
}

async function fetchTaskBudget(
  tx: Queryable,
  scope: StoreScope,
  taskId: string,
): Promise<TaskBudgetRow> {
  const result = await tx.query<TaskBudgetRow>(
    `SELECT read_retry_count AS "readRetryCount",
            rework_retry_count AS "reworkRetryCount",
            format_retry_count AS "formatRetryCount",
            review_veto_count AS "reviewVetoCount",
            last_failure_digest AS "lastFailureDigest",
            total_deadline_at AS "totalDeadlineAt"
       FROM monitor_tasks
      WHERE organization_id = $1 AND project_id = $2 AND user_id = $3 AND id = $4`,
    [scope.organizationId, scope.projectId, scope.userId, taskId],
  );
  const row = result.rows[0];
  if (!row) throw new Error(`Task not found in scope: ${taskId}`);
  return {
    ...row,
    totalDeadlineAt: row.totalDeadlineAt ? new Date(row.totalDeadlineAt) : null,
  };
}

function evaluateBudget(
  row: TaskBudgetRow,
  kind: BudgetKind,
  approvedLimit: number | undefined,
  failureDigest: string | null | undefined,
  hasNewEvidence: boolean,
  nowDate: Date,
): BudgetCheckResult {
  const effectiveLimit = computeEffectiveLimit(kind, approvedLimit);
  const currentCount = getKindCount(row, kind);
  const remaining = Math.max(0, effectiveLimit - currentCount);

  if (row.totalDeadlineAt !== null && nowDate.getTime() >= row.totalDeadlineAt.getTime()) {
    return {
      allowed: false,
      reason: "deadline_exceeded",
      kind,
      currentCount,
      effectiveLimit,
      remaining,
      lastFailureDigest: row.lastFailureDigest,
      totalDeadlineAt: row.totalDeadlineAt,
    };
  }

  if (failureDigest && row.lastFailureDigest === failureDigest && !hasNewEvidence) {
    return {
      allowed: false,
      reason: "duplicate_failure_without_new_evidence",
      kind,
      currentCount,
      effectiveLimit,
      remaining,
      lastFailureDigest: row.lastFailureDigest,
      totalDeadlineAt: row.totalDeadlineAt,
    };
  }

  if (currentCount >= effectiveLimit) {
    return {
      allowed: false,
      reason: "budget_exhausted",
      kind,
      currentCount,
      effectiveLimit,
      remaining: 0,
      lastFailureDigest: row.lastFailureDigest,
      totalDeadlineAt: row.totalDeadlineAt,
    };
  }

  return {
    allowed: true,
    reason: "ok",
    kind,
    currentCount,
    effectiveLimit,
    remaining,
    lastFailureDigest: row.lastFailureDigest,
    totalDeadlineAt: row.totalDeadlineAt,
  };
}

/**
 * OPT-08: Checks persistent separate retry/rework/format/review_veto budgets on `monitor_tasks`.
 * Restarts and executor reassignments never reset counts.
 */
export async function canRetryBudget(
  tx: Queryable,
  scope: StoreScope,
  input: BudgetCheckInput,
): Promise<BudgetCheckResult> {
  const row = await fetchTaskBudget(tx, scope, input.taskId);
  const nowDate = toDate(input.now ?? new Date());
  return evaluateBudget(
    row,
    input.kind,
    input.approvedLimit,
    input.failureDigest,
    Boolean(input.hasNewEvidence),
    nowDate,
  );
}

/**
 * OPT-08: Persistently records a failure for the given budget kind on `monitor_tasks`,
 * incrementing only that separate counter and updating `last_failure_digest`.
 * Early-stops when `failureDigest === last_failure_digest` and `hasNewEvidence === false`.
 */
export async function recordBudgetFailure(
  tx: Queryable,
  scope: StoreScope,
  input: RecordBudgetFailureInput,
): Promise<RecordBudgetFailureResult> {
  if (!input.failureDigest || input.failureDigest.length > 128) {
    throw new Error("failureDigest must be a non-empty string up to 128 chars");
  }
  const nowDate = toDate(input.now ?? new Date());
  const before = await fetchTaskBudget(tx, scope, input.taskId);
  const previousCount = getKindCount(before, input.kind);
  const duplicateWithoutEvidence =
    before.lastFailureDigest === input.failureDigest && !input.hasNewEvidence;

  const col = BUDGET_COLUMN[input.kind];
  const updatedResult = await tx.query<TaskBudgetRow>(
    `UPDATE monitor_tasks
        SET ${col} = ${col} + 1,
            last_failure_digest = $5
      WHERE organization_id = $1 AND project_id = $2 AND user_id = $3 AND id = $4
      RETURNING read_retry_count AS "readRetryCount",
                rework_retry_count AS "reworkRetryCount",
                format_retry_count AS "formatRetryCount",
                review_veto_count AS "reviewVetoCount",
                last_failure_digest AS "lastFailureDigest",
                total_deadline_at AS "totalDeadlineAt"`,
    [scope.organizationId, scope.projectId, scope.userId, input.taskId, input.failureDigest],
  );
  const afterRaw = updatedResult.rows[0];
  if (!afterRaw) throw new Error(`Task not found in scope: ${input.taskId}`);
  const after: TaskBudgetRow = {
    ...afterRaw,
    totalDeadlineAt: afterRaw.totalDeadlineAt ? new Date(afterRaw.totalDeadlineAt) : null,
  };

  const effectiveLimit = computeEffectiveLimit(input.kind, input.approvedLimit);
  const newCount = getKindCount(after, input.kind);
  const remaining = Math.max(0, effectiveLimit - newCount);

  let stopReason: BudgetDecisionReason = "ok";
  if (after.totalDeadlineAt !== null && nowDate.getTime() >= after.totalDeadlineAt.getTime()) {
    stopReason = "deadline_exceeded";
  } else if (duplicateWithoutEvidence) {
    stopReason = "duplicate_failure_without_new_evidence";
  } else if (newCount >= effectiveLimit) {
    stopReason = "budget_exhausted";
  }

  return {
    kind: input.kind,
    previousCount,
    newCount,
    effectiveLimit,
    remaining,
    earlyStopped: duplicateWithoutEvidence,
    canRetryNext: stopReason === "ok",
    stopReason,
    lastFailureDigest: after.lastFailureDigest ?? input.failureDigest,
    totalDeadlineAt: after.totalDeadlineAt,
    counts: {
      read: after.readRetryCount,
      rework: after.reworkRetryCount,
      format: after.formatRetryCount,
      review_veto: after.reviewVetoCount,
    },
  };
}

/** The receipt belongs to the already scheduled watch. Never enqueue a second timer here. */
export async function recordWatchCommitment(tx: Queryable, scope: StoreScope, taskId:string, revision:number, jobId:string) {
  const {rows:[receipt]}=await tx.query<{title:string; available_at:Date; executor:string}>(`
    SELECT t.title,j.available_at,coalesce(t.watch_state->'brief'->>'bot',t.bot_id,'worker') AS executor
    FROM monitor_tasks t JOIN jobs j ON j.organization_id=t.organization_id AND j.project_id=t.project_id
      AND j.aggregate_id=t.id AND j.payload->>'userId'=t.user_id
    WHERE t.organization_id=$1 AND t.project_id=$2 AND t.user_id=$3 AND t.id=$4 AND t.revision=$5
      AND j.id=$6 AND j.status='QUEUED' AND j.payload->>'revision'=t.revision::text
      AND j.payload->>'holderSeq'=t.holder_seq::text AND t.status='DONE' AND t.acceptance='PASSED'
      AND t.watch_state->>'nextAt' IS NOT NULL`,
    [scope.organizationId,scope.projectId,scope.userId,taskId,revision,jobId]);
  if (!receipt) return;
  await upsertCommitment(tx,scope,{taskId,taskRevision:revision,stepKey:"watch",title:receipt.title.slice(0,240),
    executor:receipt.executor.slice(0,160),status:"waiting_evidence",waitingFor:jobId,sourceVerified:true,
    permissionVerified:true,scheduleVerified:true,lastProgressAt:new Date(),nextCheckAt:receipt.available_at});
}

export async function retireWatchCommitment(tx:Queryable, scope:StoreScope, taskId:string,status:"paused"|"stopped"|"done"){
  await tx.query(`UPDATE monitor_task_commitments SET status=$5, next_check_at=NULL, schedule_verified=false,
    waiting_for=NULL, updated_at=clock_timestamp() WHERE organization_id=$1 AND project_id=$2 AND user_id=$3
    AND task_id=$4 AND step_key='watch' AND status NOT IN ('stopped','done','failed')`,
    [scope.organizationId,scope.projectId,scope.userId,taskId,status]);
}
