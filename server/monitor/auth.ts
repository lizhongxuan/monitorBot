import { createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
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

// P0-1 (personal mode): any process on this computer can call the loopback API
// and read GET /session (sec-fetch-site is just a header a script can set), so
// the CSRF token alone does not prove a person is acting. R5 line S (P1-3,
// P2-6): in personal mode EVERY write needs the browser cookie, which is only
// set by POST /session/claim with a launch token. It is checked here once for
// all routes instead of a route list. The only exceptions: the claim itself,
// and a source push that carries its own Bearer credential (the route checks it).
//
// R5 line S (P1-1): a launch token works once. The claim that uses it retires
// it; a new one exists only when the server prints its start-up link or the
// launcher asks for a fresh link over IPC (each request retires the previous
// one). No GET hands a token out, and sub-Bots never see one.
const LOCAL_COOKIE="monitor_local";
/** IPC message types between the launcher and its server child (see launcher.ts requestLaunchLink). */
export const LAUNCH_LINK_REQUEST="monitorbot:launch-link-request";
export const LAUNCH_LINK_REPLY="monitorbot:launch-link";
const SOURCE_PUSH=/^\/api\/monitor\/sources\/[0-9a-fA-F-]{36}\/events$/;
const TOOL_GATEWAY="/api/monitor/tools/mcp";
interface Pairing { id:string; code:string; expiresAt:number; remaining:number }
interface LocalSecrets { launch: string|undefined; browser: string; pairing?:Pairing; pairedId?:string }
const localSecrets=new WeakMap<FastifyInstance,LocalSecrets>();

const sameSecret=(a: unknown, b: string|undefined)=>{
  if(typeof a!=="string" || typeof b!=="string")return false;
  const x=Buffer.from(a),y=Buffer.from(b);
  return x.length===y.length && timingSafeEqual(x,y);
};

/** The launch token that would work right now, if any (tests only). */
export function localLaunchToken(app: FastifyInstance): string|undefined {
  return localSecrets.get(app)?.launch;
}

/** Make a new one-time launch token; the previous one stops working. */
export function issueLaunchToken(app: FastifyInstance): string|undefined {
  const s=localSecrets.get(app);
  if(!s)return undefined;
  s.launch=randomBytes(32).toString("base64url");
  return s.launch;
}

/** True when this request carries the browser cookie set by a launch-token claim. */
export function localBrowserConfirmed(app: FastifyInstance, request: FastifyRequest): boolean {
  const s=localSecrets.get(app);
  return !!s && sameSecret(request.cookies?.[LOCAL_COOKIE],s.browser);
}

// Pairing has its own short-lived challenge. Never reuse or rotate the launcher's token.
// Only the browser that requested a code receives its digits, and only on creation.
export function issuePairing(app:FastifyInstance) {
  const s=localSecrets.get(app)!;
  const id=randomBytes(16).toString("hex");
  const code=String(randomInt(100_000_000)).padStart(8,"0");
  const expiresAt=Date.now()+120_000;
  s.pairing={id,code,expiresAt,remaining:5};
  return {id,code,expiresAt};
}

export function pairingStatus(app:FastifyInstance,id:string,cancel=false) {
  const s=localSecrets.get(app)!;
  if (s.pairedId===id) return "paired";
  if (s.pairing?.id!==id) return "expired";
  if (!cancel && Date.now()<s.pairing.expiresAt) return "pending";
  delete s.pairing;
  return "expired";
}

export function claimPairing(app:FastifyInstance,request:FastifyRequest,reply:FastifyReply,code:string) {
  const s=localSecrets.get(app);
  if (!s?.pairing || request.headers["sec-fetch-site"]!=="same-origin") return false;
  const challenge=s.pairing;
  if (pairingStatus(app,challenge.id)!=="pending") return false;
  if (!sameSecret(code,challenge.code)) {
    if (--challenge.remaining===0) delete s.pairing;
    return false;
  }
  // Consume synchronously, before the cookie is returned even for overlapping requests.
  delete s.pairing;
  s.pairedId=challenge.id;
  return confirmBrowser(reply,s);
}

/** Exchange the launch token for the HttpOnly browser cookie, once. Same-origin POST only. */
export function claimLocalBrowser(app: FastifyInstance, request: FastifyRequest, reply: FastifyReply, token: unknown): boolean {
  const s=localSecrets.get(app);
  if(!s || request.headers["sec-fetch-site"]!=="same-origin" || !sameSecret(token,s.launch))return false;
  s.launch=undefined; // spent: a copy in the browser history, a log or another process no longer works
  return confirmBrowser(reply,s);
}

function confirmBrowser(reply:FastifyReply,s:LocalSecrets) {
  // R6 P1-12: kept 30 days, so a bookmark still confirms after the browser or the computer restarts.
  reply.setCookie(LOCAL_COOKIE,s.browser,{httpOnly:true,sameSite:"strict",secure:false,path:"/api/monitor",maxAge:30*86_400});
  return true;
}

/**
 * R6 P1-12: with MONITOR_HOME set (the launcher sets it), the browser cookie
 * secret and the CSRF token survive a restart in a 0600 file there, so a page
 * that was already open (or a bookmark) keeps working after the LaunchAgent
 * restarts everything. The launch token stays one-time and in memory only.
 * A file that is not a private regular file of this user is replaced.
 */
export function keptBrowserSession(env: NodeJS.ProcessEnv): { browser: string; csrf: string } | undefined {
  const home=env.MONITOR_HOME?.trim();
  if(!home || !isAbsolute(home))return undefined;
  const file=join(home,"browser-session.json");
  const ok=(v: unknown): v is {browser:string;csrf:string}=>!!v && typeof v==="object" &&
    [ (v as {browser?:unknown}).browser,(v as {csrf?:unknown}).csrf ].every(x=>typeof x==="string" && /^[\w-]{43}$/.test(x));
  try {
    const info=lstatSync(file);
    if(info.isFile() && (info.mode & 0o077)===0 && info.uid===process.getuid?.()){
      const v=JSON.parse(readFileSync(file,"utf8"));
      if(ok(v))return {browser:v.browser,csrf:v.csrf};
    }
  } catch { /* not written yet */ }
  const fresh={browser:randomBytes(32).toString("base64url"),csrf:randomBytes(32).toString("base64url")};
  try {
    mkdirSync(home,{recursive:true,mode:0o700});
    const tmp=`${file}.${randomBytes(6).toString("hex")}.tmp`;
    writeFileSync(tmp,JSON.stringify(fresh),{mode:0o600,flag:"wx"});
    renameSync(tmp,file);
  } catch { /* cannot keep it: this process still works, a restart needs a new launch link */ }
  return fresh;
}

// Tool registry (full line): a gateway tool reuses the member's own HTTP route in process (app.inject), acting
// with exactly the roles of the member its token was issued for. The request carries a per-process secret that
// never leaves memory, so nothing outside this process can take this path; it is checked before anything else.
const internalSecrets=new WeakMap<FastifyInstance,string>();
const INTERNAL_HEADER="x-monitor-internal";
const INTERNAL_ACTOR="x-monitor-internal-actor";

/** Headers for an in-process request (app.inject only) that acts as this actor. */
export function internalHeaders(app: FastifyInstance, actor: Actor): Record<string,string> {
  const secret=internalSecrets.get(app);
  if(!secret)throw new Error("authentication not installed");
  return {[INTERNAL_HEADER]:secret,[INTERNAL_ACTOR]:Buffer.from(JSON.stringify(actor)).toString("base64url")};
}

function internalActor(app: FastifyInstance, request: FastifyRequest): Actor|undefined {
  const supplied=request.headers[INTERNAL_HEADER];
  if(supplied===undefined)return;
  const secret=internalSecrets.get(app);
  // A real socket never carries it: light-my-request marks injected requests.
  const injected=(request.raw as {_lightMyRequest?: unknown})._lightMyRequest!==undefined;
  if(!injected || !sameSecret(supplied,secret))return;
  try {
    const a=JSON.parse(Buffer.from(String(request.headers[INTERNAL_ACTOR]??""),"base64url").toString()) as Actor;
    return typeof a?.userId==="string" && typeof a.organizationId==="string" && typeof a.projectId==="string" && Array.isArray(a.roles) ? a : undefined;
  } catch { return; }
}

export function installAuthentication(app: FastifyInstance, config: AppConfig): void {
  app.decorateRequest("actor", null);
  internalSecrets.set(app,randomBytes(32).toString("base64url"));
  app.addHook("onRequest",async (request,reply)=>{
    if(request.headers[INTERNAL_HEADER]===undefined)return;
    const actor=internalActor(app,request);
    if(!actor)return reply.code(403).send({error:{code:"FORBIDDEN",message:"forbidden"}});
    request.actor=actor;
  });
  const profile=config.personal;
  if(profile){
    if(config.oidc || config.localFixtureAuth || config.trustedProxies?.length ||
        !["127.0.0.1","localhost","::1"].includes(config.host))throw new Error("Invalid personal mode configuration");
    const kept=keptBrowserSession(process.env);
    const csrf=kept?.csrf ?? randomBytes(32).toString("base64url");
    const secrets: LocalSecrets={launch:randomBytes(32).toString("base64url"),browser:kept?.browser ?? randomBytes(32).toString("base64url")};
    localSecrets.set(app,secrets);
    let onIpc: ((message: unknown)=>void)|undefined;
    app.addHook("onListen",async()=>{
      const address=app.server.address();
      const port=address && typeof address==="object" ? address.port : config.port;
      const link=(t: string)=>`http://127.0.0.1:${port}/?launch=${t}`;
      process.stdout.write(`本机链接（只在这台电脑的浏览器打开，不要分享）：${link(secrets.launch ?? issueLaunchToken(app)!)}\n`);
      // Started by the launcher (an IPC channel exists): it asks for a fresh
      // link each time it opens the browser, so a token never sits on a command line.
      if(typeof process.send==="function" && !onIpc){
        onIpc=(message: unknown)=>{
          const m=message as {type?: unknown; id?: unknown}|null;
          if(m?.type!==LAUNCH_LINK_REQUEST || typeof m.id!=="string")return;
          process.send?.({type:LAUNCH_LINK_REPLY,id:m.id,link:link(issueLaunchToken(app)!)});
        };
        process.on("message",onIpc);
      }
    });
    app.addHook("onClose",async()=>{ if(onIpc)process.off("message",onIpc); onIpc=undefined; });
    app.addHook("onRequest",async (request,reply)=>{
      if(request.actor)return; // an in-process tool request (internalActor), already authenticated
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
      const path=request.url.split("?",1)[0]!;
      // Browsers always send sec-fetch-site on fetch(); a script without it gets no CSRF token.
      if(path==="/api/monitor/session" && site!=="same-origin")
        return reply.code(403).send({error:{code:"LOCAL_ONLY",message:"请从本机页面访问"}});
      const write=!["GET","HEAD","OPTIONS"].includes(request.method);
      // Retest P1-D: any local process (a command a sub-Bot was allowed to run, another user) read every task
      // without a credential. Reads need the local browser cookie too; only the session itself answers without it,
      // so the page can say it is not confirmed (it carries no record, and its CSRF token alone permits nothing).
      if(!write && path!=="/api/monitor/session" && !localBrowserConfirmed(app,request))
        return reply.code(403).send({error:{code:"LOCAL_CONFIRM_REQUIRED",
          message:"这个页面还没确认是本机浏览器：请用最近一次启动给出的本机链接打开（再运行一次 npm run desktop:start 会打开新的链接）。"}});
      // A data source authenticates with its own Bearer credential; the route checks it and acts as that source.
      // Tool registry L2: the executor calls the main Bot's tool gateway with that Bot's token, never a browser.
      if(write && request.method==="POST" && (SOURCE_PUSH.test(path) || path===TOOL_GATEWAY) &&
          typeof request.headers.authorization==="string" && request.headers.authorization.startsWith("Bearer "))return;
      if(write && request.headers["x-csrf-token"]!==csrf)
        return reply.code(403).send({error:{code:"CSRF_REJECTED",message:"本机服务已更新，请刷新页面。"}});
      if(write && path!=="/api/monitor/session/claim" && (site!=="same-origin" || !localBrowserConfirmed(app,request)))
        return reply.code(403).send({error:{code:"LOCAL_CONFIRM_REQUIRED",
          message:"修改和确认只能在本机浏览器里完成：请用最近一次启动给出的本机链接打开页面（用启动器的话，再运行一次 npm run desktop:start 会打开新的链接）。"}});
      request.actor=localActor(profile,csrf);
    });
    return;
  }
  app.addHook("preHandler", async (request, reply) => {
    if (request.actor) return; // an in-process tool request (internalActor), already authenticated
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
      if (request.method === "POST" && path === TOOL_GATEWAY && typeof request.headers.authorization === "string"
        && request.headers.authorization.startsWith("Bearer ")) return;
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
