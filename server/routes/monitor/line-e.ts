import type { FastifyInstance } from "fastify";

import type { AppConfig } from "../../config.ts";
import { createRemapGrant, listRemapGrants, listRemapRuns, revokeRemapGrant } from "../../monitor/field-remap.ts";
import { latestPatrol, listFaults } from "../../monitor/patrol.ts";
import type { MonitorDatabase } from "../../monitor/store/database.ts";
import type { CreateFieldRemapGrantBody, RevokeFieldRemapGrantBody } from "../../../web/monitor/src/patrol-contract.ts";
import { appendAudit, denyRole, errorBody, idempotent, requestActor, requireRoles, response, storeScope } from "./shared.ts";

// Line E routes: PA-16 patrol and faults, PA-17 field-remap grants and runs.

const uuid = { type: "string", pattern: "^[0-9a-fA-F-]{36}$" } as const;
const idParams = { type: "object", required: ["id"], properties: { id: uuid } } as const;
const requestIdProperty = { type: "string", minLength: 8, maxLength: 200 } as const;

// A grant widens what runs without asking. In personal mode the auth.ts
// onRequest hook already requires the local browser cookie for every write,
// so this route needs no check of its own (see auth.test.ts / line-e-http.test.ts).

export async function registerLineERoutes(app: FastifyInstance, deps: { config: AppConfig; database: MonitorDatabase }): Promise<void> {
  app.get<{ Querystring: { status?: "OPEN" | "RECOVERED" } }>("/api/monitor/patrol", {
    schema: { querystring: { type: "object", additionalProperties: false, properties: { status: { type: "string", enum: ["OPEN", "RECOVERED"] } } } },
  }, async (request) => {
    const actor = requestActor(request);
    return deps.database.transaction(storeScope(actor), async (tx) => ({
      latest: await latestPatrol(tx), faults: await listFaults(tx, request.query.status),
    }));
  });

  app.get<{ Params: { id: string } }>("/api/monitor/patrol/faults/:id/remap-runs", { schema: { params: idParams } }, async (request) => {
    const actor = requestActor(request);
    return { items: await deps.database.transaction(storeScope(actor), (tx) => listRemapRuns(tx, request.params.id)) };
  });

  app.get<{ Params: { id: string } }>("/api/monitor/rules/:id/field-remap-grants", { schema: { params: idParams } }, async (request) => {
    const actor = requestActor(request);
    return { items: await deps.database.transaction(storeScope(actor), (tx) => listRemapGrants(tx, request.params.id)) };
  });

  app.post<{ Params: { id: string }; Body: CreateFieldRemapGrantBody }>("/api/monitor/rules/:id/field-remap-grants", {
    schema: {
      params: idParams,
      body: {
        type: "object", additionalProperties: false, required: ["requestId", "fields"],
        properties: {
          requestId: requestIdProperty,
          fields: { type: "array", minItems: 1, maxItems: 20, uniqueItems: true, items: { type: "string", minLength: 1, maxLength: 200 } },
        },
      },
    },
  }, async (request, reply) => {
    const actor = requestActor(request);
    if (!requireRoles(actor, "admin")) return denyRole(deps.database, actor, reply, { action: "field_remap.grant", objectType: "rule", objectId: request.params.id });
    const body = request.body;
    const result = await deps.database.transaction(storeScope(actor), (tx) => idempotent(tx, {
      operationType: "monitor.field_remap.grant", requestId: body.requestId, body: { ...body, ruleId: request.params.id },
    }, async () => {
      const created = await createRemapGrant(tx, { ruleId: request.params.id, fields: body.fields });
      if (created.kind === "rejected") return { status: created.code === "NOT_FOUND" ? 404 : 409, body: errorBody(created.code, created.message) };
      await appendAudit(tx, actor, { action: "field_remap.grant", objectType: "rule", objectId: request.params.id, outcome: "SUCCEEDED",
        details: { grantId: created.grant.id } });
      return { status: 201, body: created.grant };
    }));
    return response(reply, result);
  });

  app.post<{ Params: { id: string }; Body: RevokeFieldRemapGrantBody }>("/api/monitor/field-remap-grants/:id/revoke", {
    schema: { params: idParams, body: { type: "object", additionalProperties: false, required: ["requestId"], properties: { requestId: requestIdProperty } } },
  }, async (request, reply) => {
    const actor = requestActor(request);
    if (!requireRoles(actor, "admin", "operator")) return denyRole(deps.database, actor, reply, { action: "field_remap.revoke", objectType: "grant", objectId: request.params.id });
    const result = await deps.database.transaction(storeScope(actor), (tx) => idempotent(tx, {
      operationType: "monitor.field_remap.revoke", requestId: request.body.requestId, body: { grantId: request.params.id },
    }, async () => {
      const revoked = await revokeRemapGrant(tx, request.params.id);
      // Retest F P2: revoking a standing permission is audited as granting it was.
      if (revoked) await appendAudit(tx, actor, { action: "field_remap.revoke", objectType: "grant", objectId: request.params.id, outcome: "SUCCEEDED" });
      return revoked ? { status: 200, body: revoked } : { status: 409, body: errorBody("GRANT_NOT_ACTIVE", "预授权不存在或已撤销") };
    }));
    return response(reply, result);
  });
}
