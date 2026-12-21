import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { Readable } from "node:stream";

import type { AppConfig } from "../../config.ts";
import type { MonitorDatabase } from "../../monitor/store/database.ts";
import { bindNativeBotMcpGateway } from "./main-tools.ts";
import { requestActor } from "./shared.ts";

const MAX_BINARY_BYTES = 25 * 1024 * 1024; // 25 MB for images, files, audio
const ALLOWED_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);

function validateSubpath(raw: string): string | null {
  if (!raw || raw.length > 512) return null;
  if (/[\0\r\n\\]/.test(raw)) return null;
  if (raw.startsWith("/") || raw.includes("..")) return null;
  // Disallow scheme-like prefixes
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) return null;
  return raw;
}

function querySuffix(url: string): string {
  const idx = url.indexOf("?");
  return idx >= 0 ? url.slice(idx) : "";
}

function canUseNativeChat(actor: { roles: string[]; authMode: string }): boolean {
  if (actor.authMode === "local") return true;
  return actor.roles.some(r => r === "admin" || r === "super_admin" || r === "operator");
}

export async function registerOmbProxyRoutes(
  app: FastifyInstance,
  deps: { config: AppConfig; database: MonitorDatabase },
): Promise<void> {
  const { config, database } = deps;

  // 1. Engine availability & status check
  app.get("/api/monitor/omb/status", async (request, reply) => {
    const actor = requestActor(request);
    if (!canUseNativeChat(actor)) return reply.code(403).send({ error: { code: "FORBIDDEN", message: "无权限访问对话引擎" } });
    const origin = config.localTaskOrigin;
    if (!origin) return { available: false, originConfigured: false };
    try {
      const res = await fetch(`${origin}/api/instances`, {
        headers: { Origin: origin, Accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(3000),
      });
      if (!res.ok) return { available: false, originConfigured: true, status: res.status };
      const body = await res.json().catch(() => ({})) as { instances?: unknown[]; version?: string };
      return {
        available: Array.isArray(body.instances),
        originConfigured: true,
        instanceCount: Array.isArray(body.instances) ? body.instances.length : 0,
        ...(typeof body.version === "string" ? { engineVersion: body.version } : {}),
      };
    } catch {
      return { available: false, originConfigured: true };
    }
  });

  // 2. Non-destructive incremental MonitorBot MCP gateway binding for any native Bot
  app.post("/api/monitor/omb/bind-gateway", {
    schema: {
      body: {
        type: "object",
        required: ["botId"],
        properties: {
          botId: { type: "string", minLength: 1, maxLength: 80 },
          readOnly: { type: "boolean" },
        },
        additionalProperties: false,
      },
    },
  }, async (request, reply) => {
    const actor = requestActor(request);
    if (!canUseNativeChat(actor)) return reply.code(403).send({ error: { code: "FORBIDDEN", message: "无权限绑定工具网关" } });
    const body = request.body as { botId: string; readOnly?: boolean };
    const result = await bindNativeBotMcpGateway(config, database, actor, body.botId, body.readOnly !== undefined ? { readOnly: body.readOnly } : {});
    if (!result.ok) return reply.code(503).send({ error: { code: "GATEWAY_BIND_FAILED", message: result.error ?? "网关绑定失败" } });
    return result;
  });

  // 3. Unbuffered SSE event stream passthrough: GET /api/monitor/omb/events -> GET <origin>/api/events
  app.get("/api/monitor/omb/events", async (request, reply) => {
    const actor = requestActor(request);
    if (!canUseNativeChat(actor)) return reply.code(403).send({ error: { code: "FORBIDDEN", message: "无权限访问事件流" } });
    const origin = config.localTaskOrigin;
    if (!origin) return reply.code(503).send({ error: { code: "ENGINE_OFFLINE", message: "OpenMausBot 引擎未配置" } });

    const qs = querySuffix(request.url);
    const upstreamUrl = `${origin}/api/events${qs}`;
    const abort = new AbortController();
    request.raw.once("close", () => abort.abort());

    let upstream: Response;
    try {
      upstream = await fetch(upstreamUrl, {
        method: "GET",
        headers: {
          Origin: origin,
          Accept: "text/event-stream",
          ...(request.headers["last-event-id"] ? { "Last-Event-ID": String(request.headers["last-event-id"]) } : {}),
        },
        redirect: "error",
        signal: abort.signal,
      });
    } catch {
      if (abort.signal.aborted) return;
      return reply.code(503).send({ error: { code: "ENGINE_OFFLINE", message: "无法连接到 OpenMausBot 事件流" } });
    }

    if (!upstream.ok || !upstream.body) {
      return reply.code(upstream.status || 502).send({ error: { code: "UPSTREAM_ERROR", message: "OpenMausBot 事件流不可用" } });
    }

    reply.hijack();
    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-store, must-revalidate",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    reply.raw.flushHeaders?.();

    const nodeStream = Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]);
    nodeStream.on("data", (chunk: Buffer) => {
      if (!reply.raw.writableEnded) reply.raw.write(chunk);
    });
    nodeStream.on("end", () => {
      if (!reply.raw.writableEnded) reply.raw.end();
    });
    nodeStream.on("error", () => {
      if (!reply.raw.writableEnded) reply.raw.end();
    });
    request.raw.once("close", () => {
      nodeStream.destroy();
    });
  });

  // 4. Encapsulated wildcard proxy plugin for JSON & binary passthrough
  await app.register(async function ombWildcardPlugin(sub) {
    // Allow raw binary uploads (images, files, wav audio) inside this encapsulated scope only
    const binaryParser = (_req: FastifyRequest, payload: Buffer, done: (err: Error | null, body?: Buffer) => void) => done(null, payload);
    sub.addContentTypeParser(/^image\/.*/, { parseAs: "buffer", bodyLimit: MAX_BINARY_BYTES }, binaryParser);
    sub.addContentTypeParser(/^audio\/.*/, { parseAs: "buffer", bodyLimit: MAX_BINARY_BYTES }, binaryParser);
    sub.addContentTypeParser(/^application\/octet-stream/, { parseAs: "buffer", bodyLimit: MAX_BINARY_BYTES }, binaryParser);
    sub.addContentTypeParser(/^application\/pdf/, { parseAs: "buffer", bodyLimit: MAX_BINARY_BYTES }, binaryParser);
    sub.addContentTypeParser(/^text\/.*/, { parseAs: "buffer", bodyLimit: MAX_BINARY_BYTES }, binaryParser);

    const handleProxy = async (request: FastifyRequest<{ Params: { "*": string } }>, reply: FastifyReply) => {
      const actor = requestActor(request);
      if (!canUseNativeChat(actor)) return reply.code(403).send({ error: { code: "FORBIDDEN", message: "无权限访问对话引擎" } });
      const origin = config.localTaskOrigin;
      if (!origin) return reply.code(503).send({ error: { code: "ENGINE_OFFLINE", message: "OpenMausBot 引擎未配置" } });

      const method = request.method.toUpperCase();
      if (!ALLOWED_METHODS.has(method)) return reply.code(405).send({ error: { code: "METHOD_NOT_ALLOWED", message: "不支持的请求方法" } });

      const subpath = validateSubpath(request.params["*"]);
      if (!subpath) return reply.code(400).send({ error: { code: "INVALID_PATH", message: "无效的请求路径" } });

      const qs = querySuffix(request.url);
      const upstreamUrl = `${origin}/api/${subpath}${qs}`;
      const headers: Record<string, string> = { Origin: origin };
      const reqContentType = request.headers["content-type"];
      if (typeof reqContentType === "string") headers["Content-Type"] = reqContentType;
      if (typeof request.headers.accept === "string") headers["Accept"] = request.headers.accept;
      if (typeof request.headers.range === "string") headers["Range"] = request.headers.range;

      let body: BodyInit | undefined;
      if (method !== "GET" && method !== "HEAD" && request.body !== undefined && request.body !== null) {
        if (Buffer.isBuffer(request.body)) {
          body = new Uint8Array(request.body);
        } else if (typeof request.body === "string") {
          body = request.body;
        } else {
          body = JSON.stringify(request.body);
          if (!headers["Content-Type"]) headers["Content-Type"] = "application/json";
        }
      }

      let upstream: Response;
      try {
        upstream = await fetch(upstreamUrl, {
          method,
          headers,
          ...(body !== undefined ? { body } : {}),
          redirect: "error",
          signal: AbortSignal.timeout(120_000),
        });
      } catch (err) {
        const isTimeout = err instanceof Error && err.name === "TimeoutError";
        return reply.code(isTimeout ? 504 : 503).send({
          error: {
            code: isTimeout ? "ENGINE_TIMEOUT" : "ENGINE_OFFLINE",
            message: isTimeout ? "OpenMausBot 引擎响应超时" : "无法连接到 OpenMausBot 引擎",
          },
        });
      }

      const contentType = upstream.headers.get("content-type");
      if (contentType) reply.header("Content-Type", contentType);
      const disposition = upstream.headers.get("content-disposition");
      if (disposition) reply.header("Content-Disposition", disposition);
      const contentRange = upstream.headers.get("content-range");
      if (contentRange) reply.header("Content-Range", contentRange);
      const acceptRanges = upstream.headers.get("accept-ranges");
      if (acceptRanges) reply.header("Accept-Ranges", acceptRanges);

      reply.code(upstream.status);
      if (upstream.status === 204 || upstream.status === 304) return reply.send();

      const buf = Buffer.from(await upstream.arrayBuffer());
      return reply.send(buf);
    };

    const proxyWriteSchema = {
      body: {},
    };

    sub.get("/api/monitor/omb/*", handleProxy);
    sub.post("/api/monitor/omb/*", { schema: proxyWriteSchema, bodyLimit: MAX_BINARY_BYTES }, handleProxy);
    sub.put("/api/monitor/omb/*", { schema: proxyWriteSchema, bodyLimit: MAX_BINARY_BYTES }, handleProxy);
    sub.patch("/api/monitor/omb/*", { schema: proxyWriteSchema, bodyLimit: MAX_BINARY_BYTES }, handleProxy);
    sub.delete("/api/monitor/omb/*", { schema: proxyWriteSchema }, handleProxy);
  });
}
