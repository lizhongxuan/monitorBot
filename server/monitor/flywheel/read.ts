// 飞轮 8.3 step 3: the reconciliation's only database access. SELECT only, inside the caller's member transaction,
// which this first turns read-only (any later write in it fails). It refuses a role that skips row-level security,
// so it reads what monitor_app may read. Every query also names the member itself: monitor_reminders and
// monitor_goal_wakes are only project-scoped under RLS, and another member's rows must never count here.
import type { StoreTransaction } from "../store/types.ts";
import type { Facts } from "./reconcile.ts";

export async function readFacts(tx: StoreTransaction, asOf: Date): Promise<Facts> {
  await tx.query("SELECT set_config('transaction_read_only', 'on', true)");
  const role = (await tx.query<{ superuser: boolean; bypass: boolean }>(
    "SELECT rolsuper AS superuser, rolbypassrls AS bypass FROM pg_roles WHERE rolname = current_user")).rows[0];
  if (!role || role.superuser || role.bypass) throw new Error("对账只用不绕过行级安全的角色读（monitor_app）");
  const args = [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId, asOf];
  const member = (a = "") => `${a}organization_id=$1 AND ${a}project_id=$2 AND ${a}user_id=$3`;
  const rows = async <T extends object>(sql: string) => (await tx.query<T>(sql, args)).rows;
  const W = member();
  const [goals, tasks, events, revisions, criteria, verdicts, results, turns, reports, runs, estimates, versions, samples, checkRuns, denials, plans] = [
    await rows<Facts["goals"][number]>(`SELECT id::text AS id, request_id AS "requestId", created_at AS "createdAt"
      FROM monitor_work_goals WHERE ${W} AND created_at <= $4`),
    await rows<Facts["tasks"][number]>(`SELECT id::text AS id, goal_id::text AS "goalId", request_id AS "requestId", kind, created_at AS "createdAt",
        cancel_reason AS "cancelReason", coalesce(native_run ? 'fallback', false) AS fallback
      FROM monitor_tasks WHERE ${W} AND created_at <= $4`),
    await rows<Facts["events"][number]>(`SELECT task_id::text AS "taskId", revision, attempt, from_status AS "from", to_status AS "to", at
      FROM monitor_task_events WHERE ${W} AND at <= $4 ORDER BY id`),
    await rows<Facts["revisions"][number]>(`SELECT task_id::text AS "taskId", revision, created_at AS "createdAt"
      FROM monitor_task_revisions WHERE ${W} AND created_at <= $4`),
    await rows<Facts["criteria"][number]>(`SELECT task_id::text AS "taskId", task_revision AS revision,
        ARRAY(SELECT coalesce(c->>'kind', '') FROM jsonb_array_elements(checks) AS c) AS kinds
      FROM monitor_task_acceptance_criteria WHERE ${W} AND created_at <= $4`),
    await rows<Facts["verdicts"][number]>(`SELECT task_id::text AS "taskId", task_revision AS revision, attempt, verdict, checked_at AS at
      FROM monitor_task_acceptance_results WHERE ${W} AND checked_at <= $4`),
    await rows<Facts["results"][number]>(`SELECT task_id::text AS "taskId", task_revision AS revision, goal_id::text AS "goalId",
        CASE WHEN task_id IS NULL THEN NULL WHEN dedupe_key LIKE '%:DONE' THEN 'DONE' WHEN dedupe_key LIKE '%:FAILED' THEN 'FAILED' END AS status,
        created_at AS "createdAt", shown_at AS "shownAt", read_at AS "readAt"
      FROM monitor_reminders WHERE ${W} AND kind = 'RESULT' AND created_at <= $4`),
    await rows<Facts["turns"][number]>(`SELECT id::text AS id, request_id AS "requestId", status, created_at AS "createdAt",
        routing->>'action' AS action, routing->>'taskId' AS "routedTask", routing->>'state' AS "routingState"
      FROM monitor_chat_turns WHERE ${W} AND created_at <= $4`),
    await rows<Facts["reports"][number]>(`SELECT task_id::text AS "taskId", task_revision AS revision, attempt, status
      FROM monitor_task_reports WHERE ${W} AND created_at <= $4`),
    await rows<Facts["runs"][number]>(`SELECT kind, task_id::text AS "taskId", task_revision AS revision, attempt, thread_id AS thread, finished_at AS at,
        input_tokens::float8 AS input, output_tokens::float8 AS output
      FROM monitor_managed_bot_runs WHERE ${W} AND finished_at IS NOT NULL AND finished_at <= $4`),
    await rows<Facts["estimates"][number]>(`SELECT task_id::text AS "taskId", task_revision AS revision, attempt, max(thread_tokens)::float8 AS tokens
      FROM monitor_tool_calls WHERE ${W} AND tokens_estimated AND thread_tokens IS NOT NULL AND task_id IS NOT NULL
        AND task_revision IS NOT NULL AND attempt IS NOT NULL AND at <= $4 GROUP BY 1, 2, 3`),
    await rows<Facts["versions"][number]>(`SELECT v.managed_bot_id::text AS "botId", b.capability, v.version, v.status, v.created_at AS "createdAt",
        v.promoted_at AS "promotedAt"
      FROM monitor_managed_bot_versions v JOIN monitor_managed_bots b ON b.id = v.managed_bot_id AND ${member("b.")}
      WHERE ${member("v.")} AND v.created_at <= $4`),
    await rows<Facts["samples"][number]>(`SELECT s.id::text AS id, coalesce(s.capability, b.capability) AS capability, s.created_at AS "createdAt"
      FROM monitor_managed_bot_samples s JOIN monitor_managed_bots b ON b.id = s.managed_bot_id AND ${member("b.")}
      WHERE ${member("s.")} AND s.created_at <= $4`),
    await rows<Facts["checkRuns"][number]>(`SELECT managed_bot_id::text AS "botId", version, kind, sample_id::text AS "sampleId", status
      FROM monitor_managed_bot_runs WHERE ${W} AND kind IN ('trial', 'sample') AND started_at <= $4`),
    await rows<Facts["denials"][number]>(`SELECT task_id::text AS "taskId", decided_at AS at
      FROM monitor_confirmations WHERE ${W} AND state = 'DENIED' AND decided_at IS NOT NULL AND decided_at <= $4`),
    await rows<{ n: number }>(`SELECT count(*)::int AS n FROM monitor_task_plans WHERE ${W} AND status <> 'SENDING' AND created_at <= $4`),
  ];
  return { asOf, goals, tasks, events, revisions, criteria, verdicts, results, turns, reports, runs, estimates, versions, samples, checkRuns, denials,
    plans: plans[0]?.n ?? 0 };
}
