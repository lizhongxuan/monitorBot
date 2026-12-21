import { isBlockedByConstraint } from "./owner-constraints.ts";
// OPT-17: Structured defect recording and fixed-input candidate improvement evaluation.
// Strictly scoped by member-level RLS (organization_id, project_id, user_id).
// - Repeated system omissions are recorded directly as `system_omission` defects, never disguised as user preferences.
// - User workarounds are only recorded when learning is enabled, suggested at most once, and never resurrected
//   after being declined or disabled (even if learning is later re-enabled).
// - Candidate improvements are evaluated on fixed input/model/budget against both `current` and `simpleChecklist`
//   across failure, previously_correct, counterexample, and unseen cases (with optional order-swapped blind eval),
//   and auto-disabled on regression.

import { randomUUID } from "node:crypto";
import type { StoreScope, StoreTransaction } from "./store/types.ts";

export type DefectCategory = "system_omission" | "user_workaround" | "checker_regression";
export type DefectStatus = "open" | "suggested" | "adopted" | "declined" | "disabled" | "fixed";
export type ImprovementVerdict = "pass" | "regressed" | "inconclusive";
export type EvalCaseKind = "failure" | "previously_correct" | "counterexample" | "unseen";

export interface DefectRecordRow {
  organization_id: string;
  project_id: string;
  user_id: string;
  id: string;
  defect_key: string;
  category: DefectCategory;
  occurrences: number;
  repro_sample: Record<string, unknown>;
  status: DefectStatus;
  scope_ref: string;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface DefectRecord {
  id: string;
  defectKey: string;
  category: DefectCategory;
  occurrences: number;
  reproSample: Record<string, unknown>;
  status: DefectStatus;
  scopeRef: string;
  createdAt: string;
  updatedAt: string;
}

export interface ImprovementEvalRow {
  organization_id: string;
  project_id: string;
  user_id: string;
  id: string;
  candidate_ref: string;
  model_id: string;
  budget_cap: number;
  results: Record<string, unknown>;
  verdict: ImprovementVerdict;
  created_at: Date | string;
}

export interface RecordOmissionInput {
  defectKey: string;
  reproSample: Record<string, unknown>;
  scopeRef?: string;
}

export interface RecordWorkaroundInput {
  defectKey: string;
  reproSample: Record<string, unknown>;
  scopeRef?: string;
  learningEnabled: boolean;
}

export interface WorkaroundResult {
  recorded: boolean;
  record: DefectRecord | null;
  canSuggest: boolean;
  reason?: "learning_disabled"|"storage_restricted";
}

export interface EvalArmOutcome {
  passed: boolean;
  score?: number;
  cost?: number;
}

export interface ImprovementEvalCase {
  id: string;
  kind: EvalCaseKind;
  current: EvalArmOutcome;
  simpleChecklist: EvalArmOutcome;
  candidate: EvalArmOutcome;
  /** Optional order-swapped blind replicate to detect position bias. */
  swapped?: {
    current: EvalArmOutcome;
    simpleChecklist: EvalArmOutcome;
    candidate: EvalArmOutcome;
  };
}

export interface EvaluateCandidateInput {
  candidateRef: string;
  modelId: string;
  budgetCap: number;
  cases: readonly ImprovementEvalCase[];
  defectId?: string;
}

export interface ArmSummary {
  passed: number;
  total: number;
  cost: number;
}

export interface ImprovementEvalSummary {
  id: string;
  candidateRef: string;
  modelId: string;
  budgetCap: number;
  verdict: ImprovementVerdict;
  autoDisabled: boolean;
  reason: string;
  arms: {
    current: ArmSummary;
    simpleChecklist: ArmSummary;
    candidate: ArmSummary;
  };
  byKind: Record<EvalCaseKind, { total: number; currentPassed: number; checklistPassed: number; candidatePassed: number }>;
  blindDisagreements: string[];
  regressions: string[];
  createdAt: string;
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toDefectView(row: DefectRecordRow): DefectRecord {
  return {
    id: row.id,
    defectKey: row.defect_key,
    category: row.category,
    occurrences: row.occurrences,
    reproSample: row.repro_sample ?? {},
    status: row.status,
    scopeRef: row.scope_ref,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

function assertDefectKey(defectKey: string): string {
  const trimmed = defectKey.trim();
  if (!trimmed || trimmed.length > 160) {
    throw new Error("Invalid defectKey: expected 1..160 characters");
  }
  return trimmed;
}

function normalizeScopeRef(scopeRef?: string): string {
  const trimmed = (scopeRef ?? "").trim();
  if (trimmed.length > 200) {
    throw new Error("Invalid scopeRef: expected <= 200 characters");
  }
  return trimmed;
}

/**
 * Pure check: whether a defect/workaround record is eligible to be suggested to the user.
 * - Never suggests when status is anything other than `open` (so `suggested`, `adopted`, `declined`,
 *   `disabled`, `fixed` are never re-suggested, and re-enabling learning never resurrects them).
 * - For `user_workaround`, requires `learningEnabled === true`.
 */
export function canSuggestImprovement(
  record: Pick<DefectRecord, "status" | "category" | "occurrences">,
  learningEnabled: boolean,
  minOccurrences = 2,
): boolean {
  if (record.status !== "open") return false;
  if (record.category === "user_workaround" && !learningEnabled) return false;
  return record.occurrences >= minOccurrences;
}

export async function recordRepeatedOmission(
  tx: StoreTransaction,
  scope: StoreScope,
  input: RecordOmissionInput,
): Promise<DefectRecord> {
  const defectKey = assertDefectKey(input.defectKey);
  const scopeRef = normalizeScopeRef(input.scopeRef);
  const id = randomUUID();

  const { rows } = await tx.query<DefectRecordRow>(
    `INSERT INTO monitor_defect_records (
       organization_id, project_id, user_id, id,
       defect_key, category, occurrences, repro_sample, status, scope_ref,
       created_at, updated_at
     )
     VALUES ($1, $2, $3, $4, $5, 'system_omission', 1, $6::jsonb, 'open', $7, clock_timestamp(), clock_timestamp())
     ON CONFLICT (organization_id, project_id, user_id, defect_key, scope_ref)
     DO UPDATE SET
       occurrences = monitor_defect_records.occurrences + 1,
       repro_sample = EXCLUDED.repro_sample,
       updated_at = clock_timestamp()
     RETURNING *`,
    [
      scope.organizationId,
      scope.projectId,
      scope.userId,
      id,
      defectKey,
      JSON.stringify(input.reproSample ?? {}),
      scopeRef,
    ],
  );
  return toDefectView(rows[0]!);
}

export async function recordUserWorkaround(
  tx: StoreTransaction,
  scope: StoreScope,
  input: RecordWorkaroundInput,
): Promise<WorkaroundResult> {
  if (!input.learningEnabled) {
    return { recorded: false, record: null, canSuggest: false, reason: "learning_disabled" };
  }
  const defectKey = assertDefectKey(input.defectKey);
  const scopeRef = normalizeScopeRef(input.scopeRef);
  const subject={project:scopeRef||scope.projectId,topic:defectKey,subject:"user_workaround"};
  if ((await isBlockedByConstraint(tx,scope,{kind:"no_store_category",...subject})).blocked)
    return { recorded:false,record:null,canSuggest:false,reason:"storage_restricted" };
  const id = randomUUID();

  // On conflict, NEVER change `status` — declined/disabled/suggested records stay permanently non-resurrected.
  const { rows } = await tx.query<DefectRecordRow>(
    `INSERT INTO monitor_defect_records (
       organization_id, project_id, user_id, id,
       defect_key, category, occurrences, repro_sample, status, scope_ref,
       created_at, updated_at
     )
     VALUES ($1, $2, $3, $4, $5, 'user_workaround', 1, $6::jsonb, 'open', $7, clock_timestamp(), clock_timestamp())
     ON CONFLICT (organization_id, project_id, user_id, defect_key, scope_ref)
     DO UPDATE SET
       occurrences = monitor_defect_records.occurrences + 1,
       repro_sample = EXCLUDED.repro_sample,
       updated_at = clock_timestamp()
     RETURNING *`,
    [
      scope.organizationId,
      scope.projectId,
      scope.userId,
      id,
      defectKey,
      JSON.stringify(input.reproSample ?? {}),
      scopeRef,
    ],
  );
  const record = toDefectView(rows[0]!);
  return {
    recorded: true,
    record,
    canSuggest: canSuggestImprovement(record, input.learningEnabled) &&
      !(await isBlockedByConstraint(tx,scope,{kind:"no_suggest",...subject,deliverSuggestion:true,consumeException:false})).blocked,
  };
}

export async function markDefectSuggested(
  tx: StoreTransaction,
  scope: StoreScope,
  defectId: string,
): Promise<DefectRecord | null> {
  // Only the transaction publishing an eligible suggestion may consume a
  // single exception. A preview, failed save or repeated request never does.
  const [item]=(await tx.query<Pick<DefectRecordRow,"defect_key"|"scope_ref">>(`
    SELECT defect_key,scope_ref FROM monitor_defect_records
    WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4 AND status='open'
      AND category='user_workaround' AND occurrences>=2 FOR UPDATE`,
    [scope.organizationId,scope.projectId,scope.userId,defectId])).rows;
  if (!item || (await isBlockedByConstraint(tx,scope,{kind:"no_suggest",deliverSuggestion:true,
    project:item.scope_ref||scope.projectId,topic:item.defect_key,subject:"user_workaround"})).blocked) return null;
  const { rows } = await tx.query<DefectRecordRow>(
    `UPDATE monitor_defect_records
     SET status = 'suggested',
         updated_at = clock_timestamp()
     WHERE organization_id = $1
       AND project_id = $2
       AND user_id = $3
       AND id = $4
       AND status = 'open' AND category='user_workaround' AND occurrences>=2
     RETURNING *`,
    [scope.organizationId, scope.projectId, scope.userId, defectId],
  );
  return rows[0] ? toDefectView(rows[0]) : null;
}

export async function respondToImprovementSuggestion(
  tx: StoreTransaction,
  scope: StoreScope,
  defectId: string,
  decision: "adopted" | "declined" | "disabled",
): Promise<DefectRecord | null> {
  const { rows } = await tx.query<DefectRecordRow>(
    `UPDATE monitor_defect_records
     SET status = $5,
         updated_at = clock_timestamp()
     WHERE organization_id = $1
       AND project_id = $2
       AND user_id = $3
       AND id = $4
     RETURNING *`,
    [scope.organizationId, scope.projectId, scope.userId, defectId, decision],
  );
  return rows[0] ? toDefectView(rows[0]) : null;
}

export async function listDefectRecords(
  tx: StoreTransaction,
  scope: StoreScope,
  filter: { category?: DefectCategory; status?: DefectStatus; scopeRef?: string } = {},
): Promise<DefectRecord[]> {
  const conditions = ["organization_id = $1", "project_id = $2", "user_id = $3"];
  const params: unknown[] = [scope.organizationId, scope.projectId, scope.userId];
  if (filter.category) {
    params.push(filter.category);
    conditions.push(`category = $${params.length}`);
  }
  if (filter.status) {
    params.push(filter.status);
    conditions.push(`status = $${params.length}`);
  }
  if (filter.scopeRef !== undefined) {
    params.push(filter.scopeRef);
    conditions.push(`scope_ref = $${params.length}`);
  }
  const { rows } = await tx.query<DefectRecordRow>(
    `SELECT * FROM monitor_defect_records
     WHERE ${conditions.join(" AND ")}
     ORDER BY updated_at DESC, defect_key`,
    params,
  );
  return rows.map(toDefectView);
}

function stablePass(primary: EvalArmOutcome, swapped?: EvalArmOutcome): { passed: boolean; disagreed: boolean } {
  if (!swapped) return { passed: primary.passed, disagreed: false };
  if (primary.passed !== swapped.passed) return { passed: false, disagreed: true };
  return { passed: primary.passed, disagreed: false };
}

export async function evaluateCandidateImprovement(
  tx: StoreTransaction,
  scope: StoreScope,
  input: EvaluateCandidateInput,
): Promise<ImprovementEvalSummary> {
  const candidateRef = input.candidateRef.trim();
  if (!candidateRef || candidateRef.length > 200) {
    throw new Error("Invalid candidateRef: expected 1..200 characters");
  }
  const modelId = input.modelId.trim();
  if (!modelId || !Number.isSafeInteger(input.budgetCap) || input.budgetCap < 0)
    throw new Error("Invalid evaluation configuration");
  const budgetCap = input.budgetCap;
  const caseIds=new Set<string>();

  const byKind: ImprovementEvalSummary["byKind"] = {
    failure: { total: 0, currentPassed: 0, checklistPassed: 0, candidatePassed: 0 },
    previously_correct: { total: 0, currentPassed: 0, checklistPassed: 0, candidatePassed: 0 },
    counterexample: { total: 0, currentPassed: 0, checklistPassed: 0, candidatePassed: 0 },
    unseen: { total: 0, currentPassed: 0, checklistPassed: 0, candidatePassed: 0 },
  };
  const arms = {
    current: { passed: 0, total: input.cases.length, cost: 0 },
    simpleChecklist: { passed: 0, total: input.cases.length, cost: 0 },
    candidate: { passed: 0, total: input.cases.length, cost: 0 },
  };
  const blindDisagreements: string[] = [];
  const regressions: string[] = [];

  for (const c of input.cases) {
    if (!Object.hasOwn(byKind,c.kind) || !c.id?.trim() || caseIds.has(c.id.trim())) throw new Error("Invalid or duplicate evaluation case");
    caseIds.add(c.id.trim());
    for (const arm of [c.current,c.simpleChecklist,c.candidate,...(c.swapped ? [c.swapped.current,c.swapped.simpleChecklist,c.swapped.candidate] : [])])
      if (typeof arm?.passed!=="boolean" || !Number.isFinite(arm.cost ?? 0) || (arm.cost ?? 0)<0)
        throw new Error("Invalid evaluation outcome");
    const bucket = byKind[c.kind];
    bucket.total += 1;

    const cur = stablePass(c.current, c.swapped?.current);
    const chk = stablePass(c.simpleChecklist, c.swapped?.simpleChecklist);
    const cand = stablePass(c.candidate, c.swapped?.candidate);

    if (cand.disagreed || chk.disagreed || cur.disagreed) blindDisagreements.push(c.id);

    if (cur.passed) {
      arms.current.passed += 1;
      bucket.currentPassed += 1;
    }
    if (chk.passed) {
      arms.simpleChecklist.passed += 1;
      bucket.checklistPassed += 1;
    }
    if (cand.passed) {
      arms.candidate.passed += 1;
      bucket.candidatePassed += 1;
    }

    arms.current.cost += (c.current.cost ?? 0) + (c.swapped?.current.cost ?? 0);
    arms.simpleChecklist.cost += (c.simpleChecklist.cost ?? 0) + (c.swapped?.simpleChecklist.cost ?? 0);
    arms.candidate.cost += (c.candidate.cost ?? 0) + (c.swapped?.candidate.cost ?? 0);

    // Regression on previously_correct or counterexample: current passed, candidate failed (and not just a blind flip)
    if (
      (c.kind === "previously_correct" || c.kind === "counterexample") &&
      cur.passed &&
      !cand.passed &&
      !cand.disagreed
    ) {
      regressions.push(c.id);
    }
  }

  let verdict: ImprovementVerdict = "pass";
  let reason = "候选方案在固定输入与预算下优于当前方案，且无退步";

  if (input.cases.length === 0) {
    verdict = "inconclusive";
    reason = "缺少评测样本";
  } else if (budgetCap > 0 && arms.candidate.cost > budgetCap) {
    verdict = "regressed";
    reason = `候选方案超出预算上限（${arms.candidate.cost} > ${budgetCap}）`;
  } else if (regressions.length > 0) {
    verdict = "regressed";
    reason = `在已有正确用例或反例上出现退步：${regressions.join(", ")}`;
  } else if (byKind.unseen.total > 0 && byKind.unseen.candidatePassed < byKind.unseen.currentPassed) {
    verdict = "regressed";
    reason = "在未见用例上表现低于当前方案";
  } else if (arms.candidate.passed < arms.current.passed) {
    verdict = "regressed";
    reason = "候选方案总通过数低于当前方案";
  } else if (blindDisagreements.length > 0) {
    verdict = "inconclusive";
    reason = `盲评换序后出现分歧：${blindDisagreements.join(", ")}`;
  } else if (Object.values(byKind).some(bucket=>!bucket.total)) {
    verdict="inconclusive";
    reason="缺少失败、已正确、反例或未见样本";
  } else if (budgetCap>0 && (arms.current.cost>budgetCap || arms.simpleChecklist.cost>budgetCap)) {
    verdict="inconclusive";
    reason="对照方案超出相同预算";
  } else if (byKind.failure.total > 0 && byKind.failure.candidatePassed <= byKind.failure.currentPassed) {
    verdict = "inconclusive";
    reason = "候选方案未在目标失败用例上优于当前方案";
  } else if (arms.simpleChecklist.passed > arms.candidate.passed) {
    verdict = "inconclusive";
    reason = "简单清单方案优于候选方案，不引入更复杂改动";
  } else if (arms.candidate.passed === arms.current.passed) {
    verdict = "inconclusive";
    reason = "候选方案与当前方案持平，无明显收益";
  }

  const evalId = randomUUID();
  const storedResults = {
    reason,
    arms,
    byKind,
    blindDisagreements,
    regressions,
  };

  const { rows } = await tx.query<ImprovementEvalRow>(
    `INSERT INTO monitor_improvement_evals (
       organization_id, project_id, user_id, id,
       candidate_ref, model_id, budget_cap, results, verdict, created_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, clock_timestamp())
     RETURNING *`,
    [
      scope.organizationId,
      scope.projectId,
      scope.userId,
      evalId,
      candidateRef,
      modelId,
      budgetCap,
      JSON.stringify(storedResults),
      verdict,
    ],
  );

  let autoDisabled = false;
  if (verdict === "regressed") {
    if (input.defectId) {
      const disabled=await tx.query(
        `UPDATE monitor_defect_records
         SET status = 'disabled',
             updated_at = clock_timestamp()
         WHERE organization_id = $1
           AND project_id = $2
           AND user_id = $3
           AND id = $4 AND status NOT IN ('declined','disabled') RETURNING id`,
        [scope.organizationId, scope.projectId, scope.userId, input.defectId],
      );
      autoDisabled=disabled.rowCount===1;
    }
  }

  return {
    id: rows[0]!.id,
    candidateRef,
    modelId,
    budgetCap,
    verdict,
    autoDisabled,
    reason,
    arms,
    byKind,
    blindDisagreements,
    regressions,
    createdAt: toIso(rows[0]!.created_at),
  };
}
