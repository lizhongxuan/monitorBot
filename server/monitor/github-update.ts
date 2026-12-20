import { isDeepStrictEqual } from "node:util";
import type { CommitUpdate } from "../../web/monitor/src/reminder-contract.ts";
import type { StoreTransaction } from "./store/types.ts";
import { HEAD_OBJECT, headChecks, validBranch, validRepository, validSha } from "./github-head.ts";

// Decorate only the standard branch-change notification with its own immutable
// evidence. Never deduce a notification's meaning from prose or the current HEAD.
export async function githubUpdates(tx: StoreTransaction, visible: readonly string[]) {
  const updates = new Map<string, CommitUpdate>();
  if (!visible.length) return updates;
  const { organizationId, projectId } = tx.scope;
  const { rows } = await tx.query<{
    id: string; repository: string; branch: string | null; sha: string | null; checks: unknown;
    summary: { summary?: string; reason?: string; evidenceAt?: string }; received_at: Date;
  }>(`SELECT n.id,n.summary,rv.definition->'checks' AS checks,s.received_at,
         s.payload->>'repository' AS repository,s.payload->>'branch' AS branch,s.payload->>'sha' AS sha
       FROM notifications n
       JOIN tickets t ON t.organization_id=n.organization_id AND t.project_id=n.project_id AND t.id=n.ticket_id
       JOIN monitor_events e ON e.organization_id=t.organization_id AND e.project_id=t.project_id AND e.id=t.event_id
       JOIN rule_versions rv ON rv.organization_id=e.organization_id AND rv.project_id=e.project_id AND rv.id=e.rule_version_id
       JOIN source_events s ON s.organization_id=e.organization_id AND s.project_id=e.project_id AND s.id=e.source_event_id
       WHERE n.organization_id=$1 AND n.project_id=$2 AND n.id=ANY($3::uuid[]) AND e.object_type=$4
         AND n.channel='in-app' AND n.kind='RISK_ALERT' AND n.summary->>'outcome'='RISK'
         AND n.notification_key='event:'||e.id::text||':initial' AND s.payload#>'{transition,hasPrevious}'='true'::jsonb`,
    [organizationId, projectId, visible, HEAD_OBJECT]);
  for (const {id, repository, branch, sha, checks, summary, received_at} of rows) {
    if (!validRepository(repository) || (branch !== null && !validBranch(branch)) || !sha || !validSha(sha)) continue;
    const expected = headChecks(repository, branch ?? undefined);
    if (isDeepStrictEqual(checks, expected) && summary.evidenceAt === received_at.toISOString() &&
        summary.reason === expected[0]!.reason && summary.summary === summary.reason) {
      updates.set(id, { repository, branch, sha });
    }
  }
  return updates;
}
