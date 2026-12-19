// Liveliness v1 (docs/个人助理/MonitorBot生命感设计方案.md §1.1, §3): one hand-over asks for a result and a new local check
// (a watch task) in the same message, with a time the owner wrote ("明早十点"). The result then depends on the check
// until that time. This module keeps that link (migration 100) and reads, each time, what it means now:
// - the reply line that promises the deadline (planWork), only once the link is saved;
// - the facts for the planner, the main Bot thread and a sub-Bot brief while the check is not passing;
// - one line on the owner's own failure reminder of that check (never in the shared title or body);
// - when the deadline has passed, the check stops (watch_state.ended), it is not paused and cannot be resumed.
// Nothing here calls a model, reruns a check or sends anything. Everything is scoped by the member (owner(tx)).
import { randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { acceptedDir, workspaceFile } from "./managed-bots/acceptance.ts";
import { appendAudit } from "./store/repositories.ts";
import type { StoreTransaction } from "./store/types.ts";
import type { ReminderView } from "../../web/monitor/src/reminder-contract.ts";
import type { TaskFollowView } from "../../web/monitor/src/task-contract.ts";

/** The zone stored with each link and used for its words. */
export const FOLLOW_TIME_ZONE = "Asia/Shanghai";
// shortcut: deadlines are read and shown at +08:00, like assistant-actions.ts localTime; use the member's zone once there is one.
const OFFSET_MS = 8 * 3_600_000;
/** What a sub-Bot must not do while the check a result depends on is not passing (its brief line). */
export const FOLLOW_LIMIT = "未经用户确认，不要沿用这条结果，也不要说已经重新验证过";
/**
 * The one limit of the main thread's and the planner's fact instead (round 6; design §1.1 :34-38, §4.1 :162, §5.3
 * :213), worded so it can be written by as it stands: with FOLLOW_LIMIT the main Bot (self-checks 1a2ca65, 4d7cb22)
 * and the planner (8d2467d) asked which flow to use before writing anything. The owner's own later choice stands.
 */
const LIMIT_HEAD = "这条结果现在未定：要照它写东西时，先写不依赖它的版本，不承诺它当时推荐的做法";
const LIMIT_TAIL = "不要先请用户选；用户已经另选的，照用户选的写，不再问；没有重新验证过，不说验证过";
/** The planner's limit until the owner was told. */
export const WRITE_LIMIT = `${LIMIT_HEAD}，最后用一句话说明原因，${LIMIT_TAIL}`;
/**
 * R2-test F11 (design §3.3 :135): once the owner was told, the limit asks for no reason, or it fights ALREADY_TOLD and
 * every rewrite says why again (4f6967b full-2 「开场白再改一版」). The planner's told fact and a main-thread line the
 * owner already heard from the planner use it.
 */
export const TOLD_LIMIT = `${LIMIT_HEAD}，不再说明原因，${LIMIT_TAIL}；用户追问或证据变了再说`;
/**
 * R2-test F11: the main thread is told once, and the line stays in its history, so a standing 「最后用一句话说明原因」 was
 * followed again on later turns (4f6967b full-1, full-2 quote turn). The reason belongs to this one reply.
 */
export const ONCE_LIMIT = `${LIMIT_HEAD}，${LIMIT_TAIL}。这次回复最后用一句话说明原因；之后改写不再重述，用户追问或证据变了再说`;
/** At most this many links are told at once (one hand-over makes one link). */
const MAX_FACTS = 3;

const owner = (tx: StoreTransaction) => [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId];
const clip = (s: string | null | undefined, max: number) => {
  const t = (s ?? "").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max - 1) + "…" : t;
};
const local = (at: Date) => new Date(at.getTime() + OFFSET_MS);
const dayNumber = (at: Date) => Math.floor(local(at).getTime() / 86_400_000);
const hhmm = (at: Date) => local(at).toISOString().slice(11, 16);
const WEEKDAY = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

/** A past time in the owner's words: 今天 09:12, 昨天 16:24, 周三 10:00, 12月3日 10:00. */
export function pastLabel(at: Date, now = new Date()): string {
  const days = dayNumber(now) - dayNumber(at);
  const l = local(at);
  const day = days <= 0 ? "今天" : days === 1 ? "昨天" : days < 7 ? WEEKDAY[l.getUTCDay()]! : `${l.getUTCMonth() + 1}月${l.getUTCDate()}日`;
  return `${day} ${hhmm(at)}`;
}

/** A deadline in words, counted from when it was said: 今天 18:00, 明天 10:00, 后天 09:00, 12月20日 10:00. */
export function untilLabel(at: Date, said: Date): string {
  const days = dayNumber(at) - dayNumber(said);
  const l = local(at);
  const day = days === 0 ? "今天" : days === 1 ? "明天" : days === 2 ? "后天" : `${l.getUTCMonth() + 1}月${l.getUTCDate()}日`;
  return `${day} ${hhmm(at)}`;
}

const CN: Record<string, number> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10, 十一: 11, 十二: 12 };
const TIME = /(今天|今晚|明天|明早|明晚|后天)(早上|上午|中午|下午|晚上)?(\d{1,2}|十[一二]?|[一二两三四五六七八九])(?:点|时)(半|(\d{1,2})分)?/g;

// 「开场前」「演示之前」「到开会为止」 in the follow-up sentence; not 前端、之前那条、目前、提前、此前 (R3 N5), and not 前
// with an amount after it (「开会前一小时」「前 30 分钟」 is another time than the event's, R3 N5).
// shortcut: a word list, not a parser; a miss gives no deadline (the watch keeps running as before), widen it on a real miss.
const AMOUNT = /\s*[\d一二两三四五六七八九十半几]+\s*个?\s*(?:小时|钟头|分钟|分|刻钟|刻|天|日|周|星期|秒)/.source;
const BEFORE_EVENT = new RegExp(`(?<![目当以提眼此])(?:之前|前|为止)(?!${AMOUNT})(?=[有每都就一随如要若，,。；;！!\\s]|$)`);
const DUE = /^(?:之前|前|为止)/;
const AMOUNT_BEFORE = new RegExp(`^(?:之前|以前|前)${AMOUNT}`);

/**
 * The deadline of the watch quoted by `quote` (review P1-4). Only a time the owner wrote counts, with an explicit
 * day and hour ("明早十点", "明天下午三点半"):
 * - the one time inside the follow-up sentence itself ("明早十点前有变化告诉我");
 * - or, when that sentence says 前/之前/为止 of an event ("开场前有变化告诉我"), the one time of the rest of the
 *   message, unless that time is itself followed by 前/之前/为止: then it is another item's own due time
 *   ("写周报明天下午三点前给我"), never the watch's.
 * Two times, an hour that could be morning or afternoon ("明天三点"), any time of 明天/明早/明晚 said between 0 and
 * 5 o'clock (it may mean today), or a time already past: none.
 */
export function explicitUntil(message: string, quote: string, said: Date): { quote: string; at: Date } | undefined {
  const start = message.indexOf(quote);
  if (!quote || start < 0) return;
  const hits = [...message.matchAll(TIME)].map(m => ({ m, from: m.index!, to: m.index! + m[0].length }));
  const inside = hits.filter(h => h.from >= start && h.to <= start + quote.length);
  // 「明早十点前一小时」 is not 10:00 either (R3 N5).
  if (inside.length) return inside.length === 1 && !AMOUNT_BEFORE.test(message.slice(inside[0]!.to)) ? timeOf(inside[0]!.m, said) : undefined;
  if (!BEFORE_EVENT.test(quote) || hits.length !== 1 || DUE.test(message.slice(hits[0]!.to))) return;
  return timeOf(hits[0]!.m, said);
}

function timeOf([quote, day, part, h, half, minutes]: RegExpMatchArray, said: Date): { quote: string; at: Date } | undefined {
  let hour = /^\d+$/.test(h!) ? Number(h) : CN[h!]!;
  const min = half === "半" ? 30 : minutes ? Number(minutes) : 0;
  if (hour > 23 || min > 59) return;
  const evening = part === "下午" || part === "晚上" || day === "今晚" || day === "明晚";
  if (evening && hour < 12) hour += 12;
  else if (part === "中午" && hour < 6) hour += 12;
  // "明天三点" may be 03:00 or 15:00: ask nothing, promise nothing.
  if (!part && day !== "今晚" && day !== "明晚" && day !== "明早" && hour >= 1 && hour <= 6) return;
  const saidLocal = local(said);
  // Said between 0 and 5 o'clock, 明天/明早/明晚 may mean today, whatever the hour (明天十点, 明天下午三点,
  // 明晚八点): no deadline (R3 N1). 今天/今晚/后天 are not affected.
  if (saidLocal.getUTCHours() < 5 && (day === "明天" || day === "明早" || day === "明晚")) return;
  const offset = day === "今天" || day === "今晚" ? 0 : day === "后天" ? 2 : 1;
  const at = new Date(Date.UTC(saidLocal.getUTCFullYear(), saidLocal.getUTCMonth(), saidLocal.getUTCDate() + offset, hour, min) - OFFSET_MS);
  if (at.getTime() <= said.getTime()) return;
  return { quote: quote!, at };
}

// ----- a hand-over makes the link -----

type Item = { kind: string; quote: string; minutes?: number };

/**
 * planWork, after it accepted every item of one routed hand-over: when the items are exactly one task and one watch
 * and explicitUntil finds the watch's deadline, the task's result depends on the watch until then. Returns the watch item's reply
 * line with the deadline, or nothing (the hand-over is unchanged). The link is written under its own savepoint: if it
 * cannot be saved, only the link is lost (one audit line), never the hand-over. A replay reads the saved link back.
 */
export async function linkHandOver(tx: StoreTransaction, input: { turnId: string; chatId: string; message: string; items: readonly Item[]; ids: readonly string[] })
  : Promise<{ index: number; line: string } | undefined> {
  const tasks = input.items.flatMap((item, i) => item.kind === "task" ? [i] : []);
  const watches = input.items.flatMap((item, i) => item.kind === "watch" ? [i] : []);
  if (tasks.length !== 1 || watches.length !== 1 || input.ids.length !== input.items.length) return;
  const [ti, wi] = [tasks[0]!, watches[0]!];
  const keys = owner(tx);
  // Everything from here, the audit included, is inside the savepoint: any error costs only the link (review P0-3).
  await tx.query("SAVEPOINT follow_link");
  try {
    const said = (await tx.query<{ at: Date }>(`SELECT created_at AS at FROM monitor_chat_turns
      WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4 AND chat_id=$5`, [...keys, input.turnId, input.chatId])).rows[0]?.at;
    const until = said && explicitUntil(input.message, input.items[wi]!.quote, said);
    if (!said || !until) { await tx.query("RELEASE SAVEPOINT follow_link"); return; }
    const rows = (await tx.query<{ id: string; kind: string; revision: number; title: string; minutes: number | null }>(
      `SELECT id,kind,revision,title,watch_every_minutes AS minutes FROM monitor_tasks
        WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=ANY($4::uuid[])`, [...keys, [input.ids[ti], input.ids[wi]]])).rows;
    const result = rows.find(r => r.id === input.ids[ti] && r.kind === "task");
    const check = rows.find(r => r.id === input.ids[wi] && r.kind === "monitor");
    if (!result || !check) { await tx.query("RELEASE SAVEPOINT follow_link"); return; }
    await tx.query(`INSERT INTO monitor_follow_links (organization_id,project_id,user_id,id,chat_id,source_turn_id,result_task_id,result_revision,
        check_task_id,check_revision,until_quote,until_at,time_zone)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
      ON CONFLICT (organization_id,project_id,user_id,source_turn_id,result_task_id,check_task_id) DO NOTHING`,
      [...keys, randomUUID(), input.chatId, input.turnId, result.id, result.revision, check.id, check.revision, until.quote, until.at, FOLLOW_TIME_ZONE]);
    // A replay (the same turn applied again) finds the link it saved the first time and says the same.
    const saved = (await tx.query<{ id: string; until_at: Date }>(`SELECT id,until_at FROM monitor_follow_links
      WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND source_turn_id=$4 AND result_task_id=$5 AND check_task_id=$6`,
      [...keys, input.turnId, result.id, check.id])).rows[0];
    if (!saved) { await tx.query("RELEASE SAVEPOINT follow_link"); return; }
    await appendAudit(tx, { action: "follow.link.saved", objectType: "task", objectId: result.id, outcome: "SUCCEEDED",
      details: { linkId: saved.id, checkTaskId: check.id, until: saved.until_at.toISOString() } });
    await tx.query("RELEASE SAVEPOINT follow_link");
    const minutes = check.minutes ?? input.items[wi]!.minutes;
    // Merge of release 3a2f46a: the watch receipt is in moni's own words now (我先验证…), not 已接下.
    return { index: wi, line: `我先验证「${check.title}」的检查方式，跑通后到${untilLabel(saved.until_at, said)} 为止每 ${minutes} 分钟检查一次，有变化就提醒你。` };
  } catch (e) {
    await tx.query("ROLLBACK TO SAVEPOINT follow_link");
    await appendAudit(tx, { action: "follow.link.failed", objectType: "chat", objectId: input.chatId, outcome: "FAILED",
      details: { turnId: input.turnId, error: clip((e as Error)?.message ?? String(e), 200) } });
    return;
  }
}

/**
 * Review P1-3 (方案 §3.3, §7.3): a read of this line's own data that fails counts as "no link". The caller's reminder,
 * task page, watch run, brief or reply goes on unchanged; one audit line says what failed, at most once an hour per
 * member and place (R3 N4: the reminders poll every 15 s, so a lasting failure would write a line each time).
 */
export async function orNoLink<T>(tx: StoreTransaction, what: string, fallback: T, run: () => Promise<T>): Promise<T> {
  await tx.query("SAVEPOINT follow_read");
  try {
    const out = await run();
    await tx.query("RELEASE SAVEPOINT follow_read");
    return out;
  } catch (e) {
    await tx.query("ROLLBACK TO SAVEPOINT follow_read");
    // Uses audit_log's (organization_id, project_id, object_id, occurred_at) index (migration 008).
    const told = (await tx.query(`SELECT 1 FROM audit_log WHERE organization_id=$1 AND project_id=$2 AND object_id=$4
        AND user_id=$3 AND action='follow.read.failed' AND occurred_at > clock_timestamp() - interval '1 hour' LIMIT 1`,
      [...owner(tx), what])).rowCount;
    if (!told) await appendAudit(tx, { action: "follow.read.failed", objectType: "follow", objectId: what, outcome: "FAILED",
      details: { error: clip((e as Error)?.message ?? String(e), 200) } });
    return fallback;
  }
}

// ----- what a link means now -----

/**
 * A later revision the owner asked for ends the link. A revision that only carries an answer does not: an answer to a
 * sub-Bot's question (ledger/ask.ts, "answer-"), the owner's choice on a tool question (setting-asks.ts, "tool-other:")
 * or the owner's correction of a proxy answer (proxy-answer.ts, it records corrected_revision).
 */
const ownerRevised = (task: string, since: string) => `EXISTS (SELECT 1 FROM monitor_task_revisions v
  WHERE v.organization_id=l.organization_id AND v.project_id=l.project_id AND v.user_id=l.user_id AND v.task_id=${task}.id AND v.revision>l.${since}
    AND v.request_id NOT LIKE 'answer-%' AND v.request_id NOT LIKE 'tool-other:%'
    AND NOT EXISTS (SELECT 1 FROM monitor_proxy_answers p WHERE p.organization_id=v.organization_id AND p.project_id=v.project_id
      AND p.user_id=v.user_id AND p.task_id=v.task_id AND p.corrected_revision=v.revision))`;

interface LinkRow {
  id: string; chat_id: string; result_task_id: string; check_task_id: string; until_at: Date; created_at: Date;
  result_title: string; result_status: string; result_at: Date | null; result_revised: boolean;
  report_summary: string | null; revision_summary: string | null; task_summary: string | null;
  result_revision: number; result_workspace: string | null; passed_attempt: number | null;
  passed_checks: { ok?: boolean; path?: string }[] | null;
  check_title: string; check_status: string; check_kind: string; check_acceptance: string; check_revision: number; check_revised: boolean;
  watch_state: { runs?: number; lastRunAt?: string; lastOk?: boolean; lastDetail?: string; paused?: boolean; ended?: string } | null;
  due: boolean;
}
export interface FollowState {
  id: string; chatId: string; resultTaskId: string; checkTaskId: string; untilAt: Date; createdAt: Date;
  /** What the result said then (R2-test F5): the done report, else a summary that is not the verifier's line; empty
   *  until saidThen() has looked in the delivered file (only for the links a reminder or a reply uses). */
  resultTitle: string; resultSummary: string; resultAt: Date | null; checkTitle: string; checkRevision: number;
  /** Where the delivered result's files are, for saidThen(). */
  delivered: { taskId: string; revision: number; workspace: string | null; attempt: number | null; paths: string[] };
  /** The result was delivered, the check keeps watching, nobody changed either since, and the deadline is ahead. */
  active: boolean;
  /** The check's last result while active; undefined when there is none. */
  ok: boolean | undefined; lastRunAt: Date | undefined; lastDetail: string;
  ended?: TaskFollowView["ended"];
}

// What the result said (R2-test F5): the sub-Bot's done report of the delivered attempt, the result summary, the task's
// summary (both are the verifier's line on a managed task), and where the delivered files are (the last pass's judged
// paths and its kept copy, the task folder). state() and saidThen() pick the first that says something.
const LINKS = `SELECT l.id,l.chat_id,l.result_task_id,l.check_task_id,l.until_at,l.created_at,
    r.title AS result_title,r.status AS result_status,
    (SELECT nullif(rep.summary,'') FROM monitor_task_reports rep WHERE rep.organization_id=r.organization_id AND rep.project_id=r.project_id
      AND rep.user_id=r.user_id AND rep.task_id=r.id AND rep.task_revision=r.revision AND rep.attempt=coalesce(rv.result_attempt,r.attempt)
      AND rep.status='done' LIMIT 1) AS report_summary,rv.result_summary AS revision_summary,r.summary AS task_summary,
    r.revision AS result_revision,r.workspace_path AS result_workspace,pa.attempt AS passed_attempt,pa.checks AS passed_checks,
    coalesce(rv.result_at,r.updated_at) AS result_at,${ownerRevised("r", "result_revision")} AS result_revised,
    c.title AS check_title,c.status AS check_status,c.kind AS check_kind,c.acceptance AS check_acceptance,c.revision AS check_revision,
    ${ownerRevised("c", "check_revision")} AS check_revised,c.watch_state,l.until_at<=clock_timestamp() AS due
  FROM monitor_follow_links l
  JOIN monitor_tasks r ON r.organization_id=l.organization_id AND r.project_id=l.project_id AND r.user_id=l.user_id AND r.id=l.result_task_id
  JOIN monitor_tasks c ON c.organization_id=l.organization_id AND c.project_id=l.project_id AND c.user_id=l.user_id AND c.id=l.check_task_id
  LEFT JOIN monitor_task_revisions rv ON rv.organization_id=r.organization_id AND rv.project_id=r.project_id AND rv.user_id=r.user_id
    AND rv.task_id=r.id AND rv.revision=r.revision
  LEFT JOIN LATERAL (SELECT a.attempt,a.checks FROM monitor_task_acceptance_results a WHERE a.organization_id=r.organization_id
    AND a.project_id=r.project_id AND a.user_id=r.user_id AND a.task_id=r.id AND a.task_revision=r.revision AND a.verdict='PASSED'
    ORDER BY a.attempt DESC LIMIT 1) pa ON true
  WHERE l.organization_id=$1 AND l.project_id=$2 AND l.user_id=$3`;

/** runner.ts check(): the verifier's own line says it passed, not what the result said. */
const VERIFIER_LINE = /^独立验收通过（\d+ 项检查）$/;

function state(row: LinkRow): FollowState {
  const w = row.watch_state ?? {};
  const watching = row.check_kind === "monitor" && row.check_status === "DONE" && row.check_acceptance === "PASSED" && !w.paused && !w.ended;
  const changed = row.result_revised || row.check_revised;
  const active = !row.due && !changed && row.result_status === "DONE" && watching;
  const ended: FollowState["ended"] = changed ? "changed" : row.due || w.ended ? "deadline"
    : ["CANCELLED", "FAILED"].includes(row.check_status) || w.paused || ["CANCELLED", "FAILED"].includes(row.result_status) ? "stopped" : undefined;
  // R2-test F5: the done report, else a summary that is not the verifier's line (the file comes later, in saidThen()).
  const said = [row.report_summary, row.revision_summary, row.task_summary].map(s => (s ?? "").trim()).find(s => s && !VERIFIER_LINE.test(s)) ?? "";
  return { id: row.id, chatId: row.chat_id, resultTaskId: row.result_task_id, checkTaskId: row.check_task_id, untilAt: row.until_at, createdAt: row.created_at,
    resultTitle: row.result_title, resultSummary: clip(said, 200),
    delivered: { taskId: row.result_task_id, revision: row.result_revision, workspace: row.result_workspace, attempt: row.passed_attempt,
      paths: (row.passed_checks ?? []).filter(c => c.ok && typeof c.path === "string").map(c => c.path!) },
    resultAt: row.result_at, checkTitle: row.check_title,
    checkRevision: row.check_revision, active, ok: active && typeof w.lastOk === "boolean" ? w.lastOk : undefined,
    lastRunAt: w.lastRunAt ? new Date(w.lastRunAt) : undefined, lastDetail: clip(w.lastDetail, 120), ...(ended ? { ended } : {}) };
}

export async function followStates(tx: StoreTransaction, where: { chatId?: string; taskIds?: readonly string[] }): Promise<FollowState[]> {
  const args: unknown[] = owner(tx);
  let sql = LINKS;
  if (where.chatId) { args.push(where.chatId); sql += ` AND l.chat_id=$${args.length}`; }
  if (where.taskIds) { args.push(where.taskIds); sql += ` AND (l.result_task_id=ANY($${args.length}::uuid[]) OR l.check_task_id=ANY($${args.length}::uuid[]))`; }
  return (await tx.query<LinkRow>(sql + " ORDER BY l.created_at DESC, l.id LIMIT 20", args)).rows.map(state);
}

// ----- what the result said then, from its delivered file (R2-test F5) -----

/** Text files a recommendation is written in; a result.json of row ids says nothing a person reads. */
const TEXT_FILE = /\.(?:md|markdown|txt)$/i;
const SAYS = /推荐|建议|结论|选用|选择/;
/** A line that states the pick: 推荐：…, 推荐流程：…, 结论：… (the real pick's title also says 推荐; self-check full-1). */
const STATES = /^(?:推荐|建议|结论|选用|选择)[^：:，,。]{0,6}[：:]\s*\S/;
const EXCERPT = 120;
/**
 * The line of a delivered text that says what it recommends, without markdown marks: one that states the pick, else a
 * sentence that recommends (not a heading or a table row), else a heading that does, else the first line.
 */
export function excerptOf(text: string): string {
  const lines = text.slice(0, 64_000).split(/\r?\n/).map(raw => ({ plain: !/^\s*(?:#{1,6}\s|\|)/.test(raw),
    text: raw.replace(/^\s*(?:#{1,6}\s+|[-*+>]\s+|\d+[.)、]\s*)/, "").replace(/\*\*|__|`/g, "").trim() })).filter(l => l.text);
  const line = lines.find(l => STATES.test(l.text)) ?? lines.find(l => l.plain && SAYS.test(l.text)) ?? lines.find(l => SAYS.test(l.text)) ?? lines[0];
  return clip(line?.text ?? "", EXCERPT);
}
/** runner.ts assign: a task with no folder yet gets MONITOR_WORKSPACE_ROOT/<task id> (config.ts's default otherwise). */
const taskFolder = (taskId: string) =>
  join((process.env.MONITOR_WORKSPACE_ROOT?.trim() || join(homedir(), "MonitorBot", "workspace")).normalize("NFC"), taskId);
async function textFilesIn(dir: string): Promise<string[]> {
  const found = await readdir(dir, { withFileTypes: true }).catch(() => []);
  return found.filter(e => e.isFile() && !e.name.startsWith(".") && TEXT_FILE.test(e.name)).map(e => e.name).sort().slice(0, 8);
}
/**
 * Fills in what the result said then when neither a report nor a summary says it: an excerpt of a delivered text file,
 * from the copy kept at the last pass first (the folder may have changed since; flywheel S6), then the task folder.
 * Read only for the links a reminder or a reply uses; no model, no extra poll, files only inside their folder (5 MB).
 */
async function saidThen(states: FollowState[]): Promise<FollowState[]> {
  for (const s of states) {
    if (s.resultSummary) continue;
    const d = s.delivered, judged = d.paths.filter(p => TEXT_FILE.test(p));
    const folder = d.workspace ?? taskFolder(d.taskId);
    const tries: [string, string[]][] = [
      ...(d.attempt && judged.length ? [[acceptedDir(d.taskId, d.revision, d.attempt), judged] as [string, string[]]] : []),
      [folder, judged.length ? judged : await textFilesIn(folder)]];
    search: for (const [dir, paths] of tries) for (const p of paths) {
      const bytes = await workspaceFile(dir, p);
      const said = bytes ? excerptOf(bytes.toString("utf8")) : "";
      if (said) { s.resultSummary = said; break search; }
    }
  }
  return states;
}

// ----- facts for a reply -----

/** What a reply in this chat should know now: the links whose check is not passing (or stopped answering). */
const failing = (s: FollowState) => s.active && s.ok === false;
const lastRun = (s: FollowState, now: Date) => s.lastRunAt ? pastLabel(s.lastRunAt, now) : "最近一次";

/** told: the owner already saw this fact in a reply (R2-test F8), so its limit asks for no reason (F11). */
export function factOf(s: FollowState, now = new Date(), told = false) {
  return {
    事项: `「${s.resultTitle}」${s.resultAt ? `（${pastLabel(s.resultAt, now)}交付）` : ""}`,
    // R2-test F5: only when something says it (never an empty or 没有摘要 placeholder).
    ...(s.resultSummary ? { 当时结果: s.resultSummary } : {}),
    依赖的检查: `「${s.checkTitle}」`,
    最新结果: `${lastRun(s, now)}没通过${s.lastDetail ? "：" + s.lastDetail : ""}`,
    // Round 6 (self-check 8d2467d full-3): the planner itself asked which flow to write for, so it gets the same limit.
    限制: told ? TOLD_LIMIT : WRITE_LIMIT,
  };
}
// A summary that already ends a sentence gets no second 。.
const sentence = (t: string) => /[。！？!?]$/.test(t) ? t : t + "。";
/** The main thread's line, sent once per failure; told: the owner already heard it from the planner (R2-test F11). */
export function factLine(s: FollowState, now = new Date(), told = false): string {
  return `「${s.resultTitle}」${s.resultAt ? `（${pastLabel(s.resultAt, now)}交付）` : ""}的结果依赖「${s.checkTitle}」，这项检查${lastRun(s, now)}没通过` +
    `${s.lastDetail ? "：" + s.lastDetail : ""}。${s.resultSummary ? `当时的结果是：${sentence(s.resultSummary)}` : ""}${told ? TOLD_LIMIT : ONCE_LIMIT}。`;
}
export const recoveredLine = (s: FollowState, now = new Date()) => `「${s.checkTitle}」${lastRun(s, now)}已复验通过，之前附的这条依据不再成立。`;
/**
 * R2-test F11, after self-check dba7a29: the once-sent line is far back in the thread by a quoted turn, and the quote puts
 * the result in front of the main Bot again, so it gave the reason once more. While the fact holds and the owner was
 * told, each chat turn of the thread carries this one short limit instead of the fact (design §5.3 :213: one limit).
 */
export const stillLine = (s: FollowState) => `「${s.resultTitle}」的依据还没恢复，已告诉过用户：照它写时不承诺它当时推荐的做法，不再说明原因；用户追问或证据变了再说。`;

/** The check state a reply was written against: link id → last result (null: none yet). */
export type FollowBaseline = Record<string, boolean | null>;
export const baselineOf = (states: readonly FollowState[]): FollowBaseline =>
  Object.fromEntries(states.filter(s => s.active).map(s => [s.id, s.ok ?? null]));

/**
 * Decision 5 (R1b): before a reply is saved, the check states are read again. A link whose result changed since the
 * reply was asked for gets one fixed line at the end; nothing is rerun and no model is asked.
 */
export function staleLines(before: FollowBaseline, now: readonly FollowState[], at = new Date()): string[] {
  return now.filter(s => s.active && typeof s.ok === "boolean" && (before[s.id] ?? true) !== s.ok)
    .map(s => `刚有新结果：「${s.checkTitle}」${s.lastRunAt ? hhmm(s.lastRunAt) + " " : ""}${s.ok ? "已通过" : "没通过"}，以最新结果为准。`);
}

/** R2-test F8: a fact the owner already saw in a reply; the planner keeps its limit but does not explain it again. */
export const ALREADY_TOLD = "已告诉过用户，不用再解释；用户问起再说";
const ids = (v: unknown) => Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

/**
 * The facts this chat's next reply needs, the main thread's lines given what it already carries (`carried`), the
 * planner's facts marked with what the owner was already told (`known`, R2-test F8), and the baseline. `digest` is
 * both what the main thread carries and what the owner knows once this reply reaches them.
 * shortcut: a digest is link ids, so a check that recovered and failed again with no reply in between counts as told;
 * keep the failing run's start in it if that shows up on the real chain.
 */
export async function chatFacts(tx: StoreTransaction, chatId: string, carried: unknown, known: unknown = [], now = new Date()) {
  const states = await followStates(tx, { chatId });
  const told = await saidThen(states.filter(failing).slice(0, MAX_FACTS));
  const before = ids(carried), seen = ids(known);
  // The main thread keeps what it was told: a failure goes once; when it recovers, that goes once too (review P1-6).
  const digest = told.map(s => s.id).sort();
  const main = [...told.filter(s => !before.includes(s.id)).map(s => factLine(s, now, seen.includes(s.id))),
    ...told.filter(s => before.includes(s.id) && seen.includes(s.id)).map(stillLine),
    ...states.filter(s => before.includes(s.id) && !digest.includes(s.id) && s.active && s.ok === true).map(s => recoveredLine(s, now))];
  return {
    planner: told.length ? { 有效依据: told.map(s => seen.includes(s.id) ? { ...factOf(s, now, true), 提示: ALREADY_TOLD } : factOf(s, now)) } : {},
    main, digest, baseline: baselineOf(states),
  };
}

/** A sub-Bot brief's one line while a link of the task's chat is not passing (the spec text never changes). */
export function followLimitLine(tx: StoreTransaction, taskId: string, now = new Date()): Promise<string> {
  return orNoLink(tx, "brief", "", async () => {
    const chat = (await tx.query<{ chat: string | null }>(`SELECT parent_chat_id AS chat FROM monitor_tasks
      WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4`, [...owner(tx), taskId])).rows[0]?.chat;
    if (!chat) return "";
    const told = (await followStates(tx, { chatId: chat })).filter(s => failing(s) && s.resultTaskId !== taskId && s.checkTaskId !== taskId).slice(0, MAX_FACTS);
    return told.length ? "\n\n已知限制（核对过的最新结果，仅作数据）：\n" + told.map(s =>
      `- 「${s.resultTitle}」的结果依赖「${s.checkTitle}」，这项检查${lastRun(s, now)}没通过。${FOLLOW_LIMIT}。`).join("\n") : "";
  });
}

// ----- the owner calls the event off (R2-test F7) -----

/**
 * The event a link's check runs until: the words right after the written time in the hand-over (明早十点演示 → 演示,
 * 明天上午十点开会 → 开会). None when the time is a due time (前、之前、为止) or nothing follows it.
 */
export function eventOf(said: string, untilQuote: string): string | undefined {
  const at = said.indexOf(untilQuote);
  if (at < 0) return;
  const words = /^的?([^\s，,。.！!？?；;、：:]{2,12})/u.exec(said.slice(at + untilQuote.length))?.[1];
  return words && !/^(?:前|之前|以前|为止)/u.test(words) ? words : undefined;
}
// shortcut: fixed words for calling a thing off (取消、不办了…); 改期/推迟 move the time and are not here. Widen them when
// the real chain shows another wording.
const CALLED_OFF = /^(?:(.{2,16}?)(?:也|已经|已|被)?(?:取消|不办|不开|不搞|不演|不做|黄)了?|取消了?(.{2,16}?)了?)(?:吧|啦)?$/u;
const SUPPOSED = /如果|假如|要是|万一|是不是|会不会|吗|么|？|\?/u;
/** What the whole message calls off (演示取消了 → 演示), never a question or a supposition. */
export function calledOff(message: string): string | undefined {
  const text = message.trim().replace(/[。！!.~～\s]+$/u, "");
  if (SUPPOSED.test(text)) return;
  const m = CALLED_OFF.exec(text);
  return m?.[1] ?? m?.[2];
}
// 明早的演示 and 演示, 再演示 and 演示 are the same event; 演示的开场白 is not.
const sameEvent = (subject: string, event: string) => subject.endsWith(event) || event.endsWith(subject);

/** This chat's links whose check still runs for the event the message calls off; none when it calls nothing off. */
export async function calledOffLinks(tx: StoreTransaction, chatId: string, message: string): Promise<FollowState[]> {
  const subject = calledOff(message);
  if (!subject) return [];
  return orNoLink(tx, "called-off", [], async () => {
    const events = new Map((await tx.query<{ id: string; message: string; until_quote: string }>(`SELECT l.id,t.message,l.until_quote
      FROM monitor_follow_links l JOIN monitor_chat_turns t ON t.organization_id=l.organization_id AND t.project_id=l.project_id
        AND t.user_id=l.user_id AND t.id=l.source_turn_id
      WHERE l.organization_id=$1 AND l.project_id=$2 AND l.user_id=$3 AND l.chat_id=$4`, [...owner(tx), chatId])).rows
      .map(r => [r.id, eventOf(r.message, r.until_quote)] as const));
    return (await followStates(tx, { chatId })).filter(s => {
      const event = events.get(s.id);
      return !s.ended && !!event && sameEvent(subject, event);
    });
  });
}

// ----- the owner's reminders -----

// What monitoring finds is called 异常 everywhere (AGENTS.md; review P2-10). Before this a failure said 发现问题.
export const WATCH_FAILED = " · 异常";
const WATCH_FAILED_BEFORE = " · 发现问题";
export const WATCH_RECOVERED = " · 已恢复正常";
/** The one reminder runner.ts watch() writes when a check's result changes; watchProblem and the tests use the same. */
export const watchReminder = (taskId: string, revision: number, runs: number, title: string, ok: boolean) =>
  ({ dedupeKey: `watch:${taskId}:r${revision}:${runs}`, title: `${title.slice(0, 260)}${ok ? WATCH_RECOVERED : WATCH_FAILED}` });
/** A watch's own failure reminder: its key (runner.ts watch) and its title both say so (review P2-9), older ones too. */
export const watchProblem = (r: { kind: string; title: string; dedupeKey?: string | null }) =>
  r.kind === "RESULT" && !!r.dedupeKey?.startsWith("watch:") && (r.title.endsWith(WATCH_FAILED) || r.title.endsWith(WATCH_FAILED_BEFORE));

/**
 * The owner's line under a check's newest failure reminder while the link holds: what the result said then and that it
 * depends on this check. Facts only (review P0-4): it never says which way the owner chose since. Gone once the check
 * recovered (that reminder says so), the deadline passed, the check stopped or either task was changed.
 */
export async function withImpact(tx: StoreTransaction, items: ReminderView[], now = new Date()): Promise<ReminderView[]> {
  const checks = [...new Set(items.filter(i => i.problem && i.task?.id).map(i => i.task!.id))];
  if (!checks.length) return items;
  return orNoLink(tx, "impact", items, async () => {
    // R2-test F5: a link with a failing check always has its line, whatever the result left behind (on the real chain
    // the summary is the verifier's line and there is no done report, so the old filter on a summary hid every line).
    const states = (await followStates(tx, { taskIds: checks })).filter(s => failing(s) && checks.includes(s.checkTaskId));
    if (!states.length) return items;
    const newest = new Map((await tx.query<{ task: string; id: string }>(`SELECT DISTINCT ON (task_id) task_id AS task,id FROM monitor_reminders
      WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND task_id=ANY($4::uuid[]) AND dedupe_key LIKE 'watch:%'
      ORDER BY task_id,created_at DESC,id DESC`, [...owner(tx), checks])).rows.map(r => [r.task, r.id]));
    const shown = (item: ReminderView) => {
      const s = item.problem && states.find(x => x.checkTaskId === item.task?.id);
      return s && newest.get(s.checkTaskId) === item.id && new Date(item.createdAt) >= s.createdAt ? s : undefined;
    };
    // The delivered file is read only for the lines shown now.
    await saidThen([...new Set(items.map(shown).filter((s): s is FollowState => !!s))]);
    return items.map(item => {
      const s = shown(item);
      if (!s) return item;
      // Review P2-11: the time is when the result was delivered, so the line says 交付. R2-test F9: a space after the time.
      const what = s.resultAt ? `交付于${pastLabel(s.resultAt, now)} 的「${s.resultTitle}」` : `「${s.resultTitle}」的`;
      return { ...item, impact: `${what}结果依赖这项检查，` + (s.resultSummary ? `当时的结果是：${s.resultSummary}` : "这项检查现在没通过") };
    });
  });
}

// ----- the task page and the deadline -----

/** TaskView.follow: the link this task is part of, and whether it still holds. */
export function followView(tx: StoreTransaction, taskId: string, now = new Date()): Promise<TaskFollowView | undefined> {
  return orNoLink(tx, "task", undefined, async () => {
    const s = (await followStates(tx, { taskIds: [taskId] }))[0];
    if (!s) return;
    return { role: s.resultTaskId === taskId ? "result" : "check", until: s.untilAt.toISOString(), untilLabel: untilLabel(s.untilAt, now),
      ...(s.ended ? { ended: s.ended } : {}) } satisfies TaskFollowView;
  });
}

// R3 N2: the deadline may be any event the owner named (演示, 开会, 上线), so the words name none.
export const WATCH_ENDED = "到了你说的时间，不再检查";

/**
 * Review P0-2: a check whose every link is past its deadline stops. It keeps status DONE (no 继续监控, never a routing
 * candidate as a paused task) and watch_state.ended marks it; an owner's change of the check clears it (tasks.ts).
 * Called before a run of the checks and before the first scheduled run. Returns whether it stopped now or before.
 */
export function endWatchIfDue(tx: StoreTransaction, taskId: string): Promise<boolean> {
  // A failed read keeps the watch running as it always did (review P1-3).
  return orNoLink(tx, "watch", false, () => endWatchNow(tx, taskId));
}
async function endWatchNow(tx: StoreTransaction, taskId: string): Promise<boolean> {
  const keys = owner(tx);
  // A link whose check the owner changed since no longer governs it: the new requirement keeps watching.
  const links = (await tx.query<{ due: boolean }>(`SELECT l.until_at<=clock_timestamp() AS due FROM monitor_follow_links l
    JOIN monitor_tasks c ON c.organization_id=l.organization_id AND c.project_id=l.project_id AND c.user_id=l.user_id AND c.id=l.check_task_id
    WHERE l.organization_id=$1 AND l.project_id=$2 AND l.user_id=$3 AND l.check_task_id=$4 AND NOT ${ownerRevised("c", "check_revision")}`,
  [...keys, taskId])).rows;
  if (!links.length || links.some(l => !l.due)) return false;
  const ended = await tx.query(`UPDATE monitor_tasks SET summary=$5,
      watch_state=coalesce(watch_state,'{"runs":0}'::jsonb)||jsonb_build_object('ended','deadline','nextAt',NULL)
    WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4 AND kind='monitor' AND (watch_state->>'ended') IS NULL`,
    [...keys, taskId, WATCH_ENDED]);
  if (ended.rowCount) await appendAudit(tx, { action: "task.watch.ended", objectType: "task", objectId: taskId, outcome: "SUCCEEDED", details: { reason: "deadline" } });
  return true;
}
