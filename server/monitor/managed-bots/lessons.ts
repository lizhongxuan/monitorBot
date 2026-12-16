import { createHash, randomUUID } from "node:crypto";

import { tellNotice } from "../notice-reminders.ts";
import { appendAudit } from "../store/repositories.ts";
import type { StoreTransaction } from "../store/types.ts";

// D6 改进档案 (roles plan). Lessons belong to a capability, not to one sub-Bot, so a sub-Bot built again still
// has them. They live in monitor_improvement_records (063) and are never deleted: the owner or moni marks one
// invalid (作废), and one that did not come back in 30 tasks of its capability in a row is retired.
// - written by the server when an independent acceptance fails and a rework starts: the failed checks are the
//   pattern, moni's rework note is the lesson, the same pattern again counts up;
// - carried: the 5 most repeated live ones go with every new task of the capability, at most 600 characters.
// D7 评价账 is the view monitor_bot_scorecard (069), four numbers by capability.

export const LESSONS_CARRIED = 5;
export const LESSONS_CHARS = 600;
export const LESSON_CHARS = 200;
export const RETIRE_AFTER = 30;

const owner = (tx: StoreTransaction) => [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId];
const scoped = "organization_id=$1 AND project_id=$2 AND user_id=$3";
const clip = (s: string, n: number) => { const c = [...s.trim()]; return c.length > n ? c.slice(0, n - 1).join("") + "…" : c.join(""); };

/** "The same miss": the failed checks (each name carries its kind and target), order and spacing ignored. */
export function patternDigest(failed: readonly { name: string }[]): string {
  const names = [...new Set(failed.map(c => c.name.replace(/\s+/g, "").toLowerCase()))].sort();
  return createHash("sha256").update(JSON.stringify(names)).digest("hex");
}

/** The lesson line: moni's rework note when it gave one, else what failed. At most 200 characters. */
export function lessonText(note: string | undefined, failed: readonly { name: string; detail?: string }[]): string {
  const said = (note ?? "").replace(/\s+/g, " ").trim();
  const text = said && said !== FALLBACK_NOTE ? said : `没通过：${failed.map(c => c.name).join("；") || "验收检查"}`;
  return clip(text.length >= 4 ? text : `没通过：${text}`, LESSON_CHARS);
}
/** The rework note used when the main Bot gave no usable answer (runner.improve): not a lesson in itself. */
export const FALLBACK_NOTE = "请对照验收证据逐项修正。";

export interface ReworkMiss { capability: string; taskId: string; attempt: number; revision: number; round: number;
  note: string | undefined; failed: readonly { name: string; detail?: string }[] }

/**
 * A rework started: the miss counts once per rework round (a retried job does not count it again). A lesson the
 * owner marked invalid stays invalid (it still counts); a retired one comes back, since the miss came back.
 */
export async function recordReworkLesson(tx: StoreTransaction, m: ReworkMiss): Promise<{ id: string; hits: number; counted: boolean } | undefined> {
  if (!m.failed.length || !/^[a-z0-9][a-z0-9-]{1,39}$/.test(m.capability)) return;
  const pattern = patternDigest(m.failed);
  const hitKey = `${m.taskId}:r${m.revision}:${m.round}`;
  const lesson = lessonText(m.note, m.failed);
  const prior = (await tx.query<{ hit_key: string | null }>(`SELECT hit_key FROM monitor_improvement_records WHERE ${scoped} AND capability=$4
    AND pattern_digest=$5 FOR UPDATE`, [...owner(tx), m.capability, pattern])).rows[0];
  if (prior?.hit_key === hitKey) return;
  const row = (await tx.query<{ id: string; hits: number }>(`INSERT INTO monitor_improvement_records
      (id,organization_id,project_id,user_id,capability,lesson,lesson_digest,severity,source_task_id,pattern_digest,attempt,hit_key)
    VALUES ($1,$2,$3,$4,$5,$6,$7,'medium',$8,$9,$10,$11)
    ON CONFLICT (organization_id,project_id,user_id,capability,pattern_digest) WHERE pattern_digest IS NOT NULL DO UPDATE SET
      hits=monitor_improvement_records.hits+1, lesson=EXCLUDED.lesson, source_task_id=EXCLUDED.source_task_id, attempt=EXCLUDED.attempt,
      hit_key=EXCLUDED.hit_key, last_hit_at=clock_timestamp(), retired_at=NULL, updated_at=clock_timestamp()
    RETURNING id,hits`,
    [randomUUID(), ...owner(tx), m.capability, lesson, "p:" + pattern, m.taskId, pattern, m.attempt, hitKey])).rows[0]!;
  await appendAudit(tx, { action: "improvement.recorded", objectType: "capability", objectId: m.capability, outcome: "SUCCEEDED",
    details: { recordId: row.id, hits: row.hits, taskId: m.taskId, attempt: m.attempt, by: "server" } });
  return { ...row, counted: true };
}

/** The lessons a new task of the capability carries: the 5 most repeated live ones, 600 characters in all. */
export async function carriedLessons(tx: StoreTransaction, capability: string): Promise<string[]> {
  const rows = (await tx.query<{ lesson: string; hits: number }>(`SELECT lesson,hits FROM monitor_improvement_records WHERE ${scoped}
    AND capability=$4 AND invalidated_at IS NULL AND retired_at IS NULL ORDER BY hits DESC,last_hit_at DESC,id LIMIT ${LESSONS_CARRIED}`,
    [...owner(tx), capability])).rows;
  return fitLessons(rows);
}

/** Pure: lines for the brief, cut so that all of them together stay within LESSONS_CHARS. */
export function fitLessons(rows: readonly { lesson: string; hits: number }[]): string[] {
  const out: string[] = [];
  let left = LESSONS_CHARS;
  for (const r of rows.slice(0, LESSONS_CARRIED)) {
    const line = r.hits > 1 ? `${r.lesson}（已出现 ${r.hits} 次）` : r.lesson;
    const size = [...line].length + 3; // "- " and the line break
    if (size > left) { if (left > 20) out.push(clip(line, left - 3)); break; }
    out.push(line);
    left -= size;
  }
  return out;
}

/**
 * After a task of the capability passed: lessons whose miss did not come back in RETIRE_AFTER tasks of the
 * capability in a row are retired, told at once as one line (D1), and can be taken back with D5.
 * The count: distinct tasks of the capability accepted after the lesson's last hit, other than the one that made it.
 * shortcut: a task that ended without passing (ended by the owner) does not count; count those too if retirement turns out slow.
 */
export async function retireLessons(tx: StoreTransaction, capability: string, bot?: { id: string; name: string }): Promise<number> {
  const retired = (await tx.query<{ id: string; lesson: string }>(`UPDATE monitor_improvement_records m SET retired_at=clock_timestamp(), updated_at=clock_timestamp()
    WHERE m.organization_id=$1 AND m.project_id=$2 AND m.user_id=$3 AND m.capability=$4 AND m.retired_at IS NULL AND m.invalidated_at IS NULL
      AND (SELECT count(DISTINCT r.task_id) FROM monitor_managed_bot_runs r JOIN monitor_managed_bots b ON b.id=r.managed_bot_id
            WHERE b.capability=m.capability AND r.kind='task' AND r.status='PASSED' AND r.finished_at > m.last_hit_at
              AND r.task_id IS DISTINCT FROM m.source_task_id) >= $5
    RETURNING m.id, m.lesson`, [...owner(tx), capability, RETIRE_AFTER])).rows;
  for (const r of retired) {
    await appendAudit(tx, { action: "improvement.retired", objectType: "capability", objectId: capability, outcome: "SUCCEEDED",
      details: { recordId: r.id, after: RETIRE_AFTER } });
    if (bot) await tellNotice(tx, { event: "LESSON_RETIRED", target: { type: "bot", id: bot.id, name: bot.name }, version: r.id,
      detail: `「${r.lesson}」连续 ${RETIRE_AFTER} 个同类活没再犯，交给它做事时不再带上。说「撤回」可以放回去。` });
  }
  return retired.length;
}

export interface LessonView { id: string; lesson: string; hits: number; carried: boolean; source: string | null; lastHitAt: string }
export interface Scorecard { tasks: number; firstPass: number; reworks: number; lastFailedAt: string | null }
export interface CapabilityRecord { capability: string; scorecard: Scorecard; lessons: LessonView[]; total: number; invalidated: number; retired: number }

/** D7 for moni's plan prompt: the four numbers in words, no rates (fewer than 20 tasks say little). */
export function scorecardWords(s: Scorecard): string {
  const last = s.lastFailedAt ? `最近一次验收不通过 ${s.lastFailedAt.slice(0, 16).replace("T", " ")}（UTC）` : "还没有验收不通过";
  return `这类活完成 ${s.tasks} 个，一次通过 ${s.firstPass} 个，返工 ${s.reworks} 次，${last}` +
    (s.tasks < 20 ? "；不到 20 个，只作参考" : "");
}

export async function scorecard(tx: StoreTransaction, capability: string): Promise<Scorecard> {
  const r = (await tx.query<{ tasks: number; first_pass: number; reworks: number; last_failed_at: Date | null }>(
    `SELECT tasks, first_pass, reworks, last_failed_at FROM monitor_bot_scorecard WHERE ${scoped} AND capability=$4`, [...owner(tx), capability])).rows[0];
  return { tasks: r?.tasks ?? 0, firstPass: r?.first_pass ?? 0, reworks: r?.reworks ?? 0, lastFailedAt: r?.last_failed_at?.toISOString() ?? null };
}

/** The sub-Bot page: the capability's scorecard and every live lesson, the first 5 marked as carried. */
export async function capabilityRecord(tx: StoreTransaction, capability: string): Promise<CapabilityRecord> {
  const rows = (await tx.query<{ id: string; lesson: string; hits: number; receipt: string | null; title: string | null; last_hit_at: Date;
    invalidated: boolean; retired: boolean }>(
    `SELECT m.id, m.lesson, m.hits, t.receipt AS receipt, t.title, m.last_hit_at, m.invalidated_at IS NOT NULL AS invalidated, m.retired_at IS NOT NULL AS retired
       FROM monitor_improvement_records m LEFT JOIN monitor_tasks t ON t.organization_id=m.organization_id AND t.project_id=m.project_id
        AND t.user_id=m.user_id AND t.id=m.source_task_id
      WHERE m.organization_id=$1 AND m.project_id=$2 AND m.user_id=$3 AND m.capability=$4
      ORDER BY m.hits DESC, m.last_hit_at DESC, m.id LIMIT 500`, [...owner(tx), capability])).rows;
  const live = rows.filter(r => !r.invalidated && !r.retired);
  return {
    capability, scorecard: await scorecard(tx, capability), total: live.length,
    invalidated: rows.filter(r => r.invalidated).length, retired: rows.filter(r => r.retired && !r.invalidated).length,
    lessons: live.map((r, i) => ({ id: r.id, lesson: r.lesson, hits: r.hits, carried: i < LESSONS_CARRIED,
      source: r.title ? `「${clip(r.title, 40)}」` : r.receipt, lastHitAt: r.last_hit_at.toISOString() })),
  };
}

/** 作废 from the sub-Bot page (or moni's improvement_record_write): never a delete; D5 撤回 puts it back. */
export async function invalidateLesson(tx: StoreTransaction, id: string, by: "owner" | "moni", reason = ""): Promise<{ capability: string } | undefined> {
  const row = (await tx.query<{ capability: string }>(`UPDATE monitor_improvement_records SET invalidated_at=clock_timestamp(), invalid_reason=$5,
      invalidated_by=$6, updated_at=clock_timestamp() WHERE ${scoped} AND id=$4 AND invalidated_at IS NULL RETURNING capability`,
    [...owner(tx), id, clip(reason, 200) || null, by])).rows[0];
  if (row) await appendAudit(tx, { action: "improvement.invalidated", objectType: "capability", objectId: row.capability, outcome: "SUCCEEDED",
    details: { recordId: id, by } });
  return row;
}
