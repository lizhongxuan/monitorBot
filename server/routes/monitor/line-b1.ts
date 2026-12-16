import type { FastifyInstance } from "fastify";

import { collectorCoverage } from "../../monitor/collector-coverage.ts";
import {
  activateCombination, discardCombination, listCombinations, proposeCombination, replaySourceEvent, rollbackCombination,
  type ActivateResult,
} from "../../monitor/config-combinations.ts";
import { changeStrategy, getStrategy, proposeStrategy, saveStrategy, type StrategyAction, type StrategyMode } from "../../monitor/monitor-strategy.ts";
import type { MonitorDatabase } from "../../monitor/store/database.ts";
import { appendAudit, denyRole, errorBody, idempotent, requestActor, requireRoles, response, storeScope, type HttpResult } from "./shared.ts";

// Line B1 routes: PA-10 strategies, PA-11 rule+collector combinations, PA-13 coverage.
// PA-09 source profiles extend the existing capability routes in catalog.ts.

const uuid = { type: "string", pattern: "^[0-9a-fA-F-]{36}$" } as const;
const idParams = { type: "object", required: ["id"], properties: { id: uuid } } as const;
const requestIdProperty = { type: "string", minLength: 8, maxLength: 200 } as const;

function activationResult(result: ActivateResult): HttpResult {
  if (result.kind === "activated") return { status: 200, body: result.combination };
  if (result.kind === "failed") return { status: 409, body: { ...errorBody("PRECHECK_FAILED", "激活前复验未通过，旧组合继续运行"), combination: result.combination } };
  if (result.kind === "expired") return { status: 409, body: { ...errorBody("CANDIDATE_EXPIRED", "候选已过期，请重新提出"), combination: result.combination } };
  return { status: 409, body: errorBody("COMBINATION_CONFLICT", result.message) };
}

export async function registerLineB1Routes(app: FastifyInstance, deps: { database: MonitorDatabase }): Promise<void> {
  app.get<{ Params: { id: string } }>("/api/monitor/requests/:id/strategy", { schema: { params: idParams } }, async (request, reply) => {
    const actor = requestActor(request);
    const result = await deps.database.transaction(storeScope(actor), async (tx) => {
      const strategy = await getStrategy(tx, request.params.id);
      const proposal = await proposeStrategy(tx, request.params.id);
      return proposal ? { strategy, proposal } : null;
    });
    if (!result) return reply.code(404).send(errorBody("NOT_FOUND", "需求不存在或不可见"));
    return result;
  });

  app.post<{ Params: { id: string }; Body: { requestId: string; expectedVersion?: number; mode?: StrategyMode; cadenceSeconds?: number } }>(
    "/api/monitor/requests/:id/strategy", {
      schema: {
        params: idParams,
        body: {
          type: "object", additionalProperties: false, required: ["requestId"],
          properties: {
            requestId: requestIdProperty, expectedVersion: { type: "integer", minimum: 1 },
            mode: { type: "string", enum: ["SUBSCRIBE", "POLL"] }, cadenceSeconds: { type: "integer", minimum: 10, maximum: 86_400 },
          },
        },
      },
    }, async (request, reply) => {
      const actor = requestActor(request);
      if (!requireRoles(actor, "admin", "operator")) return denyRole(deps.database, actor, reply, { action: "strategy.save", objectType: "request", objectId: request.params.id });
      const body = request.body;
      const result = await deps.database.transaction(storeScope(actor), (tx) => idempotent(tx, {
        operationType: "monitor.strategy.save", requestId: body.requestId, body: { ...body, monitorRequestId: request.params.id },
      }, async () => {
        const saved = await saveStrategy(tx, request.params.id, {
          ...(body.expectedVersion !== undefined ? { expectedVersion: body.expectedVersion } : {}),
          ...(body.mode ? { mode: body.mode } : {}),
          ...(body.cadenceSeconds !== undefined ? { cadenceSeconds: body.cadenceSeconds } : {}),
        });
        if (saved.kind === "not_found") return { status: 404, body: errorBody("NOT_FOUND", "需求不存在或不可见") };
        if (saved.kind === "conflict") return { status: 409, body: errorBody("VERSION_CONFLICT", "策略已更新，请刷新后重试") };
        if (saved.kind === "cancelled") return { status: 409, body: errorBody("STRATEGY_CANCELLED", "监控已取消，请重新登记需求") };
        if (saved.kind === "unavailable") return { status: 422, body: { ...errorBody("STRATEGY_UNAVAILABLE", saved.proposal.reason), proposal: saved.proposal } };
        if (!saved.unchanged) {
          await appendAudit(tx, actor, {
            action: "strategy.save", objectType: "request", objectId: request.params.id, outcome: "SUCCEEDED",
            details: { mode: saved.strategy.mode, chosenBy: saved.strategy.chosenBy, version: saved.strategy.version },
          });
        }
        return { status: 200, body: { ...saved.strategy, unchanged: saved.unchanged } };
      }));
      return response(reply, result);
    });

  app.post<{ Params: { id: string }; Body: { requestId: string; expectedVersion: number; action: StrategyAction } }>(
    "/api/monitor/requests/:id/strategy/actions", {
      schema: {
        params: idParams,
        body: {
          type: "object", additionalProperties: false, required: ["requestId", "expectedVersion", "action"],
          properties: { requestId: requestIdProperty, expectedVersion: { type: "integer", minimum: 1 }, action: { type: "string", enum: ["pause", "resume", "cancel"] } },
        },
      },
    }, async (request, reply) => {
      const actor = requestActor(request);
      if (!requireRoles(actor, "admin", "operator")) return denyRole(deps.database, actor, reply, { action: "strategy.action", objectType: "request", objectId: request.params.id });
      const body = request.body;
      const result = await deps.database.transaction(storeScope(actor), (tx) => idempotent(tx, {
        operationType: "monitor.strategy.action", requestId: body.requestId, body: { ...body, monitorRequestId: request.params.id },
      }, async () => {
        const changed = await changeStrategy(tx, request.params.id, { expectedVersion: body.expectedVersion, action: body.action });
        if (changed.kind === "not_found") return { status: 404, body: errorBody("NOT_FOUND", "还没有保存的策略") };
        if (changed.kind === "conflict") return { status: 409, body: errorBody("STRATEGY_CONFLICT", changed.reason) };
        await appendAudit(tx, actor, {
          action: `strategy.${body.action}`, objectType: "request", objectId: request.params.id, outcome: "SUCCEEDED",
          details: { status: changed.strategy.status, version: changed.strategy.version },
        });
        return { status: 200, body: changed.strategy };
      }));
      return response(reply, result);
    });

  app.get<{ Params: { id: string } }>("/api/monitor/rules/:id/combinations", { schema: { params: idParams } }, async (request) => {
    const actor = requestActor(request);
    return { items: await deps.database.transaction(storeScope(actor), (tx) => listCombinations(tx, request.params.id)) };
  });

  app.post<{ Params: { id: string }; Body: { requestId: string; ruleVersion: number; collectorId: string; collectorVersion: number; ttlMinutes?: number } }>(
    "/api/monitor/rules/:id/combinations", {
      schema: {
        params: idParams,
        body: {
          type: "object", additionalProperties: false, required: ["requestId", "ruleVersion", "collectorId", "collectorVersion"],
          properties: {
            requestId: requestIdProperty, ruleVersion: { type: "integer", minimum: 1 }, collectorId: uuid,
            collectorVersion: { type: "integer", minimum: 1 }, ttlMinutes: { type: "integer", minimum: 1, maximum: 10_080 },
          },
        },
      },
    }, async (request, reply) => {
      const actor = requestActor(request);
      if (!requireRoles(actor, "admin")) return denyRole(deps.database, actor, reply, { action: "combination.propose", objectType: "rule", objectId: request.params.id });
      const body = request.body;
      const result = await deps.database.transaction(storeScope(actor), (tx) => idempotent(tx, {
        operationType: "monitor.combination.propose", requestId: body.requestId, body: { ...body, ruleId: request.params.id },
      }, async () => {
        const proposed = await proposeCombination(tx, {
          ruleId: request.params.id, ruleVersion: body.ruleVersion, collectorId: body.collectorId, collectorVersion: body.collectorVersion,
          ...(body.ttlMinutes !== undefined ? { ttlMinutes: body.ttlMinutes } : {}),
        });
        if (proposed.kind === "rejected") return { status: proposed.code === "NOT_FOUND" ? 404 : 409, body: errorBody(proposed.code, proposed.message) };
        await appendAudit(tx, actor, {
          action: "combination.propose", objectType: "rule", objectId: request.params.id, outcome: "SUCCEEDED",
          details: { combinationId: proposed.combination.id, ruleVersion: body.ruleVersion, collectorVersion: body.collectorVersion },
        });
        return { status: 201, body: proposed.combination };
      }));
      return response(reply, result);
    });

  app.post<{ Params: { id: string }; Body: { requestId: string; expectedVersion: number; action: "activate" | "discard" } }>(
    "/api/monitor/combinations/:id/actions", {
      schema: {
        params: idParams,
        body: {
          type: "object", additionalProperties: false, required: ["requestId", "expectedVersion", "action"],
          properties: { requestId: requestIdProperty, expectedVersion: { type: "integer", minimum: 1 }, action: { type: "string", enum: ["activate", "discard"] } },
        },
      },
    }, async (request, reply) => {
      const actor = requestActor(request);
      if (!requireRoles(actor, "admin")) return denyRole(deps.database, actor, reply, { action: "combination.action", objectType: "combination", objectId: request.params.id });
      const body = request.body;
      const result = await deps.database.transaction(storeScope(actor), (tx) => idempotent(tx, {
        operationType: "monitor.combination.action", requestId: body.requestId, body: { ...body, combinationId: request.params.id },
      }, async () => {
        if (body.action === "discard") {
          const discarded = await discardCombination(tx, request.params.id);
          // Retest F P2: a discard is in the audit trail like every other combination action.
          if (discarded) await appendAudit(tx, actor, { action: "combination.discard", objectType: "combination", objectId: request.params.id, outcome: "SUCCEEDED" });
          return discarded ? { status: 200, body: discarded } : { status: 409, body: errorBody("COMBINATION_CONFLICT", "只有候选组合可以放弃") };
        }
        const activated = await activateCombination(tx, request.params.id, { expectedVersion: body.expectedVersion });
        await appendAudit(tx, actor, {
          action: "combination.activate", objectType: "combination", objectId: request.params.id,
          outcome: activated.kind === "activated" ? "SUCCEEDED" : "FAILED", details: { result: activated.kind },
        });
        return activationResult(activated);
      }));
      return response(reply, result);
    });

  app.post<{ Params: { id: string }; Body: { requestId: string } }>("/api/monitor/rules/:id/combinations/rollback", {
    schema: { params: idParams, body: { type: "object", additionalProperties: false, required: ["requestId"], properties: { requestId: requestIdProperty } } },
  }, async (request, reply) => {
    const actor = requestActor(request);
    if (!requireRoles(actor, "admin")) return denyRole(deps.database, actor, reply, { action: "combination.rollback", objectType: "rule", objectId: request.params.id });
    const result = await deps.database.transaction(storeScope(actor), (tx) => idempotent(tx, {
      operationType: "monitor.combination.rollback", requestId: request.body.requestId, body: { ruleId: request.params.id },
    }, async () => {
      const rolledBack = await rollbackCombination(tx, request.params.id);
      await appendAudit(tx, actor, {
        action: "combination.rollback", objectType: "rule", objectId: request.params.id,
        outcome: rolledBack.kind === "activated" ? "SUCCEEDED" : "FAILED", details: { result: rolledBack.kind },
      });
      return activationResult(rolledBack);
    }));
    return response(reply, result);
  });

  app.get<{ Params: { id: string } }>("/api/monitor/source-events/:id/replay", { schema: { params: idParams } }, async (request, reply) => {
    const actor = requestActor(request);
    const replay = await deps.database.transaction(storeScope(actor), (tx) => replaySourceEvent(tx, request.params.id));
    return replay ?? reply.code(404).send(errorBody("NOT_FOUND", "来源事件不存在或不可见"));
  });

  app.get<{ Params: { id: string } }>("/api/monitor/collectors/:id/coverage", { schema: { params: idParams } }, async (request, reply) => {
    const actor = requestActor(request);
    const coverage = await deps.database.transaction(storeScope(actor), (tx) => collectorCoverage(tx, request.params.id));
    return coverage ?? reply.code(404).send(errorBody("NOT_FOUND", "采集器不存在或不可见"));
  });
}
