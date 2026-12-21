import { wakeDependentSteps } from "./task-commitments.ts";
// OPT-12: Multi-artifact R&D delivery dependency graph, single-writer local copy lock,
// substantive reply resolution with deadline & owner guards, and explicit missing-source blocking.
import { randomUUID } from "node:crypto";
import type { StoreScope, StoreTransaction } from "./store/types.ts";

export const DELIVERY_ITEM_KINDS = [
  "requirement",
  "contract",
  "code",
  "sample",
  "report",
  "draft",
  "question",
] as const;
export type DeliveryItemKind = typeof DELIVERY_ITEM_KINDS[number];

export const DELIVERY_ITEM_STATUSES = [
  "pending",
  "waiting_reply",
  "ready",
  "verified",
  "stale",
  "blocked_missing_source",
  "closed",
] as const;
export type DeliveryItemStatus = typeof DELIVERY_ITEM_STATUSES[number];

export interface UpsertDeliveryItemInput {
  taskId: string;
  itemKey: string;
  kind: DeliveryItemKind;
  ownerRef?: string | null;
  ownerRole?: string | null;
  versionHash?: string | null;
  dependsOn?: readonly string[];
  status?: DeliveryItemStatus;
  evidence?: Record<string, unknown>;
  draftPath?: string | null;
}

export interface DeliveryItemRow {
  organization_id: string;
  project_id: string;
  user_id: string;
  id: string;
  task_id: string;
  item_key: string;
  kind: DeliveryItemKind;
  owner_ref: string | null;
  owner_role: string | null;
  version_hash: string | null;
  depends_on: string[];
  status: DeliveryItemStatus;
  evidence: Record<string, unknown>;
  draft_path: string | null;
  updated_at: Date;
}

export interface DeliveryItemView {
  id: string;
  taskId: string;
  itemKey: string;
  kind: DeliveryItemKind;
  ownerRef: string | null;
  ownerRole: string | null;
  versionHash: string | null;
  dependsOn: string[];
  status: DeliveryItemStatus;
  evidence: Record<string, unknown>;
  draftPath: string | null;
  updatedAt: string;
}

export interface CopyLockResult {
  acquired: boolean;
  holderTaskId: string;
  expiresAt: string;
}

export interface ApplyReplyResolutionInput {
  taskId: string;
  questionKey: string;
  authorRef: string;
  resolvesQuestion: boolean;
  decision?: string | null;
  evidenceQuote?: string | null;
  now?: Date | string | number;
  deadlineAt?: Date | string | number | null;
}

export type ReplyResolutionRejectReason =
  | "after_deadline"
  | "not_found"
  | "already_closed"
  | "unverified_author"
  | "non_substantive";

export type ApplyReplyResolutionResult =
  | { applied: false; reason: ReplyResolutionRejectReason; promotedKeys: string[] }
  | { applied: true; question: DeliveryItemView; promotedKeys: string[] };

function ownerParams(scope: StoreScope): [string, string, string] {
  return [scope.organizationId, scope.projectId, scope.userId];
}

function toDate(value: Date | string | number | undefined): Date {
  if (value === undefined) return new Date();
  return value instanceof Date ? value : new Date(value);
}

function toDeliveryItemView(row: DeliveryItemRow): DeliveryItemView {
  return {
    id: row.id,
    taskId: row.task_id,
    itemKey: row.item_key,
    kind: row.kind,
    ownerRef: row.owner_ref,
    ownerRole: row.owner_role,
    versionHash: row.version_hash,
    dependsOn: Array.isArray(row.depends_on) ? row.depends_on : [],
    status: row.status,
    evidence: row.evidence && typeof row.evidence === "object" ? row.evidence : {},
    draftPath: row.draft_path,
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
  };
}

async function lockGraph(tx:StoreTransaction, scope:StoreScope, taskId:string) {
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",
    [JSON.stringify(["delivery",...ownerParams(scope),taskId])]);
}

export async function upsertDeliveryItem(
  tx: StoreTransaction,
  scope: StoreScope,
  item: UpsertDeliveryItemInput,
): Promise<DeliveryItemView> {
  const itemKey = item.itemKey.trim();
  if (!itemKey || itemKey.length > 120) {
    throw Object.assign(new Error("Invalid delivery itemKey"), { statusCode: 400 });
  }
  if (!(DELIVERY_ITEM_KINDS as readonly string[]).includes(item.kind)) {
    throw Object.assign(new Error(`Invalid delivery item kind: ${item.kind}`), { statusCode: 400 });
  }
  const status: DeliveryItemStatus = item.status ?? "pending";
  if (!(DELIVERY_ITEM_STATUSES as readonly string[]).includes(status)) {
    throw Object.assign(new Error(`Invalid delivery item status: ${status}`), { statusCode: 400 });
  }

  const dependsOn = [...new Set((item.dependsOn ?? []).map(dep => dep.trim()).filter(Boolean))];
  await lockGraph(tx,scope,item.taskId);
  const graph = await listDeliveryItems(tx, scope, item.taskId);
  const previous = graph.find(row => row.itemKey === itemKey);
  // Traverse forward too, so a previously unresolved dependency cannot close a cycle.
  const downstream = new Set([itemKey]);
  for (const key of downstream)
    for (const node of graph) if (node.dependsOn.includes(key)) downstream.add(node.itemKey);
  if (dependsOn.some(key => downstream.has(key)))
    throw Object.assign(new Error("交付步骤不能互相等待。"), {statusCode:400});
  if (previous && (previous.versionHash !== (item.versionHash ?? null) ||
      previous.dependsOn.length !== dependsOn.length || previous.dependsOn.some(key=>!dependsOn.includes(key)) ||
      (previous.status === "verified" && status !== "verified"))) {
    downstream.delete(itemKey);
    await tx.query(`UPDATE monitor_delivery_items SET status='stale',updated_at=clock_timestamp()
      WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND task_id=$4 AND item_key=ANY($5::text[])
        AND status IN ('verified','ready')`, [...ownerParams(scope),item.taskId,[...downstream]]);
  }
  const id = randomUUID();
  const result = await tx.query<DeliveryItemRow>(
    `INSERT INTO monitor_delivery_items (
       organization_id, project_id, user_id, id,
       task_id, item_key, kind, owner_ref, owner_role,
       version_hash, depends_on, status, evidence, draft_path
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, $13::jsonb, $14)
     ON CONFLICT (organization_id, project_id, user_id, task_id, item_key)
     DO UPDATE SET
       kind = EXCLUDED.kind,
       owner_ref = EXCLUDED.owner_ref,
       owner_role = EXCLUDED.owner_role,
       version_hash = EXCLUDED.version_hash,
       depends_on = EXCLUDED.depends_on,
       status = EXCLUDED.status,
       evidence = EXCLUDED.evidence,
       draft_path = EXCLUDED.draft_path,
       updated_at = clock_timestamp()
     RETURNING *`,
    [
      ...ownerParams(scope),
      id,
      item.taskId,
      itemKey,
      item.kind,
      item.ownerRef ?? null,
      item.ownerRole ?? null,
      item.versionHash ?? null,
      JSON.stringify(dependsOn),
      status,
      JSON.stringify(item.evidence ?? {}),
      item.draftPath ?? null,
    ],
  );
  return toDeliveryItemView(result.rows[0]!);
}

export async function listDeliveryItems(
  tx: StoreTransaction,
  scope: StoreScope,
  taskId: string,
): Promise<DeliveryItemView[]> {
  const result = await tx.query<DeliveryItemRow>(
    `SELECT * FROM monitor_delivery_items
     WHERE organization_id = $1 AND project_id = $2 AND user_id = $3
       AND task_id = $4
     ORDER BY item_key ASC`,
    [...ownerParams(scope), taskId],
  );
  return result.rows.map(toDeliveryItemView);
}

/**
 * Enforces a single-writer lock on a local code/data copy.
 * Succeeds if the copy is unlocked, already held by the same writerTaskId (renewal),
 * or if the previous holder's lock has expired (expires_at <= now).
 */
export async function acquireCopyLock(
  tx: StoreTransaction,
  scope: StoreScope,
  copyKey: string,
  writerTaskId: string,
  ttlMs: number,
  now?: Date | string | number,
): Promise<CopyLockResult> {
  const cleanKey = copyKey.trim();
  if (!cleanKey || cleanKey.length > 240) {
    throw Object.assign(new Error("Invalid copyKey"), { statusCode: 400 });
  }
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw Object.assign(new Error("ttlMs must be a positive number"), { statusCode: 400 });
  }

  const acquiredAt = toDate(now);
  const expiresAt = new Date(acquiredAt.getTime() + ttlMs);

  const upsert = await tx.query<{ writer_task_id: string; expires_at: Date }>(
    `INSERT INTO monitor_copy_locks (
       organization_id, project_id, user_id, copy_key, writer_task_id, acquired_at, expires_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (organization_id, project_id, user_id, copy_key)
     DO UPDATE SET
       writer_task_id = EXCLUDED.writer_task_id,
       acquired_at = EXCLUDED.acquired_at,
       expires_at = EXCLUDED.expires_at
     WHERE monitor_copy_locks.writer_task_id = EXCLUDED.writer_task_id
        OR monitor_copy_locks.expires_at <= EXCLUDED.acquired_at
     RETURNING writer_task_id, expires_at`,
    [...ownerParams(scope), cleanKey, writerTaskId, acquiredAt, expiresAt],
  );

  if (upsert.rows[0]) {
    return {
      acquired: true,
      holderTaskId: upsert.rows[0].writer_task_id,
      expiresAt: upsert.rows[0].expires_at.toISOString(),
    };
  }

  const current = await tx.query<{ writer_task_id: string; expires_at: Date }>(
    `SELECT writer_task_id, expires_at FROM monitor_copy_locks
     WHERE organization_id = $1 AND project_id = $2 AND user_id = $3
       AND copy_key = $4`,
    [...ownerParams(scope), cleanKey],
  );
  return {
    acquired: false,
    holderTaskId: current.rows[0]?.writer_task_id ?? "",
    expiresAt: current.rows[0]?.expires_at.toISOString() ?? acquiredAt.toISOString(),
  };
}

/**
 * Releases a single-writer lock only if held by writerTaskId.
 */
export async function releaseCopyLock(
  tx: StoreTransaction,
  scope: StoreScope,
  copyKey: string,
  writerTaskId: string,
): Promise<boolean> {
  const result = await tx.query<{ copy_key: string }>(
    `DELETE FROM monitor_copy_locks
     WHERE organization_id = $1 AND project_id = $2 AND user_id = $3
       AND copy_key = $4 AND writer_task_id = $5
     RETURNING copy_key`,
    [...ownerParams(scope), copyKey.trim(), writerTaskId],
  );
  return (result.rowCount ?? result.rows.length) > 0;
}

/**
 * Applies a reply resolution to a delivery graph question:
 * - Late comments after deadlineAt are strictly rejected and never reopen or mutate state.
 * - Author must match the question's verified owner_ref (if set).
 * - Non-substantive acknowledgments (resolvesQuestion === false) keep waiting_reply and return non_substantive.
 * - Substantive resolution from verified owner marks the question verified and promotes dependent
 *   pending/waiting_reply items whose dependencies are all satisfied to ready.
 */
export async function applyReplyResolution(
  tx: StoreTransaction,
  scope: StoreScope,
  input: ApplyReplyResolutionInput,
): Promise<ApplyReplyResolutionResult> {
  await lockGraph(tx,scope,input.taskId);
  const nowDate = toDate(input.now);
  if (!Number.isFinite(nowDate.getTime())) return {applied:false,reason:"after_deadline",promotedKeys:[]};
  if (input.deadlineAt !== null && input.deadlineAt !== undefined) {
    const deadlineDate = toDate(input.deadlineAt);
    if (!(nowDate.getTime() < deadlineDate.getTime())) {
      return { applied: false, reason: "after_deadline", promotedKeys: [] };
    }
  }

  const found = await tx.query<DeliveryItemRow>(
    `SELECT * FROM monitor_delivery_items
     WHERE organization_id = $1 AND project_id = $2 AND user_id = $3
       AND task_id = $4 AND item_key = $5 FOR UPDATE`,
    [...ownerParams(scope), input.taskId, input.questionKey.trim()],
  );
  const question = found.rows[0];
  if (!question || question.kind !== "question") {
    return { applied: false, reason: "not_found", promotedKeys: [] };
  }
  if (question.status !== "waiting_reply" && question.status !== "pending") {
    return { applied: false, reason: "already_closed", promotedKeys: [] };
  }

  if (!question.owner_ref || question.owner_ref !== input.authorRef) {
    return { applied: false, reason: "unverified_author", promotedKeys: [] };
  }

  if (!input.resolvesQuestion || !input.evidenceQuote?.trim() || !input.decision?.trim()) {
    if (question.status !== "waiting_reply") {
      await tx.query(
        `UPDATE monitor_delivery_items
         SET status = 'waiting_reply', updated_at = clock_timestamp()
         WHERE organization_id = $1 AND project_id = $2 AND user_id = $3
           AND id = $4`,
        [...ownerParams(scope), question.id],
      );
    }
    return { applied: false, reason: "non_substantive", promotedKeys: [] };
  }

  const resolutionEvidence = {
    resolvedBy: input.authorRef,
    resolvedAt: nowDate.toISOString(),
    ...(input.decision !== undefined ? { decision: input.decision } : {}),
    ...(input.evidenceQuote !== undefined ? { evidenceQuote: input.evidenceQuote } : {}),
  };

  const updatedQuestionRes = await tx.query<DeliveryItemRow>(
    `UPDATE monitor_delivery_items
     SET status = 'verified',
         evidence = COALESCE(evidence, '{}'::jsonb) || $5::jsonb,
         updated_at = clock_timestamp()
     WHERE organization_id = $1 AND project_id = $2 AND user_id = $3
       AND id = $4
     RETURNING *`,
    [...ownerParams(scope), question.id, JSON.stringify(resolutionEvidence)],
  );
  const updatedQuestion = toDeliveryItemView(updatedQuestionRes.rows[0]!);

  const allItemsRes = await tx.query<DeliveryItemRow>(
    `SELECT * FROM monitor_delivery_items
     WHERE organization_id = $1 AND project_id = $2 AND user_id = $3
       AND task_id = $4`,
    [...ownerParams(scope), input.taskId],
  );
  const statusByKey = new Map<string, DeliveryItemStatus>();
  for (const row of allItemsRes.rows) {
    statusByKey.set(row.item_key, row.status);
  }

  const promotedKeys: string[] = [];
  for (const row of allItemsRes.rows) {
    if (row.status !== "pending" && row.status !== "waiting_reply") continue;
    const deps = Array.isArray(row.depends_on) ? row.depends_on : [];
    if (deps.length === 0 || !deps.includes(question.item_key)) continue;
    const allSatisfied = deps.every(dep => statusByKey.get(dep) === "verified");
    if (!allSatisfied) continue;

    await tx.query(
      `UPDATE monitor_delivery_items
       SET status = 'ready', updated_at = clock_timestamp()
       WHERE organization_id = $1 AND project_id = $2 AND user_id = $3
         AND id = $4`,
      [...ownerParams(scope), row.id],
    );
    promotedKeys.push(row.item_key);
  }

  await wakeDependentSteps(tx, scope, question.item_key, input.taskId, nowDate);
  return { applied: true, question: updatedQuestion, promotedKeys };
}

/**
 * Explicitly marks a delivery item as blocked_missing_source when source data is
 * irrecoverably missing or corrupted (e.g., lost leading zeros in original CSV) so the
 * pipeline never guesses values or falsely claims the item was fixed.
 */
export async function markBlockedMissingSource(
  tx: StoreTransaction,
  scope: StoreScope,
  taskId: string,
  itemKey: string,
  reason: string,
): Promise<DeliveryItemView | null> {
  const cleanReason = reason.trim();
  if (!cleanReason) {
    throw Object.assign(new Error("Missing-source block reason is required"), { statusCode: 400 });
  }
  const blockEvidence = {
    blockedReason: cleanReason,
    blockedAt: new Date().toISOString(),
  };
  const result = await tx.query<DeliveryItemRow>(
    `UPDATE monitor_delivery_items
     SET status = 'blocked_missing_source',
         evidence = COALESCE(evidence, '{}'::jsonb) || $6::jsonb,
         updated_at = clock_timestamp()
     WHERE organization_id = $1 AND project_id = $2 AND user_id = $3
       AND task_id = $4 AND item_key = $5
     RETURNING *`,
    [...ownerParams(scope), taskId, itemKey.trim(), JSON.stringify(blockEvidence)],
  );
  return result.rows[0] ? toDeliveryItemView(result.rows[0]) : null;
}
