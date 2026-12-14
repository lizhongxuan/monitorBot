import { evaluateAttempts, type Attempt, type Condition } from "./connection.ts";
import { enqueueInAppNotification } from "./in-app.ts";
import { recoveryNotificationEnabled } from "./notification-policy.ts";
import { createEvidence, createVerdict } from "./store/repositories.ts";
import type { StoreTransaction } from "./store/types.ts";

interface RecoveryContext extends Condition {
  ruleVersionId: string;
  collectorVersionId: string;
  capabilityId: string;
  capabilityVersion: number;
  policy: unknown;
  freshSeconds: number;
}

type Observation = Attempt & { receivedAt: Date; time: Date };

// An all-failure sequence shorter than the alert threshold cannot prove recovery.
// Validate the entire fresh batch before trusting a terminal success.
function assess(rows: Observation[], ctx: RecoveryContext) {
  if (rows.length === 0 || rows.length > 2000) {
    return { outcome: "UNKNOWN" as const, reason: rows.length
      ? "复评记录超出上限，无法确认完整性。"
      : "报告后没有原用户、原版本的新鲜连接记录，请等待下一次采集后复评。" };
  }
  const verdict = evaluateAttempts(rows, ctx);
  if (verdict.outcome === "UNKNOWN") return verdict;
  const last = rows.at(-1)!;
  if (last.result === "success") {
    return { outcome: "PASS" as const, reason: "已核实报告后的最新请求连接成功，连续失败已中断。" };
  }
  // Consider only the suffix after the most recent success for a current risk.
  const suffix = rows.slice(rows.findLastIndex(row => row.result === "success") + 1);
  const current = evaluateAttempts(suffix, ctx);
  return current.outcome === "RISK" ? current
    : { outcome: "UNKNOWN" as const, reason: "最新连接仍未成功，尚不足以确认恢复。" };
}

// Caller holds the event and ticket locks for the duration of this transaction.
export async function recheckConnection(tx: StoreTransaction, eventId: string, ticketId: string) {
  const scope = [tx.scope.organizationId, tx.scope.projectId];
  const context = await tx.query<RecoveryContext & { authorized: boolean }>(
    `SELECT t.rule_version_id AS "ruleVersionId", t.collector_version_id AS "collectorVersionId",
            t.capability_id AS "capabilityId", t.capability_version AS "capabilityVersion",
            t.user_ref AS "userId", t.window_minutes AS minutes, t.threshold AS count,
            rv.notification_policy AS policy, c.refresh_seconds AS "freshSeconds",
            (c.status='ACTIVE' AND c.version=t.capability_version AND c.object_type='connection_attempt'
               AND c.scope->>'userId'=t.user_ref AND c.refresh_seconds>0) AS authorized
       FROM monitor_events e JOIN connection_trials t
         ON t.organization_id=e.organization_id AND t.project_id=e.project_id
        AND t.rule_version_id=e.rule_version_id AND t.collector_version_id=e.collector_version_id
        AND t.user_ref=e.object_ref AND t.verified_at IS NOT NULL
       JOIN rule_versions rv ON rv.id=t.rule_version_id
       JOIN capabilities c ON c.organization_id=t.organization_id AND c.project_id=t.project_id AND c.id=t.capability_id
      WHERE e.organization_id=$1 AND e.project_id=$2 AND e.id=$3
      FOR SHARE OF c`, [...scope, eventId],
  );
  const ctx = context.rows[0];
  if (!ctx) return null;
  const observations = ctx.authorized ? (await tx.query<Observation>(
    `SELECT s.payload->>'userId' AS "userId", s.payload->>'attemptId' AS "attemptId",
            s.payload->>'result' AS result, s.payload->>'happenedAt' AS "happenedAt",
            s.payload->'complete'='true'::jsonb AS complete, s.received_at AS "receivedAt", s.happened_at AS time
       FROM source_events s JOIN tickets t ON t.organization_id=s.organization_id AND t.project_id=s.project_id
      WHERE s.organization_id=$1 AND s.project_id=$2 AND t.id=$3 AND s.source_id=$4
        AND s.capability_version=$5 AND s.collector_version_id=$6 AND $7=ANY(s.running_rule_version_ids)
        AND s.payload->>'objectType'='connection_attempt' AND s.payload->>'userId'=$8
        AND NOT (s.payload ? 'drillId') AND s.happened_at > t.recovery_reported_at
        AND s.happened_at > now() - $9 * interval '1 second' AND s.happened_at <= s.received_at AND s.received_at <= now()
      ORDER BY s.happened_at, s.id LIMIT 2001`,
    [...scope, ticketId, ctx.capabilityId, ctx.capabilityVersion, ctx.collectorVersionId,
      ctx.ruleVersionId, ctx.userId, ctx.freshSeconds],
  )).rows : [];
  for (const row of observations) {
    if (Date.parse(row.happenedAt) !== row.time.getTime()) row.complete = false;
  }
  const { outcome, reason } = ctx.authorized ? assess(observations, ctx)
    : { outcome: "UNKNOWN" as const, reason: "原来源或授权版本已变更，无法用当前数据确认历史工单恢复。" };
  const evidence = new Set<string>();
  for (const row of observations.slice(-30)) {
    if (!row.attemptId) continue;
    const found = await tx.query<{ id: string }>(
      `SELECT id FROM evidence WHERE organization_id=$1 AND project_id=$2 AND event_id=$3
          AND source_id=$4 AND source_ref=$5 AND content->>'kind'='connection_recheck'
          AND content->>'result'=$6 AND content->>'happenedAt'=$7 LIMIT 1`,
      [...scope, eventId, ctx.capabilityId, row.attemptId, row.result, row.happenedAt],
    );
    const item = found.rows[0] ?? await createEvidence(tx, {
      eventId, ticketId, sourceId: ctx.capabilityId, sourceRef: row.attemptId, capturedAt: row.receivedAt,
      staleAt: new Date(row.time.getTime() + ctx.freshSeconds * 1000), authorizationRef: "project:" + tx.scope.projectId,
      content: { kind: "connection_recheck", ruleVersionId: ctx.ruleVersionId, collectorVersionId: ctx.collectorVersionId,
        result: row.result, happenedAt: row.happenedAt,
        summary: [ctx.userId, row.happenedAt, row.attemptId, row.result === "success" ? "连接成功" : "连接未成功"].join(" · ") },
    });
    evidence.add(String(item.id));
  }
  const verdict = await createVerdict(tx, {
    eventId, ticketId, ruleVersionId: ctx.ruleVersionId, outcome, reason, evidenceIds: [...evidence],
    modelId: "connection-recheck", modelVersion: "1",
  });
  if (outcome === "PASS" && recoveryNotificationEnabled(ctx.policy)) {
    await enqueueInAppNotification(tx, {
      ticketId, notificationKey: "connection:recovery:" + ticketId,
      summary: { summary: "连接已恢复 · " + ctx.userId, notificationKind: "RECOVERY", outcome, reason,
        evidenceAt: observations.at(-1)!.time.toISOString() },
    });
  }
  return { outcome, reason, verdictId: String(verdict.id), evidenceIds: [...evidence] };
}
