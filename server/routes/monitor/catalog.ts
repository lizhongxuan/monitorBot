import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";

import type { Actor } from "../../monitor/domain.ts";
import { hasRole } from "../../monitor/auth.ts";
import type { MonitorDatabase } from "../../monitor/store/database.ts";
import { validateInputContract } from "../../monitor/connector-parameters.ts";
import { createOperation, enqueueJob, listCapabilities, listGaps, upsertCapability, upsertGap } from "../../monitor/store/repositories.ts";
import { appendAudit, denyRole, errorBody, idempotent, requestActor, requireRoles, response, storeScope } from "./shared.ts";

interface CapabilityBody {
  requestId: string;
  name: string;
  domain?: string;
  objectType?: string;
  tags?: string[];
  scope?: string | Record<string, unknown>;
  freshnessSeconds?: number;
  status?: "AVAILABLE" | "LIMITED" | "UNAVAILABLE";
  sourceType: "DATA_SOURCE" | "API" | "TOOL" | "SKILL" | "OTHER";
  sourceRef?: string;
  inputContract?: Record<string, unknown>;
  outputContract?: Record<string, unknown>;
  credentialRef?: string;
}

function publicCapability(row: Record<string, unknown>, canViewSkillRefs: boolean): Record<string, unknown> {
  const { credentialRef: _credentialRef, sourceRef, ...safe } = row;
  const status = row.status === "ACTIVE" ? "AVAILABLE" : row.status;
  const storedScope = row.scope;
  const scope = typeof storedScope === "string"
    ? storedScope
    : storedScope && typeof storedScope === "object" && "description" in storedScope
      ? String((storedScope as Record<string, unknown>).description ?? "")
      : "";
  return {
    ...safe,
    ...(canViewSkillRefs && row.sourceType === "SKILL" && typeof sourceRef === "string" ? { skillRef: sourceRef } : {}),
    scope,
    status,
  };
}

function publicGap(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: row.id,
    title: row.title,
    reason: row.reason,
    impact: row.impact,
    recommendation: row.recommendation,
    status: row.status,
    requestIds: row.requestIds,
    version: row.version,
    updatedAt: row.updatedAt,
  };
}

function actorScope(actor: Actor) {
  return storeScope(actor);
}

const capabilityProperties = {
  requestId: { type: "string", minLength: 8, maxLength: 200 },
  name: { type: "string", minLength: 1, maxLength: 240 },
  domain: { type: "string", maxLength: 200 },
  objectType: { type: "string", maxLength: 120 },
  tags: { type: "array", maxItems: 30, items: { type: "string", maxLength: 80 } },
  scope: { oneOf: [{ type: "string", maxLength: 240 }, { type: "object", additionalProperties: true }] },
  freshnessSeconds: { type: "integer", minimum: 1, maximum: 31_536_000 },
  status: { type: "string", enum: ["AVAILABLE", "LIMITED", "UNAVAILABLE"] },
        sourceType: { type: "string", enum: ["DATA_SOURCE", "API", "TOOL", "SKILL", "OTHER", "api", "tool", "skill", "sample"] },
  sourceRef: { type: "string", maxLength: 500 },
  inputContract: { type: "object", additionalProperties: true },
  outputContract: { type: "object", additionalProperties: true },
  credentialRef: { type: "string", maxLength: 500 },
};

export async function registerCatalogRoutes(app: FastifyInstance, deps: { database: MonitorDatabase }): Promise<void> {
  app.get<{ Querystring: { domain?: string; objectType?: string; status?: string } }>("/api/monitor/capabilities", {
    schema: {
      querystring: {
        type: "object", additionalProperties: false,
        properties: { domain: { type: "string", maxLength: 200 }, objectType: { type: "string", maxLength: 120 }, status: { type: "string", maxLength: 40 } },
      },
    },
  }, async (request) => {
    const actor = requestActor(request);
    const canViewSkillRefs = hasRole(actor, "admin", "operator", "reviewer");
    const items = await deps.database.transaction(actorScope(actor), (tx) => listCapabilities(tx, {
      limit: 200,
      ...(request.query.domain ? { domain: request.query.domain } : {}),
      ...(request.query.objectType ? { objectType: request.query.objectType } : {}),
    }));
    return { items: items.map((item) => publicCapability(item, canViewSkillRefs)) };
  });

  app.post<{ Body: CapabilityBody }>("/api/monitor/capabilities", {
    schema: {
      body: {
        type: "object", additionalProperties: false, required: ["requestId", "name", "sourceType"],
        properties: capabilityProperties,
      },
    },
  }, async (request, reply) => {
    const actor = requestActor(request);
    if (!requireRoles(actor, "admin")) return denyRole(deps.database, actor, reply, { action: "capability.create", objectType: "capability" });
    const body = request.body;
    if (body.inputContract !== undefined) {
      const contract = validateInputContract(body.inputContract);
      if (!contract.ok) {
        return reply.code(422).send(errorBody("CONNECTOR_CONTRACT_INVALID", "数据连接器 inputContract 不符合支持的安全结构"));
      }
    }
    const result = await deps.database.transaction(actorScope(actor), async (tx) => idempotent(tx, {
      operationType: "monitor.capability.create",
      requestId: body.requestId,
      body,
    }, async () => {
      const row = await upsertCapability(tx, {
        id: randomUUID(),
        name: body.name.trim(),
        ...(body.domain !== undefined ? { businessDomain: body.domain.trim() } : {}),
        ...(body.objectType !== undefined ? { objectType: body.objectType.trim() } : {}),
        ...(body.tags !== undefined ? { tags: body.tags } : {}),
        ...(body.scope !== undefined ? { scope: typeof body.scope === "string" ? { description: body.scope.trim() } : body.scope } : {}),
        ...(body.freshnessSeconds !== undefined ? { freshnessSeconds: body.freshnessSeconds } : {}),
        sourceType: ({ api: "API", tool: "TOOL", skill: "SKILL", sample: "DATA_SOURCE" } as Record<string, string>)[body.sourceType] ?? body.sourceType,
        ...(body.sourceRef !== undefined ? { sourceRef: body.sourceRef } : {}),
        ...(body.inputContract !== undefined ? { inputContract: body.inputContract } : {}),
        ...(body.outputContract !== undefined ? { outputContract: body.outputContract } : {}),
        ...(body.credentialRef !== undefined ? { credentialRef: body.credentialRef } : {}),
        status: body.status === "UNAVAILABLE" ? "UNAVAILABLE" : "ACTIVE",
      });
      const item = publicCapability(row, true);
      await appendAudit(tx, actor, { action: "capability.create", objectType: "capability", objectId: String(row.id), outcome: "SUCCEEDED", details: { requestId: body.requestId } });
      return { status: 201, body: item };
    }));
    return response(reply, result);
  });

  app.get("/api/monitor/gaps", async (request) => {
    const actor = requestActor(request);
    const items = await deps.database.transaction(actorScope(actor), (tx) => listGaps(tx, { limit: 200 }));
    return { items: items.map(publicGap) };
  });

  app.post<{ Params: { id: string }; Body: { requestId: string; expectedVersion?: number } }>("/api/monitor/gaps/:id/rechecks", {
    schema: {
      params: { type: "object", required: ["id"], properties: { id: { type: "string", pattern: "^[0-9a-fA-F-]{36}$" } } },
      body: {
        type: "object", additionalProperties: false, required: ["requestId"],
        properties: { requestId: { type: "string", minLength: 8, maxLength: 200 }, expectedVersion: { type: "integer", minimum: 1 } },
      },
    },
  }, async (request, reply) => {
    const actor = requestActor(request);
    if (!requireRoles(actor, "admin", "operator")) return denyRole(deps.database, actor, reply, { action: "gap.recheck", objectType: "gap", objectId: request.params.id });
    const body = request.body;
    const result = await deps.database.transaction(actorScope(actor), async (tx) => idempotent(tx, {
      operationType: "monitor.gap.recheck", requestId: body.requestId,
      body: { ...body, gapId: request.params.id },
    }, async () => {
      const gaps = await listGaps(tx, { limit: 200 });
      const gap = gaps.find((item) => item.id === request.params.id);
      if (!gap) return { status: 404, body: errorBody("NOT_FOUND", "缺口不存在或不可见") };
      if (body.expectedVersion !== undefined && Number(gap.version) !== body.expectedVersion) {
        return { status: 409, body: errorBody("VERSION_CONFLICT", "缺口已更新，请刷新后重试") };
      }
      const requestIds = Array.isArray(gap.requestIds) ? gap.requestIds.filter((value): value is string => typeof value === "string") : [];
      await upsertGap(tx, {
        id: String(gap.id), gapKey: String(gap.gapKey), kind: String(gap.kind), title: String(gap.title),
        reason: String(gap.reason), impact: String(gap.impact ?? ""), recommendation: String(gap.recommendation ?? ""),
        relatedRequestIds: requestIds, evidence: Array.isArray(gap.evidence) ? gap.evidence : [], status: "RECHECKING",
      });
      const operationId = randomUUID();
      const operation = await createOperation(tx, {
        id: operationId,
        operationType: "gap.recheck",
        input: { gapId: request.params.id, requestIds },
      });
      await enqueueJob(tx, {
        id: randomUUID(), operationId, kind: "gap.recheck", aggregateType: "gap", aggregateId: request.params.id,
        dedupeKey: `gap.recheck:${request.params.id}:${Number(gap.version)}`,
        payload: { gapId: request.params.id }, priority: 8,
      });
      await appendAudit(tx, actor, { action: "gap.recheck", objectType: "gap", objectId: request.params.id, outcome: "SUCCEEDED", details: { operationId } });
      return { status: 202, body: { operationId: operation.id, status: operation.status } };
    }));
    return response(reply, result);
  });
}
