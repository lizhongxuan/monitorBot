// PA-21: commands on a whole goal. Each item still goes through the task's
// own command (commandTask), so a goal adds no new way to change a task.
import { requestDigest } from "../../routes/monitor/shared.ts";
import { appendAudit } from "../store/repositories.ts";
import type { StoreTransaction } from "../store/types.ts";
import { commandTask, REPORT_JSON, reject } from "../tasks.ts";
import { STALE_MS } from "./settle.ts";
import type {
  GoalState, GoalStopView, TaskReportView, WorkGoalDetail, WorkGoalEvents, WorkGoalView,
} from "../../../web/monitor/src/ledger-contract.ts";

/** Review P1-3: a hand-over is named by its items ("订单导出、依赖检查 等 3 件"), so two hand-overs never look the same. */
export function goalTitle(items: readonly string[]): string {
  const names = items.map(t => t.trim()).filter(Boolean);
  const head = names.slice(0, 2).join("、");
  return ((names.length > 2 ? `${head} 等 ${names.length} 件` : head) || "交办").slice(0, 200);
}

/**
 * Pause every item of a goal that can be paused. Idempotent by requestId (each
 * item's pause command is keyed by it). The items are locked in task id order
 * before the first change: a concurrent write to one item then waits here
 * instead of meeting this stop at the goal's wake row the other way round
 * (dev-plan review P1-5). An item that cannot pause right now is skipped.
 */
export async function stopGoal(tx: StoreTransaction, goalId: string, requestId: string): Promise<GoalStopView> {
  const keys = [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId, goalId];
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [requestDigest(["goal-stop", ...keys, requestId])]);
  if (!(await tx.query(`SELECT 1 FROM monitor_work_goals WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4`, keys)).rowCount)
    reject(404, "这组任务不存在或不可见。");
  const items = (await tx.query<{ id: string; revision: number }>(`SELECT id,revision FROM monitor_tasks
    WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND goal_id=$4 ORDER BY id FOR UPDATE`, keys)).rows;
  const paused: string[] = [], skipped: string[] = [];
  for (const item of items) {
    await tx.query("SAVEPOINT goal_stop_item");
    try {
      const { command } = await commandTask(tx, item.id, { requestId: `${requestId}:${item.id}`, kind: "pause", expectedRevision: item.revision });
      await tx.query("RELEASE SAVEPOINT goal_stop_item");
      (command.status === "REJECTED" ? skipped : paused).push(item.id);
    } catch (error) {
      // "当前状态不能暂停" and the like: this item keeps going as it was.
      await tx.query("ROLLBACK TO SAVEPOINT goal_stop_item");
      if (!(error instanceof Error && "statusCode" in error && [409].includes(Number(error.statusCode)))) throw error;
      skipped.push(item.id);
    }
  }
  if (paused.length) await tx.query(`UPDATE monitor_work_goals SET state='STOPPED',updated_at=clock_timestamp()
    WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4 AND state='OPEN'`, keys);
  await appendAudit(tx, { action: "goal.stop", objectType: "goal", objectId: goalId, outcome: "SUCCEEDED",
    details: { requestId, paused: paused.length, skipped: skipped.length } });
  return { goalId, paused, skipped };
}

// ----- read-only views (plan v2 5.7) -----

// Final review P1-1: a pass whose sub-Bot reported blocked on that attempt is "said" (子 Bot 说没做成), not passed.
const SAID = `EXISTS (SELECT 1 FROM monitor_task_reports r WHERE r.task_id=t.id AND r.task_revision=t.revision AND r.attempt=t.attempt AND r.status='blocked')`;
const COUNTS = `count(*)::int AS total,
  count(*) FILTER (WHERE (t.status='DONE' OR (t.kind='monitor' AND t.acceptance='PASSED' AND t.status<>'CANCELLED')) AND NOT ${SAID})::int AS passed,
  count(*) FILTER (WHERE (t.status='DONE' OR (t.kind='monitor' AND t.acceptance='PASSED' AND t.status<>'CANCELLED')) AND ${SAID})::int AS said,
  count(*) FILTER (WHERE t.status IN ('FAILED','CANCELLED'))::int AS failed,
  count(*) FILTER (WHERE NOT (t.status IN ('DONE','FAILED','CANCELLED') OR (t.kind='monitor' AND t.acceptance='PASSED')))::int AS open,
  count(*) FILTER (WHERE t.status='NEEDS_CONFIRM' OR EXISTS (SELECT 1 FROM monitor_confirmations c WHERE c.organization_id=t.organization_id
    AND c.project_id=t.project_id AND c.user_id=t.user_id AND c.task_id=t.id AND c.task_revision=t.revision
    AND c.state='PENDING' AND c.expires_at>clock_timestamp()))::int AS "needsYou"`;
interface GoalRow extends Omit<WorkGoalView, "createdAt" | "updatedAt"> { createdAt: Date; updatedAt: Date }
const goalView = (g: GoalRow): WorkGoalView => ({ ...g, createdAt: g.createdAt.toISOString(), updatedAt: g.updatedAt.toISOString() });

/** The member's hand-overs of two or more tasks, newest first. */
export async function listGoals(tx: StoreTransaction, state?: GoalState): Promise<{ items: WorkGoalView[] }> {
  const rows = (await tx.query<GoalRow>(`SELECT g.id,g.title,g.state,g.round,g.created_at AS "createdAt",g.updated_at AS "updatedAt",${COUNTS}
    FROM monitor_work_goals g JOIN monitor_tasks t ON t.organization_id=g.organization_id AND t.project_id=g.project_id AND t.user_id=g.user_id AND t.goal_id=g.id
    WHERE g.organization_id=$1 AND g.project_id=$2 AND g.user_id=$3 AND ($4::text IS NULL OR g.state=$4)
    GROUP BY g.id HAVING count(*)>=2 ORDER BY g.created_at DESC,g.id DESC LIMIT 50`,
    [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId, state ?? null])).rows;
  return { items: rows.map(goalView) };
}

/** One goal with each item's state, the sub-Bot's report on its current attempt, and flags. */
export async function getGoal(tx: StoreTransaction, goalId: string, now = new Date()): Promise<WorkGoalDetail | undefined> {
  const keys = [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId, goalId];
  const head = (await tx.query<GoalRow>(`SELECT g.id,g.title,g.state,g.round,g.created_at AS "createdAt",g.updated_at AS "updatedAt",${COUNTS}
    FROM monitor_work_goals g JOIN monitor_tasks t ON t.organization_id=g.organization_id AND t.project_id=g.project_id AND t.user_id=g.user_id AND t.goal_id=g.id
    WHERE g.organization_id=$1 AND g.project_id=$2 AND g.user_id=$3 AND g.id=$4 GROUP BY g.id`, keys)).rows[0];
  if (!head) return;
  const items = (await tx.query<WorkGoalDetail["items"][number] & { report: (TaskReportView & { at: string }) | null; managed: boolean; quiet: boolean }>(
    `SELECT t.id,t.receipt,t.title,t.status,t.acceptance,t.revision,t.attempt,t.chat_id AS "sessionId",t.managed_bot_id IS NOT NULL AS managed,
       (t.status='RUNNING' AND t.updated_at < $5::timestamptz - make_interval(secs=>$6::double precision/1000)) AS quiet,
       (SELECT ${REPORT_JSON} FROM monitor_task_reports r WHERE r.task_id=t.id AND r.task_revision=t.revision AND r.attempt=t.attempt) AS report
     FROM monitor_tasks t WHERE t.organization_id=$1 AND t.project_id=$2 AND t.user_id=$3 AND t.goal_id=$4 ORDER BY t.created_at,t.id`,
    [...keys, now, STALE_MS])).rows;
  return { ...goalView(head), items: items.map(({ managed, quiet, report, ...t }) => ({ ...t,
    ...(report ? { report: { ...report, at: new Date(report.at).toISOString() } } : {}),
    flags: [...(quiet ? ["stale" as const] : []),
      ...(managed && !report && ["CHECKING", "DONE"].includes(t.status) ? ["report_missing" as const] : []),
      ...(report?.status === "blocked" ? ["blocked" as const] : [])] })) };
}

/** The goal's task changes since a cursor (a snapshot xmin, as GET /tasks?since= uses): rows may repeat, none are missed (R5). */
export async function goalEvents(tx: StoreTransaction, goalId: string, since?: string): Promise<WorkGoalEvents | undefined> {
  const keys = [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId, goalId];
  if (!(await tx.query("SELECT 1 FROM monitor_work_goals WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4", keys)).rowCount) return;
  const cursor = (await tx.query<{ c: string }>("SELECT pg_snapshot_xmin(pg_current_snapshot())::text AS c")).rows[0]!.c;
  const rows = (await tx.query<{ taskId: string; revision: number; attempt: number; from: string | null; to: string; acceptance: string; actor: "server" | "moni" | "person"; at: Date }>(
    `SELECT task_id AS "taskId",revision,attempt,from_status AS "from",to_status AS "to",acceptance,actor,at FROM monitor_task_events
      WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND goal_id=$4 AND ($5::xid8 IS NULL OR xid >= $5::xid8)
      ORDER BY xid,id LIMIT 500`, [...keys, since ?? null])).rows;
  return { items: rows.map(r => ({ ...r, at: r.at.toISOString() })), cursor };
}
