import { randomUUID } from "node:crypto";

import { matchingRequestCapabilities } from "./request-analysis.ts";
import { sourceDelivery, storedSourceProfile, type DeliveryMode } from "./source-profile.ts";
import { scheduleCollectorPoll } from "./collector-coverage.ts";
import { linkTaskMonitor } from "./local-reminders.ts";
import { appendAudit, getMonitorRequest, listCapabilities, setRuleAction } from "./store/repositories.ts";
import type { StoreTransaction } from "./store/types.ts";

// PA-10: choose subscribe or poll for one monitor request. Fixed rules over the
// source profile and the request; never a model call.

export type StrategyMode = Exclude<DeliveryMode, "UNAVAILABLE">;

export interface StrategyInput {
  delivery: ReturnType<typeof sourceDelivery>;
  sourceProfile: unknown;
  freshnessSeconds: number | null;
  desiredLatencySeconds: number | null;
  preferredMode?: StrategyMode;
  cadenceSeconds?: number;
  reusedCollector?: { collectorId: string; cadenceSeconds: number } | null;
}

export interface StrategyPlan {
  mode: StrategyMode;
  cadenceSeconds: number | null;
  expectedLatencySeconds: number;
  pollsPerDay: number;
  modelCallsPerDay: number;
  reason: string;
  /** Requested settings that could not be met, in user words. */
  notes: string[];
}

const PUSH_LATENCY_SECONDS = 5;
const DEFAULT_CADENCE_SECONDS = 300;

/** "5 分钟", "30秒", "1 小时", "2h" -> seconds. Anything else is not a latency. */
export function parseLatencySeconds(text: unknown): number | null {
  if (typeof text !== "string") return null;
  const match = text.trim().match(/^(\d{1,6})\s*(秒|s|sec|分钟|分|min|m|小时|h|hour)?$/i);
  if (!match) return null;
  const value = Number(match[1]);
  const unit = (match[2] ?? "秒").toLowerCase();
  const seconds = /^(分钟|分|min|m)$/.test(unit) ? value * 60 : /^(小时|h|hour)$/.test(unit) ? value * 3600 : value;
  return seconds > 0 ? seconds : null;
}

function clampCadence(seconds: number): number {
  return Math.max(10, Math.min(86_400, Math.round(seconds)));
}

export function chooseStrategy(input: StrategyInput): { ok: true; plan: StrategyPlan } | { ok: false; reason: string } {
  if (input.delivery.mode === "UNAVAILABLE") return { ok: false, reason: `来源${input.delivery.label}：${input.delivery.reason}` };
  const profile = storedSourceProfile(input.sourceProfile);
  const notes: string[] = [];
  const canPush = input.delivery.mode === "SUBSCRIBE";
  const canPoll = input.delivery.mode === "POLL" || Boolean(profile?.incrementalQuery && input.delivery.backfill);
  let mode: StrategyMode = input.delivery.mode;
  if (input.preferredMode === "SUBSCRIBE" && !canPush) notes.push("来源不能可靠推送，无法按订阅接收，改为轮询。");
  else if (input.preferredMode === "POLL" && !canPoll) notes.push("来源不能查询，无法轮询，改为订阅推送。");
  else if (input.preferredMode) mode = input.preferredMode;

  if (mode === "SUBSCRIBE") {
    if (input.cadenceSeconds !== undefined) notes.push("订阅模式不轮询，已忽略轮询间隔。");
    return {
      ok: true,
      plan: {
        mode, cadenceSeconds: null, expectedLatencySeconds: PUSH_LATENCY_SECONDS, pollsPerDay: 0, modelCallsPerDay: 0, notes,
        reason: `${input.delivery.reason}选择订阅：新数据到达即按规则判断，约 ${PUSH_LATENCY_SECONDS} 秒内处理，不产生轮询。按固定规则判断，不调用模型。`,
      },
    };
  }

  if (input.reusedCollector) {
    const cadence = clampCadence(input.reusedCollector.cadenceSeconds);
    if (input.cadenceSeconds !== undefined && input.cadenceSeconds !== cadence) {
      notes.push(`复用的采集器按 ${cadence} 秒轮询，未改为 ${input.cadenceSeconds} 秒，以免影响共用它的监控。`);
    }
    return {
      ok: true,
      plan: {
        mode, cadenceSeconds: cadence, expectedLatencySeconds: cadence, pollsPerDay: 0, modelCallsPerDay: 0, notes,
        reason: `复用已运行的采集器，每 ${cadence} 秒读取一次，不新增轮询。按固定规则判断，不调用模型。`,
      },
    };
  }

  const wanted = input.cadenceSeconds ?? input.desiredLatencySeconds
    ?? (input.freshnessSeconds ? Math.floor(input.freshnessSeconds / 2) : DEFAULT_CADENCE_SECONDS);
  let cadence = clampCadence(wanted);
  if (cadence !== wanted) notes.push(`轮询间隔只能在 10 秒到 1 天之间，已改为 ${cadence} 秒。`);
  if (profile?.rateLimitPerHour) {
    const floor = clampCadence(Math.ceil(3600 / profile.rateLimitPerHour));
    if (cadence < floor) {
      notes.push(`来源每小时最多 ${profile.rateLimitPerHour} 次请求，轮询间隔放宽到 ${floor} 秒。`);
      cadence = floor;
    }
  }
  if (input.desiredLatencySeconds !== null && cadence > input.desiredLatencySeconds) {
    notes.push(`期望 ${input.desiredLatencySeconds} 秒内发现，当前最快 ${cadence} 秒。`);
  }
  const pollsPerDay = Math.ceil(86_400 / cadence);
  return {
    ok: true,
    plan: {
      mode, cadenceSeconds: cadence, expectedLatencySeconds: cadence, pollsPerDay, modelCallsPerDay: 0, notes,
      reason: `${input.delivery.reason}每 ${cadence} 秒读取一次，最多约 ${cadence} 秒发现变化，每天约 ${pollsPerDay} 次读取。按固定规则判断，不调用模型。`,
    },
  };
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export interface StrategyProposal {
  requestId: string;
  /** Key conditions still missing. Only these are asked; nothing else. */
  missing: string[];
  capability: { id: string; name: string; delivery: ReturnType<typeof sourceDelivery> } | null;
  collectorId: string | null;
  ruleId: string | null;
  reused: boolean;
  plan: StrategyPlan | null;
  reason: string;
}

/** The request's own draft collector, made by prepareRequest; or an active collector to reuse. */
async function boundConfiguration(tx: StoreTransaction, request: Record<string, unknown>, capabilityId: string) {
  const requestId = String(request.id);
  const groupId = typeof request.groupKey === "string" ? request.groupKey : requestId;
  const own = await tx.query<{ id: string; cadenceSeconds: number | null }>(
    `SELECT c.id, v.cadence_seconds AS "cadenceSeconds" FROM collectors c
       JOIN collector_versions v ON v.organization_id = c.organization_id AND v.project_id = c.project_id
        AND v.collector_id = c.id AND v.version = c.current_version
      WHERE c.organization_id = $1 AND c.project_id = $2
        AND v.definition->'requestIds' ? $3 AND v.definition->>'capabilityId' = $4
      ORDER BY c.created_at LIMIT 1`,
    [tx.scope.organizationId, tx.scope.projectId, requestId, capabilityId],
  );
  const shared = await tx.query<{ id: string; cadenceSeconds: number | null }>(
    `SELECT c.id, v.cadence_seconds AS "cadenceSeconds" FROM collectors c
       JOIN collector_versions v ON v.organization_id = c.organization_id AND v.project_id = c.project_id
        AND v.collector_id = c.id AND v.version = c.running_version
      WHERE c.organization_id = $1 AND c.project_id = $2 AND c.status = 'ACTIVE'
        AND v.review_status = 'APPROVED' AND v.definition->>'capabilityId' = $3
        AND v.definition->>'objectType' = $4
        AND NOT (COALESCE(v.definition->'requestIds', '[]'::jsonb) ? $5)
      ORDER BY c.updated_at DESC, c.id LIMIT 1`,
    [tx.scope.organizationId, tx.scope.projectId, capabilityId, String(request.objectType ?? ""), requestId],
  );
  const rule = await tx.query<{ id: string }>(
    `SELECT id FROM rules WHERE organization_id = $1 AND project_id = $2 AND summary = $3 ORDER BY created_at LIMIT 1`,
    [tx.scope.organizationId, tx.scope.projectId, `request-group:${groupId}`],
  );
  return { own: own.rows[0] ?? null, shared: shared.rows[0] ?? null, ruleId: rule.rows[0]?.id ?? null };
}

export async function proposeStrategy(tx: StoreTransaction, requestId: string, choice: { mode?: StrategyMode; cadenceSeconds?: number } = {}): Promise<StrategyProposal | null> {
  const request = await getMonitorRequest(tx, requestId);
  if (!request) return null;
  const missing: string[] = [];
  if (typeof request.objectType !== "string" || !request.objectType.trim()) missing.push("监控对象");
  if (!Object.keys(record(request.scope)).length) missing.push("监控范围");
  const empty = (reason: string): StrategyProposal => ({ requestId, missing, capability: null, collectorId: null, ruleId: null, reused: false, plan: null, reason });
  if (missing.length) return empty(`还缺少${missing.join("和")}，补齐后才能选择来源。`);
  const capabilities = await listCapabilities(tx, { objectType: String(request.objectType), scope: record(request.scope) });
  const candidates = matchingRequestCapabilities(capabilities, request)
    .map((capability) => ({ capability, delivery: sourceDelivery(capability) }));
  // Prefer a usable source; among usable ones prefer reliable push.
  const rank = (mode: DeliveryMode) => mode === "SUBSCRIBE" ? 0 : mode === "POLL" ? 1 : 2;
  candidates.sort((a, b) => rank(a.delivery.mode) - rank(b.delivery.mode));
  const best = candidates[0];
  if (!best) {
    const disabled = capabilities.find((capability) => capability.status !== "ACTIVE");
    return empty(disabled ? `匹配的来源「${String(disabled.name)}」未启用。` : "能力目录里没有与对象和范围匹配的来源。");
  }
  const capabilityId = String(best.capability.id);
  const capability = { id: capabilityId, name: String(best.capability.name), delivery: best.delivery };
  const bound = await boundConfiguration(tx, request, capabilityId);
  const reuse = best.delivery.mode === "POLL" && choice.mode !== "SUBSCRIBE" && bound.shared
    ? { collectorId: bound.shared.id, cadenceSeconds: bound.shared.cadenceSeconds ?? 60 } : null;
  const chosen = chooseStrategy({
    delivery: best.delivery,
    sourceProfile: best.capability.sourceProfile,
    freshnessSeconds: typeof best.capability.freshnessSeconds === "number" ? best.capability.freshnessSeconds : null,
    desiredLatencySeconds: parseLatencySeconds(request.desiredLatency),
    ...(choice.mode ? { preferredMode: choice.mode } : {}),
    ...(choice.cadenceSeconds !== undefined ? { cadenceSeconds: choice.cadenceSeconds } : {}),
    reusedCollector: reuse,
  });
  if (!chosen.ok) return { ...empty(chosen.reason), capability };
  const collectorId = chosen.plan.mode === "SUBSCRIBE" ? null : reuse?.collectorId ?? bound.own?.id ?? null;
  return { requestId, missing, capability, collectorId, ruleId: bound.ruleId, reused: Boolean(reuse), plan: chosen.plan, reason: chosen.plan.reason };
}

const STRATEGY_COLUMNS = `id, request_id AS "requestId", capability_id AS "capabilityId", collector_id AS "collectorId",
  rule_id AS "ruleId", reused_collector AS "reusedCollector", mode, chosen_by AS "chosenBy",
  cadence_seconds AS "cadenceSeconds", expected_latency_seconds AS "expectedLatencySeconds",
  polls_per_day AS "pollsPerDay", model_calls_per_day AS "modelCallsPerDay", reason, notes, status,
  version, updated_by AS "updatedBy", created_at AS "createdAt", updated_at AS "updatedAt"`;

export async function getStrategy(tx: StoreTransaction, requestId: string, lock = false): Promise<Record<string, unknown> | null> {
  const result = await tx.query(
    `SELECT ${STRATEGY_COLUMNS} FROM monitor_strategies
      WHERE organization_id = $1 AND project_id = $2 AND request_id = $3 ${lock ? "FOR UPDATE" : ""}`,
    [tx.scope.organizationId, tx.scope.projectId, requestId],
  );
  return result.rows[0] ?? null;
}

export type SaveStrategyResult =
  | { kind: "saved"; strategy: Record<string, unknown>; unchanged: boolean }
  | { kind: "not_found" } | { kind: "conflict" } | { kind: "cancelled" }
  | { kind: "unavailable"; proposal: StrategyProposal };

/**
 * Save the chosen plan. An unchanged choice keeps the stored version, so a
 * repeated or restarted request never asks again. A user choice survives later
 * automatic proposals.
 */
export async function saveStrategy(tx: StoreTransaction, requestId: string, input: {
  expectedVersion?: number; mode?: StrategyMode; cadenceSeconds?: number;
}): Promise<SaveStrategyResult> {
  const current = await getStrategy(tx, requestId, true);
  if (current && input.expectedVersion !== undefined && Number(current.version) !== input.expectedVersion) return { kind: "conflict" };
  if (current?.status === "CANCELLED") return { kind: "cancelled" };
  const keepUser = current?.chosenBy === "USER" && input.mode === undefined && input.cadenceSeconds === undefined;
  const choice = keepUser
    ? { mode: current.mode as StrategyMode, ...(current.cadenceSeconds != null && !current.reusedCollector ? { cadenceSeconds: Number(current.cadenceSeconds) } : {}) }
    : { ...(input.mode ? { mode: input.mode } : {}), ...(input.cadenceSeconds !== undefined ? { cadenceSeconds: input.cadenceSeconds } : {}) };
  const proposal = await proposeStrategy(tx, requestId, choice);
  if (!proposal) return { kind: "not_found" };
  if (!proposal.plan || !proposal.capability) return { kind: "unavailable", proposal };
  const plan = proposal.plan;
  const chosenBy = keepUser || input.mode !== undefined || input.cadenceSeconds !== undefined ? "USER" : "AUTO";
  const values = [proposal.capability.id, proposal.collectorId, proposal.ruleId, proposal.reused, plan.mode, chosenBy,
    plan.cadenceSeconds, plan.expectedLatencySeconds, plan.pollsPerDay, plan.modelCallsPerDay, plan.reason, JSON.stringify(plan.notes)];
  if (current) {
    const same = [current.capabilityId, current.collectorId, current.ruleId, current.reusedCollector, current.mode, current.chosenBy,
      current.cadenceSeconds, current.expectedLatencySeconds, current.pollsPerDay, current.modelCallsPerDay, current.reason,
      JSON.stringify(current.notes)].every((value, index) => (value ?? null) === (values[index] ?? null));
    if (same) {
      await linkRequestTask(tx, requestId, proposal.ruleId);
      return { kind: "saved", strategy: current, unchanged: true };
    }
    const updated = await tx.query(
      `UPDATE monitor_strategies SET capability_id = $4, collector_id = $5, rule_id = $6, reused_collector = $7, mode = $8,
           chosen_by = $9, cadence_seconds = $10, expected_latency_seconds = $11, polls_per_day = $12,
           model_calls_per_day = $13, reason = $14, notes = $15::jsonb, version = version + 1,
           updated_by = $16, updated_at = now()
        WHERE organization_id = $1 AND project_id = $2 AND request_id = $3
        RETURNING ${STRATEGY_COLUMNS}`,
      [tx.scope.organizationId, tx.scope.projectId, requestId, ...values, tx.scope.userId],
    );
    await linkRequestTask(tx, requestId, proposal.ruleId);
    return { kind: "saved", strategy: updated.rows[0]!, unchanged: false };
  }
  const inserted = await tx.query(
    `INSERT INTO monitor_strategies
       (id, organization_id, project_id, request_id, capability_id, collector_id, rule_id, reused_collector, mode,
        chosen_by, cadence_seconds, expected_latency_seconds, polls_per_day, model_calls_per_day, reason, notes,
        created_by, updated_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16::jsonb, $17, $17)
     RETURNING ${STRATEGY_COLUMNS}`,
    [randomUUID(), tx.scope.organizationId, tx.scope.projectId, requestId, ...values, tx.scope.userId],
  );
  await linkRequestTask(tx, requestId, proposal.ruleId);
  return { kind: "saved", strategy: inserted.rows[0]!, unchanged: false };
}

/**
 * Line E: a request made for a task links its rule to that task, in the same
 * transaction that writes the strategy's rule_id. A rule already linked to
 * another task keeps the first task (one rule, one task: 037's key); the
 * conflict is audited. Only the task's owner links; others leave it as is.
 */
export async function linkRequestTask(tx: StoreTransaction, requestId: string, ruleId: string | null):
  Promise<"none" | "already" | "linked" | "conflict" | "task_missing" | "rule_missing"> {
  if (!ruleId) return "none";
  const request = (await tx.query<{ taskId: string | null }>(
    `SELECT task_id AS "taskId" FROM monitor_requests WHERE organization_id = $1 AND project_id = $2 AND id = $3`,
    [tx.scope.organizationId, tx.scope.projectId, requestId],
  )).rows[0];
  if (!request?.taskId) return "none";
  const linked = (await tx.query<{ taskId: string }>(
    `SELECT task_id AS "taskId" FROM monitor_task_monitors WHERE organization_id = $1 AND project_id = $2 AND rule_id = $3`,
    [tx.scope.organizationId, tx.scope.projectId, ruleId],
  )).rows[0];
  if (linked?.taskId === request.taskId) return "already";
  const result = await linkTaskMonitor(tx, request.taskId, ruleId);
  if (result === "conflict") {
    await appendAudit(tx, {
      action: "task_monitor.link.conflict", objectType: "rule", objectId: ruleId, outcome: "FAILED",
      details: { requestId, taskId: request.taskId, keptTaskId: linked?.taskId ?? null },
    });
  }
  return result;
}

export type StrategyAction = "pause" | "resume" | "cancel";

/**
 * Pause and cancel stop the request's rule and, when no other request still
 * wants the collector, its polling. Resume restarts only what pause stopped.
 */
export async function changeStrategy(tx: StoreTransaction, requestId: string, input: { expectedVersion: number; action: StrategyAction }):
  Promise<{ kind: "ok"; strategy: Record<string, unknown> } | { kind: "not_found" } | { kind: "conflict"; reason: string }> {
  const current = await getStrategy(tx, requestId, true);
  if (!current) return { kind: "not_found" };
  if (Number(current.version) !== input.expectedVersion) return { kind: "conflict", reason: "策略已更新，请刷新后重试。" };
  if (current.status === "CANCELLED") return { kind: "conflict", reason: "监控已取消，不能再操作。" };
  const target = input.action === "resume" ? "ACTIVE" : input.action === "pause" ? "PAUSED" : "CANCELLED";
  if (current.status === target) return { kind: "ok", strategy: current };
  if (input.action === "resume" && current.status !== "PAUSED") return { kind: "conflict", reason: "监控没有暂停。" };
  let pausedRule = false;
  const ruleId = typeof current.ruleId === "string" ? current.ruleId : null;
  const rule = ruleId ? (await tx.query<{ status: string; currentVersion: number; runningVersion: number | null; runningCollectorVersionId: string | null }>(
    `SELECT status, current_version AS "currentVersion", running_version AS "runningVersion",
            running_collector_version_id AS "runningCollectorVersionId"
       FROM rules WHERE organization_id = $1 AND project_id = $2 AND id = $3 FOR UPDATE`,
    [tx.scope.organizationId, tx.scope.projectId, ruleId],
  )).rows[0] : undefined;
  const stored = await tx.query<{ pausedRule: boolean }>(
    `SELECT paused_rule AS "pausedRule" FROM monitor_strategies WHERE organization_id = $1 AND project_id = $2 AND request_id = $3`,
    [tx.scope.organizationId, tx.scope.projectId, requestId],
  );
  const wePausedRule = stored.rows[0]?.pausedRule ?? false;
  // Retest G1 P2: a rule shared with another request (request-group) that still wants it keeps running when this one
  // pauses; and resuming never reports 已恢复 while the rule stays paused by someone else.
  const othersActive = ruleId ? Number((await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM monitor_strategies
    WHERE organization_id = $1 AND project_id = $2 AND rule_id = $3 AND request_id <> $4 AND status = 'ACTIVE'`,
    [tx.scope.organizationId, tx.scope.projectId, ruleId, requestId])).rows[0]!.n) : 0;
  if (target === "ACTIVE" && !wePausedRule && rule?.status === "PAUSED")
    return { kind: "conflict", reason: "这条监控用的规则被别处暂停了：先在「监控」页恢复那条规则，再恢复这里。" };
  if (target !== "ACTIVE" && rule?.status === "ACTIVE" && othersActive === 0) {
    const paused = await setRuleAction(tx, { ruleId: ruleId!, expectedCurrentVersion: rule.currentVersion, action: "pause" });
    if (!paused) return { kind: "conflict", reason: "规则版本已变化，请刷新后重试。" };
    pausedRule = true;
  } else if (target !== "ACTIVE") pausedRule = wePausedRule;
  if (target === "ACTIVE" && wePausedRule && rule?.status === "PAUSED") {
    // Resume the exact running pair. A newer unreviewed draft blocks resume instead of being started.
    if (rule.runningVersion !== rule.currentVersion) return { kind: "conflict", reason: "规则有未生效的新版本，请先审核后再恢复。" };
    const resumed = await setRuleAction(tx, {
      ruleId: ruleId!, expectedCurrentVersion: rule.currentVersion, action: "activate",
      ...(rule.runningCollectorVersionId ? { collectorVersionId: rule.runningCollectorVersionId } : {}),
    });
    if (!resumed) return { kind: "conflict", reason: "规则未批准或版本已变化，无法恢复。" };
  }
  const updated = await tx.query(
    `UPDATE monitor_strategies SET status = $4, paused_rule = $5, version = version + 1, updated_by = $6, updated_at = now()
      WHERE organization_id = $1 AND project_id = $2 AND request_id = $3
      RETURNING ${STRATEGY_COLUMNS}`,
    [tx.scope.organizationId, tx.scope.projectId, requestId, target, target === "ACTIVE" ? false : pausedRule, tx.scope.userId],
  );
  if (target === "ACTIVE" && typeof current.collectorId === "string") {
    // Paused polls were not rescheduled; start the next one now.
    const running = await tx.query<{ version: number }>(
      `SELECT running_version AS version FROM collectors
        WHERE organization_id = $1 AND project_id = $2 AND id = $3 AND status = 'ACTIVE' AND running_version IS NOT NULL`,
      [tx.scope.organizationId, tx.scope.projectId, current.collectorId],
    );
    const version = running.rows[0]?.version;
    if (version) {
      // Line E: a poll still queued from before the pause is moved up instead of starting a second chain.
      await scheduleCollectorPoll(tx, {
        collectorId: current.collectorId, collectorVersion: version,
        dedupeKey: `collector.poll:${current.collectorId}:${version}:resume:${String(updated.rows[0]!.version)}`,
      });
    }
  }
  return { kind: "ok", strategy: updated.rows[0]! };
}
