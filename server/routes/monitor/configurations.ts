import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";

import type { MonitorDatabase } from "../../monitor/store/database.ts";
import { redactVersionFields } from "./configuration-redaction.ts";
import {
  createCollectorVersion,
  createCollectorWithVersion,
  createRuleVersion,
  createRuleWithVersion,
  hasRegisteredActiveSkill,
  enqueueJob,
  listCollectors,
  listRules,
  reviewCollectorVersion,
  reviewRuleVersion,
  setCollectorAction,
  setRuleAction,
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
      notificationPolicy: { type: "object", additionalProperties: true },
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

export async function registerConfigurationRoutes(app: FastifyInstance, deps: { database: MonitorDatabase }): Promise<void> {
  app.get("/api/monitor/rules", async (request) => {
    const actor = requestActor(request);
    const items = await deps.database.transaction(storeScope(actor), (tx) => listRules(tx));
    const canInspectReviewDetails = actor.roles.some((role) => ["admin", "operator", "reviewer"].includes(role));
    return {
      items: canInspectReviewDetails ? items : items.map((item) => redactVersionFields(item, ["skillRef", "notificationPolicy"])),
    };
  });
  app.post<{ Body: ConfigurationBody }>("/api/monitor/rules", { schema: { body: bodySchema() } }, async (request, reply) => {
    const actor = requestActor(request);
    if (!requireRoles(actor, "admin", "operator")) return denyRole(deps.database, actor, reply, { action: "rule.create", objectType: "rule" });
    const body = request.body;
    const result = await deps.database.transaction(storeScope(actor), (tx) => idempotent(tx, {
      operationType: "monitor.rule.create", requestId: body.requestId, body,
    }, async () => {
      const skillRef = body.skillRef?.trim();
      if (skillRef && !(await hasRegisteredActiveSkill(tx, skillRef))) {
        return { status: 422, body: errorBody("SKILL_REFERENCE_UNAVAILABLE", "关联 Skill 未登记或当前项目不可用") };
      }
      const item = await createRuleWithVersion(tx, {
        id: randomUUID(), name: body.name.trim(), summary: body.summary?.trim() ?? "",
        content: {
          version: 1, definition: body.definition, severity: body.severity ?? "MEDIUM",
          ...(skillRef ? { skillRef } : {}),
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
      const skillRef = body.skillRef?.trim();
      if (skillRef && !(await hasRegisteredActiveSkill(tx, skillRef))) {
        return { status: 422, body: errorBody("SKILL_REFERENCE_UNAVAILABLE", "关联 Skill 未登记或当前项目不可用") };
      }
      const version = await createRuleVersion(tx, {
        ruleId: request.params.id, expectedCurrentVersion: body.expectedVersion,
        content: { version: body.expectedVersion + 1, definition: body.definition, severity: body.severity ?? "MEDIUM", ...(skillRef ? { skillRef } : {}), ...(body.notificationPolicy !== undefined ? { notificationPolicy: body.notificationPolicy } : {}) },
      });
      if (!version) return { status: 409, body: errorBody("VERSION_CONFLICT", "规则版本已变化或不可见") };
      await appendAudit(tx, actor, { action: "rule.version.create", objectType: "rule", objectId: request.params.id, outcome: "SUCCEEDED", details: { version: version.version } });
      return { status: 201, body: version };
    }));
    return response(reply, result);
  });
  app.post<{ Params: { id: string; version: string }; Body: { requestId: string; expectedVersion: number; decision: "approve" | "reject"; comment?: string } }>("/api/monitor/rules/:id/versions/:version/reviews", {
    schema: {
      params: versionParams,
      body: { type: "object", additionalProperties: false, required: ["requestId", "expectedVersion", "decision"], properties: { requestId: { type: "string", minLength: 8, maxLength: 200 }, expectedVersion: { type: "integer", minimum: 1 }, decision: { type: "string", enum: ["approve", "reject"] }, comment: { type: "string", maxLength: 2_000 } } },
    },
  }, async (request, reply) => {
    const actor = requestActor(request);
    if (!requireRoles(actor, "admin", "reviewer")) return denyRole(deps.database, actor, reply, { action: "rule.review", objectType: "rule", objectId: request.params.id });
    const body = request.body;
    const version = Number(request.params.version);
    const result = await deps.database.transaction(storeScope(actor), (tx) => idempotent(tx, {
      operationType: "monitor.rule.review", requestId: body.requestId, body: { ...body, ruleId: request.params.id, version },
    }, async () => {
      if (body.expectedVersion !== version) return { status: 409, body: errorBody("VERSION_CONFLICT", "审核版本与预期版本不一致") };
      const row = await reviewRuleVersion(tx, { ruleId: request.params.id, version, decision: body.decision, ...(body.comment !== undefined ? { comment: body.comment } : {}) });
      if (!row) return { status: 409, body: errorBody("REVIEW_CONFLICT", "版本不存在、过期或已经审核") };
      await appendAudit(tx, actor, { action: "rule.review", objectType: "rule", objectId: request.params.id, outcome: "SUCCEEDED", details: { version, decision: body.decision } });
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
      const action = body.action === "enable" ? "activate" : body.action;
      if (action === "activate" || action === "rollback") {
        const configs = await listRules(tx);
        const config = configs.find((item) => item.id === request.params.id);
        const targetVersion = action === "rollback" ? body.targetVersion : body.expectedVersion;
        const versions = Array.isArray(config?.versions) ? config.versions as Array<Record<string, unknown>> : [];
        const version = versions.find((item) => Number(item.version) === targetVersion && item.status === "APPROVED");
        const definition = version?.definition && typeof version.definition === "object" && !Array.isArray(version.definition)
          ? version.definition as Record<string, unknown> : {};
        const capabilityId = typeof definition.capabilityId === "string" ? definition.capabilityId : "";
        if (!capabilityId) return { status: 409, body: errorBody("ACTION_REJECTED", "规则版本尚未绑定已登记的数据能力") };
        const dependency = await tx.query(
          `SELECT 1 FROM capabilities capability
            WHERE capability.organization_id = $1 AND capability.project_id = $2
              AND capability.id::text = $3 AND capability.status = 'ACTIVE'
              AND EXISTS (
                SELECT 1 FROM collectors collector
                JOIN collector_versions collector_version
                  ON collector_version.organization_id = collector.organization_id
                 AND collector_version.project_id = collector.project_id
                 AND collector_version.collector_id = collector.id
                 AND collector_version.version = collector.approved_version
                WHERE collector.organization_id = $1 AND collector.project_id = $2
                  AND collector.status = 'ACTIVE' AND collector_version.review_status = 'APPROVED'
                  AND collector_version.definition->>'capabilityId' = capability.id::text
              ) LIMIT 1`,
          [tx.scope.organizationId, tx.scope.projectId, capabilityId],
        );
        if (!dependency.rowCount) return { status: 409, body: errorBody("ACTION_REJECTED", "规则启用前需先启用同范围数据能力及已批准采集器") };
      }
      const row = await setRuleAction(tx, { ruleId: request.params.id, expectedCurrentVersion: body.expectedVersion, action, ...(body.targetVersion !== undefined ? { targetVersion: body.targetVersion } : {}) });
      if (!row) return { status: 409, body: errorBody("ACTION_REJECTED", "规则未审批、版本冲突或目标版本不可运行") };
      await appendAudit(tx, actor, { action: `rule.${body.action}`, objectType: "rule", objectId: request.params.id, outcome: "SUCCEEDED", details: { expectedVersion: body.expectedVersion } });
      return { status: 200, body: row };
    }));
    return response(reply, result);
  });

  app.get("/api/monitor/collectors", async (request) => {
    const actor = requestActor(request);
    const items = await deps.database.transaction(storeScope(actor), (tx) => listCollectors(tx));
    const canManage = actor.roles.includes("admin") || actor.roles.includes("operator");
    return {
      items: canManage ? items : items.map((item) => redactVersionFields(item, ["credentialRef"])),
    };
  });
  app.post<{ Body: ConfigurationBody }>("/api/monitor/collectors", { schema: { body: bodySchema() } }, async (request, reply) => {
    const actor = requestActor(request);
    if (!requireRoles(actor, "admin", "operator")) return denyRole(deps.database, actor, reply, { action: "collector.create", objectType: "collector" });
    const body = request.body;
    const result = await deps.database.transaction(storeScope(actor), (tx) => idempotent(tx, {
      operationType: "monitor.collector.create", requestId: body.requestId, body,
    }, async () => {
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
    const result = await deps.database.transaction(storeScope(actor), (tx) => idempotent(tx, {
      operationType: "monitor.collector.version", requestId: body.requestId, body: { ...body, collectorId: request.params.id },
    }, async () => {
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
      if (body.expectedVersion !== version) return { status: 409, body: errorBody("VERSION_CONFLICT", "审核版本与预期版本不一致") };
      const row = await reviewCollectorVersion(tx, { collectorId: request.params.id, version, decision: body.decision, ...(body.comment !== undefined ? { comment: body.comment } : {}) });
      if (!row) return { status: 409, body: errorBody("REVIEW_CONFLICT", "版本不存在、过期或已经审核") };
      await appendAudit(tx, actor, { action: "collector.review", objectType: "collector", objectId: request.params.id, outcome: "SUCCEEDED", details: { version, decision: body.decision } });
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
      const action = body.action === "enable" ? "activate" : body.action;
      if (action === "activate" || action === "rollback") {
        const targetVersion = action === "rollback" ? body.targetVersion : body.expectedVersion;
        const selected = await tx.query<{ definition: Record<string, unknown> }>(
          `SELECT definition FROM collector_versions
            WHERE organization_id = $1 AND project_id = $2 AND collector_id = $3
              AND version = $4 AND review_status = 'APPROVED'`,
          [tx.scope.organizationId, tx.scope.projectId, request.params.id, targetVersion ?? null],
        );
        const capabilityId = typeof selected.rows[0]?.definition?.capabilityId === "string"
          ? selected.rows[0].definition.capabilityId : "";
        if (!capabilityId) return { status: 409, body: errorBody("ACTION_REJECTED", "采集器版本尚未绑定已登记的数据能力") };
        const capability = await tx.query(
          `SELECT 1 FROM capabilities WHERE organization_id = $1 AND project_id = $2
             AND id::text = $3 AND status = 'ACTIVE'`,
          [tx.scope.organizationId, tx.scope.projectId, capabilityId],
        );
        if (!capability.rowCount) return { status: 409, body: errorBody("ACTION_REJECTED", "采集器绑定的数据能力不存在或未启用") };
      }
      const row = await setCollectorAction(tx, { collectorId: request.params.id, expectedCurrentVersion: body.expectedVersion, action, ...(body.targetVersion !== undefined ? { targetVersion: body.targetVersion } : {}) });
      if (!row) return { status: 409, body: errorBody("ACTION_REJECTED", "采集器未审批、版本冲突或目标版本不可运行") };
      if (action === "activate" || action === "rollback") {
        const approvedVersion = Number(row.approvedVersion ?? row.currentVersion);
        await enqueueJob(tx, {
          id: randomUUID(), kind: "collector.poll", aggregateType: "collector", aggregateId: request.params.id,
          dedupeKey: `collector.poll:${request.params.id}:${approvedVersion}:activation:${randomUUID()}`,
          payload: { collectorId: request.params.id }, priority: 1,
        });
      }
      await appendAudit(tx, actor, { action: `collector.${body.action}`, objectType: "collector", objectId: request.params.id, outcome: "SUCCEEDED", details: { expectedVersion: body.expectedVersion } });
      return { status: 200, body: row };
    }));
    return response(reply, result);
  });
}
