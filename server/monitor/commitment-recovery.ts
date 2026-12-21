import type { StoreTransaction } from "./store/types.ts";
import { enqueueRefresh } from "./tasks.ts";

/** Rebuild the execution receipt from the current lease. A heartbeat or a
 * repeated sweep is not evidence of progress. Only the existing executor can
 * settle a write. A lost poll may be replaced, a lost send never is. */
export async function reconcileTaskCommitments(tx: StoreTransaction, now = new Date()) {
  const {organizationId,projectId,userId} = tx.scope;
  const key=[organizationId, projectId, userId, now];
  await tx.query(`UPDATE monitor_task_commitments c SET
      status=CASE WHEN c.task_revision<>t.revision OR c.stop_at<=$4 THEN 'stopped'
             WHEN t.status='DONE' THEN 'done' WHEN t.status='FAILED' THEN 'failed'
             WHEN t.status='PAUSED' THEN 'paused' ELSE 'stopped' END,
      next_check_at=NULL, schedule_verified=false, waiting_for=NULL, updated_at=$4
    FROM monitor_tasks t
    WHERE c.organization_id=$1 AND c.project_id=$2 AND c.user_id=$3
      AND (t.organization_id,t.project_id,t.user_id,t.id)=(c.organization_id,c.project_id,c.user_id,c.task_id)
      AND c.status IN ('queued','running','waiting_evidence','waiting_owner')
      AND (c.task_revision<>t.revision OR c.stop_at<=$4 OR t.status IN ('CANCELLED','FAILED','PAUSED')
        OR (t.status='DONE' AND c.step_key='execution'))`,key);
  const missing = await tx.query<{id:string;revision:number;holder_seq:string;attempt:number}>(`
    SELECT t.id,t.revision,t.holder_seq,t.attempt FROM monitor_tasks t
    WHERE t.organization_id=$1 AND t.project_id=$2 AND t.user_id=$3
      AND t.status='RUNNING' AND t.native_run IS NOT NULL AND t.thread_id IS NOT NULL
      AND t.updated_at<$4::timestamptz-interval '30 seconds' AND t.holder IS NULL
      AND (t.total_deadline_at IS NULL OR t.total_deadline_at>$4)
      AND NOT EXISTS(SELECT FROM jobs j WHERE j.organization_id=$1 AND j.project_id=$2
        AND j.aggregate_id=t.id AND j.payload->>'userId'=t.user_id
        AND j.payload->>'revision'=t.revision::text AND j.payload->>'holderSeq'=t.holder_seq::text
        AND (j.kind='task.refresh' OR j.status IN ('RUNNING','QUEUED','SUBMITTING','SUBMIT_UNKNOWN')))
    ORDER BY t.updated_at LIMIT 32 FOR UPDATE SKIP LOCKED`,key);
  for (const t of missing.rows) {
    await enqueueRefresh(tx,{taskId:t.id,revision:t.revision,holderSeq:Number(t.holder_seq),attempt:t.attempt});
  }

  // Project only jobs for the current holder. Don't expose unrelated title,
  // summary, or card-writing jobs as execution. Task authorization remains at
  // the gateway and is never conferred by the existence of this receipt.
  await tx.query(`INSERT INTO monitor_task_commitments AS c
    (organization_id,project_id,user_id,task_id,task_revision,step_key,title,status,executor,waiting_for,
      source_verified,permission_verified,schedule_verified,last_progress_at,next_check_at,stop_at,budget_left)
    SELECT DISTINCT ON (t.id) $1,$2,$3,t.id,t.revision,'execution',left(t.title,240),
      CASE WHEN j.status='QUEUED' THEN 'queued' ELSE 'running' END,
      left(coalesce(t.bot_id,j.kind),160),j.id::text,false,false,true,
      j.created_at,coalesce(j.lease_until,j.available_at),t.total_deadline_at,greatest(0,2-t.rework_retry_count)
    FROM monitor_tasks t JOIN jobs j ON j.organization_id=t.organization_id AND j.project_id=t.project_id
      AND j.aggregate_id=t.id AND j.payload->>'userId'=t.user_id AND j.payload->>'revision'=t.revision::text
      AND j.payload->>'holderSeq'=t.holder_seq::text
    WHERE t.organization_id=$1 AND t.project_id=$2 AND t.user_id=$3
      AND t.status IN ('QUEUED','RUNNING','PAUSING','CHECKING','UNKNOWN')
      AND (t.total_deadline_at IS NULL OR t.total_deadline_at>$4)
      AND j.kind IN ('task.dispatch','task.refresh','task.assign','task.check','task.improve','task.pause')
      AND j.status IN ('QUEUED','RUNNING','SUBMITTING')
    ORDER BY t.id,j.created_at DESC,j.id
    ON CONFLICT (organization_id,project_id,user_id,task_id,task_revision,step_key) DO UPDATE SET
      executor=excluded.executor,status=excluded.status,waiting_for=excluded.waiting_for,
      source_verified=excluded.source_verified, permission_verified=excluded.permission_verified,
      schedule_verified=true,next_check_at=excluded.next_check_at,stop_reason=NULL,
      last_progress_at=CASE WHEN c.waiting_for=excluded.waiting_for THEN c.last_progress_at ELSE excluded.last_progress_at END,
      budget_left=least(c.budget_left,excluded.budget_left),updated_at=$4
    WHERE (c.waiting_for,c.status,c.executor,c.next_check_at,c.schedule_verified,c.source_verified,c.permission_verified) IS DISTINCT FROM
      (excluded.waiting_for,excluded.status,excluded.executor,excluded.next_check_at,true,false,false)`,key);
  await tx.query(`UPDATE monitor_task_commitments c SET schedule_verified=false,executor=NULL,
      next_check_at=NULL,status='queued',stop_reason='needs_receipt',updated_at=$4
    WHERE c.organization_id=$1 AND c.project_id=$2 AND c.user_id=$3 AND c.step_key='execution'
      AND c.status IN ('running','queued') AND c.schedule_verified AND NOT EXISTS (
        SELECT FROM jobs j WHERE j.organization_id=$1 AND j.project_id=$2 AND j.id::text=c.waiting_for
          AND j.aggregate_id=c.task_id AND j.status IN ('QUEUED','RUNNING','SUBMITTING'))`,key);
  return missing.rows.length;
}
