// PA-21 L3: settle goals without any model call. The trigger on monitor_tasks
// leaves one pending wake per goal; this sweep takes each due wake and, in the
// same member transaction, reads the goal's items as they are now (never an
// event cursor, plan v2 R5). A goal of two or more items reports each round
// in one merged RESULT reminder; a one-item goal keeps the per-task reminder.
import { randomUUID } from "node:crypto";
import type { MonitorDatabase } from "../store/database.ts";
import type { StoreScope, StoreTransaction } from "../store/types.ts";

/** At most this many goals per sweep; the rest stay due for the next one. */
export const SETTLE_BATCH = 100;

interface GoalRow { id: string; title: string; round: number; reported_round: number; state: "OPEN" | "REPORTED" | "STOPPED" }
interface ItemRow { id: string; receipt: string; title: string; status: string; acceptance: string; kind: string; revision: number; summary: string }

/** An item has its result: it ended, or (a monitor) its first check passed and it keeps watching. */
export const settled = (t: Pick<ItemRow, "status" | "acceptance" | "kind">) =>
  t.status === "DONE" || t.status === "FAILED" || (t.kind === "monitor" && t.acceptance === "PASSED");
const passed = (t: ItemRow) => t.status === "DONE" || (t.kind === "monitor" && t.acceptance === "PASSED");
const halted = (t: ItemRow) => t.status === "PAUSED" || t.status === "PAUSING";
// Control characters are dropped: reminder text is shown as plain text.
const clean = (s: string, max: number) => s.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);

/** The merged reminder of one finished round: plain text built from the items' own data. */
export function goalReminder(goal: Pick<GoalRow, "title">, items: readonly ItemRow[]): { title: string; body: string } {
  const ok = items.filter(passed).length;
  const title = clean(`「${goal.title}」${items.length} 件都有结果：${ok} 件完成` + (ok < items.length ? `，${items.length - ok} 件没完成` : ""), 300);
  const lines = items.map((t, i) => `${i + 1}. ${t.receipt}「${clean(t.title, 60)}」 · ${passed(t) ? (t.kind === "monitor" ? "已完成，持续监控中" : "已完成") : "没完成"}` +
    (clean(t.summary, 120) ? `：${clean(t.summary, 120)}` : ""));
  const body: string[] = [];
  for (const line of lines) {
    if ([...body, line].join("\n").length > 1_960) { body.push(`……另有 ${lines.length - body.length} 件，见左侧子会话`); break; }
    body.push(line);
  }
  return { title, body: body.join("\n") };
}

/**
 * Settle one goal from its items' current state, in the caller's member
 * transaction. Returns what it did. Locks only the goal row (after the wake
 * row the caller holds), never a task row, so it cannot deadlock with a task
 * write (task row, then wake row).
 */
export async function settleGoal(tx: StoreTransaction, goalId: string): Promise<"reported" | "reopened" | "resumed" | "open" | "unchanged" | "missing"> {
  const keys = [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId, goalId];
  const goal = (await tx.query<GoalRow>(`SELECT id,title,round,reported_round,state FROM monitor_work_goals
    WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4 FOR NO KEY UPDATE`, keys)).rows[0];
  if (!goal) return "missing";
  const items = (await tx.query<ItemRow>(`SELECT id,receipt,title,status,acceptance,kind,revision,summary FROM monitor_tasks
    WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND goal_id=$4 ORDER BY created_at,id`, keys)).rows;
  const set = (sql: string) => tx.query(`UPDATE monitor_work_goals SET ${sql},updated_at=clock_timestamp()
    WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4`, keys);
  if (!items.length || !items.every(settled)) {
    // A changed item reopens a reported goal as its next round; a resumed item ends a stop.
    if (goal.state === "REPORTED") { await set("state='OPEN',round=round+1"); return "reopened"; }
    if (goal.state === "STOPPED" && items.some(t => !settled(t) && !halted(t))) { await set("state='OPEN'"); return "resumed"; }
    return "open";
  }
  if (goal.state === "REPORTED" && goal.reported_round >= goal.round) return "unchanged";
  if (items.length >= 2) {
    // Items already told one by one (the ledger was off when they finished) are not told again.
    const told = (await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM monitor_reminders r JOIN monitor_tasks t
        ON t.organization_id=r.organization_id AND t.project_id=r.project_id AND t.user_id=r.user_id AND t.id=r.task_id
      WHERE r.organization_id=$1 AND r.project_id=$2 AND r.user_id=$3 AND t.goal_id=$4 AND r.kind='RESULT'
        AND r.dedupe_key='task:'||t.id||':r'||t.revision||':'||t.status`, keys)).rows[0]!.n;
    if (told < items.length) {
      const { title, body } = goalReminder(goal, items);
      await tx.query(`INSERT INTO monitor_reminders (id,organization_id,project_id,user_id,kind,dedupe_key,goal_id,title,body)
        VALUES ($5,$1,$2,$3,'RESULT',$6,$4,$7,$8) ON CONFLICT (organization_id,project_id,user_id,dedupe_key) DO NOTHING`,
        [...keys, randomUUID(), `goal:${goalId}:report:${goal.round}`, title, body]);
    }
  }
  await set("state='REPORTED',reported_round=round");
  return "reported";
}

/**
 * One sweep: every due wake of this project, oldest first. Each goal is
 * settled in its owner's transaction that also deletes its wake (SKIP LOCKED:
 * a goal another worker is settling is left to it). A crash rolls both back,
 * so the wake is taken again by the next sweep. now is injectable for tests.
 */
export async function settleDueGoals(database: MonitorDatabase, projectScope: StoreScope, now = new Date(), limit = SETTLE_BATCH): Promise<number> {
  const due = await database.transaction(projectScope, tx => tx.query<{ goalId: string; userId: string }>(
    `SELECT goal_id AS "goalId", user_id AS "userId" FROM monitor_goal_wakes WHERE organization_id=$1 AND project_id=$2 AND due_at<=$3
      ORDER BY due_at,goal_id LIMIT $4`, [projectScope.organizationId, projectScope.projectId, now, limit]));
  let done = 0;
  for (const { goalId, userId } of due.rows) {
    done += await database.transaction({ ...projectScope, userId }, async tx => {
      const taken = await tx.query(`DELETE FROM monitor_goal_wakes WHERE goal_id=(SELECT goal_id FROM monitor_goal_wakes
          WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND goal_id=$4 AND due_at<=$5 FOR UPDATE SKIP LOCKED)`,
        [projectScope.organizationId, projectScope.projectId, userId, goalId, now]);
      if (!taken.rowCount) return 0;
      await settleGoal(tx, goalId);
      return 1;
    });
  }
  return done;
}
