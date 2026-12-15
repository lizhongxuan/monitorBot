// PA-12 (line B2): approved rules decide first; the model is asked only when they cannot.
// Model work runs in its own job loop so a slow model never holds up due checks or notices.
import { randomUUID } from "node:crypto";
import { evaluateRuleDefinition } from "./rule-evaluator.ts";
import { appendAudit, listRules } from "./store/repositories.ts";
import type { StoredJob, StoreTransaction } from "./store/types.ts";
import type { MonitorDatabase } from "./store/database.ts";
import type { StoreScope } from "./store/types.ts";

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
  const payload = record(job.payload);
  const source = (await tx.query<{ sourceId: string; payload: Record<string, unknown>; ruleVersions: string[] | null }>(
    `SELECT source_id AS "sourceId", payload, running_rule_version_ids AS "ruleVersions" FROM source_events
      WHERE organization_id=$1 AND project_id=$2 AND id=$3`,
    [tx.scope.organizationId, tx.scope.projectId, String(payload.sourceEventId ?? "")],
  )).rows[0];
  if (!source) return [];
  const objectType = String(payload.objectType ?? "");
  const reasons: string[] = [];
  for (const config of await listRules(tx, { activeCapability: { capabilityId: source.sourceId, objectType } })) {
    const version = (Array.isArray(config.versions) ? config.versions : []).map(record).find((item) =>
      Number(item.version) === Number(config.runningVersion) && item.status === "APPROVED");
    if (!version || (Array.isArray(source.ruleVersions) && !source.ruleVersions.includes(String(version.id)))) continue;
    const definition = record(version.definition);
    if (definition.capabilityId !== source.sourceId || definition.objectType !== objectType) continue;
    if (fields(definition).some((field) => SENSITIVE.test(field))) continue;
    try {
      const result = evaluateRuleDefinition(definition, record(source.payload));
      if (result.outcome === "UNKNOWN") reasons.push(`规则 v${version.version} 无法判定：${result.reason}`.slice(0, 500));
    } catch {
      reasons.push(`规则 v${version.version} 超出确定性判定范围。`);
    }
  }
  return reasons;
}

/**
 * Hand the same job (same operation, same payload) to the model loop. The lease check
 * keeps a job that was taken over elsewhere from being moved twice.
 */
export async function deferToModel(tx: StoreTransaction, job: StoredJob, reasons: string[]): Promise<boolean> {
  const moved = await tx.query(
    `UPDATE jobs SET kind=$5, status='QUEUED', available_at=now(), lease_owner=NULL, lease_token=NULL, lease_until=NULL,
            payload = payload || jsonb_build_object('modelReasons', $6::jsonb), version=version+1, updated_at=now()
      WHERE organization_id=$1 AND project_id=$2 AND id=$3 AND lease_token=$4 AND status='RUNNING' AND lease_until > now()`,
    [tx.scope.organizationId, tx.scope.projectId, job.id, job.lease_token, SOURCE_EVENT_MODEL, JSON.stringify(reasons)],
  );
  if (!moved.rowCount) return false;
  await appendAudit(tx, {
    action: "event.model.requested", objectType: "source_event", objectId: String(record(job.payload).sourceEventId ?? ""),
    outcome: "SUCCEEDED", details: { reasons },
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
