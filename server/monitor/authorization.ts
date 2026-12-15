import { randomUUID } from "node:crypto";
import type { StoreTransaction } from "./store/types.ts";

// PA-02a: the single place that decides whether an action inside a task may be
// answered automatically. Callers must treat anything but "auto" as "ask".
export type AuthorizationDecision = "auto" | "ask";

// These always need the owner's explicit, per-use confirmation on this machine.
// No grant, preference or earlier confirmation may turn them into "auto".
export const ALWAYS_CONFIRM = Object.freeze([
  "scope.expand",           // 扩权
  "alert.criteria.change",  // 改告警标准
  "alert.recipient.change", // 改告警接收人
  "code.merge",             // 代码合并
  "production.release",     // 生产发布
] as const);
export type AlwaysConfirmAction = typeof ALWAYS_CONFIRM[number];

export interface AuthorizationAction { kind: string; tool?: string; input?: string }
export interface AuthorizationTask { id: string; revision: number; workspacePath?: string | null }

export function alwaysConfirm(kind: string): kind is AlwaysConfirmAction {
  return (ALWAYS_CONFIRM as readonly string[]).includes(kind);
}

export function decide(action: AuthorizationAction, _task: AuthorizationTask | null): AuthorizationDecision {
  if (alwaysConfirm(action.kind)) return "ask";
  // shortcut: PA-02a has no grants, so everything asks; PA-02b (R3) adds
  // scoped grants for the default folder here, never for ALWAYS_CONFIRM.
  return "ask";
}

const owner = (tx: StoreTransaction) => [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId];

export interface ConfirmationTarget {
  taskId: string;
  revision: number;
  action: string;
  actionDigest: string;
  targetDigest: string;
}

/** Open (or return the already open) confirmation for one action on one task revision. */
export async function requestConfirmation(tx: StoreTransaction, input: ConfirmationTarget & { ttlMs: number }): Promise<string> {
  const ttl = Math.max(1_000, Math.min(86_400_000, Math.trunc(input.ttlMs)));
  const inserted = await tx.query<{ id: string }>(
    `INSERT INTO monitor_confirmations
       (organization_id,project_id,user_id,id,task_id,task_revision,action,action_digest,target_digest,expires_at)
     SELECT $1,$2,$3,$4,t.id,$6,$7,$8,$9,clock_timestamp()+make_interval(secs=>$10::double precision/1000)
       FROM monitor_tasks t WHERE t.organization_id=$1 AND t.project_id=$2 AND t.user_id=$3 AND t.id=$5 AND t.revision=$6
     ON CONFLICT (task_id,task_revision,action_digest,target_digest) WHERE state IN ('PENDING','APPROVED') DO NOTHING
     RETURNING id`,
    [...owner(tx), randomUUID(), input.taskId, input.revision, input.action, input.actionDigest, input.targetDigest, ttl]);
  if (inserted.rows[0]) return inserted.rows[0].id;
  const open = await tx.query<{ id: string }>(
    `SELECT id FROM monitor_confirmations WHERE organization_id=$1 AND project_id=$2 AND user_id=$3
       AND task_id=$4 AND task_revision=$5 AND action_digest=$6 AND target_digest=$7 AND state IN ('PENDING','APPROVED')`,
    [...owner(tx), input.taskId, input.revision, input.actionDigest, input.targetDigest]);
  if (!open.rows[0]) throw Object.assign(new Error("任务版本已变化，无法请求确认。"), { statusCode: 409 });
  return open.rows[0].id;
}

/** Record the owner's answer once. Expired or already decided confirmations cannot change. */
export async function answerConfirmation(tx: StoreTransaction, id: string, approve: boolean): Promise<boolean> {
  const result = await tx.query(
    `UPDATE monitor_confirmations SET state=CASE WHEN $5 THEN 'APPROVED' ELSE 'DENIED' END, decided_at=clock_timestamp()
      WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4 AND state='PENDING' AND expires_at>clock_timestamp()`,
    [...owner(tx), id, approve]);
  return result.rowCount === 1;
}

/**
 * Use an approval exactly once, only for the same task revision, action and
 * target, before it expires. A new revision, another target, a replay, a
 * denial or an expiry all return false.
 */
export async function consumeConfirmation(tx: StoreTransaction, input: ConfirmationTarget): Promise<boolean> {
  const result = await tx.query(
    `UPDATE monitor_confirmations c SET state='CONSUMED', consumed_at=clock_timestamp()
       FROM monitor_tasks t
      WHERE c.organization_id=$1 AND c.project_id=$2 AND c.user_id=$3
        AND t.organization_id=c.organization_id AND t.project_id=c.project_id AND t.user_id=c.user_id AND t.id=c.task_id
        AND c.task_id=$4 AND c.task_revision=$5 AND t.revision=$5 AND c.action=$6 AND c.action_digest=$7 AND c.target_digest=$8
        AND c.state='APPROVED' AND c.expires_at>clock_timestamp()`,
    [...owner(tx), input.taskId, input.revision, input.action, input.actionDigest, input.targetDigest]);
  return result.rowCount === 1;
}
