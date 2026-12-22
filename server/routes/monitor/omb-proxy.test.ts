import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import fastify, { type FastifyInstance } from "fastify";
import { registerMonitorRoutes } from "./index.ts";
import { registerOmbProxyRoutes } from "./omb-proxy.ts";
import { mainInstruction, shippedMainPrompt } from "./native-bots.ts";
import { AJV_OPTIONS, rejectUnknownFields } from "../../strict-schemas.ts";
import type { AppConfig } from "../../config.ts";
import type { MonitorDatabase } from "../../monitor/store/database.ts";

it("keeps the retired global engine proxy out of the product routes", async () => {
  const app = fastify({ logger: false, ajv: AJV_OPTIONS });
  try {
    await registerMonitorRoutes(app, {config:{} as AppConfig, database:{} as MonitorDatabase});
    await app.ready();
    expect(app.hasRoute({method:"POST",url:"/api/monitor/chats/messages"})).toBe(true);
    for (const url of ["/api/monitor/omb/events","/api/monitor/omb/bots","/api/monitor/omb/*"]) {
      expect(app.hasRoute({method:"GET",url})).toBe(false);
    }
  } finally { await app.close(); }
});

describe("OpenMausBot proxy & native-bots safety", () => {
  let upstream: Server;
  let upstreamOrigin: string;
  let app: FastifyInstance;
  let lastRequest: { method?: string | undefined; url?: string | undefined; origin?: string | undefined; contentType?: string | undefined; body?: string; rawLength?: number } = {};

  beforeAll(async () => {
    upstream = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", c => chunks.push(c));
      req.on("end", () => {
        const buf = Buffer.concat(chunks);
        lastRequest = {
          method: req.method,
          url: req.url,
          origin: typeof req.headers.origin === "string" ? req.headers.origin : undefined,
          contentType: typeof req.headers["content-type"] === "string" ? req.headers["content-type"] : undefined,
          body: buf.toString("utf8"),
          rawLength: buf.length,
        };
        if (req.url?.startsWith("/api/instances")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ instances: [{ id: "codex", name: "Codex", models: ["gpt-5"] }], version: "0.1.213" }));
          return;
        }
        if (req.url?.startsWith("/api/events")) {
          res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
          res.write(`id: 1\ndata: ${JSON.stringify({ kind: "hello", cursor: "s1:1" })}\n\n`);
          res.end();
          return;
        }
        if (req.url?.startsWith("/api/attachments")) {
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ name: "img-1.png", size: buf.length }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, echoedUrl: req.url, echoedMethod: req.method }));
      });
    });

    await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
    const addr = upstream.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    upstreamOrigin = `http://127.0.0.1:${port}`;

    app = fastify({ logger: false, ajv: AJV_OPTIONS });
    rejectUnknownFields(app);
    app.decorateRequest("actor", null);
    app.addHook("onRequest", async (req) => {
      const role = req.headers["x-test-role"] as string | undefined;
      if (role === "none") return;
      req.actor = {
        userId: "user-1",
        displayName: "Owner",
        organizationId: "org-1",
        projectId: "proj-1",
        roles: [role === "viewer" ? "viewer" : "admin"],
        authMode: role === "viewer" ? "fixture" : "local",
        csrfToken: "csrf-test",
      };
    });

    const mockConfig = { localTaskOrigin: upstreamOrigin } as AppConfig;
    const mockDb = {} as MonitorDatabase;
    await registerOmbProxyRoutes(app, { config: mockConfig, database: mockDb });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    await new Promise<void>(resolve => upstream.close(() => resolve()));
  });

  it("reports engine availability via GET /api/monitor/omb/status", async () => {
    const res = await app.inject({ method: "GET", url: "/api/monitor/omb/status" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      available: true,
      originConfigured: true,
      instanceCount: 1,
      engineVersion: "0.1.213",
    });
  });

  it("proxies GET requests with query params and Origin header", async () => {
    const res = await app.inject({ method: "GET", url: "/api/monitor/omb/bots?messages=20" });
    expect(res.statusCode).toBe(200);
    expect(res.json().echoedUrl).toBe("/api/bots?messages=20");
    expect(lastRequest.origin).toBe(upstreamOrigin);
  });

  it("proxies POST JSON payloads without strict-schema rejection", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/monitor/omb/bots/bot-1/messages",
      payload: { text: "你好", mode: "goal", customOpenMausField: 123 },
    });
    expect(res.statusCode).toBe(200);
    expect(lastRequest.method).toBe("POST");
    expect(JSON.parse(lastRequest.body || "{}")).toEqual({ text: "你好", mode: "goal", customOpenMausField: 123 });
  });

  it("proxies raw binary image uploads cleanly", async () => {
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const res = await app.inject({
      method: "POST",
      url: "/api/monitor/omb/attachments",
      headers: { "content-type": "image/png" },
      payload: pngBytes,
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({ name: "img-1.png", size: 8 });
  });

  it("rejects path traversal and viewer-only callers", async () => {
    const badPath = await app.inject({ method: "GET", url: "/api/monitor/omb/..%2Fsecret" });
    expect(badPath.statusCode).toBe(400);

    const viewer = await app.inject({
      method: "GET",
      url: "/api/monitor/omb/status",
      headers: { "x-test-role": "viewer" },
    });
    expect(viewer.statusCode).toBe(403);
  });

  it("shippedMainPrompt does not overwrite user-customized soul", () => {
    const shipped = mainInstruction("moni12345678");
    expect(shippedMainPrompt(shipped)).toBe(true);
    expect(shippedMainPrompt(shipped + "\n请总是用英文回复我。")).toBe(false);
    expect(shippedMainPrompt("我是用户自定义的助手提示词")).toBe(false);
  });
});
