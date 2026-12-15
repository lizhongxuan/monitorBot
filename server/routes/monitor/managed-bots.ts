import type { FastifyInstance } from "fastify";
import type { MonitorDatabase } from "../../monitor/store/database.ts";
import { denyRole, requestActor, requireRoles, storeScope } from "./shared.ts";

// PA-05: the user sees managed sub-Bots read-only. There is no route to create,
// edit, bind or message one: only the main Bot's plan, through the server, does that.

interface Row {
  id: string; capability: string; name: string; duty: string; status: string; active_version: number | null; last_used_at: Date;
  versions: { version: number; status: string; specHash: string; reason: string | null; createdAt: string; promotedAt: string | null;
    trial: { sample: string; verdict: string }[] }[];
  runs: number; tasks: number; tokens: string | null; reworks: number; avg_ms: number | null;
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
        (SELECT avg(r.duration_ms)::float8 FROM monitor_managed_bot_runs r WHERE r.managed_bot_id=b.id AND r.duration_ms IS NOT NULL) AS avg_ms
      FROM monitor_managed_bots b ORDER BY b.created_at DESC LIMIT 200`));
    return { items: rows.rows.map(r => ({ id: r.id, capability: r.capability, name: r.name, duty: r.duty, status: r.status,
      activeVersion: r.active_version, lastUsedAt: r.last_used_at.toISOString(), versions: r.versions,
      usage: { runs: r.runs, tasks: r.tasks, tokens: r.tokens === null ? null : Number(r.tokens), maxRework: r.reworks,
        avgDurationMs: r.avg_ms === null ? null : Math.round(r.avg_ms) } })) };
  });
}
