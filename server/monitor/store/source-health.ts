import { effectiveCollectorCadence, CADENCE, pollOverdue, pollWindowStart, pausedByRequestsSql } from "../poll-status.ts";
import { sourceDelivery } from "../source-profile.ts";
import type { StoreTransaction } from "./types.ts";

export function latestCollectorPollSql(user: "$3" | "$6") {
  return `
  SELECT DISTINCT ON (a.object_id) a.object_id,a.outcome,a.occurred_at,a.details->>'errorCode' AS reason
    FROM audit_log a LEFT JOIN collectors c
      ON c.organization_id=a.organization_id AND c.project_id=a.project_id AND c.id::text=a.object_id
   WHERE a.organization_id=$1 AND a.project_id=$2 AND a.action='collector.poll'
     AND a.outcome IN ('SUCCEEDED','FAILED')
     AND (c.id IS NULL OR c.status NOT IN ('PAUSED','RETIRED'))
     AND (c.owner_user_id IS NULL OR c.owner_user_id=${user})
     AND NOT ${pausedByRequestsSql("c.id")}
     AND a.occurred_at >= ${pollWindowStart("c.id")}
   ORDER BY a.object_id,a.occurred_at DESC,a.id DESC`;
}

type Row = {
  id: string; name: string; sourceRef: string; sourceProfile: unknown; refresh: number | null;
  collector: string | null; state: string | null; cadence: number | null; override: unknown;
  checked: Date | null; changed: Date | null; next: Date | null; checking: boolean; resumed: boolean;
  error: string | null; now: Date;
};

function classify(r: Row) {
  const mode = sourceDelivery({ ...r, status: "ACTIVE", sourceType: "DATA_SOURCE" }).mode;
  const poll = !!r.collector && (mode === "POLL" || !!r.checked || !!r.checking || !!r.next || !!r.error);
  const interval = poll ? effectiveCollectorCadence(r.cadence ?? 60, r.override) : r.refresh;
  const last = poll ? r.checked : r.changed;
  const late = poll
    ? pollOverdue(r.now, r.checking, r.next, r.resumed, r.checked, interval!)
    : !!last && !!interval && last.getTime() < r.now.getTime() - interval * 1000;
  const state: "paused" | "late" | "unknown" | "fresh" = r.state === "PAUSED" ? "paused" : late ? "late"
    : !last || !interval || (poll && r.resumed) ? "unknown" : "fresh";
  return {
    name: r.name, collectorId: r.collector, state, poll, lastAt: last, nextAt: state === "paused" ? null : r.next,
    checking: !!r.checking, failed: !!r.error, invalid: r.error === "SOURCE_CREDENTIAL_INVALID",
  };
}

// One observation per live binding. Switching a branch leaves the old
// capability in the catalogue, but no longer promises to check it. Unbound
// push sources still use their own freshness contract and receipt timestamp.
export async function sourceHealth(tx: StoreTransaction) {
  const { organizationId, projectId, userId } = tx.scope;
  const { rows } = await tx.query<Row>(`
    WITH bindings AS (
      SELECT v.definition->>'capabilityId' AS source, c.id, c.updated_at,
             CASE WHEN c.status='ACTIVE' AND ${pausedByRequestsSql("c.id")} THEN 'PAUSED' ELSE c.status END AS status,
             c.running_version, v.version, v.cadence_seconds, c.owner_user_id
        FROM collector_versions v JOIN collectors c ON c.organization_id=v.organization_id
          AND c.project_id=v.project_id AND c.id=v.collector_id
       WHERE v.organization_id=$1 AND v.project_id=$2 AND v.definition ? 'capabilityId'
    )
    SELECT cap.id,cap.name,cap.source_ref AS "sourceRef",cap.source_profile AS "sourceProfile",
      cap.refresh_seconds AS refresh,b.id AS collector,b.status AS state,b.cadence_seconds AS cadence,
      settings.value AS override,p.last_success_at AS checked, p.last_error_code AS error,
      (p.last_success_at<b.updated_at) AS resumed, j.next, j.checking, now() AS now,
      (SELECT max(e.received_at) FROM source_events e WHERE e.organization_id=$1 AND e.project_id=$2
        AND e.source_id=cap.id::text) AS changed
    FROM capabilities cap
    LEFT JOIN bindings b ON b.source=cap.id::text AND b.version=b.running_version AND b.status IN ('ACTIVE','PAUSED')
    LEFT JOIN monitor_settings settings ON settings.organization_id=$1 AND settings.project_id=$2
      AND settings.user_id=$3 AND settings.key=$4||b.id::text
    LEFT JOIN LATERAL (
      SELECT max(last_success_at) OVER () AS last_success_at,
             CASE WHEN collector_version=b.version THEN last_error_code END AS last_error_code
        FROM collector_poll_cursors
      WHERE organization_id=$1 AND project_id=$2 AND collector_id=b.id AND collector_version<=b.version
        AND capability_id=cap.id AND NOT EXISTS (
          SELECT 1 FROM bindings prior WHERE prior.id=b.id AND prior.version BETWEEN collector_version AND b.version
            AND prior.source IS DISTINCT FROM b.source)
      ORDER BY collector_version DESC, updated_at DESC LIMIT 1
    ) p ON true
    LEFT JOIN LATERAL (
      SELECT min(available_at) FILTER (WHERE status='QUEUED') AS next,
        bool_or(status='RUNNING' AND lease_until>now()) AS checking FROM jobs
      WHERE organization_id=$1 AND project_id=$2 AND kind='collector.poll' AND aggregate_id=b.id
        AND status IN ('QUEUED','RUNNING') AND payload->>'collectorVersion'=b.version::text
    ) j ON true
    WHERE cap.organization_id=$1 AND cap.project_id=$2 AND cap.source_type='DATA_SOURCE' AND cap.status='ACTIVE'
      AND (cap.owner_user_id IS NULL OR cap.owner_user_id=$3) AND (b.owner_user_id IS NULL OR b.owner_user_id=$3)
      AND (cap.source_ref NOT LIKE 'plugin://%' OR cap.created_by=$3)
      AND (b.id IS NOT NULL OR NOT EXISTS (SELECT 1 FROM bindings old WHERE old.source=cap.id::text))
    ORDER BY cap.name,cap.id,b.id`, [organizationId, projectId, userId, CADENCE]);
  const checks = rows.map(classify);
  // Multiple monitors can share one source. Count it once at its worst active state.
  const rank = { fresh: 1, unknown: 2, late: 3 };
  const sources = new Map<string, number>();
  checks.forEach(({ state }, i) => {
    if (state === "paused") return;
    const key = rows[i]!.id;
    sources.set(key, Math.max(sources.get(key) ?? 0, rank[state]));
  });
  const states = [...sources.values()];
  return {
    activeDataSources: states.length,
    freshDataSources: states.filter(s => s === rank.fresh).length,
    staleDataSources: states.filter(s => s === rank.late).length,
    unknownFreshnessDataSources: states.filter(s => s === rank.unknown).length,
    sourceChecks: checks,
  };
}
