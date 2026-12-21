import { HEAD_OBJECT, HEAD_RESTRICTED, validRepository, validSha, validBranch } from "./github-head.ts";
import type { StoreTransaction } from "./store/types.ts";

// A successful check is still addressable by ID. Keep real recoveries, including
// manually handled tickets, and never hide a problem on a late PASS.
export function incidentSql(event: "event_row" | "e", verdict: "verdict" | "v") {
  const same = `organization_id=${event}.organization_id AND project_id=${event}.project_id AND event_id=${event}.id`;
  return `(${event}.status<>'RESOLVED' OR ${verdict}.outcome IS DISTINCT FROM 'PASS'
    OR EXISTS (SELECT 1 FROM verdicts WHERE ${same} AND outcome IN ('RISK','UNKNOWN'))
    OR EXISTS (SELECT 1 FROM tickets WHERE ${same}))`;
}

type EventAlias="event_row"|"e";
// Extract only a well-formed patrol key. Keep the primary key index usable on older events too.
function faultIdSql(event:EventAlias) {
  return `substring(${event}.event_key FROM '^patrol:([0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12})$')::uuid`;
}

// Passive read gaps live with the monitor. Other faults (including lost access),
// business alerts and their recoveries still need the normal notification path.
export function readGapSql(event: EventAlias) {
  return `EXISTS (SELECT 1 FROM monitor_patrol_faults f
    WHERE ${event}.object_type='collector' AND f.organization_id=${event}.organization_id
      AND f.project_id=${event}.project_id AND f.id=${faultIdSql(event)} AND f.kind='SILENT')`;
}

export const reminderInChatSql = `NOT EXISTS (SELECT 1 FROM monitor_events e
  WHERE e.organization_id=r.organization_id AND e.project_id=r.project_id AND e.id=r.event_id
    AND r.kind IN ('ALERT','RECOVERY') AND ${readGapSql("e")})`;

// A new target's successful read says nothing about the old target. Derive
// the cutover from immutable versions too, for gaps already open on upgrade.
function switchedAtSql(rv:"rv"|"rule_version",fault:"f"|"fault") {
  return `CASE WHEN ${rv}.definition->>'origin'='github-head' AND ${fault}.kind='SILENT' THEN
    CASE WHEN ${fault}.recovery->>'switched'='true' THEN ${fault}.recovered_at ELSE (
      SELECT min(next.created_at) FROM rule_versions next WHERE next.organization_id=${rv}.organization_id
        AND next.project_id=${rv}.project_id AND next.rule_id=${rv}.rule_id AND next.version>${rv}.version
        AND next.review_status='APPROVED' AND next.definition->>'origin'='github-head'
        AND next.definition->>'capabilityId' IS DISTINCT FROM ${rv}.definition->>'capabilityId'
        AND next.created_at BETWEEN ${fault}.detected_at AND COALESCE(${fault}.recovered_at,'infinity'::timestamptz)
    ) END END`;
}

// One bounded history per rule, across versions. Keep direct links to the original
// evidence, even though these entries no longer surface as business incidents.
export async function withReadGaps(tx: StoreTransaction, rules: Record<string, unknown>[]) {
  if (!rules.length) return rules;
  const history = await tx.query<{ ruleId: string; eventId: string; switchedAt:Date|null; startedAt: Date; recoveredAt: Date | null; missing: boolean | null }>(
    `SELECT * FROM (
       SELECT rv.rule_id AS "ruleId", e.id AS "eventId", f.started_at AS "startedAt", f.recovered_at AS "recoveredAt", ${switchedAtSql("rv","f")} AS "switchedAt",
         CASE WHEN jsonb_typeof(f.recovery->'missing')='array' THEN jsonb_array_length(f.recovery->'missing')>0 END AS missing,
         row_number() OVER (PARTITION BY rv.rule_id ORDER BY f.recovered_at IS NULL DESC, f.started_at DESC, e.id) AS n
       FROM monitor_events e
       JOIN rule_versions rv ON rv.organization_id=$1 AND rv.project_id=$2 AND rv.id=e.rule_version_id
       JOIN monitor_patrol_faults f ON f.organization_id=$1 AND f.project_id=$2 AND f.id=${faultIdSql("e")}
       WHERE e.organization_id=$1 AND e.project_id=$2 AND e.object_type='collector' AND f.kind='SILENT'
         AND rv.rule_id=ANY($3::uuid[])
     ) gaps WHERE n<=31 ORDER BY n`, [tx.scope.organizationId, tx.scope.projectId, rules.map(r => r.id)]);
  const byRule = new Map<string, typeof history.rows>();
  for (const row of history.rows) {
    const list = byRule.get(row.ruleId) ?? [];
    list.push(row);
    byRule.set(row.ruleId, list);
  }
  return rules.map(rule => {
    const list = byRule.get(String(rule.id));
    if (!list) return rule;
    const gaps = list.slice(0, 30).map(({ eventId, startedAt, recoveredAt, missing, switchedAt }) =>
      ({eventId,startedAt,recoveredAt:switchedAt ? null : recoveredAt,missing,...(switchedAt ? {switchedAt} : {})}));
    return { ...rule, gaps, moreGaps: list.length > gaps.length };
  });
}

// The notice's own kind is immutable. A later recovery cannot rewrite the original alert.
export function patrolTitleSql(event:EventAlias,source?:"notification"|"reminder") {
  const recovered=source==="notification" ? "n.summary->>'notificationKind'='RECOVERY'" :
    source==="reminder" ? "r.kind='RECOVERY'" : "false";
  return `CASE WHEN ${event}.object_type='collector' AND ${event}.event_key LIKE 'patrol:%' THEN (
      SELECT CASE WHEN ${recovered} THEN '监控已恢复' WHEN f.kind='SILENT' THEN '读取中断'
        WHEN f.kind='AUTHORIZATION' THEN '读取授权失效' WHEN f.kind='CURSOR' THEN '读取进度异常'
        WHEN f.kind='FIELD_CHANGE' THEN '数据字段变化' ELSE '监控中断' END
        || ' · ' || CASE WHEN rv.definition->>'origin'='github-head'
          AND ${event}.object_ref LIKE 'GitHub · %分支 · %'
          THEN split_part(${event}.object_ref,' · ',2) ELSE ${event}.object_ref END
      FROM monitor_patrol_faults f JOIN rule_versions rv ON rv.organization_id=f.organization_id
        AND rv.project_id=f.project_id AND rv.id=${event}.rule_version_id
      WHERE f.organization_id=${event}.organization_id AND f.project_id=${event}.project_id
        AND f.id=${faultIdSql(event)}) END`;
}

export function eventTitleSql(event:EventAlias) {
  return `CASE WHEN ${event}.object_type='${HEAD_OBJECT}' THEN ${event}.object_ref||' · '||COALESCE((
    SELECT (cap.scope->>'branch')||' 分支提交' FROM rule_versions rv JOIN capabilities cap
      ON cap.organization_id=rv.organization_id AND cap.project_id=rv.project_id AND cap.id::text=rv.definition->>'capabilityId'
    WHERE rv.id=${event}.rule_version_id AND rv.organization_id=${event}.organization_id AND rv.project_id=${event}.project_id
      AND rv.definition->>'origin'='github-head'),'默认分支提交')
    ELSE COALESCE(${patrolTitleSql(event)},${event}.title) END`;
}

export const viewed = `EXISTS (SELECT 1 FROM monitor_event_views r WHERE r.organization_id=event_row.organization_id
  AND r.project_id=event_row.project_id AND r.user_id=$4 AND r.event_id=event_row.id
  AND r.occurrence_count>=event_row.occurrence_count) AS viewed`;

// Join the observation used by this verdict, never today's collector cursor.
// A later sample, another rule, or a repository URL in the payload is not evidence.
const eventFactsSql = `
  SELECT event_row.id, ${viewed}, ${eventTitleSql("event_row")} AS title, event_row.object_type AS "objectType",
    CASE WHEN rule_version.definition->>'origin'='github-head' THEN event_row.object_ref END AS "objectRef", event_row.status, event_row.version, event_row.severity,
    event_row.last_seen_at AS "observedAt", COALESCE(verdict.outcome,'UNKNOWN') AS verdict,
    verdict.reason, verdict.evidence_ids AS "evidenceIds", rule_version.version AS "ruleVersion",
    rule_version.rule_id AS "ruleId", NOT ${incidentSql("event_row","verdict")} AS "checkOnly",
    CASE WHEN fault.recovery->>'removed'='true' THEN fault.recovered_at END AS "removedAt",
    ${switchedAtSql("rule_version","fault")} AS "switchedAt", fault.kind AS "faultKind", fault.last_trusted_at AS "trustedAt", fault.recovered_at AS "recoveredAt",
    fault.occurrences AS "faultCount", fault.detail->>'lastAttemptAt' AS "attemptAt",
    fault.detail->>'lastAttemptOutcome' AS "attemptOutcome", left(fault.detail->>'reason',300) AS "faultReason",
    CASE WHEN jsonb_typeof(fault.recovery->'missing')='array'
      THEN jsonb_array_length(fault.recovery->'missing')>0 END AS "missing",
    fault.collector_id AS "collectorId",
    ticket.silenced_until AS "silencedUntil", snapshot.branch, snapshot.sha, snapshot.previous, snapshot.initial
  FROM monitor_events event_row
  JOIN rule_versions rule_version ON rule_version.organization_id=$1 AND rule_version.project_id=$2
    AND rule_version.id=event_row.rule_version_id
  LEFT JOIN monitor_patrol_faults fault ON event_row.object_type='collector'
    AND fault.organization_id=$1 AND fault.project_id=$2 AND fault.id=${faultIdSql("event_row")}
  LEFT JOIN LATERAL (
    SELECT id,outcome,reason,evidence_ids FROM verdicts WHERE organization_id=$1 AND project_id=$2
      AND event_id=event_row.id ORDER BY created_at DESC,id DESC LIMIT 1
  ) verdict ON true
  LEFT JOIN LATERAL (
    SELECT silenced_until FROM tickets WHERE organization_id=$1 AND project_id=$2
      AND event_id=event_row.id ORDER BY created_at DESC,id DESC LIMIT 1
  ) ticket ON true
  LEFT JOIN LATERAL (
    SELECT s.payload->>'branch' AS branch, s.payload->>'sha' AS sha, s.payload#>>'{transition,previous,sha}' AS previous,
      (s.payload#>'{transition,hasPrevious}'='false'::jsonb) AS initial
    FROM evidence ev
    JOIN source_events s ON s.organization_id=$1 AND s.project_id=$2
      AND s.source_id=ev.source_id AND s.source_event_id=ev.source_ref
    JOIN monitor_event_sources link ON link.organization_id=$1 AND link.project_id=$2
      AND link.source_event_id=s.id AND link.event_id=event_row.id AND link.rule_version_id=rule_version.id
    WHERE ev.organization_id=$1 AND ev.project_id=$2 AND ev.event_id=event_row.id
      AND ev.id=ANY(verdict.evidence_ids) AND s.snapshot_sequence IS NOT NULL
      AND rule_version.definition->>'origin'='github-head'
      AND s.source_id=rule_version.definition->>'capabilityId'
      AND rule_version.definition->>'objectType'=event_row.object_type AND s.object_ref=event_row.object_ref
      AND s.payload->>'repository'=event_row.object_ref
    ORDER BY s.snapshot_sequence DESC LIMIT 1
  ) snapshot ON event_row.object_type='${HEAD_OBJECT}'
  WHERE event_row.organization_id=$1 AND event_row.project_id=$2 AND event_row.id=$3`;

interface FactRow {
  id:string; viewed:boolean; title:string; objectType:string; objectRef:string|null; status:string; version:number;
  severity:string; observedAt:Date; verdict:string; reason:string|null; evidenceIds:string[]|null;
  ruleVersion:number; ruleId:string; checkOnly:boolean; silencedUntil:Date|null;
  removedAt:Date|null; switchedAt:Date|null; faultKind:string|null; trustedAt:Date|null; recoveredAt:Date|null; faultCount:number|null;
  attemptAt:string|null; attemptOutcome:string|null; faultReason:string|null; missing:boolean|null; collectorId:string|null;
  branch:string|null; sha:string|null; previous:string|null; initial:boolean|null;
}

export async function eventFacts(tx:StoreTransaction, id:string) {
  const row=(await tx.query<FactRow>(eventFactsSql,[tx.scope.organizationId,tx.scope.projectId,id,tx.scope.userId])).rows[0];
  if (!row) return;
  const {objectRef,branch,sha,previous,initial,reason,evidenceIds,removedAt,switchedAt,faultKind,trustedAt,recoveredAt,faultCount,
    attemptAt,attemptOutcome,faultReason,missing,collectorId,...event}=row;
  const failedAt=attemptOutcome==="FAILED" && attemptAt && Number.isFinite(Date.parse(attemptAt)) ? new Date(attemptAt) : null;
  let explanation=faultReason;
  if (faultKind==="SILENT") {
    explanation=failedAt ? "这次未能读取监控数据。" : trustedAt ? "超过预定时间还没有读到新数据。" : "还没有成功读到数据。";
    if (objectRef && failedAt && collectorId) {
      // Match the failed poll at the millisecond precision recorded by patrol.
      // Only expose a known public diagnostic, never arbitrary upstream errors.
      const restricted=await tx.query(`SELECT 1 FROM audit_log
        WHERE organization_id=$1 AND project_id=$2 AND action='collector.poll' AND object_id=$3
          AND outcome='FAILED' AND occurred_at>=$4 AND occurred_at<$4::timestamptz+interval '1 millisecond'
          AND details->>'error'=$5 LIMIT 1`,
        [tx.scope.organizationId,tx.scope.projectId,collectorId,failedAt,"SOURCE_NOT_READY: "+HEAD_RESTRICTED]);
      if (restricted.rowCount) explanation="GitHub 限制了这次公开读取，没能取得最新提交。";
    }
  }
  const fault=faultKind ? {reason:explanation,trustedAt,failedAt,recoveredAt:removedAt || switchedAt ? null : recoveredAt,missing,...(removedAt ? {removedAt} : {}),...(switchedAt && !removedAt ? {switchedAt} : {})} : undefined;
  const github=event.objectType===HEAD_OBJECT && validRepository(objectRef) ? {
    repo:objectRef, ...(validBranch(branch) ? {branch} : {}), sha:validSha(sha), previous:validSha(previous), baseline:event.checkOnly && initial===true,
  } : undefined;
  return {event:{...event,...(github ? {github} : {}),...(fault ? {fault} : {})},faultCount,reason,evidenceIds:evidenceIds ?? []};
}

export async function quotedCheck(tx:StoreTransaction,id:string) {
  const facts=await eventFacts(tx,id);
  if (!facts) return;
  const {event,reason,evidenceIds}=facts;
  const {organizationId,projectId}=tx.scope;
  const observations=event.github || event.fault ? undefined : await tx.query<{observed:Date; summary:string|null; result:string|null}>(
    `SELECT observed_at AS observed, captured_at AS captured, left(content->>'summary',300) AS summary, content#>>'{attempt,result}' AS result,
      content->'readScope' AS "本次覆盖", content->'asOf' AS "快照时间", content->'arrivedAt' AS "到达时间",
      content->'happenedAt' AS "来源发生时间", content->'complete' AS "是否查全", content->'count' AS "本次读取数"
     FROM evidence WHERE organization_id=$1 AND project_id=$2 AND event_id=$3 AND id=ANY($4::uuid[])
     ORDER BY observed_at DESC,id DESC LIMIT 5`,[organizationId,projectId,id,evidenceIds]);
  // Match this event's actual in-app receipt and this member's channel outbox.
  // No receipt lookup calls the delivery path or treats acceptance as read.
  const receipts = await tx.query(`SELECT n.created_at AS "提醒时间",n.summary->>'outcome' AS "判定",
      CASE WHEN n.status='DELIVERED' AND (r.id IS NULL OR n.delivery_ref IS DISTINCT FROM 'local-in-app:'||n.id::text)
        THEN '未核实' WHEN n.status='DELIVERED' THEN '站内已投递' ELSE n.status END AS "站内投递",
      r.shown_at AS "本机展示时间",r.read_at AS "本人已读时间",
      ch.plugin_id AS "独立渠道",ch.attempts AS "独立渠道尝试次数",
      CASE WHEN ch.outcome='SENT' AND ch.sent_at IS NOT NULL THEN '独立渠道已接收，不代表本人已读'
        WHEN ch.outcome='SENT' THEN '未核实' ELSE ch.outcome END AS "独立渠道结果",ch.sent_at AS "独立渠道接收时间"
    FROM tickets t JOIN notifications n ON n.organization_id=$1 AND n.project_id=$2 AND n.ticket_id=t.id AND n.channel='in-app'
    LEFT JOIN monitor_reminders r ON r.organization_id=$1 AND r.project_id=$2 AND r.user_id=$4 AND r.notification_id=n.id
    LEFT JOIN monitor_channel_sends ch ON ch.organization_id=$1 AND ch.project_id=$2 AND ch.user_id=$4 AND ch.ref='reminder:'||r.id::text
    WHERE t.organization_id=$1 AND t.project_id=$2 AND t.event_id=$3 ORDER BY n.created_at DESC, ch.plugin_id LIMIT 11`,
    [organizationId,projectId,id,tx.scope.userId]);
  const fault=event.fault;
  const record={
    标题:event.title, 检查时间:event.observedAt, 正常检查:event.checkOnly, 状态:event.checkOnly ? "正常" : event.status,
    监控中断:fault && {原因:fault.reason,上次成功读取:fault.trustedAt,读取失败:fault.failedAt,
      删除监控:fault.removedAt,切换监控分支:fault.switchedAt,确认恢复:fault.recoveredAt,仍有未补齐的时段:fault.missing},
    结论:fault?.removedAt ? "监控已删除，中断期间的变化无法确认" : fault?.switchedAt ? "已切换分支，原分支没有确认恢复" : fault ? (fault.recoveredAt ? "监控已恢复" : "监控尚未确认恢复") : event.github && event.verdict==="RISK" ? "提交变化提醒" :
      event.verdict==="PASS" ? "检查通过" : event.verdict==="UNKNOWN" ? "尚不能判断" : "发现异常",
    原因:reason?.slice(0,500), 静默至:event.silencedUntil,
    提交:event.github && {仓库:event.github.repo,分支:event.github.branch ?? "默认分支",首次检查:event.github.baseline,
      当时提交:event.github.sha?.slice(0,10),上次提交:event.github.previous?.slice(0,10)}, 依据数量:fault ? undefined : evidenceIds.length,
    最近依据:observations?.rows, 提醒回执:receipts.rows.slice(0,10), 仅列最近十条:receipts.rows.length>10,
  };
  return {record,version:event.version,faultCount:facts.faultCount,
    content:[event.title,fault?.reason ?? reason,event.github?.sha?.slice(0,10),event.observedAt.toLocaleString("zh-CN",{timeZone:"Asia/Shanghai",hour12:false})].filter(Boolean).join("\n"),
    references:[{kind:"event" as const,id:event.id,title:event.title}]};
}
