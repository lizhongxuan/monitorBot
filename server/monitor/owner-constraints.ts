// OPT-01 / OPT-02: Structured owner constraints (explicit refusals and prohibitions).
// Explicit prohibitions take effect on first mention, persist with member-level RLS,
// are read back before confirming saved, and fail closed when storage cannot be verified.
import { randomUUID } from "node:crypto";
import { appendAudit } from "./store/repositories.ts";
import type { StoreScope, StoreTransaction } from "./store/types.ts";

export const OWNER_CONSTRAINT_KINDS = [
  "no_remind",
  "no_suggest",
  "no_execute",
  "stop_check",
  "stop_follow",
  "no_store_category",
] as const;
export type OwnerConstraintKind = typeof OWNER_CONSTRAINT_KINDS[number];

export const OWNER_CONSTRAINT_SCOPE_TYPES = [
  "global",
  "project",
  "task",
  "local_case",
  "topic",
] as const;
export type OwnerConstraintScopeType = typeof OWNER_CONSTRAINT_SCOPE_TYPES[number];

export type OwnerConstraintStatus = "active" | "revoked" | "expired";

export interface OwnerConstraintRow {
  organization_id: string;
  project_id: string;
  user_id: string;
  id: string;
  kind: OwnerConstraintKind;
  scope_type: OwnerConstraintScopeType;
  scope_ref: string;
  subject: string;
  quote: string;
  chat_id: string | null;
  turn_id: string | null;
  expires_at: Date | null;
  exception_once_ref: string | null;
  exception_once_used_at: Date | null;
  status: OwnerConstraintStatus;
  version: number;
  revoked_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface OwnerConstraintView {
  id: string;
  kind: OwnerConstraintKind;
  scopeType: OwnerConstraintScopeType;
  scopeRef: string;
  subject: string;
  quote: string;
  chatId: string | null;
  turnId: string | null;
  expiresAt: string | null;
  exceptionOnceRef: string | null;
  exceptionOnceUsedAt: string | null;
  status: OwnerConstraintStatus;
  version: number;
  revokedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RecordConstraintInput {
  kind: OwnerConstraintKind;
  scopeType: OwnerConstraintScopeType;
  scopeRef?: string;
  subject: string;
  quote?: string;
  chatId?: string | null;
  turnId?: string | null;
  expiresAt?: Date | string | null;
  exceptionOnceRef?: string | null;
}

export type RecordConstraintResult =
  | { saved: true; constraint: OwnerConstraintView }
  | { saved: false; error: string };

export interface ConstraintCheckQuery {
  kind: OwnerConstraintKind;
  project?: string;
  taskId?: string;
  localCaseId?: string;
  topic?: string;
  subject?: string;
  exceptionRef?: string;
  /** When true (default when exceptionRef is provided), consumes a matching unconsumed one-off exception. */
  consumeException?: boolean;
  now?: Date;
}

export interface ConstraintBlockResult {
  blocked: boolean;
  reason?: "constraint_active" | "storage_unverified";
  storageUnverified?: boolean;
  constraint?: OwnerConstraintView;
  exemptedByConstraintIds?: string[];
}

export interface ListConstraintsFilter {
  kind?: OwnerConstraintKind;
  scopeType?: OwnerConstraintScopeType;
  scopeRef?: string;
  now?: Date;
}

const scoped = "organization_id=$1 AND project_id=$2 AND user_id=$3";
const ownerOf = (scope: StoreScope) => [scope.organizationId, scope.projectId, scope.userId] as const;

// In-memory per-member fail-closed guard when constraint persistence or read-back fails.
// Callers must not claim "已记住" and must pause optional suggestions/reminders until verified.
const unverifiedStorage = new Map<string, { reason: string; since: number }>();

export function memberConstraintKey(scope: StoreScope): string {
  return `${scope.organizationId}:${scope.projectId}:${scope.userId}`;
}

export function markConstraintStorageUnverified(memberKey: string, reason: string): void {
  unverifiedStorage.set(memberKey, { reason: reason.slice(0, 300) || "constraint_storage_unverified", since: Date.now() });
}

export function isConstraintStorageUnverified(memberKey: string): boolean {
  return unverifiedStorage.has(memberKey);
}

export function getConstraintStorageUnverifiedReason(memberKey: string): string | undefined {
  return unverifiedStorage.get(memberKey)?.reason;
}

export function clearConstraintStorageUnverified(memberKey: string): void {
  unverifiedStorage.delete(memberKey);
}

function toView(r: OwnerConstraintRow): OwnerConstraintView {
  return {
    id: r.id,
    kind: r.kind,
    scopeType: r.scope_type,
    scopeRef: r.scope_ref,
    subject: r.subject,
    quote: r.quote,
    chatId: r.chat_id,
    turnId: r.turn_id,
    expiresAt: r.expires_at ? r.expires_at.toISOString() : null,
    exceptionOnceRef: r.exception_once_ref,
    exceptionOnceUsedAt: r.exception_once_used_at ? r.exception_once_used_at.toISOString() : null,
    status: r.status,
    version: r.version,
    revokedAt: r.revoked_at ? r.revoked_at.toISOString() : null,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}

function cleanText(raw: unknown, max: number, required: boolean): string | null {
  if (raw === undefined || raw === null) return required ? null : "";
  if (typeof raw !== "string") return null;
  const trimmed = raw.normalize("NFC").trim();
  if ((required && !trimmed) || trimmed.length > max || trimmed.includes("\0")) return null;
  return trimmed;
}

/**
 * Persist an explicit owner constraint and read back the persisted row by (id, version).
 * If either the write or the read-back fails, marks the per-member fail-closed guard and
 * returns { saved: false, error } so callers never claim "已记住".
 */
export async function recordConstraint(
  tx: StoreTransaction,
  scope: StoreScope,
  input: RecordConstraintInput,
): Promise<RecordConstraintResult> {
  const memberKey = memberConstraintKey(scope);
  if (!OWNER_CONSTRAINT_KINDS.includes(input.kind)) {
    return { saved: false, error: "约束类型无效。" };
  }
  if (!OWNER_CONSTRAINT_SCOPE_TYPES.includes(input.scopeType)) {
    return { saved: false, error: "约束范围类型无效。" };
  }
  const scopeRef = cleanText(input.scopeRef ?? "", 200, false);
  const subject = cleanText(input.subject, 240, true);
  const quote = cleanText(input.quote ?? "", 240, false);
  const exceptionOnceRef = input.exceptionOnceRef == null ? null : cleanText(input.exceptionOnceRef, 200, true);
  if (scopeRef === null || subject === null || quote === null || (input.exceptionOnceRef != null && exceptionOnceRef === null)) {
    return { saved: false, error: "约束字段格式无效或超出长度限制。" };
  }
  let expiresAt: Date | null = null;
  if (input.expiresAt !== undefined && input.expiresAt !== null) {
    expiresAt = input.expiresAt instanceof Date ? input.expiresAt : new Date(input.expiresAt);
    if (Number.isNaN(expiresAt.getTime())) {
      return { saved: false, error: "约束过期时间无效。" };
    }
  }

  const id = randomUUID();
  let savepointCreated = false;
  try {
    await tx.query("SAVEPOINT owner_constraint_write");
    savepointCreated = true;

    const inserted = (await tx.query<{ id: string; version: number }>(
      `INSERT INTO monitor_owner_constraints
         (organization_id, project_id, user_id, id, kind, scope_type, scope_ref, subject, quote,
          chat_id, turn_id, expires_at, exception_once_ref, status, version)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'active',1)
       RETURNING id, version`,
      [
        ...ownerOf(scope),
        id,
        input.kind,
        input.scopeType,
        scopeRef,
        subject,
        quote,
        input.chatId ?? null,
        input.turnId ?? null,
        expiresAt,
        exceptionOnceRef,
      ],
    )).rows[0];

    if (!inserted) {
      throw new Error("constraint insert returned no row");
    }

    // Read-back verification by (id, version) before confirming persistence.
    const verified = (await tx.query<OwnerConstraintRow>(
      `SELECT * FROM monitor_owner_constraints
        WHERE ${scoped} AND id=$4 AND version=$5`,
      [...ownerOf(scope), inserted.id, inserted.version],
    )).rows[0];

    if (!verified || verified.id !== inserted.id || verified.version !== inserted.version) {
      throw new Error("constraint read-back verification failed");
    }

    await appendAudit(tx, {
      action: "owner_constraint.recorded",
      objectType: "owner_constraint",
      objectId: verified.id,
      outcome: "SUCCEEDED",
      details: { kind: verified.kind, scopeType: verified.scope_type, scopeRef: verified.scope_ref, version: verified.version },
    });

    await tx.query("RELEASE SAVEPOINT owner_constraint_write");
    clearConstraintStorageUnverified(memberKey);
    return { saved: true, constraint: toView(verified) };
  } catch (err) {
    if (savepointCreated) {
      await tx.query("ROLLBACK TO SAVEPOINT owner_constraint_write").catch(() => undefined);
    }
    const reason = err instanceof Error ? err.message : String(err);
    markConstraintStorageUnverified(memberKey, reason);
    return { saved: false, error: `约束保存未核实：${reason.slice(0, 200)}` };
  }
}

/**
 * Revoke an active constraint. Explicitly NEVER grants permissions or restarts stopped tasks.
 */
export async function revokeConstraint(
  tx: StoreTransaction,
  scope: StoreScope,
  id: string,
): Promise<OwnerConstraintView | null> {
  const updated = (await tx.query<OwnerConstraintRow>(
    `UPDATE monitor_owner_constraints
        SET status='revoked', revoked_at=clock_timestamp(), version=version+1, updated_at=clock_timestamp()
      WHERE ${scoped} AND id=$4 AND status='active'
      RETURNING *`,
    [...ownerOf(scope), id],
  )).rows[0];

  if (updated) {
    await appendAudit(tx, {
      action: "owner_constraint.revoked",
      objectType: "owner_constraint",
      objectId: updated.id,
      outcome: "SUCCEEDED",
      details: { kind: updated.kind, scopeType: updated.scope_type, version: updated.version },
    });
    return toView(updated);
  }

  const existing = (await tx.query<OwnerConstraintRow>(
    `SELECT * FROM monitor_owner_constraints WHERE ${scoped} AND id=$4`,
    [...ownerOf(scope), id],
  )).rows[0];
  return existing ? toView(existing) : null;
}

/**
 * Attach a one-time exception reference ("今天只这一次可以") to an active constraint
 * without revoking the long-term constraint.
 */
export async function grantOnceException(
  tx: StoreTransaction,
  scope: StoreScope,
  id: string,
  exceptionRef: string,
): Promise<OwnerConstraintView | null> {
  const ref = cleanText(exceptionRef, 200, true);
  if (!ref) throw Object.assign(new Error("一次性例外标识无效。"), { statusCode: 400 });

  const updated = (await tx.query<OwnerConstraintRow>(
    `UPDATE monitor_owner_constraints
        SET exception_once_ref=$5, exception_once_used_at=NULL, version=version+1, updated_at=clock_timestamp()
      WHERE ${scoped} AND id=$4 AND status='active'
      RETURNING *`,
    [...ownerOf(scope), id, ref],
  )).rows[0];

  if (!updated) return null;

  await appendAudit(tx, {
    action: "owner_constraint.exception_granted",
    objectType: "owner_constraint",
    objectId: updated.id,
    outcome: "SUCCEEDED",
    details: { exceptionRef: ref, version: updated.version },
  });
  return toView(updated);
}

/**
 * Atomically consume a one-time exception while keeping the long-term constraint active.
 */
export async function consumeOnceException(
  tx: StoreTransaction,
  scope: StoreScope,
  id: string,
  exceptionRef: string,
): Promise<{ consumed: true; constraint: OwnerConstraintView } | { consumed: false }> {
  const ref = cleanText(exceptionRef, 200, true);
  if (!ref) return { consumed: false };

  const updated = (await tx.query<OwnerConstraintRow>(
    `UPDATE monitor_owner_constraints
        SET exception_once_used_at=clock_timestamp(), version=version+1, updated_at=clock_timestamp()
      WHERE ${scoped} AND id=$4 AND status='active'
        AND exception_once_ref=$5 AND exception_once_used_at IS NULL
      RETURNING *`,
    [...ownerOf(scope), id, ref],
  )).rows[0];

  if (!updated) return { consumed: false };

  await appendAudit(tx, {
    action: "owner_constraint.exception_consumed",
    objectType: "owner_constraint",
    objectId: updated.id,
    outcome: "SUCCEEDED",
    details: { exceptionRef: ref, version: updated.version },
  });
  return { consumed: true, constraint: toView(updated) };
}

function matchesConstraint(row: OwnerConstraintRow, query: ConstraintCheckQuery): boolean {
  switch (row.scope_type) {
    case "global":
      return !row.scope_ref || row.scope_ref === query.subject || row.scope_ref === query.topic;
    case "project":
      return query.project !== undefined && (row.scope_ref === "" || row.scope_ref === query.project);
    case "task":
      return query.taskId !== undefined && row.scope_ref === query.taskId;
    case "local_case":
      return query.localCaseId !== undefined && row.scope_ref === query.localCaseId;
    case "topic":
      return (query.topic !== undefined && (row.scope_ref === query.topic || row.subject === query.topic))
        || (query.subject !== undefined && (row.scope_ref === query.subject || row.subject === query.subject));
  }
}

/**
 * Check whether an action/reminder/suggestion is blocked by an active, non-expired constraint.
 * Respects unconsumed one-off exceptions (consuming them when requested) and fails closed
 * for optional no_suggest/no_remind when constraint storage is unverified for this member.
 */
export async function isBlockedByConstraint(
  tx: StoreTransaction,
  scope: StoreScope,
  query: ConstraintCheckQuery,
): Promise<ConstraintBlockResult> {
  const memberKey = memberConstraintKey(scope);
  if ((query.kind === "no_suggest" || query.kind === "no_remind") && isConstraintStorageUnverified(memberKey)) {
    return { blocked: true, reason: "storage_unverified", storageUnverified: true };
  }

  const now = query.now ?? new Date();
  const rows = (await tx.query<OwnerConstraintRow>(
    `SELECT * FROM monitor_owner_constraints
      WHERE ${scoped} AND kind=$4 AND status='active'
        AND (expires_at IS NULL OR expires_at > $5)
      ORDER BY created_at DESC, id DESC`,
    [...ownerOf(scope), query.kind, now],
  )).rows;

  const matched = rows.filter(r => matchesConstraint(r, query));
  if (!matched.length) return { blocked: false };

  const ref = query.exceptionRef ? cleanText(query.exceptionRef, 200, true) : null;
  if (ref) {
    const allExemptable = matched.every(r => r.exception_once_ref === ref && r.exception_once_used_at === null);
    if (allExemptable) {
      if (query.consumeException !== false) {
        for (const r of matched) {
          const res = await consumeOnceException(tx, scope, r.id, ref);
          if (!res.consumed) {
            return { blocked: true, reason: "constraint_active", constraint: toView(r) };
          }
        }
      }
      return { blocked: false, exemptedByConstraintIds: matched.map(r => r.id) };
    }
  }

  const blocker = matched.find(r => !(ref && r.exception_once_ref === ref && r.exception_once_used_at === null)) ?? matched[0]!;
  return { blocked: true, reason: "constraint_active", constraint: toView(blocker) };
}

/**
 * List active, non-expired constraints for audit, UI, or prompt injection.
 */
export async function listActiveConstraints(
  tx: StoreTransaction,
  scope: StoreScope,
  filter: ListConstraintsFilter = {},
): Promise<OwnerConstraintView[]> {
  const now = filter.now ?? new Date();
  const rows = (await tx.query<OwnerConstraintRow>(
    `SELECT * FROM monitor_owner_constraints
      WHERE ${scoped} AND status='active'
        AND (expires_at IS NULL OR expires_at > $4)
        AND ($5::text IS NULL OR kind=$5)
        AND ($6::text IS NULL OR scope_type=$6)
        AND ($7::text IS NULL OR scope_ref=$7)
      ORDER BY created_at DESC, id DESC`,
    [...ownerOf(scope), now, filter.kind ?? null, filter.scopeType ?? null, filter.scopeRef ?? null],
  )).rows;
  return rows.map(toView);
}
