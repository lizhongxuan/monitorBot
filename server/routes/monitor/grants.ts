import type { FastifyInstance } from "fastify";
import type { AppConfig } from "../../config.ts";
import type { MonitorDatabase } from "../../monitor/store/database.ts";
import type { StoreTransaction } from "../../monitor/store/types.ts";
import { listGrants, ensureTaskGrant, revokeGrantAndCancelQueued, type GrantBounds } from "../../monitor/authorization.ts";
import { denyRole, requestActor, requireRoles, storeScope } from "./shared.ts";
import { strictKeys } from "./tasks.ts";

type Deps = { config: AppConfig; database: MonitorDatabase };

const uuid = { type: "string", format: "uuid" };

// PA-02b grants. Creating one only opens a scope.expand confirmation; the
// grant exists once the owner approves it with
// POST /tasks/:taskId/confirmations/:confirmationId {behavior:"allow"}.
export async function registerGrantRoutes(app: FastifyInstance, { database }: Deps) {
  await app.register(async routes => {
    routes.addHook("preHandler", async (request, reply) => {
      const actor = requestActor(request);
      reply.header("Cache-Control", "no-store");
      if (!requireRoles(actor, "operator", "admin", "reviewer"))
        return denyRole(database, actor, reply, { action: "grant.access", objectType: "grant" });
    });
    const tx = <T>(request: Parameters<typeof requestActor>[0], work: (tx: StoreTransaction) => Promise<T>) =>
      database.transaction(storeScope(requestActor(request)), work);

    routes.get<{ Querystring: { taskId?: string } }>("/api/monitor/grants", {
      schema: { querystring: { type: "object", additionalProperties: false, properties: { taskId: uuid } } },
    }, async request => tx(request, t => listGrants(t, request.query.taskId)));

    routes.post<{ Body: { taskId: string; kind: string; scope: unknown; expiresInMs?: number } & GrantBounds }>("/api/monitor/grants", {
      preValidation: strictKeys(["taskId", "kind", "scope", "expiresInMs", "mode", "cadenceSeconds", "maxUses", "resourceRef", "accountRef", "purpose"]),
      schema: { body: { type: "object", additionalProperties: false, required: ["taskId", "kind", "scope"], properties: {
        taskId: uuid, kind: { enum: ["path", "project", "action"] },
        // Validated field by field in normalizeGrantScope (unknown keys are refused there).
        scope: { type: "object" },
        mode: { enum: ["once", "continuous"] },
        maxUses: {type:"integer", minimum:1,maximum:2147483647},
        cadenceSeconds: {type:"integer",minimum:1,maximum:604800},
        accountRef: {type:"string",minLength:1,maxLength:200},
        resourceRef: {type:"string",minLength:1,maxLength:300},
        purpose: {type:"string",minLength:1,maxLength:240},
        expiresInMs: { type: "integer", minimum: 60_000, maximum: 604_800_000 },
      } } },
    }, async (request, reply) => {
      const result = await tx(request, t => ensureTaskGrant(t, request.body, "owner"));
      if (result.grant) return reply.code(200).send({ alreadyAuthorized: true, grant: result.grant });
      return reply.code(202).send({ confirmation: result.card });
    });

    routes.post<{ Params: { id: string }; Body: { reason?: string } }>("/api/monitor/grants/:id/revoke", {
      preValidation: strictKeys(["reason"]),
      schema: { params: { type: "object", required: ["id"], properties: { id: uuid } },
        body: { type: "object", additionalProperties: false, properties: { reason: { type: "string", minLength: 1, maxLength: 200 } } } },
    }, async request => tx(request, async t => (await revokeGrantAndCancelQueued(t, t.scope, request.params.id, request.body?.reason)).grant));
  });
}
