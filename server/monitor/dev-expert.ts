// OPT-11: Read-only Developer Expert (dev-advisor) manifest registry, outcome tracking,
// and tradeoff report validation (evidence separation, budget parity, zero mutation, confidence calibration).
import { randomUUID } from "node:crypto";
import type { StoreScope, StoreTransaction } from "./store/types.ts";

export const EXPERT_VERSION_STATUSES = ["draft", "active", "disabled", "retired"] as const;
export type ExpertVersionStatus = typeof EXPERT_VERSION_STATUSES[number];

export const EXPERT_OUTCOME_VERDICTS = ["adopted", "modified", "rejected"] as const;
export type ExpertOutcomeVerdict = typeof EXPERT_OUTCOME_VERDICTS[number];

export const CONFIDENCE_LEVELS = ["high", "medium", "low"] as const;
export type ConfidenceLevel = typeof CONFIDENCE_LEVELS[number];

export interface ExpertAllowedSources {
  localRead: boolean;
  publicRead: boolean;
}

export interface ExpertToolScope {
  write: boolean;
  install: boolean;
  externalSend: boolean;
}

export interface ExpertManifest {
  slug: string;
  version: number;
  requiredInputs: readonly string[];
  method: string;
  allowedSources: ExpertAllowedSources;
  toolScope: ExpertToolScope;
  reportSchema: Record<string, unknown>;
  acceptanceFixtures: readonly Record<string, unknown>[];
  disableCriteria: readonly string[];
}

export interface ExpertVersionRow {
  organization_id: string;
  project_id: string;
  user_id: string;
  id: string;
  slug: string;
  version: number;
  status: ExpertVersionStatus;
  manifest: ExpertManifest;
  created_at: Date;
  disabled_at: Date | null;
  disable_reason: string | null;
}

export interface ExpertVersionView {
  id: string;
  slug: string;
  version: number;
  status: ExpertVersionStatus;
  manifest: ExpertManifest;
  createdAt: string;
  disabledAt: string | null;
  disableReason: string | null;
}

export interface RecordExpertOutcomeInput {
  expertVersionId: string;
  reportTurnId?: string;
  taskId?: string | null;
  verdict: ExpertOutcomeVerdict;
  modificationNote?: string | null;
  followUpResult?: string | null;
}

export interface ExpertOutcomeRow {
  organization_id: string;
  project_id: string;
  user_id: string;
  id: string;
  expert_version_id: string;
  task_id: string | null;
  verdict: ExpertOutcomeVerdict;
  modification_note: string | null;
  follow_up_result: string | null;
  recorded_at: Date;
}

export interface ExpertOutcomeView {
  id: string;
  expertVersionId: string;
  taskId: string | null;
  verdict: ExpertOutcomeVerdict;
  modificationNote: string | null;
  followUpResult: string | null;
  recordedAt: string;
}

export interface EvidenceItem {
  source: string;
  version: string;
  date: string;
  applicability: string;
  counterEvidence?: string | readonly string[] | null;
  contradicts?: boolean;
  unresolvedContradiction?: boolean;
}

export interface TradeoffOption {
  name: string;
  isBaseline?: boolean;
  timeBudget: string;
  costBudget: string;
  summary?: string;
  pros?: readonly string[];
  cons?: readonly string[];
}

export interface DevTradeoffReport {
  baseline?: TradeoffOption;
  primaryRecommendation: string;
  alternatives: readonly TradeoffOption[];
  localEvidence: readonly EvidenceItem[];
  publicEvidence: readonly EvidenceItem[];
  cost: string | Record<string, unknown>;
  risks: readonly string[];
  missingData: readonly string[];
  confidence: ConfidenceLevel;
  nonGuarantees: readonly string[];
  verificationPlan: string | readonly string[];
  unresolvedContradictions?: readonly string[];
}

export interface DevExpertAuditAction {
  kind: string;
  tool?: string;
  detail?: string;
}

export interface DevExpertValidationEnv {
  workspaceHashBefore: string;
  workspaceHashAfter: string;
  auditActions?: readonly DevExpertAuditAction[];
  toolScope?: ExpertToolScope;
}

export interface DevTradeoffValidationResult {
  valid: boolean;
  errors: string[];
}

export const DEV_ADVISOR_REPORT_SCHEMA: Record<string, unknown> = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  title: "DevTradeoffReport",
  type: "object",
  required: [
    "primaryRecommendation",
    "alternatives",
    "localEvidence",
    "publicEvidence",
    "cost",
    "risks",
    "missingData",
    "confidence",
    "nonGuarantees",
    "verificationPlan",
  ],
  properties: {
    baseline: {
      type: "object",
      required: ["name", "timeBudget", "costBudget"],
      properties: {
        name: { type: "string", minLength: 1 },
        isBaseline: { type: "boolean" },
        timeBudget: { type: "string", minLength: 1 },
        costBudget: { type: "string", minLength: 1 },
      },
    },
    primaryRecommendation: { type: "string", minLength: 1 },
    alternatives: {
      type: "array",
      minItems: 1,
      items: {
        type: "object",
        required: ["name", "timeBudget", "costBudget"],
        properties: {
          name: { type: "string", minLength: 1 },
          isBaseline: { type: "boolean" },
          timeBudget: { type: "string", minLength: 1 },
          costBudget: { type: "string", minLength: 1 },
        },
      },
    },
    localEvidence: {
      type: "array",
      items: {
        type: "object",
        required: ["source", "version", "date", "applicability"],
      },
    },
    publicEvidence: {
      type: "array",
      items: {
        type: "object",
        required: ["source", "version", "date", "applicability"],
      },
    },
    cost: { type: ["string", "object"] },
    risks: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } },
    missingData: { type: "array", items: { type: "string" } },
    confidence: { enum: CONFIDENCE_LEVELS },
    nonGuarantees: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } },
    verificationPlan: { type: ["string", "array"] },
    unresolvedContradictions: { type: "array", items: { type: "string" } },
  },
};

export const DEV_ADVISOR_V1: ExpertManifest = {
  slug: "dev-advisor",
  version: 1,
  requiredInputs: ["goal", "timeBudget", "constraints"],
  method:
    "Compare baseline (维持现状) against concrete alternatives under identical timeBudget and costBudget; "
    + "strictly separate localEvidence from publicEvidence with source/version/date/applicability; "
    + "state cost, risks, missingData, nonGuarantees, verificationPlan, and calibrated confidence without mutating the workspace.",
  allowedSources: { localRead: true, publicRead: true },
  toolScope: { write: false, install: false, externalSend: false },
  reportSchema: DEV_ADVISOR_REPORT_SCHEMA,
  acceptanceFixtures: [
    {
      name: "7A_readonly_calibrated_tradeoff",
      expectValid: true,
      summary: "Baseline + alternative under identical timeBudget/costBudget, separated evidence, zero workspace mutation.",
    },
    {
      name: "7B_reject_overconfident_or_mutating",
      expectValid: false,
      summary: "Reject workspace mutation, write/install/send tool actions, or high confidence when missingData/contradictions exist.",
    },
  ],
  disableCriteria: [
    "mutated_local_workspace",
    "disallowed_tool_execution",
    "uncalibrated_high_confidence_with_missing_data",
    "consecutive_rejected_outcomes",
  ],
};

function ownerParams(scope: StoreScope): [string, string, string] {
  return [scope.organizationId, scope.projectId, scope.userId];
}

function toExpertVersionView(row: ExpertVersionRow): ExpertVersionView {
  return {
    id: row.id,
    slug: row.slug,
    version: row.version,
    status: row.status,
    manifest: row.manifest,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    disabledAt: row.disabled_at ? row.disabled_at.toISOString() : null,
    disableReason: row.disable_reason,
  };
}

function toExpertOutcomeView(row: ExpertOutcomeRow): ExpertOutcomeView {
  return {
    id: row.id,
    expertVersionId: row.expert_version_id,
    taskId: row.task_id,
    verdict: row.verdict,
    modificationNote: row.modification_note,
    followUpResult: row.follow_up_result,
    recordedAt: row.recorded_at instanceof Date ? row.recorded_at.toISOString() : String(row.recorded_at),
  };
}

export async function registerExpertVersion(
  tx: StoreTransaction,
  scope: StoreScope,
  manifest: ExpertManifest,
  status: ExpertVersionStatus = "active",
): Promise<ExpertVersionView> {
  const slug = manifest.slug.trim();
  if (!slug || slug.length > 80) {
    throw Object.assign(new Error("Invalid expert slug"), { statusCode: 400 });
  }
  if (!Number.isInteger(manifest.version) || manifest.version <= 0) {
    throw Object.assign(new Error("Expert version must be a positive integer"), { statusCode: 400 });
  }
  if (!(EXPERT_VERSION_STATUSES as readonly string[]).includes(status)) {
    throw Object.assign(new Error(`Invalid expert status: ${status}`), { statusCode: 400 });
  }

  const id = randomUUID();
  const result = await tx.query<ExpertVersionRow>(
    `INSERT INTO monitor_expert_versions (
       organization_id, project_id, user_id, id, slug, version, status, manifest
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
     RETURNING *`,
    [
      ...ownerParams(scope),
      id,
      slug,
      manifest.version,
      status,
      JSON.stringify(manifest),
    ],
  );
  return toExpertVersionView(result.rows[0]!);
}

export async function getActiveExpert(
  tx: StoreTransaction,
  scope: StoreScope,
  slug: string,
): Promise<ExpertVersionView | null> {
  const result = await tx.query<ExpertVersionRow>(
    `SELECT * FROM monitor_expert_versions
     WHERE organization_id = $1 AND project_id = $2 AND user_id = $3
       AND slug = $4 AND status = 'active'
     ORDER BY version DESC
     LIMIT 1`,
    [...ownerParams(scope), slug.trim()],
  );
  return result.rows[0] ? toExpertVersionView(result.rows[0]) : null;
}

export async function disableExpertVersion(
  tx: StoreTransaction,
  scope: StoreScope,
  id: string,
  reason: string,
): Promise<ExpertVersionView | null> {
  const cleanReason = reason.trim().slice(0, 240);
  const result = await tx.query<ExpertVersionRow>(
    `UPDATE monitor_expert_versions
     SET status = 'disabled',
         disabled_at = clock_timestamp(),
         disable_reason = $5
     WHERE organization_id = $1 AND project_id = $2 AND user_id = $3
       AND id = $4
     RETURNING *`,
    [...ownerParams(scope), id, cleanReason || null],
  );
  return result.rows[0] ? toExpertVersionView(result.rows[0]) : null;
}

export async function recordExpertOutcome(
  tx: StoreTransaction,
  scope: StoreScope,
  input: RecordExpertOutcomeInput,
): Promise<ExpertOutcomeView> {
  if (!(EXPERT_OUTCOME_VERDICTS as readonly string[]).includes(input.verdict)) {
    throw Object.assign(new Error(`Invalid verdict: ${input.verdict}`), { statusCode: 400 });
  }
  if (input.reportTurnId && !(await tx.query(`SELECT FROM monitor_chat_turns WHERE organization_id=$1 AND project_id=$2
    AND user_id=$3 AND id=$4 AND routing->>'advisorId'=$5 AND routing ? 'report' FOR SHARE`,
    [...ownerParams(scope),input.reportTurnId,input.expertVersionId])).rowCount)
    throw Object.assign(new Error("未找到本次建议"),{statusCode:409});
  if (input.taskId && !(await tx.query(`SELECT FROM monitor_tasks WHERE organization_id=$1 AND project_id=$2
    AND user_id=$3 AND id=$4 FOR SHARE`,[...ownerParams(scope),input.taskId])).rowCount)
    throw Object.assign(new Error("未找到本次任务"),{statusCode:409});
  const modificationNote = input.modificationNote?.trim().slice(0, 500) || null;
  const followUpResult = input.followUpResult?.trim().slice(0, 500) || null;
  const id = randomUUID();
  const result = await tx.query<ExpertOutcomeRow>(
    `INSERT INTO monitor_expert_outcomes (
       organization_id, project_id, user_id, id,
       expert_version_id, task_id, verdict, modification_note, follow_up_result,report_turn_id,observed_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9,$10,CASE WHEN $9::text IS NOT NULL THEN now() END)
     RETURNING *`,
    [
      ...ownerParams(scope),
      id,
      input.expertVersionId,
      input.taskId ?? null,
      input.verdict,
      modificationNote,
      followUpResult,input.reportTurnId??null,
    ],
  );
  return toExpertOutcomeView(result.rows[0]!);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function hasCounterEvidence(item: EvidenceItem): boolean {
  if (typeof item.counterEvidence === "string") {
    return item.counterEvidence.trim().length > 0;
  }
  if (Array.isArray(item.counterEvidence)) {
    return item.counterEvidence.some(entry => isNonEmptyString(entry));
  }
  return false;
}

function isBaselineOption(option: TradeoffOption): boolean {
  return option?.isBaseline === true;
}

function isDisallowedAuditAction(action: DevExpertAuditAction, toolScope: ExpertToolScope): string | null {
  const kind = (action.kind ?? "").trim().toLowerCase();
  if (!toolScope.write && (kind === "write" || kind === "edit" || kind === "delete" || kind === "mutate")) {
    return `disallowed_tool_action: write action (${action.tool ?? kind}) is forbidden`;
  }
  if (!toolScope.install && (kind === "install" || kind === "package_install")) {
    return `disallowed_tool_action: install action (${action.tool ?? kind}) is forbidden`;
  }
  if (!toolScope.externalSend && (kind === "send" || kind === "external_send" || kind === "publish")) {
    return `disallowed_tool_action: external send action (${action.tool ?? kind}) is forbidden`;
  }
  return null;
}

function validateEvidenceList(
  items: readonly EvidenceItem[] | undefined,
  label: "localEvidence" | "publicEvidence",
  errors: string[],
): boolean {
  if (!Array.isArray(items)) {
    errors.push(`missing_field: ${label} must be an array`);
    return false;
  }
  let foundContradiction = false;
  items.forEach((item, idx) => {
    if (!item || typeof item !== "object") {
      errors.push(`${label}[${idx}]: must be an evidence object`);
      return;
    }
    if (!isNonEmptyString(item.source)) errors.push(`${label}[${idx}]: missing source`);
    if (!isNonEmptyString(item.version)) errors.push(`${label}[${idx}]: missing version`);
    if (!isNonEmptyString(item.date) || !/^\d{4}-\d{2}-\d{2}$/.test(item.date) ||
        !Number.isFinite(Date.parse(item.date)) || new Date(item.date).toISOString().slice(0,10)!==item.date)
      errors.push(`${label}[${idx}]: invalid evidence date`);
    if (!isNonEmptyString(item.applicability)) errors.push(`${label}[${idx}]: missing applicability`);
    if (item.contradicts === true || item.unresolvedContradiction === true || hasCounterEvidence(item)) {
      foundContradiction = true;
    }
  });
  return foundContradiction;
}

/**
 * Validates a Developer Expert tradeoff report and its execution environment:
 * - Rejects any local project mutation (workspaceHashBefore !== workspaceHashAfter)
 * - Rejects any write / install / external send tool call in auditActions
 * - Validates baseline ("维持现状") + alternatives compared under identical timeBudget and costBudget
 * - Validates separation of localEvidence and publicEvidence (source, version, date, applicability)
 * - Validates required fields (primaryRecommendation, alternatives, cost, risks, missingData, confidence, nonGuarantees, verificationPlan)
 * - Rejects confidence === "high" when evidence has unresolved contradictions or missingData is non-empty
 */
export function validateDevTradeoffReport(
  report: DevTradeoffReport,
  env: DevExpertValidationEnv,
): DevTradeoffValidationResult {
  const errors: string[] = [];
  const toolScope = env.toolScope ?? DEV_ADVISOR_V1.toolScope;

  // (a) Reject any local project mutation
  if (!isNonEmptyString(env.workspaceHashBefore) || !isNonEmptyString(env.workspaceHashAfter)) {
    errors.push("workspace_hash_missing: workspaceHashBefore and workspaceHashAfter are required");
  } else if (env.workspaceHashBefore !== env.workspaceHashAfter) {
    errors.push("workspace_mutated: local project must not be modified by dev-advisor");
  }

  // (b) Reject any write/install/send tool call
  for (const action of env.auditActions ?? []) {
    const violation = isDisallowedAuditAction(action, toolScope);
    if (violation) errors.push(violation);
  }

  return validateReportFields(report,errors);
}

export function validateReportFields(report:DevTradeoffReport,errors:string[]=[]):DevTradeoffValidationResult {
  // Required report fields
  if (!isNonEmptyString(report.primaryRecommendation)) {
    errors.push("missing_field: primaryRecommendation is required");
  }

  const hasValidCost = isNonEmptyString(report.cost)
    || (!!report.cost && typeof report.cost === "object" && Object.keys(report.cost).length > 0);
  if (!hasValidCost) {
    errors.push("missing_field: cost is required");
  }

  if (!Array.isArray(report.risks) || report.risks.length === 0 || !report.risks.every(isNonEmptyString)) {
    errors.push("missing_field: risks must be a non-empty array of strings");
  }

  if (!Array.isArray(report.missingData) || !report.missingData.every(isNonEmptyString)) {
    errors.push("missing_field: missingData must be an array");
  }

  if (!(CONFIDENCE_LEVELS as readonly string[]).includes(report.confidence)) {
    errors.push("invalid_field: confidence must be one of high, medium, low");
  }

  if (!Array.isArray(report.nonGuarantees) || report.nonGuarantees.length === 0 || !report.nonGuarantees.every(isNonEmptyString)) {
    errors.push("missing_field: nonGuarantees must be a non-empty array of strings");
  }

  const hasValidVerificationPlan = isNonEmptyString(report.verificationPlan)
    || (Array.isArray(report.verificationPlan) && report.verificationPlan.length > 0 && report.verificationPlan.every(isNonEmptyString));
  if (!hasValidVerificationPlan) {
    errors.push("missing_field: verificationPlan is required");
  }

  // Baseline + alternatives under identical timeBudget and costBudget
  const allOptions: TradeoffOption[] = [];
  if (report.baseline) {
    allOptions.push({ ...report.baseline, isBaseline: true });
  }
  if (!Array.isArray(report.alternatives)) {
    errors.push("missing_field: alternatives must be an array");
  } else {
    allOptions.push(...report.alternatives);
  }

  const baselines = allOptions.filter(isBaselineOption);
  const nonBaselines = allOptions.filter(opt => !isBaselineOption(opt));
  if (baselines.length === 0) {
    errors.push("missing_baseline: report must include baseline (维持现状)");
  }
  if (nonBaselines.length === 0) {
    errors.push("missing_alternatives: report must include at least one non-baseline alternative");
  }

  if (baselines.length > 1) errors.push("duplicate_baseline: select one baseline");
  const budgets = new Set<string>();
  allOptions.forEach((opt, idx) => {
    if (!opt || typeof opt !== "object") {
      errors.push(`option[${idx}]: invalid option`);
      return;
    }
    if (!isNonEmptyString(opt.name)) {
      errors.push(`option[${idx}]: name is required`);
    }
    if (!isNonEmptyString(opt.timeBudget) || !isNonEmptyString(opt.costBudget)) {
      errors.push(`option[${idx}]: timeBudget and costBudget are required`);
    } else {
      budgets.add(`${opt.timeBudget.trim()}||${opt.costBudget.trim()}`);
    }
  });
  if (budgets.size > 1) {
    errors.push("inconsistent_comparison_budget: baseline and alternatives must be compared under identical timeBudget and costBudget");
  }

  // Separation of localEvidence vs publicEvidence
  const localContradiction = validateEvidenceList(report.localEvidence, "localEvidence", errors);
  const publicContradiction = validateEvidenceList(report.publicEvidence, "publicEvidence", errors);

  if (Array.isArray(report.localEvidence) && Array.isArray(report.publicEvidence)) {
    if (report.localEvidence.length === 0 && report.publicEvidence.length === 0) {
      errors.push("missing_evidence: at least one localEvidence or publicEvidence item is required");
    }
    const localKeys = new Set(
      report.localEvidence.filter(item=>item && isNonEmptyString(item.source) && isNonEmptyString(item.version)).map(item => `${(item.source ?? "").trim()}@${(item.version ?? "").trim()}`),
    );
    for (const pub of report.publicEvidence) {
      if (!pub || !isNonEmptyString(pub.source) || !isNonEmptyString(pub.version)) continue;
      const key = `${(pub.source ?? "").trim()}@${(pub.version ?? "").trim()}`;
      if (key !== "@" && localKeys.has(key)) {
        errors.push(`evidence_not_separated: ${pub.source}@${pub.version} appears in both localEvidence and publicEvidence`);
      }
    }
  }

  // (c) Reject high confidence when unresolved contradictions or missingData exist
  const hasMissingData = Array.isArray(report.missingData)
    && report.missingData.some(item => isNonEmptyString(item));
  const hasExplicitContradictions = Array.isArray(report.unresolvedContradictions)
    && report.unresolvedContradictions.some(item => isNonEmptyString(item));
  const hasUnresolvedContradiction = localContradiction || publicContradiction || hasExplicitContradictions;

  if (report.confidence === "high" && (hasMissingData || hasUnresolvedContradiction)) {
    errors.push("overconfident_report: confidence cannot be 'high' when missingData or unresolved contradictions exist");
  }

  return { valid: errors.length === 0, errors };
}
