import { appendAudit } from "../monitor/store/repositories.ts";
import type { MonitorDatabase } from "../monitor/store/database.ts";
import type { StoreScope, StoreTransaction } from "../monitor/store/types.ts";
import { TASK_JOB_KINDS } from "../monitor/tasks.ts";

/**
 * PA-18: what the worker checks once at start, before its loops claim any job.
 * It only reads and records: taking over a job stays with the lease rules
 * (claimJobs takes RUNNING jobs whose lease ran out) and the sendId checks in
 * the existing sweeps, so a restart after quit, kill -9 or power loss never
 * runs a second copy of work another holder still owns.
 *
 * Other lines add their own checks with registerStartupCheck. "reminders"
 * reads line B2's local reminder states (generated/shown/read/unknown).
 */
export interface StartupCheck {
  name: string;
  run(tx: StoreTransaction): Promise<Record<string, unknown>>;
}

const IN_FLIGHT = ["RUNNING", "SUBMITTING", "WAITING_APPROVAL", "SUBMIT_UNKNOWN"];

const builtIn: StartupCheck[] = [
  {
    // Jobs the last process left mid-way. orphaned: its lease ran out, so the
    // loop may take it over (and check sendIds first). held: a lease is still
    // live, so another worker owns it and this one must not touch it.
    name: "jobs",
    async run(tx) {
      const rows = await tx.query<{ task: boolean; orphaned: number; held: number; unknown: number }>(
        `SELECT kind = ANY($3::text[]) AS task,
                count(*) FILTER (WHERE status IN ('RUNNING','SUBMITTING') AND lease_until <= now())::int AS orphaned,
                count(*) FILTER (WHERE status IN ('RUNNING','SUBMITTING') AND lease_until > now())::int AS held,
                count(*) FILTER (WHERE status IN ('WAITING_APPROVAL','SUBMIT_UNKNOWN'))::int AS unknown
           FROM jobs WHERE organization_id=$1 AND project_id=$2 AND status = ANY($4::text[])
          GROUP BY 1`,
        [tx.scope.organizationId, tx.scope.projectId, [...TASK_JOB_KINDS], IN_FLIGHT]);
      const pick = (task: boolean) => rows.rows.find(r => r.task === task) ?? { orphaned: 0, held: 0, unknown: 0 };
      const { orphaned, held, unknown } = pick(true);
      const monitor = pick(false);
      return { tasks: { orphaned, held, unknown }, monitoring: { orphaned: monitor.orphaned, held: monitor.held, unknown: monitor.unknown } };
    },
  },
  {
    // Collector cursors are only moved by a poll job that still holds its
    // lease, so a restart resumes from the stored cursor; this records where.
    name: "cursors",
    async run(tx) {
      const row = (await tx.query<{ n: number; oldest: Date | null; failing: number }>(
        `SELECT count(*)::int AS n, min(last_success_at) AS oldest,
                count(*) FILTER (WHERE last_error_code IS NOT NULL)::int AS failing
           FROM collector_poll_cursors WHERE organization_id=$1 AND project_id=$2`,
        [tx.scope.organizationId, tx.scope.projectId])).rows[0]!;
      return { count: row.n, oldestSuccessAt: row.oldest?.toISOString() ?? null, failing: row.failing };
    },
  },
  {
    // R4 integration with line B2 (PA-15): local reminders waiting to be shown.
    // generated = stored, not yet on screen; shown/read as the window reported.
    // unknown = an in-app notice whose delivery is UNKNOWN (no reminder row yet);
    // interrupted = one left SENDING, which reconcileInterruptedNotifications
    // checks against the original reminder before adding a missing one.
    name: "reminders",
    async run(tx) {
      const r = (await tx.query<{ generated: number; shown: number; read: number; failedShows: number }>(
        `SELECT count(*) FILTER (WHERE state='GENERATED')::int AS generated, count(*) FILTER (WHERE state='SHOWN')::int AS shown,
                count(*) FILTER (WHERE state='READ')::int AS read,
                count(*) FILTER (WHERE state='GENERATED' AND show_attempts>0)::int AS "failedShows"
           FROM monitor_reminders WHERE organization_id=$1 AND project_id=$2`,
        [tx.scope.organizationId, tx.scope.projectId])).rows[0]!;
      const n = (await tx.query<{ unknown: number; interrupted: number }>(
        `SELECT count(*) FILTER (WHERE status='UNKNOWN')::int AS unknown, count(*) FILTER (WHERE status='SENDING')::int AS interrupted
           FROM notifications WHERE organization_id=$1 AND project_id=$2 AND channel='in-app'`,
        [tx.scope.organizationId, tx.scope.projectId])).rows[0]!;
      return { ...r, unknown: n.unknown, interrupted: n.interrupted };
    },
  },
  {
    // PA-21: the ledger's two triggers on monitor_tasks must exist and be enabled
    // (without them no goal is ever settled); pending = goal wakes not yet taken.
    name: "ledger",
    async run(tx) {
      const found = (await tx.query<{ name: string }>(`SELECT tgname AS name FROM pg_trigger
        WHERE tgrelid='monitor_tasks'::regclass AND tgenabled<>'D' AND tgname = ANY($1::text[])`, [LEDGER_TRIGGERS])).rows.map(r => r.name);
      const missing = LEDGER_TRIGGERS.filter(t => !found.includes(t));
      const pending = (await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM monitor_goal_wakes WHERE organization_id=$1 AND project_id=$2`,
        [tx.scope.organizationId, tx.scope.projectId])).rows[0]!.n;
      return { triggers: missing.length ? "missing" : "ok", ...(missing.length ? { missing } : {}), pending };
    },
  },
];
export const LEDGER_TRIGGERS = ["monitor_tasks_ledger_ins", "monitor_tasks_ledger_upd"];
const extra: StartupCheck[] = [];

export function registerStartupCheck(check: StartupCheck): void {
  if (builtIn.concat(extra).some(c => c.name === check.name)) throw new Error(`startup check ${check.name} is already registered`);
  extra.push(check);
}

export type StartupReport = Record<string, Record<string, unknown>>;

/** Run every check per scope, record one audit entry each, and return what was found. */
export async function runStartupChecks(database: MonitorDatabase, scopes: StoreScope[]): Promise<StartupReport[]> {
  const reports: StartupReport[] = [];
  for (const scope of scopes) {
    reports.push(await database.transaction(scope, async tx => {
      const report: StartupReport = {};
      for (const check of builtIn.concat(extra)) {
        await tx.query("SAVEPOINT startup_check");
        try {
          report[check.name] = await check.run(tx);
          await tx.query("RELEASE SAVEPOINT startup_check");
        } catch (error) {
          // A failing check is reported, not fatal: the lease rules still protect the work.
          await tx.query("ROLLBACK TO SAVEPOINT startup_check");
          report[check.name] = { error: error instanceof Error ? error.message.slice(0, 200) : "unknown" };
        }
      }
      await appendAudit(tx, { action: "worker.startup.check", objectType: "worker", objectId: "startup", outcome: "SUCCEEDED", details: report });
      return report;
    }));
  }
  return reports;
}
