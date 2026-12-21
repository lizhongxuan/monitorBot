import { serviceText } from "./assistant-profile.ts";
import { publicGap } from "./catalog.ts";
import { HEAD_OBJECT } from "../../monitor/github-head.ts";
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";

import type { Actor } from "../../monitor/domain.ts";
import type { StoreTransaction } from "../../monitor/store/types.ts";
import type { MonitorDatabase } from "../../monitor/store/database.ts";
import {
  createOperation,
  createMonitorRequest,
  createMonitorRequestMessage,
  enqueueJob,
  getMonitorRequest,
  getOperation,
  listGaps,
  listMonitorRequestMessages,
  listMonitorRequests,
  recordMonitorRequestClarification,
  setOperationStatus,
  upsertMonitorRequestStatusMessage,
  updateMonitorRequestStatus,
} from "../../monitor/store/repositories.ts";
import { appendAudit, denyRole, errorBody, idempotent, objectBody, requestActor, requestDigest, requireRoles, response, storeScope } from "./shared.ts";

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
  /** Line E: the submitter's own task this monitor is for; its rule is linked to the task. */
  taskId?: string;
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
    ...(row.trialStatus ? { trialStatus: row.trialStatus } : {}),
    version: row.version,
    clarifications,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
  };
}

function publicRequestMessage(row: Record<string, unknown>): Record<string, unknown> | null {
  if (typeof row.id !== "string" || typeof row.content !== "string"
    || !["USER", "ASSISTANT", "SYSTEM"].includes(String(row.role))) return null;
  const metadata = objectBody(row.metadata) ? row.metadata : {};
  const publicMetadata: Record<string, unknown> = {};
  for (const key of ["kind", "operationStatus", "botId", "thread", "draftStatus", "collectorDraftStatus", "capabilityId", "ruleId", "collectorId"]) {
    const value = metadata[key];
    if (typeof value === "string" && value.length <= 500) publicMetadata[key] = value;
  }
  for (const key of ["ruleVersion", "collectorVersion"]) {
    const value = metadata[key];
    if (typeof value === "number" && Number.isInteger(value) && value > 0) publicMetadata[key] = value;
  }
  return {
    id: row.id,
    role: row.role,
    content: (row.role === "USER" ? row.content : serviceText(row.content)).slice(0, 20_000),
    createdBy: typeof row.createdBy === "string" ? row.createdBy.slice(0, 200) : null,
    requestVersion: Number(row.requestVersion),
    operationId: typeof row.operationId === "string" ? row.operationId : null,
    metadata: publicMetadata,
    createdAt: row.createdAt ?? null,
    updatedAt: row.updatedAt ?? null,
  };
}

// Called inside the HTTP or chat turn transaction, after the caller's
// role check and idempotency guard. Registration never starts a trial.
export async function registerDemand(tx: StoreTransaction, actor: Actor,
  body: Omit<RequestBody, "timeWindow"> & { timeWindow: Partial<RequestBody["timeWindow"]> },
  source: "workbench" | "chat") {
  // Line E: only the submitter's own task can own the monitor (checked before anything is written).
  if (body.taskId && !(await tx.query(
    "SELECT 1 FROM monitor_tasks WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4",
    [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId, body.taskId],
  )).rowCount) return null;
  const groupKey = requestDigest({
    ...(source === "chat" ? { description: body.description } : {}),
    // The repository can be shared, but its source authorization belongs to one member.
    ...(body.objectType === HEAD_OBJECT ? { owner: tx.scope.userId } : {}),
    businessDomain: body.businessDomain?.trim() ?? "",
    objectType: body.objectType,
    scope: body.scope,
    timeWindow: body.timeWindow,
    desiredRisk: body.desiredRisk ?? "",
    desiredLatency: body.desiredLatency?.trim() ?? "",
  });

  const saved = await createMonitorRequest(tx, {
    id: randomUUID(), source,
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
  if (body.taskId) {
    await tx.query("UPDATE monitor_requests SET task_id=$4 WHERE organization_id=$1 AND project_id=$2 AND id=$3",
      [tx.scope.organizationId, tx.scope.projectId, saved.id, body.taskId]);
  }
  const item: Record<string, unknown> = { ...publicRequest(saved), ...(body.taskId ? { taskId: body.taskId } : {}) };
  await createMonitorRequestMessage(tx, {
    requestId: String(saved.id),
    role: "USER",
    content: body.description.trim(),
    requestVersion: Number(saved.version),
  });
  await appendAudit(tx, actor, { action: "request.create", objectType: "request", objectId: String(saved.id), outcome: "SUCCEEDED",
    details: { requestId: body.requestId, ...(body.taskId ? { taskId: body.taskId } : {}) } });
  return item;
}

function operationScope(actor: Actor) {
  return storeScope(actor);
}

export async function registerRequestRoutes(app: FastifyInstance, deps: { database: MonitorDatabase }): Promise<void> {
  app.get<{ Querystring: { status?: string } }>("/api/monitor/requests", {
    schema: { querystring: { type: "object", additionalProperties: false, properties: { status: { type: "string", maxLength: 40 } } } },
  }, async (request) => {
    const actor = requestActor(request);
    const items = await deps.database.transaction(storeScope(actor), (tx) => listMonitorRequests(tx, { limit: 200, ...(request.query.status ? { status: request.query.status } : {}) }));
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
          taskId: { type: "string", format: "uuid" },
        },
      },
    },
  }, async (request, reply) => {
    const actor = requestActor(request);
    if (!requireRoles(actor, "admin", "operator")) return denyRole(deps.database, actor, reply, { action: "request.create", objectType: "request" });
    const body = request.body;
    if (!body.title.trim() || !body.description.trim() || !body.objectType.trim()
        || (typeof body.scope === "string" && !body.scope.trim())) {
      return reply.code(400).send(errorBody("REQUEST_INCOMPLETE", "请填写完整的需求、对象和范围。"));
    }
    if (!(Date.parse(body.timeWindow.from) < Date.parse(body.timeWindow.to))) {
      return reply.code(400).send(errorBody("INVALID_WINDOW", "请检查时间范围，结束时间必须晚于开始时间。"));
    }
    const result = await deps.database.transaction(operationScope(actor), async (tx) => idempotent(tx, {
      operationType: "monitor.request.create", requestId: body.requestId, body,
    }, async () => {
      const item = await registerDemand(tx, actor, body, "workbench");
      if (!item) return { status: 404, body: errorBody("TASK_NOT_FOUND", "任务不存在或不是你的任务") };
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
      const gaps = await listGaps(tx, { requestId: request.params.id });
      const messages = await listMonitorRequestMessages(tx, request.params.id);
      return {
        request: publicRequest(row),
        messages: messages.map(publicRequestMessage).filter((message): message is Record<string, unknown> => message !== null),
        gaps: gaps.map(gap=>publicGap(gap,row)),
      };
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
      if (current.status === "CLOSED") return { status:409, body:errorBody("REQUEST_CLOSED","这项监控已删除。") };
      if (current.status === "TRIAGED" && current.trialStatus && current.trialStatus !== "FAILED") {
        return { status: 409, body: errorBody("TRIAL_EXISTS", "已有试跑记录，请刷新查看进度。") };
      }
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
        // Retest F P1-11: keyed by the version after this update (it always moves on). Keyed by the version before
        // it, a retry after a failed trial of a clarification reused that trial's key and every 试跑 answered 500.
        dedupeKey: `request.trial:${request.params.id}:${Number(updated.version)}`,
        payload: { requestId: request.params.id, organizationId: actor.organizationId, projectId: actor.projectId },
        priority: 10,
      });
      await upsertMonitorRequestStatusMessage(tx, {
        requestId: request.params.id,
        content: "试跑已提交，等待执行。",
        requestVersion,
        operationId,
        metadata: { kind: "trial_status", operationStatus: operation.status },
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
      await createMonitorRequestMessage(tx, {
        id: clarificationId,
        requestId: request.params.id,
        role: "USER",
        content: body.answer.trim(),
        requestVersion,
        operationId,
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
      await upsertMonitorRequestStatusMessage(tx, {
        requestId: request.params.id,
        content: "补充答复已提交，正在按更新后的需求重新试跑。",
        requestVersion,
        operationId,
        metadata: { kind: "trial_status", operationStatus: operation.status },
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

  app.post<{ Params: { id: string }; Body: { requestId: string; expectedVersion: number; confirmResubmission: true } }>("/api/monitor/operations/:id/retries", {
    schema: {
      params: { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } } },
      body: {
        type: "object", additionalProperties: false,
        required: ["requestId", "expectedVersion", "confirmResubmission"],
        properties: {
          requestId: { type: "string", minLength: 8, maxLength: 200 },
          expectedVersion: { type: "integer", minimum: 1 },
          confirmResubmission: { const: true },
        },
      },
    },
  }, async (request, reply) => {
    const actor = requestActor(request);
    if (!requireRoles(actor, "admin")) {
      return denyRole(deps.database, actor, reply, {
        action: "operation.bot_manual_retry", objectType: "operation", objectId: request.params.id,
      });
    }
    const body = request.body;
    const result = await deps.database.transaction(storeScope(actor), (tx) => idempotent(tx, {
      operationType: "monitor.operation.bot_manual_retry",
      requestId: body.requestId,
      body: { ...body, operationId: request.params.id },
    }, async () => {
      const selected = await tx.query<{
        operationType: string;
        status: string;
        input: unknown;
        result: unknown;
        error: unknown;
        version: number;
      }>(
        `SELECT operation_type AS "operationType", status, input, result, error, version
           FROM operations
          WHERE organization_id = $1 AND project_id = $2 AND id = $3
          FOR UPDATE`,
        [actor.organizationId, actor.projectId, request.params.id],
      );
      const operation = selected.rows[0];
      if (!operation) return { status: 404, body: errorBody("NOT_FOUND", "操作不存在或不可见") };
      if (Number(operation.version) !== body.expectedVersion) {
        return { status: 409, body: errorBody("VERSION_CONFLICT", "操作状态已变化，请刷新后再试") };
      }
      const previousError = objectBody(operation.error) ? operation.error : {};
      const previousErrorCode = previousError.code;
      if (operation.operationType !== "source.event.evaluate" || operation.status !== "FAILED"
        || !["BOT_BOT_FAILED", "BOT_UNAVAILABLE"].includes(String(previousErrorCode))) {
        return { status: 409, body: errorBody("BOT_RETRY_NOT_ELIGIBLE", "只有已明确失败的 Bot 请求可以手动重试") };
      }

      const input = objectBody(operation.input) ? operation.input : {};
      const savedResult = objectBody(operation.result) ? operation.result : {};
      const plan = objectBody(savedResult.judgmentPlan) ? savedResult.judgmentPlan : {};
      const sourceEventId = typeof savedResult.sourceEventId === "string" ? savedResult.sourceEventId : "";
      const sourceId = typeof plan.sourceId === "string" ? plan.sourceId : "";
      const objectType = typeof plan.objectType === "string" ? plan.objectType : "";
      const objectRef = typeof plan.objectRef === "string" ? plan.objectRef : "";
      if (!sourceEventId || input.sourceEventId !== sourceEventId || plan.sourceEventId !== sourceEventId
        || !sourceId || !objectType || !objectRef || !Array.isArray(plan.targets) || plan.targets.length === 0) {
        return { status: 409, body: errorBody("BOT_RETRY_CONTEXT_MISSING", "操作缺少可复核的来源异常和已保存研判计划") };
      }

      const source = await tx.query<{ id: string }>(
        `SELECT source_row.id::text AS id
           FROM source_events source_row
           JOIN capabilities capability
             ON capability.organization_id = source_row.organization_id
            AND capability.project_id = source_row.project_id
            AND capability.id::text = source_row.source_id
          WHERE source_row.organization_id = $1 AND source_row.project_id = $2
            AND source_row.id = $3 AND source_row.source_id = $4
            AND source_row.object_ref = $5
            AND source_row.payload->>'objectType' = $6
            AND capability.status = 'ACTIVE'
            AND capability.source_type IN ('DATA_SOURCE', 'API')
            AND capability.object_type = $6
          FOR SHARE OF source_row, capability`,
        [actor.organizationId, actor.projectId, sourceEventId, sourceId, objectRef, objectType],
      );
      if (!source.rowCount) {
        return { status: 409, body: errorBody("BOT_RETRY_SOURCE_INACTIVE", "来源已停用或异常不再匹配，不能重发") };
      }

      const pending = await tx.query(
        `SELECT 1 FROM jobs
          WHERE organization_id = $1 AND project_id = $2 AND operation_id = $3
            AND kind = 'source.event.bot_submit' AND status IN ('QUEUED', 'RUNNING')
          LIMIT 1`,
        [actor.organizationId, actor.projectId, request.params.id],
      );
      if (pending.rowCount) {
        return { status: 409, body: errorBody("BOT_RETRY_ALREADY_QUEUED", "该操作已有 Bot 提交任务正在处理") };
      }

      const manualRetryHistory = Array.isArray(savedResult.manualRetryHistory)
        ? savedResult.manualRetryHistory.filter(objectBody).slice(-19) : [];
      const retryAt = new Date().toISOString();
      const nextResult = {
        ...savedResult,
        status: "QUEUED",
        submissionAttempt: 1,
        manualRetryRequestId: body.requestId,
        manualRetryHistory: [...manualRetryHistory, {
          requestId: body.requestId,
          requestedAt: retryAt,
          requestedBy: actor.userId,
          previousErrorCode,
        }],
      };
      const updated = await setOperationStatus(tx, {
        operationId: request.params.id,
        status: "QUEUED",
        expectedVersion: body.expectedVersion,
        result: nextResult,
        error: null,
        progress: { phase: "queued", source: "administrator_manual_retry", requestedAt: retryAt },
      });
      if (!updated) return { status: 409, body: errorBody("VERSION_CONFLICT", "操作状态已变化，请刷新后再试") };

      const queued = await enqueueJob(tx, {
        id: randomUUID(),
        operationId: request.params.id,
        kind: "source.event.bot_submit",
        aggregateType: "source_event",
        aggregateId: sourceEventId,
        dedupeKey: `bot.submit:${request.params.id}:manual:${body.requestId}`,
        payload: { sourceEventId, submissionAttempt: 1, dataRound: 0, manualRetry: true },
        priority: 25,
      });
      if (!queued.inserted) throw new Error("BOT_MANUAL_RETRY_JOB_CONFLICT");
      const version = body.expectedVersion + 1;
      await appendAudit(tx, actor, {
        action: "operation.bot_manual_retry",
        objectType: "operation",
        objectId: request.params.id,
        outcome: "SUCCEEDED",
        details: {
          sourceEventId,
          previousErrorCode,
          requestId: body.requestId,
          confirmResubmission: true,
        },
      });
      return { status: 202, body: { operationId: request.params.id, status: "QUEUED", version } };
    }));
    return response(reply, result);
  });
}
