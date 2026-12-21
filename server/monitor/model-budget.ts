// PA-12 (line B2): approved rules decide first; the model is asked only when they cannot.
// Model work runs in its own job loop so a slow model never holds up due checks or notices.
import { randomUUID } from "node:crypto";
import { evaluateRuleDefinition } from "./rule-evaluator.ts";
import { appendAudit, listRules } from "./store/repositories.ts";
import type { StoredJob, StoreTransaction } from "./store/types.ts";
import type { MonitorDatabase } from "./store/database.ts";
import type { StoreScope } from "./store/types.ts";
import { settingNumber } from "./settings.ts";

/** A source event the rules could not decide, waiting for the model loop. */
export const SOURCE_EVENT_MODEL = "source.event.model";
/** Every job kind that may call the model. The monitoring loop never claims these. */
export const MODEL_JOB_KINDS = [
  SOURCE_EVENT_MODEL, "source.event.bot_submit", "source.event.inspect", "request.trial", "request.trial.inspect",
] as const;

const SENSITIVE = /(?:password|passwd|secret|token|credential|authorization|cookie|private[_-]?key|api[_-]?key|access[_-]?key|refresh[_-]?key|session[_-]?id)/i;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function fields(definition: Record<string, unknown>): string[] {
  const checks = Array.isArray(definition.checks) ? definition.checks.map(record) : [];
  return checks.flatMap((check) => Array.isArray(check.allOf)
    ? check.allOf.map((p) => String(record(p).field ?? "")) : [String(check.field ?? "")]);
}

/**
 * Read only. Returns why the model is needed for this source event, or [] when the
 * running approved rules decide it (PASS or RISK) on their own. A rule that touches a
 * protected field is never sent to the model, so it never counts as a reason.
 */
export async function sourceEventModelReasons(tx: StoreTransaction, job: StoredJob): Promise<string[]> {
  return (await sourceEventModelSplit(tx, job)).reasons;
}

export interface ModelSplit {
  reasons: string[];
  /** Rule versions only the model can decide. Every other running rule is decided by rule now. */
  modelRuleVersionIds: string[];
}

/**
 * Line E (R4 review P2-1): which rules of this event need the model. Rules that
 * decide on their own keep their result; only the rest goes to the model, so a
 * model UNKNOWN can never replace a rule's RISK.
 */
export async function sourceEventModelSplit(tx: StoreTransaction, job: StoredJob): Promise<ModelSplit> {
  const payload = record(job.payload);
  const source = (await tx.query<{ sourceId: string; payload: Record<string, unknown>; ruleVersions: string[] | null }>(
    `SELECT source_id AS "sourceId", payload, running_rule_version_ids AS "ruleVersions" FROM source_events
      WHERE organization_id=$1 AND project_id=$2 AND id=$3`,
    [tx.scope.organizationId, tx.scope.projectId, String(payload.sourceEventId ?? "")],
  )).rows[0];
  if (!source) return { reasons: [], modelRuleVersionIds: [] };
  const objectType = String(payload.objectType ?? "");
  const reasons: string[] = [];
  const modelRuleVersionIds: string[] = [];
  for (const config of await listRules(tx, { activeCapability: { capabilityId: source.sourceId, objectType } })) {
    const version = (Array.isArray(config.versions) ? config.versions : []).map(record).find((item) =>
      Number(item.version) === Number(config.runningVersion) && item.status === "APPROVED");
    if (!version || (Array.isArray(source.ruleVersions) && !source.ruleVersions.includes(String(version.id)))) continue;
    const definition = record(version.definition);
    if (definition.capabilityId !== source.sourceId || definition.objectType !== objectType) continue;
    if (fields(definition).some((field) => SENSITIVE.test(field))) continue;
    try {
      const result = evaluateRuleDefinition(definition, record(source.payload));
      if (result.outcome !== "UNKNOWN") continue;
      const missing = Object.entries(result.fields).filter(([,field])=>field.missing).map(([field])=>field);
      reasons.push(`规则「${config.name}」v${version.version} 无法判定：${result.reason}${missing.length ? "本次记录缺少 "+missing.join("、") : ""}`.slice(0,500));
    } catch {
      reasons.push(`规则 v${version.version} 超出确定性判定范围。`);
    }
    modelRuleVersionIds.push(String(version.id));
  }
  return { reasons, modelRuleVersionIds };
}

/**
 * Line E (R4 review P2-2): model calls allowed per calendar day (database time
 * zone) for this project. Include weekly reservations before the model request.
 * MONITOR_MODEL_DAILY_LIMIT, default 200; 0 sends nothing to the model.
 */
export function modelDailyLimit(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.MONITOR_MODEL_DAILY_LIMIT;
  if (raw === undefined || raw === "") return 200;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("MONITOR_MODEL_DAILY_LIMIT must be a non-negative integer");
  return value;
}

export async function modelBudgetLeft(tx: StoreTransaction, given?: number): Promise<{ used: number; limit: number; left: number }> {
  // D8: the member's own limit (monitor_settings model.daily_limit), within MONITOR_MODEL_DAILY_MAX; the env is its default.
  const limit = given ?? await settingNumber(tx, "model.daily_limit");
  const used = Number((await tx.query<{ n: number }>(
    `SELECT count(*)::int + (SELECT count(*)::int FROM audit_log
        WHERE organization_id=$1 AND project_id=$2 AND action IN ('growth.model.request','github.digest.model')
          AND occurred_at >= date_trunc('day', clock_timestamp())) AS n FROM monitor_model_calls
      WHERE organization_id=$1 AND project_id=$2 AND created_at >= date_trunc('day', clock_timestamp())`,
    [tx.scope.organizationId, tx.scope.projectId],
  )).rows[0]?.n ?? 0);
  return { used, limit, left: Math.max(0, limit - used) };
}

/**
 * R6 P1-10: the task side's own daily cap. Every main-Bot plan exchange and
 * every sub-Bot run (trial, sample, task attempt) started today by this member
 * counts once. MONITOR_TASK_DAILY_LIMIT, default 300; 0 starts none.
 */
export function taskDailyLimit(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.MONITOR_TASK_DAILY_LIMIT;
  if (raw === undefined || raw === "") return 300;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("MONITOR_TASK_DAILY_LIMIT must be a non-negative integer");
  return value;
}

export async function taskBudgetLeft(tx: StoreTransaction, given?: number): Promise<{ used: number; limit: number; left: number }> {
  // D8: the member's own limit (task.daily_limit), within MONITOR_TASK_DAILY_MAX; the env is its default.
  const limit = given ?? await settingNumber(tx, "task.daily_limit");
  const keys = [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId];
  const used = Number((await tx.query<{ n: number }>(`SELECT
      (SELECT count(*) FROM monitor_task_plans WHERE organization_id=$1 AND project_id=$2 AND user_id=$3
         AND created_at >= date_trunc('day', clock_timestamp()))::int
    + (SELECT coalesce(sum(COALESCE((routing->>'inspections')::int,CASE WHEN routing->>'rechecked'='true' THEN 2 ELSE 1 END)),0) FROM monitor_chat_turns WHERE organization_id=$1 AND project_id=$2 AND user_id=$3
         AND routing IS NOT NULL AND created_at >= date_trunc('day', clock_timestamp()))::int
    + (SELECT count(*) FROM audit_log WHERE organization_id=$1 AND project_id=$2 AND user_id=$3
         AND action='brief.model' AND occurred_at >= date_trunc('day', clock_timestamp()))::int
    + (SELECT count(*) FROM monitor_managed_bot_runs WHERE organization_id=$1 AND project_id=$2 AND user_id=$3
         AND started_at >= date_trunc('day', clock_timestamp()))::int AS n`, keys)).rows[0]?.n ?? 0);
  return { used, limit, left: Math.max(0, limit - used) };
}
export const taskBudgetNote = (b: { used: number; limit: number }) =>
  `今天主 Bot 和子 Bot 已调用 ${b.used} 次，到了每日上限 ${b.limit}（「设置」里的「一天最多开任务」），明天自动继续`;

/** Over the daily limit: audited once per day; the event is left to a person by rule (UNKNOWN 待确认). */
export async function reportModelBudgetExceeded(tx: StoreTransaction, budget: { used: number; limit: number }, sourceEventId: string): Promise<void> {
  const day = (await tx.query<{ day: string }>("SELECT to_char(clock_timestamp(), 'YYYY-MM-DD') AS day")).rows[0]!.day;
  const seen = await tx.query(
    `SELECT 1 FROM audit_log WHERE organization_id=$1 AND project_id=$2 AND action='model.budget.exceeded' AND object_id=$3 LIMIT 1`,
    [tx.scope.organizationId, tx.scope.projectId, day],
  );
  if (seen.rowCount) return;
  await appendAudit(tx, {
    action: "model.budget.exceeded", objectType: "model_budget", objectId: day, outcome: "DENIED",
    details: { used: budget.used, limit: budget.limit, firstSourceEventId: sourceEventId },
  });
}

export function modelBudgetNote(budget: { used: number; limit: number }): string {
  return `今日模型调用已达上限（${budget.used}/${budget.limit} 次），这条等你决定。`;
}

/**
 * Hand the same job (same operation, same payload) to the model loop. The lease check
 * keeps a job that was taken over elsewhere from being moved twice.
 */
export async function deferToModel(tx: StoreTransaction, job: StoredJob, reasons: string[],
  merged: { ruleResults?: unknown[] } = {}): Promise<boolean> {
  const moved = await tx.query(
    `UPDATE jobs SET kind=$5, status='QUEUED', available_at=now(), lease_owner=NULL, lease_token=NULL, lease_until=NULL,
            payload = payload || jsonb_build_object('modelReasons', $6::jsonb, 'ruleResults', $7::jsonb), version=version+1, updated_at=now()
      WHERE organization_id=$1 AND project_id=$2 AND id=$3 AND lease_token=$4 AND status='RUNNING' AND lease_until > now()`,
    [tx.scope.organizationId, tx.scope.projectId, job.id, job.lease_token, SOURCE_EVENT_MODEL, JSON.stringify(reasons),
      JSON.stringify(merged.ruleResults ?? [])],
  );
  if (!moved.rowCount) return false;
  await appendAudit(tx, {
    action: "event.model.requested", objectType: "source_event", objectId: String(record(job.payload).sourceEventId ?? ""),
    outcome: "SUCCEEDED", details: { reasons, ruleDecided: (merged.ruleResults ?? []).length },
  });
  return true;
}

export interface ModelCall {
  purpose: "source.event.judgment" | "request.config_draft";
  reason: string;
  operationId?: string | null;
  sourceEventId?: string | null;
  promptChars: number;
  replyChars?: number | null;
  outcome: string;
  limits: Record<string, unknown>;
}

const OUTCOMES: Record<string, string> = {
  completed: "COMPLETED", working: "WORKING", needs_approval: "NEEDS_APPROVAL", rate_limited: "RATE_LIMITED", failed: "FAILED",
};

/** One row per model call, written after the call returns so a lost reply still leaves a record. */
export async function recordModelCall(database: MonitorDatabase, scope: StoreScope, call: ModelCall): Promise<void> {
  const uuid = (value: unknown) => typeof value === "string" && /^[0-9a-f-]{36}$/i.test(value) ? value : null;
  // A failed write must not fail the job: a retried job would call the model again.
  await database.transaction(scope, (tx) => tx.query(
    `INSERT INTO monitor_model_calls (id, organization_id, project_id, purpose, reason, operation_id, source_event_id,
       prompt_chars, reply_chars, outcome, limits)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb)`,
    [randomUUID(), scope.organizationId, scope.projectId, call.purpose, (call.reason || "未记录原因").slice(0, 500),
      uuid(call.operationId), uuid(call.sourceEventId), Math.max(0, Math.trunc(call.promptChars)),
      call.replyChars == null ? null : Math.max(0, Math.trunc(call.replyChars)),
      OUTCOMES[call.outcome] ?? "UNKNOWN", JSON.stringify(call.limits)],
  )).catch(() => { process.stderr.write("model call record failed\n"); });
}

/** Why this model job runs: the reasons saved at deferral, or the follow-up round it continues. */
export function modelCallReason(job: StoredJob): string {
  const payload = record(job.payload);
  const reasons = Array.isArray(payload.modelReasons) ? payload.modelReasons.map(String) : [];
  if (reasons.length) return reasons.join("；");
  if (job.kind === "source.event.bot_submit") return `续问：第 ${Number(payload.dataRound ?? 0)} 轮补充数据或重新提交。`;
  return "规则无法判定，转交模型研判。";
}
