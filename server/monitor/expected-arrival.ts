// A single approved, stable record identifier for one occurrence. Never infer
// absence from individual events, a missed poll, or the machine's wall clock alone.
import { normalizeSourceTime, type SourceEventRecord } from "./adapters/source/contract.ts";
import { enqueueInAppNotification } from "./in-app.ts";
import { recoveryNotificationEnabled } from "./notification-policy.ts";
import { createEvidence, createMonitorEvent, createTicket, createVerdict } from "./store/repositories.ts";
import type { StoreTransaction } from "./store/types.ts";

const timestamp = (v: unknown) => {
  if (typeof v !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/.test(v))
    return null;
  const date = normalizeSourceTime(v);
  if (!date || new Date(v.slice(0, 10) + "T00:00:00Z").toISOString().slice(0, 10) !== v.slice(0, 10)) return null;
  return date;
};

export function expectedArrival(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (Object.keys(value).some((k) => !["objectRef", "dueAt", "graceSeconds", "stopAt"].includes(k))) return null;
  const { objectRef, dueAt, graceSeconds = 0, stopAt } = value as Record<string, unknown>;
  const due = timestamp(dueAt),
    stop = timestamp(stopAt);
  if (
    typeof objectRef !== "string" ||
    !objectRef.trim() ||
    objectRef.length > 120 ||
    /[\u0000-\u001f]/.test(objectRef) ||
    !due ||
    !stop ||
    typeof graceSeconds !== "number" ||
    !Number.isSafeInteger(graceSeconds) ||
    graceSeconds < 0 ||
    graceSeconds > 86400
  )
    return null;
  const deadline = new Date(due.getTime() + graceSeconds * 1000);
  if (stop <= deadline) return null;
  return { objectRef, due, graceSeconds, deadline, stop };
}

type Schedule = NonNullable<ReturnType<typeof expectedArrival>>;
type Snapshot = {
  startedAt: Date;
  asOf: Date | null;
  complete: boolean;
  records: SourceEventRecord[];
  pages: number;
  error: string | null;
};
export function inspectArrival(when: Schedule, read: Snapshot) {
  if (read.startedAt >= when.stop) return "EXPIRED";
  const matches = read.records.filter((row) => row.objectRef === when.objectRef);
  // One trustworthy match proves receipt even when another page is unavailable.
  // Only a complete read can prove absence. Duplicates cannot date the receipt.
  if (!read.asOf || read.asOf >= when.stop || matches.length > 1) {
    return read.startedAt < when.deadline ? "WAITING" : "UNKNOWN";
  }
  const item = matches[0];
  if (item) {
    const at = normalizeSourceTime(item.happenedAt);
    if (at && at > read.asOf) return "UNKNOWN";
    if (!at) return "PRESENT";
    return at > when.deadline ? "LATE" : "ON_TIME";
  }
  if (read.startedAt < when.deadline) return "WAITING";
  return !read.complete || read.asOf < when.deadline ? "UNKNOWN" : "MISSING";
}

type BoundRule = { id: string; name: string; definition: Record<string, unknown>; severity: string; policy: unknown };
/** Capture the active version before GET and recheck it at commit, including pause and expiry. */
export async function arrivalRules(tx: StoreTransaction, version: string, source: string, captured?: string[]) {
  if (captured && !captured.length) return [];
  const rows = await tx.query<BoundRule>(
    `SELECT v.id, r.name, v.definition, v.severity, v.notification_policy AS policy
       FROM rules r JOIN rule_versions v ON r.organization_id=v.organization_id AND r.project_id=v.project_id
         AND r.id=v.rule_id AND r.running_version=v.version
      WHERE r.organization_id=$1 AND r.project_id=$2 AND r.status='ACTIVE' AND r.running_collector_version_id=$3
        AND v.review_status='APPROVED' AND v.definition ? 'expectedArrival' AND v.definition->>'capabilityId'=$4
        AND ($5::uuid[] IS NULL OR v.id=ANY($5)) ORDER BY r.id FOR SHARE OF r,v`,
    [tx.scope.organizationId, tx.scope.projectId, version, source, captured ?? null],
  );
  return rows.rows;
}

export async function checkExpectedArrivals(
  tx: StoreTransaction,
  version: string,
  source: string,
  captured: string[],
  read: Snapshot,
) {
  const scope = [tx.scope.organizationId, tx.scope.projectId];
  const checks: { version: string; status: string; event?: string }[] = [];
  for (const rule of await arrivalRules(tx, version, source, captured)) {
    const plan = expectedArrival(rule.definition.expectedArrival);
    if (!plan) {
      checks.push({ version: rule.id, status: "INVALID" });
      continue;
    }
    const result = new Date() >= plan.stop ? "EXPIRED" : inspectArrival(plan, read);
    const key = "arrival:" + rule.id;
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [key]);
    const prior = (
      await tx.query<{ id: string; outcome: string; ticket: string | null }>(
        `SELECT e.id,v.outcome,v.ticket_id AS ticket FROM monitor_events e JOIN verdicts v ON v.organization_id=e.organization_id
        AND v.project_id=e.project_id AND v.event_id=e.id WHERE e.organization_id=$1 AND e.project_id=$2
        AND e.event_key=$3 AND e.rule_version_id=$4 ORDER BY v.created_at DESC LIMIT 1`,
        [...scope, key, rule.id],
      )
    ).rows[0];
    if (prior?.outcome === "PASS") {
      checks.push({ version: rule.id, status: "RECEIVED", event: prior.id });
      continue;
    }
    checks.push({ version: rule.id, status: result, ...(prior ? { event: prior.id } : {}) });
    if (result === "WAITING" || result === "EXPIRED") continue;
    const outcome = result === "UNKNOWN" ? "UNKNOWN" : result === "MISSING" ? "RISK" : "PASS";
    // Replaying absence adds no new notification. A later outage cannot erase a proven absence.
    if (prior && (prior.outcome === outcome || outcome === "UNKNOWN")) continue;
    const finding =
      result === "UNKNOWN"
        ? "没有覆盖约定时点的完整可信快照，暂时无法核实。"
        : result === "MISSING"
          ? "已过约定时间和宽限，本次查全后未见约定记录。"
          : result === "LATE"
            ? "来源时间显示超过宽限后补到，目前已收到。"
            : result === "ON_TIME"
              ? "来源记录显示在约定时间和宽限内收到。"
              : "本次已看到记录，来源未提供可信的到达时间。";
    const reason = outcome === "PASS" && !read.complete ? finding + "本轮未查全，其他记录仍需核实。" : finding;
    const title = (rule.name + " · " + plan.objectRef + " · " + reason).slice(0, 290);
    const event = await createMonitorEvent(tx, {
      eventKey: key,
      ruleVersionId: rule.id,
      collectorVersionId: version,
      title,
      severity: rule.severity,
      objectType: String(rule.definition.objectType),
      objectRef: plan.objectRef,
    });
    const id = String(event.event.id);
    checks[checks.length - 1]!.event = id;
    let ticket = prior?.ticket ?? null;
    if (!ticket && (outcome !== "PASS" || result === "LATE")) {
      ticket = String((await createTicket(tx, { eventId: id, title, severity: rule.severity })).ticket.id);
    }
    const verdict = await createVerdict(tx, {
      eventId: id,
      ticketId: ticket,
      ruleVersionId: rule.id,
      outcome,
      reason,
      modelId: "expected-arrival",
      modelVersion: "1",
    });
    const evidence = await createEvidence(tx, {
      eventId: id,
      ticketId: ticket,
      verdictId: String(verdict.id),
      sourceId: source,
      capturedAt: read.startedAt,
      authorizationRef: "collector-version:" + version,
      content: {
        summary: reason,
        expected: rule.definition.expectedArrival,
        asOf: read.asOf?.toISOString() ?? null,
        checkedAt: read.startedAt.toISOString(),
        pages: read.pages,
        count: read.records.length,
        complete: read.complete,
        error: read.error,
        result,
        arrivedAt: read.records.find((row) => row.objectRef === plan.objectRef)?.happenedAt ?? null,
      },
    });
    await tx.query(
      "UPDATE verdicts SET evidence_ids=ARRAY[$4::uuid] WHERE organization_id=$1 AND project_id=$2 AND id=$3",
      [...scope, verdict.id, evidence.id],
    );
    if (prior || outcome === "PASS") {
      await tx.query(
        `UPDATE monitor_events SET title=$4,status=CASE WHEN $5 THEN 'RESOLVED' ELSE status END,updated_at=now(),version=version+1
        WHERE organization_id=$1 AND project_id=$2 AND id=$3`,
        [...scope, id, title, outcome === "PASS"],
      );
      if (ticket && outcome === "PASS")
        await tx.query(
          `UPDATE tickets SET status='RESOLVED',resolved_at=now(),silenced_until=NULL,
        silenced_from_status=NULL,silenced_from_event_status=NULL,title=$4,updated_at=now(),version=version+1
        WHERE organization_id=$1 AND project_id=$2 AND id=$3 AND status NOT IN ('CLOSED','RESOLVED')`,
          [...scope, ticket, title],
        );
      else if (ticket)
        await tx.query(
          "UPDATE tickets SET title=$4,updated_at=now(),version=version+1 WHERE organization_id=$1 AND project_id=$2 AND id=$3",
          [...scope, ticket, title],
        );
    }
    const recovery = outcome === "PASS" && !!prior;
    if (ticket && (!recovery || recoveryNotificationEnabled(rule.policy))) {
      await enqueueInAppNotification(tx, {
        ticketId: ticket,
        notificationKey: "event:" + id + ":arrival:" + result,
        summary: {
          summary: title,
          outcome,
          reason,
          evidenceAt: read.startedAt.toISOString(),
          ...(recovery ? { notificationKind: "RECOVERY" } : {}),
        },
      });
    }
  }
  return checks;
}
