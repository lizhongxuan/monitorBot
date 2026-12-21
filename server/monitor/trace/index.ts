// Read projections only. IDs are evidence, timestamps only order the display.
// Never project full JSON documents, conversation text, paths, arguments or provider errors.
import type { StoreTransaction } from "../store/types.ts";
import { watchingSql } from "../tasks.ts";
import { collectionTrace, pollList } from "./collection.ts";

import {Trace, TraceError, ids, member, project, type Options} from "./base.ts";

const turnFields=`id,seq,chat_id,created_at,updated_at,status,routing->>'action' AS action,
  routing->>'state' AS stage, routing->>'taskId' AS task_id, routing->>'replyTurn' AS reply_turn,
  routing->'inputIds' AS inputs,superseded_by,routing->'inspections' AS inspections,
  round(extract(epoch FROM updated_at-created_at)*1000) AS elapsed_ms,
  routing->'rechecked' AS rechecked,routing->'reviewRetry' AS review_retry,
  routing->'invalidPlan' AS invalid_plan,routing->'rejectedPlan' AS rejected_plan,
  routing->'lookupFailed' AS lookup_failed,routing->'published' IS NOT NULL AS has_publication,
  answer IS NOT NULL AS has_answer,
  CASE WHEN native_run->'startIssue'->>'code' IN ('authentication','quota','timeout','startup')
    THEN native_run->'startIssue'->>'code' END AS start_issue,
  CASE WHEN jsonb_typeof(native_run->'handled')='array' THEN jsonb_array_length(native_run->'handled') END AS handled_requests,
  ARRAY(SELECT split_part(p->>'verdict',':',1) FROM jsonb_array_elements(routing->'planner') p) AS verdicts`;
const visibleTurns=member+" AND forgotten_at IS NULL";
const taskFields=`id,kind,status,revision,attempt,acceptance,created_at,updated_at,holder_seq,
  CASE WHEN kind='monitor' THEN ${watchingSql("t")} END AS watching,
  coalesce(watch_state->'brief'->>'at',watch_state->'digest'->>'at') AS daily_beijing,
  watch_state->>'nextAt' AS next_at,watch_state->>'lastRunAt' AS last_run,
  watch_state->'lastOk' AS last_ok, watch_state->'runs' AS runs`;
const recentOrder=" ORDER BY updated_at DESC,id DESC";

async function conversation(t:Trace) {
  const id=t.options.id;
  const turn=await t.anchor("turn",`SELECT ${turnFields} FROM monitor_chat_turns WHERE ${visibleTurns}
    AND ($4::text IS NULL OR id::text=$4 OR seq::text=$4) ORDER BY seq DESC`,id??null);
  const destination=ids([turn.reply_turn])[0] ?? turn.id;
  const turns=await t.rows(`SELECT ${turnFields} FROM monitor_chat_turns WHERE ${visibleTurns}
    AND chat_id=$4 AND (id=$5 OR routing->>'replyTurn'=$5::uuid::text) ORDER BY seq`,turn.chat_id,destination);
  if (turns.length>1) t.sections.batch=turns;
  const group=ids([turn.id,...turns.map(r=>r.id)]);
  const result=turns.find(r=>r.id===destination) ?? turn;
  if (result.action==="unavailable") t.notes.push("本轮没有完成。请看 verdicts 中每次规划或复核的结果，READY 只表示对话已结束。");
  if (!Array.isArray(result.verdicts) || !result.verdicts.length) t.notes.push("此轮没有留存规划判定，无法还原每次尝试。");
  await t.read("routing",`SELECT occurred_at,action,outcome,details->>'turnId' AS turn_id,details->>'action' AS decision
    FROM audit_log WHERE ${member} AND object_type='chat' AND object_id=$4
    AND details->>'turnId'=ANY($5) ORDER BY occurred_at DESC,id DESC`,turn.chat_id,group);
  await t.read("local",`SELECT id,case_id,turn_id,kind,at,revision,display_state,superseded_at
    FROM monitor_local_events WHERE ${member} AND turn_id=ANY($4) ORDER BY at DESC,id DESC`,group);
  const refs=`FROM monitor_chat_turns, jsonb_array_elements(refs) ref
    WHERE ${visibleTurns} AND id=ANY($4::text[]::uuid[])`;
  await t.read("watch_requests",`SELECT id,status,task_id,version,updated_at FROM monitor_requests
    WHERE ${project} AND submitted_by=$3 AND id::text IN (SELECT ref->>'id' ${refs} AND ref->>'kind'='request')
    ORDER BY updated_at DESC,id DESC`,group);
  await t.read("watch_rules",`SELECT id,status,running_version,updated_at FROM rules
    WHERE ${project} AND coalesce(owner_user_id,created_by)=$3
      AND id::text IN (SELECT ref->>'id' ${refs} AND ref->>'kind'='branch') ORDER BY updated_at DESC,id DESC`,group);
  const linked=await t.rows(`SELECT DISTINCT task_id FROM (
      SELECT task_id::text FROM monitor_task_sources WHERE ${member} AND source_kind='chat_turn' AND source_id=ANY($4)
      UNION ALL SELECT routing->>'taskId' FROM monitor_chat_turns WHERE ${visibleTurns} AND id=ANY($4::text[]::uuid[])
      UNION ALL SELECT ref->>'id' ${refs} AND ref->>'kind'='task'
      UNION ALL SELECT ref->>'taskId' ${refs} AND ref->>'kind'='digest'
      UNION ALL SELECT task_id::text FROM monitor_requests WHERE ${project} AND submitted_by=$3
        AND id::text IN (SELECT ref->>'id' ${refs} AND ref->>'kind'='request')
      UNION ALL SELECT id::text FROM monitor_tasks WHERE ${member} AND request_id IN
        (SELECT child_request_id FROM monitor_dispatch_children WHERE ${member}
         AND parent_request_id IN (SELECT 'follow:'||unnest($4::text[])))
      UNION ALL SELECT details->>'taskId' FROM audit_log WHERE ${member} AND details->>'turnId'=ANY($4)
      UNION ALL SELECT superseded_by::text FROM monitor_chat_turns WHERE ${visibleTurns} AND id=ANY($4::text[]::uuid[])
      UNION ALL SELECT task_id::text FROM monitor_chats WHERE ${member} AND id=$5
    ) links`,group,turn.chat_id);
  return ids(linked.map(r=>r.task_id));
}

async function tasks(t:Trace, linked:string[]) {
  const records=await t.rows(`SELECT ${taskFields},goal_id,depends_on,owner_kind,managed_bot_id,
    format_retry_count,read_retry_count,rework_retry_count,review_veto_count,
    (SELECT count(*)::int FROM jobs j WHERE j.organization_id=$1 AND j.project_id=$2
      AND j.kind='task.watch' AND j.aggregate_id=t.id AND j.payload->>'userId'=$3
      AND j.payload->>'holderSeq'=t.holder_seq::text AND j.payload->>'revision'=t.revision::text
      AND j.status IN ('QUEUED','RUNNING')) AS active_slots
    FROM monitor_tasks t WHERE ${member} AND id=ANY($4) ORDER BY created_at,id`,linked);
  if (!records.length) {
    if (t.options.mode==="task") throw new TraceError("未找到可见任务。");
    t.notes.push("关联的任务不可见或已清理。");
    return;
  }
  t.sections.tasks=records;
  const keys=ids(records.map(r=>r.id));
  for (const r of records) if (r.daily_beijing && r.active_slots!==(r.watching?1:0))
    t.notes.push(`安排 ${r.id} 的有效排期数与当前状态不一致，请核对 jobs 中的版本和领取状态。`);
  await t.read("origins",`SELECT ${turnFields} FROM monitor_chat_turns WHERE ${visibleTurns} AND
    (routing->>'taskId'=ANY($4::text[]) OR superseded_by::text=ANY($4) OR id::text IN (SELECT source_id FROM monitor_task_sources
      WHERE ${member} AND source_kind='chat_turn' AND task_id=ANY($4::text[]::uuid[]))
      OR EXISTS (SELECT 1 FROM jsonb_array_elements(refs) ref WHERE (ref->>'kind'='task' AND ref->>'id'=ANY($4)) OR (ref->>'kind'='digest' AND ref->>'taskId'=ANY($4))))
    ORDER BY seq DESC`,keys);
  const streams=[
    ["transitions","monitor_task_events","at","revision,attempt,from_status,to_status,acceptance,actor"],
    ["commands","monitor_task_commands","requested_at","id,kind,status,expected_revision,acked_at"],
    ["plans","monitor_task_plans","created_at","id,task_revision,purpose,round,seq,status,updated_at"],
    ["executions","monitor_managed_bot_runs","started_at","id,managed_bot_id,version,task_revision,attempt,status,rework,finished_at,duration_ms,input_tokens,output_tokens"],
    ["context","monitor_context_deliveries","assembled_at","revision,attempt,submission_seq,thread_mode,receipt_state,submitted_at,receipt_at","submission_seq"],
    ["permissions","monitor_confirmations","created_at","id,task_revision,state,decided_at,consumed_at,expires_at"],
    ["tools","monitor_tool_calls","at","id,task_revision,attempt,tool,via,outcome,error_code,risk,effect,ms,finished_at,confirmation_id"],
    ["checks","monitor_task_acceptance_results","checked_at","id,task_revision,attempt,verdict"],
    ["reports","monitor_task_reports","created_at","task_revision,attempt,status,source","task_revision DESC,attempt"],
    ["results","monitor_task_revisions","created_at","revision,result_status,result_id,result_at,result_attempt","revision"],
    ["reminders","monitor_reminders","created_at","id,kind,state,task_revision,show_attempts,shown_at,read_at"],
    ["rules","monitor_task_monitors","created_at","rule_id","rule_id"],
    ["requests","monitor_requests","created_at","id,status,version,updated_at"],
  ] as const;
  for (const [label,table,time,fields,order] of streams) {
    const scope=table==="monitor_requests" ? project+" AND submitted_by=$3" : member;
    await t.read(label,`SELECT task_id,${time},${fields} FROM ${table} WHERE ${scope} AND task_id=ANY($4)
      ORDER BY ${time} DESC,task_id DESC,${order ?? "id"} DESC`,keys);
  }
  await t.read("audit",`SELECT occurred_at,action,outcome,coalesce(details->>'taskId',object_id) AS task_id,
      details->>'turnId' AS turn_id,details->>'revision' AS revision,details->>'attempt' AS attempt,
      CASE WHEN action='task.reschedule' THEN details->>'before' END AS previous_time,
      CASE WHEN action IN ('github.digest.start','github.digest.check') THEN details->>'summaryStatus' END AS summary_status,
      CASE WHEN action='github.digest.check' THEN details->>'failureKind' END AS failure_kind,
      CASE WHEN action='github.digest.check' THEN details->>'retryAt' END AS retry_at,
      CASE WHEN action='github.digest.check' THEN details->'httpStatus' END AS http_status,
      CASE WHEN action='task.tokens.over' THEN details->'used' END AS tokens_used,
      CASE WHEN action='task.tokens.over' THEN details->'cap' END AS token_cap,
      CASE WHEN action IN ('task.reschedule','brief.start') THEN details->>'at' END AS daily_beijing,
      details->'paused' AS paused,details->>'due' AS due,details->>'jobId' AS job_id,
      details->'runs' AS runs,details->>'reminderId' AS reminder_id,
      CASE WHEN action='brief.delivery' THEN details->'inserted'
           WHEN action='github.digest.check' THEN details->'sent' END AS reminder_inserted
    FROM audit_log WHERE ${member} AND ((object_type='task' AND object_id=ANY($4)) OR
      (action='brief.model' AND details->>'taskId'=ANY($4))) ORDER BY occurred_at DESC,id DESC`,keys);
  await t.read("jobs",`SELECT id,aggregate_id AS task_id,kind,status,attempts,created_at,available_at,updated_at,
    payload->>'revision' AS revision,payload->>'attempt' AS attempt,payload->>'holderSeq' AS holder_seq,
    CASE WHEN status='DONE' AND attempts=0 THEN true END AS closed_unclaimed,last_error->>'code' AS error_code
    FROM jobs WHERE ${project} AND payload->>'userId'=$3 AND aggregate_type='task' AND aggregate_id=ANY($4)
    ORDER BY updated_at DESC,id DESC`,keys);
}

export async function inspect(tx:StoreTransaction, options:Options) {
  if (!Number.isSafeInteger(options.limit) || options.limit<1 || options.limit>1000 ||
      !Number.isSafeInteger(options.offset) || options.offset<0) throw new TraceError("分页参数无效。");
  const t=new Trace(tx,options);
  const {mode,id,find,issues}=options;
  if (mode==="recent") {
    await t.read("turns",`SELECT ${turnFields} FROM monitor_chat_turns WHERE ${visibleTurns} AND
      ${issues ? " (status IN ('FAILED','SUBMIT_UNKNOWN') OR routing->>'action' IN ('unavailable','local_error','stale') OR routing->>'lookupFailed'='true') AND" : ""}
      ($4::text IS NULL OR strpos(message,$4)>0 OR strpos(answer,$4)>0) ORDER BY seq DESC`,find??null);
    await t.read("tasks",`SELECT ${taskFields} FROM monitor_tasks t WHERE ${member}
      ${issues ? "AND (status IN ('FAILED','SUBMIT_UNKNOWN') OR watch_state->>'lastOk'='false')" : ""}
      AND ($4::text IS NULL OR strpos(title,$4)>0)${recentOrder}`,find??null);
    if (!issues) await t.read("collectors",`SELECT id,status,running_version,updated_at FROM collectors WHERE ${project}
      AND coalesce(owner_user_id,created_by)=$3 AND ($4::text IS NULL OR strpos(name,$4)>0)${recentOrder}`,find??null);
    if (!issues) await t.read("rules",`SELECT id,status,running_version,updated_at FROM rules WHERE ${project}
      AND coalesce(owner_user_id,created_by)=$3 AND ($4::text IS NULL OR strpos(name,$4)>0)${recentOrder}`,find??null);
    if (!find) await t.read("polls",pollList+(issues?" AND outcome='FAILED'":"")+" ORDER BY occurred_at DESC,id DESC");
  } else if (mode==="turn" || mode==="task") {
    const linked=mode==="turn" ? await conversation(t) : ids([id]);
    if (linked.length || mode==="task") await tasks(t,linked);
  } else await collectionTrace(t);
  return {mode,limit:options.limit,offset:options.offset,sections:t.sections,truncated:t.truncated,notes:t.notes};
}
