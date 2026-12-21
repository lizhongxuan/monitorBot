import { githubUpdates } from "./github-update.ts";
import { noticeDedupeKey } from "./notice-tier.ts";
import { patrolTitleSql, readGapSql, reminderInChatSql } from "./incident.ts";
import { verifiedFiles } from "./verified-files-sql.ts";
// PA-15 (line B2): local reminders for alerts, recovery notices and task results.
// A reminder is generated once per member (unique dedupe key), shown when an open window
// displays it and read when the member opens it. Its text is source or task data: it is
// stored and displayed as text, never sent to a Bot and never turned into a task.
import { createHash, randomUUID } from "node:crypto";
import type { ReminderKind, ReminderList, ReminderState, ReminderView } from "../../web/monitor/src/reminder-contract.ts";
import type { ReceiptLookup } from "./notification-receipt.ts";
import type { MonitorDatabase } from "./store/database.ts";
import { appendAudit } from "./store/repositories.ts";
import { acceptedDir, deliveryCheck, readKept, workspaceFile, type CheckResult } from "./managed-bots/acceptance.ts";
import type { StoreScope, StoreTransaction } from "./store/types.ts";
import { watchProblem, withImpact } from "./follow-links.ts";

const RESULT_STATUSES = ["DONE", "FAILED"] as const;
const SCAN_LIMIT = 500;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
// Control characters are dropped so stored text cannot fake structure in a terminal or log.
function text(value: unknown, max: number): string {
  return typeof value === "string" ? value.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim().slice(0, max) : "";
}

async function activeMembers(tx: StoreTransaction): Promise<string[]> {
  return (await tx.query<{ userId: string }>(
    `SELECT user_id AS "userId" FROM project_memberships WHERE organization_id=$1 AND project_id=$2 AND status='ACTIVE' ORDER BY user_id`,
    [tx.scope.organizationId, tx.scope.projectId],
  )).rows.map((row) => row.userId);
}

/**
 * Store one reminder per active member for an in-app notice. Idempotent: running it again
 * (a retry, a receipt check after a restart) only fills in what is missing.
 * Returns how many reminders exist for the notice afterwards.
 */
export async function generateNoticeReminders(tx: StoreTransaction, notificationId: string): Promise<number> {
  const scope = [tx.scope.organizationId, tx.scope.projectId];
  const notice = (await tx.query<{ summary: unknown; eventId: string; eventTitle: string; linkUser: string | null; taskId: string | null }>(
    `SELECT n.summary, e.id AS "eventId", e.title AS "eventTitle", link.user_id AS "linkUser", link.task_id AS "taskId"
       FROM notifications n
       JOIN tickets t ON t.organization_id=n.organization_id AND t.project_id=n.project_id AND t.id=n.ticket_id
       JOIN monitor_events e ON e.organization_id=t.organization_id AND e.project_id=t.project_id AND e.id=t.event_id
       LEFT JOIN rule_versions rv ON rv.organization_id=e.organization_id AND rv.project_id=e.project_id AND rv.id=e.rule_version_id
       LEFT JOIN monitor_task_monitors link ON link.organization_id=rv.organization_id AND link.project_id=rv.project_id AND link.rule_id=rv.rule_id
      WHERE n.organization_id=$1 AND n.project_id=$2 AND n.id=$3 AND n.channel='in-app'`, [...scope, notificationId],
  )).rows[0];
  if (!notice) return 0;
  const summary = record(notice.summary);
  const kind: ReminderKind = summary.notificationKind === "RECOVERY" ? "RECOVERY" : "ALERT";
  const title = text(summary.summary, 300) || text(notice.eventTitle, 300) || "监控提醒";
  const body = text(summary.reason, 2000);
  for (const userId of await activeMembers(tx)) {
    // The linked task belongs to one member; only that member's reminder names it.
    const taskId = notice.linkUser === userId ? notice.taskId : null;
    await tx.query(
      `INSERT INTO monitor_reminders (id, organization_id, project_id, user_id, kind, dedupe_key, notification_id, event_id, task_id, title, body)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       ON CONFLICT (organization_id, project_id, user_id, dedupe_key) DO NOTHING`,
      [randomUUID(), ...scope, userId, kind, "notification:" + notificationId, notificationId, notice.eventId, taskId, title, body],
    );
  }
  return Number((await tx.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM monitor_reminders WHERE organization_id=$1 AND project_id=$2 AND notification_id=$3",
    [...scope, notificationId],
  )).rows[0]?.n ?? 0);
}

type Outcome = { status: "DELIVERED"; deliveryRef?: string } | { status: "FAILED"; errorCode: string } | { status: "UNKNOWN"; errorCode: string };

/**
 * The local in-app channel. Delivering a notice means storing its reminders on this
 * machine. The receipt check reads those rows; when the original attempt left none, it
 * fills them in ("retry only adds the reminder"): the evaluation, the ticket and the
 * notice itself are never redone, and the unique key prevents a second copy.
 */
export class LocalReminderAdapter {
  private readonly database: MonitorDatabase;
  private readonly scope: StoreScope;
  constructor(database: MonitorDatabase, scope: StoreScope) {
    this.database = database;
    this.scope = scope;
  }

  async send(input: { notificationId: string; channel: string }): Promise<Outcome> {
    if (input.channel !== "in-app") return { status: "FAILED", errorCode: "CHANNEL_UNCONFIGURED" };
    const count = await this.database.transaction(this.scope, (tx) => generateNoticeReminders(tx, input.notificationId));
    return count > 0
      ? { status: "DELIVERED", deliveryRef: `local-in-app:${input.notificationId}` }
      : { status: "FAILED", errorCode: "NO_LOCAL_RECIPIENT" };
  }

  lookupReceipt: ReceiptLookup = async (identity) => {
    if (identity.channel !== "in-app") return { status: "UNKNOWN" };
    const count = await this.database.transaction(this.scope, (tx) => generateNoticeReminders(tx, identity.notificationId));
    return count > 0
      ? { ...identity, status: "DELIVERED", deliveryRef: `local-in-app:${identity.notificationId}` }
      : { status: "UNKNOWN" };
  };
}

/** Flywheel S6: the result line when the folder no longer holds what passed (the passed copy is kept elsewhere). */
export const CHANGED_SINCE = "验收后被改过";
/**
 * Flywheel S6 / S1: just before a DONE result is told, the files its PASSED verdict judged are compared with the
 * task folder. Unchanged: the result names the files, so the owner can open them from the main session. Changed:
 * it is not told as done; the copy of what passed is named, and nothing in the folder is overwritten.
 */
// links: the result card carries 「打开」 links to the kept copy (a single task); a merged goal result has none, so it names the folder.
// links is true for a single task's result card (snapshot told 'task'); a goal's merged result has none ('goal', ledger/settle.ts).
export async function deliveryOf(tx: StoreTransaction, task: { id: string; revision: number; workspace_path: string | null }, links = false)
  : Promise<{ changed: boolean; line: string } | undefined> {
  const passed = (await tx.query<{ attempt: number; checks: CheckResult[] }>(`SELECT attempt,checks FROM monitor_task_acceptance_results
    WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND task_id=$4 AND task_revision=$5 AND verdict='PASSED'
    ORDER BY attempt DESC LIMIT 1`, [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId, task.id, task.revision])).rows[0];
  const seen = await deliveryCheck(task.workspace_path, task.id, task.revision, passed);
  if (!seen) return;
  // R2c (design 8.1 交付快照): what this telling found, for the reconciliation; the first one of a revision stays.
  await tx.query(`INSERT INTO monitor_delivery_snapshots (organization_id,project_id,user_id,task_id,revision,attempt,told,files,changed,kept)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10) ON CONFLICT DO NOTHING`, [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId, task.id,
    task.revision, passed!.attempt, links ? "task" : "goal", JSON.stringify(seen.digests), seen.changed.length > 0, seen.kept]);
  if (!seen.changed.length) return { changed: false, line: "产物在：" + (task.workspace_path ?? "") };
  await appendAudit(tx, { action: "task.delivery.changed", objectType: "task", objectId: task.id, outcome: "FAILED",
    details: { revision: task.revision, attempt: passed!.attempt, changed: seen.changed, kept: seen.kept } });
  return { changed: true, line: `${seen.changed.join("、")} 在验收后被改过，现在这份没核对过，没按完成交给你。` +
    (links ? "下面「打开」的是通过验收的那份。" : `通过验收的那份留着：${seen.kept}。`) + RESULT_ASK };
}

/** The files a revision's last PASSED verdict judged (workspace-relative), for the result's 「打开」 links. */
async function passedFiles(tx: StoreTransaction, pairs: { taskId: string; revision: number }[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (!pairs.length) return out;
  const rows = (await tx.query<{ task_id: string; task_revision: number; checks: CheckResult[] }>(`SELECT DISTINCT ON (task_id,task_revision) task_id,task_revision,checks
    FROM monitor_task_acceptance_results WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND verdict='PASSED'
      AND (task_id,task_revision) IN (SELECT * FROM unnest($4::uuid[],$5::int[])) ORDER BY task_id,task_revision,attempt DESC`,
  [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId, pairs.map(p => p.taskId), pairs.map(p => p.revision)])).rows;
  for (const r of rows) out.set(r.task_id + ":" + r.task_revision, [...new Set(r.checks.filter(c => c.ok && c.path && c.sha256).map(c => c.path!))]);
  return out;
}

/** The card's ask on a result changed after its pass, dropped once the owner picks. */
const RESULT_ASK = "要用哪份跟我说一声。";
/** R3 P2-3: the owner's two picks for a result changed after its pass (092 monitor_delivery_snapshots.choice). */
export const RESULT_CHOICES = { passed: "用通过验收的那份", current: "用现在这份" } as const;
export type ResultChoice = keyof typeof RESULT_CHOICES;
/** For each told revision whose file changed after the pass: the pick, or null while it waits on the owner. */
async function resultChoices(tx: StoreTransaction, pairs: { taskId: string; revision: number }[]): Promise<Map<string, ResultChoice | null>> {
  const out = new Map<string, ResultChoice | null>();
  if (!pairs.length) return out;
  const rows = (await tx.query<{ task_id: string; revision: number; choice: ResultChoice | null }>(`SELECT DISTINCT ON (task_id,revision) task_id,revision,choice
    FROM monitor_delivery_snapshots WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND changed
      AND (task_id,revision) IN (SELECT * FROM unnest($4::uuid[],$5::int[])) ORDER BY task_id,revision,choice NULLS LAST`,
  [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId, pairs.map(p => p.taskId), pairs.map(p => p.revision)])).rows;
  for (const r of rows) out.set(r.task_id + ":" + r.revision, r.choice);
  return out;
}
/**
 * R3 P2-3: the owner picks which result to use once its file changed after the pass. Either way the task is done
 * again and leaves 等你决定; nothing in the folder is overwritten (the passed copy stays where 「打开」 reads it).
 * Only the current revision of a done task, and only once.
 */
export async function chooseResult(tx: StoreTransaction, taskId: string, revision: number, use: ResultChoice): Promise<void> {
  const r = await tx.query(`UPDATE monitor_delivery_snapshots s SET choice=$6,chosen_at=clock_timestamp()
    FROM monitor_tasks t WHERE s.organization_id=$1 AND s.project_id=$2 AND s.user_id=$3 AND s.task_id=$4 AND s.revision=$5
      AND s.changed AND s.choice IS NULL AND t.organization_id=s.organization_id AND t.project_id=s.project_id AND t.user_id=s.user_id
      AND t.id=s.task_id AND t.revision=s.revision AND t.status='DONE'`,
    [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId, taskId, revision, use]);
  if (!r.rowCount) throw Object.assign(new Error("这件没有要你选的结果，或已经选过了。"), { statusCode: 409 });
  await appendAudit(tx, { action: "task.delivery.chosen", objectType: "task", objectId: taskId, outcome: "SUCCEEDED", details: { revision, use } });
}

const TEXT_TYPES: Record<string, string> = { json: "application/json", csv: "text/csv", txt: "text/plain", md: "text/plain", tsv: "text/tab-separated-values" };
/**
 * Flywheel S1/S6: a result file as it passed, for the owner to open from the main session. It is read from the copy
 * kept at the pass (never the task folder, which may have changed since) and served only when it still has the bytes
 * the verdict judged. Text files open in the browser; anything else downloads.
 */
export async function resultFile(tx: StoreTransaction, taskId: string, revision: number, path: string)
  : Promise<{ bytes: Buffer; type: string; name: string; inline: boolean } | undefined> {
  const passed = (await tx.query<{ attempt: number; checks: CheckResult[] }>(`SELECT attempt,checks FROM monitor_task_acceptance_results
    WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND task_id=$4 AND task_revision=$5 AND verdict='PASSED'
    ORDER BY attempt DESC LIMIT 1`, [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId, taskId, revision])).rows[0];
  const judged = passed?.checks.find(c => c.ok && c.path === path && c.sha256);
  if (!passed || !judged) return;
  // R3b N3: the owner picked 用现在这份 for a result changed after its pass: 「打开」 gives the folder's file as it is now
  // (a judged path only, read inside the task folder, no links out, 5 MB at most).
  const current = (await tx.query<{ workspace_path: string }>(`SELECT c.workspace_path FROM monitor_delivery_snapshots s
    JOIN monitor_task_acceptance_criteria c ON c.task_id=s.task_id AND c.task_revision=s.revision
    WHERE s.organization_id=$1 AND s.project_id=$2 AND s.user_id=$3 AND s.task_id=$4 AND s.revision=$5 AND s.changed AND s.choice='current'
    LIMIT 1`, [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId, taskId, revision])).rows[0];
  const bytes = current ? await workspaceFile(current.workspace_path, path) : await readKept(acceptedDir(taskId, revision, passed.attempt), path);
  if (!bytes || (!current && createHash("sha256").update(bytes).digest("hex") !== judged.sha256)) return;
  const ext = path.split(".").at(-1)?.toLowerCase() ?? "";
  const type = TEXT_TYPES[ext];
  return { bytes, type: type ? type + "; charset=utf-8" : "application/octet-stream", name: path.split("/").at(-1)!, inline: !!type };
}

/**
 * Read only on monitor_tasks: one RESULT reminder when a member's task revision ends
 * DONE or FAILED. The first scan only sets the cursor, so old history is not replayed.
 */
export async function generateTaskResultReminders(database: MonitorDatabase, projectScope: StoreScope, options: { ledger?: boolean } = {}): Promise<number> {
  // PA-21: with the ledger on, a task handed over with others is reported in its goal's one merged reminder (ledger/settle.ts).
  // Direct lookup replies are already delivered on the originating turn. Other tasks and later revisions still notify.
  // Internal triage delivers through its monitored event and the linked decision card.
  const undelivered = ` AND kind <> 'triage.run' AND NOT EXISTS (
    SELECT 1 FROM monitor_task_revisions v WHERE v.organization_id=$1 AND v.project_id=$2 AND v.user_id=$3
      AND v.task_id=monitor_tasks.id AND v.revision=monitor_tasks.revision AND v.reply_chat_id IS NOT NULL)
    AND native_run->>'mainTurn' IS NULL AND native_run->>'digestTurn' IS NULL AND NOT (revision=1 AND request_id LIKE 'follow:%' AND EXISTS (
    SELECT 1 FROM monitor_chat_turns c WHERE c.organization_id=$1 AND c.project_id=$2 AND c.user_id=$3
      AND c.chat_id=monitor_tasks.parent_chat_id AND c.routing->>'taskId'=monitor_tasks.id::text
      AND c.routing->>'action'='lookup' AND c.routing->>'published'='true'))`;
  const single = options.ledger ? ` AND (SELECT count(*) FROM monitor_tasks g WHERE g.organization_id=monitor_tasks.organization_id
    AND g.project_id=monitor_tasks.project_id AND g.user_id=monitor_tasks.user_id AND g.goal_id=monitor_tasks.goal_id) < 2` : "";
  const blockedColumn = options.ledger ? `, (SELECT r.why FROM monitor_task_reports r WHERE r.task_id=monitor_tasks.id
    AND r.task_revision=monitor_tasks.revision AND r.attempt=monitor_tasks.attempt AND r.status='blocked') AS blocked` : "";
  const members = await database.transaction(projectScope, activeMembers);
  let created = 0;
  for (const userId of members) {
    created += await database.transaction({ ...projectScope, userId }, async (tx) => {
      const owner = [tx.scope.organizationId, tx.scope.projectId, userId];
      const now = (await tx.query<{ c: string }>("SELECT pg_snapshot_xmin(pg_current_snapshot())::text AS c")).rows[0]!.c;
      const saved = (await tx.query<{ c: string }>(
        "SELECT task_cursor::text AS c FROM monitor_reminder_cursors WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 FOR UPDATE", owner,
      )).rows[0]?.c;
      let next = now;
      let inserted = 0;
      if (saved !== undefined) {
        const rows = (await tx.query<{ id: string; revision: number; status: string; title: string; summary: string; xid: string; blocked?: string | null; workspace_path: string | null }>(
          `SELECT id, revision, status, title, summary, change_xid::text AS xid, workspace_path${blockedColumn} FROM monitor_tasks
            WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND change_xid >= $4::xid8 AND status = ANY($5)${single}${undelivered}
            ORDER BY change_xid, id LIMIT ${SCAN_LIMIT}`, [...owner, saved, [...RESULT_STATUSES]],
        )).rows;
        // shortcut: a full page resumes from its last transaction id; rows at that id repeat and are deduplicated.
        if (rows.length === SCAN_LIMIT) next = rows.at(-1)!.xid;
        // Retest G1 P2: a page whose rows all came from one transaction (one change of more than SCAN_LIMIT tasks) never
        // moved the cursor; the rest of that transaction is read now and the cursor moves past it.
        if (rows.length === SCAN_LIMIT && next === saved) {
          const last = rows.at(-1)!;
          rows.push(...(await tx.query<typeof last>(
            `SELECT id, revision, status, title, summary, change_xid::text AS xid, workspace_path${blockedColumn} FROM monitor_tasks
              WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND change_xid = $4::xid8 AND id > $5::uuid AND status = ANY($6)${single}${undelivered}
              ORDER BY id LIMIT 20000`, [...owner, saved, last.id, [...RESULT_STATUSES]])).rows);
          next = (BigInt(saved) + 1n).toString();
        }
        for (const task of rows) {
          const key = `task:${task.id}:r${task.revision}:${task.status}`;
          // Read the files only for a reminder that is not written yet (a page of rows can repeat).
          if ((await tx.query(`SELECT 1 FROM monitor_reminders WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND dedupe_key=$4`,
            [...owner, key])).rowCount) continue;
          const delivered = task.status === "DONE" ? await deliveryOf(tx, task, true) : undefined;
          // PA-21 review P1-2: a pass the sub-Bot itself called blocked says so.
          const said = task.status === "DONE" && task.blocked ? `验收通过，但子 Bot 说没做成：${task.blocked}` : task.summary;
          const result = await tx.query(
            `INSERT INTO monitor_reminders (id, organization_id, project_id, user_id, kind, dedupe_key, task_id, task_revision, title, body)
             VALUES ($1,$2,$3,$4,'RESULT',$5,$6,$7,$8,$9)
             ON CONFLICT (organization_id, project_id, user_id, dedupe_key) DO NOTHING`,
            [randomUUID(), ...owner, key, task.id, task.revision,
              `${text(task.title, 260) || "任务"} · ${task.status !== "DONE" ? "未完成" : delivered?.changed ? CHANGED_SINCE : "已完成"}`,
              text(delivered ? (delivered.changed ? delivered.line : `${said}\n${delivered.line}`) : said, 2000)],
          );
          inserted += result.rowCount ?? 0;
        }
      }
      await tx.query(
        `INSERT INTO monitor_reminder_cursors (organization_id, project_id, user_id, task_cursor) VALUES ($1,$2,$3,$4::xid8)
         ON CONFLICT (organization_id, project_id, user_id) DO UPDATE SET task_cursor=EXCLUDED.task_cursor, updated_at=clock_timestamp()`,
        [...owner, next],
      );
      return inserted;
    });
  }
  return created;
}

type Row = {
  id: string; kind: ReminderKind; state: ReminderState; title: string; body: string; eventId: string | null;
  notificationId: string | null; taskId: string | null; taskRevision: number | null; receipt: string | null; taskTitle: string | null;
  createdAt: Date; shownAt: Date | null; readAt: Date | null; showAttempts: number; lastShowError: string | null;
  deliveryId?: string | null; goalId?: string | null; goalTitle?: string | null; currentRevision?: number | null;
  targetType?: NonNullable<ReminderView["target"]>["type"] | null; targetId?: string | null; mergedCount?: number | null; quiet?: boolean | null;
  dedupeKey?: string | null; patrolTitle?: string|null; reviewRequired?: boolean;
};
const iso = (value: Date | null) => value ? value.toISOString() : null;
function settingReceipt(row: Row) {
  if (row.kind !== "NOTICE" || row.targetType !== "setting" || !row.targetId ||
      !row.dedupeKey || (row.mergedCount ?? 1) > 1) return;
  const prefix = noticeDedupeKey({ event: "SETTING_CHANGED", target: {type:"setting",id:row.targetId}, version:"" });
  if (row.dedupeKey.startsWith(prefix)) return "setting:" + row.dedupeKey.slice(prefix.length);
}

function view(row: Row): ReminderView {
  const configChange = settingReceipt(row);
  // 2026-12-17: a task's result names the task by its current title (moni may have named it since,「可以」→ its summary).
  if (row.patrolTitle) row = {...row,title:row.patrolTitle};
  const outcome = row.kind === "RESULT" && row.taskTitle ? / · (已完成|未完成|验收后被改过)$/.exec(row.title) : null;
  if (outcome) row = { ...row, title: `${row.taskTitle!.slice(0, 260)} · ${outcome[1]}` };
  return {
    // Tool final audit P2-10: a result of an older revision (the task was sent back since) says so instead of "已完成".
    id: row.id, kind: row.kind, state: row.state,
    ...(configChange && {configChange}),
    ...(row.patrolTitle ? {patrol:true as const} : {}),
    ...(row.reviewRequired ? { reviewRequired: true as const } : {}),
    title: row.kind === "RESULT" && row.taskRevision && row.currentRevision && row.currentRevision > row.taskRevision
      ? `${row.title}（这是第 ${row.taskRevision} 版的结果，之后改过，现在是第 ${row.currentRevision} 版）`.slice(0, 300) : row.title, body: row.body, eventId: row.eventId, notificationId: row.notificationId,
    ...(row.deliveryId ? { deliveryId: row.deliveryId } : {}),
    task: row.taskId ? { id: row.taskId, receipt: row.receipt, revision: row.taskRevision, title: row.taskTitle } : null,
    createdAt: row.createdAt.toISOString(), shownAt: iso(row.shownAt), readAt: iso(row.readAt),
    showAttempts: row.showAttempts, lastShowError: row.lastShowError,
    // PA-21: a goal's merged result names the goal, not one task.
    ...(row.goalId ? { goal: { id: row.goalId, title: row.goalTitle ?? "这组任务" } } : {}),
    ...(row.targetType && row.targetId ? { target: { type: row.targetType, id: row.targetId } } : {}),
    ...(row.mergedCount && row.mergedCount > 1 ? { mergedCount: row.mergedCount } : {}),
    ...(row.quiet ? { quiet: true } : {}),
    // Liveliness v1 (decision 1): a watch's failure shows like an alert; its identity, time and quiet hours stay a result's.
    ...(watchProblem(row) ? { problem: true as const } : {}),
  };
}
const COLUMNS = `r.id, r.kind, r.state, r.title, r.body, ${patrolTitleSql("e","reminder")} AS "patrolTitle", r.event_id AS "eventId", r.notification_id AS "notificationId",
  CASE WHEN r.kind='RESULT' THEN (SELECT v.result_id FROM monitor_task_revisions v
    WHERE v.organization_id=r.organization_id AND v.project_id=r.project_id AND v.user_id=r.user_id
      AND v.task_id=r.task_id AND v.revision=r.task_revision AND EXISTS (${verifiedFiles})) END AS "deliveryId",
  r.task_id AS "taskId", coalesce(r.task_revision, t.revision) AS "taskRevision", t.receipt,
  CASE WHEN r.kind='RESULT' AND v.reply_chat_id IS NOT NULL THEN regexp_replace(r.title,' · (已完成|未完成)$','')
       ELSE t.title END AS "taskTitle",
  r.created_at AS "createdAt", r.shown_at AS "shownAt", r.read_at AS "readAt", r.show_attempts AS "showAttempts",
  r.last_show_error AS "lastShowError", r.goal_id AS "goalId", g.title AS "goalTitle", CASE WHEN v.reply_chat_id IS NULL THEN t.revision ELSE r.task_revision END AS "currentRevision",
  r.notice_event='TRIAGE_LIMIT' AS "reviewRequired",
  r.target_type AS "targetType", r.target_id AS "targetId", r.merged_count AS "mergedCount", r.quiet, r.dedupe_key AS "dedupeKey"`;
const FROM = `monitor_reminders r LEFT JOIN monitor_tasks t ON t.organization_id=r.organization_id AND t.project_id=r.project_id
  AND t.user_id=r.user_id AND t.id=r.task_id
  LEFT JOIN monitor_events e ON e.organization_id=r.organization_id AND e.project_id=r.project_id AND e.id=r.event_id
  LEFT JOIN monitor_task_revisions v ON v.organization_id=t.organization_id AND v.project_id=t.project_id
    AND v.user_id=t.user_id AND v.task_id=t.id AND v.revision=t.revision
  LEFT JOIN monitor_work_goals g ON g.organization_id=r.organization_id AND g.project_id=r.project_id
  AND g.user_id=r.user_id AND g.id=r.goal_id`;

async function attachUpdates(tx: StoreTransaction, items: ReminderView[]) {
  const updates = await githubUpdates(tx, items.flatMap(item =>
    item.kind === "ALERT" && item.notificationId && !item.problem ? [item.notificationId] : []));
  for (const item of items) {
    const update = item.notificationId && updates.get(item.notificationId);
    if (update && item.kind === "ALERT" && !item.problem) item.update = update;
  }
  return items;
}

/** The member's reminders, newest first, plus in-app notices whose delivery is still UNKNOWN. */
export async function listReminders(tx: StoreTransaction, limit = 50): Promise<ReminderList> {
  const owner = [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId];
  const rows = (await tx.query<Row>(
    `SELECT ${COLUMNS} FROM ${FROM} WHERE r.organization_id=$1 AND r.project_id=$2 AND r.user_id=$3 AND ${reminderInChatSql}
      ORDER BY r.created_at DESC, r.id DESC LIMIT $4`, [...owner, limit],
  )).rows;
  const unknown = (await tx.query<Row>(
    `SELECT n.id, CASE WHEN n.summary->>'notificationKind'='RECOVERY' THEN 'RECOVERY' ELSE 'ALERT' END AS kind, 'UNKNOWN' AS state,
            ${patrolTitleSql("e","notification")} AS "patrolTitle",
            left(coalesce(nullif(n.summary->>'summary',''), e.title), 300) AS title, left(coalesce(n.summary->>'reason',''), 2000) AS body,
            e.id AS "eventId", n.id AS "notificationId", NULL AS "taskId", NULL::int AS "taskRevision", NULL AS receipt, NULL AS "taskTitle",
            n.created_at AS "createdAt", NULL::timestamptz AS "shownAt", NULL::timestamptz AS "readAt", 0 AS "showAttempts", n.last_error AS "lastShowError"
       FROM notifications n
       JOIN tickets tk ON tk.organization_id=n.organization_id AND tk.project_id=n.project_id AND tk.id=n.ticket_id
       JOIN monitor_events e ON e.organization_id=tk.organization_id AND e.project_id=tk.project_id AND e.id=tk.event_id
      WHERE n.organization_id=$1 AND n.project_id=$2 AND n.channel='in-app' AND n.status IN ('UNKNOWN','SENDING') AND NOT ${readGapSql('e')}
        AND NOT EXISTS (SELECT 1 FROM monitor_reminders r WHERE r.organization_id=n.organization_id AND r.project_id=n.project_id
          AND r.user_id=$3 AND r.notification_id=n.id)
      ORDER BY n.created_at DESC, n.id DESC LIMIT $4`, [...owner, limit],
  )).rows;
  const items = await reminderViews(tx,rows,unknown,limit);
  const unread = Number((await tx.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM monitor_reminders r WHERE r.organization_id=$1 AND r.project_id=$2 AND r.user_id=$3
      AND r.state<>'READ' AND ${reminderInChatSql}`, owner,
  )).rows[0]!.n) + unknown.length;
  return { items, unread };
}

// Fetch only the selected history page. Reading a receipt does not erase it,
// and opening an older page must not generate new notices or ring the bell.
export async function historyReminders(tx: StoreTransaction, ids: string[]) {
  if (!ids.length) return new Map<string,ReminderView>();
  const {organizationId,projectId,userId} = tx.scope;
  const rows = (await tx.query<Row>(`SELECT ${COLUMNS} FROM ${FROM}
    WHERE r.organization_id=$1 AND r.project_id=$2 AND r.user_id=$3 AND r.id=ANY($4::uuid[])
      AND r.kind IN ('NOTICE','RESULT','STALE')`,[organizationId,projectId,userId,ids])).rows;
  const items = await reminderViews(tx,rows,[],ids.length);
  return new Map(items.map(item => [item.id,item]));
}

async function reminderViews(tx: StoreTransaction, rows: Row[], unknown: Row[], limit: number) {
  // 定法 18 (roles review P1-8): a result, a recovery or a stale note told in the member's quiet hours is quiet like a
  // one-line notice (shown, never rung); an alert never is. A NOTICE keeps the mark it was written with.
  const { inQuietHours, settingValue } = await import("./settings.ts");
  const hours = await settingValue(tx, "notice.quiet_hours");
  for (const r of rows) if (r.kind !== "ALERT" && r.kind !== "NOTICE" && inQuietHours(hours, new Date(r.createdAt))) r.quiet = true;
  // Flywheel S1: a done result links the files that passed; one changed after the pass links the kept copy too.
  const results = rows.filter(r => r.kind === "RESULT" && r.taskId && r.taskRevision);
  const files = await passedFiles(tx, results.map(r => ({ taskId: r.taskId!, revision: r.taskRevision! })));
  const choices = await resultChoices(tx, results.filter(r => r.title.endsWith(" · " + CHANGED_SINCE)).map(r => ({ taskId: r.taskId!, revision: r.taskRevision! })));
  const withFiles = (v: ReminderView, r: Row): ReminderView => {
    const list = r.kind === "RESULT" && r.taskId && r.taskRevision && !/ · 未完成$/.test(r.title) ? files.get(r.taskId + ":" + r.taskRevision) : undefined;
    const key = r.taskId + ":" + r.taskRevision, chosen = choices.get(key);
    // R3 P2-3: a result changed after its pass asks which one to use (moni's 等你决定 card on that task), until picked.
    const pick = choices.has(key) ? chosen ? { chosen: RESULT_CHOICES[chosen] } : { choice: { revision: r.taskRevision!, options: Object.values(RESULT_CHOICES) } } : {};
    // R3b N3: once picked the card stops asking (r23e S6); after 用现在这份, 「打开」 gives the folder's file (resultFile), so the card says so.
    if (chosen) v = { ...v, body: v.body.replace(RESULT_ASK, "") };
    if (chosen === "current") v = { ...v, body: v.body.replace("下面「打开」的是通过验收的那份。", "下面「打开」的是现在这份。") };
    return { ...v, ...(list?.length ? { files: list.map(name => ({ name,
      href: `/api/monitor/tasks/${r.taskId}/result-file?revision=${r.taskRevision}&path=${encodeURIComponent(name)}` })) } : {}), ...pick };
  };
  const byId = new Map(rows.map(r => [r.id, r]));
  // Liveliness v1: the owner's impact line on a check's newest failure, after the flywheel's file links (both kept).
  const items = await withImpact(tx, [...unknown, ...rows].map(r => byId.has(r.id) ? withFiles(view(r), r) : view(r)).sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id)).slice(0, limit));
  return attachUpdates(tx, items);
}

async function one(tx: StoreTransaction, id: string): Promise<ReminderView | undefined> {
  const row = (await tx.query<Row>(`SELECT ${COLUMNS} FROM ${FROM} WHERE r.organization_id=$1 AND r.project_id=$2 AND r.user_id=$3 AND r.id=$4`,
    [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId, id])).rows[0];
  return row && (await attachUpdates(tx, await withImpact(tx, [view(row)])))[0];
}

/** GENERATED -> SHOWN. A repeat, or a reminder already read, changes nothing. */
export async function markReminderShown(tx: StoreTransaction, id: string) {
  await tx.query(`UPDATE monitor_reminders SET state='SHOWN', shown_at=clock_timestamp(), last_show_error=NULL, updated_at=clock_timestamp()
    WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4 AND state='GENERATED'`,
  [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId, id]);
  return one(tx, id);
}

/** Any state -> READ. A reminder read without being shown first also records shown_at. */
export async function markReminderRead(tx: StoreTransaction, id: string) {
  await tx.query(`UPDATE monitor_reminders SET state='READ', read_at=coalesce(read_at, clock_timestamp()),
      shown_at=coalesce(shown_at, clock_timestamp()), updated_at=clock_timestamp()
    WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4 AND state<>'READ'`,
  [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId, id]);
  return one(tx, id);
}

/** The window could not display it: the reminder stays GENERATED and is shown again later. */
export async function markReminderShowFailed(tx: StoreTransaction, id: string, code: string) {
  const updated = await tx.query(`UPDATE monitor_reminders SET show_attempts=show_attempts+1, last_show_error=$5, updated_at=clock_timestamp()
    WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4 AND state='GENERATED'`,
  [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId, id, code]);
  if (updated.rowCount) {
    await appendAudit(tx, { action: "reminder.show.failed", objectType: "reminder", objectId: id, outcome: "FAILED", details: { code } });
  }
  return one(tx, id);
}

/** Alerts of this rule name this task from now on. Reads monitor_tasks only to check ownership. */
export async function linkTaskMonitor(tx: StoreTransaction, taskId: string, ruleId: string): Promise<"linked" | "task_missing" | "rule_missing" | "conflict"> {
  const owner = [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId];
  if (!(await tx.query("SELECT 1 FROM monitor_tasks WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4", [...owner, taskId])).rowCount) return "task_missing";
  if (!(await tx.query("SELECT 1 FROM rules WHERE organization_id=$1 AND project_id=$2 AND id=$3", [owner[0], owner[1], ruleId])).rowCount) return "rule_missing";
  const saved = await tx.query<{ taskId: string }>(
    `INSERT INTO monitor_task_monitors (organization_id, project_id, rule_id, user_id, task_id) VALUES ($1,$2,$5,$3,$4)
     ON CONFLICT (organization_id, project_id, rule_id) DO UPDATE SET rule_id=EXCLUDED.rule_id
     RETURNING task_id AS "taskId"`, [...owner, taskId, ruleId]);
  if (saved.rows[0]?.taskId !== taskId) return "conflict";
  await appendAudit(tx, { action: "reminder.task_link", objectType: "rule", objectId: ruleId, outcome: "SUCCEEDED", details: { taskId } });
  return "linked";
}

/** For the receipts page: this member's reminder state and task for each notice. */
export async function reminderReceipts(tx: StoreTransaction, notificationIds: string[]) {
  const rows = notificationIds.length ? (await tx.query<{ notificationId: string; state: ReminderState; taskId: string | null; receipt: string | null }>(
    `SELECT r.notification_id AS "notificationId", r.state, r.task_id AS "taskId", t.receipt FROM ${FROM}
      WHERE r.organization_id=$1 AND r.project_id=$2 AND r.user_id=$3 AND r.notification_id = ANY($4::uuid[])`,
    [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId, notificationIds],
  )).rows : [];
  return new Map(rows.map((row) => [row.notificationId, {
    state: row.state, ...(row.taskId ? { task: { id: row.taskId, receipt: row.receipt } } : {}),
  }]));
}
