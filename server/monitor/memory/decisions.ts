import { randomUUID } from "node:crypto";
import { alwaysConfirm, type AuthorizationAction, type Evaluation } from "../authorization.ts";
import { appendAudit } from "../store/repositories.ts";
import type { StoreTransaction } from "../store/types.ts";
import { requestDigest } from "../../routes/monitor/shared.ts";
import type {
  DecisionBasis, DecisionPattern, DecisionPatternView, DecisionRecordView, DecisionStreak, Delegation,
} from "../../../web/monitor/src/memory-contract.ts";

// PA-08: deciding on the owner's behalf after three matching decisions.
//
// A decision pattern is one user, project, action, key conditions and impact.
// When the owner answered three independent matters of the same pattern in a
// row with the same explicit choice, the fourth may be answered the same way,
// but only for an action that evaluate() already put inside the authorized
// scope ("auto"). This never turns "ask" into "auto": the per-use actions
// (ALWAYS_CONFIRM: 扩权、改告警标准、改告警接收人、代码合并、生产发布) are never
// delegated, however many times the owner approved them.
//
// What stops reuse at once:
// - another project, condition or impact: another pattern, no history;
// - the owner choosing differently: the latest answer breaks the streak;
// - forgetting: the pattern's rows are deleted;
// - revoking: any grant of this owner revoked after a decision (an explicit
//   revoke, a new task revision or a reassignment, all written to
//   monitor_grants.revoked_at by 024) voids every decision before it;
// - a new version of the task a decision belonged to voids that decision and
//   every earlier one.
// Repeats of one matter, retries, silence and delegated answers never count.

export const STREAK = 3;

export interface DecisionRecord {
  id: string;
  itemRef: string;
  choice: string;
  source: "user" | "delegated";
  decidedAt: Date;
  /** The task it belonged to has a newer revision now (or is gone). */
  stale?: boolean;
}

export interface MemoryContext {
  /** The action the choice leads to, as passed to evaluate(). */
  action: Pick<AuthorizationAction, "kind">;
  pattern: DecisionPattern;
  /** The independent matter being decided now. */
  itemRef: string;
  /** Rows of this pattern only, in any order. */
  history: readonly DecisionRecord[];
  /** The latest grant revoke of this owner, if any. */
  revokedAt?: Date | null;
}

const fail = (statusCode: number, message: string): never => { throw Object.assign(new Error(message), { statusCode }); };
const text = (raw: unknown, max: number, what: string): string => {
  const value = typeof raw === "string" ? raw.normalize("NFC").trim() : "";
  if (!value || value.length > max || /[\0\r\n]/.test(value)) fail(400, what + "无效。");
  return value;
};
const KEY = /^[\w.:-]{1,50}$/;

/** Validate and normalise a pattern; the digest of the result is its identity. */
export function normalizePattern(raw: unknown): DecisionPattern {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail(400, "决定类别无效。");
  const p = raw as Record<string, unknown>;
  if (Object.keys(p).some(k => !["project", "action", "conditions", "impact"].includes(k))) fail(400, "决定类别有不支持的字段。");
  const action = text(p.action, 100, "动作");
  if (!/^[\w.:-]{1,100}$/.test(action)) fail(400, "动作无效。");
  const conditions: Record<string, string> = {};
  if (p.conditions !== undefined) {
    if (!p.conditions || typeof p.conditions !== "object" || Array.isArray(p.conditions)) fail(400, "关键条件无效。");
    const entries = Object.entries(p.conditions as Record<string, unknown>);
    if (entries.length > 20) fail(400, "关键条件太多。");
    for (const [k, v] of entries.sort(([a], [b]) => a.localeCompare(b))) {
      if (!KEY.test(k)) fail(400, "关键条件名无效。");
      conditions[k] = text(v, 200, "关键条件");
    }
  }
  return { project: text(p.project, 200, "项目"), action, conditions, impact: text(p.impact, 200, "影响范围") };
}
export const patternDigest = (pattern: DecisionPattern) => requestDigest(["pa08.pattern", pattern]);

const newestFirst = (a: DecisionRecord, b: DecisionRecord) => b.decidedAt.getTime() - a.decidedAt.getTime() || b.id.localeCompare(a.id);
const basisOf = (r: DecisionRecord): DecisionBasis => ({ id: r.id, itemRef: r.itemRef, choice: r.choice, decidedAt: r.decidedAt.toISOString() });

/** The owner's current run of identical explicit answers, after every reset. */
export function streakOf(history: readonly DecisionRecord[], revokedAt?: Date | null, exceptItem?: string): DecisionStreak & { records: DecisionRecord[] } {
  const own = history.filter(r => r.source === "user").sort(newestFirst);
  const staleAt = own.find(r => r.stale)?.decidedAt;
  const cut = [revokedAt, staleAt].filter((d): d is Date => !!d).sort((a, b) => b.getTime() - a.getTime())[0];
  const live = own.filter(r => !r.stale && (!cut || r.decidedAt > cut) && r.itemRef !== exceptItem);
  const first = live[0];
  if (!first) return { count: 0, ready: false, reason: cut ? "授权或任务版本变了，重新累计" : "还没有你的同类决定", records: [] };
  const same: DecisionRecord[] = [];
  for (const r of live) { if (r.choice !== first.choice) break; same.push(r); }
  const ready = same.length >= STREAK;
  const reason = ready ? `你最近 ${STREAK} 次同类决定都选了「${first.choice}」`
    : same.length < live.length ? `你最近改了决定，「${first.choice}」已连续 ${same.length} 次，满 ${STREAK} 次才代办`
    : `「${first.choice}」已连续 ${same.length} 次，满 ${STREAK} 次才代办`;
  return { choice: first.choice, count: same.length, ready, reason, records: same.slice(0, STREAK) };
}

/**
 * PA-08's wrapper around evaluate(): given its result for the action a choice
 * leads to, say whether the choice may be made on the owner's behalf, and on
 * which three earlier decisions. Pure; delegationFor() loads the context.
 */
export function delegateDecision(evaluation: Evaluation, ctx: MemoryContext): Delegation {
  const no = (reason: string): Delegation => ({ delegate: false, reason, basis: [] });
  if (alwaysConfirm(ctx.action.kind) || alwaysConfirm(ctx.pattern.action)) return no("这类操作必须每次由你确认，不按以往决定代办");
  if (evaluation.decision !== "auto") return no("不在已授权范围内，要你决定：" + evaluation.reason);
  if (ctx.history.some(r => r.source === "user" && r.itemRef === ctx.itemRef)) return no("这件事你已经决定过");
  const streak = streakOf(ctx.history, ctx.revokedAt, ctx.itemRef);
  if (!streak.ready) return no(streak.reason);
  return { delegate: true, choice: streak.choice!, reason: streak.reason + "，这次按此代办", basis: streak.records.map(basisOf) };
}

// ---------------------------------------------------------------------------
// Storage

const owner = (tx: StoreTransaction) => [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId];
const scoped = "d.organization_id=$1 AND d.project_id=$2 AND d.user_id=$3";

interface Row {
  id: string; pattern_digest: string; pattern: DecisionPattern; item_ref: string; choice: string; source: "user" | "delegated";
  basis: DecisionBasis[] | null; decided_at: Date; stale: boolean;
}
const ROWS = `SELECT d.id,d.pattern_digest,d.pattern,d.item_ref,d.choice,d.source,d.basis,d.decided_at,
    (d.task_id IS NOT NULL AND t.revision IS DISTINCT FROM d.task_revision) AS stale
  FROM monitor_decisions d LEFT JOIN monitor_tasks t ON t.organization_id=d.organization_id AND t.project_id=d.project_id
    AND t.user_id=d.user_id AND t.id=d.task_id
  WHERE ${scoped}`;
const record = (r: Row): DecisionRecord => ({ id: r.id, itemRef: r.item_ref, choice: r.choice, source: r.source, decidedAt: r.decided_at, stale: r.stale });

async function revokedAt(tx: StoreTransaction): Promise<Date | null> {
  return (await tx.query<{ at: Date | null }>(`SELECT max(revoked_at) AS at FROM monitor_grants
    WHERE organization_id=$1 AND project_id=$2 AND user_id=$3`, owner(tx))).rows[0]?.at ?? null;
}
async function taskRevision(tx: StoreTransaction, taskId: string | undefined): Promise<number | null> {
  if (taskId === undefined) return null;
  const row = (await tx.query<{ revision: number }>(`SELECT revision FROM monitor_tasks
    WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4`, [...owner(tx), taskId])).rows[0];
  return row ? row.revision : fail(404, "任务不存在或不可见。");
}

export interface DecisionInput { pattern: unknown; itemRef: string; choice: string; taskId?: string | undefined }

/**
 * Record one explicit answer of the owner. The same matter again only counts
 * once: the same choice changes nothing, another choice replaces it and, being
 * the newest answer, breaks the streak.
 */
export async function recordDecision(tx: StoreTransaction, input: DecisionInput): Promise<{ id: string; counted: boolean; changed: boolean }> {
  const pattern = normalizePattern(input.pattern);
  const digest = patternDigest(pattern);
  const itemRef = text(input.itemRef, 200, "事项");
  const choice = text(input.choice, 200, "决定");
  const revision = await taskRevision(tx, input.taskId);
  const written = (await tx.query<{ id: string; inserted: boolean }>(
    `INSERT INTO monitor_decisions AS d (organization_id,project_id,user_id,id,pattern_digest,pattern,item_ref,task_id,task_revision,choice,source)
     VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10,'user')
     ON CONFLICT (organization_id,project_id,user_id,pattern_digest,item_ref) WHERE source='user'
     DO UPDATE SET choice=EXCLUDED.choice,decided_at=clock_timestamp(),task_id=EXCLUDED.task_id,task_revision=EXCLUDED.task_revision
       WHERE d.choice IS DISTINCT FROM EXCLUDED.choice OR d.task_id IS DISTINCT FROM EXCLUDED.task_id OR d.task_revision IS DISTINCT FROM EXCLUDED.task_revision
     RETURNING d.id,(xmax=0) AS inserted`,
    [...owner(tx), randomUUID(), digest, JSON.stringify(pattern), itemRef, input.taskId ?? null, revision, choice])).rows[0];
  if (!written) {
    const id = (await tx.query<{ id: string }>(`SELECT d.id FROM monitor_decisions d WHERE ${scoped} AND d.pattern_digest=$4
      AND d.item_ref=$5 AND d.source='user'`, [...owner(tx), digest, itemRef])).rows[0]!.id;
    return { id, counted: false, changed: false };
  }
  await appendAudit(tx, { action: "memory.decision.recorded", objectType: "decision", objectId: written.id, outcome: "SUCCEEDED",
    details: { digest, action: pattern.action, project: pattern.project, itemRef, choice, replaced: !written.inserted } });
  return { id: written.id, counted: written.inserted, changed: !written.inserted };
}

/**
 * Load the pattern's history and decide (see delegateDecision). A delegation
 * is written with its three bases and audited in the caller's transaction, so
 * it is visible exactly when the action it answered is.
 */
export async function delegationFor(tx: StoreTransaction, evaluation: Evaluation,
  input: { action: Pick<AuthorizationAction, "kind">; pattern: unknown; itemRef: string; taskId?: string | undefined }): Promise<Delegation> {
  const pattern = normalizePattern(input.pattern);
  const digest = patternDigest(pattern);
  const itemRef = text(input.itemRef, 200, "事项");
  const rows = (await tx.query<Row>(ROWS + " AND d.pattern_digest=$4 ORDER BY d.decided_at DESC,d.id DESC LIMIT 200", [...owner(tx), digest])).rows;
  // shortcut: a matter answered twice concurrently may get two delegated rows; both carry the same choice and bases.
  const earlier = rows.find(r => r.source === "delegated" && r.item_ref === itemRef && !r.stale);
  const result = delegateDecision(evaluation, { action: input.action, pattern, itemRef, history: rows.map(record), revokedAt: await revokedAt(tx) });
  if (!result.delegate) return result;
  if (earlier && earlier.choice === result.choice) return { ...result, recordId: earlier.id };
  const revision = await taskRevision(tx, input.taskId);
  const id = randomUUID();
  await tx.query(`INSERT INTO monitor_decisions (organization_id,project_id,user_id,id,pattern_digest,pattern,item_ref,task_id,task_revision,choice,source,basis)
    VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10,'delegated',$11::jsonb)`,
    [...owner(tx), id, digest, JSON.stringify(pattern), itemRef, input.taskId ?? null, revision, result.choice, JSON.stringify(result.basis)]);
  await appendAudit(tx, { action: "memory.decision.delegated", objectType: "decision", objectId: id, outcome: "ALLOWED",
    authorizationRef: evaluation.grantIds.join(","),
    details: { digest, action: pattern.action, actionKind: input.action.kind, project: pattern.project, itemRef, choice: result.choice,
      basis: result.basis.map(b => b.id), grantIds: evaluation.grantIds } });
  return { ...result, recordId: id };
}

/** Every pattern of the owner, newest first, with its current streak and recent rows. */
export async function listDecisions(tx: StoreTransaction): Promise<{ items: DecisionPatternView[] }> {
  const rows = (await tx.query<Row>(ROWS + " ORDER BY d.decided_at DESC,d.id DESC LIMIT 1000", owner(tx))).rows;
  const revoked = await revokedAt(tx);
  const groups = new Map<string, Row[]>();
  for (const r of rows) groups.set(r.pattern_digest, [...(groups.get(r.pattern_digest) ?? []), r]);
  return { items: [...groups.entries()].map(([digest, list]) => {
    const pattern = list[0]!.pattern;
    const { records: _records, ...streak } = streakOf(list.map(record), revoked);
    const records: DecisionRecordView[] = list.slice(0, 20).map(r => ({ id: r.id, itemRef: r.item_ref, choice: r.choice, source: r.source,
      decidedAt: r.decided_at.toISOString(), stale: r.stale, ...(r.basis ? { basis: r.basis } : {}) }));
    return { digest, pattern, alwaysConfirm: alwaysConfirm(pattern.action), streak, records };
  }) };
}

/** Forget a pattern: its rows are deleted, so reuse stops and nothing can rebuild it. */
export async function forgetDecisions(tx: StoreTransaction, digest: string): Promise<{ deleted: number }> {
  if (!/^[0-9a-f]{64}$/.test(digest)) fail(400, "决定类别无效。");
  const deleted = (await tx.query(`DELETE FROM monitor_decisions d WHERE ${scoped} AND d.pattern_digest=$4`, [...owner(tx), digest])).rowCount ?? 0;
  if (!deleted) fail(404, "没有这类决定的记录。");
  await appendAudit(tx, { action: "memory.decision.forgotten", objectType: "decision", objectId: digest, outcome: "SUCCEEDED", details: { deleted } });
  return { deleted };
}
