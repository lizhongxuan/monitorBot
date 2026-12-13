import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import type { AppConfig } from "../config.ts";
import type { Actor, Role } from "./domain.ts";

const COOKIE_NAME = "monitor_session";
const SESSION_LIFETIME_MS = 8 * 60 * 60 * 1000;

interface SessionPayload {
  userId: string;
  displayName: string;
  organizationId: string;
  projectId: string;
  roles: Role[];
  csrfToken: string;
  expiresAt: number;
}

export interface FixtureIdentity {
  id: string;
  displayName: string;
  organizationId: string;
  projectId: string;
  roles: Role[];
}

export const fixtureIdentities: FixtureIdentity[] = [
  { id: "fixture-admin", displayName: "合成管理员", organizationId: "00000000-0000-4000-8000-000000000001", projectId: "00000000-0000-4000-8000-000000000101", roles: ["admin"] },
  { id: "fixture-super-admin", displayName: "合成超级管理员", organizationId: "00000000-0000-4000-8000-000000000001", projectId: "00000000-0000-4000-8000-000000000101", roles: ["super_admin"] },
  { id: "fixture-operator", displayName: "合成处理员", organizationId: "00000000-0000-4000-8000-000000000001", projectId: "00000000-0000-4000-8000-000000000101", roles: ["operator"] },
  { id: "fixture-viewer", displayName: "合成只读用户", organizationId: "00000000-0000-4000-8000-000000000001", projectId: "00000000-0000-4000-8000-000000000101", roles: ["viewer"] },
  { id: "fixture-other-org", displayName: "另一组织合成用户", organizationId: "00000000-0000-4000-8000-000000000002", projectId: "00000000-0000-4000-8000-000000000201", roles: ["viewer"] },
];

const FIXTURE_LOAD_USER_COUNT = 100;

function fixtureLoadIdentity(id: string): FixtureIdentity | undefined {
  const match = /^fixture-load-(\d{4})$/.exec(id);
  const number = match?.[1] ? Number(match[1]) : 0;
  if (number < 1 || number > FIXTURE_LOAD_USER_COUNT) return undefined;
  const base = fixtureIdentities[0]!;
  return {
    id,
    displayName: `合成并发用户-${String(number).padStart(4, "0")}`,
    organizationId: base.organizationId,
    projectId: base.projectId,
    roles: ["viewer"],
  };
}

export function allFixtureIdentities(): FixtureIdentity[] {
  return [
    ...fixtureIdentities,
    ...Array.from({ length: FIXTURE_LOAD_USER_COUNT }, (_, index) => fixtureLoadIdentity(`fixture-load-${String(index + 1).padStart(4, "0")}`)!),
  ];
}

declare module "fastify" {
  interface FastifyRequest {
    actor: Actor | null;
  }
}

function signature(secret: string, payload: string): Buffer {
  return createHmac("sha256", secret).update(payload).digest();
}

function serialize(secret: string, payload: SessionPayload): string {
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${encoded}.${signature(secret, encoded).toString("base64url")}`;
}

function deserialize(secret: string, value: string | undefined): SessionPayload | null {
  if (!value) return null;
  const [encoded, supplied] = value.split(".");
  if (!encoded || !supplied) return null;
  try {
    const expected = signature(secret, encoded);
    const actual = Buffer.from(supplied, "base64url");
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
    const payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as SessionPayload;
    if (!payload.userId || !payload.organizationId || !payload.projectId || !payload.csrfToken || payload.expiresAt <= Date.now()) return null;
    if (!Array.isArray(payload.roles) || !payload.roles.every((role) => role === "super_admin" || role === "admin" || role === "reviewer" || role === "operator" || role === "viewer")) return null;
    return payload;
  } catch {
    return null;
  }
}

export function actorFromRequest(request: FastifyRequest): Actor {
  if (!request.actor) throw new Error("Authenticated actor is missing");
  return request.actor;
}

export function hasRole(actor: Actor, ...allowed: Role[]): boolean {
  if (actor.roles.includes("super_admin")) return true;
  return actor.roles.some((role) => allowed.includes(role));
}

export function publicActor(actor: Actor): Omit<Actor, "csrfToken"> {
  const { csrfToken: _csrfToken, ...publicValue } = actor;
  return publicValue;
}

export function setFixtureSession(reply: FastifyReply, config: AppConfig, identity: FixtureIdentity): Actor {
  const actor: Actor = {
    userId: identity.id,
    displayName: identity.displayName,
    organizationId: identity.organizationId,
    projectId: identity.projectId,
    roles: identity.roles,
    authMode: "fixture",
    csrfToken: randomBytes(32).toString("base64url"),
  };
  const payload: SessionPayload = { ...actor, expiresAt: Date.now() + SESSION_LIFETIME_MS };
  reply.setCookie(COOKIE_NAME, serialize(config.sessionSecret, payload), {
    httpOnly: true,
    sameSite: "strict",
    secure: false,
    path: "/",
    maxAge: SESSION_LIFETIME_MS / 1000,
  });
  reply.header("Cache-Control", "no-store");
  return actor;
}

export function clearSession(reply: FastifyReply): void {
  reply.clearCookie(COOKIE_NAME, { path: "/", httpOnly: true, sameSite: "strict" });
}

export function installAuthentication(app: FastifyInstance, config: AppConfig): void {
  app.decorateRequest("actor", null);
  app.addHook("preHandler", async (request, reply) => {
    if (!request.url.startsWith("/api/monitor/")) return;
    if (request.url === "/api/monitor/auth/options" || request.url === "/api/monitor/fixture-login") return;

    const payload = deserialize(config.sessionSecret, request.cookies[COOKIE_NAME]);
    if (!payload) {
      const sourcePushRequest = request.method === "POST"
        && /^\/api\/monitor\/sources\/[0-9a-fA-F-]{36}\/events(?:\?|$)/.test(request.url)
        && typeof request.headers.authorization === "string"
        && request.headers.authorization.startsWith("Bearer ");
      if (sourcePushRequest) return;
      reply.header("Cache-Control", "no-store");
      return reply.code(401).send({ error: { code: "UNAUTHENTICATED", message: "请先登录", requestId: request.id } });
    }
    request.actor = {
      userId: payload.userId,
      displayName: payload.displayName,
      organizationId: payload.organizationId,
      projectId: payload.projectId,
      roles: payload.roles,
      authMode: "fixture",
      csrfToken: payload.csrfToken,
    };

    if (!(["GET", "HEAD", "OPTIONS"] as string[]).includes(request.method)) {
      const supplied = request.headers["x-csrf-token"];
      if (typeof supplied !== "string" || supplied !== payload.csrfToken) {
        return reply.code(403).send({ error: { code: "CSRF_REJECTED", message: "请求校验失败", requestId: request.id } });
      }
    }
  });
}

export function fixtureIdentityFor(id: unknown): FixtureIdentity | undefined {
  return typeof id === "string" ? fixtureIdentities.find((identity) => identity.id === id) ?? fixtureLoadIdentity(id) : undefined;
}
