// PA-17 (line E): pre-authorized automatic fix of a renamed field.
//
// Ruling (R5 review P0-1): a pure field rename is its own action,
// "collector.field_remap", not "alert.criteria.change", so it is not in
// ALWAYS_CONFIRM. Code compares v1 and v2: only field names may differ;
// comparators, thresholds, units, time windows, severity and notification
// policy must be identical. The owner grants it per rule and field set in the
// local browser. Without an active grant, or when anything else would change,
// nothing is switched automatically and the fix goes back to per-use
// confirmation (the PA-16 repair task and the gated combination routes).
//
// Flow: verify in parallel on stored data only (history PASS/RISK examples,
// a missing field, a duplicate event, fresh data). Verification writes no
// event, ticket or notification. Failure keeps v1. Success switches rule v1->v2
// in one transaction through activateCombination; a failed switch leaves v1
// running; a failed post-switch check restores v1. Every attempt keeps v1/v2
// diff and the before/after/rollback evidence in monitor_field_remap_runs.
import { randomUUID } from "node:crypto";

import { diffConfiguration } from "../../web/monitor/src/configuration-diff.ts";
import type { FieldRemapRunView, FieldRemapStatus } from "../../web/monitor/src/patrol-contract.ts";
import {
  activateCombination, classifyChange, ensureRunningCombination, MIN_REPLAY_SAMPLES, proposeCombination, repairActionKind, restoreCombination,
} from "./config-combinations.ts";
import { authorizeRepair } from "./authorization.ts";
import { tellNotice } from "./notice-reminders.ts";
import { ensureFixTask, notifyFault, readPath, ruleFields, valueKind } from "./patrol.ts";
import { evaluateRuleDefinition } from "./rule-evaluator.ts";
import { appendAudit, createRuleVersion, reviewRuleVersion } from "./store/repositories.ts";
import type { MonitorDatabase } from "./store/database.ts";
import type { StoreScope, StoreTransaction } from "./store/types.ts";

/** The action category a pre-authorized rename runs under (authorization.ts names the always-confirm ones). */
export const FIELD_REMAP_ACTION = "collector.field_remap";

type Check = FieldRemapRunView["checks"][number];
type Mapping = Record<string, string>;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stable((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** v1 with every mapped field path renamed; nothing else is touched. */
export function renameRuleFields(definition: unknown, mapping: Mapping): Record<string, unknown> {
  const copy = JSON.parse(JSON.stringify(record(definition))) as Record<string, unknown>;
  const rename = (item: Record<string, unknown>) => {
    if (typeof item.field === "string" && mapping[item.field]) item.field = mapping[item.field];
  };
  for (const check of Array.isArray(copy.checks) ? copy.checks.map(record) : []) {
    rename(check);
    for (const predicate of Array.isArray(check.allOf) ? check.allOf.map(record) : []) rename(predicate);
  }
  return copy;
}

/**
 * True only when v2 is v1 with the mapped fields renamed: same comparators,
 * values (thresholds), units, windows and every other key. Decided by code,
 * never by a model.
 */
export function isFieldRemapOnly(v1: unknown, v2: unknown, mapping: Mapping): boolean {
  if (!Object.keys(mapping).length) return false;
  if (new Set(Object.values(mapping)).size !== Object.keys(mapping).length) return false;
  const used = ruleFields(v1);
  if (Object.keys(mapping).some((field) => !used.includes(field))) return false;
  if (Object.values(mapping).some((field) => used.includes(field))) return false;
  return stable(renameRuleFields(v1, mapping)) === stable(v2);
}

/** The payload as the renamed source would send it. */
function renamePayload(payload: unknown, mapping: Mapping): Record<string, unknown> {
  const copy = JSON.parse(JSON.stringify(record(payload))) as Record<string, unknown>;
  for (const [from, to] of Object.entries(mapping)) {
    const read = readPath(copy, from);
    if (!read.present) continue;
    setPath(copy, from, undefined);
    setPath(copy, to, read.value);
  }
  return copy;
}

function setPath(target: Record<string, unknown>, path: string, value: unknown) {
  const parts = path.split(".");
  let current = target;
  for (const part of parts.slice(0, -1)) {
    if (!current[part] || typeof current[part] !== "object") current[part] = {};
    current = current[part] as Record<string, unknown>;
  }
  if (value === undefined) delete current[parts.at(-1)!];
  else current[parts.at(-1)!] = value;
}

function outcome(definition: unknown, payload: unknown): string {
  try { return evaluateRuleDefinition(definition, record(payload)).outcome; } catch { return "UNKNOWN"; }
}

export interface VerifyInput {
  v1: unknown; v2: unknown; mapping: Mapping;
  history: Array<{ payload: unknown; outcome: string }>;
  fresh: Array<{ sourceEventId: string; payload: unknown; receivedAt: Date }>;
  freshnessSeconds: number | null;
  now: Date;
}

/** The four re-checks run side by side; all are pure evaluations of stored data. */
export async function verifyRemap(input: VerifyInput): Promise<Check[]> {
  const { v2, mapping } = input;
  const history = async (): Promise<Check> => {
    const pass = input.history.filter((row) => row.outcome === "PASS");
    const risk = input.history.filter((row) => row.outcome === "RISK");
    const wrong = input.history.filter((row) => outcome(v2, renamePayload(row.payload, mapping)) !== row.outcome);
    const ok = pass.length > 0 && risk.length > 0 && wrong.length === 0;
    return { id: "history", ok, detail: !pass.length || !risk.length
      ? `历史里需要至少一条通过和一条风险的结论，现在有 ${pass.length} 条通过、${risk.length} 条风险。`
      : wrong.length ? `${wrong.length} 条历史结论按新字段重算后不一致。`
        : `${pass.length} 条通过、${risk.length} 条风险的历史结论按新字段重算后一致。` };
  };
  const missing = async (): Promise<Check> => {
    const sample = input.fresh[0]?.payload;
    if (!sample) return { id: "missing", ok: false, detail: "没有新数据可构造缺字段样例。" };
    const stripped = JSON.parse(JSON.stringify(record(sample))) as Record<string, unknown>;
    for (const to of Object.values(mapping)) setPath(stripped, to, undefined);
    const result = outcome(v2, stripped);
    return { id: "missing", ok: result !== "PASS", detail: result !== "PASS"
      ? `去掉新字段后判为 ${result}，不会误判为通过。` : "去掉新字段后仍判为通过，新规则没有真正用到新字段。" };
  };
  const duplicate = async (): Promise<Check> => {
    const ids = input.fresh.map((event) => event.sourceEventId);
    const first = input.fresh.map((event) => outcome(v2, event.payload));
    const again = [...input.fresh, ...input.fresh].map((event) => outcome(v2, event.payload)).slice(input.fresh.length);
    const ok = ids.length > 0 && new Set(ids).size === ids.length && stable(first) === stable(again);
    return { id: "duplicate", ok, detail: ok ? `同一批 ${ids.length} 条数据判两次结果一致，这批数据里来源异常编号不重复。`
      : "重复判断结果不一致，或新数据里有重复的来源异常编号。" };
  };
  const fresh = async (): Promise<Check> => {
    if (!input.fresh.length) return { id: "fresh", ok: false, detail: "故障开始后还没有新数据。" };
    const unknown = input.fresh.filter((event) => outcome(v2, event.payload) === "UNKNOWN").length;
    const newest = Math.max(...input.fresh.map((event) => new Date(event.receivedAt).getTime()));
    const stale = input.freshnessSeconds !== null && input.now.getTime() - newest > input.freshnessSeconds * 1_000;
    const ok = unknown === 0 && !stale;
    return { id: "fresh", ok, detail: stale ? "最新数据已超过来源时效。"
      : unknown ? `${input.fresh.length} 条新数据中 ${unknown} 条按新字段仍判不了。` : `${input.fresh.length} 条新数据都能按新字段判断。` };
  };
  return Promise.all([history(), missing(), duplicate(), fresh()]);
}

export async function createRemapGrant(tx: StoreTransaction, input: { ruleId: string; fields: string[] }):
  Promise<{ kind: "created"; grant: Record<string, unknown> } | { kind: "rejected"; code: string; message: string }> {
  const rule = (await tx.query<{ runningVersion: number | null; definition: unknown }>(
    `SELECT r.running_version AS "runningVersion", v.definition FROM rules r
       LEFT JOIN rule_versions v ON v.organization_id = r.organization_id AND v.project_id = r.project_id
        AND v.rule_id = r.id AND v.version = r.running_version
      WHERE r.organization_id = $1 AND r.project_id = $2 AND r.id = $3 FOR UPDATE OF r`,
    [tx.scope.organizationId, tx.scope.projectId, input.ruleId])).rows[0];
  if (!rule) return { kind: "rejected", code: "NOT_FOUND", message: "规则不存在或不可见。" };
  if (!rule.runningVersion) return { kind: "rejected", code: "RULE_NOT_RUNNING", message: "规则还没有运行的版本。" };
  const fields = [...new Set(input.fields.map((field) => field.trim()).filter(Boolean))].sort();
  const used = ruleFields(rule.definition);
  const unknown = fields.filter((field) => !used.includes(field));
  if (!fields.length || unknown.length) {
    return { kind: "rejected", code: "FIELDS_NOT_IN_RULE", message: `只能授权规则用到的字段：${used.join("、") || "无"}。` };
  }
  await tx.query(`UPDATE monitor_field_remap_grants SET status = 'REVOKED', revoked_by = $4, revoked_at = clock_timestamp()
    WHERE organization_id = $1 AND project_id = $2 AND rule_id = $3 AND status = 'ACTIVE'`,
  [tx.scope.organizationId, tx.scope.projectId, input.ruleId, tx.scope.userId]);
  const grant = (await tx.query(
    `INSERT INTO monitor_field_remap_grants (id, organization_id, project_id, rule_id, fields, rule_version, created_by)
     VALUES ($1,$2,$3,$4,$5::text[],$6,$7) RETURNING ${GRANT_COLUMNS}`,
    [randomUUID(), tx.scope.organizationId, tx.scope.projectId, input.ruleId, fields, rule.runningVersion, tx.scope.userId])).rows[0]!;
  await appendAudit(tx, { action: "field_remap.grant.created", objectType: "rule", objectId: input.ruleId, outcome: "SUCCEEDED",
    details: { grantId: grant.id, fields, ruleVersion: rule.runningVersion, category: FIELD_REMAP_ACTION } });
  return { kind: "created", grant: { ...grant, note: REMAP_GRANT_NOTE } };
}
export const REMAP_GRANT_NOTE = "只在字段改名、含义和单位都不变时自动替换；单位、量级或风险比例变了，仍交你确认。";

const GRANT_COLUMNS = `id, rule_id AS "ruleId", fields, rule_version AS "ruleVersion", status, created_by AS "createdBy",
  created_at AS "createdAt", revoked_at AS "revokedAt"`;

export async function revokeRemapGrant(tx: StoreTransaction, grantId: string): Promise<Record<string, unknown> | null> {
  const row = (await tx.query(
    `UPDATE monitor_field_remap_grants SET status = 'REVOKED', revoked_by = $4, revoked_at = clock_timestamp()
      WHERE organization_id = $1 AND project_id = $2 AND id = $3 AND status = 'ACTIVE' RETURNING ${GRANT_COLUMNS}`,
    [tx.scope.organizationId, tx.scope.projectId, grantId, tx.scope.userId])).rows[0];
  if (row) await appendAudit(tx, { action: "field_remap.grant.revoked", objectType: "rule", objectId: String(row.ruleId), outcome: "SUCCEEDED", details: { grantId } });
  return row ?? null;
}

export async function listRemapGrants(tx: StoreTransaction, ruleId: string) {
  return (await tx.query(`SELECT ${GRANT_COLUMNS} FROM monitor_field_remap_grants WHERE organization_id = $1 AND project_id = $2
    AND rule_id = $3 ORDER BY created_at DESC LIMIT 50`, [tx.scope.organizationId, tx.scope.projectId, ruleId])).rows;
}

export async function listRemapRuns(tx: StoreTransaction, faultId?: string) {
  return (await tx.query(
    `SELECT id, fault_id AS "faultId", rule_id AS "ruleId", grant_id AS "grantId", mapping, from_version AS "fromVersion",
            to_version AS "toVersion", status, reason, checks, diff, evidence, created_at AS "createdAt"
       FROM monitor_field_remap_runs WHERE organization_id = $1 AND project_id = $2 AND ($3::uuid IS NULL OR fault_id = $3)
      ORDER BY created_at DESC LIMIT 100`, [tx.scope.organizationId, tx.scope.projectId, faultId ?? null])).rows;
}

export interface RemapHooks {
  /** Tests: interrupt the switch after the pointers moved (the transaction rolls back, v1 keeps running). */
  beforeSwitchCommit?: () => Promise<void>;
  /** Tests: replace the post-switch check. Default: re-read what runs and judge fresh data with it. */
  postSwitchCheck?: (tx: StoreTransaction, ruleId: string) => Promise<Check>;
  taskOrigin?: string | null;
  now?: Date;
}

interface Prepared {
  ruleId: string; ruleName: string; collectorId: string; collectorVersion: number; fromVersion: number; currentVersion: number;
  v1: Record<string, unknown>; severity: string; notificationPolicy: unknown; skillRef: string | null; skillSnapshot: unknown;
  mapping: Mapping; grantId: string | null; grantFields: string[]; grantVersion: number | null;
  fresh: VerifyInput["fresh"]; history: VerifyInput["history"]; freshnessSeconds: number | null; candidate: boolean;
}

async function prepare(tx: StoreTransaction, fault: { id: string; startedAt: Date; detail: Record<string, unknown> }, ruleId: string): Promise<Prepared | null> {
  const scope = [tx.scope.organizationId, tx.scope.projectId];
  const rule = (await tx.query<{ name: string; runningVersion: number; currentVersion: number; ruleVersionId: string; definition: Record<string, unknown>;
    severity: string; notificationPolicy: unknown; skillRef: string | null; skillSnapshot: unknown; collectorId: string; collectorVersion: number;
    capabilityId: string; freshnessSeconds: number | null; candidate: boolean }>(
    `SELECT r.name, r.running_version AS "runningVersion", r.current_version AS "currentVersion", rv.id AS "ruleVersionId",
            rv.definition, rv.severity, rv.notification_policy AS "notificationPolicy", rv.skill_ref AS "skillRef",
            rv.skill_snapshot AS "skillSnapshot", cv.collector_id AS "collectorId", cv.version AS "collectorVersion",
            cv.definition->>'capabilityId' AS "capabilityId", cap.refresh_seconds AS "freshnessSeconds",
            EXISTS (SELECT 1 FROM monitor_config_combinations c WHERE c.organization_id = r.organization_id
              AND c.project_id = r.project_id AND c.rule_id = r.id AND c.status = 'CANDIDATE') AS candidate
       FROM rules r
       JOIN rule_versions rv ON rv.organization_id = r.organization_id AND rv.project_id = r.project_id AND rv.rule_id = r.id AND rv.version = r.running_version
       JOIN collector_versions cv ON cv.organization_id = r.organization_id AND cv.project_id = r.project_id AND cv.id = r.running_collector_version_id
       LEFT JOIN capabilities cap ON cap.organization_id = r.organization_id AND cap.project_id = r.project_id AND cap.id::text = cv.definition->>'capabilityId'
      WHERE r.organization_id = $1 AND r.project_id = $2 AND r.id = $3 AND r.status = 'ACTIVE'`,
    [...scope, ruleId])).rows[0];
  if (!rule) return null;
  const used = ruleFields(rule.definition);
  const mapping = Object.fromEntries(Object.entries(record(fault.detail.mapping))
    .filter(([from, to]) => used.includes(from) && typeof to === "string")) as Mapping;
  if (!Object.keys(mapping).length) return null;
  const grant = (await tx.query<{ id: string; fields: string[]; ruleVersion: number }>(
    `SELECT id, fields, rule_version AS "ruleVersion" FROM monitor_field_remap_grants WHERE organization_id = $1 AND project_id = $2
        AND rule_id = $3 AND status = 'ACTIVE'`, [...scope, ruleId])).rows[0];
  const history = (await tx.query<{ payload: unknown; outcome: string }>(
    // R8 (real base): one monitor event gathers the verdicts of many source events (same object). Pair each verdict
    // with the source event it judged (through its evidence), not with the event's first one, or history "disagrees".
    `SELECT se.payload, v.outcome FROM verdicts v
       JOIN monitor_events e ON e.organization_id = v.organization_id AND e.project_id = v.project_id AND e.id = v.event_id
       JOIN evidence ev ON ev.organization_id = v.organization_id AND ev.project_id = v.project_id AND ev.verdict_id = v.id
       JOIN source_events se ON se.organization_id = ev.organization_id AND se.project_id = ev.project_id
        AND se.source_id = ev.source_id AND se.source_event_id = ev.source_ref
      WHERE v.organization_id = $1 AND v.project_id = $2 AND e.rule_version_id = $3 AND v.outcome IN ('PASS','RISK')
        AND se.received_at < $4 ORDER BY v.created_at DESC LIMIT 50`,
    [...scope, rule.ruleVersionId, fault.startedAt])).rows;
  const fresh = (await tx.query<{ sourceEventId: string; payload: unknown; receivedAt: Date }>(
    `SELECT source_event_id AS "sourceEventId", payload, received_at AS "receivedAt" FROM source_events
      WHERE organization_id = $1 AND project_id = $2 AND source_id = $3 AND received_at >= $4
      ORDER BY received_at DESC, id DESC LIMIT 20`, [...scope, rule.capabilityId, fault.startedAt])).rows;
  return {
    ruleId, ruleName: rule.name, collectorId: rule.collectorId, collectorVersion: rule.collectorVersion,
    fromVersion: rule.runningVersion, currentVersion: rule.currentVersion, v1: rule.definition, severity: rule.severity,
    notificationPolicy: rule.notificationPolicy, skillRef: rule.skillRef, skillSnapshot: rule.skillSnapshot, mapping,
    grantId: grant?.id ?? null, grantFields: grant?.fields ?? [], grantVersion: grant?.ruleVersion ?? null,
    fresh, history, freshnessSeconds: rule.freshnessSeconds, candidate: rule.candidate,
  };
}

/** Value types of the old field (history) and the new one (fresh data) must match; a change hints at a new unit or meaning. */
function valueKindCheck(p: Prepared): Check {
  const changed = Object.entries(p.mapping).filter(([from, to]) => {
    const before = new Set(p.history.map((row) => readPath(row.payload, from)).filter((r) => r.present).map((r) => valueKind(r.value)));
    const after = new Set(p.fresh.map((row) => readPath(row.payload, to)).filter((r) => r.present).map((r) => valueKind(r.value)));
    return before.size !== 1 || after.size !== 1 || [...before][0] !== [...after][0];
  });
  return { id: "value_kind", ok: !changed.length, detail: changed.length
    ? `字段 ${changed.map(([from, to]) => `${from}→${to}`).join("、")} 的取值类型变了，可能换了单位，不自动替换。` : "新旧字段取值类型一致。" };
}

// R6 P1-8: the same JS type is not the same meaning. latency_ms (number) -> latency_s
// (number) passed every check before, and "> 500" on seconds never fires again.
const UNITS = new Set(["ms", "millis", "milliseconds", "us", "ns", "s", "sec", "secs", "seconds", "min", "mins", "minutes", "h", "hours",
  "kb", "mb", "gb", "bytes", "b", "pct", "percent", "ratio", "yuan", "cents", "fen"]);
/** The unit a field name ends with (latency_ms -> ms, durationSec -> sec), lower case, or "". */
export function unitOf(field: string): string {
  const last = field.split(".").at(-1)!;
  const tail = (/_([A-Za-z]+)$/.exec(last) ?? /[a-z0-9]([A-Z][a-z]*)$/.exec(last))?.[1]?.toLowerCase() ?? "";
  return UNITS.has(tail) ? tail : "";
}
const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)]! : NaN; };

/**
 * Pure: a rename keeps the meaning only when the unit suffix of the name is the
 * same, numbers keep their magnitude (median ratio within 0.5..2), and the
 * share of RISK verdicts on fresh data is close to the history's.
 */
export function meaningCheck(input: { mapping: Mapping; v2: unknown; history: Array<{ payload: unknown; outcome: string }>;
  fresh: Array<{ payload: unknown }> }): Check {
  const problems: string[] = [];
  for (const [from, to] of Object.entries(input.mapping)) {
    if (unitOf(from) !== unitOf(to)) { problems.push(`${from}→${to} 的单位后缀不同（${unitOf(from) || "无"}→${unitOf(to) || "无"}）`); continue; }
    const before = input.history.map((r) => readPath(r.payload, from)).filter((r) => r.present && typeof r.value === "number").map((r) => Math.abs(r.value as number));
    const after = input.fresh.map((r) => readPath(r.payload, to)).filter((r) => r.present && typeof r.value === "number").map((r) => Math.abs(r.value as number));
    if (before.length && after.length) {
      // Disjoint ranges (by more than 2x) mean another scale (ms -> s is 1000x); with enough samples the medians must agree within 4x too.
      const [lo, hi, flo, fhi] = [Math.min(...before), Math.max(...before), Math.min(...after), Math.max(...after)];
      const [a, b] = [median(before), median(after)];
      const ratio = a === 0 && b === 0 ? 1 : a === 0 || b === 0 ? Infinity : b / a;
      if (fhi * 2 < lo || flo > hi * 2 || (before.length >= 5 && after.length >= 5 && !(ratio >= 0.25 && ratio <= 4)))
        problems.push(`${from}→${to} 的数值量级变了（历史 ${lo}–${hi}，新数据 ${flo}–${fhi}）`);
    }
  }
  const share = (rows: string[]) => rows.length ? rows.filter((o) => o === "RISK").length / rows.length : 0;
  const was = share(input.history.map((r) => r.outcome));
  const now = input.fresh.map((r) => { try { return evaluateRuleDefinition(input.v2, record(r.payload)).outcome; } catch { return "UNKNOWN"; } });
  if (input.history.length >= 5 && now.length >= 3 && Math.abs(share(now) - was) > 0.5)
    problems.push(`新数据的风险比例（${Math.round(share(now) * 100)}%）和历史（${Math.round(was * 100)}%）差得太多`);
  return { id: "meaning", ok: !problems.length, detail: problems.length
    ? problems.join("；") + "。可能换了单位或含义，不自动替换，等你决定。"
    : "字段名单位一致，数值量级和风险比例与历史相近。" };
}

/** D4: the shared power-boundary judgement; history is replayed as the renamed source would send it. */
function powerBoundaryCheck(p: Prepared, v2: Record<string, unknown>): Check {
  const shape = (definition: unknown) => ({ rule: { definition, severity: p.severity, notificationPolicy: p.notificationPolicy } });
  const samples = p.history.map((row) => ({ payload: row.payload, next: renamePayload(row.payload, p.mapping) }));
  const decision = authorizeRepair(repairActionKind(classifyChange(shape(p.v1), shape(v2), samples)));
  return { id: "power_boundary", ok: decision.decision === "auto", detail: decision.decision === "auto"
    ? `${samples.length} 条历史样本按新旧规则结论一致，通知对象不变。`
    : `历史样本不足 ${MIN_REPLAY_SAMPLES} 条、缺通过或风险，或新旧规则结论不一致，会改告警结果，交你确认。` };
}

async function grantCheck(tx: StoreTransaction, p: Prepared): Promise<Check> {
  if (!p.grantId) return { id: "grant", ok: false, detail: "没有有效的预授权（未授权或已撤销），退回逐次确认。" };
  const missing = Object.keys(p.mapping).filter((field) => !p.grantFields.includes(field));
  if (missing.length) return { id: "grant", ok: false, detail: `预授权不含字段 ${missing.join("、")}，退回逐次确认。` };
  // The rule may have changed since the grant (a new threshold or unit): then the grant no longer describes it.
  const granted = (await tx.query<{ definition: unknown }>(
    `SELECT definition FROM rule_versions WHERE organization_id = $1 AND project_id = $2 AND rule_id = $3 AND version = $4`,
    [tx.scope.organizationId, tx.scope.projectId, p.ruleId, p.grantVersion])).rows[0]?.definition;
  const sameRule = granted !== undefined && (stable(granted) === stable(p.v1) || Object.keys(p.mapping).length > 0
    && stable(stripFields(granted)) === stable(stripFields(p.v1)));
  if (!sameRule) return { id: "grant", ok: false, detail: "规则的比较方式、阈值或单位在授权后改过，预授权不再适用，退回逐次确认。" };
  if (p.candidate) return { id: "grant", ok: false, detail: "规则已有等你决定的候选组合，不自动覆盖。" };
  if (p.currentVersion !== p.fromVersion) return { id: "grant", ok: false, detail: "规则有未生效的新版本，不自动替换。" };
  return { id: "grant", ok: true, detail: `预授权 ${p.grantId} 覆盖字段 ${Object.keys(p.mapping).join("、")}。` };
}

/** The definition with every field name blanked: equal means only field names differ. */
function stripFields(definition: unknown): unknown {
  const copy = JSON.parse(JSON.stringify(record(definition))) as Record<string, unknown>;
  for (const check of Array.isArray(copy.checks) ? copy.checks.map(record) : []) {
    if (typeof check.field === "string") check.field = "*";
    for (const predicate of Array.isArray(check.allOf) ? check.allOf.map(record) : []) if (typeof predicate.field === "string") predicate.field = "*";
  }
  return copy;
}

async function defaultPostSwitchCheck(tx: StoreTransaction, ruleId: string, expected: number, fresh: VerifyInput["fresh"]): Promise<Check> {
  const running = (await tx.query<{ version: number; definition: unknown }>(
    `SELECT r.running_version AS version, v.definition FROM rules r JOIN rule_versions v ON v.organization_id = r.organization_id
        AND v.project_id = r.project_id AND v.rule_id = r.id AND v.version = r.running_version
      WHERE r.organization_id = $1 AND r.project_id = $2 AND r.id = $3 AND r.status = 'ACTIVE'`,
    [tx.scope.organizationId, tx.scope.projectId, ruleId])).rows[0];
  const unknown = running ? fresh.filter((event) => outcome(running.definition, event.payload) === "UNKNOWN").length : fresh.length;
  const ok = running?.version === expected && unknown === 0;
  return { id: "post_switch", ok, detail: ok ? `切换后运行 v${expected}，回放样本都能判断。` : `切换后运行的不是 v${expected}，或 ${unknown} 条回放样本判不了。` };
}

async function saveRun(database: MonitorDatabase, scope: StoreScope, faultId: string,
  p: Pick<Prepared, "ruleId" | "ruleName" | "grantId" | "mapping" | "fromVersion">, run: {
  status: Exclude<FieldRemapStatus, "SWITCHING">; reason: string; checks: Check[]; toVersion?: number | null; diff?: unknown[]; evidence?: Record<string, unknown>;
}) {
  // The end of a switch replaces its own SWITCHING record (and only that); every other outcome is written once.
  const finishing = run.status === "SWITCHED" || run.status === "ROLLED_BACK";
  return database.transaction(scope, async (tx) => {
    const saved = (await tx.query<{ id: string }>(
      `INSERT INTO monitor_field_remap_runs (id, organization_id, project_id, fault_id, rule_id, grant_id, mapping, from_version,
          to_version, status, reason, checks, diff, evidence)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11,$12::jsonb,$13::jsonb,$14::jsonb)
       ON CONFLICT (organization_id, project_id, fault_id, rule_id) DO ${finishing ? `UPDATE SET status = EXCLUDED.status, reason = EXCLUDED.reason,
         checks = EXCLUDED.checks, evidence = EXCLUDED.evidence, to_version = EXCLUDED.to_version, updated_at = clock_timestamp()
         WHERE monitor_field_remap_runs.status = 'SWITCHING'` : "NOTHING"} RETURNING id`,
      [randomUUID(), scope.organizationId, scope.projectId, faultId, p.ruleId, p.grantId, JSON.stringify(p.mapping), p.fromVersion,
        run.toVersion ?? null, run.status, run.reason.slice(0, 2_000), JSON.stringify(run.checks), JSON.stringify(run.diff ?? []),
        JSON.stringify(run.evidence ?? {})])).rows[0];
    if (!saved) return null;
    const mapping = Object.entries(p.mapping).map(([from, to]) => `${from}→${to}`).join("、");
    const text: Record<Exclude<FieldRemapStatus, "SWITCHING">, string> = {
      SWITCHED: `已按预授权切换「${p.ruleName}」：字段 ${mapping}，规则 v${p.fromVersion}→v${run.toVersion}。样本复验通过，等下一次完整读取核实恢复。可在规则页回退到 v${p.fromVersion}。`,
      ROLLED_BACK: `「${p.ruleName}」自动切换到 v${run.toVersion} 后复核未通过，已回退到 v${p.fromVersion}。${run.reason}`,
      SWITCH_FAILED: `「${p.ruleName}」自动切换失败，仍用 v${p.fromVersion}。${run.reason}`,
      FAILED: `「${p.ruleName}」自动修复复验未通过，仍用 v${p.fromVersion}。${run.reason}`,
      NEEDS_CONFIRM: `「${p.ruleName}」字段 ${mapping} 不能自动替换，等你决定。${run.reason}`,
    };
    // One notice per attempt on the fault's own alert; the verification itself sent nothing.
    await notifyFault(tx, faultId, `remap:${saved.id}`, {
      summary: `${run.status === "SWITCHED" ? "已切换，等待新数据" : "自动修复未完成"}：${p.ruleName}`.slice(0, 300),
      outcome: "UNKNOWN", reason: text[run.status].slice(0, 700),
    });
    await appendAudit(tx, { action: `field_remap.${run.status.toLowerCase()}`, objectType: "rule", objectId: p.ruleId,
      outcome: run.status === "SWITCHED" ? "SUCCEEDED" : "FAILED",
      details: { faultId, runId: saved.id, grantId: p.grantId, mapping: p.mapping, fromVersion: p.fromVersion, toVersion: run.toVersion ?? null, category: FIELD_REMAP_ACTION } });
    return saved.id;
  });
}

class SwitchFailed extends Error {}

type Switched = Pick<Prepared, "ruleId" | "ruleName" | "grantId" | "mapping" | "fromVersion" | "v1" | "fresh"> & {
  toVersion: number; previousId: string; combinationId: string; v2: Record<string, unknown> };

/** After a committed switch (SWITCHING): check it, roll back if the new version cannot judge replay samples, record and tell. */
async function finishSwitch(database: MonitorDatabase, scope: StoreScope, faultId: string, s: Switched, checks: Check[], diff: unknown[],
  hooks: RemapHooks): Promise<FieldRemapStatus> {
  const post = await database.transaction(scope, (tx) => hooks.postSwitchCheck
    ? hooks.postSwitchCheck(tx, s.ruleId) : defaultPostSwitchCheck(tx, s.ruleId, s.toVersion, s.fresh));
  const evidence: Record<string, unknown> = {
    before: { ruleVersion: s.fromVersion, definition: s.v1, combinationId: s.previousId },
    after: { ruleVersion: s.toVersion, definition: s.v2, combinationId: s.combinationId },
    rollback: { how: `POST /api/monitor/rules/${s.ruleId}/combinations/rollback（本机浏览器）回到 v${s.fromVersion}` },
  };
  if (!post.ok) {
    const restored = await database.transaction(scope, (tx) => restoreCombination(tx, s.previousId, s.combinationId));
    const running = await database.transaction(scope, (tx) => tx.query<{ v: number }>(`SELECT running_version AS v FROM rules
      WHERE organization_id = $1 AND project_id = $2 AND id = $3`, [scope.organizationId, scope.projectId, s.ruleId]));
    evidence.rollback = { result: restored.kind, ...(restored.kind === "conflict" ? { message: restored.message } : {}), runningVersion: running.rows[0]?.v ?? null };
    await saveRun(database, scope, faultId, s, { status: "ROLLED_BACK", reason: post.detail, checks: [...checks, post], toVersion: s.toVersion, diff, evidence });
    return "ROLLED_BACK";
  }
  await saveRun(database, scope, faultId, s, { status: "SWITCHED", reason: "样本复验通过，等待完整读取新数据。", checks: [...checks, post], toVersion: s.toVersion, diff, evidence });
  return "SWITCHED";
}

/** PA-17 job: try the pre-authorized rename for every rule the field-change fault touches. Never calls a model. */
export async function runFieldRemap(database: MonitorDatabase, scope: StoreScope, faultId: string, hooks: RemapHooks = {}) {
  const now = hooks.now ?? new Date();
  const fault = await database.transaction(scope, async (tx) => (await tx.query<{ id: string; kind: string; status: string;
    startedAt: Date; detail: Record<string, unknown>; impact: { rules?: Array<{ ruleId: string }> } }>(
    `SELECT id, kind, status, started_at AS "startedAt", detail, impact FROM monitor_patrol_faults
      WHERE organization_id = $1 AND project_id = $2 AND id = $3`, [scope.organizationId, scope.projectId, faultId])).rows[0]);
  if (!fault || fault.kind !== "FIELD_CHANGE" || fault.status !== "OPEN") return { status: "SKIPPED", runs: [] as string[] };
  const outcomes: Array<{ ruleId: string; status: FieldRemapStatus }> = [];
  for (const { ruleId } of fault.impact.rules ?? []) {
    const done = await database.transaction(scope, (tx) => tx.query(
      `SELECT 1 FROM monitor_field_remap_runs WHERE organization_id = $1 AND project_id = $2 AND fault_id = $3 AND rule_id = $4`,
      [scope.organizationId, scope.projectId, faultId, ruleId]));
    if (done.rowCount) {
      // Retest G1 P1-13: a switch committed by a run that then stopped is finished here.
      const left = await database.transaction(scope, (tx) => tx.query<{ grant_id: string | null; mapping: Mapping; from_version: number; to_version: number;
        checks: Check[]; diff: unknown[]; evidence: { pending?: { ruleName: string; previousId: string; combinationId: string; v1: Record<string, unknown>;
          definition: Record<string, unknown>; fresh: VerifyInput["fresh"] } } }>(
        `SELECT grant_id, mapping, from_version, to_version, checks, diff, evidence FROM monitor_field_remap_runs
          WHERE organization_id = $1 AND project_id = $2 AND fault_id = $3 AND rule_id = $4 AND status = 'SWITCHING'`,
        [scope.organizationId, scope.projectId, faultId, ruleId])).then((r) => r.rows[0]);
      const pending = left?.evidence.pending;
      if (left && pending) outcomes.push({ ruleId, status: await finishSwitch(database, scope, faultId, { ruleId, ruleName: pending.ruleName,
        grantId: left.grant_id, mapping: left.mapping, fromVersion: left.from_version, toVersion: left.to_version, previousId: pending.previousId,
        combinationId: pending.combinationId, v1: pending.v1, v2: pending.definition, fresh: pending.fresh }, left.checks, left.diff, hooks) });
      continue;
    }
    const prepared = await database.transaction(scope, async (tx) => {
      const p = await prepare(tx, fault, ruleId);
      return p && { p, grant: await grantCheck(tx, p) };
    });
    if (!prepared) continue;
    const { p, grant } = prepared;
    const v2 = renameRuleFields(p.v1, p.mapping);
    const remapOnly: Check = { id: "remap_only", ok: isFieldRemapOnly(p.v1, v2, p.mapping),
      detail: "代码比对 v1/v2：只改字段名，比较方式、阈值、单位、时间窗都不变。" };
    const diff = diffConfiguration({ rule: { definition: p.v1 } }, { rule: { definition: v2 } });
    const gate = [grant, remapOnly, valueKindCheck(p), meaningCheck({ mapping: p.mapping, v2, history: p.history, fresh: p.fresh }), powerBoundaryCheck(p, v2)];
    if (gate.some((check) => !check.ok)) {
      await saveRun(database, scope, faultId, p, { status: "NEEDS_CONFIRM", reason: gate.filter((c) => !c.ok).map((c) => c.detail).join(" "), checks: gate, diff });
      outcomes.push({ ruleId, status: "NEEDS_CONFIRM" });
      continue;
    }
    const checks = [...gate, ...await verifyRemap({ v1: p.v1, v2, mapping: p.mapping, history: p.history, fresh: p.fresh, freshnessSeconds: p.freshnessSeconds, now })];
    if (checks.some((check) => !check.ok)) {
      await saveRun(database, scope, faultId, p, { status: "FAILED", reason: checks.filter((c) => !c.ok).map((c) => c.detail).join(" "), checks, diff });
      outcomes.push({ ruleId, status: "FAILED" });
      continue;
    }
    let switched: { toVersion: number; combinationId: string; previousId: string } | null = null;
    let failure = "";
    try {
      switched = await database.transaction(scope, async (tx) => {
        const live = await tx.query(`SELECT 1 FROM monitor_field_remap_grants WHERE organization_id = $1 AND project_id = $2 AND id = $3
          AND status = 'ACTIVE' FOR SHARE`, [scope.organizationId, scope.projectId, p.grantId]);
        if (!live.rowCount) throw new SwitchFailed("预授权在复验期间被撤销。");
        const previousId = await ensureRunningCombination(tx, ruleId);
        if (!previousId) throw new SwitchFailed("找不到正在运行的组合。");
        const toVersion = p.currentVersion + 1;
        const created = await createRuleVersion(tx, { ruleId, expectedCurrentVersion: p.currentVersion, content: {
          version: toVersion, definition: v2, severity: p.severity, notificationPolicy: record(p.notificationPolicy),
          ...(p.skillRef ? { skillRef: p.skillRef } : {}), ...(p.skillSnapshot ? { skillSnapshot: p.skillSnapshot as never } : {}),
        } });
        if (!created) throw new SwitchFailed("规则版本已变化。");
        const reviewed = await reviewRuleVersion(tx, { ruleId, version: toVersion, decision: "approve",
          comment: `预授权 ${p.grantId}（${FIELD_REMAP_ACTION}）：只改字段映射 ${JSON.stringify(p.mapping)}，复验通过后自动批准。` });
        if (!reviewed) throw new SwitchFailed("新版本无法批准。");
        const proposed = await proposeCombination(tx, { ruleId, ruleVersion: toVersion, collectorId: p.collectorId, collectorVersion: p.collectorVersion });
        if (proposed.kind !== "created") throw new SwitchFailed(proposed.message);
        const activated = await activateCombination(tx, String(proposed.combination.id), {
          ...(hooks.beforeSwitchCommit ? { beforeCommit: hooks.beforeSwitchCommit } : {}),
        });
        if (activated.kind !== "activated") {
          const failed = activated.kind === "conflict" ? activated.message
            : (record(activated.combination).precheck as Array<{ ok: boolean; detail: string }> | null ?? []).filter((c) => !c.ok).map((c) => c.detail).join(" ");
          throw new SwitchFailed(`激活前复验未通过：${failed}`);
        }
        // Retest G1 P1-13: the switch and its run record commit together (SWITCHING). A worker killed after this
        // commit leaves the record, and the next run finishes it (check, roll back or keep, notice); a second
        // concurrent run finds the record and rolls its own switch back.
        const pending = await tx.query(`INSERT INTO monitor_field_remap_runs (id, organization_id, project_id, fault_id, rule_id, grant_id, mapping,
            from_version, to_version, status, reason, checks, diff, evidence)
          VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,'SWITCHING','切换已提交，正在复核。',$10::jsonb,$11::jsonb,$12::jsonb)
          ON CONFLICT (organization_id, project_id, fault_id, rule_id) DO NOTHING`,
          [randomUUID(), scope.organizationId, scope.projectId, faultId, ruleId, p.grantId, JSON.stringify(p.mapping), p.fromVersion, toVersion,
            JSON.stringify(checks), JSON.stringify(diff), JSON.stringify({ pending: { ruleName: p.ruleName, previousId, combinationId: String(proposed.combination.id),
              definition: v2, v1: p.v1, fresh: p.fresh } })]);
        if (!pending.rowCount) throw new SwitchFailed("这条规则已有一次修复记录。");
        return { toVersion, combinationId: String(proposed.combination.id), previousId };
      });
    } catch (error) {
      failure = error instanceof Error ? error.message : "切换失败。";
    }
    if (!switched) {
      // The switch was one transaction: nothing of it was kept and v1 still runs.
      const still = await database.transaction(scope, (tx) => tx.query<{ v: number }>(`SELECT running_version AS v FROM rules
        WHERE organization_id = $1 AND project_id = $2 AND id = $3`, [scope.organizationId, scope.projectId, ruleId]));
      await saveRun(database, scope, faultId, p, { status: "SWITCH_FAILED", reason: failure.slice(0, 500), checks, diff,
        evidence: { before: { ruleVersion: p.fromVersion }, after: { ruleVersion: still.rows[0]?.v ?? null } } });
      outcomes.push({ ruleId, status: "SWITCH_FAILED" });
      continue;
    }
    outcomes.push({ ruleId, status: await finishSwitch(database, scope, faultId, { ruleId, ruleName: p.ruleName, grantId: p.grantId, mapping: p.mapping,
      fromVersion: p.fromVersion, toVersion: switched.toVersion, previousId: switched.previousId, combinationId: switched.combinationId,
      v1: p.v1, v2, fresh: p.fresh }, checks, diff, hooks) });
  }
  // Anything not fixed automatically goes to a person: the PA-16 repair task.
  if (outcomes.some((item) => item.status !== "SWITCHED")) {
    await ensureFixTask(database, scope, faultId, { taskOrigin: hooks.taskOrigin ?? null }).catch(() => process.stderr.write("remap fix task failed\n"));
  }
  return { status: "DONE", runs: outcomes };
}


/** Replaying the pre-switch samples tests the candidate, never the live source.
 * A complete post-switch poll must also be usable by the approved running rule.
 * Include duplicates: an unchanged snapshot is still a new read. */
export async function verifyRemapRead(tx: StoreTransaction, collectorVersion: string, started: Date,
  records: readonly { payload: Record<string, unknown> }[], observedAt?: Date) {
  if (!records.length) return;
  const scope = [tx.scope.organizationId, tx.scope.projectId];
  const runs = await tx.query<{ id: string; ruleId: string; version: number; name: string; definition: unknown; mapping: Mapping }>(
    `SELECT m.id, r.id AS "ruleId", r.running_version AS version, r.name, v.definition, m.mapping
       FROM monitor_field_remap_runs m JOIN rules r ON r.id=m.rule_id AND r.organization_id=m.organization_id AND r.project_id=m.project_id
       JOIN rule_versions v ON v.organization_id=r.organization_id AND v.project_id=r.project_id AND v.rule_id=r.id AND v.version=m.to_version
       JOIN monitor_patrol_faults f ON f.id=m.fault_id AND f.organization_id=m.organization_id AND f.project_id=m.project_id
      WHERE m.organization_id=$1 AND m.project_id=$2 AND r.running_collector_version_id=$3
        AND r.status='ACTIVE' AND r.running_version=m.to_version AND v.review_status='APPROVED'
        AND f.status='OPEN' AND m.status='SWITCHED' AND m.updated_at<=LEAST($4::timestamptz,$5::timestamptz) AND NOT (m.evidence ? 'liveRead')
      FOR UPDATE OF m`, [...scope, collectorVersion, started, observedAt ?? started]);
  for (const run of runs.rows) {
    if (!records.every(row => Object.values(run.mapping).every(path => readPath(row.payload, path).present)
      && outcome(run.definition, row.payload) !== "UNKNOWN")) continue;
    await tx.query(`UPDATE monitor_field_remap_runs SET evidence=jsonb_set(evidence,'{liveRead}',$4::jsonb),
      reason='切换后已查全，所读记录均可判断。' WHERE organization_id=$1 AND project_id=$2 AND id=$3`,
      [...scope, run.id, JSON.stringify({ startedAt: started.toISOString(), sourceObservedAt:observedAt?.toISOString() ?? null, count: records.length, collectorVersion })]);
    await tellNotice(tx, { event: "AUTO_REPAIR", target: { type: "rule", id: run.ruleId, name: run.name }, version: run.version,
      detail: `已按预授权更新字段映射。切换后重新读取了 ${records.length} 条记录，第 ${run.version} 版都能判断。可以在监控里回退。` });
  }
}
