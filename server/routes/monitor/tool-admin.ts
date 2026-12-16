import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { AppConfig } from "../../config.ts";
import type { MonitorDatabase } from "../../monitor/store/database.ts";
import type { StoreTransaction } from "../../monitor/store/types.ts";
import { REGISTRY } from "../../monitor/tools/registry.ts";
import { appendAudit, denyRole, errorBody, requestActor, requireRoles, storeScope } from "./shared.ts";
import { strictKeys } from "./tasks.ts";

type Deps = { config: AppConfig; database: MonitorDatabase };
const uuid = { type: "string", format: "uuid" };
const owner = (tx: StoreTransaction) => [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId] as const;

/**
 * Tool registry (full line), for the owner: what the registry holds, what the Bots called (the ledger, audit P2-6:
 * it had no way to be read), and the endpoints api_call may reach. Endpoints are registered here only, in the
 * owner's browser (personal mode: the local cookie), never by a Bot: an in-process tool request is refused.
 */
export async function registerToolAdminRoutes(app: FastifyInstance, { database }: Deps) {
  await app.register(async routes => {
    routes.addHook("preHandler", async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      if (request.headers["x-monitor-internal"] !== undefined) return reply.code(403).send(errorBody("FORBIDDEN", "只有主人能用这些接口"));
      const actor = requestActor(request);
      if (!requireRoles(actor, "operator", "admin"))
        return denyRole(database, actor, reply, { action: "tool.admin", objectType: "tool" });
    });
    const tx = <T>(request: Parameters<typeof requestActor>[0], work: (tx: StoreTransaction) => Promise<T>) =>
      database.transaction(storeScope(requestActor(request)), work);

    routes.get("/api/monitor/tool-registry", async () => ({ items: REGISTRY.map(t => ({ no: t.no, name: t.name, group: t.group, stage: t.stage,
      kind: t.kind, roles: t.roles, risk: t.risk, description: t.description, ...(t.instead ? { instead: t.instead } : {}),
      ...(t.resident ? { resident: true } : {}), ...(t.confirm ? { confirm: t.confirm } : {}) })) }));

    routes.get<{ Querystring: { taskId?: string; limit?: number } }>("/api/monitor/tool-calls", {
      schema: { querystring: { type: "object", additionalProperties: false, properties: { taskId: uuid, limit: { type: "integer", minimum: 1, maximum: 200 } } } },
    }, async request => tx(request, async t => ({ items: (await t.query(`SELECT id,at,bot_id AS "botId",role,task_id AS "taskId",tool,via,outcome,
        error_code AS "errorCode",args,result_bytes AS "resultBytes",ms,approval_task_id AS "approvalTaskId"
      FROM monitor_tool_calls WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND ($4::uuid IS NULL OR task_id=$4 OR approval_task_id=$4)
      ORDER BY at DESC LIMIT $5`, [...owner(t), request.query.taskId ?? null, request.query.limit ?? 50])).rows })));

    routes.get("/api/monitor/tool-endpoints", async request => tx(request, async t => ({ items: (await t.query(`SELECT id,name,url,params,per_minute AS "perMinute",
        created_at AS "createdAt" FROM monitor_tool_endpoints WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND revoked_at IS NULL ORDER BY name`,
      [...owner(t)])).rows })));

    routes.post<{ Body: { name: string; url: string; params?: string[]; perMinute?: number } }>("/api/monitor/tool-endpoints", {
      preValidation: strictKeys(["name", "url", "params", "perMinute"]),
      schema: { body: { type: "object", additionalProperties: false, required: ["name", "url"], properties: {
        name: { type: "string", pattern: "^[a-z][a-z0-9_-]{1,39}$" }, url: { type: "string", pattern: "^https?://", maxLength: 500 },
        params: { type: "array", maxItems: 20, uniqueItems: true, items: { type: "string", pattern: "^[A-Za-z0-9_.-]{1,40}$" } },
        perMinute: { type: "integer", minimum: 1, maximum: 60 } } } },
    }, async (request, reply) => {
      const url = URL.parse(request.body.url);
      if (!url || url.username || url.password || url.search || url.hash) return reply.code(400).send(errorBody("INVALID_URL", "地址不能带账号、密码、查询参数或 #；参数用 params 登记。"));
      const actor = requestActor(request);
      const saved = await tx(request, async t => {
        await t.query(`UPDATE monitor_tool_endpoints SET revoked_at=clock_timestamp() WHERE organization_id=$1 AND project_id=$2 AND user_id=$3
          AND name=$4 AND revoked_at IS NULL`, [...owner(t), request.body.name]);
        const id = randomUUID();
        await t.query(`INSERT INTO monitor_tool_endpoints (id,organization_id,project_id,user_id,name,url,params,per_minute) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [id, ...owner(t), request.body.name, url.href, request.body.params ?? [], request.body.perMinute ?? 10]);
        await appendAudit(t, actor, { action: "tool.endpoint.registered", objectType: "tool_endpoint", objectId: id, outcome: "SUCCEEDED",
          details: { name: request.body.name, host: url.host } });
        return { id, name: request.body.name, url: url.href };
      });
      return reply.code(201).send(saved);
    });

    routes.post<{ Params: { id: string } }>("/api/monitor/tool-endpoints/:id/revoke", {
      preValidation: strictKeys([]), schema: { params: { type: "object", required: ["id"], properties: { id: uuid } } },
    }, async (request, reply) => {
      const actor = requestActor(request);
      const r = await tx(request, async t => {
        const done = await t.query(`UPDATE monitor_tool_endpoints SET revoked_at=clock_timestamp() WHERE organization_id=$1 AND project_id=$2 AND user_id=$3
          AND id=$4 AND revoked_at IS NULL`, [...owner(t), request.params.id]);
        if (done.rowCount) await appendAudit(t, actor, { action: "tool.endpoint.revoked", objectType: "tool_endpoint", objectId: request.params.id, outcome: "SUCCEEDED" });
        return done.rowCount;
      });
      return r ? { revoked: true } : reply.code(404).send(errorBody("NOT_FOUND", "没有这个接口"));
    });
  });
}
