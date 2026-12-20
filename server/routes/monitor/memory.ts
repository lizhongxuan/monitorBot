import type { FastifyInstance } from "fastify";
import type { AppConfig } from "../../config.ts";
import type { MonitorDatabase } from "../../monitor/store/database.ts";
import type { StoreTransaction } from "../../monitor/store/types.ts";
import { forgetDecisions, listDecisions, recordDecision } from "../../monitor/memory/decisions.ts";
import { listPreferences, restoreForgotten, savePreference, updatePreference, view } from "../../monitor/memory/preferences.ts";
import { decideCandidate, forgetById, memoryPage } from "../../monitor/memory/owner-memory.ts";
import type { DecisionBody, PreferenceBody, PreferencePatch } from "../../../web/monitor/src/memory-contract.ts";
import { denyRole, errorBody, requestActor, requireRoles, storeScope } from "./shared.ts";
import { strictKeys } from "./tasks.ts";

type Deps = { config: AppConfig; database: MonitorDatabase };
const uuid = { type: "string", format: "uuid" };
const idParams = { type: "object", required: ["id"], properties: { id: uuid } };
const short = (max: number) => ({ type: "string", minLength: 1, maxLength: max });
const use = { type: "string", enum: ["交付", "说话", "生活"] };

// PA-08: the owner's own memory. Delegating a decision is not an HTTP action:
// the server calls delegationFor() where a choice is made, never the browser.
export async function registerMemoryRoutes(app: FastifyInstance, { database }: Deps) {
  await app.register(async routes => {
    routes.addHook("preHandler", async (request, reply) => {
      const actor = requestActor(request);
      reply.header("Cache-Control", "no-store");
      if (!requireRoles(actor, "operator", "admin", "reviewer"))
        return denyRole(database, actor, reply, { action: "memory.access", objectType: "memory" });
    });
    const tx = <T>(request: Parameters<typeof requestActor>[0], work: (tx: StoreTransaction) => Promise<T>) =>
      database.transaction(storeScope(requestActor(request)), work);

    routes.get("/api/monitor/memory/preferences", async request => tx(request, listPreferences));

    routes.post<{ Body: PreferenceBody }>("/api/monitor/memory/preferences", {
      preValidation: strictKeys(["topic", "value", "project", "use", "kind"]),
      schema: { body: { type: "object", additionalProperties: false, required: ["topic", "value"],
        properties: { topic: short(100), value: short(500), project: { type: "string", maxLength: 200 }, use,
          // The page's 称呼 field sends kind "name" (L1a second re-check: the name is said, never guessed from a topic).
          kind: { type: "string", enum: ["name", "preference"] } } } },
    }, async (request, reply) => {
      const saved = await tx(request, t => savePreference(t, request.body));
      return reply.code(saved.created ? 201 : 200).send(saved);
    });

    routes.patch<{ Params: { id: string }; Body: PreferencePatch }>("/api/monitor/memory/preferences/:id", {
      preValidation: strictKeys(["topic", "value", "project", "use"]),
      schema: { params: idParams, body: { type: "object", additionalProperties: false, minProperties: 1,
        properties: { topic: short(100), value: short(500), project: { type: "string", maxLength: 200 }, use } } },
    }, async request => ({ preference: await tx(request, t => updatePreference(t, request.params.id, request.body)) }));

    // Memory line L1 (§5.3): 删除 is a forget, so it can be put back for 7 days and its copies go (§5.2).
    routes.post<{ Params: { id: string } }>("/api/monitor/memory/preferences/:id/delete", { schema: { params: idParams } },
      async request => tx(request, async t => { await forgetById(t, request.params.id); return { deleted: true as const }; }));

    // 「设置 · 记住的事」: by kind, the forgotten of the last 7 days, and the counts 「你记得我什么」 uses. 撤回 of a row is
    // POST /api/monitor/my-settings/revoke with the row's key (the one revoke card).
    for (const action of ["accept","dismiss"]) {
      routes.post<{ Params: { id: string } }>("/api/monitor/memory/items/:id/"+action, { schema: { params: idParams } },
        async (request, reply) => {
          if (request.headers["x-monitor-internal"] !== undefined)
            return reply.code(403).send(errorBody("FORBIDDEN","记忆建议只能由本人决定。"));
          await tx(request, t => decideCandidate(t, request.params.id, action === "accept"));
          return { ok: true };
        });
    }
    routes.get("/api/monitor/memory/items", async request => tx(request, memoryPage));
    routes.post<{ Params: { id: string } }>("/api/monitor/memory/items/:id/forget", { schema: { params: idParams } },
      async request => ({ forgotten: await tx(request, t => forgetById(t, request.params.id)) }));
    routes.post<{ Params: { id: string } }>("/api/monitor/memory/items/:id/restore", { schema: { params: idParams } },
      async request => ({ item: view(await tx(request, t => restoreForgotten(t, request.params.id))) }));

    routes.get("/api/monitor/memory/decisions", async request => tx(request, listDecisions));

    // The owner's own explicit answer to one matter. Silence, retries and
    // delegated answers are never posted here.
    routes.post<{ Body: DecisionBody }>("/api/monitor/memory/decisions", {
      preValidation: strictKeys(["pattern", "itemRef", "choice", "taskId"]),
      schema: { body: { type: "object", additionalProperties: false, required: ["pattern", "itemRef", "choice"], properties: {
        // Validated field by field in normalizePattern (unknown keys are refused there).
        pattern: { type: "object" }, itemRef: short(200), choice: short(200), taskId: uuid,
      } } },
    }, async (request, reply) => {
      const result = await tx(request, t => recordDecision(t, request.body));
      return reply.code(result.counted ? 201 : 200).send(result);
    });

    routes.post<{ Params: { digest: string } }>("/api/monitor/memory/decisions/:digest/forget", {
      schema: { params: { type: "object", required: ["digest"], properties: { digest: { type: "string", pattern: "^[0-9a-f]{64}$" } } } },
    }, async request => tx(request, t => forgetDecisions(t, request.params.digest)));
  });
}
