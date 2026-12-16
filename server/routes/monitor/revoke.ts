import type { FastifyInstance } from "fastify";
import type { AppConfig } from "../../config.ts";
import type { MonitorDatabase } from "../../monitor/store/database.ts";
import type { StoreTransaction } from "../../monitor/store/types.ts";
import { declineRevokeCard, listRevokeCards, restoreRevocation, revokeChange } from "../../monitor/revoke.ts";
import { correctProxyAnswer, listProxyAnswers } from "../../monitor/proxy-answer.ts";
import { decideTriage, listTriage } from "../../monitor/investigations.ts";
import { tryPlugin } from "../../monitor/my-settings.ts";
import { denyRole, requestActor, requireRoles, storeScope } from "./shared.ts";
import { strictKeys } from "./tasks.ts";

type Deps = { config: AppConfig; database: MonitorDatabase };
const uuid = { type: "string", format: "uuid" };
const idParams = { type: "object", required: ["id"], properties: { id: uuid } };

// D5 撤回卡. The card is opened by the chat route ("不对" in the main session);
// these routes read it and act on it. Writes need the local browser cookie
// like every write in personal mode (auth.ts onRequest).
export async function registerRevokeRoutes(app: FastifyInstance, { config, database }: Deps) {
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

    routes.post<{ Params: { id: string }; Body: { key: string; confirm?: boolean; answer?: string } }>("/api/monitor/revoke-cards/:id/revoke", {
      preValidation: strictKeys(["key", "confirm", "answer"]),
      schema: { params: idParams, body: { type: "object", additionalProperties: false, required: ["key"],
        properties: { key: { type: "string", minLength: 1, maxLength: 300 }, confirm: { type: "boolean" },
          answer: { type: "string", minLength: 1, maxLength: 1000 } } } },
    }, async request => {
      const out = await tx(request, t => revokeChange(t, request.params.id, request.body.key, request.body.confirm === true, request.body.answer));
      // D9: a source plugin started again by the revoke is tried once before it reads (ACTIVE only when it read).
      if (out.trial) await tryPlugin(database, storeScope(requestActor(request)), config.sessionSecret, out.trial).catch(() => undefined);
      return out;
    });

    // D3: moni's answers on one task (the sub-session shows each with its source) and the owner's "不对".
    routes.get<{ Params: { id: string } }>("/api/monitor/tasks/:id/proxy-answers", { schema: { params: idParams } },
      async request => tx(request, t => listProxyAnswers(t, request.params.id)));
    routes.post<{ Params: { id: string }; Body: { answer: string; requestId: string } }>("/api/monitor/proxy-answers/:id/correct", {
      preValidation: strictKeys(["answer", "requestId"]),
      schema: { params: idParams, body: { type: "object", additionalProperties: false, required: ["answer", "requestId"],
        properties: { answer: { type: "string", minLength: 1, maxLength: 1000 }, requestId: { type: "string", minLength: 8, maxLength: 120, pattern: "^[\\w:-]+$" } } } },
    }, async request => tx(request, async t => {
      const out = await correctProxyAnswer(t, request.params.id, request.body);
      return { proxy: out.proxy, task: out.task };
    }));

    // D2: the standing 核查助手 · 细查记录 (one section per triage) and the owner's answer on a 要你看 card.
    routes.get("/api/monitor/triage", async request => tx(request, t => listTriage(t)));
    routes.post<{ Params: { id: string }; Body: { choice: "risk" | "pass" } }>("/api/monitor/triage/:id/decide", {
      preValidation: strictKeys(["choice"]),
      schema: { params: idParams, body: { type: "object", additionalProperties: false, required: ["choice"],
        properties: { choice: { type: "string", enum: ["risk", "pass"] } } } },
    }, async request => tx(request, t => decideTriage(t, request.params.id, request.body.choice)));

    routes.post<{ Params: { id: string } }>("/api/monitor/revoke-cards/:id/decline", { schema: { params: idParams } },
      async request => { await tx(request, t => declineRevokeCard(t, request.params.id)); return { declined: true }; });

    routes.post<{ Params: { id: string }; Body: { confirm?: boolean } }>("/api/monitor/revocations/:id/restore", {
      preValidation: strictKeys(["confirm"]),
      schema: { params: idParams, body: { type: "object", additionalProperties: false, properties: { confirm: { type: "boolean" } } } },
    }, async request => {
      const out = await tx(request, t => restoreRevocation(t, request.params.id, request.body?.confirm === true));
      if (out.trial) await tryPlugin(database, storeScope(requestActor(request)), config.sessionSecret, out.trial).catch(() => undefined);
      return out;
    });
  });
}
