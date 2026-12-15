import type { FastifyInstance } from "fastify";

import type { MonitorDatabase } from "../../monitor/store/database.ts";
import { requestActor, storeScope } from "./shared.ts";

/**
 * PA-18 (R5 line S): read-only view of the work moved in from before the
 * personal assistant (migration 045, server/desktop/legacy-work.ts). Old tasks
 * are goal runs listed with their legacy chat; old monitors keep running and
 * only carry the "旧监控" label. GET only: nothing here changes any state.
 */
export async function registerLegacyRoutes(app: FastifyInstance, deps: { database: MonitorDatabase }): Promise<void> {
  app.get("/api/monitor/legacy", async request => deps.database.transaction(storeScope(requestActor(request)), async tx => {
    const { organizationId: org, projectId: project, userId: user } = tx.scope;
    // shortcut: newest 200 of each kind, no paging; add a cursor if an install carries more.
    const goals = await tx.query<{ id: string; chatId: string; target: string; status: string; stopped: boolean; createdAt: Date }>(
      `SELECT id,chat_id AS "chatId",target,upstream_status AS status,stopped_at IS NOT NULL AS stopped,created_at AS "createdAt"
         FROM monitor_goal_runs WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND legacy_at IS NOT NULL
        ORDER BY created_at DESC,id DESC LIMIT 200`, [org, project, user]);
    const monitors = async (table: "monitor_requests" | "rules" | "collectors") => (await tx.query<{ id: string; title: string; status: string }>(
      `SELECT id,${table === "monitor_requests" ? "title" : "name"} AS title,status FROM ${table}
        WHERE organization_id=$1 AND project_id=$2 AND legacy_at IS NOT NULL ORDER BY created_at DESC,id DESC LIMIT 200`,
      [org, project])).rows.map(r => ({ ...r, label: "旧监控" }));
    return {
      goalRuns: goals.rows.map(g => ({ ...g, createdAt: g.createdAt.toISOString(), readOnly: true })),
      monitors: { requests: await monitors("monitor_requests"), rules: await monitors("rules"), collectors: await monitors("collectors") },
    };
  }));
}
