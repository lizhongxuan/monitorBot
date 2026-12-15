import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import type { AppConfig } from "../config.ts";
import { localActor } from "./personal.ts";
import type { Actor, Role } from "./domain.ts";

const COOKIE_NAME = "monitor_session";
const OIDC_TRANSACTION_COOKIE = "monitor_oidc_transaction";
const OIDC_TRANSACTION_LIFETIME_MS = 5 * 60 * 1000;
const SESSION_LIFETIME_MS = 8 * 60 * 60 * 1000;

interface SessionPayload {
  userId: string;
  displayName: string;
  organizationId: string;
  projectId: string;
  roles: Role[];
  authMode: "fixture" | "oidc";
  csrfToken: string;
  expiresAt: number;
}

export interface OidcLoginTransaction {
  state: string;
  nonce: string;
  codeVerifier: string;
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

function serialize(secret: string, payload: unknown): string {
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${encoded}.${signature(secret, encoded).toString("base64url")}`;
}

function deserializeSigned(secret: string, value: string | undefined): unknown {
  if (!value) return null;
  const [encoded, supplied] = value.split(".");
  if (!encoded || !supplied) return null;
  try {
    const expected = signature(secret, encoded);
    const actual = Buffer.from(supplied, "base64url");
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
    return JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as unknown;
  } catch {
    return null;
  }
}

function deserialize(secret: string, value: string | undefined): SessionPayload | null {
  const candidate = deserializeSigned(secret, value);
  if (!candidate || typeof candidate !== "object") return null;
  try {
    const payload = candidate as SessionPayload;
    if (!payload.userId || !payload.organizationId || !payload.projectId || !payload.csrfToken || payload.expiresAt <= Date.now()) return null;
    if (!Array.isArray(payload.roles) || !payload.roles.every((role) => role === "super_admin" || role === "admin" || role === "reviewer" || role === "operator" || role === "viewer")) return null;
    if (payload.authMode !== "fixture" && payload.authMode !== "oidc") return null;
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
  if (actor.authMode==="local" || actor.roles.includes("super_admin")) return true;
  return actor.roles.some((role) => allowed.includes(role));
}

export function publicActor(actor: Actor): Omit<Actor, "csrfToken"> {
  const { csrfToken: _csrfToken, ...publicValue } = actor;
  return actor.authMode==="local" ? {...publicValue,userId:"me"} : publicValue;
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
  const payload: SessionPayload = { ...actor, authMode: "fixture", expiresAt: Date.now() + SESSION_LIFETIME_MS };
  reply.setCookie(COOKIE_NAME, serialize(config.sessionSecret, payload), {
    httpOnly: true,
    sameSite: "strict",
    secure: config.nodeEnv === "production",
    path: "/",
    maxAge: SESSION_LIFETIME_MS / 1000,
  });
  reply.header("Cache-Control", "no-store");
  return actor;
}

export function setOidcSession(
  reply: FastifyReply,
  config: AppConfig,
  identity: Omit<Actor, "csrfToken" | "authMode"> & { authMode: "oidc" },
): Actor {
  const actor: Actor = { ...identity, csrfToken: randomBytes(32).toString("base64url") };
  const payload: SessionPayload = { ...actor, authMode: "oidc", expiresAt: Date.now() + SESSION_LIFETIME_MS };
  reply.setCookie(COOKIE_NAME, serialize(config.sessionSecret, payload), {
    httpOnly: true,
    sameSite: "lax",
    secure: config.nodeEnv === "production",
    path: "/",
    maxAge: SESSION_LIFETIME_MS / 1000,
  });
  reply.header("Cache-Control", "no-store");
  return actor;
}

export function setOidcLoginTransaction(reply: FastifyReply, config: AppConfig, transaction: Omit<OidcLoginTransaction, "expiresAt">): void {
  const payload: OidcLoginTransaction = { ...transaction, expiresAt: Date.now() + OIDC_TRANSACTION_LIFETIME_MS };
  reply.setCookie(OIDC_TRANSACTION_COOKIE, serialize(config.sessionSecret, payload), {
    httpOnly: true,
    sameSite: "lax",
    secure: config.nodeEnv === "production",
    path: "/api/monitor/auth/oidc",
    maxAge: OIDC_TRANSACTION_LIFETIME_MS / 1000,
  });
  reply.header("Cache-Control", "no-store");
}

export function oidcLoginTransactionFromRequest(request: FastifyRequest, config: AppConfig): OidcLoginTransaction | null {
  const value = deserializeSigned(config.sessionSecret, request.cookies[OIDC_TRANSACTION_COOKIE]);
  if (!value || typeof value !== "object") return null;
  const transaction = value as OidcLoginTransaction;
  if (typeof transaction.state !== "string" || !transaction.state
    || typeof transaction.nonce !== "string" || !transaction.nonce
    || typeof transaction.codeVerifier !== "string" || !transaction.codeVerifier
    || typeof transaction.expiresAt !== "number" || transaction.expiresAt <= Date.now()) return null;
  return transaction;
}

export function clearOidcLoginTransaction(reply: FastifyReply, config: AppConfig): void {
  reply.clearCookie(OIDC_TRANSACTION_COOKIE, {
    path: "/api/monitor/auth/oidc",
    httpOnly: true,
    sameSite: "lax",
    secure: config.nodeEnv === "production",
  });
}

export function clearSession(reply: FastifyReply, config: AppConfig): void {
  reply.clearCookie(COOKIE_NAME, {
    path: "/",
    httpOnly: true,
    sameSite: "lax",
    secure: config.nodeEnv === "production",
  });
}

export function installAuthentication(app: FastifyInstance, config: AppConfig): void {
  app.decorateRequest("actor", null);
  const profile=config.personal;
  if(profile){
    if(config.oidc || config.localFixtureAuth || config.trustedProxies?.length ||
        !["127.0.0.1","localhost","::1"].includes(config.host))throw new Error("Invalid personal mode configuration");
    const csrf=randomBytes(32).toString("base64url");
    app.addHook("onRequest",async (request,reply)=>{
      reply.header("X-Frame-Options","DENY");
      reply.header("Cross-Origin-Resource-Policy","same-origin");
      const host=request.headers.host?.toLowerCase();
      const origin=request.headers.origin;
      const peer=request.raw.socket.remoteAddress;
      const port=request.raw.socket.localPort || config.port;
      const authorities=["127.0.0.1","localhost","[::1]"].map(name=>name+(port===80?"":":"+port));
      // Vite preserves the browser's original Host and Origin on the local dev proxy.
      if(config.nodeEnv==="development")authorities.push("127.0.0.1:5173");
      if(!peer || !["127.0.0.1","::1","::ffff:127.0.0.1"].includes(peer) || !host || !authorities.includes(host) ||
          (origin && origin!=="http://"+host)){
        return reply.code(403).send({error:{code:"LOCAL_ONLY",message:"仅限这台电脑访问"}});
      }
      if(!request.url.startsWith("/api/monitor/"))return;
      reply.header("Cache-Control","no-store");
      const site=request.headers["sec-fetch-site"];
      if(site && site!=="same-origin" && site!=="none")
        return reply.code(403).send({error:{code:"LOCAL_ONLY",message:"请从本机页面访问"}});
      if(!["GET","HEAD","OPTIONS"].includes(request.method) && request.headers["x-csrf-token"]!==csrf)
        return reply.code(403).send({error:{code:"CSRF_REJECTED",message:"本机服务已更新，请刷新页面。"}});
      request.actor=localActor(profile,csrf);
    });
    return;
  }
  app.addHook("preHandler", async (request, reply) => {
    if (!request.url.startsWith("/api/monitor/")) return;
    const path = request.url.split("?", 1)[0];
    if (path === "/api/monitor/auth/options" || path === "/api/monitor/fixture-login"
      || path === "/api/monitor/auth/oidc/start" || path === "/api/monitor/auth/oidc/callback") return;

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
      authMode: payload.authMode,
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
