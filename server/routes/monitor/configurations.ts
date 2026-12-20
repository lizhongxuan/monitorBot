import { expectedArrival } from "../../monitor/expected-arrival.ts";
import { withReadGaps } from "../../monitor/incident.ts";
import { registerWatchActions, withWatches } from "./github-watch.ts";
import { getPlugin } from "../../monitor/plugins.ts";
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";

import { createRegisteredSourceAdapter, isLocalSyntheticSourceEnvironment } from "../../monitor/adapters/source/factory.ts";
import {
  isSimulatedUserSourceRef,
  parseSimulatedUserSourceRef,
  SIMULATED_USER_OBJECT_TYPE,
  SIMULATED_USER_SOURCE_BASE,
} from "../../monitor/adapters/source/simulated-user.ts";
import { hasRole } from "../../monitor/auth.ts";
import { validateConnectorParameters, validateInputContract } from "../../monitor/connector-parameters.ts";
import { evaluateRuleDefinition, ruleDefinitionError, type RuleOutcome } from "../../monitor/rule-evaluator.ts";
import { hasReadAdapter } from "../../monitor/source-profile.ts";
import { settleDraftAsks } from "../../monitor/setting-asks.ts";
import type { MonitorDatabase } from "../../monitor/store/database.ts";
import type { StoreTransaction } from "../../monitor/store/types.ts";
import { captureReuse, verifyReuse, type ReuseChoice } from "./collector-reuse.ts";
import { redactVersionFields } from "./configuration-redaction.ts";
import {
  createCollectorVersion,
  createCollectorWithVersion,
  createRuleVersion,
  createRuleWithVersion,
  getActiveSkillSnapshot,
  enqueueJob,
  listCollectors,
  listRules,
  reviewCollectorVersion,
  reviewRuleVersion,
  setCollectorAction,
  setRuleAction,
  upsertCapability,
} from "../../monitor/store/repositories.ts";
import { appendAudit, denyRole, errorBody, idempotent, requestActor, requireRoles, response, storeScope } from "./shared.ts";

interface ConfigurationBody {
  requestId: string;
  name: string;
  summary?: string;
  sourceType?: string;
  definition: Record<string, unknown>;
  severity?: "INFO" | "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
  skillRef?: string;
  cadenceSeconds?: number;
  notificationPolicy?: Record<string, unknown>;
  credentialRef?: string;
}

const COLLECTOR_DEFINITION_KEYS = new Set([
  "capabilityId", "objectType", "origin", "timeWindow", "sampleEvents", "parameters", "requestId", "requestIds",
]);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function arrivalError(definition:Record<string,unknown>) {
  if (!Object.hasOwn(definition,"expectedArrival")) return;
  if (!expectedArrival(definition.expectedArrival) ||
      Object.keys(definition).some(k=>!["objectType","capabilityId","expectedArrival"].includes(k)))
    return "到期检查需要本次独有的记录编号、带时区的应到和停止时间。宽限按秒填写，不能同时设置逐条规则。";
}

function collectorDefinitionError(value: unknown, requireBinding = false): string | null {
  if (!isPlainRecord(value)) return "采集器 definition 必须是 JSON 对象";
  if (Object.keys(value).some((key) => !COLLECTOR_DEFINITION_KEYS.has(key))) {
    return "采集器 definition 含有未登记的字段；连接参数必须放在 parameters 中";
  }
  if (value.capabilityId !== undefined
    && (typeof value.capabilityId !== "string" || !UUID_PATTERN.test(value.capabilityId))) {
    return "采集器 capabilityId 格式无效";
  }
  if (requireBinding && typeof value.capabilityId !== "string") return "采集器未绑定已登记的数据能力";
  if (value.objectType !== undefined
    && (typeof value.objectType !== "string" || !value.objectType.trim()
      || value.objectType !== value.objectType.trim() || value.objectType.length > 120)) {
    return "采集器 objectType 无效";
  }
  if (requireBinding && (typeof value.objectType !== "string" || !value.objectType.trim())) {
    return "采集器未绑定对象类型";
  }
  if (value.origin !== undefined
    && (typeof value.origin !== "string" || value.origin.length > 80 || /[\u0000-\u001f\u007f]/.test(value.origin))) {
    return "采集器 origin 无效";
  }
  if (value.requestId !== undefined && (typeof value.requestId !== "string" || !UUID_PATTERN.test(value.requestId))) {
    return "采集器 requestId 无效";
  }
  if (value.requestIds !== undefined
    && (!Array.isArray(value.requestIds) || value.requestIds.length > 100
      || value.requestIds.some((requestId) => typeof requestId !== "string" || !UUID_PATTERN.test(requestId)))) {
    return "采集器 requestIds 必须是最多 100 个 UUID 的数组";
  }
  if (value.timeWindow !== undefined) {
    if (!isPlainRecord(value.timeWindow)
      || Object.keys(value.timeWindow).some((key) => key !== "from" && key !== "to")
      || typeof value.timeWindow.from !== "string" || typeof value.timeWindow.to !== "string"
      || !Number.isFinite(Date.parse(value.timeWindow.from)) || !Number.isFinite(Date.parse(value.timeWindow.to))
      || Date.parse(value.timeWindow.from) > Date.parse(value.timeWindow.to)) {
      return "采集器 timeWindow 必须包含有效且有序的 from/to 时间";
    }
  }
  if (value.sampleEvents !== undefined
    && (!Array.isArray(value.sampleEvents) || value.sampleEvents.length > 500)) {
    return "采集器 sampleEvents 必须是最多 500 条的数组";
  }
  if (value.parameters !== undefined && !isPlainRecord(value.parameters)) {
    return "采集器 parameters 必须是 JSON 对象";
  }
  return null;
}

async function collectorDraftError(
  tx: StoreTransaction,
  definition: Record<string, unknown>,
): Promise<{ code: string; message: string } | null> {
  const shapeError = collectorDefinitionError(definition);
  if (shapeError) return { code: "COLLECTOR_DEFINITION_INVALID", message: shapeError };
  const capabilityId = definition.capabilityId;
  if (typeof capabilityId !== "string") {
    return definition.parameters && Object.keys(definition.parameters as Record<string, unknown>).length > 0
      ? { code: "CAPABILITY_REFERENCE_REQUIRED", message: "设置 connector parameters 前必须绑定已登记的数据能力" }
      : null;
  }
  const capability = await tx.query<{ inputContract: Record<string, unknown> }>(
    `SELECT input_contract AS "inputContract" FROM capabilities
      WHERE organization_id = $1 AND project_id = $2 AND id::text = $3`,
    [tx.scope.organizationId, tx.scope.projectId, capabilityId],
  );
  const row = capability.rows[0];
  if (!row) return { code: "CAPABILITY_REFERENCE_UNAVAILABLE", message: "请选择已接入的数据源" };
  const contract = validateInputContract(row.inputContract);
  if (!contract.ok) return { code: "CONNECTOR_CONTRACT_INVALID", message: "已登记的数据能力 inputContract 未通过安全结构校验" };
  const parameters = validateConnectorParameters(row.inputContract, definition.parameters ?? {});
  if (!parameters.ok) return { code: "CONNECTOR_PARAMETERS_INVALID", message: "采集器 parameters 不符合已登记的 inputContract" };
  return null;
}

function bodySchema(extra: Record<string, unknown> = {}) {
  return {
    type: "object",
    additionalProperties: false,
    required: ["requestId", "name", "definition"],
    properties: {
      requestId: { type: "string", minLength: 8, maxLength: 200 },
      name: { type: "string", minLength: 1, maxLength: 240 },
      summary: { type: "string", maxLength: 2_000 },
      sourceType: { type: "string", maxLength: 120 },
      definition: { type: "object", additionalProperties: true },
      severity: { type: "string", enum: ["INFO", "LOW", "MEDIUM", "HIGH", "CRITICAL"] },
      skillRef: { type: "string", maxLength: 500 },
      cadenceSeconds: { type: "integer", minimum: 10, maximum: 31_536_000 },
      notificationPolicy: {
        type: "object",
        properties: { recoveryNotification: { type: "boolean" } },
        additionalProperties: true,
      },
      credentialRef: { type: "string", maxLength: 500 },
      ...extra,
    },
  };
}

const idParams = { type: "object", required: ["id"], properties: { id: { type: "string", pattern: "^[0-9a-fA-F-]{36}$" } } };
const versionParams = {
  type: "object", required: ["id", "version"],
  properties: { id: { type: "string", pattern: "^[0-9a-fA-F-]{36}$" }, version: { type: "string", pattern: "^[1-9][0-9]{0,8}$" } },
};

// Paired connection trials must never be split by the generic editor, pause or rollback endpoints.
async function managedConnection(tx: StoreTransaction, kind: "rule" | "collector", id: string): Promise<boolean> {
  const result = await tx.query(
    `SELECT 1 FROM ${kind}_versions v
       JOIN connection_trials t ON t.organization_id=v.organization_id AND t.project_id=v.project_id
         AND t.${kind}_version_id=v.id
      WHERE v.organization_id=$1 AND v.project_id=$2 AND v.${kind}_id=$3 LIMIT 1`,
    [tx.scope.organizationId, tx.scope.projectId, id],
  );
  return Boolean(result.rowCount);
}

export async function registerConfigurationRoutes(app: FastifyInstance, deps: { database: MonitorDatabase; config?:{localTaskOrigin?:string} }): Promise<void> {
  registerWatchActions(app, deps.database, deps.config?.localTaskOrigin);
  app.get<{ Params: { id: string }; Querystring: { version?: string } }>("/api/monitor/rules/:id/preview", {
    schema: {
      params: idParams,
      querystring: {
        type: "object", additionalProperties: false,
        properties: { version: { type: "string", pattern: "^[1-9][0-9]{0,8}$" } },
      },
    },
  }, async (request, reply) => {
    const actor = requestActor(request);
    if (!requireRoles(actor, "admin")) return denyRole(deps.database, actor, reply, {
      action: "rule.preview", objectType: "rule", objectId: request.params.id,
    });
    const requestedVersion = request.query.version === undefined ? null : Number(request.query.version);
    const result = await deps.database.transaction(storeScope(actor), async (tx) => {
      const versionResult = await tx.query<{
        ruleName: string;
        ruleStatus: string;
        currentVersion: number;
        version: number;
        reviewStatus: string;
        definition: Record<string, unknown>;
      }>(
        `SELECT rule.name AS "ruleName", rule.status AS "ruleStatus",
                rule.current_version AS "currentVersion", rule_version.version,
                rule_version.review_status AS "reviewStatus", rule_version.definition
           FROM rules AS rule
           JOIN rule_versions AS rule_version
             ON rule_version.organization_id = rule.organization_id
            AND rule_version.project_id = rule.project_id
            AND rule_version.rule_id = rule.id
          WHERE rule.organization_id = $1 AND rule.project_id = $2 AND rule.id = $3
            AND rule_version.version = COALESCE($4::integer, rule.current_version)
          LIMIT 1`,
        [tx.scope.organizationId, tx.scope.projectId, request.params.id, requestedVersion],
      );
      const ruleVersion = versionResult.rows[0];
      if (!ruleVersion) return { kind: "missing_rule" as const };
      const capabilityId = ruleVersion.definition.capabilityId;
      const objectType = ruleVersion.definition.objectType;
      if (typeof capabilityId !== "string" || !UUID_PATTERN.test(capabilityId)
        || typeof objectType !== "string" || !objectType.trim()) {
        return { kind: "rule_unbound" as const };
      }
      const capabilityResult = await tx.query<{
        objectType: string;
        sourceType: string;
        status: string;
        version: number;
      }>(
        `SELECT object_type AS "objectType", source_type AS "sourceType", status, version
           FROM capabilities
          WHERE organization_id = $1 AND project_id = $2 AND id::text = $3`,
        [tx.scope.organizationId, tx.scope.projectId, capabilityId],
      );
      const capability = capabilityResult.rows[0];
      if (!capability || capability.sourceType !== "DATA_SOURCE" || capability.objectType !== objectType) {
        return { kind: "capability_mismatch" as const };
      }
      try {
        evaluateRuleDefinition(ruleVersion.definition, {});
      } catch {
        return { kind: "invalid_definition" as const };
      }
      const sourceRows = await tx.query<{
        sourceEventId: string;
        capabilityVersion: number | null;
        payload: Record<string, unknown>;
        receivedAt: Date;
        totalCount: number;
      }>(
        `SELECT id AS "sourceEventId", capability_version AS "capabilityVersion",
                payload, received_at AS "receivedAt", count(*) OVER()::integer AS "totalCount"
           FROM source_events
          WHERE organization_id = $1 AND project_id = $2 AND source_id = $3
            AND received_at >= now() - interval '24 hours'
          ORDER BY received_at DESC, id DESC
          LIMIT 500`,
        [tx.scope.organizationId, tx.scope.projectId, capabilityId],
      );
      const sampleResults = sourceRows.rows.map((sample) => {
        let outcome: RuleOutcome = "UNKNOWN";
        let reason = "样本不符合规则预览合同。";
        try {
          const evaluated = evaluateRuleDefinition(ruleVersion.definition, sample.payload);
          outcome = evaluated.outcome;
          reason = evaluated.reason.slice(0, 500);
        } catch {
          // A malformed historical sample remains UNKNOWN in this preview.
        }
        return {
          sourceEventId: sample.sourceEventId,
          receivedAt: sample.receivedAt.toISOString(),
          capabilityVersion: sample.capabilityVersion,
          ruleVersion: Number(ruleVersion.version),
          outcome,
          reason,
        };
      });
      const counts: Record<RuleOutcome, number> = { RISK: 0, PASS: 0, UNKNOWN: 0 };
      for (const sample of sampleResults) counts[sample.outcome] += 1;
      const previewedAt = new Date();
      return {
        kind: "preview" as const,
        body: {
          ruleId: request.params.id,
          ruleName: ruleVersion.ruleName,
          ruleStatus: ruleVersion.ruleStatus,
          ruleVersion: Number(ruleVersion.version),
          reviewStatus: ruleVersion.reviewStatus,
          capabilityId,
          capabilityVersion: Number(capability.version),
          capabilityStatus: capability.status,
          windowHours: 24,
          windowStart: new Date(previewedAt.getTime() - 24 * 60 * 60 * 1000).toISOString(),
          windowEnd: previewedAt.toISOString(),
          totalSourceEvents: Number(sourceRows.rows[0]?.totalCount ?? 0),
          sampledSourceEvents: sourceRows.rows.length,
          sampleLimit: 500,
          truncated: Number(sourceRows.rows[0]?.totalCount ?? 0) > sourceRows.rows.length,
          counts,
          potentialAlertCount: counts.RISK,
          sideEffects: false,
          samples: sampleResults.slice(0, 25),
        },
      };
    });
    if (result.kind === "missing_rule") return reply.code(404).send(errorBody("NOT_FOUND", "规则或所选版本不存在", request.id));
    if (result.kind === "rule_unbound") return reply.code(409).send(errorBody("RULE_PREVIEW_UNBOUND", "规则版本未绑定数据能力和对象类型", request.id));
    if (result.kind === "capability_mismatch") return reply.code(409).send(errorBody("RULE_PREVIEW_CAPABILITY_MISMATCH", "规则的数据能力或对象类型不匹配", request.id));
    if (result.kind === "invalid_definition") return reply.code(422).send(errorBody("RULE_PREVIEW_INVALID", "规则定义未通过安全预览校验", request.id));
    return result.body;
  });

  app.get("/api/monitor/rules", async (request) => {
    const actor = requestActor(request);
    const items = await deps.database.transaction(storeScope(actor), async tx => {
      const rules = await listRules(tx);
      const items = hasRole(actor, "admin") ? await withWatches(tx, rules) : rules;
      return hasRole(actor, "admin", "operator", "reviewer") ? withReadGaps(tx, items) : items;
    });
    const canInspectReviewDetails = hasRole(actor, "admin", "operator", "reviewer");
    return {
      items: canInspectReviewDetails ? items : items.map((item) => redactVersionFields(item, ["skillRef", "skillSnapshot", "notificationPolicy", "reuse", "verification", "reviewComment"])),
    };
  });
  app.post<{ Body: ConfigurationBody }>("/api/monitor/rules", { schema: { body: bodySchema() } }, async (request, reply) => {
    const actor = requestActor(request);
    if (!requireRoles(actor, "admin", "operator")) return denyRole(deps.database, actor, reply, { action: "rule.create", objectType: "rule" });
    const body = request.body;
    const result = await deps.database.transaction(storeScope(actor), (tx) => idempotent(tx, {
      operationType: "monitor.rule.create", requestId: body.requestId, body,
    }, async () => {
      // Retest P2-V1: a checks[] definition with an unsupported operator or a bad check never judges; reject it here.
      const defError = arrivalError(body.definition) ?? ruleDefinitionError(body.definition);
      if (defError) return { status: 422, body: errorBody("RULE_DEFINITION_INVALID", "规则定义无效，无法登记：" + defError) };
      const skillRef = body.skillRef?.trim();
      const skillSnapshot = skillRef ? await getActiveSkillSnapshot(tx, skillRef) : null;
      if (skillRef && (!skillSnapshot || !skillSnapshot.content.trim())) {
        return { status: 422, body: errorBody("SKILL_REFERENCE_UNAVAILABLE", "关联 Skill 未登记、当前不可用或没有有效版本正文") };
      }
      const item = await createRuleWithVersion(tx, {
        id: randomUUID(), name: body.name.trim(), summary: body.summary?.trim() ?? "",
        content: {
          version: 1, definition: body.definition, severity: body.severity ?? "MEDIUM",
          ...(skillRef ? { skillRef } : {}),
          ...(skillSnapshot ? { skillSnapshot } : {}),
          ...(body.notificationPolicy !== undefined ? { notificationPolicy: body.notificationPolicy } : {}),
        },
      });
      await appendAudit(tx, actor, { action: "rule.create", objectType: "rule", objectId: String(item.id), outcome: "SUCCEEDED", details: { requestId: body.requestId } });
      return { status: 201, body: item };
    }));
    return response(reply, result);
  });
  app.post<{ Params: { id: string }; Body: ConfigurationBody & { expectedVersion: number } }>("/api/monitor/rules/:id/versions", {
    schema: { params: idParams, body: bodySchema({ expectedVersion: { type: "integer", minimum: 1 } }) },
  }, async (request, reply) => {
    const actor = requestActor(request);
    if (!requireRoles(actor, "admin", "operator")) return denyRole(deps.database, actor, reply, { action: "rule.version.create", objectType: "rule", objectId: request.params.id });
    const body = request.body;
    const result = await deps.database.transaction(storeScope(actor), (tx) => idempotent(tx, {
      operationType: "monitor.rule.version", requestId: body.requestId, body: { ...body, ruleId: request.params.id },
    }, async () => {
      if (await managedConnection(tx, "rule", request.params.id)) {
        return { status: 409, body: errorBody("CONNECTION_PAIR_REQUIRED", "请在连接监控中操作配对的规则和采集器") };
      }
      // Retest P2-V1: reject an invalid checks[] definition on a new version too.
      const defError = arrivalError(body.definition) ?? ruleDefinitionError(body.definition);
      if (defError) return { status: 422, body: errorBody("RULE_DEFINITION_INVALID", "规则定义无效，无法存成新版本：" + defError) };
      const skillRef = body.skillRef?.trim();
      const skillSnapshot = skillRef ? await getActiveSkillSnapshot(tx, skillRef) : null;
      if (skillRef && (!skillSnapshot || !skillSnapshot.content.trim())) {
        return { status: 422, body: errorBody("SKILL_REFERENCE_UNAVAILABLE", "关联 Skill 未登记、当前不可用或没有有效版本正文") };
      }
      const version = await createRuleVersion(tx, {
        ruleId: request.params.id, expectedCurrentVersion: body.expectedVersion,
        content: { version: body.expectedVersion + 1, definition: body.definition, severity: body.severity ?? "MEDIUM", ...(skillRef ? { skillRef } : {}), ...(skillSnapshot ? { skillSnapshot } : {}), ...(body.notificationPolicy !== undefined ? { notificationPolicy: body.notificationPolicy } : {}) },
      });
      if (!version) return { status: 409, body: errorBody("VERSION_CONFLICT", "规则版本已变化或不可见") };
      await appendAudit(tx, actor, { action: "rule.version.create", objectType: "rule", objectId: request.params.id, outcome: "SUCCEEDED", details: { version: version.version } });
      return { status: 201, body: version };
    }));
    return response(reply, result);
  });
  app.post<{ Params: { id: string; version: string }; Body: {
    requestId: string;
    expectedVersion: number;
    decision: "approve" | "reject";
    comment?: string;
    reusedCollector?: ReuseChoice;
  } }>("/api/monitor/rules/:id/versions/:version/reviews", {
    schema: {
      params: versionParams,
      body: {
        type: "object", additionalProperties: false,
        required: ["requestId", "expectedVersion", "decision"],
        properties: {
          requestId: { type: "string", minLength: 8, maxLength: 200 },
          expectedVersion: { type: "integer", minimum: 1 },
          decision: { type: "string", enum: ["approve", "reject"] },
          comment: { type: "string", maxLength: 2_000 },
          reusedCollector: {
            type: "object", additionalProperties: false,
            required: ["collectorId", "version", "reason"],
            properties: {
              collectorId: { type: "string", pattern: "^[0-9a-fA-F-]{36}$" },
              version: { type: "integer", minimum: 1 },
              expectedCapabilityVersion: { type: "integer", minimum: 1, maximum: 2147483647 },
              reason: { type: "string", minLength: 1, maxLength: 500 },
            },
          },
        },
      },
    },
  }, async (request, reply) => {
    const actor = requestActor(request);
    if (!requireRoles(actor, "admin", "reviewer")) return denyRole(deps.database, actor, reply, { action: "rule.review", objectType: "rule", objectId: request.params.id });
    const body = request.body;
    const version = Number(request.params.version);
    const result = await deps.database.transaction(storeScope(actor), (tx) => idempotent(tx, {
      operationType: "monitor.rule.review", requestId: body.requestId, body: { ...body, ruleId: request.params.id, version },
    }, async () => {
      if (await managedConnection(tx, "rule", request.params.id)) {
        return { status: 409, body: errorBody("CONNECTION_PAIR_REQUIRED", "请在连接监控中审核配对的规则和采集器") };
      }
      if (body.decision === "reject" && !body.comment?.trim()) {
        return { status: 422, body: errorBody("REJECTION_REASON_REQUIRED", "退回时请填写具体原因") };
      }
      if (body.expectedVersion !== version) return { status: 409, body: errorBody("VERSION_CONFLICT", "审核版本与预期版本不一致") };
      if (body.reusedCollector && body.decision !== "approve") {
        return { status: 422, body: errorBody("REUSE_REQUIRES_APPROVAL", "复用采集器只能随规则批准一并记录") };
      }
      let comment = body.comment?.trim() ?? "";
      let reuseBinding: Awaited<ReturnType<typeof captureReuse>>;
      let reuseAuditDetails: Record<string, unknown> | undefined;
      if (body.reusedCollector) {
        const ruleResult = await tx.query<{ definition: Record<string, unknown> }>(
          `SELECT definition FROM rule_versions
            WHERE organization_id = $1 AND project_id = $2 AND rule_id = $3 AND version = $4
              AND review_status = 'PENDING'
            FOR UPDATE`,
          [tx.scope.organizationId, tx.scope.projectId, request.params.id, version],
        );
        const definition = ruleResult.rows[0]?.definition;
        // Retest F P2: a version that is no longer waiting for review says so (it was blamed on a missing binding).
        if (!ruleResult.rowCount) return { status: 409, body: errorBody("VERSION_NOT_PENDING", "这一版已经审核过，或版本号不对，请刷新后再看") };
        const capabilityId = definition?.capabilityId;
        const objectType = definition?.objectType;
        if (typeof capabilityId !== "string" || typeof objectType !== "string") {
          return { status: 409, body: errorBody("REUSE_RULE_UNBOUND", "规则版本没有可核验的数据能力和对象绑定") };
        }
        reuseBinding = await captureReuse(tx, definition!, body.reusedCollector);
        if (!reuseBinding) {
          return { status: 409, body: errorBody("REUSE_COLLECTOR_NOT_ACTIVE", "采集器运行版本、读取范围或授权已变化，请重新试跑") };
        }
        const reason = body.reusedCollector.reason.trim();
        if (!reason) return { status: 422, body: errorBody("REUSE_REASON_REQUIRED", "复用已核验采集器时必须填写原因") };
        const evidence = `复用已核验采集器 ${body.reusedCollector.collectorId} v${body.reusedCollector.version}；原因：${reason}`;
        comment = comment ? `${comment}\n${evidence}` : evidence;
        reuseAuditDetails = {
          reusedCollectorId: body.reusedCollector.collectorId,
          reusedCollectorVersion: body.reusedCollector.version,
          reuseReason: reason,
        };
      }
      const row = await reviewRuleVersion(tx, {
        ruleId: request.params.id, version, decision: body.decision,
        ...(comment ? { comment } : {}),
      });
      if (!row) return { status: 409, body: errorBody("REVIEW_CONFLICT", "版本不存在、过期或已经审核") };
      if (reuseBinding) {
        await tx.query(
          `UPDATE rule_versions SET reused_collector_version_id = $5, reused_capability_version = $6, reuse_snapshot = $7
            WHERE organization_id = $1 AND project_id = $2 AND rule_id = $3 AND version = $4`,
          [tx.scope.organizationId, tx.scope.projectId, request.params.id, version, reuseBinding.row.id, reuseBinding.row.capabilityVersion, reuseBinding.snapshot],
        );
      }
      await appendAudit(tx, actor, {
        action: "rule.review", objectType: "rule", objectId: request.params.id, outcome: "SUCCEEDED",
        details: { version, decision: body.decision, ...(reuseAuditDetails ?? {}) },
      });
      // 定法 20 stage 4: a reviewed draft ends the plugin's one 等你决定 in the same transaction.
      await settleDraftAsks(tx);
      return { status: 200, body: row };
    }));
    return response(reply, result);
  });
  app.post<{ Params: { id: string }; Body: { requestId: string; expectedVersion: number; action: "enable" | "activate" | "pause" | "rollback"; targetVersion?: number } }>("/api/monitor/rules/:id/actions", {
    schema: { params: idParams, body: { type: "object", additionalProperties: false, required: ["requestId", "expectedVersion", "action"], properties: { requestId: { type: "string", minLength: 8, maxLength: 200 }, expectedVersion: { type: "integer", minimum: 1 }, action: { type: "string", enum: ["enable", "activate", "pause", "rollback"] }, targetVersion: { type: "integer", minimum: 1 } } } },
  }, async (request, reply) => {
    const actor = requestActor(request);
    if (!requireRoles(actor, "admin")) return denyRole(deps.database, actor, reply, { action: "rule.action", objectType: "rule", objectId: request.params.id });
    const body = request.body;
    const result = await deps.database.transaction(storeScope(actor), (tx) => idempotent(tx, {
      operationType: "monitor.rule.action", requestId: body.requestId, body: { ...body, ruleId: request.params.id },
    }, async () => {
      if (await managedConnection(tx, "rule", request.params.id)) {
        return { status: 409, body: errorBody("CONNECTION_PAIR_REQUIRED", "请在连接监控中操作配对的规则和采集器") };
      }
      const action = body.action === "enable" ? "activate" : body.action;
      let collectorVersionId: string | undefined;
      let verification: Awaited<ReturnType<typeof verifyReuse>>["check"] | undefined;
      if (action === "activate" || action === "rollback") {
        const config = (await listRules(tx, { id: request.params.id }))[0];
        const targetVersion = action === "rollback" ? body.targetVersion : body.expectedVersion;
        // Retest F P2: a rollback without its target says that, not "未绑定数据能力".
        if (action === "rollback" && targetVersion === undefined) return { status: 422, body: errorBody("TARGET_VERSION_REQUIRED", "回滚要给目标版本 targetVersion") };
        const versions = Array.isArray(config?.versions) ? config.versions as Array<Record<string, unknown>> : [];
        const version = versions.find((item) => Number(item.version) === targetVersion && item.status === "APPROVED");
        const definition = version?.definition && typeof version.definition === "object" && !Array.isArray(version.definition)
          ? version.definition as Record<string, unknown> : {};
        const capabilityId = typeof definition.capabilityId === "string" ? definition.capabilityId : "";
        if (!capabilityId) return { status: 409, body: errorBody("ACTION_REJECTED", "规则版本尚未绑定已登记的数据能力") };
        if (Object.hasOwn(definition,"expectedArrival")) {
          const plan = expectedArrival(definition.expectedArrival);
          if (!plan || plan.stop <= new Date()) return {status:422, body:errorBody("ARRIVAL_EXPIRED","到期检查无效或已过停止时间。")};
          const source = (await tx.query<{ref:string}>(`SELECT source_ref AS ref FROM capabilities
            WHERE organization_id=$1 AND project_id=$2 AND id::text=$3 AND status='ACTIVE'`,
            [tx.scope.organizationId, tx.scope.projectId,capabilityId])).rows[0];
          const plugin = source?.ref?.startsWith("plugin://") ? await getPlugin(tx,source.ref.slice(9)) : null;
          if (plugin?.status!=="ACTIVE" || plugin.capabilityId!==capabilityId || !plugin.manifest.provides.asOfField)
            return {status:422,body:errorBody("ARRIVAL_SNAPSHOT_REQUIRED","到期检查需要已授权、能提供快照时间和稳定编号的完整记录列表。")};
        }
        if (definition.objectType === "connection_attempt") {
          return { status: 409, body: errorBody("CONNECTION_VERIFY_REQUIRED", "请在连接监控中验证首批数据并联合启用") };
        }
        if (version?.reusedCollectorVersionId) {
          const locked = await tx.query(`SELECT id FROM rules WHERE organization_id=$1 AND project_id=$2
             AND id=$3 AND current_version=$4 FOR UPDATE`,
            [tx.scope.organizationId, tx.scope.projectId, request.params.id, body.expectedVersion]);
          if (!locked.rowCount) return { status: 409, body: errorBody("VERSION_CONFLICT", "规则版本已变化，请刷新后核对") };
          const result = await verifyReuse(tx, String(version.id), definition, version.reuse as ReuseChoice | undefined);
          verification = result.check;
          if (verification.status !== "PASS" || !result.collectorVersionId) {
            await appendAudit(tx, actor, {
              action: `rule.${body.action}`, objectType: "rule", objectId: request.params.id, outcome: "FAILED",
              details: { targetVersion, verification },
            });
            return { status: 409, body: errorBody("REUSE_VERIFICATION_FAILED", verification.reason ?? "首批校验未通过") };
          }
          collectorVersionId = result.collectorVersionId;
        } else {
          const dependency = await tx.query<{ id: string }>(
            `SELECT cv.id FROM capabilities capability
               JOIN collectors c ON c.organization_id = capability.organization_id AND c.project_id = capability.project_id
               JOIN collector_versions cv ON cv.organization_id = c.organization_id AND cv.project_id = c.project_id
                 AND cv.collector_id = c.id AND cv.version = c.running_version
              WHERE capability.organization_id = $1 AND capability.project_id = $2
                AND capability.id::text = $3 AND capability.status = 'ACTIVE' AND capability.object_type = $4
                AND c.status = 'ACTIVE' AND cv.review_status = 'APPROVED'
                AND cv.definition->>'capabilityId' = $3 AND cv.definition->>'objectType' = $4
                AND (cv.approved_capability_version IS NULL OR cv.approved_capability_version=capability.version)
                AND ($5::text IS NULL OR cv.definition->>'requestId' = $5)
              ORDER BY c.id LIMIT 2 FOR SHARE OF capability, c, cv`,
            [tx.scope.organizationId, tx.scope.projectId, capabilityId, definition.objectType,
              definition.requestId ?? null],
          );
          if (dependency.rowCount !== 1) {
            return { status: 409, body: errorBody("ACTION_REJECTED", "未找到唯一匹配的运行采集器，或原授权已变化，请重新核对并试跑") };
          }
          collectorVersionId = dependency.rows[0]!.id;
        }
      }
      const row = await setRuleAction(tx, {
        ruleId: request.params.id, expectedCurrentVersion: body.expectedVersion, action,
        ...(collectorVersionId ? { collectorVersionId } : {}),
        ...(body.targetVersion !== undefined ? { targetVersion: body.targetVersion } : {}),
      });
      if (!row) return { status: 409, body: errorBody("ACTION_REJECTED", "规则未审批、版本冲突或目标版本不可运行") };
      await appendAudit(tx, actor, { action: `rule.${body.action}`, objectType: "rule", objectId: request.params.id, outcome: "SUCCEEDED", details: {
        expectedVersion: body.expectedVersion, ...(verification ? { verification, collectorVersionId, targetVersion: body.targetVersion ?? body.expectedVersion } : {}),
      } });
      return { status: 200, body: row };
    }));
    return response(reply, result);
  });

  app.get("/api/monitor/collectors", async (request) => {
    const actor = requestActor(request);
    const items = await deps.database.transaction(storeScope(actor), (tx) => listCollectors(tx));
    const canManage = hasRole(actor, "admin", "operator");
    return {
      items: canManage ? items : items.map((item) => redactVersionFields(item, ["credentialRef"])),
    };
  });
  app.post<{ Body: { requestId: string; userId: string; cadenceSeconds?: number } }>("/api/monitor/simulated-user-collectors", {
    schema: {
      body: {
        type: "object", additionalProperties: false, required: ["requestId", "userId"],
        properties: {
          requestId: { type: "string", minLength: 8, maxLength: 200 },
          userId: { type: "string", pattern: "^[a-z0-9][a-z0-9._-]{0,63}$" },
          cadenceSeconds: { type: "integer", minimum: 10, maximum: 86_400 },
        },
      },
    },
  }, async (request, reply) => {
    const actor = requestActor(request);
    if (!requireRoles(actor, "admin")) return denyRole(deps.database, actor, reply, { action: "simulated_user_collector.create", objectType: "collector" });
    if (!isLocalSyntheticSourceEnvironment()) {
      return reply.code(409).send(errorBody("SIMULATED_SOURCE_NOT_AVAILABLE", "模拟用户数据源仅能在 development/test 环境创建"));
    }
    const { userId } = request.body;
    const sourceRef = `${SIMULATED_USER_SOURCE_BASE}/${userId}`;
    if (parseSimulatedUserSourceRef(sourceRef) !== userId) {
      return reply.code(422).send(errorBody("SIMULATED_USER_ID_INVALID", "模拟用户 ID 格式无效"));
    }
    const cadenceSeconds = request.body.cadenceSeconds ?? 60;
    const result = await deps.database.transaction(storeScope(actor), (tx) => idempotent(tx, {
      operationType: "monitor.simulated_user_collector.create",
      requestId: request.body.requestId,
      body: request.body,
    }, async () => {
      const capabilityId = randomUUID();
      const capabilityName = `模拟用户 ${userId} 活动`;
      const capability = await upsertCapability(tx, {
        id: capabilityId,
        name: capabilityName,
        businessDomain: "monitorbot-synthetic",
        objectType: SIMULATED_USER_OBJECT_TYPE,
        tags: ["synthetic", "simulated-user"],
        sourceType: "DATA_SOURCE",
        sourceRef,
        scope: { userId },
        freshnessSeconds: 300,
        status: "ACTIVE",
      });
      const definition = {
        capabilityId: String(capability.id),
        objectType: SIMULATED_USER_OBJECT_TYPE,
        sampleEvents: [],
        parameters: {},
      };
      const collectorId = randomUUID();
      const collectorName = `模拟用户 ${userId} 采集器`;
      const collector = await createCollectorWithVersion(tx, {
        id: collectorId,
        name: collectorName,
        sourceType: "DATA_SOURCE",
        content: { version: 1, definition, cadenceSeconds },
      });
      await appendAudit(tx, actor, {
        action: "capability.create", objectType: "capability", objectId: capabilityId,
        outcome: "SUCCEEDED", details: { requestId: request.body.requestId, synthetic: true },
      });
      await appendAudit(tx, actor, {
        action: "collector.create", objectType: "collector", objectId: collectorId,
        outcome: "SUCCEEDED", details: { requestId: request.body.requestId, capabilityId, synthetic: true },
      });
      return {
        status: 201,
        body: {
          capability: { id: capabilityId, name: capabilityName, objectType: SIMULATED_USER_OBJECT_TYPE },
          collector: { id: collectorId, name: collectorName, status: "DRAFT", currentVersion: 1 },
          reviewRequired: true,
        },
      };
    }));
    return response(reply, result);
  });
  app.post<{ Body: ConfigurationBody }>("/api/monitor/collectors", { schema: { body: bodySchema() } }, async (request, reply) => {
    const actor = requestActor(request);
    if (!requireRoles(actor, "admin", "operator")) return denyRole(deps.database, actor, reply, { action: "collector.create", objectType: "collector" });
    const body = request.body;
    if (body.sourceType !== undefined && body.sourceType !== "DATA_SOURCE") {
      return reply.code(422).send(errorBody("COLLECTOR_TYPE_UNSUPPORTED", "当前仅实现 DATA_SOURCE 轮询采集器"));
    }
    const shapeError = collectorDefinitionError(body.definition);
    if (shapeError) return reply.code(422).send(errorBody("COLLECTOR_DEFINITION_INVALID", shapeError));
    const result = await deps.database.transaction(storeScope(actor), (tx) => idempotent(tx, {
      operationType: "monitor.collector.create", requestId: body.requestId, body,
    }, async () => {
      const validationError = await collectorDraftError(tx, body.definition);
      if (validationError) return { status: 422, body: errorBody(validationError.code, validationError.message) };
      const item = await createCollectorWithVersion(tx, {
        id: randomUUID(), name: body.name.trim(), sourceType: body.sourceType ?? "DATA_SOURCE",
        content: { version: 1, definition: body.definition, ...(body.credentialRef !== undefined ? { credentialRef: body.credentialRef } : {}), ...(body.cadenceSeconds !== undefined ? { cadenceSeconds: body.cadenceSeconds } : {}) },
      });
      await appendAudit(tx, actor, { action: "collector.create", objectType: "collector", objectId: String(item.id), outcome: "SUCCEEDED", details: { requestId: body.requestId } });
      return { status: 201, body: item };
    }));
    return response(reply, result);
  });
  app.post<{ Params: { id: string }; Body: ConfigurationBody & { expectedVersion: number } }>("/api/monitor/collectors/:id/versions", {
    schema: { params: idParams, body: bodySchema({ expectedVersion: { type: "integer", minimum: 1 } }) },
  }, async (request, reply) => {
    const actor = requestActor(request);
    if (!requireRoles(actor, "admin", "operator")) return denyRole(deps.database, actor, reply, { action: "collector.version.create", objectType: "collector", objectId: request.params.id });
    const body = request.body;
    if (body.sourceType !== undefined && body.sourceType !== "DATA_SOURCE") {
      return reply.code(422).send(errorBody("COLLECTOR_TYPE_UNSUPPORTED", "当前仅实现 DATA_SOURCE 轮询采集器"));
    }
    const shapeError = collectorDefinitionError(body.definition);
    if (shapeError) return reply.code(422).send(errorBody("COLLECTOR_DEFINITION_INVALID", shapeError));
    const result = await deps.database.transaction(storeScope(actor), (tx) => idempotent(tx, {
      operationType: "monitor.collector.version", requestId: body.requestId, body: { ...body, collectorId: request.params.id },
    }, async () => {
      if (await managedConnection(tx, "collector", request.params.id)) {
        return { status: 409, body: errorBody("CONNECTION_PAIR_REQUIRED", "请在连接监控中操作配对的规则和采集器") };
      }
      const validationError = await collectorDraftError(tx, body.definition);
      if (validationError) return { status: 422, body: errorBody(validationError.code, validationError.message) };
      const version = await createCollectorVersion(tx, {
        collectorId: request.params.id, expectedCurrentVersion: body.expectedVersion,
        content: { version: body.expectedVersion + 1, definition: body.definition, ...(body.credentialRef !== undefined ? { credentialRef: body.credentialRef } : {}), ...(body.cadenceSeconds !== undefined ? { cadenceSeconds: body.cadenceSeconds } : {}) },
      });
      if (!version) return { status: 409, body: errorBody("VERSION_CONFLICT", "采集器版本已变化或不可见") };
      await appendAudit(tx, actor, { action: "collector.version.create", objectType: "collector", objectId: request.params.id, outcome: "SUCCEEDED", details: { version: version.version } });
      return { status: 201, body: version };
    }));
    return response(reply, result);
  });
  app.post<{ Params: { id: string; version: string }; Body: { requestId: string; expectedVersion: number; decision: "approve" | "reject"; comment?: string } }>("/api/monitor/collectors/:id/versions/:version/reviews", {
    schema: {
      params: versionParams,
      body: { type: "object", additionalProperties: false, required: ["requestId", "expectedVersion", "decision"], properties: { requestId: { type: "string", minLength: 8, maxLength: 200 }, expectedVersion: { type: "integer", minimum: 1 }, decision: { type: "string", enum: ["approve", "reject"] }, comment: { type: "string", maxLength: 2_000 } } },
    },
  }, async (request, reply) => {
    const actor = requestActor(request);
    if (!requireRoles(actor, "admin", "reviewer")) return denyRole(deps.database, actor, reply, { action: "collector.review", objectType: "collector", objectId: request.params.id });
    const body = request.body;
    const version = Number(request.params.version);
    const result = await deps.database.transaction(storeScope(actor), (tx) => idempotent(tx, {
      operationType: "monitor.collector.review", requestId: body.requestId, body: { ...body, collectorId: request.params.id, version },
    }, async () => {
      if (await managedConnection(tx, "collector", request.params.id)) {
        return { status: 409, body: errorBody("CONNECTION_PAIR_REQUIRED", "请在连接监控中审核配对的规则和采集器") };
      }
      if (body.decision === "reject" && !body.comment?.trim()) {
        return { status: 422, body: errorBody("REJECTION_REASON_REQUIRED", "退回时请填写具体原因") };
      }
      if (body.expectedVersion !== version) return { status: 409, body: errorBody("VERSION_CONFLICT", "审核版本与预期版本不一致") };
      const row = await reviewCollectorVersion(tx, { collectorId: request.params.id, version, decision: body.decision, ...(body.comment !== undefined ? { comment: body.comment } : {}) });
      if (!row) return { status: 409, body: errorBody("REVIEW_CONFLICT", "版本不存在、过期或已经审核") };
      await appendAudit(tx, actor, { action: "collector.review", objectType: "collector", objectId: request.params.id, outcome: "SUCCEEDED", details: { version, decision: body.decision } });
      // 定法 20 stage 4: a reviewed draft ends the plugin's one 等你决定 in the same transaction.
      await settleDraftAsks(tx);
      return { status: 200, body: row };
    }));
    return response(reply, result);
  });
  app.post<{ Params: { id: string }; Body: { requestId: string; expectedVersion: number; action: "enable" | "activate" | "pause" | "rollback"; targetVersion?: number } }>("/api/monitor/collectors/:id/actions", {
    schema: { params: idParams, body: { type: "object", additionalProperties: false, required: ["requestId", "expectedVersion", "action"], properties: { requestId: { type: "string", minLength: 8, maxLength: 200 }, expectedVersion: { type: "integer", minimum: 1 }, action: { type: "string", enum: ["enable", "activate", "pause", "rollback"] }, targetVersion: { type: "integer", minimum: 1 } } } },
  }, async (request, reply) => {
    const actor = requestActor(request);
    if (!requireRoles(actor, "admin")) return denyRole(deps.database, actor, reply, { action: "collector.action", objectType: "collector", objectId: request.params.id });
    const body = request.body;
    const result = await deps.database.transaction(storeScope(actor), (tx) => idempotent(tx, {
      operationType: "monitor.collector.action", requestId: body.requestId, body: { ...body, collectorId: request.params.id },
    }, async () => {
      if (await managedConnection(tx, "collector", request.params.id)) {
        return { status: 409, body: errorBody("CONNECTION_PAIR_REQUIRED", "请在连接监控中操作配对的规则和采集器") };
      }
      const action = body.action === "enable" ? "activate" : body.action;
      if (action === "activate" || action === "rollback") {
        const targetVersion = action === "rollback" ? body.targetVersion : body.expectedVersion;
        // Retest F P2: a rollback without its target says that, not "未绑定数据能力".
        if (action === "rollback" && targetVersion === undefined) return { status: 422, body: errorBody("TARGET_VERSION_REQUIRED", "回滚要给目标版本 targetVersion") };
        const selected = await tx.query<{
          definition: Record<string, unknown>;
          collectorCredentialRef: string | null;
          capabilityId: string;
          sourceType: string;
          sourceRef: string | null;
          objectType: string | null;
          scope: Record<string, unknown>;
          inputContract: Record<string, unknown>;
          status: string;
          freshnessSeconds: number | null;
        }>(
          `SELECT version_row.definition, version_row.credential_ref AS "collectorCredentialRef",
                  capability.id::text AS "capabilityId", capability.source_type AS "sourceType",
                  capability.source_ref AS "sourceRef", capability.object_type AS "objectType",
                  capability.scope, capability.input_contract AS "inputContract", capability.status,
                  capability.refresh_seconds AS "freshnessSeconds"
             FROM collector_versions version_row
             JOIN capabilities capability
               ON capability.organization_id = version_row.organization_id
              AND capability.project_id = version_row.project_id
              AND capability.id::text = version_row.definition->>'capabilityId'
            WHERE version_row.organization_id = $1 AND version_row.project_id = $2
              AND version_row.collector_id = $3 AND version_row.version = $4
              AND version_row.review_status = 'APPROVED'
            FOR SHARE OF version_row, capability`,
          [tx.scope.organizationId, tx.scope.projectId, request.params.id, targetVersion ?? null],
        );
        const binding = selected.rows[0];
        if (!binding) return { status: 409, body: errorBody("ACTION_REJECTED", "请确认这个版本的采集器已通过审核并关联了可用的数据源") };
        if (binding.objectType === "connection_attempt" || binding.definition.objectType === "connection_attempt") {
          return { status: 409, body: errorBody("CONNECTION_VERIFY_REQUIRED", "请在连接监控中验证首批数据并联合启用") };
        }
        const definitionError = collectorDefinitionError(binding.definition, true);
        if (definitionError) return { status: 409, body: errorBody("ACTION_REJECTED", definitionError) };
        if (binding.status !== "ACTIVE") {
          return { status: 409, body: errorBody("ACTION_REJECTED", "采集器绑定的数据能力未启用") };
        }
        if (binding.sourceType !== "DATA_SOURCE") {
          return { status: 409, body: errorBody("SOURCE_TYPE_UNSUPPORTED", "当前采集器只支持 DATA_SOURCE 能力") };
        }
        if (!hasReadAdapter(binding.sourceRef)) {
          return { status: 409, body: errorBody("SOURCE_ADAPTER_UNAVAILABLE", "该数据源没有已实现的读取适配器；当前支持 fixture:// 合成来源、local-file:// 本机文件和 local-git:// 本机仓库") };
        }
        if (isSimulatedUserSourceRef(binding.sourceRef) && !isLocalSyntheticSourceEnvironment()) {
          return { status: 409, body: errorBody("SOURCE_ADAPTER_UNAVAILABLE", "模拟用户数据源仅能在 development/test 环境启用") };
        }
        if (binding.objectType !== binding.definition.objectType) {
          return { status: 409, body: errorBody("SOURCE_OBJECT_MISMATCH", "采集器对象类型必须与登记的数据能力一致") };
        }
        if (binding.collectorCredentialRef) {
          return { status: 409, body: errorBody("SOURCE_CREDENTIAL_UNSUPPORTED", "当前合成来源适配器不使用采集器凭证引用") };
        }
        if (!validateInputContract(binding.inputContract).ok
          || !validateConnectorParameters(binding.inputContract, binding.definition.parameters ?? {}).ok) {
          return { status: 409, body: errorBody("CONNECTOR_PARAMETERS_INVALID", "采集器参数或数据能力 inputContract 未通过安全校验") };
        }
        if (Object.keys(isPlainRecord(binding.definition.parameters) ? binding.definition.parameters : {}).length > 0) {
          return { status: 409, body: errorBody("CONNECTOR_PARAMETERS_UNSUPPORTED", "当前读取适配器不消费连接器参数") };
        }
        // Validate the actor's approved binding, without fetching keys or
        // performing a network read inside the activation transaction.
        const plugin = binding.sourceRef.startsWith("plugin://") ? await getPlugin(tx, binding.sourceRef.slice(9)) : undefined;
        if (binding.sourceRef.startsWith("plugin://") && (!plugin || plugin.status !== "ACTIVE"
            || plugin.capabilityId !== binding.capabilityId || plugin.kind !== "source" || plugin.manifest.provides.objects?.[0] !== binding.objectType))
          return { status: 409, body: errorBody("SOURCE_NOT_READY", "请先试读并启用这个采集器绑定的数据来源。") };
        try {
          createRegisteredSourceAdapter({
            ...(plugin ? { plugin: { manifest: plugin.manifest, keys: {} } } : {}),
            sourceId: binding.capabilityId,
            sourceRef: binding.sourceRef,
            objectType: String(binding.definition.objectType),
            scope: binding.scope,
            sampleEvents: Array.isArray(binding.definition.sampleEvents) ? binding.definition.sampleEvents : [],
            observedAt: new Date().toISOString(),
            freshnessSeconds: binding.freshnessSeconds,
          });
        } catch {
          return { status: 409, body: errorBody("COLLECTOR_SAMPLE_INVALID", "采集器合成样本或已登记数据范围未通过校验") };
        }
      }
      const row = await setCollectorAction(tx, { collectorId: request.params.id, expectedCurrentVersion: body.expectedVersion, action, ...(body.targetVersion !== undefined ? { targetVersion: body.targetVersion } : {}) });
      if (!row) return { status: 409, body: errorBody("ACTION_REJECTED", "采集器未审批、版本冲突或目标版本不可运行") };
      const runningVersion = Number(row.runningVersion);
      // Retest F P2: a second 启用 (another tab, a double click) does not queue a second immediate poll.
      const queued = (action === "activate" || action === "rollback") && (await tx.query(`SELECT 1 FROM jobs WHERE organization_id = $1 AND project_id = $2
        AND kind = 'collector.poll' AND aggregate_id = $3 AND status = 'QUEUED' AND dedupe_key LIKE $4 LIMIT 1`,
        [actor.organizationId, actor.projectId, request.params.id, `collector.poll:${request.params.id}:${runningVersion}:activation:%`])).rowCount;
      if ((action === "activate" || action === "rollback") && !queued) {
        await enqueueJob(tx, {
          id: randomUUID(), kind: "collector.poll", aggregateType: "collector", aggregateId: request.params.id,
          dedupeKey: `collector.poll:${request.params.id}:${runningVersion}:activation:${randomUUID()}`,
          payload: { collectorId: request.params.id, collectorVersion: runningVersion }, priority: 1,
        });
      }
      await appendAudit(tx, actor, { action: `collector.${body.action}`, objectType: "collector", objectId: request.params.id, outcome: "SUCCEEDED", details: { expectedVersion: body.expectedVersion } });
      return { status: 200, body: row };
    }));
    return response(reply, result);
  });
}
