import { randomUUID } from "node:crypto";

import { diffConfiguration, type ConfigurationChange } from "../../web/monitor/src/configuration-diff.ts";
import { createRegisteredSourceAdapter } from "./adapters/source/factory.ts";
import { evaluateRuleDefinition } from "./rule-evaluator.ts";
import { acceptsPoll, sourceDelivery } from "./source-profile.ts";
import { scheduleCollectorPoll } from "./collector-coverage.ts";
import { setCollectorAction, setRuleAction } from "./store/repositories.ts";
import type { StoreTransaction } from "./store/types.ts";

// PA-11: switch a rule version and a collector version together. The running
// pair is untouched until every pre-check passes, and the switch is one
// transaction: an interruption leaves the old pair running.

// ---------------------------------------------------------------------------
// D4 权力边界: one code-only judgement for every automatic repair, the
// "result unchanged" test field-remap.ts already used, made general.

export type ChangeClass = "result_preserving" | "alert.criteria.change";
/** A rule + collector + source pair in the shape visibleShape() gives. */
export interface ChangeShape {
  rule: { definition?: unknown; severity?: unknown; notificationPolicy?: unknown };
  collector?: unknown;
  source?: unknown;
}
/**
 * One stored source event. `payload` is what v1 judged; `next` is the same
 * event as v2's source sends it (a renamed field), defaulting to `payload`.
 */
export interface ReplaySample { payload: unknown; next?: unknown }
export const MIN_REPLAY_SAMPLES = 10;

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

function replayOutcome(definition: unknown, payload: unknown): string {
  try { return evaluateRuleDefinition(definition, record(payload)).outcome; } catch { return "UNKNOWN"; }
}

// shortcut: rule definitions carry no time window today (rule-evaluator.ts allows
// only checks/defaultOutcome); this compares any window key a later format adds.
function timeWindow(shape: ChangeShape): string {
  const definition = record(shape.rule.definition);
  const policy = record(shape.rule.notificationPolicy);
  return stableJson([definition.window ?? null, definition.windowSeconds ?? null, policy.window ?? null, policy.windowSeconds ?? null]);
}

/**
 * D4: "result_preserving" only when notification targets, severity and time
 * window are identical and every stored sample (at least 10, with both PASS
 * and RISK) gets the same verdict from v2 as from v1. Anything else, including
 * too few samples, is "alert.criteria.change" and goes to a confirmation card.
 * Pure: replays stored samples only, writes no event, ticket or notice.
 */
export function classifyChange(v1: ChangeShape, v2: ChangeShape, samples: readonly ReplaySample[]): ChangeClass {
  if (stableJson(v1.rule.notificationPolicy ?? {}) !== stableJson(v2.rule.notificationPolicy ?? {})) return "alert.criteria.change";
  if ((v1.rule.severity ?? null) !== (v2.rule.severity ?? null)) return "alert.criteria.change";
  if (timeWindow(v1) !== timeWindow(v2)) return "alert.criteria.change";
  if (samples.length < MIN_REPLAY_SAMPLES) return "alert.criteria.change";
  const before = samples.map((sample) => replayOutcome(v1.rule.definition, sample.payload));
  if (!before.includes("PASS") || !before.includes("RISK")) return "alert.criteria.change";
  const same = samples.every((sample, i) => replayOutcome(v2.rule.definition, sample.next ?? sample.payload) === before[i]);
  return same ? "result_preserving" : "alert.criteria.change";
}

/** The authorization category an automatic repair runs under (authorization.ts SCOPED_ACTIONS / ALWAYS_CONFIRM). */
export function repairActionKind(change: ChangeClass): "repair.result_preserving" | "alert.criteria.change" {
  return change === "result_preserving" ? "repair.result_preserving" : "alert.criteria.change";
}

export interface PrecheckItem { id: string; ok: boolean; detail: string }

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

const COMBINATION_COLUMNS = `id, rule_id AS "ruleId", rule_version AS "ruleVersion", collector_id AS "collectorId",
  collector_version AS "collectorVersion", status, diff, snapshot, precheck, previous_id AS "previousId",
  expires_at AS "expiresAt", activated_at AS "activatedAt", version, created_by AS "createdBy",
  created_at AS "createdAt", updated_at AS "updatedAt"`;

interface Loaded {
  rule: { status: string; currentVersion: number; runningVersion: number | null; runningCollectorVersionId: string | null; connectionManaged: boolean } | undefined;
  collector: { status: string; currentVersion: number; runningVersion: number | null; runningVersionId: string | null } | undefined;
  ruleVersion: { id: string; reviewStatus: string; reviewedBy: string | null; reviewedAt: Date | null; definition: Record<string, unknown>; severity: string; notificationPolicy: Record<string, unknown> } | undefined;
  collectorVersion: { id: string; reviewStatus: string; reviewedBy: string | null; reviewedAt: Date | null; definition: Record<string, unknown>; cadenceSeconds: number | null; credentialRef: string | null; approvedCapabilityVersion: number | null } | undefined;
  capability: Record<string, unknown> | undefined;
}

async function load(tx: StoreTransaction, ruleId: string, ruleVersion: number, collectorId: string, collectorVersion: number): Promise<Loaded> {
  const values = [tx.scope.organizationId, tx.scope.projectId];
  const rule = (await tx.query(
    `SELECT status, current_version AS "currentVersion", running_version AS "runningVersion",
            running_collector_version_id AS "runningCollectorVersionId",
            EXISTS (SELECT 1 FROM rule_versions v JOIN connection_trials t ON t.rule_version_id = v.id
              WHERE v.organization_id = r.organization_id AND v.project_id = r.project_id AND v.rule_id = r.id) AS "connectionManaged"
       FROM rules r WHERE organization_id = $1 AND project_id = $2 AND id = $3 FOR UPDATE`, [...values, ruleId])).rows[0] as Loaded["rule"];
  const collector = (await tx.query(
    `SELECT c.status, c.current_version AS "currentVersion", c.running_version AS "runningVersion", v.id AS "runningVersionId"
       FROM collectors c LEFT JOIN collector_versions v ON v.organization_id = c.organization_id
        AND v.project_id = c.project_id AND v.collector_id = c.id AND v.version = c.running_version
      WHERE c.organization_id = $1 AND c.project_id = $2 AND c.id = $3 FOR UPDATE OF c`, [...values, collectorId])).rows[0] as Loaded["collector"];
  const ruleVersionRow = (await tx.query(
    `SELECT id, review_status AS "reviewStatus", reviewed_by AS "reviewedBy", reviewed_at AS "reviewedAt", definition,
            severity, notification_policy AS "notificationPolicy"
       FROM rule_versions WHERE organization_id = $1 AND project_id = $2 AND rule_id = $3 AND version = $4`,
    [...values, ruleId, ruleVersion])).rows[0] as Loaded["ruleVersion"];
  const collectorVersionRow = (await tx.query(
    `SELECT id, review_status AS "reviewStatus", reviewed_by AS "reviewedBy", reviewed_at AS "reviewedAt", definition,
            cadence_seconds AS "cadenceSeconds", credential_ref AS "credentialRef",
            approved_capability_version AS "approvedCapabilityVersion"
       FROM collector_versions WHERE organization_id = $1 AND project_id = $2 AND collector_id = $3 AND version = $4`,
    [...values, collectorId, collectorVersion])).rows[0] as Loaded["collectorVersion"];
  const capabilityId = String(collectorVersionRow?.definition?.capabilityId ?? "");
  const capability = capabilityId ? (await tx.query(
    `SELECT id::text, status, version, scope, credential_ref AS "credentialRef", refresh_seconds AS "freshnessSeconds",
            source_type AS "sourceType", source_ref AS "sourceRef", object_type AS "objectType", source_profile AS "sourceProfile"
       FROM capabilities WHERE organization_id = $1 AND project_id = $2 AND id::text = $3 FOR SHARE`,
    [...values, capabilityId])).rows[0] : undefined;
  return { rule, collector, ruleVersion: ruleVersionRow, collectorVersion: collectorVersionRow, capability };
}

function visibleShape(ruleVersion: Loaded["ruleVersion"], collectorVersion: Loaded["collectorVersion"], capability: Record<string, unknown> | undefined) {
  const { sampleEvents: _samples, ...collectorDefinition } = record(collectorVersion?.definition);
  return {
    rule: { definition: ruleVersion?.definition ?? {}, severity: ruleVersion?.severity ?? null, notificationPolicy: ruleVersion?.notificationPolicy ?? {} },
    collector: { definition: collectorDefinition, cadenceSeconds: collectorVersion?.cadenceSeconds ?? null },
    source: { capabilityId: capability?.id ?? null, capabilityVersion: capability?.version ?? null },
  };
}

async function runningShape(tx: StoreTransaction, loaded: Loaded, ruleId: string) {
  if (!loaded.rule?.runningVersion || !loaded.collector?.runningVersion) return null;
  const ruleVersion = (await tx.query(
    `SELECT definition, severity, notification_policy AS "notificationPolicy" FROM rule_versions
      WHERE organization_id = $1 AND project_id = $2 AND rule_id = $3 AND version = $4`,
    [tx.scope.organizationId, tx.scope.projectId, ruleId, loaded.rule.runningVersion],
  )).rows[0] as Loaded["ruleVersion"];
  const collectorVersion = (await tx.query(
    `SELECT id, definition, cadence_seconds AS "cadenceSeconds" FROM collector_versions
      WHERE organization_id = $1 AND project_id = $2 AND id = $3`,
    [tx.scope.organizationId, tx.scope.projectId, loaded.rule.runningCollectorVersionId ?? loaded.collector.runningVersionId],
  )).rows[0] as Loaded["collectorVersion"];
  const capability = (await tx.query(
    `SELECT id::text, version FROM capabilities WHERE organization_id = $1 AND project_id = $2 AND id::text = $3`,
    [tx.scope.organizationId, tx.scope.projectId, String(collectorVersion?.definition?.capabilityId ?? "")],
  )).rows[0];
  return visibleShape(ruleVersion, collectorVersion, capability);
}

export type ProposeResult =
  | { kind: "created"; combination: Record<string, unknown> }
  | { kind: "rejected"; code: string; message: string };

export async function proposeCombination(tx: StoreTransaction, input: {
  ruleId: string; ruleVersion: number; collectorId: string; collectorVersion: number; ttlMinutes?: number;
}): Promise<ProposeResult> {
  const loaded = await load(tx, input.ruleId, input.ruleVersion, input.collectorId, input.collectorVersion);
  if (!loaded.rule || !loaded.ruleVersion || !loaded.collector || !loaded.collectorVersion) {
    return { kind: "rejected", code: "NOT_FOUND", message: "规则或采集器版本不存在。" };
  }
  if (loaded.rule.connectionManaged) return { kind: "rejected", code: "CONNECTION_PAIR_REQUIRED", message: "请在连接监控中操作配对的规则和采集器。" };
  if (!loaded.capability) return { kind: "rejected", code: "SOURCE_UNBOUND", message: "采集器版本没有绑定已登记的数据来源。" };
  const active = (await tx.query<{ id: string }>(
    `SELECT id FROM monitor_config_combinations WHERE organization_id = $1 AND project_id = $2 AND rule_id = $3 AND status = 'ACTIVE'`,
    [tx.scope.organizationId, tx.scope.projectId, input.ruleId])).rows[0];
  const before = await runningShape(tx, loaded, input.ruleId);
  const after = visibleShape(loaded.ruleVersion, loaded.collectorVersion, loaded.capability);
  const diff: ConfigurationChange[] = diffConfiguration(before ?? {}, after);
  const snapshot = {
    // What the pre-check compares against at activation time.
    before: {
      ruleStatus: loaded.rule.status, ruleRunningVersion: loaded.rule.runningVersion,
      ruleRunningCollectorVersionId: loaded.rule.runningCollectorVersionId,
      collectorStatus: loaded.collector.status, collectorRunningVersion: loaded.collector.runningVersion,
    },
    capability: {
      id: loaded.capability.id, version: loaded.capability.version, scope: loaded.capability.scope,
      credentialRef: loaded.capability.credentialRef ?? null,
    },
    collectorCredentialRef: loaded.collectorVersion.credentialRef,
  };
  await tx.query(
    `UPDATE monitor_config_combinations SET status = 'DISCARDED', version = version + 1, updated_at = now()
      WHERE organization_id = $1 AND project_id = $2 AND rule_id = $3 AND status = 'CANDIDATE'`,
    [tx.scope.organizationId, tx.scope.projectId, input.ruleId],
  );
  const ttl = Math.max(1, Math.min(7 * 24 * 60, input.ttlMinutes ?? 60));
  const created = await tx.query(
    `INSERT INTO monitor_config_combinations
       (id, organization_id, project_id, rule_id, rule_version, collector_id, collector_version, diff, snapshot,
        previous_id, expires_at, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10, now() + make_interval(mins => $11), $12)
     RETURNING ${COMBINATION_COLUMNS}`,
    [randomUUID(), tx.scope.organizationId, tx.scope.projectId, input.ruleId, input.ruleVersion, input.collectorId,
      input.collectorVersion, JSON.stringify(diff), JSON.stringify(snapshot), active?.id ?? null, ttl, tx.scope.userId],
  );
  const combination = created.rows[0]!;
  return { kind: "created", combination: { ...combination, precheck: await precheck(tx, combination, loaded) } };
}

async function precheck(tx: StoreTransaction, combination: Record<string, unknown>, loaded: Loaded,
  /** Rereview P2-N4: judge stored samples only, never read the source (a listing must not reach out inside its transaction). */
  storedOnly = false): Promise<PrecheckItem[]> {
  const items: PrecheckItem[] = [];
  const add = (id: string, ok: boolean, detail: string) => items.push({ id, ok, detail });
  const snapshot = record(combination.snapshot);
  const before = record(snapshot.before);
  const { rule, collector, ruleVersion, collectorVersion, capability } = loaded;
  add("approval.rule", ruleVersion?.reviewStatus === "APPROVED",
    ruleVersion?.reviewStatus === "APPROVED" ? `规则 v${combination.ruleVersion} 已由 ${ruleVersion.reviewedBy} 批准。` : `规则 v${combination.ruleVersion} 未批准。`);
  add("approval.collector", collectorVersion?.reviewStatus === "APPROVED",
    collectorVersion?.reviewStatus === "APPROVED" ? `采集器 v${combination.collectorVersion} 已由 ${collectorVersion.reviewedBy} 批准。` : `采集器 v${combination.collectorVersion} 未批准。`);
  const ruleDefinition = record(ruleVersion?.definition);
  const collectorDefinition = record(collectorVersion?.definition);
  add("binding", Boolean(capability) && ruleDefinition.capabilityId === collectorDefinition.capabilityId
    && ruleDefinition.objectType === collectorDefinition.objectType && capability?.objectType === collectorDefinition.objectType,
  "规则与采集器读取同一来源、同一对象。");
  const snapCapability = record(snapshot.capability);
  const sameAuthorization = Boolean(capability) && JSON.stringify(capability!.scope) === JSON.stringify(snapCapability.scope)
    && (capability!.credentialRef ?? null) === (snapCapability.credentialRef ?? null)
    && (collectorVersion?.credentialRef ?? null) === (snapshot.collectorCredentialRef ?? null)
    && (collectorVersion?.approvedCapabilityVersion == null || collectorVersion.approvedCapabilityVersion === capability!.version);
  add("authorization", sameAuthorization, sameAuthorization ? "读取范围和凭证与提出时一致。" : "读取范围、凭证或批准时的来源版本已变化。");
  const delivery = capability ? sourceDelivery(capability) : null;
  const sourceOk = Boolean(capability) && capability!.status === "ACTIVE" && capability!.version === snapCapability.version
    && delivery?.mode !== "UNAVAILABLE" && acceptsPoll(capability!);
  add("source", sourceOk, sourceOk ? `来源 v${capability!.version} 可用（${delivery!.label}）。` : `来源已变化或${delivery?.label ?? "不存在"}。`);
  const freshness = typeof capability?.freshnessSeconds === "number" ? capability.freshnessSeconds : null;
  const cadence = collectorVersion?.cadenceSeconds ?? 60;
  add("freshness", freshness !== null && cadence <= freshness,
    freshness === null ? "来源没有时效要求，无法证明数据够新。" : cadence <= freshness ? `每 ${cadence} 秒读取，满足 ${freshness} 秒时效。` : `每 ${cadence} 秒读取，超过 ${freshness} 秒时效。`);
  let sampleDetail = "没有可核对的样本。";
  let samplesOk = false;
  if (capability && sourceOk) {
    try {
      // R8 (real base): a real source's first page is its oldest data (a file's first lines), so a PA-17 rename
      // switch failed on samples from before the rename. Judge the newest stored events; the first page only
      // when nothing has been stored yet.
      const stored = (await tx.query<{ payload: Record<string, unknown> }>(
        `SELECT payload FROM source_events WHERE organization_id = $1 AND project_id = $2 AND source_id = $3
          ORDER BY received_at DESC, id DESC LIMIT 25`, [tx.scope.organizationId, tx.scope.projectId, String(capability.id)])).rows;
      const payloads = stored.map(row => row.payload);
      // Plugin credentials are available only in the owning member's polling
      // path. Reuse its verified samples. Never do an extra GET in this transaction.
      if (!stored.length && !storedOnly && !String(capability.sourceRef).startsWith("plugin://")) {
        const adapter = createRegisteredSourceAdapter({
          sourceId: String(capability.id), sourceRef: String(capability.sourceRef), objectType: String(collectorDefinition.objectType),
          scope: record(capability.scope),
          ...(Array.isArray(collectorDefinition.sampleEvents) ? { sampleEvents: collectorDefinition.sampleEvents } : {}),
          observedAt: new Date().toISOString(), freshnessSeconds: freshness, cadenceSeconds: cadence,
        });
        const page = await adapter.readPage({sourceId:String(capability.id),scope:record(capability.scope),now:new Date(),cursor:null,limit:25});
        payloads.push(...page.records.map(event=>event.payload));
      }
      const outcomes = payloads.map((payload) => evaluateRuleDefinition(ruleDefinition, { ...payload, objectType: collectorDefinition.objectType }).outcome);
      // Stored events are newest first. After a format change the older ones may be in the old format: they are
      // tolerated only behind at least 3 newest events the new rule can judge, and only when nothing newer fails.
      const firstUnknown = outcomes.indexOf("UNKNOWN");
      const older = stored.length && firstUnknown >= 3 && outcomes.slice(firstUnknown).every((o) => o === "UNKNOWN") ? outcomes.length - firstUnknown : 0;
      const judged = outcomes.slice(0, outcomes.length - older);
      const unknown = judged.filter((outcome) => outcome === "UNKNOWN").length;
      samplesOk = judged.length > 0 && unknown === 0;
      sampleDetail = outcomes.length === 0 ? sampleDetail
        : unknown ? `${outcomes.length} 条样本中 ${unknown} 条无法按新规则判断。`
          : `${older ? `最新 ${judged.length} 条` : `${judged.length} 条`}样本都能按新规则判断（风险 ${judged.filter((o) => o === "RISK").length} 条）${older ? `；更早的 ${older} 条是旧格式` : ""}。`;
    } catch {
      sampleDetail = "样本读取或判断失败。";
    }
  }
  add("samples", samplesOk, sampleDetail);
  const boundOk = rule?.status === before.ruleStatus && (rule?.runningVersion ?? null) === (before.ruleRunningVersion ?? null)
    && (rule?.runningCollectorVersionId ?? null) === (before.ruleRunningCollectorVersionId ?? null)
    && collector?.status === before.collectorStatus && (collector?.runningVersion ?? null) === (before.collectorRunningVersion ?? null);
  add("bound_versions", boundOk, boundOk ? "运行中的组合与提出时一致。" : "运行中的规则或采集器已被改动，请重新提出候选。");
  let sharedOk = true;
  let sharedDetail = "采集器版本不变或没有其他监控在用。";
  if (collector?.runningVersion && collector.runningVersion !== combination.collectorVersion && collector.runningVersionId) {
    const others = await tx.query<{ name: string }>(
      `SELECT name FROM rules WHERE organization_id = $1 AND project_id = $2 AND id <> $3
         AND status = 'ACTIVE' AND running_collector_version_id = $4 ORDER BY name LIMIT 5`,
      [tx.scope.organizationId, tx.scope.projectId, combination.ruleId, collector.runningVersionId],
    );
    if (others.rowCount) {
      sharedOk = false;
      // R8: another collector on the same source would miss events (see otherActiveReader), so do not suggest one.
      sharedDetail = `采集器 v${collector.runningVersion} 还被「${others.rows.map((row) => row.name).join("、")}」使用，切换会改动它们；请先暂停这些规则，或让它们一起切换。`;
    }
  }
  add("shared_collector", sharedOk, sharedDetail);
  const reader = collectorDefinition.capabilityId
    ? await otherActiveReader(tx, String(combination.collectorId), String(collectorDefinition.capabilityId), String(collectorDefinition.objectType ?? ""))
    : null;
  add("single_reader", !reader, reader
    ? `这个来源已由运行中的采集器「${reader}」读取。同一来源只能由一个采集器读取，否则先读到的那个会拿走数据、本规则漏判；请改用「${reader}」。`
    : "这个来源只由本采集器读取。");
  return items;
}

/**
 * R8 (found on the real base): a source event is stored once per source and fed only to the rules of the
 * collector that read it first, so a second active collector on the same source makes its rules miss events.
 * Returns the name of another active collector already reading this source and object, if any.
 * shortcut: only combination switches check it. The explicit reuse path (collector-reuse.ts) runs a replacement
 * collector beside the old one on purpose; with a real source both read the same events and one side's rules miss
 * them. Upgrade by storing one event per source and handing it to every bound rule, whichever collector read it.
 */
export async function otherActiveReader(tx: StoreTransaction, collectorId: string, capabilityId: string, objectType: string): Promise<string | null> {
  return (await tx.query<{ name: string }>(
    `SELECT c.name FROM collectors c JOIN collector_versions v ON v.organization_id = c.organization_id
        AND v.project_id = c.project_id AND v.collector_id = c.id AND v.version = c.running_version
      WHERE c.organization_id = $1 AND c.project_id = $2 AND c.id <> $3 AND c.status = 'ACTIVE'
        AND v.definition->>'capabilityId' = $4 AND v.definition->>'objectType' = $5
      ORDER BY c.name LIMIT 1`,
    [tx.scope.organizationId, tx.scope.projectId, collectorId, capabilityId, objectType])).rows[0]?.name ?? null;
}

export async function listCombinations(tx: StoreTransaction, ruleId: string): Promise<Record<string, unknown>[]> {
  return (await tx.query(
    `SELECT ${COMBINATION_COLUMNS} FROM monitor_config_combinations
      WHERE organization_id = $1 AND project_id = $2 AND rule_id = $3 ORDER BY created_at DESC LIMIT 50`,
    [tx.scope.organizationId, tx.scope.projectId, ruleId])).rows;
}

export type ActivateResult =
  | { kind: "activated"; combination: Record<string, unknown> }
  | { kind: "failed"; combination: Record<string, unknown> }
  | { kind: "expired"; combination: Record<string, unknown> }
  | { kind: "conflict"; message: string };

async function lockCombination(tx: StoreTransaction, id: string) {
  return (await tx.query(
    `SELECT ${COMBINATION_COLUMNS}, expires_at <= now() AS expired FROM monitor_config_combinations
      WHERE organization_id = $1 AND project_id = $2 AND id = $3 FOR UPDATE`,
    [tx.scope.organizationId, tx.scope.projectId, id])).rows[0] as Record<string, unknown> | undefined;
}

async function finish(tx: StoreTransaction, id: string, status: string, checks: PrecheckItem[] | null) {
  return (await tx.query(
    `UPDATE monitor_config_combinations SET status = $4, precheck = COALESCE($5::jsonb, precheck), version = version + 1,
         activated_at = CASE WHEN $4 = 'ACTIVE' THEN now() ELSE activated_at END, updated_at = now()
      WHERE organization_id = $1 AND project_id = $2 AND id = $3 RETURNING ${COMBINATION_COLUMNS}`,
    [tx.scope.organizationId, tx.scope.projectId, id, status, checks ? JSON.stringify(checks) : null])).rows[0]!;
}

/**
 * Re-checks everything, then switches both pointers in the caller's transaction.
 * `beforeCommit` lets a test interrupt the switch after the pointers moved.
 */
export async function activateCombination(tx: StoreTransaction, id: string, options: {
  expectedVersion?: number; allowStatus?: "SUPERSEDED"; beforeCommit?: () => Promise<void>;
  /** Line E restore only: pre-check items that do not block putting back the pair that just ran. */
  ignoreChecks?: readonly string[];
} = {}): Promise<ActivateResult> {
  const combination = await lockCombination(tx, id);
  if (!combination) return { kind: "conflict", message: "候选组合不存在。" };
  if (options.expectedVersion !== undefined && Number(combination.version) !== options.expectedVersion) {
    return { kind: "conflict", message: "候选组合已更新，请刷新后核对。" };
  }
  const allowed = options.allowStatus ?? "CANDIDATE";
  if (combination.status !== allowed) return { kind: "conflict", message: `组合状态为 ${String(combination.status)}，不能启用。` };
  if (allowed === "CANDIDATE" && combination.expired) {
    return { kind: "expired", combination: await finish(tx, id, "EXPIRED", null) };
  }
  const ruleId = String(combination.ruleId);
  const collectorId = String(combination.collectorId);
  const loaded = await load(tx, ruleId, Number(combination.ruleVersion), collectorId, Number(combination.collectorVersion));
  if (allowed === "SUPERSEDED") {
    // A rollback target is checked against what runs now, not against its own old snapshot.
    const snapshot = record(combination.snapshot);
    combination.snapshot = {
      ...snapshot,
      before: {
        ruleStatus: loaded.rule?.status, ruleRunningVersion: loaded.rule?.runningVersion ?? null,
        ruleRunningCollectorVersionId: loaded.rule?.runningCollectorVersionId ?? null,
        collectorStatus: loaded.collector?.status, collectorRunningVersion: loaded.collector?.runningVersion ?? null,
      },
    };
  }
  const checks = await precheck(tx, combination, loaded);
  if (checks.some((item) => !item.ok && !options.ignoreChecks?.includes(item.id))) {
    if (allowed === "SUPERSEDED") return { kind: "conflict", message: checks.filter((item) => !item.ok).map((item) => item.detail).join(" ") };
    return { kind: "failed", combination: await finish(tx, id, "FAILED", checks) };
  }
  const collectorSwitch = loaded.collector!.runningVersion !== Number(combination.collectorVersion) || loaded.collector!.status !== "ACTIVE";
  if (collectorSwitch) {
    const moved = await setCollectorAction(tx, {
      collectorId, expectedCurrentVersion: loaded.collector!.currentVersion, action: "rollback", targetVersion: Number(combination.collectorVersion),
    });
    if (!moved) return { kind: "conflict", message: "采集器版本已变化，请重新提出候选。" };
  }
  const switched = await setRuleAction(tx, {
    ruleId, expectedCurrentVersion: loaded.rule!.currentVersion, action: "rollback",
    targetVersion: Number(combination.ruleVersion), collectorVersionId: loaded.collectorVersion!.id,
  });
  if (!switched) throw new Error("COMBINATION_RULE_SWITCH_FAILED");
  await tx.query(
    `UPDATE monitor_config_combinations SET status = 'SUPERSEDED', version = version + 1, updated_at = now()
      WHERE organization_id = $1 AND project_id = $2 AND rule_id = $3 AND status = 'ACTIVE' AND id <> $4`,
    [tx.scope.organizationId, tx.scope.projectId, ruleId, id],
  );
  const activated = await finish(tx, id, "ACTIVE", checks);
  if (collectorSwitch) {
    // Line E: switching back to a version whose old poll is still queued reuses that poll (one chain).
    await scheduleCollectorPoll(tx, {
      collectorId, collectorVersion: Number(combination.collectorVersion),
      dedupeKey: `collector.poll:${collectorId}:${String(combination.collectorVersion)}:combination:${id}:${String(activated.version)}`,
    });
  }
  if (options.beforeCommit) await options.beforeCommit();
  return { kind: "activated", combination: activated };
}

/**
 * Roles review P1-3 (定法 2): the pre-check a revoke back to this SUPERSEDED pair would run, without switching anything
 * or taking a lock (the revoke card lists it). Returns the failed items, or null when there is no such pair.
 */
export async function rollbackPrecheck(tx: StoreTransaction, id: string, opts: { storedOnly?: boolean } = {}): Promise<PrecheckItem[] | null> {
  const combination = (await tx.query(`SELECT ${COMBINATION_COLUMNS} FROM monitor_config_combinations
      WHERE organization_id = $1 AND project_id = $2 AND id = $3`, [tx.scope.organizationId, tx.scope.projectId, id])).rows[0] as Record<string, unknown> | undefined;
  if (!combination || combination.status !== "SUPERSEDED") return null;
  const loaded = await load(tx, String(combination.ruleId), Number(combination.ruleVersion), String(combination.collectorId), Number(combination.collectorVersion));
  combination.snapshot = { ...record(combination.snapshot), before: {
    ruleStatus: loaded.rule?.status, ruleRunningVersion: loaded.rule?.runningVersion ?? null,
    ruleRunningCollectorVersionId: loaded.rule?.runningCollectorVersionId ?? null,
    collectorStatus: loaded.collector?.status, collectorRunningVersion: loaded.collector?.runningVersion ?? null } };
  return (await precheck(tx, combination, loaded, opts.storedOnly)).filter((item) => !item.ok);
}

/** Return to the newest earlier pair that still passes the same pre-check. */
export async function rollbackCombination(tx: StoreTransaction, ruleId: string, options: { beforeCommit?: () => Promise<void> } = {}): Promise<ActivateResult> {
  const previous = (await tx.query<{ id: string }>(
    `SELECT id FROM monitor_config_combinations WHERE organization_id = $1 AND project_id = $2 AND rule_id = $3
       AND status = 'SUPERSEDED' ORDER BY activated_at DESC NULLS LAST, created_at DESC LIMIT 1`,
    [tx.scope.organizationId, tx.scope.projectId, ruleId])).rows[0];
  if (!previous) return { kind: "conflict", message: "没有可回退的旧组合。" };
  return activateCombination(tx, previous.id, { allowStatus: "SUPERSEDED", ...options });
}

/**
 * Line E (PA-17): record the pair that runs now as the ACTIVE combination when
 * none is recorded, so an automatic switch has an exact pair to go back to.
 * Changes nothing that runs and leaves any owner's candidate alone.
 */
export async function ensureRunningCombination(tx: StoreTransaction, ruleId: string): Promise<string | null> {
  const active = (await tx.query<{ id: string }>(
    `SELECT id FROM monitor_config_combinations WHERE organization_id = $1 AND project_id = $2 AND rule_id = $3 AND status = 'ACTIVE'`,
    [tx.scope.organizationId, tx.scope.projectId, ruleId])).rows[0];
  if (active) return active.id;
  const running = (await tx.query<{ ruleVersion: number; collectorId: string; collectorVersion: number }>(
    `SELECT r.running_version AS "ruleVersion", v.collector_id AS "collectorId", v.version AS "collectorVersion"
       FROM rules r JOIN collector_versions v ON v.organization_id = r.organization_id AND v.project_id = r.project_id
        AND v.id = r.running_collector_version_id
      WHERE r.organization_id = $1 AND r.project_id = $2 AND r.id = $3 AND r.running_version IS NOT NULL`,
    [tx.scope.organizationId, tx.scope.projectId, ruleId])).rows[0];
  if (!running) return null;
  const loaded = await load(tx, ruleId, running.ruleVersion, running.collectorId, running.collectorVersion);
  if (!loaded.rule || !loaded.collector || !loaded.capability || !loaded.collectorVersion) return null;
  const snapshot = {
    before: {
      ruleStatus: loaded.rule.status, ruleRunningVersion: loaded.rule.runningVersion,
      ruleRunningCollectorVersionId: loaded.rule.runningCollectorVersionId,
      collectorStatus: loaded.collector.status, collectorRunningVersion: loaded.collector.runningVersion,
    },
    capability: { id: loaded.capability.id, version: loaded.capability.version, scope: loaded.capability.scope,
      credentialRef: loaded.capability.credentialRef ?? null },
    collectorCredentialRef: loaded.collectorVersion.credentialRef,
    recordedRunning: true,
  };
  const id = randomUUID();
  await tx.query(
    `INSERT INTO monitor_config_combinations
       (id, organization_id, project_id, rule_id, rule_version, collector_id, collector_version, status, snapshot,
        expires_at, activated_at, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'ACTIVE', $8::jsonb, now(), now(), $9)`,
    [id, tx.scope.organizationId, tx.scope.projectId, ruleId, running.ruleVersion, running.collectorId,
      running.collectorVersion, JSON.stringify(snapshot), tx.scope.userId]);
  return id;
}

/**
 * Line E (PA-17): put back the pair an automatic switch replaced. Approval,
 * binding and authorization are checked again; the sample and freshness items
 * are not, because that pair was running on this source a moment ago (its
 * samples are what the new pair was made to fix).
 */
export async function restoreCombination(tx: StoreTransaction, previousId: string, failedId: string): Promise<ActivateResult> {
  const restored = await activateCombination(tx, previousId, { allowStatus: "SUPERSEDED", ignoreChecks: ["samples", "freshness"] });
  if (restored.kind === "activated") {
    await tx.query(`UPDATE monitor_config_combinations SET status = 'FAILED', version = version + 1, updated_at = now()
      WHERE organization_id = $1 AND project_id = $2 AND id = $3 AND status = 'SUPERSEDED'`,
    [tx.scope.organizationId, tx.scope.projectId, failedId]);
  }
  return restored;
}

export async function discardCombination(tx: StoreTransaction, id: string): Promise<Record<string, unknown> | null> {
  const combination = await lockCombination(tx, id);
  if (!combination || combination.status !== "CANDIDATE") return null;
  return finish(tx, id, "DISCARDED", null);
}

/**
 * Re-evaluate one stored source event with the rule versions it was received
 * under, not the ones running now. Read-only evidence; writes nothing.
 */
export async function replaySourceEvent(tx: StoreTransaction, sourceEventId: string) {
  const event = (await tx.query<{ payload: Record<string, unknown>; ruleVersionIds: string[] | null; happenedAt: Date | null; receivedAt: Date }>(
    `SELECT payload, running_rule_version_ids AS "ruleVersionIds", happened_at AS "happenedAt", received_at AS "receivedAt"
       FROM source_events WHERE organization_id = $1 AND project_id = $2 AND id = $3`,
    [tx.scope.organizationId, tx.scope.projectId, sourceEventId])).rows[0];
  if (!event) return null;
  const versions = (await tx.query<{ id: string; ruleId: string; version: number; definition: unknown }>(
    `SELECT id, rule_id AS "ruleId", version, definition FROM rule_versions
      WHERE organization_id = $1 AND project_id = $2 AND id = ANY($3::uuid[]) ORDER BY rule_id, version`,
    [tx.scope.organizationId, tx.scope.projectId, event.ruleVersionIds ?? []])).rows;
  return {
    sourceEventId,
    happenedAt: event.happenedAt ? new Date(event.happenedAt).toISOString() : null,
    receivedAt: new Date(event.receivedAt).toISOString(),
    results: versions.map((version) => {
      try {
        const result = evaluateRuleDefinition(version.definition, event.payload);
        return { ruleId: version.ruleId, ruleVersion: version.version, outcome: result.outcome, reason: result.reason };
      } catch {
        return { ruleId: version.ruleId, ruleVersion: version.version, outcome: "UNKNOWN" as const, reason: "规则无法执行。" };
      }
    }),
  };
}
