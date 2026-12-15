import type { StoreTransaction } from "../store/types.ts";

/**
 * Tests that insert monitor_tasks rows directly: the one-item goal acceptTask
 * would have made (id = the task id). Call it first, then insert the task with
 * goal_id = its id. monitor_tasks.goal_id stays NOT NULL (dev-plan review P1-3).
 */
export async function oneItemGoal(tx: StoreTransaction, taskId: string, title = "任务"): Promise<string> {
  await tx.query(`INSERT INTO monitor_work_goals (organization_id,project_id,user_id,id,request_id,title)
    VALUES ($1,$2,$3,$4,$5,$6)`, [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId, taskId, "task:" + taskId, title]);
  return taskId;
}
