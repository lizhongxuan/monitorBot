import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { OpenMausBotAdapter } from "./client.ts";

interface ReplyPlan {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
  hang?: boolean;
}

const servers: Array<{ server: ReturnType<typeof createServer>; socketPath?: string }> = [];

async function stub(plan: (request: IncomingMessage, response: ServerResponse, body: string) => ReplyPlan | Promise<ReplyPlan>) {
  const seen: Array<{ method: string; url: string; authorization?: string; body: string }> = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks).toString("utf8");
    seen.push({
      method: request.method ?? "",
      url: request.url ?? "",
      ...(typeof request.headers.authorization === "string" ? { authorization: request.headers.authorization } : {}),
      body,
    });
    const reply = await plan(request, response, body);
    if (reply.hang) return;
    response.writeHead(reply.status, { "content-type": "application/json", ...reply.headers });
    response.end(reply.body === undefined ? "" : JSON.stringify(reply.body));
  });
  servers.push({ server });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Fixture did not bind to TCP");
  return { baseUrl: `http://127.0.0.1:${address.port}`, seen };
}

async function stubSocket(plan: (request: IncomingMessage, response: ServerResponse, body: string) => ReplyPlan | Promise<ReplyPlan>) {
  const seen: Array<{ method: string; url: string; authorization?: string; body: string }> = [];
  const socketPath = join(tmpdir(), `omb-${randomUUID().slice(0, 8)}.sock`);
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks).toString("utf8");
    seen.push({
      method: request.method ?? "",
      url: request.url ?? "",
      ...(typeof request.headers.authorization === "string" ? { authorization: request.headers.authorization } : {}),
      body,
    });
    const reply = await plan(request, response, body);
    if (reply.hang) return;
    response.writeHead(reply.status, { "content-type": "application/json", ...reply.headers });
    response.end(reply.body === undefined ? "" : JSON.stringify(reply.body));
  });
  servers.push({ server, socketPath });
  server.listen(socketPath);
  await once(server, "listening");
  return { socketPath, seen };
}

function client(baseUrl: string, options: { timeoutMs?: number; key?: string } = {}) {
  return new OpenMausBotAdapter({
    baseUrl,
    botId: "monitor-bot",
    keyProvider: () => options.key ?? "fixture-secret",
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  });
}

function socketClient(socketPath: string, options: { timeoutMs?: number; key?: string } = {}) {
  return new OpenMausBotAdapter({
    socketPath,
    botId: "monitor-bot",
    keyProvider: () => options.key ?? "fixture-secret",
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  });
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(async ({ server, socketPath }) => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    if (socketPath) await unlink(socketPath).catch(() => undefined);
  }));
});

describe("OpenMausBotAdapter", () => {
  it("sends only to the configured restricted Bot API and returns a completed reply", async () => {
    const fixture = await stub(() => ({ status: 200, body: { thread: "thread_1", reply: "Risk confirmed" } }));
    const result = await client(fixture.baseUrl).submit({ message: "Synthetic evidence" });
    expect(result).toEqual({ status: "completed", thread: "thread_1", reply: "Risk confirmed" });
    expect(fixture.seen).toHaveLength(1);
    expect(fixture.seen[0]).toMatchObject({
      method: "POST",
      url: "/hooks/api/bots/monitor-bot/messages",
      authorization: "Bearer fixture-secret",
      body: JSON.stringify({ message: "Synthetic evidence", wait: 0 }),
    });
  });

  it("uses a private Unix socket for submit and thread inspection without forwarding elsewhere", async () => {
    const fixture = await stubSocket(request => request.method === "POST"
      ? { status: 202, body: { thread: "socket_thread", status: "working" } }
      : { status: 200, body: { thread: "socket_thread", reply: "Synthetic socket result" } });
    const adapter = socketClient(fixture.socketPath);
    expect(await adapter.submit({ message: "Synthetic evidence" })).toEqual({ status: "working", thread: "socket_thread" });
    expect(await adapter.inspect("socket_thread")).toEqual({ status: "completed", thread: "socket_thread", reply: "Synthetic socket result" });
    expect(fixture.seen).toEqual([
      {
        method: "POST",
        url: "/hooks/api/bots/monitor-bot/messages",
        authorization: "Bearer fixture-secret",
        body: JSON.stringify({ message: "Synthetic evidence", wait: 0 }),
      },
      {
        method: "GET",
        url: "/hooks/api/bots/monitor-bot/messages?thread=socket_thread",
        authorization: "Bearer fixture-secret",
        body: "",
      },
    ]);
  });

  it("rejects redirect responses from a Unix socket without following Location", async () => {
    const fixture = await stubSocket(() => ({ status: 302, headers: { location: "https://example.invalid/collect" } }));
    const result = await socketClient(fixture.socketPath).submit({ message: "One attempt" });
    expect(result).toEqual({ status: "unknown", reason: "connection" });
    expect(fixture.seen).toHaveLength(1);
  });

  it("preserves a needs-approval response without claiming the turn completed", async () => {
    const fixture = await stub(() => ({ status: 202, body: { thread: "approval_1", status: "needs_approval" } }));
    expect(await client(fixture.baseUrl).submit({ message: "Review synthetic change" })).toEqual({ status: "needs_approval", thread: "approval_1" });
    expect(fixture.seen).toHaveLength(1);
  });

  it("preserves working and approval states, and resumes only by thread inspection", async () => {
    const fixture = await stub(request => {
      if (request.method === "POST") return { status: 202, body: { thread: "thread_2", status: "working" } };
      if (fixtureCalls++ === 0) return { status: 202, body: { thread: "thread_2", status: "needs_approval" } };
      return { status: 200, body: { thread: "thread_2", reply: "Approved result" } };
    });
    let fixtureCalls = 0;
    const adapter = client(fixture.baseUrl);
    expect(await adapter.submit({ message: "Analyze" })).toEqual({ status: "working", thread: "thread_2" });
    expect(await adapter.inspect("thread_2")).toEqual({ status: "needs_approval", thread: "thread_2" });
    expect(await adapter.inspect("thread_2")).toEqual({ status: "completed", thread: "thread_2", reply: "Approved result" });
    expect(fixture.seen.filter(item => item.method === "POST")).toHaveLength(1);
    expect(fixture.seen.slice(1).map(item => item.url)).toEqual([
      "/hooks/api/bots/monitor-bot/messages?thread=thread_2",
      "/hooks/api/bots/monitor-bot/messages?thread=thread_2",
    ]);
  });

  it("maps 409 and 429 without retrying, retaining a bounded Retry-After", async () => {
    for (const expected of [
      { status: "busy" as const },
      { status: "rate_limited" as const, retryAfterSeconds: 7 },
    ]) {
      const fixture = await stub(() => expected.status === "busy"
        ? { status: 409, body: { error: "busy" } }
        : { status: 429, body: { error: "limited" }, headers: { "retry-after": "7" } });
      const result = await client(fixture.baseUrl).submit({ message: "One attempt" });
      expect(result).toEqual(expected);
      expect(fixture.seen).toHaveLength(1);
    }
  });

  it("maps authentication and explicit Bot API failures without exposing response bodies", async () => {
    const cases = [
      [401, { status: "failed", code: "unauthorized" }],
      [403, { status: "failed", code: "forbidden" }],
      [404, { status: "failed", code: "not_found" }],
      [413, { status: "failed", code: "too_large" }],
      [415, { status: "failed", code: "unsupported_media" }],
      [502, { status: "failed", code: "bot_failed" }],
    ] as const;
    for (const [status, expected] of cases) {
      const fixture = await stub(() => ({ status, body: { error: "fixture-private-detail" } }));
      expect(await client(fixture.baseUrl).submit({ message: "One attempt" })).toEqual(expected);
      expect(fixture.seen).toHaveLength(1);
    }
  });

  it("treats an accepted-but-unreadable POST as unknown and never retries", async () => {
    const fixture = await stub(() => ({ status: 202, body: { status: "working" } }));
    const result = await client(fixture.baseUrl).submit({ message: "One attempt" });
    expect(result).toEqual({ status: "unknown", reason: "invalid_response" });
    expect(fixture.seen).toHaveLength(1);
  });

  it("marks a timed-out POST unknown without retrying", async () => {
    const fixture = await stub(() => ({ status: 202, hang: true }));
    const result = await client(fixture.baseUrl, { timeoutMs: 25 }).submit({ message: "One attempt" });
    expect(result).toEqual({ status: "unknown", reason: "timeout" });
    expect(fixture.seen).toHaveLength(1);
  });

  it("rejects insecure non-loopback endpoints and oversized messages before sending", async () => {
    expect(() => client("http://monitor-bot.internal")).toThrow(/HTTPS/);
    const fixture = await stub(() => ({ status: 200, body: { thread: "t", reply: "unused" } }));
    const result = await client(fixture.baseUrl).submit({ message: "x".repeat(20_001) });
    expect(result).toEqual({ status: "failed", code: "too_large" });
    expect(fixture.seen).toHaveLength(0);
  });

  it("rejects redirects so the bearer key cannot be forwarded to another host", async () => {
    const fixture = await stub(() => ({ status: 302, headers: { location: "https://example.invalid/collect" } }));
    const result = await client(fixture.baseUrl).submit({ message: "One attempt" });
    expect(result).toEqual({ status: "unknown", reason: "connection" });
    expect(fixture.seen).toHaveLength(1);
  });
});
