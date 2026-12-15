// PA-21: commands on a whole goal. Each item still goes through the task's
// own command (commandTask), so a goal adds no new way to change a task.
import { requestDigest } from "../../routes/monitor/shared.ts";
import { appendAudit } from "../store/repositories.ts";
import type { StoreTransaction } from "../store/types.ts";
import { commandTask, reject } from "../tasks.ts";
import type { GoalStopView } from "../../../web/monitor/src/ledger-contract.ts";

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
