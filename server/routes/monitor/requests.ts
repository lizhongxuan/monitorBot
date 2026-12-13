import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";

import type { Actor } from "../../monitor/domain.ts";
import type { MonitorDatabase } from "../../monitor/store/database.ts";
import {
  createOperation,
  createMonitorRequest,
  enqueueJob,
  getMonitorRequest,
  getOperation,
  listGaps,
  listMonitorRequests,
  recordMonitorRequestClarification,
  updateMonitorRequestStatus,
} from "../../monitor/store/repositories.ts";
import { appendAudit, denyRole, errorBody, idempotent, requestActor, requestDigest, requireRoles, response, storeScope } from "./shared.ts";

interface RequestBody {
  requestId: string;
  title: string;
  description: string;
  businessDomain?: string;
  objectType: string;
  scope: string | Record<string, unknown>;
  timeWindow: { from: string; to: string };
  desiredRisk?: string;
  desiredLatency?: string;
}

function publicRequest(row: Record<string, unknown>): Record<string, unknown> {
  const status = row.status === "TRIAGED" ? "TRIALING" : row.status === "NEEDS_CLARIFICATION" ? "GAPS" : row.status;
  const storedScope = row.scope;
  const scope = typeof storedScope === "string"
    ? storedScope
    : storedScope && typeof storedScope === "object" && "description" in storedScope
      ? String((storedScope as Record<string, unknown>).description ?? "")
      : "";
  const clarifications = Array.isArray(row.clarifications)
    ? row.clarifications.slice(-50).flatMap((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return [];
      const clarification = item as Record<string, unknown>;
      if (typeof clarification.id !== "string" || typeof clarification.answer !== "string") return [];
      return [{
        id: clarification.id,
        answer: clarification.answer.slice(0, 20_000),
        submittedBy: typeof clarification.submittedBy === "string" ? clarification.submittedBy.slice(0, 200) : "",
        submittedAt: clarification.submittedAt ?? null,
      }];
    })
    : [];
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    businessDomain: row.businessDomain,
    objectType: row.objectType,
    scope,
    timeWindow: row.timeWindow,
    status,
    version: row.version,
    clarifications,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
  };
}

function operationScope(actor: Actor) {
  return storeScope(actor);
}

export async function registerRequestRoutes(app: FastifyInstance, deps: { database: MonitorDatabase }): Promise<void> {
  app.get<{ Querystring: { status?: string } }>("/api/monitor/requests", {
    schema: { querystring: { type: "object", additionalProperties: false, properties: { status: { type: "string", maxLength: 40 } } } },
  }, async (request) => {
    const actor = requestActor(request);
    const items = await deps.database.transaction(storeScope(actor), (tx) => listMonitorRequests(tx, { limit: 200 }));
    return { items: items.map(publicRequest) };
  });

  app.post<{ Body: RequestBody }>("/api/monitor/requests", {
    schema: {
      body: {
        type: "object", additionalProperties: false,
        required: ["requestId", "title", "description", "objectType", "scope", "timeWindow"],
        properties: {
          requestId: { type: "string", minLength: 8, maxLength: 200 },
          title: { type: "string", minLength: 1, maxLength: 240 },
          description: { type: "string", minLength: 1, maxLength: 20_000 },
          businessDomain: { type: "string", maxLength: 200 },
          objectType: { type: "string", minLength: 1, maxLength: 120 },
          scope: { oneOf: [{ type: "string", minLength: 1, maxLength: 240 }, { type: "object", additionalProperties: true }] },
          timeWindow: {
            type: "object", additionalProperties: false, required: ["from", "to"],
            properties: { from: { type: "string", minLength: 1, maxLength: 80 }, to: { type: "string", minLength: 1, maxLength: 80 } },
          },
          desiredRisk: { type: "string", maxLength: 2_000 },
          desiredLatency: { type: "string", maxLength: 200 },
        },
      },
    },
  }, async (request, reply) => {
    const actor = requestActor(request);
    if (!requireRoles(actor, "admin", "operator")) return denyRole(deps.database, actor, reply, { action: "request.create", objectType: "request" });
    const body = request.body;
    const groupKey = requestDigest({
      objectType: body.objectType,
      scope: body.scope,
      timeWindow: body.timeWindow,
      desiredRisk: body.desiredRisk ?? "",
    });

    const result = await deps.database.transaction(operationScope(actor), async (tx) => idempotent(tx, {
      operationType: "monitor.request.create", requestId: body.requestId, body,
    }, async () => {
      const saved = await createMonitorRequest(tx, {
        id: randomUUID(),
        title: body.title.trim(),
        description: body.description.trim(),
        ...(body.businessDomain !== undefined ? { businessDomain: body.businessDomain.trim() } : {}),
        objectType: body.objectType.trim(),
        scope: typeof body.scope === "string" ? { description: body.scope.trim() } : body.scope,
        timeWindow: body.timeWindow,
        ...(body.desiredRisk !== undefined ? { desiredRisk: body.desiredRisk.trim() } : {}),
        ...(body.desiredLatency !== undefined ? { desiredLatency: body.desiredLatency.trim() } : {}),
        groupKey,
      });
      const item = publicRequest(saved);
      await appendAudit(tx, actor, { action: "request.create", objectType: "request", objectId: String(saved.id), outcome: "SUCCEEDED", details: { requestId: body.requestId } });
      return { status: 201, body: item };
    }));
    return response(reply, result);
  });

  app.get<{ Params: { id: string } }>("/api/monitor/requests/:id", {
    schema: { params: { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } } } },
  }, async (request, reply) => {
    const actor = requestActor(request);
    const result = await deps.database.transaction(storeScope(actor), async (tx) => {
      const row = await getMonitorRequest(tx, request.params.id);
      if (!row) return null;
      const gaps = await listGaps(tx, { limit: 200 });
      return { request: publicRequest(row), gaps: gaps.filter((gap) => Array.isArray(gap.requestIds) && gap.requestIds.includes(request.params.id)) };
    });
    if (!result) return reply.code(404).send(errorBody("NOT_FOUND", "需求不存在或不可见", request.id));
    return result;
  });

  app.post<{ Params: { id: string }; Body: { requestId: string } }>("/api/monitor/requests/:id/trials", {
    schema: {
      params: { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } } },
      body: { type: "object", additionalProperties: false, required: ["requestId"], properties: { requestId: { type: "string", minLength: 8, maxLength: 200 } } },
    },
  }, async (request, reply) => {
    const actor = requestActor(request);
    if (!requireRoles(actor, "admin", "operator")) return denyRole(deps.database, actor, reply, { action: "request.trial", objectType: "request", objectId: request.params.id });
    const body = request.body;
    const result = await deps.database.transaction(storeScope(actor), async (tx) => idempotent(tx, {
      operationType: "monitor.request.trial", requestId: body.requestId, body: { requestId: body.requestId, requestIdResource: request.params.id },
    }, async () => {
      const current = await getMonitorRequest(tx, request.params.id);
      if (!current) return { status: 404, body: errorBody("NOT_FOUND", "需求不存在或不可见") };
      const requestVersion = Number(current.version);
      const updated = await updateMonitorRequestStatus(tx, { id: request.params.id, status: "TRIAGED", expectedVersion: requestVersion });
      if (!updated) return { status: 409, body: errorBody("VERSION_CONFLICT", "需求已被其他操作更新") };
      const operationId = randomUUID();
      const operation = await createOperation(tx, {
        id: operationId,
        operationType: "request.trial",
        input: { requestId: request.params.id, requestVersion },
      });
      await enqueueJob(tx, {
        id: randomUUID(),
        operationId,
        kind: "request.trial",
        aggregateType: "request",
        aggregateId: request.params.id,
        dedupeKey: `request.trial:${request.params.id}:${requestVersion}`,
        payload: { requestId: request.params.id, organizationId: actor.organizationId, projectId: actor.projectId },
        priority: 10,
      });
      await appendAudit(tx, actor, { action: "request.trial", objectType: "request", objectId: request.params.id, outcome: "SUCCEEDED", details: { operationId } });
      return { status: 202, body: { operationId: operation.id, status: operation.status } };
    }));
    return response(reply, result);
  });

  app.post<{ Params: { id: string }; Body: { requestId: string; answer: string } }>("/api/monitor/requests/:id/clarifications", {
    schema: {
      params: { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } } },
      body: {
        type: "object", additionalProperties: false, required: ["requestId", "answer"],
        properties: {
          requestId: { type: "string", minLength: 8, maxLength: 200 },
          answer: { type: "string", minLength: 1, maxLength: 20_000 },
        },
      },
    },
  }, async (request, reply) => {
    const actor = requestActor(request);
    if (!requireRoles(actor, "admin", "operator")) return denyRole(deps.database, actor, reply, {
      action: "request.clarify", objectType: "request", objectId: request.params.id,
    });
    const body = request.body;
    if (!body.answer.trim()) return reply.code(400).send(errorBody("ANSWER_REQUIRED", "补充内容不能为空", request.id));
    const result = await deps.database.transaction(storeScope(actor), async (tx) => idempotent(tx, {
      operationType: "monitor.request.clarify",
      requestId: body.requestId,
      body: { requestId: body.requestId, requestIdResource: request.params.id, answer: body.answer },
    }, async () => {
      const current = await getMonitorRequest(tx, request.params.id);
      if (!current) return { status: 404, body: errorBody("NOT_FOUND", "需求不存在或不可见") };
      if (!(["GAPS", "NEEDS_CLARIFICATION"].includes(String(current.status)))) {
        return { status: 409, body: errorBody("NOT_WAITING_FOR_CLARIFICATION", "当前需求没有待补充的缺口") };
      }
      const clarificationId = randomUUID();
      const updated = await recordMonitorRequestClarification(tx, {
        id: request.params.id,
        expectedVersion: Number(current.version),
        clarificationId,
        answer: body.answer.trim(),
      });
      if (!updated) return { status: 409, body: errorBody("VERSION_CONFLICT", "需求已被其他操作更新") };
      const requestVersion = Number(updated.version);
      const operationId = randomUUID();
      const operation = await createOperation(tx, {
        id: operationId,
        operationType: "request.trial",
        input: { requestId: request.params.id, requestVersion, clarificationId },
      });
      await enqueueJob(tx, {
        id: randomUUID(),
        operationId,
        kind: "request.trial",
        aggregateType: "request",
        aggregateId: request.params.id,
        dedupeKey: `request.trial:${request.params.id}:${requestVersion}`,
        payload: { requestId: request.params.id, organizationId: actor.organizationId, projectId: actor.projectId },
        priority: 10,
      });
      await appendAudit(tx, actor, {
        action: "request.clarify", objectType: "request", objectId: request.params.id, outcome: "SUCCEEDED",
        details: { clarificationId, operationId, requestVersion },
      });
      return { status: 202, body: {
        requestId: request.params.id, clarificationId, operationId, status: operation.status, requestVersion,
      } };
    }));
    return response(reply, result);
  });

  app.get<{ Params: { id: string } }>("/api/monitor/operations/:id", {
    schema: { params: { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } } } },
  }, async (request, reply) => {
    const actor = requestActor(request);
    const row = await deps.database.transaction(storeScope(actor), (tx) => getOperation(tx, request.params.id));
    if (!row) return reply.code(404).send(errorBody("NOT_FOUND", "操作不存在或不可见", request.id));
    return {
      operationId: row.id,
      type: row.operation_type,
      status: row.status,
      input: row.input,
      result: row.result,
      error: row.error,
      progress: row.progress,
      version: row.version,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      completedAt: row.completed_at,
    };
  });
}
