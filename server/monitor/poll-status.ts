// Shared by the scheduler, coverage, monitor list and service status. No store dependencies.
export const CADENCE = "monitor.cadence_seconds:";
export const CADENCE_MIN = 10, CADENCE_MAX = 86_400;

export function effectiveCollectorCadence(versionCadence: number, override: unknown): number {
  const n = Number(override);
  return Number.isSafeInteger(n) && n >= CADENCE_MIN && n <= CADENCE_MAX ? n : Math.max(CADENCE_MIN, Math.min(CADENCE_MAX, versionCadence || 60));
}

/** A poll later than this is a gap: the source was not read in between. */
export function gapThresholdMs(cadenceSeconds: number): number {
  const cadence = Math.max(10, Math.min(86_400, cadenceSeconds || 60));
  return Math.max(2 * cadence, cadence + 60) * 1_000;
}

/** Both the monitor list and service status use the same poll deadline. */
export function pollOverdue(now: Date, checking: boolean, next: Date | null, resuming: boolean, checked: Date | null, seconds: number) {
  return !checking && (!next || now.getTime() - next.getTime() > 60_000 ||
    (!resuming && !!checked && now.getTime() - checked.getTime() > gapThresholdMs(seconds)));
}

// A cadence revision keeps its history. A change of GitHub target begins
// a new observation window, even if the monitor later returns to that ref.
export function pollWindowStart(id: "$3::text::uuid" | "c.id") {
  return `COALESCE((
  SELECT max(cv.created_at) FROM collector_versions cv JOIN collector_versions prev
    ON prev.organization_id=cv.organization_id AND prev.project_id=cv.project_id
      AND prev.collector_id=cv.collector_id AND prev.version=cv.version-1
  WHERE cv.organization_id=$1 AND cv.project_id=$2 AND cv.collector_id=${id}
    AND cv.review_status='APPROVED' AND cv.definition->>'origin'='github-head'
    AND cv.definition->>'capabilityId' IS DISTINCT FROM prev.definition->>'capabilityId'
),'-infinity'::timestamptz)`;
}

/**
 * The user paused every request that uses this collector. Shared collectors keep
 * running while any request still wants them; a collector no strategy names is not affected.
 */
export function pausedByRequestsSql(id: "$3" | "c.id") {
  return `(SELECT count(*) > 0 AND count(*) FILTER (WHERE s.status='ACTIVE') = 0
    AND NOT EXISTS (
      SELECT 1 FROM rules r JOIN collector_versions cv ON cv.organization_id=r.organization_id
        AND cv.project_id=r.project_id AND cv.id=r.running_collector_version_id
       WHERE r.organization_id=$1 AND r.project_id=$2 AND cv.collector_id=${id} AND r.status='ACTIVE'
         AND NOT EXISTS (SELECT 1 FROM monitor_strategies x WHERE x.organization_id=$1 AND x.project_id=$2
                          AND x.collector_id=${id} AND x.rule_id=r.id))
    FROM monitor_strategies s WHERE s.organization_id=$1 AND s.project_id=$2 AND s.collector_id=${id})`;
}
