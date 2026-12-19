import cookie from "@fastify/cookie";
import fastify, { type FastifyInstance } from "fastify";
import staticFiles from "@fastify/static";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { loadConfig, type AppConfig } from "./config.ts";
import { createPool, verifyRuntimeDatabase } from "./db.ts";
import { installAuthentication } from "./monitor/auth.ts";
import { initializeLocal } from "./monitor/personal.ts";
import { seedLocalFixture } from "./monitor/seed.ts";
import { MonitorDatabase } from "./monitor/store/database.ts";
import { registerAuthRoutes } from "./routes/auth.ts";
import { registerGrowth } from "./routes/monitor/growth.ts";
import { registerMonitorRoutes } from "./routes/monitor/index.ts";
import { storeScope } from "./routes/monitor/shared.ts";
import { AJV_OPTIONS, rejectUnknownFields } from "./strict-schemas.ts";

export interface MonitorAppOptions {
  config: AppConfig;
  database: MonitorDatabase;
  webRoot?: string;
  automaticGrowth?: boolean;
  // Test hook: every route with the parts closed to unknown fields and its final schema.
  onRouteSchema?: (route: string, parts: string[], schema: unknown) => void;
}

export async function createMonitorApp(options: MonitorAppOptions): Promise<FastifyInstance> {
  const { config, database } = options;
  const app = fastify({
    logger: false,
    trustProxy: config.trustedProxies?.length ? config.trustedProxies : false,
    bodyLimit: 256 * 1024,
    ajv: AJV_OPTIONS,
  });
  rejectUnknownFields(app, options.onRouteSchema);
  if (config.personal) await initializeLocal(database,config.personal);
  await app.register(cookie);
  installAuthentication(app, config);
  app.addHook("preHandler", async (request, reply) => {
    const actor = request.actor;
    if (!actor || actor.authMode==="local" || !request.url.startsWith("/api/monitor/")) return;
    const membership = await database.transaction(storeScope(actor), async (tx) => {
      const result = await tx.query<{ role: string }>(
        `SELECT role FROM project_memberships
          WHERE organization_id = $1 AND project_id = $2 AND user_id = $3 AND status = 'ACTIVE'`,
        [actor.organizationId, actor.projectId, actor.userId],
      );
      return result.rows[0]?.role ?? null;
    });
    const authenticatedRoles = actor.roles;
    const mappedRole = membership === "ADMIN" && authenticatedRoles.includes("super_admin") ? "super_admin"
      : membership === "ADMIN" ? "admin"
      : membership === "REVIEWER" ? "reviewer"
        : membership === "MEMBER" ? "operator"
          : membership === "VIEWER" ? "viewer" : null;
    if (!mappedRole) {
      return reply.code(403).send({ error: { code: "MEMBERSHIP_REVOKED", message: "当前项目成员资格已失效", requestId: request.id } });
    }
    actor.roles = [mappedRole];
  });

  app.get("/healthz", async () => ({ status: "ok" }));
  app.get("/readyz", async (_request, reply) => {
    const health = await database.health();
    if (!health.connected) return reply.code(503).send({ status: "not_ready" });
    return { status: "ready", databaseTime: health.databaseTime };
  });

  await registerAuthRoutes(app, config, database);
  await registerMonitorRoutes(app, { config, database });
  if (config.personal) registerGrowth(app, config.personal, database, options.automaticGrowth === true && config.nodeEnv !== "test");

  const webRoot = options.webRoot ?? resolve(process.cwd(), "dist/web");
  if (existsSync(resolve(webRoot, "index.html"))) {
    await app.register(staticFiles, { root: webRoot, prefix: "/" });
    app.setNotFoundHandler((request, reply) => {
      if (request.method === "GET" && !request.url.startsWith("/api/") && !request.url.startsWith("/assets/")) {
        return reply.sendFile("index.html");
      }
      return reply.code(404).send({ error: { code: "NOT_FOUND", message: "未找到资源", requestId: request.id } });
    });
  }

  app.setErrorHandler((error, request, reply) => {
    const statusCode = error && typeof error === "object" && "statusCode" in error ? error.statusCode : undefined;
    const status = typeof statusCode === "number" && statusCode >= 400 && statusCode < 500 ? statusCode : 500;
    const errorCode = error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : "unknown";
    const message = error instanceof Error ? error.message : "无效请求";
    if (status >= 500) console.error("monitor request failed", errorCode);
    return reply.code(status).send({
      error: {
        code: status === 500 ? "INTERNAL_ERROR" : "INVALID_REQUEST",
        message: status === 500 ? "服务暂时无法处理请求" : message,
        requestId: request.id,
      },
    });
  });
  return app;
}

export async function start(): Promise<void> {
  const config = loadConfig();
  const pool = createPool(config);
  const database = new MonitorDatabase(pool);
  try {
    await verifyRuntimeDatabase(pool, config);
    if (config.localFixtureAuth) await seedLocalFixture(pool);
    const app = await createMonitorApp({ config, database, automaticGrowth: true });
    await app.listen({ host: config.host, port: config.port });
    process.stdout.write(`monitor API listening on ${config.host}:${config.port}\n`);
    const shutdown = async () => {
      await app.close();
      await database.close();
    };
    process.once("SIGINT", () => void shutdown().finally(() => process.exit(0)));
    process.once("SIGTERM", () => void shutdown().finally(() => process.exit(0)));
  } catch (error) {
    await database.close();
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  start().catch((error: unknown) => {
    console.error(`monitor API failed to start: ${error instanceof Error ? error.message : "unknown error"}`);
    process.exitCode = 1;
  });
}
