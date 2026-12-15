import type { FastifyInstance } from "fastify";
import type { AppConfig } from "../../config.ts";
import type { MonitorDatabase } from "../../monitor/store/database.ts";
import type { StoreTransaction } from "../../monitor/store/types.ts";
import { forgetDecisions, listDecisions, recordDecision } from "../../monitor/memory/decisions.ts";
import { deletePreference, listPreferences, savePreference, updatePreference } from "../../monitor/memory/preferences.ts";
import type { DecisionBody, PreferenceBody, PreferencePatch } from "../../../web/monitor/src/memory-contract.ts";
import { denyRole, requestActor, requireRoles, storeScope } from "./shared.ts";
import { strictKeys } from "./tasks.ts";

type Deps = { config: AppConfig; database: MonitorDatabase };
const uuid = { type: "string", format: "uuid" };
const idParams = { type: "object", required: ["id"], properties: { id: uuid } };
const short = (max: number) => ({ type: "string", minLength: 1, maxLength: max });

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
      preValidation: strictKeys(["topic", "value", "project"]),
      schema: { body: { type: "object", additionalProperties: false, required: ["topic", "value"],
        properties: { topic: short(100), value: short(500), project: { type: "string", maxLength: 200 } } } },
    }, async (request, reply) => {
      const saved = await tx(request, t => savePreference(t, request.body));
      return reply.code(saved.created ? 201 : 200).send(saved);
    });

    routes.patch<{ Params: { id: string }; Body: PreferencePatch }>("/api/monitor/memory/preferences/:id", {
      preValidation: strictKeys(["topic", "value", "project"]),
      schema: { params: idParams, body: { type: "object", additionalProperties: false, minProperties: 1,
        properties: { topic: short(100), value: short(500), project: { type: "string", maxLength: 200 } } } },
    }, async request => ({ preference: await tx(request, t => updatePreference(t, request.params.id, request.body)) }));

    routes.post<{ Params: { id: string } }>("/api/monitor/memory/preferences/:id/delete", { schema: { params: idParams } },
      async request => tx(request, t => deletePreference(t, request.params.id)));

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
