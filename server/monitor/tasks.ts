import { recordWatchCommitment, retireWatchCommitment } from "./task-commitments.ts";
import { RESEARCH_NAME, researchTaskSql } from "./research-lookup.ts";
import { BARE_REPLY, CHOICE_REPLY, taskGoal, HISTORY_LABEL, REQUEST_START, scopedBrief, TABLE_BACK, COMPLETE_TABLE, tableLines, taskInstruction, trimRequest } from "./task-handoff.ts";
import { randomUUID } from "node:crypto";
import type { StoreTransaction } from "./store/types.ts";
import { appendAudit, enqueueJob } from "./store/repositories.ts";
import { requestDigest, SECRET } from "../routes/monitor/shared.ts";
import { CONFIRMATION_CATEGORY, cardTarget, confirmationTarget, type ConfirmationRequest, taskGrants, taskReadOffer, optionalTaskRead, revokeGrant } from "./authorization.ts";
import type { ChatAction } from "../../web/monitor/src/chat-contract.ts";
import {
  dailyScheduleText, DEFAULT_ASSISTANT_NAME, REVISE_TOO_LONG, type AcceptTaskBody, type SessionList, type SessionView, type TaskChanges,
  type TaskCommandBody, type TaskCommandView, type TaskConfirmationExplain, type TaskCounts, type TaskStatus, type TaskStepView, type TaskView,
  type TaskWorkView, type ScheduledMonitor, type ScheduleChange,
} from "../../web/monitor/src/task-contract.ts";
import { workFor } from "./work-items.ts";
import { checkName } from "./managed-bots/acceptance.ts";
import type { Check } from "./managed-bots/spec.ts";
import { followView, WATCH_ENDED } from "./follow-links.ts";
import { revisionBase, type DeliveredFile, type TaskInput } from "./task-inputs.ts";
import type { TaskGoalRef, TaskReportView } from "../../web/monitor/src/ledger-contract.ts";

// PA-01 store: tasks, sessions and the main Bot's name. Every query is scoped
// to the member by RLS and by explicit owner columns.

export const TASK_DISPATCH = "task.dispatch";
export const TASK_REFRESH = "task.refresh";
export const TASK_PAUSE = "task.pause";
// PA-05 (managed-bots/runner.ts): plan and bind, independent acceptance,
// correction after a miss, and the reclaim sweep.
export const TASK_ASSIGN = "task.assign";
export const TASK_CHECK = "task.check";
export const TASK_IMPROVE = "task.improve";
// R9: the main Bot answers a sub-Bot's question from the brief and the main-session context, or passes it to the owner.
export const TASK_ANSWER = "task.answer";
// Design round 11: moni writes the one plain line on a "子 Bot 说做不下去" card from the sub-Bot's words.
export const TASK_CARD = "task.card";
export const TASK_PLAIN = "task.plain";
// 2026-12-17: moni names a task from its content when the plan could not (the model was down) or the title is a bare reply.
export const TASK_TITLE = "task.title";
export const MANAGED_SWEEP = "managed.sweep";
// Tool registry (bot_create, bot_configure): create and trial-run one sub-Bot version that no task is waiting for.
export const MANAGED_CREATE = "managed.create";
// R5 line U: a passed monitor re-runs its frozen command checks (no model call).
export const TASK_WATCH = "task.watch";
export const MANAGED_JOB_KINDS = [TASK_ASSIGN, TASK_CHECK, TASK_IMPROVE, TASK_ANSWER, TASK_CARD, TASK_PLAIN, TASK_TITLE, MANAGED_SWEEP, TASK_WATCH, MANAGED_CREATE] as const;
export const DEFAULT_WATCH_MINUTES = 10;
export const TASK_JOB_KINDS = [TASK_DISPATCH, TASK_REFRESH, TASK_PAUSE, ...MANAGED_JOB_KINDS] as const;
// R5 line H: the task loop only sends, polls and stops. Acceptance checks and
// trial runs (a frozen command may run 300 s) go to their own check loops, so
// a pause or a change never waits behind them.
export const TASK_LOOP_KINDS = [TASK_DISPATCH, TASK_REFRESH, TASK_PAUSE] as const;
// R6 P1-11: monitor re-runs have their own loop, so slow monitors never hold up a new task's planning or acceptance.
export const TASK_CHECK_LOOP_KINDS = [TASK_ASSIGN, TASK_CHECK, TASK_IMPROVE, TASK_ANSWER, TASK_CARD, TASK_PLAIN, TASK_TITLE, MANAGED_SWEEP, MANAGED_CREATE] as const;
export const TASK_WATCH_LOOP_KINDS = [TASK_WATCH] as const;
// Pause and revise jobs are claimed before ordinary dispatches and polls (jobs.priority).
export const TASK_COMMAND_PRIORITY = 10;
// Dispatch waits (dependencies, a busy Bot) and refresh polls are bounded by
// time, not by the generic 8-claim limit.
export const TASK_JOB_MAX_ATTEMPTS = 1_000_000_000;

export function reject(statusCode: number, message: string): never {
  throw Object.assign(new Error(message), { statusCode });
}
const owner = (tx: StoreTransaction) => [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId] as const;
const scoped = "organization_id=$1 AND project_id=$2 AND user_id=$3";

export function validAssistantName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  // Same rule as the Bot settings form (assistant.ts validateAssistantName).
  const name = raw.normalize("NFKC").trim();
  const length = [...name].length;
  return length >= 1 && length <= 32 && !/[\p{Cc}\p{Cf}]/u.test(name) ? name : null;
}

export async function assistantName(tx: StoreTransaction): Promise<string> {
  const row = await tx.query<{ name: string | null }>(`SELECT name FROM monitor_assistant_profiles WHERE ${scoped}`, owner(tx));
  return row.rows[0]?.name ?? DEFAULT_ASSISTANT_NAME;
}

/**
 * The member's main Bot id, recorded once in monitor_assistant_profiles.
 * Without a record, the first current binding is chosen and written; a
 * concurrent first call keeps whichever was written first. A recorded Bot that
 * is no longer bound returns undefined: the main Bot never silently changes.
 */
export async function mainBotId(tx: StoreTransaction, origin: string): Promise<string | undefined> {
  const bound = await tx.query<{ bot_id: string }>(`SELECT bot_id FROM monitor_native_bots WHERE ${scoped} AND origin=$4
    ORDER BY created_at,bot_id`, [...owner(tx), origin]);
  const ids = bound.rows.map(r => r.bot_id);
  let recorded = (await tx.query<{ main_bot_id: string | null }>(
    `SELECT main_bot_id FROM monitor_assistant_profiles WHERE ${scoped}`, owner(tx))).rows[0]?.main_bot_id ?? null;
  if (!recorded && ids[0]) {
    recorded = (await tx.query<{ main_bot_id: string }>(`INSERT INTO monitor_assistant_profiles(organization_id,project_id,user_id,main_bot_id)
        VALUES ($1,$2,$3,$4) ON CONFLICT (organization_id,project_id,user_id)
        DO UPDATE SET main_bot_id=coalesce(monitor_assistant_profiles.main_bot_id,excluded.main_bot_id),updated_at=clock_timestamp()
      RETURNING main_bot_id`, [...owner(tx), ids[0]])).rows[0]!.main_bot_id;
    await appendAudit(tx, { action: "assistant.main_bot.recorded", objectType: "assistant", objectId: "main", outcome: "SUCCEEDED",
      details: { botId: recorded } });
  }
  return recorded && ids.includes(recorded) ? recorded : undefined;
}

export async function renameAssistant(tx: StoreTransaction, raw: unknown): Promise<string> {
  const name = validAssistantName(raw);
  if (!name) reject(400, "名称需为 1 到 32 个字，且不能包含控制字符。");
  const before = await assistantName(tx);
  await tx.query(`INSERT INTO monitor_assistant_profiles(organization_id,project_id,user_id,name) VALUES ($1,$2,$3,$4)
    ON CONFLICT (organization_id,project_id,user_id) DO UPDATE SET name=excluded.name,updated_at=clock_timestamp()`, [...owner(tx), name]);
  await appendAudit(tx, { action: "assistant.rename", objectType: "assistant", objectId: "main", outcome: "SUCCEEDED",
    details: { from: before, to: name } });
  return name;
}

/** R7: how many of the current attempt's newest steps a task view carries. */
export const TASK_STEPS_MAX = 30;
// Keep the original positions for step links and audit lookups. Count and limit
// after removing transport receipts, including in already archived attempts.
export type TimelineSteps = { count: number; items: { position: number; entry: unknown }[] };
export function timelineStepsSql(column: string, limit: number) {
  return `(SELECT jsonb_build_object('count',coalesce(max(total),0),'items',
      coalesce(jsonb_agg(jsonb_build_object('position',pos,'entry',s) ORDER BY pos),'[]'::jsonb))
    FROM (SELECT s,pos,count(*) OVER () AS total
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(${column})='array' THEN ${column} ELSE '[]'::jsonb END)
        WITH ORDINALITY AS x(s,pos)
      WHERE coalesce(s->>'label','') NOT IN ('收到请求','已返回结果') OR s ?| array['tool','target','result','summary']
      ORDER BY pos DESC LIMIT ${limit}) visible)`;
}
const text = (v: unknown, max: number) => typeof v === "string" && v.trim() ? v.replace(/[\0-\x08\x0b-\x1f]/g, "").trim().slice(0, max) : undefined;
/** R7: a stored step (native-run sourceSteps) as TaskStepView; anything malformed is dropped. */
export function stepView(raw: unknown): TaskStepView | undefined {
  if (!raw || typeof raw !== "object") return;
  const s = raw as Record<string, unknown>;
  const label = text(s.label, 60);
  if (!label || typeof s.at !== "number" || !Number.isFinite(s.at)) return;
  const out: TaskStepView = { at: s.at, label };
  for (const [k, max] of [["tool", 80], ["target", 160], ["result", 20], ["summary", 160]] as const) {
    const v = text(s[k], max);
    if (v) out[k] = v;
  }
  return out;
}

interface ConfirmationRow {
  presentation: import("../../web/monitor/src/chat-contract.ts").QuestionCard | null;
  id: string; revision: number; createdAt: string; expiresAt: string; action: string; request: ConfirmationRequest | null;
}
interface TaskRow {
  research: boolean; main_query: boolean;
  progress_at: Date | null;
  changed_after_pass: boolean;
  timeline: TimelineSteps; workspace_path: string | null; approval: TaskConfirmationExplain | null;
  id: string; receipt: string; title: string; status: TaskStatus; acceptance: TaskView["acceptance"];
  revision: number; attempt: number; owner_kind: "main" | "sub"; managed_bot_id: string | null; bot_name: string | null;
  chat_id: string | null; parent_chat_id: string | null; depends_on: string[]; summary: string;
  created_at: Date; updated_at: Date;
  confirmation: ConfirmationRow | null;
  confirmations: ConfirmationRow[] | null;
  pending: ChatAction | null;
  last_confirmation: { id: string; state: NonNullable<TaskView["lastConfirmation"]>["state"]; reason: string | null; at: string } | null;
  evidence: { revision: number; verdict: "PASSED" | "FAILED"; checks: AcceptanceCheckView[]; checkedAt: string } | null;
  archived: { kind?: string; revision: number; attempt?: number | null; status?: string; summary?: string; at: string }[];
  kind: "task" | "monitor" | "triage.run"; watch_every_minutes: number | null; watch_state: WatchState | null; request: string; original_request: string | null; handoff: { brief: string | null; mismatch: Check[] | null } | null; result_chat_id: string | null; brief: string | null;
  goal?: TaskGoalRef | null;
  report?: TaskReportView | null;
  /** D2: a triage task (a 细查 section of the standing 细查记录). */
  triage: boolean;
  /** 定法 22: the task stopped on a tool the owner turned off (its 打开它 / 换个做法 card). */
  tool_blocked: { askId: string; tool: string } | null;
}

/** PA-21: a report row as TaskReportView (alias r). */
export const REPORT_JSON = `jsonb_build_object('attempt',r.attempt,'status',r.status,'source',r.source,'why',r.why,'whyClipped',r.why_clipped,
  'summary',r.summary,'clipped',r.clipped,'artifacts',r.artifacts,'at',r.created_at)`;
// PA-21: the goal of a task handed over with others (two or more items), and the
// sub-Bot's report on its current attempt; read only with the ledger on.
const GOAL_COLUMN = `,(SELECT jsonb_build_object('id',g.id,'title',g.title,'total',n.total) FROM monitor_work_goals g
     CROSS JOIN LATERAL (SELECT count(*)::int AS total FROM monitor_tasks x WHERE x.organization_id=t.organization_id
       AND x.project_id=t.project_id AND x.user_id=t.user_id AND x.goal_id=t.goal_id) n
    WHERE g.organization_id=t.organization_id AND g.project_id=t.project_id AND g.user_id=t.user_id AND g.id=t.goal_id
      AND n.total>=2) AS goal,
  (SELECT ${REPORT_JSON} FROM monitor_task_reports r WHERE r.organization_id=t.organization_id AND r.project_id=t.project_id
     AND r.user_id=t.user_id AND r.task_id=t.id AND r.task_revision=t.revision AND r.attempt=t.attempt) AS report`;

/** What the last watch run of a monitor found (monitor_tasks.watch_state). */
// Liveliness v1: ended = the time the owner wrote has passed (follow-links.ts endWatchIfDue); the checks stopped for good.
export interface WatchState { brief?: import("./scheduled-research.ts").DailyDelivery; digest?: import("./github-digest.ts").Digest; runs: number; changeRun?: number; lastRunAt?: string; lastOk?: boolean; lastDetail?: string; paused?: boolean; nextAt?: string; ended?: "deadline" }

function monitorView(row: Pick<TaskRow, "kind" | "watch_every_minutes" | "watch_state" | "status" | "acceptance">): TaskView["monitor"] {
  if (row.kind !== "monitor") return undefined;
  const w = row.watch_state ?? { runs: 0 };
  const watching = row.status === "DONE" && row.acceptance === "PASSED" && !w.paused && !w.ended;
  return { everyMinutes: row.watch_every_minutes ?? DEFAULT_WATCH_MINUTES,
    ...(w.brief ? {dailyAt:w.brief.at,...("reminder" in w.brief ? {dailyReminder:true} : {publicBrief:true})} : w.digest ? { dailyAt:w.digest.at } : {}), watching, runs: w.runs ?? 0, ...(w.paused ? { paused: true } : {}), ...(w.ended ? { ended: true } : {}),
    ...(w.lastRunAt ? { lastRunAt: w.lastRunAt } : {}), ...(typeof w.lastOk === "boolean" ? { lastOk: w.lastOk } : {}),
    ...(w.lastDetail ? { lastDetail: w.lastDetail.slice(0, 300) } : {}),
    ...(w.nextAt && watching ? { nextAt: w.nextAt } : {}) };
}

type AcceptanceCheckView = NonNullable<TaskView["acceptanceEvidence"]>["checks"][number];
type TaskArchiveEntry = NonNullable<TaskView["archived"]>[number];
const ARCHIVE_REASONS = ["superseded", "late_receipt", "paused"] as const;
function archivedView(rows: TaskRow["archived"]): TaskArchiveEntry[] {
  return rows.filter(e => (ARCHIVE_REASONS as readonly string[]).includes(e.kind ?? "")).map(e => ({
    revision: e.revision, attempt: Number.isInteger(e.attempt) ? e.attempt! : 0, reason: e.kind as TaskArchiveEntry["reason"],
    ...(e.summary || e.status ? { summary: (e.summary || e.status)!.slice(0, 500) } : {}), at: new Date(e.at).toISOString() }));
}
const TASK_COLUMNS = `${researchTaskSql} AS research,t.native_run->>'mainTurn' IS NOT NULL AS main_query,t.id,t.receipt,t.title,t.status,t.acceptance,t.revision,t.attempt,t.owner_kind,t.managed_bot_id,
  t.chat_id,t.parent_chat_id,t.depends_on,t.summary,t.created_at,t.updated_at,t.native_run->'pending' AS pending,t.native_run->'approval' AS approval,
  t.kind,t.watch_every_minutes,
  CASE WHEN t.status IN ('QUEUED','NEEDS_CONFIRM') AND t.kind NOT IN ('monitor','triage.run')
    AND NOT EXISTS (SELECT FROM monitor_task_plans ap WHERE ap.organization_id=t.organization_id AND ap.project_id=t.project_id
      AND ap.user_id=t.user_id AND ap.task_id=t.id AND ap.task_revision=t.revision AND ap.status IN ('SENDING','SENT'))
    THEN (SELECT max(ev.at) FROM monitor_task_events ev WHERE ev.organization_id=t.organization_id AND ev.project_id=t.project_id
      AND ev.user_id=t.user_id AND ev.task_id=t.id AND ev.revision=t.revision AND ev.attempt=t.attempt) END AS progress_at,
  CASE WHEN t.status='DONE' AND t.watch_until<=clock_timestamp() THEN coalesce(t.watch_state,'{}'::jsonb)||'{"ended":"deadline","nextAt":null}'::jsonb
    ELSE t.watch_state END AS watch_state,t.workspace_path,
  t.kind='triage.run' AS triage,
  EXISTS (SELECT 1 FROM monitor_delivery_snapshots s WHERE s.organization_id=t.organization_id AND s.project_id=t.project_id AND s.user_id=t.user_id
    AND s.task_id=t.id AND s.revision=t.revision AND s.changed AND s.choice IS NULL) AND t.status='DONE' AS changed_after_pass,
  (SELECT jsonb_build_object('askId',a.id,'tool',a.payload->>'tool') FROM monitor_setting_asks a WHERE a.organization_id=t.organization_id
     AND a.project_id=t.project_id AND a.user_id=t.user_id AND a.task_id=t.id AND a.kind='tool.blocked' AND a.status='OPEN'
    ORDER BY a.created_at LIMIT 1) AS tool_blocked,
  ${timelineStepsSql("t.native_run->'steps'", TASK_STEPS_MAX)} AS timeline,
  coalesce((SELECT left(r.spec,1000) FROM monitor_task_revisions r WHERE r.organization_id=t.organization_id AND r.project_id=t.project_id
     AND r.user_id=t.user_id AND r.task_id=t.id AND r.revision=t.revision),'') AS request,
  (SELECT r.result_chat_id FROM monitor_task_revisions r WHERE r.organization_id=t.organization_id AND r.project_id=t.project_id
    AND r.user_id=t.user_id AND r.task_id=t.id AND r.revision=t.revision) AS result_chat_id,
  CASE WHEN t.owner_kind='sub' AND t.revision>1 THEN
    (SELECT CASE WHEN length(r.spec)>1000 THEN left(r.spec,1000)||'…（已截断）' ELSE r.spec END
       FROM monitor_task_revisions r WHERE r.organization_id=t.organization_id AND r.project_id=t.project_id
         AND r.user_id=t.user_id AND r.task_id=t.id AND r.revision=1) END AS original_request,
  -- An early revision can be a question only. Keep the first delivered revision's
  -- final candidate, falling back to the first actual plan on older installations.
  CASE WHEN t.owner_kind='sub' THEN
    (SELECT jsonb_build_object('brief',p.output->'value'->'plan'->>'brief',
        'mismatch',CASE WHEN p.round>0 AND p.output->'value'->'plan'->'checks' <> a.checks THEN a.checks END)
     FROM monitor_task_plans p LEFT JOIN monitor_task_acceptance_criteria a
       ON a.organization_id=p.organization_id AND a.project_id=p.project_id AND a.user_id=p.user_id
       AND a.task_id=p.task_id AND a.task_revision=p.task_revision
     WHERE p.organization_id=t.organization_id AND p.project_id=t.project_id AND p.user_id=t.user_id
       AND p.task_id=t.id AND p.task_revision<=t.revision AND p.purpose='assign' AND p.status='DONE'
       AND p.output->'value'->'plan' IS NOT NULL
     ORDER BY (p.task_revision=(SELECT min(d.revision) FROM monitor_context_deliveries d
       WHERE d.organization_id=t.organization_id AND d.project_id=t.project_id AND d.user_id=t.user_id
         AND d.task_id=t.id AND d.receipt_state IN ('accepted','queued'))) DESC,
       p.task_revision,p.round DESC,p.seq DESC LIMIT 1) END AS handoff,
  (SELECT p.output->'value'->'plan'->>'brief' FROM monitor_task_plans p WHERE p.organization_id=t.organization_id AND p.project_id=t.project_id
     AND p.user_id=t.user_id AND p.task_id=t.id AND p.task_revision=t.revision AND p.purpose='assign' AND p.status='DONE'
    ORDER BY p.round DESC,p.seq DESC LIMIT 1) AS brief,
  (SELECT jsonb_build_object('id',c.id,'revision',c.task_revision,'createdAt',c.created_at,'expiresAt',c.expires_at,'action',c.action,'request',c.request,'presentation',c.presentation)
     FROM monitor_confirmations c
    WHERE c.organization_id=t.organization_id AND c.project_id=t.project_id AND c.user_id=t.user_id AND c.task_id=t.id
      AND c.task_revision=t.revision AND c.state='PENDING' AND c.expires_at>clock_timestamp()
      AND ((t.status='NEEDS_CONFIRM' AND c.request IS NULL AND c.action_digest=t.native_run->'pending'->>'id') OR c.request IS NOT NULL)
    ORDER BY (c.request IS NULL) DESC, c.created_at LIMIT 1) AS confirmation,
  -- Retest N9: every open card for this task (not only the first), so the task page can list and answer each.
  (SELECT coalesce(jsonb_agg(jsonb_build_object('id',c.id,'revision',c.task_revision,'createdAt',c.created_at,'expiresAt',c.expires_at,'action',c.action,'request',c.request,'presentation',c.presentation)
       ORDER BY (c.request IS NULL) DESC, c.created_at),'[]'::jsonb)
     FROM monitor_confirmations c
    WHERE c.organization_id=t.organization_id AND c.project_id=t.project_id AND c.user_id=t.user_id AND c.task_id=t.id
      AND c.task_revision=t.revision AND c.state='PENDING' AND c.expires_at>clock_timestamp()
      AND ((t.status='NEEDS_CONFIRM' AND c.request IS NULL AND c.action_digest=t.native_run->'pending'->>'id') OR c.request IS NOT NULL)) AS confirmations,
  (SELECT jsonb_build_object('id',l.id,'state',l.state,'reason',l.reason,'at',l.at) FROM (
     SELECT c.id, CASE WHEN c.state='REVOKED' THEN 'voided'
                 WHEN c.state='EXPIRED' OR (c.state IN ('PENDING','APPROVED') AND c.expires_at<=clock_timestamp()) THEN 'expired'
                 WHEN c.state='DENIED' OR c.decision->>'behavior'='deny' THEN 'rejected' ELSE 'approved' END AS state,
            CASE WHEN c.state='REVOKED' THEN coalesce(c.void_reason,'确认已作废')
                 WHEN c.state='EXPIRED' OR (c.state IN ('PENDING','APPROVED') AND c.expires_at<=clock_timestamp()) THEN '超过有效期未处理' END AS reason,
            CASE WHEN c.state='EXPIRED' OR (c.state IN ('PENDING','APPROVED') AND c.expires_at<=clock_timestamp()) THEN c.expires_at
                 ELSE coalesce(c.consumed_at,c.decided_at,c.created_at) END AS at, c.created_at
       FROM monitor_confirmations c
      WHERE c.organization_id=t.organization_id AND c.project_id=t.project_id AND c.user_id=t.user_id AND c.task_id=t.id
        AND NOT (c.state='PENDING' AND c.expires_at>clock_timestamp())) l
    ORDER BY l.at DESC, l.created_at DESC LIMIT 1) AS last_confirmation,
  (SELECT m.name FROM monitor_managed_bots m WHERE m.organization_id=t.organization_id
     AND m.project_id=t.project_id AND m.user_id=t.user_id AND m.id::text=t.managed_bot_id) AS bot_name,
  (SELECT jsonb_build_object('revision',a.task_revision,'verdict',a.verdict,'checks',a.checks,'checkedAt',a.checked_at)
     FROM monitor_task_acceptance_results a WHERE a.organization_id=t.organization_id AND a.project_id=t.project_id
       AND a.user_id=t.user_id AND a.task_id=t.id AND a.task_revision=t.revision ORDER BY a.checked_at DESC,a.attempt DESC LIMIT 1) AS evidence,
  (SELECT coalesce(jsonb_agg(e.item || jsonb_build_object('revision',r.revision) ORDER BY e.item->>'at'),'[]'::jsonb)
     FROM monitor_task_revisions r CROSS JOIN LATERAL jsonb_array_elements(r.archived) AS e(item)
    WHERE r.organization_id=t.organization_id AND r.project_id=t.project_id AND r.user_id=t.user_id AND r.task_id=t.id) AS archived`;

function taskView(row: TaskRow, mainName: string): TaskView {
  const brief = scopedBrief(row.brief);
  const originalBrief = row.revision > 1 && scopedBrief(row.handoff?.brief);
  const request = taskInstruction(row.request);
  const objective = taskGoal(row.title, request);
  return {
    id: row.id, ...(row.main_query ? { mainQuery: true } : {}), ...(row.research ? { publicLookup: true } : {}), ...(row.changed_after_pass ? { changedAfterPass: true as const } : {}), ...(row.triage ? { triage: true as const } : {}), receipt: row.receipt, title: row.title, status: row.status, acceptance: row.acceptance,
    revision: row.revision, attempt: row.attempt,
    owner: row.owner_kind === "main" ? { kind: "main", botId: null, name: mainName }
      : { kind: "sub", botId: row.managed_bot_id, name: row.research ? RESEARCH_NAME : row.bot_name ?? "子 Bot" },
    sessionId: row.owner_kind === "sub" ? row.chat_id : null, parentSessionId: row.parent_chat_id, dependsOn: row.depends_on, summary: row.status==="DONE" && row.watch_state?.ended==="deadline" ? WATCH_ENDED : row.summary, request,
    ...(objective !== request ? { objective } : {}),
    ...(row.result_chat_id ? { resultSessionId: row.result_chat_id } : {}),
    ...(row.original_request ? { originalRequest: taskInstruction(row.original_request) } : {}),
    ...(originalBrief ? { originalBrief: originalBrief.slice(0, 4000) } : {}),
    ...(row.handoff?.mismatch?.length ? { handoffMismatch: row.handoff.mismatch.map(checkName) } : {}),
    ...(brief ? { brief: brief.slice(0, 4000) } : {}),
    createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString(),
    ...(row.progress_at ? {progressAt:row.progress_at.toISOString()} : {}),
    ...(row.evidence ? { acceptanceEvidence: { revision: row.evidence.revision, verdict: row.evidence.verdict,
      checks: row.evidence.checks.map(c => ({ name: c.name, ok: c.ok, ...(c.detail ? { detail: c.detail } : {}) })),
      checkedAt: new Date(row.evidence.checkedAt).toISOString() } } : {}),
    ...(row.archived?.length && archivedView(row.archived).length ? { archived: archivedView(row.archived) } : {}),
    ...(row.confirmation ? confirmationView(row.confirmation, row.pending, row.approval) : {}),
    // Retest N9: when more than one card is open, the task page lists them all; each server-request card carries the
    // approval facts (native_run->approval), the native card its pending action. `confirmation` stays the first.
    ...((row.confirmations ?? []).length > 1 ? { confirmations: (row.confirmations ?? [])
      .flatMap(c => { const one = oneConfirmation(c, row.pending, c.request ? row.approval : null); return one ? [one] : []; }) } : {}),
    ...(row.last_confirmation ? { lastConfirmation: { id: row.last_confirmation.id, state: row.last_confirmation.state,
      ...(row.last_confirmation.reason ? { reason: row.last_confirmation.reason } : {}),
      at: new Date(row.last_confirmation.at).toISOString() } } : {}),
    ...(row.kind === "monitor" ? { monitor: monitorView(row)! } : {}),
    ...(row.goal ? { goal: row.goal } : {}),
    ...(row.report ? { report: { ...row.report, at: new Date(row.report.at).toISOString() } } : {}),
    ...(row.workspace_path ? { workspacePath: row.workspace_path } : {}),
    ...(row.tool_blocked ? { toolBlocked: row.tool_blocked } : {}),
    ...(row.timeline.count ? { steps: row.timeline.items.flatMap(s => stepView(s.entry) ?? []), stepCount: row.timeline.count } : {}),
  };
}

// An executor card carries its own action; a server-side request (扩权,
// 合并, 发布, 告警) is shown as a permission-like card that names its target.
function oneConfirmation(c: NonNullable<TaskRow["confirmation"]>, pending: ChatAction | null, explain: TaskConfirmationExplain | null): NonNullable<TaskView["confirmation"]> | undefined {
  const base = { ...(c.presentation && { presentation: c.presentation }), id: c.id, revision: c.revision, createdAt: new Date(c.createdAt).toISOString(), expiresAt: new Date(c.expiresAt).toISOString() };
  if (!c.request) {
    if (!pending) return undefined;
    const taskRead = taskReadOffer(pending);
    return { ...base, action: pending, category: CONFIRMATION_CATEGORY[c.action] ?? (pending.kind === "question" ? "question" : "permission"),
      target: cardTarget(pending), ...(taskRead && { taskRead }), ...(optionalTaskRead(pending) && { optionalRead: true }) };
  }
  const target = confirmationTarget(c.action, c.request);
  // Tool final audit P1-4: a tool approval's card says what, why, the effect and how to undo it in plain words.
  const scope = c.request.grant?.scope;
  return { ...base, ...(scope && "action" in scope && scope.action === "query" && { queryScope: target }),
    category: CONFIRMATION_CATEGORY[c.action]!, target, ...(explain && !c.request.grant ? { explain } : {}),
    action: { kind: "permission", id: c.id, turnId: "", tool: c.action, input: target, canAllow: true } };
}
function confirmationView(c: NonNullable<TaskRow["confirmation"]>, pending: ChatAction | null, explain: TaskConfirmationExplain | null = null): Pick<TaskView, "confirmation"> {
  const one = oneConfirmation(c, pending, explain);
  return one ? { confirmation: one } : {};
}

/** Page by open decision, independent of the recent-task limit. */
export async function pendingCards(tx: StoreTransaction, offset: number, limit: number, taskId?: string) {
  const result = await tx.query<TaskRow & { selected: string }>(`SELECT ${TASK_COLUMNS},due.id AS selected
    FROM monitor_tasks t JOIN monitor_confirmations due
      ON due.organization_id=t.organization_id AND due.project_id=t.project_id AND due.user_id=t.user_id
      AND due.task_id=t.id AND due.task_revision=t.revision
    WHERE t.organization_id=$1 AND t.project_id=$2 AND t.user_id=$3 AND ($4::uuid IS NULL OR t.id=$4)
      AND due.state='PENDING' AND due.expires_at>clock_timestamp()
      AND (due.request IS NOT NULL OR (t.status='NEEDS_CONFIRM' AND due.action_digest=t.native_run->'pending'->>'id'))
    ORDER BY due.created_at,due.id LIMIT $5 OFFSET $6`, [...owner(tx), taskId ?? null, limit, offset]);
  const main = await assistantName(tx);
  return result.rows.flatMap(row => {
    const t = taskView(row, main);
    const c = (t.confirmations ?? [t.confirmation]).find(c => c?.id === row.selected);
    return c ? [{ t, c }] : [];
  });
}

export async function getTask(tx: StoreTransaction, id: string): Promise<TaskView | undefined> {
  const result = await tx.query<TaskRow & { registration: string|null }>(`SELECT ${TASK_COLUMNS},
    CASE WHEN ${registrationSql} THEN (
      SELECT min(r.id::text) FROM monitor_requests r
      WHERE r.organization_id=t.organization_id AND r.project_id=t.project_id AND r.submitted_by=t.user_id AND r.source='chat'
        AND (r.id::text=t.native_run->>'monitorRequestId' OR r.task_id=t.id OR EXISTS (
          SELECT FROM audit_log a WHERE a.organization_id=t.organization_id AND a.project_id=t.project_id AND a.user_id=t.user_id
            AND a.action='request.create' AND a.object_type='request' AND a.object_id=r.id::text AND a.details->>'requestId'=t.request_id
        )) HAVING count(*)=1
    ) END AS registration FROM monitor_tasks t
    WHERE t.organization_id=$1 AND t.project_id=$2 AND t.user_id=$3 AND t.id=$4`, [...owner(tx), id]);
  if (!result.rows[0]) return undefined;
  const view = taskView(result.rows[0], await assistantName(tx));
  if (result.rows[0].registration) view.monitorRequestId = result.rows[0].registration;
  // Retest2 P2-1: the task's token use as the gateway last metered it, so the owner sees usage/budget on the task
  // page. `estimated` (P1-V3/N7): under kiro or mid-turn the number is the gateway's per-call estimate, shown as 估算.
  const meter = (await tx.query<{ used: number; budget: number; estimated: boolean }>(`SELECT thread_tokens AS used,token_budget AS budget,tokens_estimated AS estimated
    FROM monitor_tool_calls WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND task_id=$4 AND thread_tokens IS NOT NULL ORDER BY at DESC LIMIT 1`, [...owner(tx), id])).rows[0];
  if (meter) view.tokens = { used: meter.used, budget: meter.budget, left: Math.max(0, meter.budget - meter.used), estimated: meter.estimated };
  await withWork(tx, [view], await assistantName(tx));
  // Liveliness v1: the follow-up this task is part of, and whether it still holds (follow-links.ts).
  const follow = await followView(tx, id);
  if (follow) view.follow = follow;
  // Review P2-9: past the owner's time the check has ended, even before its next run writes it (endWatchIfDue).
  // shortcut: only this page; the task list (monitorView) says so once that run has ended it, within one interval.
  if (follow?.role === "check" && follow.ended === "deadline" && view.monitor?.watching) {
    const { nextAt: _next, ...monitor } = view.monitor;
    view.monitor = { ...monitor, watching: false, ended: true };
    view.summary = WATCH_ENDED;
  }
  return view;
}

/**
 * 2026-12-17: each task's work-item count and newest item (the list row's second line), from the same read as the
 * task page (work-items.ts). The list also refreshes queued tasks with a plan on incremental reads, since
 * planning and trials can start and finish without a change to the task's dispatch status.
 */
async function withWork(tx: StoreTransaction, views: TaskView[], mainName: string) {
  const work = await workFor(tx, views.map(v => v.id), mainName, false);
  for (const v of views) {
    const w = work.get(v.id);
    if (w?.latest?.line && v.status === "FAILED" && /^(主 Bot )?6 次都没排出能执行的安排/.test(v.summary)) v.summary = w.latest.line;
    if (w) v.work = { total: w.total, ...(w.latest ? { latest: w.latest } : {}) };
    const reviews = w?.groups.flatMap(g => g.items.flatMap(i => i.detail?.card?.review ?? []));
    if (reviews?.length) v.reviews = reviews;
  }
}

/** GET /tasks/:id/work: the task's work items, grouped by who did them. */
export async function taskWork(tx: StoreTransaction, id: string): Promise<TaskWorkView | undefined> {
  return (await workFor(tx, [id], await assistantName(tx))).get(id);
}

// R4 integration (line B2 PA-15 -> tasks): a monitoring rule set up for a task
// is linked with linkTaskMonitor; its alerts and recovery notices then name the task.
export { linkTaskMonitor } from "./local-reminders.ts";

export interface EventTask { taskId: string; receipt: string; revision: number; title: string; ruleId: string }
/**
 * The member's own task a monitoring event belongs to (through the rule version
 * it was judged by), or undefined. PA-16's "建立修复任务" starts from this; it
 * only reads and never changes the task.
 */
export async function taskForEvent(tx: StoreTransaction, eventId: string): Promise<EventTask | undefined> {
  return (await tx.query<EventTask>(`SELECT t.id AS "taskId", t.receipt, t.revision, t.title, link.rule_id AS "ruleId"
      FROM monitor_events e
      JOIN rule_versions rv ON rv.organization_id=e.organization_id AND rv.project_id=e.project_id AND rv.id=e.rule_version_id
      JOIN monitor_task_monitors link ON link.organization_id=rv.organization_id AND link.project_id=rv.project_id AND link.rule_id=rv.rule_id
      JOIN monitor_tasks t ON t.organization_id=link.organization_id AND t.project_id=link.project_id AND t.user_id=link.user_id AND t.id=link.task_id
     WHERE e.organization_id=$1 AND e.project_id=$2 AND link.user_id=$3 AND e.id=$4`, [...owner(tx), eventId])).rows[0];
}

// A task conversation can carry messages to the main Bot. The worker's own
// thread stays on monitor_tasks and must never be selected as a chat binding.
// h is the member-scoped monitor_chats row in each caller.
export const workerChatSql = `(h.kind='sub' AND h.legacy_at IS NULL AND h.task_id IS NOT NULL AND EXISTS (
  SELECT 1 FROM monitor_tasks linked WHERE linked.organization_id=h.organization_id
    AND linked.project_id=h.project_id AND linked.user_id=h.user_id AND linked.id=h.task_id
    AND linked.chat_id=h.id AND linked.owner_kind='sub'))`;
export const personalChatSql = `(h.kind='main' OR (h.kind='sub' AND h.owner_bot='main'
  AND h.task_id IS NULL AND h.legacy_at IS NULL) OR ${workerChatSql})`;

/**
 * The one long-lived main session. Concurrent callers get the same row (a
 * partial unique index allows one per member). Alerts created from now on are
 * routed to it through the existing pin intervals.
 */
export async function ensureMainSession(tx: StoreTransaction): Promise<string> {
  const keys = owner(tx);
  // Same lock as POST /chats/pin, so pin intervals never overlap.
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [requestDigest(["pin", ...keys])]);
  const existing = await tx.query<{ id: string }>(`SELECT id FROM monitor_chats WHERE ${scoped} AND kind='main'`, keys);
  if (existing.rows[0]) return existing.rows[0].id;
  const id = randomUUID();
  await tx.query(`INSERT INTO monitor_chats (organization_id,project_id,user_id,id,title,kind) VALUES ($1,$2,$3,$4,$5,'main')`,
    [...keys, id, "主会话"]);
  await tx.query(`WITH closed AS (
      UPDATE monitor_chat_pins SET ended_at=clock_timestamp() WHERE ${scoped} AND ended_at IS NULL RETURNING ended_at
    ) INSERT INTO monitor_chat_pins(organization_id,project_id,user_id,chat_id,pinned_at)
      VALUES ($1,$2,$3,$4,coalesce((SELECT ended_at FROM closed),clock_timestamp()))`, [...keys, id]);
  await appendAudit(tx, { action: "session.main.created", objectType: "chat", objectId: id, outcome: "SUCCEEDED" });
  return id;
}

/** 2026-12-17 (left 「+」): a new empty sub session the main Bot answers in (task_id and legacy_at stay NULL). */
export const NEW_SESSION_TITLE = "新会话";
/**
 * Creates it after the main session (so the start-up legacy marking never takes it) and never touches the main
 * session's messages, pin or tasks. The id comes from the member and requestId, so a retried click is one session.
 * Its Bot is bound on the first message, as for any chat.
 */
export async function createMainBotSession(tx: StoreTransaction, requestId: string): Promise<string> {
  const keys = owner(tx);
  await ensureMainSession(tx);
  const hex = requestDigest(["session", ...keys, requestId]);
  const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
  const made = await tx.query(`INSERT INTO monitor_chats (organization_id,project_id,user_id,id,title,kind,owner_bot)
    VALUES ($1,$2,$3,$4,$5,'sub','main') ON CONFLICT (id) DO NOTHING`, [...keys, id, NEW_SESSION_TITLE]);
  if (made.rowCount) await appendAudit(tx, { action: "session.sub.created", objectType: "chat", objectId: id, outcome: "SUCCEEDED" });
  else if (!(await tx.query(`SELECT 1 FROM monitor_chats WHERE ${scoped} AND id=$4 AND task_id IS NULL AND legacy_at IS NULL`, [...keys, id])).rowCount)
    reject(409, "请求编号已用于不同内容。");
  return id;
}

/**
 * PA-21: the goal one hand-over's tasks share (several items said in one
 * message). Idempotent by requestId, like the tasks it groups.
 */
export async function createGoal(tx: StoreTransaction, input: { requestId: string; title: string; chatId: string | null }): Promise<string> {
  const keys = owner(tx);
  const requestId = "chat:" + input.requestId;
  const title = input.title.trim().slice(0, 200) || "交办";
  const made = await tx.query<{ id: string }>(`INSERT INTO monitor_work_goals (organization_id,project_id,user_id,id,chat_id,request_id,title)
    VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (organization_id,project_id,user_id,request_id) DO NOTHING RETURNING id`,
    [...keys, randomUUID(), input.chatId, requestId, title]);
  return made.rows[0]?.id ?? (await tx.query<{ id: string }>(`SELECT id FROM monitor_work_goals WHERE ${scoped} AND request_id=$4`,
    [...keys, requestId])).rows[0]!.id;
}

// An in-thread lookup already has an executor. Record its receipt without a sub-session or dispatch job.
interface MainQueryReceipt {
  run: { mainTurn: string; monitorRequestId?: string; steps: unknown[] } | { digestTurn: string; steps: [] };
  status: "RUNNING" | "DONE" | "FAILED";
  summary: string;
  createdAt: Date;
  updatedAt: Date;
}

export async function acceptTask(tx: StoreTransaction, body: AcceptTaskBody, mainBot: string | null, goalId?: string, inline?: MainQueryReceipt, inputs:TaskInput[]=[]): Promise<{ task: TaskView; replayed: boolean }> {
  const keys = owner(tx);
  const digest = requestDigest(inputs.length ? {body,inputs} : body);
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [requestDigest(["task", ...keys, body.requestId])]);
  const old = await tx.query<{ id: string; request_digest: string }>(
    `SELECT id,request_digest FROM monitor_tasks WHERE ${scoped} AND request_id=$4`, [...keys, body.requestId]);
  if (old.rows[0]) {
    if (old.rows[0].request_digest !== digest) reject(409, "请求编号已用于不同内容。");
    return { task: (await getTask(tx, old.rows[0].id))!, replayed: true };
  }
  const message = trimRequest(body.message);
  if (!message || message.includes("\0") || message.length > 20_000) reject(400, "请输入有效的任务内容。");
  // R6 P2-16: a task's requirement goes to the main Bot, a sub-Bot and maybe a regression sample.
  if (SECRET.test(message)) reject(400, "请移除任务内容中的密码、密钥或令牌后重试。");
  // 2026-12-17 (T-000001「可以」): a bare reply never becomes a title; moni names the task from its content.
  const draft = body.title?.trim().slice(0, 48) || taskTitle(message);
  const title = BARE_REPLY.test(draft) || CHOICE_REPLY.test(draft) ? PENDING_TITLE : draft;
  if (title.includes("\0")) reject(400, "任务标题无效。");
  let parent: { id: string; bot_id: string | null; sub?: boolean };
  if (body.sessionId) {
    const found = await tx.query<{ id: string; bot_id: string | null; task_id: string | null; worker: boolean; sub: boolean }>(
      `SELECT id,bot_id,task_id,kind='sub' AND ${personalChatSql} AS sub,${workerChatSql} AS worker FROM monitor_chats h WHERE ${scoped} AND id=$4`, [...keys, body.sessionId]);
    if (!found.rows[0]) reject(404, "会话不存在或不可见。");
    if (found.rows[0].task_id && !found.rows[0].worker) reject(403, "无法在这个历史会话中交办任务。");
    parent = found.rows[0];
  } else {
    const id = await ensureMainSession(tx);
    parent = (await tx.query<{ id: string; bot_id: string | null }>(`SELECT id,bot_id FROM monitor_chats WHERE ${scoped} AND id=$4`, [...keys, id])).rows[0]!;
  }
  const dependsOn = body.dependsOn ?? [];
  if (dependsOn.length) {
    const seen = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM monitor_tasks WHERE ${scoped} AND id=ANY($4::uuid[])`, [...keys, dependsOn]);
    if (seen.rows[0]!.n !== new Set(dependsOn).size) reject(400, "依赖的任务不存在或不可见。");
  }
  const botId = parent.bot_id?.startsWith("native:") ? parent.bot_id : mainBot;
  const monitor = body.kind === "monitor";
  const every = body.everyMinutes ?? DEFAULT_WATCH_MINUTES;
  if (monitor && !(Number.isInteger(every) && every >= 1 && every <= 1440)) reject(400, "监控间隔需在 1 到 1440 分钟之间。");
  const id = randomUUID();
  // PA-21: a task accepted on its own is a one-item goal with the task's id.
  const goal = goalId ?? id;
  if (!goalId) await tx.query(`INSERT INTO monitor_work_goals (organization_id,project_id,user_id,id,chat_id,request_id,title)
    VALUES ($1,$2,$3,$4,$5,$6,$7)`, [...keys, id, parent.id, "task:" + id, title]);
  await tx.query(`INSERT INTO monitor_tasks (organization_id,project_id,user_id,id,request_id,request_digest,title,bot_id,
      chat_id,parent_chat_id,depends_on,summary,kind,watch_every_minutes,goal_id,status,attempt,native_run,created_at,updated_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::uuid[],$12,$13,$14,$15,$16,$17,$18::jsonb,
      coalesce($19::timestamptz,clock_timestamp()),coalesce($20::timestamptz,clock_timestamp()))`,
    [...keys, id, body.requestId, digest, title, botId, null, parent.id, dependsOn, inline?.summary ?? (botId ? "已受理，排队中" : "已受理，等待连接助手"),
      monitor ? "monitor" : body.kind === "triage.run" ? "triage.run" : "task", monitor ? every : null, goal,
      inline?.status ?? "QUEUED", inline ? 1 : 0, inline?.run ?? null, inline?.createdAt ?? null, inline?.updatedAt ?? null]);
  await tx.query(`INSERT INTO monitor_task_revisions (organization_id,project_id,user_id,task_id,revision,spec,request_id,created_at,reply_chat_id,file_inputs)
    VALUES ($1,$2,$3,$4,1,$5,$6,coalesce($7::timestamptz,clock_timestamp()),$8,$9)`,
    [...keys, id, message, body.requestId, inline?.createdAt ?? null, parent.sub && !inline ? parent.id : null,JSON.stringify(inputs)]);
  if (!inline) await enqueueDispatch(tx, { taskId: id, revision: 1, holderSeq: 0, attempt: 1 });
  await appendAudit(tx, { action: "task.accepted", objectType: "task", objectId: id, outcome: "SUCCEEDED",
    details: { requestId: body.requestId, parentSessionId: parent.id, dependsOn: dependsOn.length } });
  return { task: (await getTask(tx, id))!, replayed: false };
}

// verify: the dispatch result is unknown; look for the original send before
// anything is resent. retry: dispatches that failed before the message was sent.
// continueThread: a resume first continues in the paused thread (its context
// and workspace files are kept). commandId: the pause command being confirmed.
export type TaskJobPayload = {
  taskId: string; userId: string; revision: number; holderSeq: number; attempt: number; verify?: boolean; retry?: number;
  // B2: how many times this attempt's send was found missing upstream and resent with the same sendId.
  resend?: number;
  continueThread?: string; commandId?: string; afterSkippedRead?: boolean;
  // task.pause: what follows a confirmed stop. "revise" dispatches the new revision.
  then?: "pause" | "revise";
  // task.dispatch: why this attempt continues earlier work.
  // answer (PA-21): the owner answered the sub-Bot's question block; note carries question and answer.
  // relay (R9): the main Bot answered the sub-Bot's question; same revision and checks.
  reason?: "resume" | "revise" | "rework" | "answer" | "relay" | "skip";
  // task.dispatch with reason "rework": the main Bot's instruction and the evidence.
  note?: string;
  // task.improve: the correction round of this revision (1-based).
  round?: number;
  // task.plain: the card whose line moni writes, and when that card was made (the wait ends PLAIN_WAIT_MS later).
  cardId?: string; since?: number; cardVersion?: string;
};

// OpenMausBot accepts only client ids matching this (server/send-idempotency.ts);
// anything else is 400 "sendId must be a client-generated id".
export const SEND_ID = /^[A-Za-z0-9_-]{16,80}$/;
/** One upstream sendId per (task, revision, attempt): the same attempt always maps to the same id. */
export const sendIdOf = (p: Pick<TaskJobPayload, "taskId" | "revision" | "attempt">) => `${p.taskId}_r${p.revision}_a${p.attempt}`;
/** The task, revision and attempt a task sendId was made for; undefined for any other id. */
export function parseSendId(id: string): { taskId: string; revision: number; attempt: number } | undefined {
  const m = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})_r([1-9]\d{0,9})_a(\d{1,10})$/.exec(id);
  return m ? { taskId: m[1]!, revision: Number(m[2]), attempt: Number(m[3]) } : undefined;
}

export async function enqueueDispatch(tx: StoreTransaction, input: Omit<TaskJobPayload, "userId">, delayMs = 0, priority = 0) {
  const payload: TaskJobPayload = { ...input, userId: tx.scope.userId };
  await enqueueJob(tx, { id: randomUUID(), kind: TASK_DISPATCH, aggregateType: "task", aggregateId: input.taskId,
    dedupeKey: `${TASK_DISPATCH}:${input.taskId}:${input.revision}:${input.holderSeq}`, payload,
    maxAttempts: TASK_JOB_MAX_ATTEMPTS, ...(priority ? { priority } : {}), ...(delayMs ? { availableAt: new Date(Date.now() + delayMs) } : {}) });
}

export async function enqueueRefresh(tx: StoreTransaction, input: Omit<TaskJobPayload, "userId">, delayMs = 0) {
  await enqueueTaskJob(tx, TASK_REFRESH, input, delayMs);
}

async function enqueueTaskJob(tx: StoreTransaction, kind: string, input: Omit<TaskJobPayload, "userId">, delayMs = 0) {
  const payload: TaskJobPayload = { ...input, userId: tx.scope.userId };
  await enqueueJob(tx, { id: randomUUID(), kind, aggregateType: "task", aggregateId: input.taskId,
    dedupeKey: `${kind}:${input.taskId}:${input.revision}:${input.holderSeq}`, payload,
    maxAttempts: TASK_JOB_MAX_ATTEMPTS, ...(kind === TASK_PAUSE ? { priority: TASK_COMMAND_PRIORITY } : {}),
    ...(delayMs ? { availableAt: new Date(Date.now() + delayMs) } : {}) });
}

// Exported so the workbench fallback (web countTasks) is tested against it.
export const COUNT_KEYS: Record<TaskStatus, keyof TaskCounts> = {
  QUEUED: "queued", RUNNING: "running", PAUSING: "running", PAUSED: "paused", NEEDS_CONFIRM: "needsConfirm",
  CHECKING: "checking", DONE: "done", FAILED: "failed", UNKNOWN: "unknown", CANCELLED: "cancelled",
};

// A recurring delivery uses the task runner, but is managed as a monitor even
// when paused or cancelled. Exclude before LIMIT and from counts, never from
// the planner's active targets or the worker's visibility.
export const dailyMonitorSql = `(t.kind='monitor' AND coalesce(t.watch_state ?| array['brief','digest'],false))`;
// Registration receipts use the same inline executor as real main-chat
// queries. Before monitorRequestId, only registrations used the follow key
// with mainTurn (for a split, the dispatch ledger identifies the demand).
export const registrationSql = `(t.kind='task' AND t.status='DONE' AND t.native_run->>'mainTurn' IS NOT NULL AND (
  t.native_run->>'monitorRequestId' IS NOT NULL OR t.request_id='follow:'||(t.native_run->>'mainTurn')
  OR EXISTS (SELECT FROM monitor_dispatch_children d
    WHERE d.organization_id=t.organization_id AND d.project_id=t.project_id AND d.user_id=t.user_id
      AND d.parent_request_id='follow:'||(t.native_run->>'mainTurn') AND d.item_kind='demand'
      AND d.child_request_id=t.request_id)))`;
const workFilter = (workOnly?:boolean) => ` AND NOT ${registrationSql}` + (workOnly ? " AND NOT "+dailyMonitorSql : "");

export async function taskCounts(tx: StoreTransaction, workOnly=false): Promise<TaskCounts> {
  const counts: TaskCounts = { total: 0, running: 0, queued: 0, needsConfirm: 0, checking: 0, unknown: 0, paused: 0, done: 0, failed: 0, cancelled: 0 };
  const rows = await tx.query<{ status: TaskStatus; n: number }>(
    `SELECT status,count(*)::int AS n FROM monitor_tasks t WHERE ${scoped}${workFilter(workOnly)} GROUP BY status`, owner(tx));
  for (const { status, n } of rows.rows) { counts.total += n; counts[COUNT_KEYS[status]] += n; }
  return counts;
}

/**
 * The cursor is the xmin of a snapshot taken before reading. Every transaction
 * below it had finished, so its rows were visible; anything at or above it is
 * returned again next time. Rows may repeat, none are missed.
 */
const CHANGE_LIMIT = 500;
export async function taskChanges(tx: StoreTransaction, since?: string, options: { ledger?: boolean; workOnly?: boolean } = {}): Promise<TaskChanges> {
  const snapshotXmin = (await tx.query<{ c: string }>("SELECT pg_snapshot_xmin(pg_current_snapshot())::text AS c")).rows[0]!.c;
  // shortcut: no paging; a full list is the 200 most recent and a change set is capped at CHANGE_LIMIT rows.
  const where = "t.organization_id=$1 AND t.project_id=$2 AND t.user_id=$3" + workFilter(options.workOnly);
  const columns = TASK_COLUMNS + (options.ledger ? GOAL_COLUMN : "");
  const result = since === undefined
    ? await tx.query<TaskRow>(`SELECT ${columns} FROM monitor_tasks t WHERE ${where} ORDER BY t.updated_at DESC,t.id DESC LIMIT 200`, owner(tx))
    // Retest P2-⑪: order a change set by change_xid so the cap takes the OLDEST unseen changes first. When it fills,
    // the cursor resumes from the last change_xid returned (not the new snapshot xmin), so changes past the cap are
    // not skipped (rows may repeat, none are missed). The client merges by id and re-sorts, so order here is free.
    : await tx.query<TaskRow & { change_xid: string }>(`SELECT ${columns},t.change_xid::text AS change_xid FROM monitor_tasks t
        WHERE ${where} AND t.change_xid >= $4::xid8 ORDER BY t.change_xid ASC,t.id LIMIT ${CHANGE_LIMIT}`, [...owner(tx), since]);
  const capped = since !== undefined && result.rows.length === CHANGE_LIMIT;
  const first = capped ? (result.rows[0] as TaskRow & { change_xid: string }).change_xid : undefined;
  const last = capped ? (result.rows[result.rows.length - 1] as TaskRow & { change_xid: string }).change_xid : undefined;
  // One transaction overflowing the cap (first===last) would re-return forever; fall back to the snapshot then.
  const cursor = capped && last !== first ? last! : snapshotXmin;
  const name = await assistantName(tx);
  const items = result.rows.map(r => taskView(r, name));
  const counts = await taskCounts(tx,options.workOnly);
  // A planner or trial can move independently of monitor_tasks.change_xid.
  // Re-read these rows together, after reserving the page and cursor for real
  // task changes. The ranges are disjoint even when the cursor repeats.
  if (since !== undefined && counts.queued && !capped) {
    const planning = await tx.query<TaskRow>(`SELECT ${columns} FROM monitor_tasks t
      WHERE ${where} AND t.status='QUEUED' AND t.change_xid < $4::xid8
        AND EXISTS (SELECT 1 FROM monitor_task_plans p WHERE p.organization_id=t.organization_id
          AND p.project_id=t.project_id AND p.user_id=t.user_id AND p.task_id=t.id
          AND p.task_revision=t.revision AND p.purpose IN ('assign','improve'))
      ORDER BY t.updated_at DESC,t.id DESC LIMIT $5`, [...owner(tx), since, Math.min(200, CHANGE_LIMIT - items.length)]);
    items.push(...planning.rows.map(r => taskView(r, name)));
  }
  await withWork(tx, items, name);
  return { items, counts, cursor };
}

const TURN_TO_TASK: Record<string, TaskStatus> = {
  READY: "DONE", SUBMITTING: "RUNNING", WORKING: "RUNNING", WAITING_APPROVAL: "NEEDS_CONFIRM",
  SUBMIT_UNKNOWN: "UNKNOWN", FAILED: "FAILED",
};
interface SessionRow {
  id: string; kind: "main" | "sub"; title: string; task_id: string | null; parent_chat_id: string | null;
  created_at: Date; activity: Date; receipt: string | null; task_status: TaskStatus | null; turn_status: string | null;
  owner_kind: "main" | "sub" | null; managed_bot_id: string | null; bot_name: string | null; direct: boolean;
}
// direct: opened by POST /sessions (owner_bot 'main', no task). Other task-less sub chats are old ones, shown read-only.
const SESSION_SQL = `SELECT c.id,c.kind,c.title,c.task_id,c.parent_chat_id,c.created_at,
    (c.kind='sub' AND c.task_id IS NULL AND c.legacy_at IS NULL AND c.owner_bot='main') AS direct,
    greatest(c.updated_at,coalesce(t.updated_at,c.updated_at)) AS activity,t.receipt,t.status AS task_status,
    t.owner_kind,t.managed_bot_id,
    coalesce(CASE WHEN ${researchTaskSql} THEN '${RESEARCH_NAME}' END,
     (SELECT m.name FROM monitor_managed_bots m WHERE m.organization_id=c.organization_id AND m.project_id=c.project_id
       AND m.user_id=c.user_id AND m.id::text=t.managed_bot_id),
     (SELECT b.profile->>'name' FROM monitor_native_bots b WHERE b.organization_id=c.organization_id
       AND b.project_id=c.project_id AND b.user_id=c.user_id
       AND coalesce(t.bot_id,c.bot_id)='native:'||b.origin||'/bots/'||b.bot_id)) AS bot_name,
    (SELECT CASE WHEN status='SUBMITTING' AND updated_at < now()-interval '45 seconds' THEN 'SUBMIT_UNKNOWN' ELSE status END
       FROM monitor_chat_turns WHERE chat_id=c.id ORDER BY (status NOT IN ('READY','FAILED')) DESC, seq DESC LIMIT 1) AS turn_status
  FROM monitor_chats c LEFT JOIN monitor_tasks t ON t.organization_id=c.organization_id AND t.project_id=c.project_id
    AND t.user_id=c.user_id AND t.id=c.task_id
  WHERE c.organization_id=$1 AND c.project_id=$2 AND c.user_id=$3`;

function sessionView(row: SessionRow, mainName: string): SessionView {
  // Legacy chats have no owner_kind: they were conversations with whichever
  // Bot they were bound to, shown read-only under that Bot's name.
  const sub = row.owner_kind === "sub";
  return {
    id: row.id, kind: row.kind, title: row.title,
    owner: sub ? { kind: "sub", botId: row.managed_bot_id, name: row.bot_name ?? "子 Bot" }
      : { kind: "main", botId: null, name: row.kind === "main" || row.task_id || row.direct ? mainName : row.bot_name ?? mainName },
    taskId: row.task_id, receipt: row.receipt, parentId: row.parent_chat_id,
    status: row.task_status ?? TURN_TO_TASK[row.turn_status ?? "READY"] ?? "UNKNOWN",
    createdAt: row.created_at.toISOString(), updatedAt: row.activity.toISOString(), direct: row.direct,
  };
}

export async function getSession(tx: StoreTransaction, id: string): Promise<SessionView | undefined> {
  const row = (await tx.query<SessionRow>(SESSION_SQL + " AND c.id=$4", [...owner(tx), id])).rows[0];
  return row && sessionView(row, await assistantName(tx));
}

export async function listSessions(tx: StoreTransaction, before?: string): Promise<SessionList> {
  const name = await assistantName(tx);
  const main = (await tx.query<SessionRow>(SESSION_SQL + " AND c.kind='main'", owner(tx))).rows[0];
  const rows = (await tx.query<SessionRow>(`WITH s AS NOT MATERIALIZED (${SESSION_SQL} AND c.kind='sub' AND (c.task_id IS NULL OR t.owner_kind='sub'))
    SELECT * FROM s WHERE $4::uuid IS NULL OR (activity,id) < (SELECT activity,id FROM s WHERE id=$4)
    ORDER BY activity DESC,id DESC LIMIT 21`, [...owner(tx), before ?? null])).rows;
  const items = rows.slice(0, 20).map(r => sessionView(r, name));
  return { main: main ? sessionView(main, name) : null, items, ...(rows.length > 20 ? { nextCursor: items.at(-1)!.id } : {}) };
}

function commandView(row: { id: string; task_id: string; kind: TaskCommandView["kind"]; status: TaskCommandView["status"];
  expected_revision: number; requested_at: Date; acked_at: Date | null }): TaskCommandView {
  return { id: row.id, taskId: row.task_id, kind: row.kind, status: row.status, expectedRevision: row.expected_revision,
    requestedAt: row.requested_at.toISOString(), ackedAt: row.acked_at?.toISOString() ?? null };
}

type CommandRow = Parameters<typeof commandView>[0];

/** A task's commands, newest first, so a superseded or unknown outcome is visible. */
export async function listCommands(tx: StoreTransaction, taskId: string): Promise<{ items: TaskCommandView[] } | undefined> {
  const keys = owner(tx);
  const exists = await tx.query(`SELECT 1 FROM monitor_tasks WHERE ${scoped} AND id=$4`, [...keys, taskId]);
  if (!exists.rowCount) return;
  const rows = await tx.query<CommandRow>(`SELECT * FROM monitor_task_commands WHERE ${scoped} AND task_id=$4
    ORDER BY requested_at DESC,id DESC LIMIT 50`, [...keys, taskId]);
  return { items: rows.rows.map(commandView) };
}
interface LockedTask { revision: number; holder_seq: string; status: TaskStatus; thread_id: string | null; attempt: number; native_run: unknown;
  kind: "task" | "monitor" | "triage.run"; acceptance: string; watch_state: WatchState | null; sending: boolean }

export const liveDaily = `${dailyMonitorSql} AND t.acceptance='PASSED' AND t.watch_until IS NULL
  AND NOT (t.watch_state ? 'ended') AND t.status IN ('DONE','PAUSED')`;

export async function scheduledMonitors(tx:StoreTransaction):Promise<ScheduledMonitor[]> {
  const {rows}=await tx.query<{id:string;title:string;version:string;status:string;watch_state:WatchState}>(
    `SELECT id,title,holder_seq::text AS version,status,watch_state FROM monitor_tasks t
      WHERE ${scoped} AND ${liveDaily} ORDER BY created_at DESC,id DESC`,owner(tx));
  return rows.map(({id,title,version,status,watch_state:w})=>{
    const paused=status==="PAUSED";
    return {id,title,version,paused,at:(w.brief ?? w.digest!).at,
      kind:w.brief ? ("reminder" in w.brief ? "reminder" : "brief") : "digest",
      ...(!paused && w.nextAt && {nextAt:w.nextAt}),
      ...(w.lastRunAt && {lastRunAt:w.lastRunAt}),
      ...(typeof w.lastOk==="boolean" && {lastOk:w.lastOk})};
  });
}

// Lock and compare the observed schedule generation. A stale browser tab
// cannot resume, overwrite or cancel an arrangement since changed in chat.
export async function changeScheduledMonitor(tx:StoreTransaction,id:string,change:ScheduleChange,origin:string|undefined,learning:boolean) {
  const row=(await tx.query<{revision:number;parent_chat_id:string;status:string}>(`
    SELECT revision,parent_chat_id,status FROM monitor_tasks t WHERE ${scoped} AND id=$4
      AND holder_seq=$5 AND ${liveDaily} FOR UPDATE`,[...owner(tx),id,change.version])).rows[0];
  if (!row) reject(409,"定时安排已变化，请核对最新状态。");
  if (change.action==="time") {
    const bot=origin && await mainBotId(tx,origin);
    if (!bot || !origin || !await rescheduleDaily(tx,origin,{id,chat:row.parent_chat_id,bot,
      revision:row.revision,version:change.version,at:change.at})) reject(409,"无法确认原助手，执行时间未改动。");
  } else if (change.action==="cancel") {
    await cancelTask(tx,id,{requestId:randomUUID(),reason:"在监控列表取消定时任务",learning});
  } else {
    await commandTask(tx,id,{requestId:randomUUID(),kind:change.action,expectedRevision:row.revision});
  }
  return {id};
}

type DailyTask = Pick<LockedTask,"revision"|"holder_seq"|"attempt"|"watch_state">;

// The caller holds the task lock. Retire queued wake-ups now. A leased worker
// must check the old holder again before publishing, even after pause → resume.
async function saveDailySchedule(tx:StoreTransaction, taskId:string, task:DailyTask, at:string, paused:boolean) {
  const state=task.watch_state!;
  const schedule=state.brief ?? state.digest!;
  const {nextDigestAt}=await import("./github-digest.ts");
  const next=nextDigestAt(at,Date.now());
  schedule.at=at;
  if (paused) {
    state.paused=true;
    delete state.nextAt;
  } else {
    delete state.paused;
    state.nextAt=new Date(next).toISOString();
  }
  const summary=dailyScheduleText({dailyAt:at,publicBrief:!!state.brief,dailyReminder:!!state.brief && "reminder" in state.brief});
  await tx.query(`UPDATE monitor_tasks SET status=$5,summary=$6,watch_state=$7::jsonb,holder=NULL,holder_seq=holder_seq+1
    WHERE ${scoped} AND id=$4`,[...owner(tx),taskId,paused ? "PAUSED" : "DONE",paused ? "已暂停 · "+summary : summary,JSON.stringify(state)]);
  await tx.query(`UPDATE jobs SET status='DONE',version=version+1,updated_at=now()
    WHERE organization_id=$1 AND project_id=$2 AND payload->>'userId'=$3 AND payload->>'taskId'=$4
      AND kind=$5 AND status='QUEUED' AND dedupe_key=$6 AND operation_id IS NULL`,
    [...owner(tx),taskId,TASK_WATCH,watchKey(taskId,task.revision,task.holder_seq)]);
  if (paused) await retireWatchCommitment(tx,tx.scope,taskId,"paused");
  else await enqueueWatch(tx,{taskId,revision:task.revision,holderSeq:Number(task.holder_seq)+1,
    attempt:task.attempt},Math.max(0,next-Date.now()));
}

// Only an independently reviewed change to an existing daily delivery. Never
// replace the query, branch cursor, execution history, or delivery destination.
export async function rescheduleDaily(tx:StoreTransaction, origin:string, input:{
  turnId?:string;
  id:string; chat:string; bot:string; revision:number; version:string; at:string; state?:"pause"|"resume"|undefined
}) {
  const task=(await tx.query<DailyTask & {status:string;title:string}>(`SELECT revision,holder_seq,attempt,watch_state,status,title
    FROM monitor_tasks t WHERE ${scoped} AND id=$4 AND parent_chat_id=$5 AND revision=$6 AND holder_seq=$7
    AND kind='monitor' AND acceptance='PASSED' AND watch_until IS NULL AND NOT (watch_state ? 'ended')
    AND (${watchingSql("t")} OR (status='PAUSED' AND watch_state->>'paused'='true')) FOR UPDATE`,
    [...owner(tx),input.id,input.chat,input.revision,input.version])).rows[0];
  const schedule=task?.watch_state?.brief ?? task?.watch_state?.digest;
  if (!task || !schedule || (task.watch_state?.brief && task.watch_state.brief.bot!==input.bot) ||
      await mainBotId(tx,origin)!==input.bot) return;
  const paused=input.state ? input.state==="pause" : task.status==="PAUSED";
  const before=schedule.at;
  if (before!==input.at || paused!==(task.status==="PAUSED")) {
    await saveDailySchedule(tx,input.id,task,input.at,paused);
    await appendAudit(tx,{action:"task.reschedule",objectType:"task",objectId:input.id,outcome:"SUCCEEDED",
      details:{before,at:input.at,paused,turnId:input.turnId}});
  }
  return {at:input.at,paused,title:task.title};
}

/**
 * Commands on one task. Each one is idempotent by requestId, checks
 * expectedRevision, and retires the current holder (holder_seq + 1) so results
 * still arriving for the previous holder are only archived.
 * - revise: new requirement version; acceptance back to NONE; open
 *   confirmations of older revisions revoked; queued again.
 * - pause: nothing dispatched yet -> PAUSED at once. Otherwise PAUSING until
 *   the executor confirms the thread stopped (task.pause job), else UNKNOWN.
 * - resume: only from PAUSED; next attempt in the same sub-session, first in
 *   the paused thread.
 */
/** A monitor whose first run passed and whose checks the server keeps re-running. */
const watching = (t: Pick<LockedTask, "kind" | "status" | "acceptance" | "watch_state">) =>
  t.kind === "monitor" && t.status === "DONE" && t.acceptance === "PASSED" && !t.watch_state?.paused && !t.watch_state?.ended;
/** watching() in SQL over the monitor_tasks alias `t` (R2-test F7: such a task is still at work, though DONE). */
export const watchingSql = (t: string) => `(${t}.kind='monitor' AND ${t}.status='DONE' AND ${t}.acceptance='PASSED'
  AND (${t}.watch_until IS NULL OR ${t}.watch_until>clock_timestamp())
  AND coalesce(${t}.watch_state->>'paused','false')='false' AND coalesce(${t}.watch_state->>'ended','')='')`;

/** The next watch run of a monitor (one job per task revision and holder). */
// A separate wake-up survives a restart and runs even if setup has not finished.
export async function scheduleWatchEnd(tx:StoreTransaction,taskId:string,deadline:{at:Date;quote:string}) {
  const saved=await tx.query(`UPDATE monitor_tasks SET watch_until=$5,watch_until_quote=$6
    WHERE ${scoped} AND id=$4 AND kind='monitor' AND watch_until IS NULL`,[...owner(tx),taskId,deadline.at,deadline.quote]);
  if (!saved.rowCount) throw new Error("WATCH_DEADLINE_NOT_SAVED");
  await enqueueJob(tx,{id:randomUUID(),kind:TASK_WATCH,aggregateType:"task",aggregateId:taskId,
    dedupeKey:`${TASK_WATCH}:end:${taskId}`,payload:{taskId,userId:tx.scope.userId,deadline:true},
    availableAt:deadline.at,maxAttempts:TASK_JOB_MAX_ATTEMPTS});
}

const watchKey=(taskId:string, revision:number, holderSeq:number|string)=>`${TASK_WATCH}:${taskId}:${revision}:${holderSeq}`;

export async function enqueueWatch(tx: StoreTransaction, input: Omit<TaskJobPayload, "userId">, delayMs = 0) {
  const payload: TaskJobPayload = { ...input, userId: tx.scope.userId };
  const { job }=await enqueueJob(tx, { id: randomUUID(), kind: TASK_WATCH, aggregateType: "task", aggregateId: input.taskId,
    dedupeKey: watchKey(input.taskId,input.revision,input.holderSeq), payload,
    maxAttempts: TASK_JOB_MAX_ATTEMPTS, ...(delayMs ? { availableAt: new Date(Date.now() + delayMs) } : {}) });
  await recordWatchCommitment(tx,tx.scope,input.taskId,input.revision,job.id);
}

/**
 * B5: a short title made from the request when none was given. Local paths
 * and links are shortened to their last part, polite openers are dropped, and
 * the first clause is kept (at most 24 characters).
 */
/** The words that open a single hand-over ("交办：…"): a marker of the main session, not part of the requirement. */
export const HAND_OVER_STARTER = /^(?:帮我安排一件事|安排一件事|交办一件事|交代一件事|交办|新任务)\s*[:：]\s*/;
/**
 * One item's number in a list hand-over: "1) ", "（2）", "③", and since R3 P2-5 also "一、", "第一件：", "- ", "* ", "1：",
 * "a) ", "#1", since R3b P3-2 "Ⅰ.", "(a)", "A.". A number that is part of the words ("1.5 万", "-5 度", "10:00", "第一季度")
 * is not one, nor (R3b P3-2) a mark the words go on from: "* 号开头", "#1 号客户", "a)b 两列", "A.csv".
 * shortcut: the written forms owners use most; one outside them leaves the row rule unread, which the receipt then says.
 */
export const ITEM_NUMBER = /^\s*(?:[(（]\s*(?:[1-9]\d?|[a-zA-Z])\s*[)）]|[1-9]\d?\s*(?:[)）.．、]|[:：](?!\d))(?!\d)|[①②③④⑤⑥⑦⑧⑨⑩⑪⑫]|[一二三四五六七八九十]{1,3}\s*[、.．)）]|[ⅠⅡⅢⅣⅤⅥⅦⅧⅨⅩⅪⅫ]\s*[、.．)）]|第[一二三四五六七八九十\d]{1,3}\s*[件项个条]\s*[:：、，,]?|[-*•](?=\s)|[a-zA-Z]\s*[)）.．、]|#\s*[1-9]\d?\s*[:：.、)）]?)(?!\s*号)(?:\s+|(?![A-Za-z0-9]))/u;

export function taskTitle(message: string): string {
  const line = message.split("\n").map(l => l.trim()).find(Boolean) ?? "";
  const plain = line
    // R2e item 4: the routed hand-over kept its starter, so its task was named 「交办」.
    .replace(HAND_OVER_STARTER, "")
    // R8: "链接" for every URL made sibling tasks indistinguishable ("从 链接 下载文件" three times); keep the
    // link's last part (a.csv) or its host instead.
    .replace(/https?:\/\/[^\s，。；、）)]+/g, u => { try { const url = new URL(u); return url.pathname.split("/").filter(Boolean).at(-1) || url.hostname; } catch { return "链接"; } })
    .replace(/(?:~|[A-Za-z]:)?[\\/][^\s，。；、：:）)"'“”]+/g, p => p.split(/[\\/]/).filter(Boolean).at(-1) ?? "")
    .replace(/^(?:moni|你好|您好)[，,:：\s]*/i, "")
    .replace(/^(?:(?:请你|请|帮我|麻烦你|麻烦|帮忙)\s*)+/, "")
    .replace(/\s+/g, " ").trim();
  const clause = plain.split(/[。！？!?；;]/)[0]!.trim();
  const short = clause.length > 24 ? (clause.split(/[，,：:]/)[0]!.trim() || clause) : clause;
  const title = short.length > 24 ? short.slice(0, 23) + "…" : short;
  return title || "新任务";
}

export { BARE_REPLY } from "./task-handoff.ts";
/** R9: the title a task has until the main Bot's plan names it (the main Bot writes the real one). */
export const PENDING_TITLE = "正在整理任务说明";
/** The title a task keeps when moni could not name it (the model was down): neutral, never the user's reply. */
export const UNNAMED_TITLE = "还没起好名字的任务";
/** A title moni still has to write: the placeholders, or a bare reply left from before R9 (T-000001「可以」). */
export const needsName = (title: string) => title === PENDING_TITLE || title === UNNAMED_TITLE || BARE_REPLY.test(title.trim()) || CHOICE_REPLY.test(title.trim());
/**
 * R9: the earlier main-session turns that go with a hand-over, oldest first. P0-01: id, version and settled (the
 * answer is final and not replaced) let the task record who said what (provenance.ts handoverPieces); handoverSpec
 * reads said and answer only, so its text is the same with or without them.
 */
export interface HandoverTurn { pendingQuestion?:boolean; said: string; answer: string | null; id?: string; version?: number; settled?: boolean;
  /** R3 P1-3 (design P0-02): the tasks this turn already became (provenance.ts withHanded); named, never quoted. */
  handed?: readonly { receipt: string; title: string }[] }
const clipTurn = (s: string, max: number, tableRow = false) => {
  const clean = s.replace(/\0/g, "");
  const t = tableRow ? clean : clean.trim();
  return t.length > max ? t.slice(0, max - 1) + "…" : t;
};
/**
 * R9 (live 4170): the task was the user's last line only ("可以"), so the title was "可以" and the sub-Bot asked
 * what to do. The requirement now carries the recent main-session turns as data; the main Bot's plan turns them
 * into the brief (goal, context, the user's words, deliverable, done, limits) and the title.
 */
export { TABLE_BACK, tableLines } from "./task-handoff.ts";
// R3b N1 (probe Pb): words that point back at a table pasted earlier.
const POINTS_TO_TABLE = /(?:同一|同样的?|这|那|上面(?:那|这)?|刚才(?:那|这)?|前面(?:那|这)?|之前(?:那|这)?)(?:一)?\s*(?:张|份|个)\s*(?:表格|表)/u;
/**
 * R3b N1 (probe Pb): 「同一张表，改按下单时间取最新…再做一份」 after that table became a task: the earlier turn is one
 * line (R3 P1-3), so the new task had no table. When the owner's new words point back at a table and bring none, the
 * newest earlier turn that both became a task and pasted one gives its table rows, only them (never that task's rule,
 * paths, counts, grants or rework letters). Without such words nothing is pulled.
 */
export function pointedTable(said: string, history: readonly HandoverTurn[]): { turn: HandoverTurn; rows: string[] } | undefined {
  if (!POINTS_TO_TABLE.test(said) || tableLines(said).length) return;
  for (const t of [...history].reverse()) {
    const rows = tableLines(t.said);
    if (t.handed?.length && rows.length > 1) return { turn: t, rows };
  }
}

export function handoverSpec(said: string, history: readonly HandoverTurn[], name = DEFAULT_ASSISTANT_NAME): string {
  const now = trimRequest(said);
  if (!history.length) return now;
  const back = pointedTable(now, history);
  // X11 (test cases E6, S5): six turns lost a proposal made eight or ten turns back. The newest turns go first until
  // HANDOVER_CHARS is used (each side clipped to 600), at most HANDOVER_TURNS; so ten turns always fit.
  const lines: string[] = [];
  let used = 0;
  let complete = false;
  // Fix round 2 (real base): an earlier line with a password in it went along and every later hand-over in that chat
  // was refused ("请移除任务内容中的密码…"). Such a line is left out of the brief, and the secret never reaches a sub-Bot.
  const safe = (s: string) => SECRET.test(s) ? "（这句里有密码或密钥，已略去）" : s;
  for (const t of history.slice(-HANDOVER_TURNS).reverse()) {
    // R3 P1-3 (design P0-02, r19e L13): B's sub-Bot got A's whole table as context. A turn that already became a task
    // is one line naming it; its rows, paths, counts and grants stay with that task. The line is the server's note,
    // not anyone's words, so it is in （）; that also keeps a bare "T-…" from reading as the value of a 密码 just before.
    const turn = t.handed?.length ? ["（" + t.handed.map(h => `${h.receipt}「${clipTurn(safe(h.title), 60)}」`).join("、") + "已交办）",
        // R3b N1: the table that turn pasted, when the new words point back at it (the owner's own rows, as pasted).
        ...(back?.turn === t ? [TABLE_BACK, ...back.rows.slice(0, 200).map(r => clipTurn(safe(r), 600, true))] : [])]
      : [`用户：${clipTurn(safe(t.said), t.pendingQuestion ? HANDOVER_CHARS : 600)}`, ...(t.answer ? [`${name}：${clipTurn(safe(t.answer), 600)}`] : [])];
    const size = turn.reduce((n, l) => n + l.length + 1, 0);
    if (lines.length && used + size > HANDOVER_CHARS) break;
    // Certify only a full contiguous table, never a clipped or redacted subset of the rows.
    if (back?.turn === t && turn[1] === TABLE_BACK)
      complete = trimRequest(t.said).split(/\r?\n/).slice(1).join("\n") === turn.slice(2).join("\n");
    lines.unshift(...turn);
    used += size;
  }
  return [`${REQUEST_START}${now}」`, "",
    HISTORY_LABEL, ...(complete ? [COMPLETE_TABLE] : []), ...lines, `用户：${now}`].join("\n");
}
/** X11: how many earlier main-session turns a hand-over may carry, and how many characters of them. */
export const HANDOVER_TURNS = 20, HANDOVER_CHARS = 12_400;

/**
 * R8 (real base): items of one hand-over often share their first clause ("git init 一个仓库" four times).
 * A title that collides gets the first word only its own item has (f1, a.txt), else its number.
 */
export function distinctTitles(items: readonly string[]): string[] {
  const titles = items.map(taskTitle);
  const words = items.map(item => new Set(item.match(/[A-Za-z0-9_][A-Za-z0-9_.-]*/g) ?? []));
  return titles.map((title, i) => {
    const twins = titles.map((t, j) => t === title && j !== i ? j : -1).filter(j => j >= 0);
    if (!twins.length) return title;
    const own = [...words[i]!].find(w => !title.includes(w) && twins.every(j => !words[j]!.has(w)));
    const tail = own ? ` · ${own}` : `（第 ${i + 1} 件）`;
    return (title.length + tail.length > 40 ? title.slice(0, 40 - tail.length - 1) + "…" : title) + tail;
  });
}

/** The full requirement of a new revision: the previous one plus this change, which wins on conflict. */
export function revisedSpec(previous: string, revision: number, change: string, max = MAX_SPEC): string {
  const spec = previous.trim() ? `${trimRequest(previous)}\n\n【第 ${revision} 版修改，与上文冲突时以此为准】\n${change}` : change;
  // R6 P2-7: every change carries the whole history, so the planning prompt grows with it; stop at a fixed size.
  if (spec.length > max) reject(400, `累计需求已超过 ${MAX_SPEC / 10_000} 万字。请把完整需求整理成一条新任务交代。`);
  return spec;
}
export const MAX_SPEC = 40_000;
/**
 * Final review P2-11: an answer to a sub-Bot's question is a revision too, and past MAX_SPEC it was refused (400),
 * so the question card could not be answered and only expired after 24 h. Answers get room of their own: at most
 * MAX_ASKS (5) per task, each at most 4000 characters plus the 400-character question and the markers, so an
 * answer never hits the cap. The owner's own changes keep MAX_SPEC (they see the refusal as they send it).
 */
export const ANSWER_ROOM = 5 * 4_700;

/**
 * answer (PA-21 review P1-A): a revise made by the owner's answer to the
 * sub-Bot's question. The sub-Bot's turn already ended (it asked and stopped),
 * so nothing needs stopping; the next attempt continues its thread with the
 * question and answer only (reason "answer"), on criteria planned for the new revision.
 */
// X20 (S4): `consolidated` is the model's rewrite of the whole requirement when a revise would overflow MAX_SPEC.
// It replaces the stored spec for the new revision (prior revisions stay in history); it must be checked non-empty
// and within the cap first. The text format is unchanged — it is plain requirement text, same as a spec.
export interface CommandOptions { sourceChat?: string; answer?: { note: string }; baseFile?:DeliveredFile; consolidated?: string }

/** Revoke every key of one task (cancel, pause): its next call is refused. */
export async function revokeTaskKeys(tx: StoreTransaction, taskId: string, reason: string) {
  const r = await tx.query(`UPDATE monitor_tool_tokens SET revoked_at=clock_timestamp(),revoke_reason=$5
    WHERE ${scoped} AND task_id=$4 AND kind='task' AND revoked_at IS NULL`, [...owner(tx), taskId, reason.slice(0, 80)]);
  return r.rowCount ?? 0;
}

export async function commandTask(tx: StoreTransaction, taskId: string, body: TaskCommandBody, options: CommandOptions = {}) {
  const keys = owner(tx);
  const digest = requestDigest({ taskId, ...body, ...(options.baseFile ? {baseFile:options.baseFile} : {}) });
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [requestDigest(["task-command", ...keys, body.requestId])]);
  const old = await tx.query<CommandRow & { request_digest: string }>(
    `SELECT * FROM monitor_task_commands WHERE ${scoped} AND request_id=$4`, [...keys, body.requestId]);
  if (old.rows[0]) {
    if (old.rows[0].request_digest !== digest) reject(409, "请求编号已用于不同内容。");
    return { task: (await getTask(tx, taskId))!, command: commandView(old.rows[0]) };
  }
  const message = trimRequest(body.message ?? "");
  if (body.kind === "revise" && (!message || message.includes("\0") || message.length > 20_000)) reject(400, "请填写修改后的需求。");
  if (body.kind === "revise" && SECRET.test(message)) reject(400, "请移除修改内容中的密码、密钥或令牌后重试。");
  if (body.kind !== "revise" && body.message !== undefined) reject(400, "暂停和继续不接受需求内容。");
  // R6 P1-1: a send in flight (its dispatch job is SUBMITTING, or its sender still holds the send lease)
  // counts as dispatched even before thread_id/native_run name the new run.
  const task = (await tx.query<LockedTask & {expired:boolean}>(`SELECT t.revision,t.holder_seq,t.status,t.thread_id,t.attempt,t.native_run,t.kind,t.acceptance,t.watch_state,
      t.watch_until<=clock_timestamp() AS expired,
      ((t.holder IS NOT NULL AND t.send_lease_until>clock_timestamp()) OR EXISTS (SELECT 1 FROM jobs j WHERE j.organization_id=t.organization_id
        AND j.project_id=t.project_id AND j.kind=$5 AND j.status='SUBMITTING' AND j.payload->>'taskId'=t.id::text)) AS sending
    FROM monitor_tasks t WHERE t.organization_id=$1 AND t.project_id=$2 AND t.user_id=$3 AND t.id=$4 FOR UPDATE OF t`, [...keys, taskId, TASK_DISPATCH])).rows[0];
  if (!task) reject(404, "任务不存在或不可见。");
  if ((task.native_run as { mainTurn?: string } | null)?.mainTurn) reject(409, "请在主对话里补充查询要求。");
  if (body.kind==="revise" && (task.watch_state?.digest || task.watch_state?.brief)) reject(409, "请在原对话里调整时间。修改内容需要重新安排。");
  if (task.expired) reject(409, "这项检查已到截止时间。需要再次检查时，请新建一项检查。");
  if (task.status === "CANCELLED") reject(409, "任务已取消，不能再暂停、继续或修改；要做就新交代一件事。");
  if (task.revision !== body.expectedRevision) reject(409, "任务已有更新，请核对最新版本后再操作。");
  const holderSeq = Number(task.holder_seq) + 1;
  const commandId = randomUUID();
  let status: TaskCommandView["status"] = "APPLIED";
  const set = (sql: string, values: unknown[]) => tx.query(`UPDATE monitor_tasks SET holder=NULL,holder_seq=$5,${sql}
    WHERE ${scoped} AND id=$4`, [...keys, taskId, holderSeq, ...values]);
  const dispatched = (!!task.thread_id && !!task.native_run) || task.sending;
  if (body.kind === "revise") {
    const revision = task.revision + 1;
    await tx.query(`UPDATE monitor_task_revisions SET archived = archived || jsonb_build_array(jsonb_build_object(
        'kind','superseded','status',$6::text,'thread',$7::text,'attempt',$8::int,'at',clock_timestamp()))
      WHERE ${scoped} AND task_id=$4 AND revision=$5`, [...keys, taskId, task.revision, task.status, task.thread_id, task.attempt]);
    // B4: a change is usually a delta ("加客户名称列"). The new revision keeps
    // the full requirement so a fresh thread or a new planner still sees it.
    const base=options.baseFile;
    if (base && (base.taskId!==taskId || base.current!==task.revision || !["DONE","FAILED"].includes(task.status)))
      reject(409,"原任务已变化，请核对要修改的版本。");
    const previous = (await tx.query<{ spec: string; reply_chat_id: string | null; workspace_id:string|null;file_inputs:TaskInput[] }>(
      `SELECT spec,reply_chat_id,workspace_id,file_inputs FROM monitor_task_revisions WHERE ${scoped} AND task_id=$4 AND revision=$5`,
      [...keys, taskId, base?.revision ?? task.revision])).rows[0]!;
    const inputs=base || task.status==="DONE" ? await revisionBase(tx,taskId,base?.revision ?? task.revision,base) : [];
    if (base && !inputs.length) reject(409,"原文件无法核对，未修改任务。");
    const fork=inputs.length>0;
    // Only the authenticated turn supplies a new destination. Internal retries and
    // clarification revisions inherit it, even if the worker changes.
    let replyChat = previous.reply_chat_id;
    if (options.sourceChat) {
      const source = (await tx.query<{kind:string}>(`SELECT kind FROM monitor_chats h WHERE ${scoped}
        AND id=$4 AND ${personalChatSql}`, [...keys, options.sourceChat])).rows[0];
      if (!source) reject(403, "无法在这个会话中更新任务。");
      replyChat = source.kind === "sub" ? options.sourceChat : null;
    }
    // X20 (S4): an owner revise that would overflow and brings no consolidation cannot be stored as-is. The direct
    // "修改" route gets REVISE_TOO_LONG, so the composer re-sends the same text through the main Bot, which consolidates
    // (the chat path passes `consolidated` and never reaches this; the answer path keeps its larger ANSWER_ROOM cap).
    if (options.consolidated === undefined && !options.answer && previous.spec.trim() &&
        trimRequest(previous.spec).length + message.length + 30 > MAX_SPEC)
      reject(400, REVISE_TOO_LONG);
    // A consolidated rewrite replaces the whole spec (no append, no overflow); the caller validated it. The server
    // re-checks here too: a blank or over-cap consolidation is rejected rather than stored.
    if (options.consolidated !== undefined && (!options.consolidated.trim() || options.consolidated.length > MAX_SPEC || options.consolidated.includes("\0")))
      reject(400, "整理后的需求无效（空或超过上限）。");
    const newSpec = options.consolidated !== undefined ? trimRequest(options.consolidated)
      : revisedSpec(previous.spec, revision, message, options.answer ? MAX_SPEC + ANSWER_ROOM : MAX_SPEC);
    await tx.query(`INSERT INTO monitor_task_revisions (organization_id,project_id,user_id,task_id,revision,spec,request_id,reply_chat_id,workspace_id,file_inputs)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [...keys, taskId, revision,
        newSpec, body.requestId, replyChat,
        fork ? randomUUID() : previous.workspace_id, JSON.stringify(fork ? inputs : previous.file_inputs)]);
    await tx.query(`UPDATE monitor_confirmations SET state='REVOKED',decided_at=clock_timestamp(),void_reason='任务需求已改为第 '||$5||' 版'
      WHERE ${scoped} AND task_id=$4 AND task_revision<$5 AND state IN ('PENDING','APPROVED')`, [...keys, taskId, revision]);
    // An unfinished pause or an earlier revise still stopping the old run is
    // taken over by this revise: it gets a final, visible status.
    await tx.query(`UPDATE monitor_task_commands SET status='SUPERSEDED',acked_at=clock_timestamp()
      WHERE ${scoped} AND task_id=$4 AND status='ACCEPTED'`, [...keys, taskId]);
    const live = !options.answer && dispatched && ["RUNNING", "NEEDS_CONFIRM", "PAUSING", "UNKNOWN", "QUEUED"].includes(task.status);
    if (fork) {
      // Never resume a thread whose working directory contains an earlier delivery.
      await set(`revision=$6,acceptance='NONE',status='QUEUED',workspace_path=NULL,thread_id=NULL,native_run=NULL,
        summary='原文件已保留，等待修改副本'`,[revision]);
      await enqueueDispatch(tx,{taskId,revision,holderSeq,attempt:task.attempt+1,
        ...(options.answer ? {reason:"answer" as const,note:options.answer.note} : {})},0,TASK_COMMAND_PRIORITY);
    } else if (options.answer) {
      await set(`revision=$6,acceptance='NONE',status='QUEUED',native_run=native_run-'pending',summary='已按你的回答更新要求，接着做'`, [revision]);
      await enqueueDispatch(tx, { taskId, revision, holderSeq, attempt: task.attempt + 1, reason: "answer", note: options.answer.note,
        ...(task.thread_id ? { continueThread: task.thread_id } : {}) }, 0, TASK_COMMAND_PRIORITY);
    } else if (live) {
      // The old revision may still run upstream: stop its thread first, then dispatch the new revision.
      status = "ACCEPTED";
      await set(`revision=$6,acceptance='NONE',status='PAUSING',summary='需求已更新，正在停止旧版本的执行'`, [revision]);
      await enqueueTaskJob(tx, TASK_PAUSE, { taskId, revision, holderSeq, attempt: task.attempt, commandId, then: "revise" });
    } else {
      // Liveliness v1: the owner's change also lifts an ended check (its deadline was the old requirement's).
      await set(`revision=$6,acceptance='NONE',status='QUEUED',summary='需求已更新，等待重新执行',watch_state=watch_state-'paused'-'ended'`, [revision]);
      await enqueueDispatch(tx, { taskId, revision, holderSeq, attempt: task.attempt + 1,
        ...(task.thread_id ? { continueThread: task.thread_id, reason: "revise" as const } : {}) }, 0, TASK_COMMAND_PRIORITY);
    }
  } else if ((task.watch_state?.brief || task.watch_state?.digest) &&
      ((body.kind==="pause" && watching(task)) || (body.kind==="resume" && task.status==="PAUSED" && task.watch_state.paused))) {
    await saveDailySchedule(tx,taskId,task,(task.watch_state.brief ?? task.watch_state.digest)!.at,body.kind==="pause");
  } else if (body.kind === "pause" && watching(task)) {
    await retireWatchCommitment(tx,tx.scope,taskId,"paused");
    await set(`status='PAUSED',summary='监控已暂停，不再定时检查',watch_state=coalesce(watch_state,'{"runs":0}'::jsonb)||'{"paused":true}'::jsonb`, []);
  } else if (body.kind === "resume" && task.kind === "monitor" && task.status === "PAUSED" && task.watch_state?.paused) {
    await set(`status='DONE',summary='监控已继续，马上检查一次',watch_state=watch_state-'paused'`, []);
    await enqueueWatch(tx, { taskId, revision: task.revision, holderSeq, attempt: task.attempt });
  } else if (body.kind === "pause") {
    if ((task.status === "QUEUED" || task.status === "NEEDS_CONFIRM") && !dispatched) {
      // Concurrency round 1: moni's own question (nothing sent to a sub-Bot yet) pauses like a queued task; its card
      // goes away (it would still count as 等你决定), and 继续 plans the task again.
      await set(`status='PAUSED',summary='已暂停，尚未开始执行',native_run=native_run-'pending'`, []);
      await tx.query(`UPDATE monitor_confirmations SET state='REVOKED',decided_at=clock_timestamp(),void_reason='任务已暂停'
        WHERE ${scoped} AND task_id=$4 AND state='PENDING'`, [...keys, taskId]);
    } else if (task.status === "CHECKING") {
      // R6 P2-3: the sub-Bot is done; only the verifier runs. Its result goes to the retired holder and is dropped.
      await set(`status='PAUSED',summary='已暂停，这次验收作废；继续时重新验收'`, []);
    } else if (["QUEUED", "RUNNING", "NEEDS_CONFIRM"].includes(task.status) && dispatched) {
      status = "ACCEPTED";
      // O6/P8 (X26): no receipt yet, so 暂停中; never 执行端 (G1).
      await set(`status='PAUSING',summary='暂停中，停下了告诉你'`, []);
      await enqueueTaskJob(tx, TASK_PAUSE, { taskId, revision: task.revision, holderSeq, attempt: task.attempt, commandId, then: "pause" });
    } else reject(409, "当前状态不能暂停。");
    // Flywheel R2e item 3: every pause (the task page, a spoken one, moni's task_pause, a cancel's stop) takes back the
    // task's tool key; 继续 dispatches a new attempt with a new key. A watching monitor's pause above keeps it: its
    // 继续 re-runs the same attempt, and the gateway refuses the key while the task is not running anyway.
    await revokeTaskKeys(tx, taskId, "paused");
  } else {
    if (task.status !== "PAUSED") reject(409, "只有已暂停的任务可以继续。");
    const attempt = task.attempt + 1;
    await set(`status='QUEUED',summary=$6`, [`继续执行（第 ${attempt} 次尝试）`]);
    await enqueueDispatch(tx, { taskId, revision: task.revision, holderSeq, attempt,
      ...(task.thread_id ? { continueThread: task.thread_id, reason: "resume" as const } : {}) });
  }
  const command = (await tx.query<CommandRow>(`INSERT INTO monitor_task_commands
      (organization_id,project_id,user_id,id,task_id,kind,request_id,request_digest,expected_revision,status,acked_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,CASE WHEN $10='APPLIED' THEN clock_timestamp() END) RETURNING *`,
    [...keys, commandId, taskId, body.kind, body.requestId, digest, body.expectedRevision, status])).rows[0]!;
  await appendAudit(tx, { action: "task.command." + body.kind, objectType: "task", objectId: taskId, outcome: "SUCCEEDED",
    details: { commandId, revision: task.revision, previousStatus: task.status, status } });
  return { task: (await getTask(tx, taskId))!, command: commandView(command) };
}

/**
 * Tool final audit P1-7: cancel is final (it was a pause that could be resumed). A task that is not running
 * (queued and never sent, paused, failed, unknown, or a card waiting for the owner) ends CANCELLED at once and
 * its open cards are voided; a running one is stopped like a pause, and the stop ends it as CANCELLED
 * (task-runner pauseTask). No command works on a cancelled task afterwards. Done work is kept.
 * Returns whether the stop is still on its way (PAUSING).
 */
export async function cancelTask(tx: StoreTransaction, taskId: string, input: { requestId: string; reason: string; learning: boolean }) {
  const keys = owner(tx);
  const t = (await tx.query<{ status: TaskStatus; revision: number; thread_id: string | null; native_run: unknown; kind: string; watch_state: { paused?: boolean } | null }>(
    `SELECT status,revision,thread_id,native_run,kind,watch_state FROM monitor_tasks WHERE ${scoped} AND id=$4 FOR UPDATE`, [...keys, taskId])).rows[0];
  if (!t) reject(404, "任务不存在或不可见。");
  if ((t.native_run as { mainTurn?: string } | null)?.mainTurn) reject(409, "请在主对话里补充查询要求。");
  if (t.status === "CANCELLED") return { task: (await getTask(tx, taskId))!, stopping: false, grantsRevoked: 0 };
  if (t.status === "DONE" && !(t.kind === "monitor")) reject(409, "已完成的任务不能取消；要改结果就新交代一件事。");
  const reason = input.reason.trim().slice(0, 300) || "主人取消";
  await tx.query(`UPDATE monitor_tasks SET cancel_reason=$5 WHERE ${scoped} AND id=$4`, [...keys, taskId, reason]);
  // Flywheel R2e item 3: however it is cancelled (said, moni's task_cancel, a temporary Bot's end), its tool key goes
  // now, before the stop below (which would revoke it as only "paused"), and its live grants at the end.
  await revokeTaskKeys(tx, taskId, "cancelled");
  // A task that may be running anywhere is stopped the way a pause stops it (that also covers a send in flight);
  // a card waiting for the owner that was never sent (a tool approval) has nothing to stop.
  const held = t.status === "NEEDS_CONFIRM" && !t.thread_id;
  const watchingMonitor = t.kind === "monitor" && t.status === "DONE";
  if (!held && (["RUNNING", "NEEDS_CONFIRM", "QUEUED", "CHECKING"].includes(t.status) || watchingMonitor)) {
    // A state a pause cannot take (nothing was sent, so nothing runs) is simply cancelled below.
    await tx.query("SAVEPOINT cancel_pause");
    try {
      await commandTask(tx, taskId, { requestId: input.requestId, kind: "pause", expectedRevision: t.revision });
      await tx.query("RELEASE SAVEPOINT cancel_pause");
    } catch (e) {
      if ((e as { statusCode?: number }).statusCode !== 409) throw e;
      await tx.query("ROLLBACK TO SAVEPOINT cancel_pause");
    }
  }
  const stopping = (await tx.query<{ status: string }>(`SELECT status FROM monitor_tasks WHERE ${scoped} AND id=$4`, [...keys, taskId])).rows[0]!.status === "PAUSING";
  if (!stopping) {
    await tx.query(`UPDATE monitor_tasks SET status='CANCELLED',holder=NULL,holder_seq=holder_seq+1,summary=$5,
        watch_state=CASE WHEN watch_state IS NULL THEN NULL ELSE (watch_state-'nextAt')||'{"paused":true}'::jsonb END
      WHERE ${scoped} AND id=$4`, [...keys, taskId, ("已取消：" + reason).slice(0, 500)]);
    // D6: a task the owner ended still counts towards retiring the capability's lessons when it was accepted without the miss.
    await (await import("./managed-bots/lessons.ts")).retireAfterEnd(tx, taskId, input.learning);
  }
  await retireWatchCommitment(tx,tx.scope,taskId,"stopped");
  // Any card still open on it (an executor's, a grant request, a tool approval) can no longer be answered.
  await tx.query(`UPDATE monitor_confirmations SET state='REVOKED',void_reason='任务已取消' WHERE ${scoped} AND task_id=$4 AND state IN ('PENDING','APPROVED')`,
    [...keys, taskId]);
  await tx.query(`UPDATE monitor_tool_calls SET outcome='DENIED',error_code='CANCELLED',finished_at=clock_timestamp()
    WHERE ${scoped} AND approval_task_id=$4 AND outcome='NEEDS_APPROVAL'`, [...keys, taskId]);
  const live = (await taskGrants(tx, taskId)).filter(g => g.state === "active");
  for (const g of live) await revokeGrant(tx, g.id, "任务已取消：" + reason);
  await appendAudit(tx, { action: "task.cancelled", objectType: "task", objectId: taskId, outcome: "SUCCEEDED",
    details: { previousStatus: t.status, stopping, reason } });
  return { task: (await getTask(tx, taskId))!, stopping, grantsRevoked: live.length };
}
