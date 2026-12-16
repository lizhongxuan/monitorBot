import { enqueueInAppNotification } from "./in-app.ts";
import type { StoredJob, StoreTransaction } from "./store/types.ts";
import { appendAudit, createEvidence, createOrMergeMonitorEvent, createTicket, createVerdict } from "./store/repositories.ts";

export const CONNECTION_TYPE = "connection_attempt";
export interface Attempt {
  userId: string;
  attemptId: string;
  result: "success" | "failed";
  happenedAt: string;
  complete: boolean;
}
export interface Condition { userId: string; minutes: number; count: number }

export function evaluateAttempts<T extends Attempt>(input: T[], condition: Condition) {
  const attempts = new Map<string, T>();
  const unknown = (reason: string) => ({ outcome: "UNKNOWN" as const, reason, attempts: input.filter(a => a.userId === condition.userId) });
  for (const item of input) {
    if (item.userId !== condition.userId) continue;
    if (item.complete !== true || typeof item.attemptId !== "string" || !item.attemptId.trim()
      || !["failed", "success"].includes(item.result) || !Number.isFinite(Date.parse(item.happenedAt))) {
      return unknown("连接记录缺段或字段不完整，需补齐后复评。");
    }
    const previous = attempts.get(item.attemptId);
    if (previous && (previous.result !== item.result || Date.parse(previous.happenedAt) !== Date.parse(item.happenedAt))) {
      return unknown("同一请求的结果或发生时间冲突。");
    }
    attempts.set(item.attemptId, item);
  }
  const rows = [...attempts.values()].sort((a, b) => Date.parse(a.happenedAt) - Date.parse(b.happenedAt));
  if (!rows.length) return unknown("没有该用户的有效连接记录。");
  let start = 0;
  let hit: T[] | undefined;
  for (const [i, row] of rows.entries()) {
    if (i && Date.parse(rows[i-1]!.happenedAt) === Date.parse(row.happenedAt)) return unknown("同时发生的连接请求无法确定先后。");
    if (row.result === "success") { start = i + 1; continue; }
    while (Date.parse(row.happenedAt) - Date.parse(rows[start]!.happenedAt) > condition.minutes * 60_000) start++;
    if (i - start + 1 >= condition.count) hit = rows.slice(i - condition.count + 1, i + 1);
  }
  return hit
    ? { outcome: "RISK" as const, reason: condition.userId + " 在 " + condition.minutes + " 分钟内连续 " + condition.count + " 次连接失败", attempts: hit }
    : { outcome: "PASS" as const, reason: "未达到连续失败条件。", attempts: rows };
}

interface Observation extends Attempt {
  id: string;
  observed: Date;
  arrived: Date;
  fresh: boolean;
  gap: boolean;
}

// An explicit "incomplete" record may be filled by a newer source observation.
// Never treat conflicting results, stale data or inconsistent timestamps as a repair.
function reconcileGaps(input: Observation[]) {
  const signature = (row: Observation) => JSON.stringify([row.attemptId, row.happenedAt, row.result]);
  const completed = new Map<string, number>();
  for (const row of input) {
    if (!row.fresh || Date.parse(row.happenedAt) !== row.observed.getTime()) {
      row.complete = false;
      row.gap = false;
    }
    if (row.complete) completed.set(signature(row), row.arrived.getTime());
  }
  const repaired: string[] = [];
  const records = input.filter(row => {
    if (!row.gap || (completed.get(signature(row)) ?? 0) <= row.arrived.getTime()) return true;
    repaired.push(row.id);
    return false;
  });
  return { records, repaired };
}

// Rebuild the event-time window from durable observations, not worker memory.
// The version pair was frozen at admission. A later approval cannot move these rows.
export async function evaluateConnectionEvent(tx: StoreTransaction, job: StoredJob): Promise<Record<string, unknown>> {
  const { organizationId, projectId } = tx.scope;
  const scope = [organizationId, projectId];
  const source = (await tx.query<Condition & {
    id:string; sourceId:string; ruleVersionId:string; collectorVersionId:string; time:Date;
    receivedAt:Date; drillId:string|null; version:number; collectorVersion:number; capabilityVersion:number;
  }>(`SELECT s.id, s.source_id AS "sourceId", s.happened_at AS time, s.received_at AS "receivedAt", s.payload->>'drillId' AS "drillId",
       t.rule_version_id AS "ruleVersionId", t.collector_version_id AS "collectorVersionId",
       t.capability_version AS "capabilityVersion", t.user_ref AS "userId", t.threshold AS count, t.window_minutes AS minutes,
       rv.version, cv.version AS "collectorVersion"
    FROM source_events s JOIN connection_trials t ON t.organization_id=s.organization_id AND t.project_id=s.project_id
      AND t.rule_version_id=ANY(s.running_rule_version_ids) AND t.collector_version_id=s.collector_version_id
      AND t.capability_id::text=s.source_id AND t.capability_version=s.capability_version AND t.verified_at IS NOT NULL
    JOIN rule_versions rv ON rv.id=t.rule_version_id
    JOIN collector_versions cv ON cv.id=t.collector_version_id
    WHERE s.organization_id=$1 AND s.project_id=$2 AND s.id=$3
      AND s.payload->>'userId'=t.user_ref AND s.payload->>'objectType'='connection_attempt'
    FOR UPDATE OF t`, [...scope, job.payload.sourceEventId])).rows[0];
  if (!source?.time) return { status: "GAPS", reason: "缺少已验证的连接来源、版本或发生时间。" };
  // Include later arrivals within one window so a delayed intermediate attempt is rechecked.
  const observations = (await tx.query<Observation>(`SELECT id, happened_at AS observed, payload->>'userId' AS "userId", payload->>'attemptId' AS "attemptId",
      payload->>'result' AS result, payload->>'happenedAt' AS "happenedAt",
      payload->'complete'='true'::jsonb AS complete, payload->'complete'='false'::jsonb AS gap,
      received_at AS arrived, (happened_at<=received_at AND received_at-happened_at<=interval '10 minutes') AS fresh
    FROM source_events WHERE organization_id=$1 AND project_id=$2 AND source_id=$3 AND collector_version_id=$4
      AND $5=ANY(running_rule_version_ids) AND capability_version=$6 AND payload->>'objectType'='connection_attempt'
      AND payload->>'userId'=$7 AND (payload->>'drillId') IS NOT DISTINCT FROM $10::text
      AND happened_at BETWEEN $8::timestamptz - $9 * interval '1 minute'
                                                    AND $8::timestamptz + $9 * interval '1 minute'
    ORDER BY happened_at, received_at, id LIMIT 2001`, [...scope, source.sourceId, source.collectorVersionId, source.ruleVersionId,
      source.capabilityVersion, source.userId, source.time, source.minutes, source.drillId])).rows;
  const { records, repaired } = reconcileGaps(observations);
  const verdict = evaluateAttempts(observations.length > 2000 ? [] : records, source);
  if (verdict.outcome === "UNKNOWN" && records.some(row => !row.fresh)) {
    verdict.reason = "连接记录过期或发生时间晚于接收时间，需核对来源。";
  }

  let eventId: string, ticketId: string;
  let notify = false;
  // A newly filled gap may establish that no risk occurred. Append the verdict only to
  // that unresolved gap, without creating a PASS ticket or closing a recovery workflow.
  if (verdict.outcome === "PASS") {
    const prior = repaired.length ? (await tx.query<{ eventId: string; ticketId: string }>(
      `SELECT e.id AS "eventId", v.ticket_id AS "ticketId"
         FROM monitor_event_sources l JOIN monitor_events e ON e.id=l.event_id
         JOIN LATERAL (SELECT model_id,outcome,ticket_id FROM verdicts WHERE event_id=e.id
           ORDER BY created_at DESC,id DESC LIMIT 1) v ON true
        WHERE l.organization_id=$1 AND l.project_id=$2 AND l.rule_version_id=$3
          AND l.source_event_id=ANY($4::uuid[]) AND e.status<>'RESOLVED'
          AND v.model_id='connection-window' AND v.outcome='UNKNOWN'
        LIMIT 1 FOR UPDATE OF e`, [...scope,source.ruleVersionId,repaired])).rows[0] : null;
    if (!prior) return { status:"DONE", results:[{outcome:verdict.outcome}] };
    ({ eventId, ticketId } = prior);
    verdict.reason = "缺段补齐后复评，" + verdict.reason;
  } else {
    // Use the incomplete or conflicting observation for UNKNOWN so that a subsequent
    // completed hit can be linked to the original ticket even when the last attempt is unchanged.
    const hit = verdict.attempts.at(-1);
    const latest = records.reduce<Observation | undefined>((last, row) =>
      !last || last.arrived <= row.arrived ? row : last, undefined);
    const anchor = (verdict.outcome === "RISK"
      ? records.find(row => row.attemptId === hit?.attemptId)
      : records.find(row => !row.complete) ?? latest)?.id ?? source.id;
    const merged = await createOrMergeMonitorEvent(tx, {
      eventKey: anchor + ":" + source.ruleVersionId, sourceEventId: anchor,
      correlationKey: [CONNECTION_TYPE, source.sourceId, source.userId].join(":"),
      title: "模拟连接 · " + (verdict.outcome === "RISK" ? verdict.reason : source.userId + " 连接记录判不了"),
      objectType: CONNECTION_TYPE, objectRef: source.userId, ruleVersionId: source.ruleVersionId,
      collectorVersionId: source.collectorVersionId, severity: "HIGH", observedAt: source.receivedAt,
    });
    eventId = String(merged.event.id);
    if (merged.duplicate) return { status:"DONE", results:[{ eventId, outcome:verdict.outcome }] };
    const ticket = await createTicket(tx, { eventId, businessKey: "primary", title: verdict.reason, severity:"HIGH" });
    ticketId = String(ticket.ticket.id);
    notify = ticket.inserted;
  }
  if (!notify) {
    const title = verdict.outcome === "UNKNOWN" ? source.userId + " 连接记录判不了" : verdict.reason;
    await tx.query(`UPDATE monitor_events SET title=$4, updated_at=now(), version=version+1
      WHERE organization_id=$1 AND project_id=$2 AND id=$3 AND title<>$4`,
      [...scope, eventId, "模拟连接 · " + title]);
  }
  const evidenceIds: string[] = [];
  for (const a of verdict.attempts.slice(-30)) {
    const evidence = await createEvidence(tx, {
      eventId, ticketId, sourceId: source.sourceId, sourceRef: a.attemptId, capturedAt: a.arrived,
      staleAt: new Date(a.observed.getTime() + 600_000),
      authorizationRef: "project:" + projectId,
      content: { ruleVersionId: source.ruleVersionId, collectorVersionId: source.collectorVersionId,
        summary: [a.userId, a.happenedAt, a.attemptId, a.result === "failed" ? "失败" : a.result === "success" ? "成功" : "未知",
          "规则 v" + source.version, "采集 v" + source.collectorVersion].join(" · "), attempt: {
            id: a.id, userId: a.userId, attemptId: a.attemptId, result: a.result, complete: a.complete,
            observed: a.observed.toISOString(), happenedAt: a.happenedAt, receivedAt: a.arrived.toISOString(),
          } },
    });
    evidenceIds.push(String(evidence.id));
  }
  await createVerdict(tx, { eventId, ticketId, ruleVersionId: source.ruleVersionId, outcome: verdict.outcome,
    reason: verdict.reason, evidenceIds, modelId:"connection-window", modelVersion:"1" });
  if (notify) await enqueueInAppNotification(tx, { ticketId, notificationKey:"event:" + eventId + ":initial",
    summary: { summary: "模拟连接 · " + verdict.reason, reason: verdict.reason, outcome: verdict.outcome, evidenceAt: source.receivedAt.toISOString() } });
  await appendAudit(tx, { action:"connection.evaluate", objectType:"event", objectId:eventId,
    outcome:"SUCCEEDED", details:{ ruleVersion:source.version, collectorVersion:source.collectorVersion, result:verdict.outcome } });
  return { status:"DONE", results:[{ eventId, outcome:verdict.outcome }] };
}
