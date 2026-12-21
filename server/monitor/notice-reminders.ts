// D1 一行告知 and 等你决定计数 (roles plan). tellNotice is called in the same transaction as the event it
// tells about: a 不报 event only writes an audit row; a NOTICE event writes one reminder line per member,
// told once per thing + event + version, and merged with the same thing's line from the last 10 seconds.
// The line is shown as a reminder in the main session, never as a chat turn.
import { randomUUID } from "node:crypto";
import { pendingFromItems, type PendingItem, type PendingSplit } from "../../web/monitor/src/pending-contract.ts";
import { MERGE_WINDOW_MS, noticeDedupeKey, noticeLine, noticeTier, type NoticeEvent } from "./notice-tier.ts";
import { appendAudit } from "./store/repositories.ts";
import type { StoreTransaction } from "./store/types.ts";
import { quietNow } from "./settings.ts";
import { asMember } from "./store/database.ts";

/** NOTICE lines that are 等你决定 cards (定法 18: they ring and go to channels in quiet hours too). */
export const DECISION_NOTICES: ReadonlySet<string> = new Set(["TRIAGE_UNKNOWN", "TRIAGE_LIMIT"]);

export type TellResult = { told: "silent" | "elsewhere" } | { told: "notice"; created: number; merged: number; repeated: number };

async function recipients(tx: StoreTransaction, users?: string[]): Promise<string[]> {
  const { organizationId, projectId, userId } = tx.scope;
  // Without a named owner the line goes to the scope's member, else to every active member (as alerts do).
  const wanted = users ?? [userId];
  const rows = (await tx.query<{ userId: string }>(
    `SELECT user_id AS "userId" FROM project_memberships WHERE organization_id=$1 AND project_id=$2 AND status='ACTIVE'
      AND ($3::text[] IS NULL OR user_id = ANY($3::text[])) ORDER BY user_id`,
    [organizationId, projectId, wanted],
  )).rows.map((r) => r.userId);
  if (rows.length || users) return rows;
  return (await tx.query<{ userId: string }>(
    `SELECT user_id AS "userId" FROM project_memberships WHERE organization_id=$1 AND project_id=$2 AND status='ACTIVE' ORDER BY user_id`,
    [organizationId, projectId],
  )).rows.map((r) => r.userId);
}

/** Cards still waiting on the same task (定法 4: the line then says "另有 N 件要你决定"). */
async function waitingOn(tx: StoreTransaction, n: NoticeEvent, userId: string): Promise<number> {
  if (!/^[0-9a-f-]{36}$/i.test(n.target.id)) return 0;
  const [org, project] = [tx.scope.organizationId, tx.scope.projectId];
  // Roles review P2-6: a rule or a collector that was repaired can also have its own cards waiting (the plan's own
  // example, 修好 + 确认卡): its draft version to review, a repair candidate to switch to, a slower check to approve.
  if (n.target.type === "rule") return Number((await tx.query<{ n: number }>(`SELECT
      (SELECT count(*) FROM rules r JOIN rule_versions v ON v.organization_id=r.organization_id AND v.project_id=r.project_id AND v.rule_id=r.id
         AND v.version=r.current_version WHERE r.organization_id=$1 AND r.project_id=$2 AND r.id=$3::uuid AND r.status<>'RETIRED' AND v.review_status='PENDING')
    + (SELECT count(*) FROM monitor_config_combinations c WHERE c.organization_id=$1 AND c.project_id=$2 AND c.rule_id=$3::uuid
         AND c.status='CANDIDATE' AND c.expires_at > now())::int AS n`, [org, project, n.target.id])).rows[0]?.n ?? 0);
  if (n.target.type === "collector") return Number((await asMember(tx, userId, t => t.query<{ n: number }>(`SELECT
      (SELECT count(*) FROM collectors k JOIN collector_versions v ON v.organization_id=k.organization_id AND v.project_id=k.project_id
         AND v.collector_id=k.id AND v.version=k.current_version WHERE k.organization_id=$1 AND k.project_id=$2 AND k.id=$3::uuid
         AND k.status<>'RETIRED' AND v.review_status='PENDING')
    + (SELECT count(*) FROM monitor_setting_asks a WHERE a.organization_id=$1 AND a.project_id=$2 AND a.user_id=$4 AND a.status='OPEN'
         AND a.kind='cadence.change' AND a.object_key='monitor.cadence_seconds:' || $3::text)::int AS n`, [org, project, n.target.id, userId]))).rows[0]?.n ?? 0);
  if (n.target.type !== "task") return 0;
  return Number((await asMember(tx, userId, t => t.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM monitor_confirmations WHERE organization_id=$1 AND project_id=$2 AND user_id=$3
      AND task_id=$4::uuid AND state='PENDING' AND expires_at > clock_timestamp()`,
    [tx.scope.organizationId, tx.scope.projectId, userId, n.target.id],
  ))).rows[0]?.n ?? 0);
}

export async function tellNotice(tx: StoreTransaction, n: NoticeEvent, options: { users?: string[]; now?: Date } = {}): Promise<TellResult> {
  const tier = noticeTier(n.event);
  if (tier.tier === "silent") {
    await appendAudit(tx, { action: "notice.silent", objectType: n.target.type, objectId: n.target.id, outcome: "SUCCEEDED",
      details: { event: n.event, version: String(n.version), ...(n.detail ? { detail: n.detail.slice(0, 500) } : {}) } });
    return { told: "silent" };
  }
  // Alerts, results and cards keep their own paths; only the NOTICE route is written here.
  if (tier.route !== "NOTICE") return { told: "elsewhere" };
  const key = noticeDedupeKey(n);
  const now = options.now ?? new Date();
  const body = (n.detail ?? "").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim().slice(0, 2000);
  let created = 0, merged = 0, repeated = 0;
  for (const userId of await recipients(tx, options.users)) {
    const owner = [tx.scope.organizationId, tx.scope.projectId, userId];
    // Told once: the key is on its own row, or on the row it was merged into.
    const seen = await tx.query(`SELECT 1 FROM monitor_reminders WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND dedupe_key=$4
      UNION ALL SELECT 1 FROM audit_log WHERE organization_id=$1 AND project_id=$2 AND action='notice.merged'
        AND details->>'userId'=$3 AND details->>'key'=$4 LIMIT 1`, [...owner, key]);
    if (seen.rowCount) { repeated++; continue; }
    // A sub-Bot's answers by moni add up on one line for as long as it is unread; everything else merges within 10 s.
    const windowStart = n.event === "MONI_ANSWERED" ? new Date(0) : new Date(now.getTime() - MERGE_WINDOW_MS);
    const open = (await tx.query<{ id: string; merged: number; body: string }>(
      `SELECT id, merged_count AS merged, body FROM monitor_reminders WHERE organization_id=$1 AND project_id=$2 AND user_id=$3
        AND kind='NOTICE' AND target_type=$4 AND target_id=$5 AND notice_event=$6 AND state<>'READ' AND created_at >= $7
        ORDER BY created_at DESC LIMIT 1 FOR UPDATE`, [...owner, n.target.type, n.target.id, n.event, windowStart],
    )).rows[0];
    const waiting = await waitingOn(tx, n, userId);
    if (open) {
      const count = open.merged + 1;
      const nextBody = body ? (open.body ? `${open.body}\n${body}` : body).slice(-2000) : open.body;
      await tx.query(`UPDATE monitor_reminders SET merged_count=$2, title=$3, body=$4, state='GENERATED', updated_at=clock_timestamp()
        WHERE id=$1`, [open.id, count, noticeLine(n, count, waiting), nextBody]);
      // The merged key is kept in the audit so a repeat of it is still told only once.
      await appendAudit(tx, { action: "notice.merged", objectType: "reminder", objectId: open.id, outcome: "SUCCEEDED", details: { userId, key } });
      merged++;
      continue;
    }
    // 定法 18: in the member's quiet hours the line still shows at once, only without sound (the 静音 mark), and it
    // is not sent to any channel, then or later. Settings are per member: each recipient's own are read (roles review
    // P0-1: a line the worker tells is for real members, never for the worker's own scope).
    // A 细查 the owner must look at is a card (要你看), and cards still ring in quiet hours.
    const quiet = !DECISION_NOTICES.has(n.event) && await asMember(tx, userId, t => quietNow(t, now));
    const reminderId = randomUUID();
    const inserted = await tx.query(
      `INSERT INTO monitor_reminders (id, organization_id, project_id, user_id, kind, dedupe_key, title, body, target_type, target_id, notice_event,
         task_id, event_id, quiet)
       VALUES ($1,$2,$3,$4,'NOTICE',$5,$6,$7,$8,$9,$10,$11,$12,$13)
       ON CONFLICT (organization_id, project_id, user_id, dedupe_key) DO NOTHING`,
      [reminderId, ...owner, key, noticeLine(n, 1, waiting), body, n.target.type, n.target.id, n.event,
        n.target.type === "task" ? n.target.id : null, n.target.type === "event" ? n.target.id : null, quiet],
    );
    // The member's channels get it from the relay (channels.ts), which every told thing reaches the same way.
    if (inserted.rowCount) created++;
    else repeated++;
  }
  return { told: "notice", created, merged, repeated };
}

/**
 * The shared count of outstanding approvals and questions. A stopped task is a report,
 * even though rework instructions still use the versioned confirmation API.
 * - main: tool approvals moni asked for itself (monitor_tool_calls.approval_task_id) that wait on the owner;
 * - tasks: the owner's other tasks waiting on them (NEEDS_CONFIRM, or an open card on the task);
 * - anomalies: one per unanswered UNKNOWN triage card, independent of event view receipts;
 * - monitors: monitor drafts to review (rule / collector current version PENDING) plus open data-source gaps.
 */
/** 定法 20: a draft version (alias) on the source of a plugin whose install ask is at stage 3b: that ask counts it. */
const OF_DRAFT_ASK = (v: string) => `EXISTS (SELECT 1 FROM monitor_setting_asks a JOIN monitor_plugins p ON p.organization_id=a.organization_id
    AND p.project_id=a.project_id AND p.user_id=a.user_id AND p.id=a.object_key
  WHERE a.organization_id=$1 AND a.project_id=$2 AND a.user_id=$3 AND a.kind='plugin.install' AND a.status='OPEN' AND a.stage='draft'
    AND p.capability_id::text=${v}.definition->>'capabilityId')`;

/** Design (taskListHtml): every waiting thing as one row, with what it is; the four counts are made from these rows. */
export async function pendingItems(tx: StoreTransaction): Promise<PendingItem[]> {
  const owner = [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId];
  return (await tx.query<PendingItem>(
    `WITH waiting AS (
       SELECT t.id, t.title, t.updated_at, cards.keys, EXISTS (SELECT 1 FROM monitor_tool_calls c WHERE c.organization_id=t.organization_id AND c.project_id=t.project_id
                AND c.user_id=t.user_id AND c.approval_task_id=t.id) AS own
         FROM monitor_tasks t
         -- One row per task, even if the owner receives two separate questions before answering either.
         CROSS JOIN LATERAL (
           SELECT array_agg('confirmation:' || c.id::text ORDER BY c.id) AS keys FROM monitor_confirmations c
            WHERE c.organization_id=t.organization_id AND c.project_id=t.project_id AND c.user_id=t.user_id
              AND c.task_id=t.id AND c.task_revision=t.revision AND c.action<>'rework.extend'
              AND c.state='PENDING' AND c.expires_at > clock_timestamp()
         ) cards
        WHERE t.organization_id=$1 AND t.project_id=$2 AND t.user_id=$3 AND t.status NOT IN ('DONE','FAILED','CANCELLED')
          AND ((t.status='NEEDS_CONFIRM' AND COALESCE(t.native_run->'pending'->>'id','') NOT LIKE 'moni-rework:%') OR cards.keys IS NOT NULL))
     SELECT part, kind, id, title, "taskId", to_json(at) AS "updatedAt", keys AS "decisionKeys" FROM (
        SELECT 'main' AS part, 'task' AS kind, w.id::text AS id, w.title, w.id::text AS "taskId", w.updated_at AS at, w.keys FROM waiting w WHERE w.own
        -- D8-D10: moni's own asks (raise a limit, add a channel, stop a plugin, a slower check).
        UNION ALL SELECT 'main', 'ask', a.id::text, a.title, a.task_id::text, a.created_at, NULL FROM monitor_setting_asks a
          WHERE a.organization_id=$1 AND a.project_id=$2 AND a.user_id=$3 AND a.status='OPEN'
            AND a.kind IN ('budget.raise','cadence.change','channel.add','channel.enable','plugin.disable','plugin.upgrade')
        -- Roles review P1-5: the open revoke card ("撤回哪一次", the plan's own example of moni 要你定的); one at most.
        UNION ALL SELECT 'main', 'revoke', rc.id::text, '撤回哪一次改动', NULL, rc.created_at, NULL FROM monitor_revoke_cards rc
          WHERE rc.organization_id=$1 AND rc.project_id=$2 AND rc.user_id=$3 AND rc.status='OPEN'
        -- OPT-04: pending local delivery cases converge into the same unified pending decision count.
        UNION ALL SELECT 'main', 'ask', lc.id::text,
          left(COALESCE(NULLIF(trim(lc.problem), ''), NULLIF(trim(lc.plan->>'title'), ''), NULLIF(trim(lc.plan->>'summary'), ''),
            CASE lc.plan->>'method' WHEN 'collect_merge' THEN '允许读取收表文件夹并跟进'
              WHEN 'compare' THEN '允许读取报价文件夹并跟进' ELSE '本地核对等你决定' END), 200),
          NULL, COALESCE(lc.checked_at, lc.reminded_at, lc.next_at, ct.created_at, clock_timestamp()),
          ARRAY['local_case:' || lc.id::text]
          FROM monitor_local_cases lc
          LEFT JOIN monitor_chat_turns ct ON ct.organization_id=lc.organization_id AND ct.project_id=lc.project_id
            AND ct.user_id=lc.user_id AND ct.id=lc.id
          WHERE lc.organization_id=$1 AND lc.project_id=$2 AND lc.user_id=$3 AND lc.state='pending' AND (lc.until_at IS NULL OR lc.until_at>clock_timestamp())
        UNION ALL SELECT 'tasks', 'task', w.id::text, w.title, w.id::text, w.updated_at, w.keys FROM waiting w WHERE NOT w.own
        -- R3 P2-3 (092): a done task whose file changed after the pass waits on the owner's pick (用哪份), once, as that task.
        UNION ALL SELECT 'tasks', 'task', t.id::text, t.title, t.id::text, t.updated_at, NULL FROM monitor_tasks t
          WHERE t.organization_id=$1 AND t.project_id=$2 AND t.user_id=$3 AND t.status='DONE'
            AND EXISTS (SELECT 1 FROM monitor_delivery_snapshots s WHERE s.organization_id=t.organization_id AND s.project_id=t.project_id
              AND s.user_id=t.user_id AND s.task_id=t.id AND s.revision=t.revision AND s.changed AND s.choice IS NULL)
        -- 定法 22: a task stopped on a tool that is off, unless its task already waits (it is the same thing).
        UNION ALL SELECT CASE WHEN a.task_id IS NULL THEN 'main' ELSE 'tasks' END, 'ask', a.id::text, a.title, a.task_id::text, a.created_at, NULL FROM monitor_setting_asks a
          WHERE a.organization_id=$1 AND a.project_id=$2 AND a.user_id=$3 AND a.status='OPEN'
            AND a.kind='tool.blocked' AND (a.task_id IS NULL OR a.task_id NOT IN (SELECT id FROM waiting))
        UNION ALL SELECT 'anomalies', 'triage', i.id::text, '这条判不了 · ' || i.object_ref, NULL, i.updated_at, NULL
          FROM monitor_event_investigations i
          WHERE i.organization_id=$1 AND i.project_id=$2 AND i.user_id=$3 AND i.verdict='UNKNOWN' AND i.owner_choice IS NULL
        UNION ALL SELECT 'monitors', 'rule', r.id::text, r.name, NULL, r.updated_at, NULL FROM rules r JOIN rule_versions v ON v.organization_id=r.organization_id AND v.project_id=r.project_id
           AND v.rule_id=r.id AND v.version=r.current_version
          WHERE r.organization_id=$1 AND r.project_id=$2 AND r.status<>'RETIRED' AND v.review_status='PENDING' AND NOT ${OF_DRAFT_ASK("v")}
        UNION ALL SELECT 'monitors', 'collector', k.id::text, k.name, NULL, k.updated_at, NULL FROM collectors k JOIN collector_versions v ON v.organization_id=k.organization_id AND v.project_id=k.project_id
           AND v.collector_id=k.id AND v.version=k.current_version
          WHERE k.organization_id=$1 AND k.project_id=$2 AND k.status<>'RETIRED' AND v.review_status='PENDING' AND NOT ${OF_DRAFT_ASK("v")}
        UNION ALL SELECT 'monitors', 'gap', g.id::text, g.title, NULL, g.updated_at, NULL FROM gaps g WHERE g.organization_id=$1 AND g.project_id=$2 AND g.status IN ('OPEN','RECHECKING')
        -- 定法 20: installing a plugin is the missing source's one thing; only an install with no gap counts on its own.
        -- At stage 3b (draft) the gap is closed and the ask is that same thing until its draft is reviewed; the draft's
        -- own versions are not counted again above.
        UNION ALL SELECT 'monitors', 'plugin', a.id::text, a.title, NULL, a.created_at,
          CASE WHEN a.gap_id IS NOT NULL THEN ARRAY['gap:' || a.gap_id::text] END FROM monitor_setting_asks a
          WHERE a.organization_id=$1 AND a.project_id=$2 AND a.user_id=$3 AND a.status='OPEN'
            AND a.kind='plugin.install' AND (a.gap_id IS NULL OR NOT EXISTS (SELECT 1 FROM gaps g WHERE g.organization_id=$1 AND g.project_id=$2
              AND g.id=a.gap_id AND g.status IN ('OPEN','RECHECKING')))
        -- D9: a monitor whose source plugin was stopped shows 数据中断 (its rule is kept) and waits on the owner.
        UNION ALL SELECT 'monitors', 'source-off', c.id::text, c.name, NULL, c.updated_at, NULL FROM collectors c JOIN collector_versions v ON v.organization_id=c.organization_id AND v.project_id=c.project_id
             AND v.collector_id=c.id AND v.version=c.running_version
           JOIN monitor_plugins p ON p.organization_id=c.organization_id AND p.project_id=c.project_id AND p.user_id=$3
             AND p.capability_id::text=v.definition->>'capabilityId' AND p.status='DISABLED'
          WHERE c.organization_id=$1 AND c.project_id=$2 AND c.status='ACTIVE'
      ) x ORDER BY at, id`,
    owner,
  )).rows;
}

/** The four counts, made from pendingItems (so a row and the number it adds to never disagree). */
export async function pendingDecisions(tx: StoreTransaction): Promise<PendingSplit> {
  return pendingFromItems(await pendingItems(tx));
}
