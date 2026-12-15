import type { MonitorDatabase } from "../monitor/store/database.ts";
import type { StoreScope, StoreTransaction } from "../monitor/store/types.ts";
import { markLegacySessions } from "./legacy-sessions.ts";
import { registerStartupCheck } from "./startup-check.ts";

/**
 * PA-18 (R5 line S): move the work from before the personal assistant in,
 * read-only, without growing any right. Migration 045 adds the columns; this
 * fills them, and is safe to run on every start of every entry point (npm
 * start and npm run worker through initializeLocal, the launcher through
 * upgrade): each step only sets legacy_at where it is NULL, never deletes and
 * never changes a status, an approval, a recipient or a grant.
 *
 * - Sessions: markLegacySessions (027's rule for chats from before the main session).
 * - Old tasks (monitor_goal_runs, 020): a goal run whose chat is a legacy chat.
 *   It is listed read-only with that chat in the sub-session list (the chat is
 *   kind='sub'), and 045 freezes the row, so the old assistant is never
 *   refreshed, stopped or driven again.
 * - Old monitors (monitor_requests, rules, collectors): created before the main
 *   session, or every one while there is no main session yet (nothing of the
 *   personal assistant exists then). Only labelled "旧监控": they keep running
 *   as they are, are not re-approved, keep their recipients, and get no
 *   monitor_task_monitors link.
 */
export interface LegacyWorkResult {
  sessions: { marked: number; legacy: number };
  goalRuns: { marked: number; legacy: number };
  monitors: Record<"requests" | "rules" | "collectors", { marked: number; legacy: number }>;
}

const MONITOR_TABLES = { requests: "monitor_requests", rules: "rules", collectors: "collectors" } as const;

export async function migrateLegacyWork(tx: StoreTransaction): Promise<LegacyWorkResult> {
  const { organizationId: org, projectId: project, userId: user } = tx.scope;
  const sessions = await markLegacySessions(tx);
  const goals = await tx.query(
    `UPDATE monitor_goal_runs g SET legacy_at=clock_timestamp()
       FROM monitor_chats c
      WHERE g.organization_id=$1 AND g.project_id=$2 AND g.user_id=$3 AND g.legacy_at IS NULL
        AND c.organization_id=g.organization_id AND c.project_id=g.project_id AND c.user_id=g.user_id
        AND c.id=g.chat_id AND c.legacy_at IS NOT NULL`, [org, project, user]);
  const goalTotal = await tx.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM monitor_goal_runs
      WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND legacy_at IS NOT NULL`, [org, project, user]);
  // R6 P2-8: "before the personal assistant" is before the main session or before the upgrade that
  // brought 045, whichever is earlier. Without a main session it used to be "always", so a monitor
  // made on the 监控 page before the first visit to the main session was labelled 旧监控 at the next start.
  const cutoff = `least(coalesce((SELECT m.created_at FROM monitor_chats m WHERE m.organization_id=$1 AND m.project_id=$2
      AND m.user_id=$3 AND m.kind='main'), 'infinity'::timestamptz),
    coalesce((SELECT s.applied_at FROM schema_migrations s WHERE s.version='045_legacy_work.sql'), 'infinity'::timestamptz))`;
  const monitors = {} as LegacyWorkResult["monitors"];
  for (const [key, table] of Object.entries(MONITOR_TABLES) as [keyof typeof MONITOR_TABLES, string][]) {
    // Only legacy_at is written; status, versions and recipients are left as they are.
    const marked = await tx.query(
      `UPDATE ${table} SET legacy_at=clock_timestamp()
        WHERE organization_id=$1 AND project_id=$2 AND legacy_at IS NULL AND created_at < ${cutoff}`, [org, project, user]);
    const total = await tx.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM ${table} WHERE organization_id=$1 AND project_id=$2 AND legacy_at IS NOT NULL`, [org, project]);
    monitors[key] = { marked: marked.rowCount ?? 0, legacy: total.rows[0]!.n };
  }
  return { sessions, goalRuns: { marked: goals.rowCount ?? 0, legacy: goalTotal.rows[0]!.n }, monitors };
}

let lastRun: { at: string; result: LegacyWorkResult } | { at: string; error: string } | undefined;

/** Run migrateLegacyWork for the local member; remembered for the "legacy" start-up check. */
export async function runLegacyWork(database: MonitorDatabase, scope: StoreScope): Promise<LegacyWorkResult> {
  try {
    const result = await database.transaction(scope, migrateLegacyWork);
    lastRun = { at: new Date().toISOString(), result };
    return result;
  } catch (error) {
    lastRun = { at: new Date().toISOString(), error: error instanceof Error ? error.message.slice(0, 200) : "unknown" };
    throw error;
  }
}

/** Totals now in the database, without changing anything. */
export async function legacyWorkTotals(tx: StoreTransaction) {
  const row = (await tx.query<{ sessions: number; goals: number; requests: number; rules: number; collectors: number }>(
    `SELECT (SELECT count(*)::int FROM monitor_chats WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND legacy_at IS NOT NULL) AS sessions,
            (SELECT count(*)::int FROM monitor_goal_runs WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND legacy_at IS NOT NULL) AS goals,
            (SELECT count(*)::int FROM monitor_requests WHERE organization_id=$1 AND project_id=$2 AND legacy_at IS NOT NULL) AS requests,
            (SELECT count(*)::int FROM rules WHERE organization_id=$1 AND project_id=$2 AND legacy_at IS NOT NULL) AS rules,
            (SELECT count(*)::int FROM collectors WHERE organization_id=$1 AND project_id=$2 AND legacy_at IS NOT NULL) AS collectors`,
    [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId])).rows[0]!;
  return { sessions: row.sessions, goalRuns: row.goals, monitors: { requests: row.requests, rules: row.rules, collectors: row.collectors } };
}

// The worker's start-up check reports how much was moved in ("marked" in this
// process's last run) and how much legacy work there is in total.
registerStartupCheck({
  name: "legacy",
  async run(tx) {
    return { totals: await legacyWorkTotals(tx), lastRun: lastRun ?? null };
  },
});
