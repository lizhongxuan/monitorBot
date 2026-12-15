import type { StoreTransaction } from "../monitor/store/types.ts";

/**
 * PA-18: mark the member's conversations from before the main session as
 * read-only legacy sub sessions. Migration 027 did this once for every chat
 * that existed at upgrade time; this repeats the same rule for chats an older
 * client wrote afterwards. Safe to run on every start: it only ever sets
 * legacy_at where it is NULL, never deletes, and never touches task sessions,
 * grants or Bot bindings, so no existing permission grows.
 */
export async function markLegacySessions(tx: StoreTransaction): Promise<{ marked: number; legacy: number }> {
  const keys = [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId];
  const scoped = "c.organization_id=$1 AND c.project_id=$2 AND c.user_id=$3";
  const marked = await tx.query(
    `UPDATE monitor_chats c SET legacy_at=clock_timestamp()
      WHERE ${scoped} AND c.kind='sub' AND c.task_id IS NULL AND c.legacy_at IS NULL
        AND c.created_at < (SELECT m.created_at FROM monitor_chats m
          WHERE m.organization_id=$1 AND m.project_id=$2 AND m.user_id=$3 AND m.kind='main')`, keys);
  const total = await tx.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM monitor_chats c WHERE ${scoped} AND c.legacy_at IS NOT NULL`, keys);
  return { marked: marked.rowCount ?? 0, legacy: total.rows[0]!.n };
}
