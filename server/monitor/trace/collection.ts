import { project, member, ids, type Trace } from "./base.ts";

const ownedCollector=`SELECT id FROM collectors WHERE ${project} AND coalesce(owner_user_id,created_by)=$3`;
export const pollList=`SELECT id,object_id AS collector_id,occurred_at,outcome,
    details->>'pollId' AS poll_id,details->>'pollJobId' AS job_id,details->'attempt' AS attempt,
    details->'collectorVersion' AS version,details->>'startedAt' AS started_at,details->>'completedAt' AS completed_at,
    details->'pages' AS pages,details->'read' AS read,details->'emitted' AS emitted,details->>'errorCode' AS error_code,
    details->>'failureKind' AS failure_kind,details->'httpStatus' AS http_status,details->>'retryAt' AS retry_at
  FROM audit_log WHERE ${project} AND action='collector.poll' AND object_type='collector'
    AND object_id IN (SELECT id::text FROM (${ownedCollector}) owned)`;
const sourceFields="id,source_id,collector_version_id,running_rule_version_ids,happened_at,received_at";
const sourceScope=`${project} AND (collector_version_id IS NULL OR collector_version_id IN
  (SELECT id FROM collector_versions WHERE ${project} AND collector_id IN (${ownedCollector})))`;

export async function collectionTrace(t:Trace) {
  const {mode,id}=t.options;
  if (mode==="rule") {
    const rule=await t.anchor("rule",`SELECT id,status,running_version,updated_at,
      (SELECT collector_id FROM collector_versions WHERE ${project} AND id=r.running_collector_version_id) AS collector_id
      FROM rules r WHERE ${project} AND coalesce(owner_user_id,created_by)=$3 AND id=$4`,id);
    await t.read("tasks",`SELECT task_id,created_at FROM monitor_task_monitors WHERE ${member}
      AND rule_id=$4 ORDER BY created_at DESC,task_id DESC`,id);
    await t.read("events",`SELECT id,source_event_id,rule_version_id,status,severity,occurrence_count,first_seen_at,last_seen_at
      FROM monitor_events WHERE ${project} AND rule_version_id IN (SELECT id FROM rule_versions WHERE ${project} AND rule_id=$4)
      ORDER BY last_seen_at DESC,id DESC`,id);
    if (!rule.collector_id) t.notes.push("规则当前没有绑定采集版本。");
    return;
  }
  if (mode==="collector") {
    await t.anchor("collector",`SELECT id,status,running_version,current_version,updated_at FROM collectors
      WHERE id IN (${ownedCollector}) AND id=$4`,id);
    await t.read("rules",`SELECT id,status,running_version,running_collector_version_id,updated_at FROM rules
      WHERE ${project} AND coalesce(owner_user_id,created_by)=$3 AND running_collector_version_id IN
      (SELECT id FROM collector_versions WHERE ${project} AND collector_id=$4) ORDER BY updated_at DESC,id DESC`,id);
    await t.read("jobs",`SELECT id,kind,status,attempts,created_at,available_at,updated_at,last_error->>'code' AS error_code
      FROM jobs WHERE ${project} AND kind='collector.poll' AND aggregate_id=$4 ORDER BY created_at DESC,id DESC`,id);
    await t.read("polls",pollList+" AND object_id=$4 ORDER BY occurred_at DESC,id DESC",id);
    await t.read("sources",`SELECT ${sourceFields} FROM source_events WHERE ${project} AND collector_version_id IN
      (SELECT id FROM collector_versions WHERE ${project} AND collector_id=$4) ORDER BY received_at DESC,id DESC`,id);
    t.notes.push("采集历史与来源记录分别列出。用 poll 查单次采集，用 source 查单条数据的后续处理。");
    return;
  }

  // A poll can commit pages and then crash. The job ID also resolves those rows without an audit.
  let selector="id=$4::uuid";
  let key:unknown=id;
  if (mode==="poll") {
    const [poll]=await t.rows(pollList+" AND (id=$4 OR details->>'pollId'=$4::uuid::text)",id);
    if (poll) {
      t.sections.poll=[poll];
      if (!poll.poll_id) {
        t.notes.push("这次采集没有保存关联编号。可用 collector 查看来源记录，不能按时间推断属于本次采集。");
        return;
      }
      key=poll.poll_id;
    } else {
      await t.anchor("job",`SELECT id,status,attempts,aggregate_id AS collector_id,created_at,available_at,updated_at
        FROM jobs WHERE ${project} AND id=$4 AND kind='collector.poll' AND aggregate_id IN (${ownedCollector})`,id);
      await t.read("polls",pollList+" AND details->>'pollJobId'=$4 ORDER BY occurred_at DESC,id DESC",id);
      t.notes.push("按作业查询会包含它的各次尝试。缺少采集回执时不能判定成功。");
    }
    selector=`id IN (SELECT aggregate_id FROM jobs WHERE ${project} AND kind='source.event.evaluate'
      AND payload->>'${poll?"pollId":"pollJobId"}'=$4)`;
  }
  // Resolve the bounded page set once. Downstream pagination must not depend on
  // how many source rows happen to fit on the current display page.
  const sourceQuery=`SELECT ${sourceFields} FROM source_events WHERE ${sourceScope} AND ${selector}`;
  if (mode==="source") {
    await t.anchor("source",sourceQuery,key);
    key=[key];
  } else {
    const sources=ids((await t.rows(`SELECT id FROM source_events WHERE ${sourceScope} AND ${selector}`,key)).map(r=>r.id));
    if (t.sections.poll && sources.length!==t.sections.poll[0]?.emitted)
      t.notes.push("可追溯的来源条数与采集回执不一致，记录可能已清理或不完整。");
    if (!sources.length) return;
    await t.read("sources",`SELECT ${sourceFields} FROM source_events WHERE ${project}
      AND id=ANY($4) ORDER BY received_at DESC,id DESC`,sources);
    key=sources;
  }
  const jobs=`FROM jobs WHERE ${project} AND aggregate_type='source_event' AND aggregate_id=ANY($4)`;
  await t.read("evaluation",`SELECT id,aggregate_id AS source_id,operation_id,kind,status,attempts,created_at,updated_at,
    payload->>'pollId' AS poll_id,payload->>'pollJobId' AS poll_job_id,last_error->>'code' AS error_code
    ${jobs} ORDER BY updated_at DESC,id DESC`,key);
  await t.read("operations",`SELECT id,operation_type,status,created_at,completed_at,result->>'judgmentOutcome' AS judgment,
    error->>'code' AS error_code FROM operations WHERE ${project} AND id IN (SELECT operation_id ${jobs})
    ORDER BY created_at DESC,id DESC`,key);
  await t.read("model",`SELECT id,operation_id,source_event_id,purpose,outcome,prompt_chars,reply_chars,created_at
    FROM monitor_model_calls WHERE ${project} AND source_event_id=ANY($4) ORDER BY created_at DESC,id DESC`,key);
  const events=`SELECT id FROM monitor_events WHERE ${project} AND (source_event_id=ANY($4) OR id IN
    (SELECT event_id FROM monitor_event_sources WHERE ${project} AND source_event_id=ANY($4)))`;
  const eventIds=ids((await t.rows(events,key)).map(r=>r.id));
  if (!eventIds.length) return;
  const related=await t.read("events",`SELECT id,source_event_id,rule_version_id,status,severity,occurrence_count,first_seen_at,last_seen_at
    FROM monitor_events WHERE ${project} AND id=ANY($4) ORDER BY last_seen_at DESC,id DESC`,eventIds);
  if (related.length) t.notes.push("同一异常可合并多次发现。判定、工单与通知按异常关联，不能视作本次独立发送。");
  await t.read("verdicts",`SELECT id,event_id,rule_version_id,outcome,created_at FROM verdicts
    WHERE ${project} AND event_id=ANY($4) ORDER BY created_at DESC,id DESC`,eventIds);
  const tickets=`FROM tickets WHERE ${project} AND event_id=ANY($4)`;
  await t.read("tickets",`SELECT id,event_id,status,opened_at,resolved_at ${tickets} ORDER BY opened_at DESC,id DESC`,eventIds);
  const notices=`FROM notifications WHERE ${project} AND ticket_id IN (SELECT id ${tickets})`;
  await t.read("notifications",`SELECT id,ticket_id,status,attempt_count,created_at,sent_at,updated_at
    ${notices} ORDER BY created_at DESC,id DESC`,eventIds);
  await t.read("reminders",`SELECT id,notification_id,event_id,state,created_at,shown_at,read_at FROM monitor_reminders
    WHERE ${member} AND (notification_id IN (SELECT id ${notices}) OR event_id=ANY($4)) ORDER BY created_at DESC,id DESC`,eventIds);
}
