// PA-21 L3: settle goals without any model call. The trigger on monitor_tasks
// leaves one pending wake per goal; this sweep takes each due wake and, in the
// same member transaction, reads the goal's items as they are now (never an
// event cursor, plan v2 R5). A goal of two or more items reports each round
// in one merged RESULT reminder; a one-item goal keeps the per-task reminder.
import { randomUUID } from "node:crypto";
import type { MonitorDatabase } from "../store/database.ts";
import type { StoreScope, StoreTransaction } from "../store/types.ts";
import { appendAudit } from "../store/repositories.ts";
import { deliveryOf } from "../local-reminders.ts";

/** At most this many goals per sweep; the rest stay due for the next one. */
export const SETTLE_BATCH = 100;

interface GoalRow { id: string; title: string; round: number; reported_round: number; state: "OPEN" | "REPORTED" | "STOPPED";
  reported_items: (readonly [string, number, string])[] | null }
// blocked: what the sub-Bot said when it reported blocked on the current attempt (review P1-2).
// changed (flywheel S6): a done item whose judged files changed after the pass; it is not counted as 完成.
interface ItemRow { id: string; receipt: string; title: string; status: string; acceptance: string; kind: string; revision: number; summary: string;
  local_reply?: boolean; already_reported?: boolean; blocked?: string | null; workspace_path?: string | null; changed?: string }

/** An item has its result: it ended, or (a monitor) its first check passed and it keeps watching. */
// Retest C P1-6: a cancelled item has its result too (it was settled never, so the group's reminder never went out).
export const settled = (t: Pick<ItemRow, "status" | "acceptance" | "kind">) =>
  t.status === "DONE" || t.status === "FAILED" || t.status === "CANCELLED" || (t.kind === "monitor" && t.acceptance === "PASSED");
// Retest C P2: a cancelled monitor is not "完成，持续监控中" even when its first check passed.
const passed = (t: ItemRow) => t.status === "DONE" || (t.kind === "monitor" && t.acceptance === "PASSED" && t.status !== "CANCELLED");
const cancelled = (t: ItemRow) => t.status === "CANCELLED";
// Control characters are dropped: reminder text is shown as plain text.
const clean = (s: string, max: number) => s.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
/** Final review P2-7: a reason cut short ends in "…" (and never in half of a surrogate pair). */
const cut = (s: string, max: number) => {
  const all = [...clean(s, Number.MAX_SAFE_INTEGER)];
  return all.length > max ? all.slice(0, max - 1).join("") + "…" : all.join("");
};

/** The merged reminder of one finished round: plain text built from the items' own data. */
export function goalReminder(goal: Pick<GoalRow, "title">, items: readonly ItemRow[]): { title: string; body: string } {
  // Final review P1-1: a pass the sub-Bot itself called not done is counted on its own, never as 完成.
  const said = items.filter(t => passed(t) && !!t.blocked).length;
  const changed = items.filter(t => passed(t) && !t.blocked && !!t.changed).length;
  const ok = items.filter(passed).length - said - changed;
  const gone = items.filter(cancelled).length;
  const failed = items.length - ok - said - changed - gone;
  const title = clean(`「${goal.title}」${items.length} 件都有结果：${ok} 件完成` + (said ? `，${said} 件子 Bot 说没做成` : "") +
    (changed ? `，${changed} 件验收后被改过` : "") + (failed ? `，${failed} 件没完成` : "") + (gone ? `，${gone} 件已取消` : ""), 300);
  // Review P1-2: the evidence decides (R2), but a pass the sub-Bot itself called not done is said, not hidden.
  const lines = items.map((t, i) => `${i + 1}. ${t.receipt}「${clean(t.title, 60)}」 · ` + (cancelled(t) ? "已取消" :
    t.blocked ? (passed(t) ? `验收通过，但子 Bot 说没做成：${cut(t.blocked, 120)}` : `没完成：子 Bot 说${cut(t.blocked, 120)}`)
      : passed(t) && t.changed ? `验收后被改过：${cut(t.changed, 160)}`
      : (passed(t) ? (t.kind === "monitor" ? "已完成，持续监控中" : "已完成") : "没完成") + (clean(t.summary, 120) ? `：${cut(t.summary, 120)}` : "")));
  const body: string[] = [];
  for (const line of lines) {
    if ([...body, line].join("\n").length > 1_960) { body.push(`……另有 ${lines.length - body.length} 件，见左侧子会话`); break; }
    body.push(line);
  }
  return { title, body: body.join("\n") };
}

/**
 * Settle one goal from its items' current state, in the caller's member
 * transaction. Returns what it did. Locks only the goal row (after the wake
 * row the caller holds), never a task row, so it cannot deadlock with a task
 * write (task row, then wake row).
 */
export async function settleGoal(tx: StoreTransaction, goalId: string): Promise<"reported" | "reopened" | "resumed" | "open" | "unchanged" | "missing"> {
  const keys = [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId, goalId];
  const goal = (await tx.query<GoalRow>(`SELECT id,title,round,reported_round,state,reported_items FROM monitor_work_goals
    WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4 FOR NO KEY UPDATE`, keys)).rows[0];
  if (!goal) return "missing";
  const items = (await tx.query<ItemRow>(`SELECT t.id,t.receipt,t.title,t.status,t.acceptance,t.kind,t.revision,t.summary,t.workspace_path,
      v.reply_chat_id IS NOT NULL AS local_reply,
      EXISTS (SELECT 1 FROM monitor_reminders m WHERE m.organization_id=t.organization_id AND m.project_id=t.project_id
        AND m.user_id=t.user_id AND m.goal_id=t.goal_id AND m.kind='RESULT' AND m.created_at>=v.created_at) AS already_reported,
      (SELECT r.why FROM monitor_task_reports r WHERE r.task_id=t.id AND r.task_revision=t.revision AND r.attempt=t.attempt AND r.status='blocked') AS blocked
    FROM monitor_tasks t LEFT JOIN monitor_task_revisions v ON v.organization_id=t.organization_id AND v.project_id=t.project_id
      AND v.user_id=t.user_id AND v.task_id=t.id AND v.revision=t.revision
    WHERE t.organization_id=$1 AND t.project_id=$2 AND t.user_id=$3 AND t.goal_id=$4 ORDER BY t.created_at,t.id`, keys)).rows;
  const set = (sql: string) => tx.query(`UPDATE monitor_work_goals SET ${sql},updated_at=clock_timestamp()
    WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4`, keys);
  if (!items.length || !items.every(settled)) {
    // A changed item reopens a reported goal as its next round; a resumed item ends a stop.
    if (goal.state === "REPORTED") { await set("state='OPEN',round=round+1"); return "reopened"; }
    // Review P1-7: only an item actually working again ends a stop; one left waiting for the owner
    // (NEEDS_CONFIRM, skipped by the stop) or unconfirmed (UNKNOWN) does not.
    if (goal.state === "STOPPED" && items.some(t => ["QUEUED", "RUNNING", "CHECKING"].includes(t.status) && !settled(t))) {
      await set("state='OPEN'"); return "resumed";
    }
    return "open";
  }
  // Flywheel P0-05: a round is identified by what each item is now (task, revision, status), not by whether a sweep
  // happened to see one of them unfinished. A change finished between two sweeps is still a new round; the same set
  // seen again is not. A goal reported before this column existed takes the current set as its baseline, quietly.
  const now = items.map(t => [t.id, t.revision, t.status] as const).sort((a, b) => a[0].localeCompare(b[0]));
  const same = JSON.stringify(goal.reported_items) === JSON.stringify(now);
  const record = () => tx.query(`UPDATE monitor_work_goals SET reported_items=$5::jsonb WHERE organization_id=$1 AND project_id=$2
    AND user_id=$3 AND id=$4`, [...keys, JSON.stringify(now)]);
  // The same set again (a repeated sweep, or a pause and resume that ended where it was): nothing new to tell.
  if (same) { if (goal.state !== "REPORTED") await set("state='REPORTED',reported_round=round"); return "unchanged"; }
  if (goal.state === "REPORTED" && goal.reported_items === null) { await record(); return "unchanged"; }
  if (goal.state === "REPORTED") goal.round = (await tx.query<{ round: number }>(`UPDATE monitor_work_goals SET round=round+1
    WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4 RETURNING round`, keys)).rows[0]!.round;
  // A follow-up to one item must not re-announce its siblings in the original chat.
  const shared = items.some(item => item.local_reply)
    ? items.filter(item => !item.local_reply && !item.already_reported) : items;
  if (items.length >= 2 && shared.length) {
    // Items already told one by one (the ledger was off when they finished) are not told again.
    const told = (await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM monitor_reminders r JOIN monitor_tasks t
        ON t.organization_id=r.organization_id AND t.project_id=r.project_id AND t.user_id=r.user_id AND t.id=r.task_id
      WHERE r.organization_id=$1 AND r.project_id=$2 AND r.user_id=$3 AND t.goal_id=$4 AND t.id=ANY($5::uuid[]) AND r.kind='RESULT'
        AND r.dedupe_key='task:'||t.id||':r'||t.revision||':'||t.status`, [...keys, shared.map(item => item.id)])).rows[0]!.n;
    if (told < shared.length) {
      // Flywheel S6: each done item's judged files are compared with its folder before the round is told.
      for (const t of shared) if (t.status === "DONE" && t.kind !== "monitor") {
        const d = await deliveryOf(tx, { id: t.id, revision: t.revision, workspace_path: t.workspace_path ?? null });
        if (d?.changed) t.changed = d.line;
      }
      const { title, body } = goalReminder(goal, shared);
      await tx.query(`INSERT INTO monitor_reminders (id,organization_id,project_id,user_id,kind,dedupe_key,goal_id,title,body)
        VALUES ($5,$1,$2,$3,'RESULT',$6,$4,$7,$8) ON CONFLICT (organization_id,project_id,user_id,dedupe_key) DO NOTHING`,
        [...keys, randomUUID(), `goal:${goalId}:report:${goal.round}`, title, body]);
    }
  }
  await set("state='REPORTED',reported_round=round");
  await record();
  return "reported";
}

/**
 * One sweep: every due wake of this project, oldest first. Each goal is
 * settled in its owner's transaction that also deletes its wake (SKIP LOCKED:
 * a goal another worker is settling is left to it). A crash rolls both back,
 * so the wake is taken again by the next sweep. now is injectable for tests.
 */
export async function settleDueGoals(database: MonitorDatabase, projectScope: StoreScope, now = new Date(), limit = SETTLE_BATCH): Promise<number> {
  const due = await database.transaction(projectScope, tx => tx.query<{ goalId: string; userId: string }>(
    `SELECT goal_id AS "goalId", user_id AS "userId" FROM monitor_goal_wakes WHERE organization_id=$1 AND project_id=$2 AND due_at<=$3
      ORDER BY due_at,goal_id LIMIT $4`, [projectScope.organizationId, projectScope.projectId, now, limit]));
  let done = 0;
  for (const { goalId, userId } of due.rows) {
    done += await database.transaction({ ...projectScope, userId }, async tx => {
      const taken = await tx.query(`DELETE FROM monitor_goal_wakes WHERE goal_id=(SELECT goal_id FROM monitor_goal_wakes
          WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND goal_id=$4 AND due_at<=$5 FOR UPDATE SKIP LOCKED)`,
        [projectScope.organizationId, projectScope.projectId, userId, goalId, now]);
      if (!taken.rowCount) return 0;
      await settleGoal(tx, goalId);
      return 1;
    });
  }
  return done;
}

/** Review P1-6: a running task with no new progress (no write-back) for this long gets one STALE reminder per attempt. */
export const STALE_MS = 30 * 60_000;
/** Review P2-3: task events older than this are deleted (the current state stays in monitor_tasks). */
export const EVENT_KEEP_MS = 90 * 24 * 3_600_000;
/** Plan v2 5.9: over this share of voided blocks (with at least INVALID_MIN reports in 7 days) is flagged in the audit. */
export const INVALID_SHARE = 0.2;
export const INVALID_MIN = 10;

/**
 * STALE reminders. A running task's row changes whenever its upstream thread
 * shows a new step (refresh writes the steps back), so an updated_at older
 * than STALE_MS means nothing new arrived. Only a reminder: no model is woken
 * and the task is not touched. Old task events are pruned in the same pass.
 */
export async function flagStale(database: MonitorDatabase, projectScope: StoreScope, now = new Date(), prune = false): Promise<number> {
  const members = (await database.transaction(projectScope, tx => tx.query<{ userId: string }>(`SELECT user_id AS "userId" FROM project_memberships
    WHERE organization_id=$1 AND project_id=$2 AND status='ACTIVE' ORDER BY user_id`, [projectScope.organizationId, projectScope.projectId]))).rows;
  let made = 0;
  for (const { userId } of members) {
    made += await database.transaction({ ...projectScope, userId }, async tx => {
      const owner = [tx.scope.organizationId, tx.scope.projectId, userId];
      const rows = (await tx.query<{ id: string; title: string; revision: number; attempt: number }>(`SELECT id,title,revision,attempt FROM monitor_tasks
        WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND status='RUNNING' AND updated_at < $4::timestamptz - make_interval(secs=>$5::double precision/1000)
        ORDER BY updated_at LIMIT 100`, [...owner, now, STALE_MS])).rows;
      let n = 0;
      for (const t of rows) {
        const r = await tx.query(`INSERT INTO monitor_reminders (id,organization_id,project_id,user_id,kind,dedupe_key,task_id,task_revision,title,body)
          VALUES ($4,$1,$2,$3,'STALE',$5,$6,$7,$8,$9) ON CONFLICT (organization_id,project_id,user_id,dedupe_key) DO NOTHING`,
          [...owner, randomUUID(), `stale:${t.id}:r${t.revision}:a${t.attempt}`, t.id, t.revision,
            clean(`「${t.title}」${STALE_MS / 60_000} 分钟没有新进展`, 300), "可能卡住了。可以打开子会话看看，或者暂停、修改。"]);
        n += r.rowCount ?? 0;
      }
      // Review P2-G: once the task moved on (no longer running, or a new attempt), its "可能卡住" is put away.
      await tx.query(`UPDATE monitor_reminders r SET state='READ', read_at=coalesce(r.read_at,clock_timestamp()),
          shown_at=coalesce(r.shown_at,clock_timestamp()), updated_at=clock_timestamp()
        FROM monitor_tasks t WHERE r.organization_id=$1 AND r.project_id=$2 AND r.user_id=$3 AND r.kind='STALE' AND r.state<>'READ'
          AND t.organization_id=r.organization_id AND t.project_id=r.project_id AND t.user_id=r.user_id AND t.id=r.task_id
          AND (t.status<>'RUNNING' OR r.dedupe_key<>'stale:'||t.id||':r'||t.revision||':a'||t.attempt)`, owner);
      if (prune) {
        await tx.query(`DELETE FROM monitor_task_events WHERE organization_id=$1 AND project_id=$2 AND user_id=$3
          AND at < $4::timestamptz - make_interval(secs=>$5::double precision/1000)`, [...owner, now, EVENT_KEEP_MS]);
        // Review P1-5 (plan v2 5.9): many voided report blocks mean the rule the sub-Bots get is broken; say so in the audit.
        const r = (await tx.query<{ total: number; invalid: number }>(`SELECT count(*)::int AS total, count(*) FILTER (WHERE source='invalid')::int AS invalid
          FROM monitor_task_reports WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND created_at > $4::timestamptz - interval '7 days'`,
          [...owner, now])).rows[0]!;
        if (r.total >= INVALID_MIN && r.invalid / r.total > INVALID_SHARE)
          await appendAudit(tx, { action: "ledger.reports.invalid_high", objectType: "ledger", objectId: "reports", outcome: "FAILED",
            details: { total: r.total, invalid: r.invalid, days: 7 } });
      }
      return n;
    });
  }
  return made;
}

/**
 * Review P2-3: with the ledger off nothing reads goals, but the trigger still
 * leaves wakes; they are dropped so turning the ledger on later never settles
 * (and reminds about) old hand-overs in one burst.
 */
export async function dropWakes(database: MonitorDatabase, projectScope: StoreScope): Promise<number> {
  return database.transaction(projectScope, async tx => (await tx.query(`DELETE FROM monitor_goal_wakes WHERE organization_id=$1 AND project_id=$2`,
    [projectScope.organizationId, projectScope.projectId])).rowCount ?? 0);
}

const lastPrune = new Map<string, number>();
/** The worker's 5 s ledger pass for one project: settle due goals, then STALE (and, hourly, event pruning). */
export async function ledgerPass(database: MonitorDatabase, projectScope: StoreScope, ledger: boolean, now = new Date()) {
  if (!ledger) return { dropped: await dropWakes(database, projectScope) };
  const settled = await settleDueGoals(database, projectScope, now);
  const key = projectScope.organizationId + "/" + projectScope.projectId;
  const prune = now.getTime() - (lastPrune.get(key) ?? 0) > 3_600_000;
  if (prune) lastPrune.set(key, now.getTime());
  return { settled, stale: await flagStale(database, projectScope, now, prune) };
}
