// PA-14 (line B2): a person may report that a rule ticket has recovered, but only a
// recheck closes it as recovered. The recheck uses the rule version the event was raised
// under (not the one running now) on the newest record of the same object received after
// the report. Old or missing data keeps the ticket open.
import { enqueueInAppNotification } from "./in-app.ts";
import { recoveryNotificationEnabled } from "./notification-policy.ts";
import { evaluateRuleDefinition } from "./rule-evaluator.ts";
import { createEvidence, createVerdict } from "./store/repositories.ts";
import type { StoreTransaction } from "./store/types.ts";

const SENSITIVE = /(?:password|passwd|secret|token|credential|authorization|cookie|private[_-]?key|api[_-]?key|access[_-]?key|refresh[_-]?key|session[_-]?id)/i;

type Outcome = "PASS" | "RISK" | "UNKNOWN";

function sensitive(definition: Record<string, unknown>): boolean {
  const checks = Array.isArray(definition.checks) ? definition.checks as Array<Record<string, unknown>> : [];
  return checks.some((check) => (typeof check.field === "string" && SENSITIVE.test(check.field))
    || (Array.isArray(check.allOf) && check.allOf.some((p) => SENSITIVE.test(String((p as Record<string, unknown>)?.field ?? "")))));
}

// Caller holds the event and ticket locks for the duration of this transaction.
export async function recheckRuleEvent(tx: StoreTransaction, eventId: string, ticketId: string) {
  const scope = [tx.scope.organizationId, tx.scope.projectId];
  const ctx = (await tx.query<{
    ruleVersionId: string; version: number; definition: Record<string, unknown>; policy: unknown;
    sourceId: string; objectRef: string; reportedAt: Date | null; freshSeconds: number | null;
  }>(
    `SELECT e.rule_version_id AS "ruleVersionId", rv.version, rv.definition, rv.notification_policy AS policy,
            s.source_id AS "sourceId", e.object_ref AS "objectRef", t.recovery_reported_at AS "reportedAt",
            c.refresh_seconds AS "freshSeconds"
       FROM monitor_events e
       JOIN rule_versions rv ON rv.organization_id=e.organization_id AND rv.project_id=e.project_id AND rv.id=e.rule_version_id
       JOIN source_events s ON s.organization_id=e.organization_id AND s.project_id=e.project_id AND s.id=e.source_event_id
       JOIN tickets t ON t.organization_id=e.organization_id AND t.project_id=e.project_id AND t.id=$4 AND t.event_id=e.id
       LEFT JOIN capabilities c ON c.organization_id=s.organization_id AND c.project_id=s.project_id AND c.id::text=s.source_id
      WHERE e.organization_id=$1 AND e.project_id=$2 AND e.id=$3`, [...scope, eventId, ticketId],
  )).rows[0];
  if (!ctx?.reportedAt) return null;
  const latest = (await tx.query<{ id: string; sourceEventId: string; payload: Record<string, unknown>; receivedAt: Date; fresh: boolean }>(
    `SELECT id, source_event_id AS "sourceEventId", payload, received_at AS "receivedAt",
            ($6::int IS NULL OR received_at > now() - $6::int * interval '1 second') AS fresh
       FROM source_events WHERE organization_id=$1 AND project_id=$2 AND source_id=$3 AND object_ref=$4
        AND received_at > $5 ORDER BY received_at DESC, id DESC LIMIT 1`,
    [...scope, ctx.sourceId, ctx.objectRef, ctx.reportedAt, ctx.freshSeconds && ctx.freshSeconds > 0 ? ctx.freshSeconds : null],
  )).rows[0];
  let outcome: Outcome = "UNKNOWN";
  let reason: string;
  let fields: Record<string, unknown> = {};
  if (!latest) reason = "报告恢复后还没有该对象的新数据，请等待下一次采集后复评。";
  else if (!latest.fresh) reason = "报告恢复后的最新数据已过时效，不能确认恢复。";
  else if (sensitive(ctx.definition)) reason = "规则引用了受保护的敏感字段，不能据此确认恢复。";
  else {
    try {
      const result = evaluateRuleDefinition(ctx.definition, latest.payload);
      outcome = result.outcome;
      reason = `按原规则 v${ctx.version} 复评：${result.reason}`;
      fields = Object.fromEntries(Object.entries(result.fields).map(([k, v]) => [k, v.missing ? { missing: true } : v.value]));
    } catch {
      reason = "原规则版本无法执行，结论保持待确认。";
    }
  }
  const evidenceIds: string[] = [];
  if (latest) {
    const found = (await tx.query<{ id: string }>(
      `SELECT id FROM evidence WHERE organization_id=$1 AND project_id=$2 AND event_id=$3 AND source_ref=$4
          AND content->>'kind'='rule_recheck' AND content->>'ruleVersionId'=$5 LIMIT 1`,
      [...scope, eventId, latest.sourceEventId, ctx.ruleVersionId],
    )).rows[0];
    const evidence = found ?? await createEvidence(tx, {
      eventId, ticketId, sourceId: ctx.sourceId, sourceRef: latest.sourceEventId, capturedAt: latest.receivedAt,
      authorizationRef: "project:" + tx.scope.projectId,
      content: { kind: "rule_recheck", ruleVersionId: ctx.ruleVersionId, ruleVersion: ctx.version, fields,
        summary: `${ctx.objectRef} · 原规则 v${ctx.version} · ${outcome}` },
    });
    evidenceIds.push(String(evidence.id));
  }
  const verdict = await createVerdict(tx, {
    eventId, ticketId, ruleVersionId: ctx.ruleVersionId, outcome, reason, evidenceIds,
    modelId: "rule-recheck", modelVersion: "1",
  });
  if (outcome === "PASS" && recoveryNotificationEnabled(ctx.policy)) {
    await enqueueInAppNotification(tx, {
      ticketId, notificationKey: "rule:recovery:" + ticketId,
      summary: { summary: `已恢复：${ctx.objectRef}`, notificationKind: "RECOVERY", outcome, reason,
        evidenceAt: latest!.receivedAt.toISOString() },
    });
  }
  return { outcome, reason, verdictId: String(verdict.id), evidenceIds };
}
