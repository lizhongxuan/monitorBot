// 飞轮 8.3 step 3: the reconciliation's only database access. SELECT only, inside the caller's member transaction,
// which this first turns read-only (any later write in it fails). It refuses a role that skips row-level security,
// so it reads what monitor_app may read. Every query also names the member itself: monitor_reminders and
// monitor_goal_wakes are only project-scoped under RLS, and another member's rows must never count here.
import type { StoreTransaction } from "../store/types.ts";
import type { CheckResult } from "../managed-bots/acceptance.ts";
import { checkItems } from "../managed-bots/lessons.ts";
import type { Check } from "../managed-bots/spec.ts";
import type { Facts } from "./reconcile.ts";
import type { Suite } from "../managed-bots/activation.ts";
import { requestDigest } from "../../routes/monitor/shared.ts";

// Keep only the ids needed for reconciliation. Never export paths or case contents.
// undefined = legacy version. null = corrupt or incomplete freeze, which must stay a gap.
export function requiredSamples(suite: Suite | null, digest: string | null): string[] | null | undefined {
  if (!suite && !digest) return undefined;
  if (!suite || requestDigest(suite) !== digest || suite.overBudget || !Array.isArray(suite.cases)) return null;
  const required = suite.cases.filter(c => c.required);
  if (!required.some(c => c.layer === "trial") || required.some(c => c.replay !== "allowed")) return null;
  const ids: string[] = [];
  for (const c of suite.cases) {
    if (c.coveredBy && !required.some(s => s.sampleId === c.coveredBy && s.equivalentOf === c.sampleId)) return null;
    if (!c.required || c.layer === "trial") continue;
    if (!c.sampleId) return null;
    ids.push(c.sampleId);
  }
  return ids;
}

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
    (await rows<Facts["versions"][number] & { suite: Suite | null; digest: string | null }>(`SELECT v.managed_bot_id::text AS "botId", b.capability, v.version, v.status, v.created_at AS "createdAt",
        v.promoted_at AS "promotedAt", v.suite, v.suite_digest AS digest
      FROM monitor_managed_bot_versions v JOIN monitor_managed_bots b ON b.id = v.managed_bot_id AND ${member("b.")}
      WHERE ${member("v.")} AND v.created_at <= $4`)).map(({suite, digest, ...v}) => ({ ...v, requiredSamples: requiredSamples(suite, digest) })),
    await rows<Facts["samples"][number]>(`SELECT s.id::text AS id, coalesce(s.capability, b.capability) AS capability, s.created_at AS "createdAt"
      FROM monitor_managed_bot_samples s JOIN monitor_managed_bots b ON b.id = s.managed_bot_id AND ${member("b.")}
      WHERE ${member("s.")} AND s.created_at <= $4`),
    await rows<Facts["checkRuns"][number]>(`SELECT managed_bot_id::text AS "botId", version, kind, sample_id::text AS "sampleId", status
      FROM monitor_managed_bot_runs WHERE ${W} AND kind IN ('trial', 'sample') AND finished_at <= $4`),
    await rows<Facts["denials"][number]>(`SELECT task_id::text AS "taskId", decided_at AS at
      FROM monitor_confirmations WHERE ${W} AND state = 'DENIED' AND decided_at IS NOT NULL AND decided_at <= $4`),
    await rows<{ n: number }>(`SELECT count(*)::int AS n FROM monitor_task_plans WHERE ${W} AND status <> 'SENDING' AND created_at <= $4`),
  ];
  // R2b: the tables round 1 added (E 088, B 087, 089). Words are not read: who said it, what it replaces, ids only.
  const [sources, children, lessonHits, capabilities, drafts, deliveries] = [
    await rows<Facts["sources"][number]>(`SELECT task_id::text AS "taskId", revision, speaker, role, supersedes
      FROM monitor_task_sources WHERE ${W} AND created_at <= $4 ORDER BY task_id, revision, seq`),
    await rows<Facts["children"][number]>(`SELECT parent_request_id AS parent, child_request_id AS child, protocol
      FROM monitor_dispatch_children WHERE ${W} AND created_at <= $4 ORDER BY parent_request_id, ordinal`),
    await rows<Facts["lessonHits"][number]>(`SELECT record_id::text AS "recordId", capability, check_key AS "checkKey", task_id::text AS "taskId", created_at AS at
      FROM monitor_lesson_hits WHERE ${W} AND source_kind = 'acceptance' AND check_key IS NOT NULL AND created_at <= $4 ORDER BY created_at`),
    await rows<Facts["capabilities"][number]>(`SELECT t.id::text AS "taskId", b.capability FROM monitor_tasks t
      JOIN monitor_managed_bots b ON b.id::text = t.managed_bot_id AND ${member("b.")} WHERE ${member("t.")} AND t.created_at <= $4`),
    // Each task's first committed acceptance (earliest checked), with its frozen checks, so its items are judged as lessons.ts does.
    await rows<{ taskId: string; revision: number; attempt: number; at: Date; checks: Check[]; results: CheckResult[] }>(`SELECT DISTINCT ON (r.task_id)
        r.task_id::text AS "taskId", r.task_revision AS revision, r.attempt, r.checked_at AS at, c.checks, r.checks AS results
      FROM monitor_task_acceptance_results r JOIN monitor_task_acceptance_criteria c ON c.task_id = r.task_id AND c.task_revision = r.task_revision
        AND ${member("c.")}
      WHERE ${member("r.")} AND r.checked_at <= $4 ORDER BY r.task_id, r.checked_at, r.task_revision, r.attempt`),
    await rows<Facts["deliveries"][number]>(`SELECT task_id::text AS "taskId", revision, attempt, submission_seq AS seq, reason, carry,
        receipt_state AS receipt, submitted_at AS at,
        coalesce((SELECT jsonb_agg(jsonb_build_object('id', l->>'id'))
          FROM jsonb_array_elements(coalesce(manifest->'carried', '[]'::jsonb)) AS l), '[]'::jsonb) AS lessons
      FROM monitor_context_deliveries WHERE ${W} AND submitted_at <= $4 ORDER BY task_id, revision, attempt, submission_seq`),
  ];
  // R2c (091): what each told result found; the kept copy's path on this computer is not read.
  const snapshots = await rows<Facts["snapshots"][number]>(`SELECT task_id::text AS "taskId", revision, attempt, told, changed, files, checked_at AS at
    FROM monitor_delivery_snapshots WHERE ${W} AND checked_at <= $4 ORDER BY checked_at, task_id, revision, told`);
  const firstDrafts = drafts.map(d => ({ taskId: d.taskId, revision: d.revision, attempt: d.attempt, at: d.at,
    items: Object.fromEntries(checkItems(d.checks ?? [], d.results ?? [])) }));
  return { asOf, goals, tasks, events, revisions, criteria, verdicts, results, turns, reports, runs, estimates, versions, samples, checkRuns, denials,
    plans: plans[0]?.n ?? 0, sources, children, lessonHits, capabilities, firstDrafts, deliveries, snapshots };
}
