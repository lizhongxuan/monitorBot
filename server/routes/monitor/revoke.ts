import type { FastifyInstance } from "fastify";
import type { AppConfig } from "../../config.ts";
import type { MonitorDatabase } from "../../monitor/store/database.ts";
import type { StoreTransaction } from "../../monitor/store/types.ts";
import { declineRevokeCard, listRevokeCards, restoreRevocation, revokeChange } from "../../monitor/revoke.ts";
import { denyRole, requestActor, requireRoles, storeScope } from "./shared.ts";
import { strictKeys } from "./tasks.ts";

type Deps = { config: AppConfig; database: MonitorDatabase };
const uuid = { type: "string", format: "uuid" };
const idParams = { type: "object", required: ["id"], properties: { id: uuid } };

// D5 撤回卡. The card is opened by the chat route ("不对" in the main session);
// these routes read it and act on it. Writes need the local browser cookie
// like every write in personal mode (auth.ts onRequest).
export async function registerRevokeRoutes(app: FastifyInstance, { database }: Deps) {
  await app.register(async routes => {
    routes.addHook("preHandler", async (request, reply) => {
      const actor = requestActor(request);
      reply.header("Cache-Control", "no-store");
      if (!requireRoles(actor, "operator", "admin", "reviewer"))
        return denyRole(database, actor, reply, { action: "revoke.access", objectType: "revoke" });
    });
    const tx = <T>(request: Parameters<typeof requestActor>[0], work: (tx: StoreTransaction) => Promise<T>) =>
      database.transaction(storeScope(requestActor(request)), work);

    routes.get<{ Params: { id: string } }>("/api/monitor/chats/:id/revoke-cards", { schema: { params: idParams } },
      async request => tx(request, t => listRevokeCards(t, request.params.id)));

    routes.post<{ Params: { id: string }; Body: { key: string; confirm?: boolean } }>("/api/monitor/revoke-cards/:id/revoke", {
      preValidation: strictKeys(["key", "confirm"]),
      schema: { params: idParams, body: { type: "object", additionalProperties: false, required: ["key"],
        properties: { key: { type: "string", minLength: 1, maxLength: 300 }, confirm: { type: "boolean" } } } },
    }, async request => tx(request, t => revokeChange(t, request.params.id, request.body.key, request.body.confirm === true)));

    routes.post<{ Params: { id: string } }>("/api/monitor/revoke-cards/:id/decline", { schema: { params: idParams } },
      async request => { await tx(request, t => declineRevokeCard(t, request.params.id)); return { declined: true }; });

    routes.post<{ Params: { id: string }; Body: { confirm?: boolean } }>("/api/monitor/revocations/:id/restore", {
      preValidation: strictKeys(["confirm"]),
      schema: { params: idParams, body: { type: "object", additionalProperties: false, properties: { confirm: { type: "boolean" } } } },
    }, async request => tx(request, t => restoreRevocation(t, request.params.id, request.body?.confirm === true)));
  });
}
