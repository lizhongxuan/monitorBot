import { randomUUID } from "node:crypto";

import type { RevokeCardView, RevokeItemView } from "../../web/monitor/src/revoke-contract.ts";
import { activateCombination, classifyChange, rollbackPrecheck, type ChangeClass, type ChangeShape } from "./config-combinations.ts";
import { rollback as rollbackBot } from "./managed-bots/runner.ts";

/** The pre-check items that mean "the source cannot be read" after a revoke (定法 2); the owner may confirm past them. */
const UNREADABLE = ["source", "samples"];
const AUTH = "authorization";
import { correctProxyAnswer } from "./proxy-answer.ts";
import { changeKey, FORGET_DAYS, labelOf, type Row } from "./memory/preferences.ts";
import { appendAudit } from "./store/repositories.ts";
import type { StoreTransaction } from "./store/types.ts";

// D5 撤回: "不对 / 改回去 / 撤回" in the main session gives one card listing
// the newest 5 changes (one per object, 定法 15), newest picked. A change that
// would change alert results (D4 classifyChange, after one trial read of the
// source) needs "确认撤回"; anything else takes effect on the click. A revoke is
// audited, told at once, and can be restored. Revoked changes are not listed
// again and a revoke is not itself a new change (定法 13).
//
// Lists preferences, rule + collector combinations, D6 lessons (a new one, 作废,
// 自动去掉), moni's answers to sub-Bots (D3: taken back by giving the right
// answer in place), D8-D10 settings, plugins and tool switches, and sub-Bot configuration versions (back to the parent).

export const RECENT_CHANGES = 5;
const owner = (tx: StoreTransaction) => [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId];
const scoped = "organization_id=$1 AND project_id=$2 AND user_id=$3";
const fail = (statusCode: number, message: string): never => { throw Object.assign(new Error(message), { statusCode }); };
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** D4 classes plus the D8-D10 categories (定法 16): anything but result_preserving needs "确认撤回". */
export type RevokeClass = ChangeClass | "notify.recipients.change" | "access.widen" | "budget.raise";

interface Change {
  key: string; type: "preference" | "combination" | "lesson" | "proxy" | "setting" | "plugin" | "tool" | "bot"; objectId: string; what: string; by: "you" | "moni";
  /** D3: the question moni answered; taking the answer back means giving the right one in place. */
  question?: string;
  at: Date; changeClass: RevokeClass; effect: string | null;
  before: Record<string, unknown>; after: Record<string, unknown>;
  /** D8-D10: the monitor_setting_changes row. */
  changeId?: string;
}

async function preferenceChanges(tx: StoreTransaction): Promise<Change[]> {
  // Memory line L1 (§5.2, §5.3): a forget is a change of its own for 7 days; taking it back puts the item back.
  const rows = (await tx.query<Row>(`SELECT * FROM monitor_preferences WHERE ${scoped} AND (status='active'
      OR (status='forgotten' AND forgotten_at > clock_timestamp() - make_interval(days => $4)))
     ORDER BY coalesce(forgotten_at, updated_at) DESC LIMIT 20`, [...owner(tx), FORGET_DAYS])).rows;
  // A preference never decides an alert, so taking it back never changes one.
  return rows.map((r): Change => r.status === "forgotten" ? {
    // Named by its kind or topic, never the value the owner had moni forget; no topic or value for L0's pin to match.
    key: changeKey(r), type: "preference", objectId: r.id, by: "you", at: r.forgotten_at!, what: `忘掉「${labelOf(r)}」`,
    changeClass: "result_preserving", effect: null, before: { forgotten: true, kind: r.kind }, after: { restored: true },
  } : {
    key: changeKey(r), type: "preference", objectId: r.id, by: "you", at: r.updated_at,
    what: r.previous_value === null ? `记住「${r.topic}」：${r.value}` : `「${r.topic}」从「${r.previous_value}」改成「${r.value}」`,
    changeClass: "result_preserving", effect: null,
    // What 恢复 needs to put a removed item back whole; ids, never the owner's words (§7).
    before: { topic: r.topic, value: r.value, previousValue: r.previous_value, project: r.subject_project, kind: r.kind, use: r.use,
      sensitive: r.sensitive, source: r.source, ...(r.chat_id ? { chatId: r.chat_id } : {}), ...(r.turn_id ? { turnId: r.turn_id } : {}) },
    after: r.previous_value === null ? { deleted: true } : { topic: r.topic, value: r.previous_value },
  });
}

interface PairRow {
  id: string; previousId: string; ruleId: string; ruleName: string; ruleVersion: number; previousRuleVersion: number;
  activatedAt: Date; createdBy: string; capabilityId: string | null;
  definition: unknown; severity: string; policy: unknown; previousDefinition: unknown; previousSeverity: string; previousPolicy: unknown;
}

async function combinationChanges(tx: StoreTransaction): Promise<Change[]> {
  const rows = (await tx.query<PairRow>(
    `SELECT c.id, c.previous_id AS "previousId", c.rule_id AS "ruleId", r.name AS "ruleName", c.rule_version AS "ruleVersion",
            p.rule_version AS "previousRuleVersion", c.activated_at AS "activatedAt", c.created_by AS "createdBy",
            cv.definition->>'capabilityId' AS "capabilityId",
            v.definition, v.severity, v.notification_policy AS policy,
            pv.definition AS "previousDefinition", pv.severity AS "previousSeverity", pv.notification_policy AS "previousPolicy"
       FROM monitor_config_combinations c
       JOIN monitor_config_combinations p ON p.organization_id = c.organization_id AND p.project_id = c.project_id
        AND p.id = c.previous_id AND p.status = 'SUPERSEDED'
       JOIN rules r ON r.organization_id = c.organization_id AND r.project_id = c.project_id AND r.id = c.rule_id
       JOIN rule_versions v ON v.organization_id = c.organization_id AND v.project_id = c.project_id AND v.rule_id = c.rule_id AND v.version = c.rule_version
       JOIN rule_versions pv ON pv.organization_id = p.organization_id AND pv.project_id = p.project_id AND pv.rule_id = p.rule_id AND pv.version = p.rule_version
       JOIN collector_versions cv ON cv.organization_id = p.organization_id AND cv.project_id = p.project_id
        AND cv.collector_id = p.collector_id AND cv.version = p.collector_version
      WHERE c.organization_id = $1 AND c.project_id = $2 AND c.status = 'ACTIVE' AND c.activated_at IS NOT NULL
      ORDER BY c.activated_at DESC LIMIT 20`, [tx.scope.organizationId, tx.scope.projectId])).rows;
  const changes: Change[] = [];
  for (const row of rows) {
    // D4 on the way back: the pair that runs now (v1) against the one a revoke would put back (v2), over stored events.
    const samples = row.capabilityId ? (await tx.query<{ payload: unknown }>(
      `SELECT payload FROM source_events WHERE organization_id = $1 AND project_id = $2 AND source_id = $3
        ORDER BY received_at DESC, id DESC LIMIT 25`, [tx.scope.organizationId, tx.scope.projectId, row.capabilityId])).rows : [];
    const now: ChangeShape = { rule: { definition: row.definition, severity: row.severity, notificationPolicy: row.policy } };
    const back: ChangeShape = { rule: { definition: row.previousDefinition, severity: row.previousSeverity, notificationPolicy: row.previousPolicy } };
    // 定法 2 (roles review P1-3): a revoke after which the source cannot be read any more (the old rule cannot judge the
    // newest data, or the old pair's source or key is gone) changes results: the item is a confirmation, it says so.
    // No stored sample at all is not "cannot be read": there is nothing to judge either way.
    // Rereview P2-N4: (b) the listing judges stored samples only and never reads the source inside this transaction;
    // (a) a changed read scope, key or source version is its own class (会多给权限), never folded into 会改告警结果.
    const failed = ((await rollbackPrecheck(tx, row.previousId, { storedOnly: true })) ?? [])
      .filter((c) => (UNREADABLE.includes(c.id) || c.id === AUTH) && !(c.id === "samples" && c.detail === "没有可核对的样本。"));
    const unreadable = failed.filter((c) => c.id !== AUTH), widens = failed.filter((c) => c.id === AUTH);
    const changeClass: RevokeClass = widens.length ? "access.widen" : unreadable.length ? "alert.criteria.change" : classifyChange(now, back, samples);
    const effect = [
      ...(widens.length ? [`撤回后会用回当时的读取权限：${widens.map((c) => c.detail).join(" ")}`] : []),
      ...(unreadable.length ? [`撤回后会再读不到：${unreadable.map((c) => c.detail).join(" ")}`] : []),
    ];
    changes.push({
      key: `combination:${row.id}:${new Date(row.activatedAt).getTime()}`, type: "combination", objectId: row.id, at: row.activatedAt,
      by: row.createdBy === tx.scope.userId ? "you" : "moni",
      what: `「${row.ruleName}」从 v${row.previousRuleVersion} 换成 v${row.ruleVersion}`,
      changeClass,
      effect: effect.length ? `${effect.join("")}撤回后「${row.ruleName}」先停止自动修理，等你恢复。`
        : changeClass === "result_preserving" ? null
        : `撤回后「${row.ruleName}」退回 v${row.previousRuleVersion}，用最近 ${samples.length} 条数据核对不能证明提醒结果不变。`,
      // The checks the card told the owner about: a confirmed revoke lets exactly these through, nothing more.
      before: { combinationId: row.id, ruleVersion: row.ruleVersion, ...(failed.length ? { told: failed.map((c) => c.id) } : {}) },
      after: { combinationId: row.previousId, ruleVersion: row.previousRuleVersion, ruleId: row.ruleId },
    });
  }
  return changes;
}

type LessonChange = "created" | "invalidated" | "retired";
const short = (s: string) => s.length > 60 ? s.slice(0, 59) + "…" : s;

/**
 * D6: a lesson's last change. A lesson never decides an alert, so taking one back never changes one. A
 * lesson revoked after its last change lists nothing (the revoke is not a change of its own, 定法 13).
 */
async function lessonChanges(tx: StoreTransaction): Promise<Change[]> {
  const rows = (await tx.query<{ id: string; capability: string; lesson: string; hits: number; created_at: Date; invalidated_at: Date | null;
    invalidated_by: string | null; retired_at: Date | null; revoked_at: Date | null; bot: string | null }>(
    `SELECT m.id, m.capability, m.lesson, m.hits, m.created_at, m.invalidated_at, m.invalidated_by, m.retired_at,
            (SELECT max(r.created_at) FROM monitor_revocations r WHERE r.organization_id=m.organization_id AND r.project_id=m.project_id
              AND r.user_id=m.user_id AND r.object_type='lesson' AND r.object_id=m.id::text) AS revoked_at,
            (SELECT b.name FROM monitor_managed_bots b WHERE b.organization_id=m.organization_id AND b.project_id=m.project_id
              AND b.user_id=m.user_id AND b.capability=m.capability ORDER BY b.created_at DESC LIMIT 1) AS bot
       FROM monitor_improvement_records m WHERE m.organization_id=$1 AND m.project_id=$2 AND m.user_id=$3
        AND (m.invalidated_at IS NOT NULL OR m.retired_at IS NOT NULL OR m.hits = 1)
      ORDER BY greatest(m.created_at, coalesce(m.invalidated_at, m.created_at), coalesce(m.retired_at, m.created_at)) DESC LIMIT 20`, owner(tx))).rows;
  const out: Change[] = [];
  for (const r of rows) {
    const [kind, at]: [LessonChange, Date] = r.invalidated_at ? ["invalidated", r.invalidated_at] : r.retired_at ? ["retired", r.retired_at] : ["created", r.created_at];
    if (r.revoked_at && r.revoked_at >= at) continue;
    const of = `「${r.bot ?? r.capability}」的改进档案`;
    out.push({
      key: `lesson:${r.id}:${kind}:${at.getTime()}`, type: "lesson", objectId: r.id, at, changeClass: "result_preserving", effect: null,
      by: kind === "invalidated" && r.invalidated_by === "owner" ? "you" : "moni",
      what: kind === "invalidated" ? `${of}作废了一条：${short(r.lesson)}`
        : kind === "retired" ? `${of}自动去掉了一条：${short(r.lesson)}` : `${of}记下一条：${short(r.lesson)}`,
      before: { kind, capability: r.capability }, after: { kind },
    });
  }
  return out;
}

/** Put a lesson back (revoke) or apply its change again (restore). */
async function applyLesson(tx: StoreTransaction, id: string, kind: LessonChange, direction: "revoke" | "restore"): Promise<boolean> {
  const set = direction === "revoke"
    ? { created: "invalidated_at=clock_timestamp(), invalidated_by='owner', invalid_reason='撤回'", invalidated: "invalidated_at=NULL, invalidated_by=NULL, invalid_reason=NULL",
        // The count of clean tasks starts again, or the next passed task would take it out at once.
        retired: "retired_at=NULL, last_hit_at=clock_timestamp()" }[kind]
    : { created: "invalidated_at=NULL, invalidated_by=NULL, invalid_reason=NULL", invalidated: "invalidated_at=clock_timestamp(), invalidated_by='owner'",
        retired: "retired_at=clock_timestamp()" }[kind];
  const guard = direction === "revoke"
    ? { created: "invalidated_at IS NULL AND retired_at IS NULL", invalidated: "invalidated_at IS NOT NULL", retired: "retired_at IS NOT NULL AND invalidated_at IS NULL" }[kind]
    : { created: "invalidated_at IS NOT NULL", invalidated: "invalidated_at IS NULL", retired: "retired_at IS NULL AND invalidated_at IS NULL" }[kind];
  const r = await tx.query(`UPDATE monitor_improvement_records SET ${set}, updated_at=clock_timestamp() WHERE ${scoped} AND id=$4::uuid AND ${guard}`,
    [...owner(tx), id]);
  return !!r.rowCount;
}

/**
 * D3: moni's answers to a sub-Bot that still stand. An answer the owner already put right (VOID) is not listed again
 * (定法 13). An answer never decides an alert, so putting it right never changes one.
 */
async function proxyChanges(tx: StoreTransaction): Promise<Change[]> {
  const rows = (await tx.query<{ id: string; question: string; answer: string; created_at: Date }>(
    `SELECT id, question, answer, created_at FROM monitor_proxy_answers WHERE ${scoped} AND status = 'ACTIVE'
      ORDER BY created_at DESC LIMIT 20`, owner(tx))).rows;
  return rows.map((r) => ({
    key: `proxy:${r.id}`, type: "proxy", objectId: r.id, by: "moni", at: r.created_at, changeClass: "result_preserving", effect: null,
    what: `代答：${short(r.question.replace(/[？?]$/, ""))} → ${short(r.answer.replace(/。$/, ""))}`, question: r.question,
    before: { answer: r.answer }, after: {},
  }));
}

/**
 * D8-D10: the last change of each setting, plugin and tool switch that is still in effect (定法 15: only an object's
 * last change; once it is taken back, the change before it is the last one). What taking it back would do is judged
 * here, by direction: raising a spending limit again is budget.raise, turning a tool on again widens access, a plugin
 * that monitors read stopping changes alert results, a channel coming or going changes where notices go.
 */
async function settingChanges(tx: StoreTransaction): Promise<Change[]> {
  const rows = (await tx.query<{ id: string; object_type: "setting" | "plugin" | "tool"; object_key: string; what: string; before_value: unknown;
    after_value: unknown; changed_by: string; categories: string[]; created_at: Date }>(
    `SELECT DISTINCT ON (object_type, object_key) id, object_type, object_key, what, before_value, after_value, changed_by, categories, created_at
       FROM monitor_setting_changes WHERE ${scoped} AND revoked_at IS NULL ORDER BY object_type, object_key, created_at DESC, id DESC`, owner(tx))).rows;
  const off = new Set((await tx.query<{ tool: string }>(`SELECT tool FROM monitor_tool_prefs WHERE ${scoped}`, owner(tx))).rows.map(r => r.tool));
  const out: Change[] = [];
  const { SETTINGS, storedSetting, CADENCE, pollMonitors } = await import("./settings.ts");
  const { getPlugin, pluginMonitors } = await import("./plugins.ts");
  for (const r of rows) {
    const before = record(r.before_value), after = record(r.after_value);
    let changeClass: RevokeClass = "result_preserving", effect: string | null = null;
    if (r.object_type === "setting") {
      // Only while the value is what this change set (a later change of the same setting replaced it otherwise).
      const now = await storedSetting(tx, r.object_key);
      if (JSON.stringify(now ?? null) !== JSON.stringify(r.after_value ?? null)) continue;
      const def = (SETTINGS as Record<string, { spend?: boolean; name: string }>)[r.object_key];
      if (def?.spend && Number(r.before_value) > Number(r.after_value)) {
        changeClass = "budget.raise"; effect = `撤回后${def.name}回到每天 ${String(r.before_value)}，比现在多。调高花钱上限要你点头。`;
      }
      if (r.object_key.startsWith(CADENCE)) {
        const m = (await pollMonitors(tx)).find(x => x.id === r.object_key.slice(CADENCE.length));
        if (m?.freshness && Number(r.before_value) > m.freshness) {
          changeClass = "alert.criteria.change"; effect = `撤回后「${m.name}」回到每 ${String(r.before_value)} 秒查一次，比来源更新得慢，中间的变化可能来不及提醒你。`;
        }
      }
    } else if (r.object_type === "tool") {
      // Only while the switch is where this change put it.
      if (off.has(r.object_key) !== (after.off === true)) continue;
      if (after.off === true) { changeClass = "access.widen"; effect = `撤回后 moni 和它派的子 Bot 又能用${r.what.replace(/：.*$/, "")}。`; }
    } else {
      const p = await getPlugin(tx, r.object_key);
      if (!p || (p.status === "DISABLED") !== (after.status === "DISABLED")) continue;
      // An upgrade is still in effect only while that version runs.
      if (after.hash && after.status !== "DISABLED" && after.hash !== p.manifestHash) continue;
      const stop = after.status !== "DISABLED";
      if (before.status === "ACTIVE" && after.status === "ACTIVE") {
        // An upgrade: going back a version changes what monitors read, judged like any other change of a source (D4).
        const monitors = p.kind === "source" ? await pluginMonitors(tx, p) : [];
        if (monitors.length) { changeClass = "alert.criteria.change"; effect = `撤回后 ${p.name} 退回上一版，${monitors.map(m => `「${m}」`).join("、")}读到的字段可能不同。先试读一次。`; }
      } else if (p.kind === "channel") {
        changeClass = "notify.recipients.change";
        effect = stop ? `撤回后要告诉你的事不再发到${p.name}，只在 MonitorBot 里出现。` : `撤回后要告诉你的事又会发一份到${p.name}。`;
      } else if (stop) {
        const monitors = await pluginMonitors(tx, p);
        if (monitors.length) { changeClass = "alert.criteria.change"; effect = `撤回后${monitors.map(m => `「${m}」`).join("、")}读不到数据，不再提醒你。`; }
      }
    }
    out.push({ key: `${r.object_type}:${r.id}`, type: r.object_type, objectId: r.object_key, changeId: r.id, at: r.created_at, what: r.what,
      by: r.changed_by === "moni" ? "moni" : "you", changeClass, effect, before: { ...before, value: r.before_value }, after: { ...after, value: r.after_value } });
  }
  return out;
}

/**
 * D5 table row 2 (roles review P1-2): a sub-Bot's configuration version, taken back by making its parent version the one
 * new tasks get. The key carries when the version became active, so a version made active again (恢复, or a later
 * rollback) is a change of its own. Going back to a parent with MonitorBot tools the current one lacks widens access.
 */
async function botChanges(tx: StoreTransaction): Promise<Change[]> {
  const rows = (await tx.query<{ id: string; name: string; version: number; parent: number; promoted_at: Date; reason: string | null;
    tools: string[] | null; parent_tools: string[] | null }>(
    `SELECT b.id, b.name, v.version, v.parent_version AS parent, v.promoted_at, v.reason,
            ARRAY(SELECT jsonb_array_elements_text(coalesce(v.spec->'moniTools','[]'::jsonb))) AS tools,
            ARRAY(SELECT jsonb_array_elements_text(coalesce(p.spec->'moniTools','[]'::jsonb))) AS parent_tools
       FROM monitor_managed_bots b JOIN monitor_managed_bot_versions v ON v.managed_bot_id=b.id AND v.version=b.active_version
       JOIN monitor_managed_bot_versions p ON p.managed_bot_id=b.id AND p.version=v.parent_version AND p.status IN ('RETIRED','ACTIVE')
      WHERE b.organization_id=$1 AND b.project_id=$2 AND b.user_id=$3 AND b.status='ACTIVE' AND v.promoted_at IS NOT NULL
      ORDER BY v.promoted_at DESC LIMIT 20`, owner(tx))).rows;
  return rows.map((r) => {
    const more = (r.parent_tools ?? []).filter((t) => !(r.tools ?? []).includes(t));
    return { key: `bot:${r.id}:${r.version}:${new Date(r.promoted_at).getTime()}`, type: "bot" as const, objectId: r.id, by: "moni" as const, at: r.promoted_at,
      what: `子 Bot「${short(r.name)}」从 v${r.parent} 换成 v${r.version}${r.reason ? `（${short(r.reason)}）` : ""}`,
      changeClass: more.length ? "access.widen" as const : "result_preserving" as const,
      effect: more.length ? `撤回后「${short(r.name)}」退回 v${r.parent}，又能用 ${more.join("、")}。` : null,
      before: { version: r.version }, after: { version: r.parent } };
  });
}

async function revokedKeys(tx: StoreTransaction): Promise<Map<string, Date>> {
  const rows = (await tx.query<{ key: string; at: Date }>(
    `SELECT change_key AS key, created_at AS at FROM monitor_revocations WHERE ${scoped} ORDER BY created_at DESC LIMIT 200`, owner(tx))).rows;
  return new Map(rows.map((r) => [r.key, r.at]));
}

/**
 * Every object's last change that has not been revoked, newest first. Only an
 * object's last change can be revoked (定法 15); a revoke keeps the object's
 * change key, so it is neither listed again nor listed as a change (定法 13).
 */
/** Every change the revoke card could take back now, newest first (memory L0 ③ reads it to pick a named preference). */
export async function liveChanges(tx: StoreTransaction): Promise<Change[]> {
  const revoked = await revokedKeys(tx);
  return [...await preferenceChanges(tx), ...await combinationChanges(tx), ...await lessonChanges(tx), ...await proxyChanges(tx),
    ...await settingChanges(tx), ...await botChanges(tx)]
    .filter((c) => !revoked.has(c.key)).sort((a, b) => b.at.getTime() - a.at.getTime());
}

/** D10: every setting, plugin and tool change the revoke card could take back now (「我的设置」's 撤回 buttons). */
export async function revocableMine(tx: StoreTransaction): Promise<Change[]> {
  const revoked = await revokedKeys(tx);
  return (await settingChanges(tx)).filter(c => !revoked.has(c.key));
}

export async function recentChanges(tx: StoreTransaction): Promise<Change[]> {
  return (await liveChanges(tx)).slice(0, RECENT_CHANGES);
}

const itemView = (c: Change): RevokeItemView => ({
  key: c.key, what: c.what, by: c.by, at: c.at.toISOString(), effect: c.effect, ...(c.question ? { proxy: { question: c.question } } : {}),
  // 定法 16: the card says what would change by this category, not always "告警结果".
  ...(c.changeClass !== "result_preserving" ? { category: c.changeClass } : {}),
  ...(c.type === "setting" || c.type === "plugin" || c.type === "tool" ? { mine: true } : {}),
});

function cardView(row: { id: string; turn_id: string; keys: string[]; picked: string | null; status: RevokeCardView["status"]; created_at: Date },
  live: Map<string, Change>, revoked: Map<string, Date>, items: Map<string, RevokeItemView>): RevokeCardView {
  return {
    id: row.id, turnId: row.turn_id, status: row.status, picked: row.picked, createdAt: row.created_at.toISOString(),
    items: row.keys.map((key) => {
      const known = live.get(key);
      const item = known ? itemView(known) : items.get(key) ?? { key, what: "这一项已经变过了", by: "you" as const, at: row.created_at.toISOString(), effect: null };
      const at = revoked.get(key);
      return { ...item, revokedAt: at ? at.toISOString() : null, gone: !known && !at };
    }),
  };
}

/**
 * "不对": a new card over the newest changes, superseding any open one. Returns
 * null when nothing can be revoked (the caller answers "最近没有能撤回的改动。").
 * `pin` (a change key from 「我的设置」) is pinned last and picked when it is not among the newest 5 (定法 14).
 * `unpicked` (memory L0 review 7.7): 「忘掉…」 named nothing that could be pinned, so the owner picks; the newest is not picked for them.
 */
export async function openRevokeCard(tx: StoreTransaction, input: { chatId: string; turnId: string; pin?: string; unpicked?: boolean }): Promise<string | null> {
  const live = await liveChanges(tx);
  const keys = live.slice(0, RECENT_CHANGES).map((c) => c.key);
  if (input.pin && !keys.includes(input.pin) && live.some((c) => c.key === input.pin)) keys.push(input.pin);
  if (!keys.length) return null;
  await tx.query(`UPDATE monitor_revoke_cards SET status = 'SUPERSEDED', resolved_at = clock_timestamp() WHERE ${scoped} AND status = 'OPEN'`, owner(tx));
  const id = randomUUID();
  await tx.query(
    `INSERT INTO monitor_revoke_cards (organization_id, project_id, user_id, id, chat_id, turn_id, keys, picked)
     VALUES ($1,$2,$3,$4,$5,$6,$7::text[],$8)`,
    [...owner(tx), id, input.chatId, input.turnId, keys, input.pin && keys.includes(input.pin) ? input.pin : input.unpicked ? null : keys[0]]);
  await appendAudit(tx, { action: "revoke.card.opened", objectType: "chat", objectId: input.chatId, outcome: "SUCCEEDED", details: { cardId: id, keys } });
  return id;
}

export async function listRevokeCards(tx: StoreTransaction, chatId: string): Promise<{ items: RevokeCardView[] }> {
  const rows = (await tx.query<{ id: string; turn_id: string; keys: string[]; picked: string | null; status: RevokeCardView["status"]; created_at: Date }>(
    `SELECT id, turn_id, keys, picked, status, created_at FROM monitor_revoke_cards WHERE ${scoped} AND chat_id = $4
      ORDER BY created_at LIMIT 100`, [...owner(tx), chatId])).rows;
  if (!rows.length) return { items: [] };
  const live = new Map((await liveChanges(tx)).map((c) => [c.key, c]));
  const revoked = await revokedKeys(tx);
  const past = (await tx.query<{ key: string; what: string; created_at: Date }>(
    `SELECT change_key AS key, what, created_at FROM monitor_revocations WHERE ${scoped} ORDER BY created_at DESC LIMIT 200`, owner(tx))).rows;
  const items = new Map(past.map((r) => [r.key, { key: r.key, what: r.what, by: "you" as const, at: r.created_at.toISOString(), effect: null }]));
  const made = new Map((await tx.query<{ card_id: string; id: string; status: "REVOKED" | "RESTORED"; change_class: ChangeClass }>(
    `SELECT card_id, id, status, change_class FROM monitor_revocations WHERE ${scoped} AND card_id = ANY($4::uuid[])`,
    [...owner(tx), rows.map((r) => r.id)])).rows.map((r) => [r.card_id, { id: r.id, status: r.status, changeClass: r.change_class }]));
  return { items: rows.map((row) => ({ ...cardView(row, live, revoked, items), revocation: made.get(row.id) ?? null })) };
}

export interface RevokeResult { revocationId: string; what: string; notice: string; changeClass: RevokeClass;
  /** D9: a source plugin started again waits for one trial read (the route runs it: it holds the key's secret). */
  trial?: string }

/** Revoke one listed change. A change that would change alert results needs `confirm` (the card is then the confirmation card). */
export async function revokeChange(tx: StoreTransaction, cardId: string, key: string, confirm: boolean, answer?: string): Promise<RevokeResult> {
  const card = (await tx.query<{ status: string; keys: string[] }>(
    `SELECT status, keys FROM monitor_revoke_cards WHERE ${scoped} AND id = $4 FOR UPDATE`, [...owner(tx), cardId])).rows[0]
    ?? fail(404, "撤回卡不存在。");
  if (card.status === "SUPERSEDED") fail(409, "这张已换成下面的新卡。");
  if (card.status !== "OPEN") fail(409, "这张卡已经处理过了。");
  if (!card.keys.includes(key)) fail(400, "这一项不在这张卡里。");
  const done = (await tx.query<{ at: Date }>(`SELECT created_at AS at FROM monitor_revocations WHERE ${scoped} AND change_key = $4`, [...owner(tx), key])).rows[0];
  if (done) fail(409, "这一项已经撤回了。");
  const change = (await liveChanges(tx)).find((c) => c.key === key)
    ?? fail(409, "这一项后来又改过了，不能按这张卡撤回。");
  if (change.changeClass !== "result_preserving" && !confirm) fail(409, `撤回${CLASS_HEAD[change.changeClass] ?? "会改告警结果"}，需要你确认。`);
  let trial: string | undefined;
  if (change.type === "preference") {
    if (change.after.restored) await unforget(tx, change.objectId);
    const restored = change.after.restored ? { rowCount: 1 } : change.after.deleted
      ? await tx.query(`DELETE FROM monitor_preferences WHERE ${scoped} AND id = $4 AND status = 'active'`, [...owner(tx), change.objectId])
      // updated_at is kept: the revoke is not a new change of its own (定法 13). shortcut: chat_id/turn_id stay those of
      // the newer words (there is one pair of columns); the page links that turn.
      : await tx.query(`UPDATE monitor_preferences SET value = previous_value, quote = previous_quote, previous_value = NULL, previous_quote = NULL
          WHERE ${scoped} AND id = $4 AND status = 'active' AND previous_value IS NOT NULL`, [...owner(tx), change.objectId]);
    if (!restored.rowCount) fail(409, "这一项后来又改过了，不能按这张卡撤回。");
  } else if (change.type === "lesson") {
    if (!await applyLesson(tx, change.objectId, change.before.kind as LessonChange, "revoke")) fail(409, "这一项后来又改过了，不能按这张卡撤回。");
  } else if (change.type === "setting" || change.type === "tool" || change.type === "plugin") {
    trial = await applySettingChange(tx, change, "revoke");
  } else if (change.type === "proxy") {
    // D3 + D5: the same "不对" as in the sub-session: the owner's answer replaces moni's in place (a new revision).
    if (!answer?.trim()) fail(400, "这是替你答的话，请写下正确的答案。");
    const fixed = await correctProxyAnswer(tx, change.objectId, { answer, requestId: `revoke-${cardId}-${change.objectId}` });
    change.after = { answer: fixed.proxy.corrected, revision: fixed.task.revision };
  } else if (change.type === "combination") {
    // 定法 2 (roles review P1-3): a source that cannot be read after it was listed as such and confirmed (the card is the
    // confirmation card); anything else that fails the re-check (a version moved, an approval gone) is not revoked.
    const back = await activateCombination(tx, String(change.after.combinationId), { allowStatus: "SUPERSEDED",
      ignoreChecks: ["samples", "freshness", ...(confirm && Array.isArray(change.before.told) ? change.before.told as string[] : [])] });
    if (back.kind !== "activated") fail(409, `撤回后会再读不到数据，要你在撤回卡上确认：${back.kind === "conflict" ? back.message : "复查没通过"}`);
    // 定法 2 / 红线 9: no automatic repair of this rule until the owner restores; the grants paused here are kept on the
    // revocation, so 恢复 puts exactly those back.
    const paused = (await tx.query<{ id: string }>(`UPDATE monitor_field_remap_grants SET status = 'REVOKED', revoked_by = $3, revoked_at = clock_timestamp()
      WHERE organization_id = $1 AND project_id = $2 AND rule_id = $4 AND status = 'ACTIVE' RETURNING id`, [...owner(tx), String(change.after.ruleId)])).rows;
    change.after = { ...change.after, pausedGrants: paused.map((g) => g.id) };
  } else if (change.type === "bot") {
    // D5 (roles review P1-2): a sub-Bot version taken back: new tasks get its parent version again (running ones keep theirs).
    await rollbackBot(tx, change.objectId, Number(change.after.version));
  }
  const id = randomUUID();
  await tx.query(
    `INSERT INTO monitor_revocations (organization_id, project_id, user_id, id, card_id, object_type, object_id, change_key, what,
       before_value, after_value, change_class)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb,$12)`,
    [...owner(tx), id, cardId, change.type, change.objectId, key, change.what.slice(0, 300), JSON.stringify(change.before), JSON.stringify(change.after), change.changeClass]);
  await tx.query(`UPDATE monitor_revoke_cards SET status = 'REVOKED', picked = $5, resolved_at = clock_timestamp() WHERE ${scoped} AND id = $4`,
    [...owner(tx), cardId, key]);
  await appendAudit(tx, { action: "revoke.applied", objectType: change.type, objectId: change.objectId, outcome: "SUCCEEDED",
    details: { revocationId: id, cardId, key, changeClass: change.changeClass, before: change.before, after: change.after } });
  if (change.type === "proxy") return { revocationId: id, what: change.what, changeClass: change.changeClass,
    notice: `已改答案：${String(change.after.answer)}。原来替你答的已作废，子 Bot 按新答案重做这一步。` };
  return { revocationId: id, what: change.what, changeClass: change.changeClass, ...(trial ? { trial } : {}),
    notice: `已撤回：${change.what}。${change.type === "combination" ? "这条监控先停止自动修理，等你恢复。" : ""}${trial ? "先试读一次，读到了才接上。" : ""}撤错了可以点「恢复」。` };
}

/** Memory L1: put a forgotten item back, unless a name or the same topic was said after it (one active of each). */
async function unforget(tx: StoreTransaction, id: string): Promise<void> {
  const r = (await tx.query<Row>(`SELECT * FROM monitor_preferences WHERE ${scoped} AND id = $4 AND status = 'forgotten' FOR UPDATE`, [...owner(tx), id])).rows[0]
    ?? fail(409, "这一项已经没有了，不能恢复。");
  const newer = (await tx.query(`SELECT 1 FROM monitor_preferences WHERE ${scoped} AND status = 'active' AND id <> $4
      AND (${r.kind === "name" ? "kind = 'name'" : "subject_project = $5 AND topic = $6"})`,
    r.kind === "name" ? [...owner(tx), id] : [...owner(tx), id, r.subject_project, r.topic])).rowCount;
  if (newer) fail(409, `「${labelOf(r)}」后来又记了新的，要换回原来的就先忘掉新的。`);
  await tx.query(`UPDATE monitor_preferences SET status = 'active', forgotten_at = NULL WHERE ${scoped} AND id = $4`, [...owner(tx), id]);
}

/** D4 for a monitor's cadence: is `seconds` slower than its source keeps its data fresh? */
async function slowerThanSource(tx: StoreTransaction, key: string, seconds: number): Promise<boolean> {
  const { pollMonitors, CADENCE } = await import("./settings.ts");
  const m = (await pollMonitors(tx)).find((x) => x.id === key.slice(CADENCE.length));
  return !!m?.freshness && seconds > m.freshness;
}

/** The MonitorBot tools sub-Bot version `to` has and version `from` does not. */
async function botToolsAdded(tx: StoreTransaction, botId: string, from: number, to: number): Promise<string[]> {
  const rows = (await tx.query<{ version: number; tools: string[] }>(`SELECT version, ARRAY(SELECT jsonb_array_elements_text(coalesce(spec->'moniTools','[]'::jsonb))) AS tools
    FROM monitor_managed_bot_versions WHERE managed_bot_id=$1 AND version = ANY($2::int[])`, [botId, [from, to]])).rows;
  const of = (v: number) => rows.find((r) => r.version === v)?.tools ?? [];
  return of(to).filter((t) => !of(from).includes(t));
}

/** 定法 16: the head of a revoke that needs the owner's confirmation, by category. */
export const CLASS_HEAD: Readonly<Record<string, string>> = Object.freeze({
  "alert.criteria.change": "会改告警结果", "notify.recipients.change": "会改提醒发到哪", "access.widen": "会多给权限", "budget.raise": "会多花钱",
});

/**
 * D8-D10 on the revoke card: put a setting back to the value before this change, turn a tool switch back, stop or start a
 * plugin again. The change row is marked revoked (so the one before it becomes the object's last change, 定法 15);
 * the revoke is not a new change (定法 13). Returns a plugin id when a source must be tried before it reads again.
 */
async function applySettingChange(tx: StoreTransaction, change: Change, direction: "revoke" | "restore"): Promise<string | undefined> {
  const target = direction === "revoke" ? change.before : change.after;
  let trial: string | undefined;
  if (change.type === "setting") {
    const { putSetting } = await import("./settings.ts");
    await putSetting(tx, change.objectId, (target.value ?? null) as never);
  } else if (change.type === "tool") {
    const turnOff = target.off === true;
    if (turnOff) await tx.query(`INSERT INTO monitor_tool_prefs (organization_id,project_id,user_id,tool,off_by) VALUES ($1,$2,$3,$4,'owner') ON CONFLICT DO NOTHING`,
      [...owner(tx), change.objectId]);
    else await tx.query(`DELETE FROM monitor_tool_prefs WHERE ${scoped} AND tool=$4`, [...owner(tx), change.objectId]);
  } else {
    const { getPlugin } = await import("./plugins.ts");
    const p = await getPlugin(tx, change.objectId) ?? fail(409, "这个插件已经没有了。");
    if (direction === "revoke" && typeof target.version === "number" && target.version !== p.version && p.previous) {
      // An upgrade taken back: the version before it, tried once before it reads again (D5 table: 退回上一版).
      await tx.query(`UPDATE monitor_plugins SET manifest=previous_version, previous_version=manifest, version=(previous_version->>'version')::int,
          manifest_hash=$5, approved_hash=$5, status='TRIAL', status_reason='等试读', updated_at=clock_timestamp() WHERE ${scoped} AND id=$4`,
        [...owner(tx), p.id, (await import("./plugins.ts")).manifestHash(p.previous)]);
      trial = p.kind === "source" ? p.id : undefined;
      // The newer version's endpoints go; the trial read writes the older version's back.
      await (await import("./plugins.ts")).syncPluginEndpoints(tx, p, false);
      if (p.kind === "channel") await tx.query(`UPDATE monitor_plugins SET status='ACTIVE', status_reason=NULL WHERE ${scoped} AND id=$4`, [...owner(tx), p.id]);
    } else if (target.status === "DISABLED" || target.status === "NONE") {
      await tx.query(`UPDATE monitor_plugins SET status='DISABLED', updated_at=clock_timestamp() WHERE ${scoped} AND id=$4`, [...owner(tx), p.id]);
      await (await import("./plugins.ts")).syncPluginEndpoints(tx, p, false);
      if (p.capabilityId) await tx.query(`UPDATE capabilities SET status='DISABLED', updated_at=now() WHERE organization_id=$1 AND project_id=$2 AND id=$3`,
        [tx.scope.organizationId, tx.scope.projectId, p.capabilityId]);
    } else if (p.kind === "channel") {
      await tx.query(`UPDATE monitor_plugins SET status='ACTIVE', status_reason=NULL, updated_at=clock_timestamp() WHERE ${scoped} AND id=$4`, [...owner(tx), p.id]);
    } else {
      // 定法 19: starting a source again is back to what the owner approved only with the same manifest; it is tried first.
      if (p.approvedHash !== p.manifestHash) fail(409, `${p.name} 的配置改过了，要重新装一次。`);
      await tx.query(`UPDATE monitor_plugins SET status='TRIAL', status_reason='等试读', updated_at=clock_timestamp() WHERE ${scoped} AND id=$4`, [...owner(tx), p.id]);
      trial = p.id;
    }
  }
  if (direction === "revoke") await tx.query(`UPDATE monitor_setting_changes SET revoked_at=clock_timestamp() WHERE ${scoped} AND id=$4`, [...owner(tx), change.changeId]);
  return trial;
}

export async function declineRevokeCard(tx: StoreTransaction, cardId: string): Promise<void> {
  const row = (await tx.query(`UPDATE monitor_revoke_cards SET status = 'DECLINED', resolved_at = clock_timestamp()
    WHERE ${scoped} AND id = $4 AND status = 'OPEN' RETURNING id`, [...owner(tx), cardId])).rows[0];
  if (!row) fail(409, "这张卡已经处理过了。");
}

/** "恢复": a change of its own, judged by D4 like any other (a combination may change results again). */
export async function restoreRevocation(tx: StoreTransaction, revocationId: string, confirm: boolean): Promise<{ notice: string; trial?: string }> {
  let trial: string | undefined;
  const row = (await tx.query<{ object_type: string; object_id: string; what: string; before_value: Record<string, unknown>; after_value: Record<string, unknown>; status: string; change_class: RevokeClass }>(
    `SELECT object_type, object_id, what, before_value, after_value, status, change_class FROM monitor_revocations
      WHERE ${scoped} AND id = $4 FOR UPDATE`, [...owner(tx), revocationId])).rows[0] ?? fail(404, "没有这次撤回。");
  if (row.status !== "REVOKED") fail(409, "已经恢复过了。");
  // D3: a corrected answer is the owner's own new revision; there is no earlier answer of theirs to put back.
  if (row.object_type === "proxy") fail(409, "改过的答案不用恢复；要再改，在子会话里点这条代答的「不对」。");
  // 定法 16 by direction: for a setting, a tool or a plugin, restoring asks only when it widens (a limit up again, a
  // tool on again, a plugin started again); restoring a narrowing takes effect on the click.
  const a = record(row.after_value), b = record(row.before_value);
  // Roles review P1-6: restoring a check cadence slower than the source keeps fresh changes alert results (D4), like
  // making that change the first time.
  const slower = row.object_type === "setting" && row.object_id.startsWith("monitor.cadence_seconds:") ? await slowerThanSource(tx, row.object_id, Number(a.value)) : false;
  // Restoring a sub-Bot version that has MonitorBot tools its parent lacks widens access again.
  const botWidens = row.object_type === "bot" && (await botToolsAdded(tx, row.object_id, Number(a.version), Number(b.version))).length > 0;
  const widens = row.object_type === "setting" ? (["model.daily_limit", "task.daily_limit", "triage.per_rule_day"].includes(row.object_id) && Number(a.value) > Number(b.value)) || slower
    : row.object_type === "tool" ? a.off === false
    : row.object_type === "plugin" ? a.status !== "DISABLED" && row.change_class !== "result_preserving"
    : row.object_type === "bot" ? botWidens
    : row.change_class !== "result_preserving";
  const restoreClass: RevokeClass = slower ? "alert.criteria.change" : botWidens ? "access.widen" : row.change_class;
  if (widens && !confirm) fail(409, `恢复${CLASS_HEAD[restoreClass] ?? "会改告警结果"}，需要你确认。`);
  if (row.object_type === "preference") {
    const before = record(row.before_value), after = record(row.after_value);
    const str = (v: unknown, fallback: string) => typeof v === "string" ? v : fallback;
    // Memory L1: 恢复 of a taken-back forget forgets it again (7 more days); a removed item comes back with its kind, use,
    // project and where it was said (a row revoked before L1 has none of these: the defaults).
    const ok = after.restored
      ? await tx.query(`UPDATE monitor_preferences SET status = 'forgotten', forgotten_at = clock_timestamp() WHERE ${scoped} AND id = $4 AND status = 'active'`,
        [...owner(tx), row.object_id])
      : after.deleted
      ? await tx.query(`INSERT INTO monitor_preferences (organization_id,project_id,user_id,id,topic,value,source,subject_project,kind,use,sensitive,chat_id,turn_id)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT DO NOTHING`, [...owner(tx), row.object_id, String(before.topic), String(before.value),
          str(before.source, "chat"), str(before.project, ""), str(before.kind, "preference"), str(before.use, "说话"), before.sensitive === true,
          typeof before.chatId === "string" ? before.chatId : null, typeof before.turnId === "string" ? before.turnId : null])
      : await tx.query(`UPDATE monitor_preferences SET previous_value = value, previous_quote = quote, quote = NULL, value = $5, updated_at = clock_timestamp()
          WHERE ${scoped} AND id = $4 AND status = 'active'`, [...owner(tx), row.object_id, String(before.value)]);
    if (!ok.rowCount) fail(409, "这一项后来又改过了，不能恢复。");
  } else if (row.object_type === "lesson") {
    if (!await applyLesson(tx, row.object_id, record(row.before_value).kind as LessonChange, "restore")) fail(409, "这一项后来又改过了，不能恢复。");
  } else if (row.object_type === "setting" || row.object_type === "tool" || row.object_type === "plugin") {
    const type = row.object_type as "setting" | "tool" | "plugin";
    const before = record(row.before_value), after = record(row.after_value);
    // Only while the object is still where the revoke put it.
    if (type === "setting") {
      const { storedSetting } = await import("./settings.ts");
      if (JSON.stringify(await storedSetting(tx, row.object_id) ?? null) !== JSON.stringify(before.value ?? null)) fail(409, "这一项后来又改过了，不能恢复。");
    }
    trial = await applySettingChange(tx, { key: "", type, objectId: row.object_id, what: row.what, by: "you", at: new Date(), changeClass: row.change_class,
      effect: null, before, after }, "restore");
    // "恢复" is a change of its own (D5): a new row, so it is listed and can be taken back again.
    const { recordChange } = await import("./settings.ts");
    await recordChange(tx, { objectType: type, objectKey: row.object_id, what: `恢复：${row.what}`.slice(0, 300), before: type === "setting" ? before.value : before,
      after: type === "setting" ? after.value : after, by: "owner", words: null,
      categories: restoreClass === "result_preserving" ? [] : [restoreClass] });
  } else if (row.object_type === "bot") {
    await rollbackBot(tx, row.object_id, Number(b.version));
  } else {
    const back = await activateCombination(tx, row.object_id, { allowStatus: "SUPERSEDED", ignoreChecks: ["samples", "freshness"] });
    if (back.kind !== "activated") fail(409, `没能恢复：${back.kind === "conflict" ? back.message : "复查没通过"}`);
    // 定法 2 / D5 "恢复后解除暂停" (roles review P1-3): the automatic repair this revoke paused is on again.
    const grants = Array.isArray(a.pausedGrants) ? a.pausedGrants.filter((g): g is string => typeof g === "string") : [];
    if (grants.length) await tx.query(`UPDATE monitor_field_remap_grants SET status = 'ACTIVE', revoked_by = NULL, revoked_at = NULL
      WHERE organization_id = $1 AND project_id = $2 AND id = ANY($3::uuid[]) AND status = 'REVOKED'`, [tx.scope.organizationId, tx.scope.projectId, grants]);
  }
  await tx.query(`UPDATE monitor_revocations SET status = 'RESTORED', restored_at = clock_timestamp() WHERE ${scoped} AND id = $4`, [...owner(tx), revocationId]);
  await appendAudit(tx, { action: "revoke.restored", objectType: row.object_type, objectId: row.object_id, outcome: "SUCCEEDED", details: { revocationId } });
  return { notice: `已恢复：${row.what}。${trial ? "先试读一次，读到了才接上。" : ""}`, ...(trial ? { trial } : {}) };
}
