import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { createRegisteredSourceAdapter } from "../../monitor/adapters/source/factory.ts";
import { validateConnectorParameters, validateInputContract } from "../../monitor/connector-parameters.ts";
import { evaluateRuleDefinition, type RuleCheck, type RulePredicate } from "../../monitor/rule-evaluator.ts";
import type { StoreTransaction } from "../../monitor/store/types.ts";
import { requestDigest } from "./shared.ts";

type Json = Record<string, unknown>;
export interface ReuseChoice {
  collectorId: string;
  version: number;
  expectedCapabilityVersion?: number;
  reason: string;
}
interface Binding {
  id: string;
  collectorId: string;
  version: number;
  capabilityId: string;
  capabilityVersion: number;
  objectType: string;
  scope: Json;
  sourceRef: string;
  credentialRef: string | null;
  collectorCredentialRef: string | null;
  inputContract: Json;
  outputContract: Json;
  cadenceSeconds: number;
  freshnessSeconds: number | null;
  definition: Json;
}
const tenant = (tx: StoreTransaction) => [tx.scope.organizationId, tx.scope.projectId];

// Rebuild from locked rows on both review and admission. Matching the capability
// alone would let a newer collector or a different request scope inherit approval.
export async function captureReuse(tx: StoreTransaction, rule: Json, choice: ReuseChoice) {
  const { capabilityId, objectType } = rule;
  if (typeof capabilityId !== "string" || typeof objectType !== "string" || objectType === "connection_attempt") return;
  const result = await tx.query<Binding>(
    `SELECT cv.id,c.id AS "collectorId",cv.version,cv.definition,cv.credential_ref AS "collectorCredentialRef",
            coalesce(cv.cadence_seconds,60) AS "cadenceSeconds",cap.id AS "capabilityId",
            cap.version AS "capabilityVersion",cap.object_type AS "objectType",cap.scope,cap.source_ref AS "sourceRef",
            cap.credential_ref AS "credentialRef",cap.input_contract AS "inputContract",cap.output_contract AS "outputContract",
            cap.refresh_seconds AS "freshnessSeconds"
       FROM collectors c JOIN collector_versions cv ON cv.collector_id=c.id AND cv.version=c.running_version
         AND cv.organization_id=c.organization_id AND cv.project_id=c.project_id
       JOIN capabilities cap ON cap.organization_id=c.organization_id AND cap.project_id=c.project_id
         AND cap.id::text=cv.definition->>'capabilityId' AND cap.version=cv.approved_capability_version
      WHERE c.organization_id=$1 AND c.project_id=$2 AND c.id=$3 AND c.running_version=$4
        AND c.status='ACTIVE' AND c.source_type='DATA_SOURCE' AND cv.review_status='APPROVED'
        AND cap.id::text=$5 AND cap.status='ACTIVE' AND cap.source_type='DATA_SOURCE'
        AND cap.object_type=$6 AND cv.definition->>'objectType'=$6
        AND ($7::integer IS NULL OR cap.version=$7)
      FOR SHARE OF c,cv,cap`,
    [...tenant(tx), choice.collectorId, choice.version, capabilityId, objectType, choice.expectedCapabilityVersion ?? null]);
  const row = result.rows[0];
  if (!row) return;
  if ([rule.scope,rule.authorizationScope].some(value => value !== undefined && !isDeepStrictEqual(value,row.scope))) return;
  if (rule.userId !== undefined && rule.userId !== row.scope.userId) return;
  if (row.definition.timeWindow != null && !isDeepStrictEqual(rule.timeWindow, row.definition.timeWindow)) return;

  const ids = new Set([...(rule.requestId === undefined ? [] : [rule.requestId]),
    ...(Array.isArray(rule.requestIds) ? rule.requestIds : [])]);
  if (ids.size) {
    if (ids.size > 100 || [...ids].some(id => typeof id !== "string")) return;
    const requests = await tx.query(`SELECT id FROM monitor_requests
      WHERE organization_id=$1 AND project_id=$2 AND id::text=ANY($3::text[])
        AND object_type=$4 AND scope=$5::jsonb FOR SHARE`,
    [...tenant(tx), [...ids], objectType, JSON.stringify(row.scope)]);
    if (requests.rowCount !== ids.size) return;
  }

  // No sample payloads or credentials in the UI. The registered fixture uses
  // identity field mapping, so pin the output contract and complete definition.
  const summary = {
    collectorId: row.collectorId, version: row.version, capabilityVersion: row.capabilityVersion,
    cadenceSeconds: row.cadenceSeconds, freshnessSeconds: row.freshnessSeconds, reason: choice.reason.trim(),
  };
  const snapshot = {
    summary, capabilityId, objectType, scope: row.scope, sourceRef: row.sourceRef,
    credentialRef: row.credentialRef, collectorCredentialRef: row.collectorCredentialRef,
    fieldMapping: { type: "identity", contract: row.outputContract },
    digest: requestDigest({ row, rule }),
  };
  return { row, snapshot };
}

type Verification = { batchId: string; at: string; records: number; status: "PASS" | "FAILED"; reason?: string };

async function checkBatch(binding: Binding, rule: Json, now: Date, check: Verification) {
  if (!binding.freshnessSeconds || binding.credentialRef || binding.collectorCredentialRef
    || Object.keys(binding.definition.parameters ?? {}).length) {
    return "复用采集器缺少时效约束，或当前适配器不支持指定的凭证或参数，请重新试跑。";
  }
  if (!validateInputContract(binding.inputContract).ok
    || !validateConnectorParameters(binding.inputContract, {}).ok) {
    return "采集参数不满足登记的输入合同，请重新试跑。";
  }
  const adapter = createRegisteredSourceAdapter({
    sourceId: binding.capabilityId, sourceRef: binding.sourceRef, objectType: binding.objectType,
    cadenceSeconds: binding.cadenceSeconds, scope: binding.scope,
    sampleEvents: Array.isArray(binding.definition.sampleEvents) ? binding.definition.sampleEvents : [],
    observedAt: now.toISOString(), freshnessSeconds: binding.freshnessSeconds,
  });
  const input = { sourceId: binding.capabilityId, scope: binding.scope, now };
  if ((await adapter.verify(input)).status !== "READY") return "复用来源当前不可读，请核对授权和数据时效。";
  const page = await adapter.readPage({ ...input, cursor: null, limit: 100 });
  check.records = page.records.length;
  if (!page.records.length) return "首批没有记录，请补齐样本后重新验证。";
  // Validate the approved definition and test predicates independently so a
  // non-matching first clause cannot conceal missing fields later in allOf.
  evaluateRuleDefinition(rule, {});
  const checks = (rule.checks as RuleCheck[])
    .flatMap<RulePredicate>(check => "allOf" in check ? check.allOf : [check])
    .map((predicate, index) => ({ ...predicate, id: String(index), outcome: "PASS" }));
  for (const record of page.records) {
    if (record.objectType && record.objectType !== binding.objectType) return "首批记录对象类型不匹配，请重新试跑。";
    if (binding.scope.userId !== undefined && record.payload.userId !== binding.scope.userId) return "首批记录不属于获批用户，请重新试跑。";
    const age = record.happenedAt ? now.getTime() - Date.parse(record.happenedAt) : NaN;
    if (!(age >= 0 && age <= binding.freshnessSeconds * 1000)) return "首批数据缺少发生时间、时间异常或已过期，请重新采集。";
    const result = evaluateRuleDefinition({ checks }, { ...record.payload, objectType: binding.objectType });
    if (result.checks.some(check => check.outcome === "UNKNOWN")) {
      return "首批数据缺失规则字段、类型错误或映射不明确，请重新试跑。";
    }
  }
}

export async function verifyReuse(tx: StoreTransaction, ruleVersionId: string, rule: Json, choice?: ReuseChoice) {
  const now = new Date();
  const check: Verification = { batchId: randomUUID(), at: now.toISOString(), status: "FAILED", records: 0 };
  const binding = choice && await captureReuse(tx, rule, choice);
  const matches = binding && await tx.query(
    `SELECT id FROM rule_versions WHERE organization_id=$1 AND project_id=$2 AND id=$3
        AND review_status='APPROVED' AND reused_collector_version_id=$4 AND reused_capability_version=$5
        AND reuse_snapshot=$6::jsonb FOR UPDATE`,
    [...tenant(tx), ruleVersionId, binding.row.id, binding.row.capabilityVersion, JSON.stringify(binding.snapshot)]);
  if (!binding || !matches?.rowCount) {
    check.reason = "复用采集器、数据范围或授权版本已变化，请重新试跑和审核。";
  } else {
    try {
      const reason = await checkBatch(binding.row, rule, now, check);
      if (reason) check.reason = reason;
      else check.status = "PASS";
    } catch (error) {
      // Retest F P2: the cause is logged, the owner sees the plain line.
      process.stderr.write(`collector reuse check failed: ${error instanceof Error ? error.message : String(error)}\n`);
      check.reason = "首批读取或规则校验失败，请核对来源、字段与读取范围后重试。";
    }
  }
  await tx.query(`UPDATE rule_versions SET reuse_verification=$4
     WHERE organization_id=$1 AND project_id=$2 AND id=$3`,[...tenant(tx), ruleVersionId,check]);
  return { check, collectorVersionId: binding?.row.id };
}
