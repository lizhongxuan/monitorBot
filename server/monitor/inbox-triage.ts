import type { StoreScope, StoreTransaction } from "./store/types.ts";

export type TriageStatus = "pending" | "archived" | "linked" | "candidate";
export type TriageDecisionStatus = "archived" | "linked" | "candidate";

export interface InboxItemRow {
  organization_id: string;
  project_id: string;
  user_id: string;
  id: string;
  source_kind: string;
  account_ref: string;
  external_id: string;
  sender_id: string;
  sender_name: string;
  is_owner: boolean;
  raw_ref: string;
  raw_excerpt: string;
  triage_status: TriageStatus;
  linked_task_id: string | null;
  linked_decision_id: string | null;
  model_reason: string | null;
  user_corrected: boolean;
  source_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface IngestInboxItemInput {
  sourceKind: string;
  accountRef?: string;
  externalId: string;
  senderId?: string;
  senderName?: string;
  isOwner?: boolean;
  rawRef?: string;
  rawExcerpt?: string;
  sourceAt?: Date | string | null;
}

export interface TriageDecisionInput {
  status: TriageDecisionStatus;
  linkedTaskId?: string | null;
  linkedDecisionId?: string | null;
  reason?: string | null;
  executeDirectly?: boolean;
}

export type ApplyTriageDecisionResult =
  | {
      ok: true;
      item: InboxItemRow;
      canExecuteDirectly: boolean;
      requiresOwnerDelegation: boolean;
    }
  | { ok: false; reason: string };

export interface ReassignInboxItemInput {
  status?: TriageStatus;
  linkedTaskId?: string | null;
  linkedDecisionId?: string | null;
  reason?: string | null;
}

export interface AttentionDecision {
  id: string;
  task_id: string;
  task_revision: number;
  action: string;
  state: string;
  expires_at: Date;
  created_at: Date;
}

export interface AttentionDeadline {
  id: string;
  chat_id: string;
  state: string;
  due_at: Date | null;
  until_at: Date | null;
  next_at: Date | null;
  problem: string | null;
}

export interface AttentionCandidate {
  id: string;
  source_kind: string;
  account_ref: string;
  external_id: string;
  sender_id: string;
  sender_name: string;
  is_owner: boolean;
  raw_ref: string;
  raw_excerpt: string;
  model_reason: string | null;
  user_corrected: boolean;
  source_at: Date | null;
  created_at: Date;
}

export interface AttentionCoverageGap {
  grant_id: string;
  account_ref: string;
  resource_id: string;
  last_status: "partial_page" | "disconnected" | "unauthorized";
  last_checked_at: Date | null;
  last_error: string | null;
}

export interface TodayAttentionSummary {
  decisions: AttentionDecision[];
  deadlines: AttentionDeadline[];
  candidates: AttentionCandidate[];
  coverageGaps: AttentionCoverageGap[];
}

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

/**
 * OPT-14: Idempotently ingest an inbox item, preserving senderId to disambiguate same-name senders.
 * Newly ingested items always start at triage_status = 'pending'.
 * Redeliveries never clobber existing triage status or user corrections.
 */
export async function ingestInboxItem(
  tx: StoreTransaction,
  scope: StoreScope,
  item: IngestInboxItemInput,
): Promise<{ item: InboxItemRow; created: boolean }> {
  const sourceKind = item.sourceKind.trim().slice(0, 60);
  const accountRef = (item.accountRef ?? "").trim();
  const externalId = item.externalId.trim().slice(0, 200);
  const senderId = (item.senderId ?? "").trim();
  const senderName = (item.senderName ?? "").trim();
  const isOwner = Boolean(item.isOwner);
  const rawRef = (item.rawRef ?? "").trim().slice(0, 400);
  const rawExcerpt = (item.rawExcerpt ?? "").slice(0, 1000);
  const sourceAt = item.sourceAt != null ? toDate(item.sourceAt) : null;

  if (!sourceKind || !externalId) {
    throw new Error("sourceKind and externalId are required for inbox ingestion");
  }

  const inserted = await tx.query<InboxItemRow>(
    `INSERT INTO monitor_inbox_items (
       organization_id, project_id, user_id,
       source_kind, account_ref, external_id,
       sender_id, sender_name, is_owner,
       raw_ref, raw_excerpt, triage_status, source_at
     )
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'pending',$12)
     ON CONFLICT (organization_id, project_id, user_id, source_kind, account_ref, external_id)
     DO NOTHING
     RETURNING *`,
    [
      scope.organizationId,
      scope.projectId,
      scope.userId,
      sourceKind,
      accountRef,
      externalId,
      senderId,
      senderName,
      isOwner,
      rawRef,
      rawExcerpt,
      sourceAt,
    ],
  );

  if (inserted.rows[0]) {
    return { item: inserted.rows[0], created: true };
  }

  const existing = await tx.query<InboxItemRow>(
    `SELECT * FROM monitor_inbox_items
      WHERE organization_id = $1 AND project_id = $2 AND user_id = $3
        AND source_kind = $4 AND account_ref = $5 AND external_id = $6`,
    [scope.organizationId, scope.projectId, scope.userId, sourceKind, accountRef, externalId],
  );
  return { item: existing.rows[0]!, created: false };
}

/**
 * List pending inbox items awaiting model triage (e.g. when the model was unavailable).
 */
export async function listPendingTriage(
  tx: StoreTransaction,
  scope: StoreScope,
  limit = 50,
): Promise<InboxItemRow[]> {
  const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)));
  const result = await tx.query<InboxItemRow>(
    `SELECT * FROM monitor_inbox_items
      WHERE organization_id = $1 AND project_id = $2 AND user_id = $3
        AND triage_status = 'pending'
      ORDER BY source_at ASC NULLS LAST, created_at ASC, id ASC
      LIMIT $4`,
    [scope.organizationId, scope.projectId, scope.userId, safeLimit],
  );
  return result.rows;
}

/**
 * Apply a triage decision with a hard authority gate:
 * Non-owner items (is_owner === false) can NEVER execute actions directly —
 * only 'archived', 'linked' (evidence attached to an existing task/decision),
 * or 'candidate' (requiring explicit owner delegation).
 */
export async function applyTriageDecision(
  tx: StoreTransaction,
  scope: StoreScope,
  itemId: string,
  decision: TriageDecisionInput,
): Promise<ApplyTriageDecisionResult> {
  const validStatuses: readonly string[] = ["archived", "linked", "candidate"];
  if (!validStatuses.includes(decision.status)) {
    return { ok: false, reason: "invalid_triage_status" };
  }

  const existingResult = await tx.query<InboxItemRow>(
    `SELECT * FROM monitor_inbox_items
      WHERE organization_id = $1 AND project_id = $2 AND user_id = $3 AND id = $4
      FOR UPDATE`,
    [scope.organizationId, scope.projectId, scope.userId, itemId],
  );
  const existing = existingResult.rows[0];
  if (!existing) {
    return { ok: false, reason: "item_not_found" };
  }

  if (!existing.is_owner && decision.executeDirectly) {
    return { ok: false, reason: "non_owner_cannot_execute" };
  }

  if (decision.status === "linked" && !decision.linkedTaskId && !decision.linkedDecisionId) {
    return { ok: false, reason: "link_target_required" };
  }

  const linkedTaskId = decision.status === "linked" ? (decision.linkedTaskId ?? null) : null;
  const linkedDecisionId = decision.status === "linked" ? (decision.linkedDecisionId ?? null) : null;
  const reason = decision.reason != null ? decision.reason.trim().slice(0, 300) : null;

  const updated = await tx.query<InboxItemRow>(
    `UPDATE monitor_inbox_items
        SET triage_status = $5,
            linked_task_id = $6,
            linked_decision_id = $7,
            model_reason = $8,
            updated_at = clock_timestamp()
      WHERE organization_id = $1 AND project_id = $2 AND user_id = $3 AND id = $4
      RETURNING *`,
    [
      scope.organizationId,
      scope.projectId,
      scope.userId,
      itemId,
      decision.status,
      linkedTaskId,
      linkedDecisionId,
      reason,
    ],
  );

  const item = updated.rows[0]!;
  return {
    ok: true,
    item,
    canExecuteDirectly: existing.is_owner && Boolean(decision.executeDirectly),
    requiresOwnerDelegation: !existing.is_owner && decision.status === "candidate",
  };
}

/**
 * Allow the owner to correct triage misattribution (marks user_corrected = true).
 */
export async function reassignInboxItem(
  tx: StoreTransaction,
  scope: StoreScope,
  itemId: string,
  update: ReassignInboxItemInput,
): Promise<InboxItemRow | null> {
  const existingResult = await tx.query<InboxItemRow>(
    `SELECT * FROM monitor_inbox_items
      WHERE organization_id = $1 AND project_id = $2 AND user_id = $3 AND id = $4
      FOR UPDATE`,
    [scope.organizationId, scope.projectId, scope.userId, itemId],
  );
  const existing = existingResult.rows[0];
  if (!existing) {
    return null;
  }

  const nextStatus: TriageStatus = update.status ?? existing.triage_status;
  const nextTaskId =
    update.linkedTaskId !== undefined ? update.linkedTaskId : existing.linked_task_id;
  const nextDecisionId =
    update.linkedDecisionId !== undefined ? update.linkedDecisionId : existing.linked_decision_id;
  const nextReason =
    update.reason !== undefined
      ? update.reason != null
        ? update.reason.trim().slice(0, 300)
        : null
      : existing.model_reason;

  const updated = await tx.query<InboxItemRow>(
    `UPDATE monitor_inbox_items
        SET triage_status = $5,
            linked_task_id = $6,
            linked_decision_id = $7,
            model_reason = $8,
            user_corrected = true,
            updated_at = clock_timestamp()
      WHERE organization_id = $1 AND project_id = $2 AND user_id = $3 AND id = $4
      RETURNING *`,
    [
      scope.organizationId,
      scope.projectId,
      scope.userId,
      itemId,
      nextStatus,
      nextTaskId,
      nextDecisionId,
      nextReason,
    ],
  );
  return updated.rows[0] ?? null;
}

/**
 * Unified read-only attention aggregator across open confirmations, local case deadlines,
 * candidate inbox items, and sync coverage gaps. Produces zero extra pushes and zero duplicate alerts.
 */
export async function todayAttention(
  tx: StoreTransaction,
  scope: StoreScope,
  now: Date | string = new Date(),
): Promise<TodayAttentionSummary> {
  const nowDate = toDate(now);
  const horizonDate = new Date(nowDate.getTime() + 24 * 60 * 60 * 1000);

  const decisionsRes = await tx.query<AttentionDecision>(
    `SELECT id, task_id, task_revision, action, state, expires_at, created_at
       FROM monitor_confirmations
      WHERE organization_id = $1 AND project_id = $2 AND user_id = $3
        AND state = 'PENDING' AND expires_at > $4
      ORDER BY expires_at ASC, created_at ASC`,
    [scope.organizationId, scope.projectId, scope.userId, nowDate],
  );
  const deadlinesRes = await tx.query<AttentionDeadline>(
    `SELECT id, chat_id, state, due_at, until_at, next_at, problem
       FROM monitor_local_cases
      WHERE organization_id = $1 AND project_id = $2 AND user_id = $3
        AND (
          state = 'pending'
          OR (
            state IN ('new', 'active')
            AND (
              (due_at IS NOT NULL AND due_at <= $4)
              OR (until_at IS NOT NULL AND until_at <= $4)
            )
          )
        )
      ORDER BY CASE WHEN state = 'pending' THEN 0 ELSE 1 END ASC, COALESCE(due_at, until_at, next_at) ASC NULLS LAST, id ASC`,
    [scope.organizationId, scope.projectId, scope.userId, horizonDate],
  );
  const candidatesRes = await tx.query<AttentionCandidate>(
    `SELECT id, source_kind, account_ref, external_id, sender_id, sender_name,
            is_owner, raw_ref, raw_excerpt, model_reason, user_corrected, source_at, created_at
       FROM monitor_inbox_items
      WHERE organization_id = $1 AND project_id = $2 AND user_id = $3
        AND triage_status = 'candidate'
      ORDER BY source_at DESC NULLS LAST, created_at DESC, id ASC`,
    [scope.organizationId, scope.projectId, scope.userId],
  );
  const coverageGapsRes = await tx.query<AttentionCoverageGap>(
    `SELECT grant_id, account_ref, resource_id, last_status, last_checked_at, last_error
       FROM monitor_item_sync_state
      WHERE organization_id = $1 AND project_id = $2 AND user_id = $3
        AND last_status IN ('partial_page', 'disconnected', 'unauthorized')
      ORDER BY last_checked_at DESC NULLS LAST, grant_id ASC`,
    [scope.organizationId, scope.projectId, scope.userId],
  );

  return {
    decisions: decisionsRes.rows,
    deadlines: deadlinesRes.rows,
    candidates: candidatesRes.rows,
    coverageGaps: coverageGapsRes.rows,
  };
}
