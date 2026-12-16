import type { FastifyInstance } from "fastify";
import type { MonitorDatabase } from "../../monitor/store/database.ts";
import { rollback } from "../../monitor/managed-bots/runner.ts";
import { capabilityRecord, invalidateLesson } from "../../monitor/managed-bots/lessons.ts";
import { denyRole, requestActor, requireRoles, storeScope } from "./shared.ts";

const uuidParams = { type: "object", required: ["id"], additionalProperties: false, properties: { id: { type: "string", format: "uuid" } } };

// PA-05: the user sees managed sub-Bots read-only. There is no route to create,
// edit, bind or message one: only the main Bot's plan, through the server, does that.
// R6 P2-9: the one owner action is rolling back to an earlier verified version
// (personal mode: local browser cookie only). Temporary tools (grantTemporaryTools)
// stay unrouted on purpose: widening a sub-Bot's tools is 扩权 and would need a
// per-use scope.expand confirmation, which a Bot-level grant does not have.

interface Row {
  id: string; capability: string; name: string; duty: string; status: string; active_version: number | null; last_used_at: Date;
  versions: { version: number; status: string; specHash: string; reason: string | null; createdAt: string; promotedAt: string | null;
    trial: { sample: string; verdict: string }[] }[];
  runs: number; tasks: number; tokens: string | null; reworks: number; avg_ms: number | null;
  model: { instanceId: string; model: string; intensity?: string } | null;
}

export async function registerManagedBotRoutes(app: FastifyInstance, { database }: { database: MonitorDatabase }) {
  app.get("/api/monitor/managed-bots", async (request, reply) => {
    const actor = requestActor(request);
    reply.header("Cache-Control", "no-store");
    if (!requireRoles(actor, "operator", "admin", "reviewer"))
      return denyRole(database, actor, reply, { action: "managed_bot.access", objectType: "managed_bot" });
    const rows = await database.transaction(storeScope(actor), tx => tx.query<Row>(`SELECT b.id,b.capability,b.name,b.duty,b.status,b.active_version,b.last_used_at,
        (SELECT coalesce(jsonb_agg(jsonb_build_object('version',v.version,'status',v.status,'specHash',left(v.spec_hash,12),'reason',v.reason,
            'createdAt',v.created_at,'promotedAt',v.promoted_at,
            'trial',(SELECT coalesce(jsonb_agg(jsonb_build_object('sample',t->>'sample','verdict',t->>'verdict')),'[]'::jsonb) FROM jsonb_array_elements(v.trial) t))
          ORDER BY v.version),'[]'::jsonb) FROM monitor_managed_bot_versions v WHERE v.managed_bot_id=b.id) AS versions,
        (SELECT count(*)::int FROM monitor_managed_bot_runs r WHERE r.managed_bot_id=b.id) AS runs,
        (SELECT count(*)::int FROM monitor_managed_bot_runs r WHERE r.managed_bot_id=b.id AND r.kind='task') AS tasks,
        (SELECT sum(coalesce(r.input_tokens,0)+coalesce(r.output_tokens,0))::text FROM monitor_managed_bot_runs r WHERE r.managed_bot_id=b.id) AS tokens,
        (SELECT coalesce(max(r.rework),0)::int FROM monitor_managed_bot_runs r WHERE r.managed_bot_id=b.id) AS reworks,
        (SELECT avg(r.duration_ms)::float8 FROM monitor_managed_bot_runs r WHERE r.managed_bot_id=b.id AND r.duration_ms IS NOT NULL) AS avg_ms,
        -- The model and thinking level the main Bot chose for the version in use (or the newest one).
        (SELECT v.spec->'model' FROM monitor_managed_bot_versions v WHERE v.managed_bot_id=b.id
          ORDER BY (v.version=b.active_version) DESC,v.version DESC LIMIT 1) AS model
      FROM monitor_managed_bots b ORDER BY b.created_at DESC LIMIT 200`));
    return { items: rows.rows.map(r => ({ id: r.id, capability: r.capability, name: r.name, duty: r.duty, status: r.status,
      activeVersion: r.active_version, lastUsedAt: r.last_used_at.toISOString(), versions: r.versions,
      ...(r.model ? { model: { instanceId: r.model.instanceId, model: r.model.model, intensity: r.model.intensity ?? "" } } : {}),
      usage: { runs: r.runs, tasks: r.tasks, tokens: r.tokens === null ? null : Number(r.tokens), maxRework: r.reworks,
        avgDurationMs: r.avg_ms === null ? null : Math.round(r.avg_ms) } })) };
  });
  // D6 + D7: the sub-Bot page shows its capability's scorecard and lessons (shared by every sub-Bot of that kind).
  app.get<{ Params: { id: string } }>("/api/monitor/managed-bots/:id/record", { schema: { params: uuidParams } }, async (request, reply) => {
    const actor = requestActor(request);
    reply.header("Cache-Control", "no-store");
    if (!requireRoles(actor, "operator", "admin", "reviewer"))
      return denyRole(database, actor, reply, { action: "managed_bot.access", objectType: "managed_bot" });
    const out = await database.transaction(storeScope(actor), async tx => {
      const bot = (await tx.query<{ capability: string }>(`SELECT capability FROM monitor_managed_bots WHERE id=$1`, [request.params.id])).rows[0];
      return bot && capabilityRecord(tx, bot.capability);
    });
    if (!out) return reply.code(404).send({ error: "NOT_FOUND", message: "没有这个子 Bot。" });
    return out;
  });
  // D6 定法 12: 作废 (never a delete). The owner confirmed in the row; 撤回 in the main session puts it back.
  app.post<{ Params: { id: string } }>("/api/monitor/improvement-records/:id/invalidate", { schema: { params: uuidParams } }, async (request, reply) => {
    const actor = requestActor(request);
    reply.header("Cache-Control", "no-store");
    if (!requireRoles(actor, "operator", "admin"))
      return denyRole(database, actor, reply, { action: "improvement.invalidate", objectType: "capability" });
    const out = await database.transaction(storeScope(actor), tx => invalidateLesson(tx, request.params.id, "owner"));
    if (!out) return reply.code(409).send({ error: "CONFLICT", message: "这条已经作废了，或者不存在。" });
    return { invalidated: true, capability: out.capability };
  });
  app.post<{ Params: { id: string }; Body: { version: number } }>("/api/monitor/managed-bots/:id/rollback", {
    schema: { params: { type: "object", required: ["id"], additionalProperties: false, properties: { id: { type: "string", format: "uuid" } } },
      body: { type: "object", required: ["version"], additionalProperties: false, properties: { version: { type: "integer", minimum: 1 } } } },
  }, async (request, reply) => {
    const actor = requestActor(request);
    reply.header("Cache-Control", "no-store");
    if (!requireRoles(actor, "operator", "admin"))
      return denyRole(database, actor, reply, { action: "managed_bot.rollback", objectType: "managed_bot" });
    // New tasks get the chosen version; tasks already running keep theirs (rollback() only moves the pointer).
    await database.transaction(storeScope(actor), tx => rollback(tx, request.params.id, request.body.version));
    return { ok: true };
  });
}
