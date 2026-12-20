import { randomUUID } from "node:crypto";

import { storedSourceProfile } from "./source-profile.ts";
import { enqueueJob } from "./store/repositories.ts";
import type { StoreTransaction } from "./store/types.ts";

// PA-13: which time spans a collector really read. Fixed rules only, no model.

export { normalizeSourceTime } from "./adapters/source/contract.ts";

/**
 * Line E (R4 review P1-4): one poll chain per collector. Every poll that is
 * scheduled (the next poll, a resume, a combination switch or a rollback)
 * goes through here: under a per-collector transaction lock, a poll of the
 * same version already queued is reused (moved up when this one is due
 * sooner) instead of starting a second chain. A queued poll of another version
 * is left alone: it skips itself when it runs and ends its chain.
 */
export async function scheduleCollectorPoll(tx: StoreTransaction, input: {
  collectorId: string; collectorVersion: number; dedupeKey: string; availableAt?: Date; payload?: Record<string, unknown>;
  /** The poll that is scheduling its successor; it is never the "other" chain. */
  excludeJobId?: string;
}): Promise<"queued" | "reused"> {
  const scope = [tx.scope.organizationId, tx.scope.projectId];
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
    [`collector.poll:${scope.join(":")}:${input.collectorId}`]);
  const at = input.availableAt ?? new Date();
  const queued = await tx.query<{ id: string; availableAt: Date }>(
    `SELECT id, available_at AS "availableAt" FROM jobs
      WHERE organization_id = $1 AND project_id = $2 AND kind = 'collector.poll' AND aggregate_id = $3
        AND status = 'QUEUED' AND payload->>'collectorVersion' = $4 AND id IS DISTINCT FROM $5::uuid
      ORDER BY available_at, id LIMIT 1 FOR UPDATE`,
    [...scope, input.collectorId, String(input.collectorVersion), input.excludeJobId ?? null],
  );
  const existing = queued.rows[0];
  if (existing) {
    if (at < new Date(existing.availableAt)) {
      await tx.query(`UPDATE jobs SET available_at = $4, updated_at = now() WHERE organization_id = $1 AND project_id = $2 AND id = $3`,
        [...scope, existing.id, at]);
    }
    return "reused";
  }
  await enqueueJob(tx, {
    id: randomUUID(), kind: "collector.poll", aggregateType: "collector", aggregateId: input.collectorId,
    dedupeKey: input.dedupeKey, priority: 1, availableAt: at,
    payload: { collectorId: input.collectorId, collectorVersion: input.collectorVersion, ...input.payload },
  });
  return "queued";
}

/** A poll later than this is a gap: the source was not read in between. */
export function gapThresholdMs(cadenceSeconds: number): number {
  const cadence = Math.max(10, Math.min(86_400, cadenceSeconds || 60));
  return Math.max(2 * cadence, cadence + 60) * 1_000;
}

export interface CoverageGapRow {
  id: string;
  gapStart: Date;
  gapEnd: Date;
  cause: "OFFLINE" | "SOURCE_ERROR";
  status: "BACKFILLING" | "BACKFILLED" | "MISSING";
  reason: string;
  backfilledEvents: number;
  resolvedAt: Date | null;
}

const GAP_COLUMNS = `id, gap_start AS "gapStart", gap_end AS "gapEnd", cause, status, reason,
  backfilled_events AS "backfilledEvents", resolved_at AS "resolvedAt"`;

// A cadence revision keeps its history. A change of GitHub target begins
// a new observation window, even if the monitor later returns to that ref.
export const currentPollWindow = `occurred_at >= COALESCE((
  SELECT max(cv.created_at) FROM collector_versions cv JOIN collector_versions prev
    ON prev.organization_id=cv.organization_id AND prev.project_id=cv.project_id
      AND prev.collector_id=cv.collector_id AND prev.version=cv.version-1
  WHERE cv.organization_id=$1 AND cv.project_id=$2 AND cv.collector_id=$3::text::uuid
    AND cv.review_status='APPROVED' AND cv.definition->>'origin'='github-head'
    AND cv.definition->>'capabilityId' IS DISTINCT FROM prev.definition->>'capabilityId'
),'-infinity'::timestamptz)`;

async function lastPoll(tx: StoreTransaction, collectorId: string, outcome: "SUCCEEDED" | null) {
  const result = await tx.query<{ at: Date; outcome: string; error: string | null }>(
    `SELECT occurred_at AS at, outcome, details->>'error' AS error FROM audit_log
      WHERE organization_id = $1 AND project_id = $2 AND object_id = $3 AND action = 'collector.poll'
        AND ${currentPollWindow} AND outcome IN ('SUCCEEDED', 'FAILED') AND ($4::text IS NULL OR outcome = $4)
      ORDER BY occurred_at DESC, id DESC LIMIT 1`,
    [tx.scope.organizationId, tx.scope.projectId, collectorId, outcome],
  );
  return result.rows[0] ?? null;
}

/**
 * The user paused every request that uses this collector. Shared collectors keep
 * running while any request still wants them; a collector no strategy names is not affected.
 */
export async function pollPausedByUser(tx: StoreTransaction, collectorId: string): Promise<boolean> {
  // Retest G1 P1-12: a reused collector also feeds monitors no strategy names (made on the 监控 page). Pausing or
  // cancelling the requests that reused it used to stop those too, silently; they keep it running.
  const result = await tx.query<{ total: number; active: number; other: boolean }>(
    `SELECT count(*)::integer AS total, count(*) FILTER (WHERE s.status = 'ACTIVE')::integer AS active,
            EXISTS (SELECT 1 FROM rules r JOIN collector_versions cv ON cv.organization_id = r.organization_id
                      AND cv.project_id = r.project_id AND cv.id = r.running_collector_version_id
                     WHERE r.organization_id = $1 AND r.project_id = $2 AND cv.collector_id = $3 AND r.status = 'ACTIVE'
                       AND NOT EXISTS (SELECT 1 FROM monitor_strategies x WHERE x.organization_id = $1 AND x.project_id = $2
                                         AND x.collector_id = $3 AND x.rule_id = r.id)) AS other
       FROM monitor_strategies s
      WHERE s.organization_id = $1 AND s.project_id = $2 AND s.collector_id = $3`,
    [tx.scope.organizationId, tx.scope.projectId, collectorId],
  );
  const row = result.rows[0];
  return Boolean(row && row.total > 0 && row.active === 0 && !row.other);
}

/**
 * Called before a poll reads pages. Records [last success, now) when the
 * collector was not read for longer than its cadence allows (sleep, shutdown,
 * source errors). Backfill is claimed only when the source declares an
 * incremental query whose history still covers the start of the gap.
 * shortcut: only polled collectors get gaps; a push-only source has no poll to
 * notice its silence. Upgrade when push sources get a heartbeat or probe.
 */
export async function openCoverageGap(tx: StoreTransaction, input: {
  collectorId: string;
  capabilityId: string;
  cadenceSeconds: number;
  sourceProfile: unknown;
  now: Date;
}): Promise<{ id: string; backfill: boolean } | null> {
  const success = await lastPoll(tx, input.collectorId, "SUCCEEDED");
  if (!success) return null;
  const start = new Date(success.at);

  const failures = await tx.query<{ count: number }>(
    `SELECT count(*)::integer AS count FROM audit_log
      WHERE organization_id = $1 AND project_id = $2 AND object_id = $3 AND action = 'collector.poll'
        AND outcome = 'FAILED' AND occurred_at > $4`,
    [tx.scope.organizationId, tx.scope.projectId, input.collectorId, start],
  );
  const cause = (failures.rows[0]?.count ?? 0) > 0 ? "SOURCE_ERROR" : "OFFLINE";
  if (cause !== "SOURCE_ERROR" && input.now.getTime() - start.getTime() <= gapThresholdMs(input.cadenceSeconds)) return null;
  const profile = storedSourceProfile(input.sourceProfile);
  const spanSeconds = (input.now.getTime() - start.getTime()) / 1_000;
  const backfill = Boolean(profile?.incrementalQuery && profile.historyRetentionSeconds !== null
    && profile.historyRetentionSeconds >= spanSeconds);
  const reason = backfill
    // Design wording: the page never says 「事件」; a record from the source is a 来源异常 / 来源记录.
    ? "按游标补查这段时间的记录，按来源异常编号去重，只补报一次。"
    : !profile ? "来源未声明历史保留，不能证明这段时间已补齐。"
      : !profile.incrementalQuery ? "来源不能回查，这段时间的异常可能缺失。"
        : "来源历史保留不足以覆盖这段时间，异常可能缺失。";
  const result = await tx.query<{ id: string; status: string }>(
    `INSERT INTO collector_coverage_gaps
       (id, organization_id, project_id, collector_id, capability_id, gap_start, gap_end, cause, status, reason, resolved_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, CASE WHEN $9 = 'MISSING' THEN now() END)
     ON CONFLICT (organization_id, project_id, collector_id, gap_start) DO UPDATE SET
       gap_end = GREATEST(collector_coverage_gaps.gap_end, EXCLUDED.gap_end),
       cause = CASE WHEN EXCLUDED.cause = 'SOURCE_ERROR' THEN 'SOURCE_ERROR' ELSE collector_coverage_gaps.cause END
     RETURNING id, status`,
    [randomUUID(), tx.scope.organizationId, tx.scope.projectId, input.collectorId, input.capabilityId,
      start, input.now, cause, backfill ? "BACKFILLING" : "MISSING", reason],
  );
  const row = result.rows[0]!;
  return { id: row.id, backfill: row.status === "BACKFILLING" };
}

/** After the poll: a backfilling gap is closed only by a poll that read to the end. */
export async function closeCoverageGap(tx: StoreTransaction, gapId: string, input: { succeeded: boolean; emitted: number }): Promise<void> {
  if (!input.succeeded) return;
  await tx.query(
    `UPDATE collector_coverage_gaps
        SET status = 'BACKFILLED', backfilled_events = backfilled_events + $4, resolved_at = now()
      WHERE organization_id = $1 AND project_id = $2 AND id = $3 AND status = 'BACKFILLING'`,
    [tx.scope.organizationId, tx.scope.projectId, gapId, Math.max(0, input.emitted)],
  );
}

export interface CollectorCoverage {
  collectorId: string;
  /** OK only when the latest read succeeded recently; an older success never counts. */
  current: "OK" | "UNKNOWN" | "PAUSED" | "NOT_RUNNING";
  reason: string;
  lastTrustedAt: string | null;
  lastAttemptAt: string | null;
  lastAttemptOutcome: "SUCCEEDED" | "FAILED" | null;
  gaps: Array<Omit<CoverageGapRow, "gapStart" | "gapEnd" | "resolvedAt"> & { gapStart: string; gapEnd: string; resolvedAt: string | null }>;
}

export async function collectorCoverage(tx: StoreTransaction, collectorId: string, now = new Date()): Promise<CollectorCoverage | null> {
  const collector = await tx.query<{ status: string; cadenceSeconds: number | null }>(
    `SELECT c.status, v.cadence_seconds AS "cadenceSeconds" FROM collectors c
       LEFT JOIN collector_versions v ON v.organization_id = c.organization_id AND v.project_id = c.project_id
        AND v.collector_id = c.id AND v.version = c.running_version
      WHERE c.organization_id = $1 AND c.project_id = $2 AND c.id = $3`,
    [tx.scope.organizationId, tx.scope.projectId, collectorId],
  );
  const row = collector.rows[0];
  if (!row) return null;
  const [success, latest, gaps, paused] = [
    await lastPoll(tx, collectorId, "SUCCEEDED"),
    await lastPoll(tx, collectorId, null),
    await tx.query<CoverageGapRow>(
      `SELECT ${GAP_COLUMNS} FROM collector_coverage_gaps
        WHERE organization_id = $1 AND project_id = $2 AND collector_id = $3
        ORDER BY gap_start DESC LIMIT 50`,
      [tx.scope.organizationId, tx.scope.projectId, collectorId],
    ),
    await pollPausedByUser(tx, collectorId),
  ];
  let current: CollectorCoverage["current"];
  let reason: string;
  if (row.status === "PAUSED" || paused) {
    current = "PAUSED";
    reason = "用户已暂停，重启后也不会自动恢复。";
  } else if (row.status !== "ACTIVE") {
    current = "NOT_RUNNING";
    reason = "采集器未启用。";
  } else if (!latest) {
    current = "UNKNOWN";
    reason = "还没有读取记录。";
  } else if (latest.outcome !== "SUCCEEDED") {
    current = "UNKNOWN";
    reason = latest.error?.startsWith("SOURCE_RECORD_INVALID: 未查全：")
      ? latest.error.slice("SOURCE_RECORD_INVALID: ".length, 250) : "最近一次读取失败，更早的成功不能说明现在正常。";
  } else if (now.getTime() - new Date(latest.at).getTime() > gapThresholdMs(row.cadenceSeconds ?? 60)) {
    current = "UNKNOWN";
    reason = "超过预期时间没有读取，现状未知。";
  } else {
    current = "OK";
    reason = "最近一次读取成功。";
  }
  const iso = (value: Date | null) => value ? new Date(value).toISOString() : null;
  return {
    collectorId,
    current,
    reason,
    lastTrustedAt: iso(success?.at ?? null),
    lastAttemptAt: iso(latest?.at ?? null),
    lastAttemptOutcome: latest ? latest.outcome as "SUCCEEDED" | "FAILED" : null,
    gaps: gaps.rows.map((gap) => ({ ...gap, gapStart: iso(gap.gapStart)!, gapEnd: iso(gap.gapEnd)!, resolvedAt: iso(gap.resolvedAt) })),
  };
}
