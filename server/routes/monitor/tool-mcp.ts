import type { FastifyInstance } from "fastify";
import type { AppConfig } from "../../config.ts";
import type { MonitorDatabase } from "../../monitor/store/database.ts";
import { handleRpc, recordOversize, setGatewayEnv, tokenScope, type GatewayEnv } from "../../monitor/tools/gateway.ts";

/** Tool registry L2: the gateway's MCP endpoint (streamable HTTP, JSON replies only). */
export const TOOL_GATEWAY_PATH = "/api/monitor/tools/mcp";
const BODY_LIMIT = 1024 * 1024;

/**
 * Only the executor calls this, with the Bearer token of its MCP server entry
 * (review P2-c): a browser never does, so any Origin is refused, and the route
 * reads no session or cookie. The authentication hooks let this one path
 * through on a Bearer header, as they do for a source's event push.
 */
export async function registerToolGatewayRoutes(app: FastifyInstance, { config, database }: { config: AppConfig; database: MonitorDatabase }) {
  const env: GatewayEnv = { app, secret: config.sessionSecret, root: config.managedRoot ?? null, origin: config.localTaskOrigin ?? null,
    learning: config.learning !== false };
  setGatewayEnv(database, env);
  const bearer = (header: unknown) => typeof header === "string" && header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  app.post<{ Body: { jsonrpc?: string; id?: string | number | null; method?: string; params?: unknown } }>(TOOL_GATEWAY_PATH, {
    bodyLimit: BODY_LIMIT,
    // Audit P2-3: refused for size before it is read, it is still recorded (arguments over 16 KB are refused and recorded by the gateway).
    errorHandler: async (error, request, reply) => {
      if ((error as { statusCode?: number }).statusCode === 413 && !request.headers.origin) {
        const token = bearer(request.headers.authorization);
        await recordOversize(database, token, Number(request.headers["content-length"]) || BODY_LIMIT + 1).catch(() => false);
        return reply.code(413).send({ error: { code: "TOO_LARGE", message: "request too large" } });
      }
      throw error;
    },
    schema: { body: { type: "object", additionalProperties: false, properties: {
      jsonrpc: { type: "string", maxLength: 8 }, // Untyped on purpose: Ajv's type coercion turned a numeric id into "1", and the client then never matched its reply.
      id: {},
      method: { type: "string", maxLength: 64 }, params: { type: "object" } } } },
  }, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const token = bearer(request.headers.authorization);
    if (request.headers.origin || !tokenScope(token)) return reply.code(401).send({ error: { code: "UNAUTHENTICATED", message: "unauthorized" } });
    const answer = await handleRpc(database, env, token, request.body);
    if (!answer) return reply.code(202).send();
    return reply.type("application/json").send(answer);
  });
  // No server-sent event stream and no session to end: the client is told so, as the transport allows.
  app.get(TOOL_GATEWAY_PATH, async (_request, reply) => reply.code(405).header("Allow", "POST").send());
  app.delete(TOOL_GATEWAY_PATH, async (_request, reply) => reply.code(405).header("Allow", "POST").send());
}
