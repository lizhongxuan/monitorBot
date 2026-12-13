import { createHash, createSign, generateKeyPairSync, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import cookie from "@fastify/cookie";
import fastify from "fastify";
import type { QueryResult, QueryResultRow } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { loadConfig, type AppConfig } from "../config.ts";
import { installAuthentication } from "../monitor/auth.ts";
import type { StoreScope, StoreTransaction } from "../monitor/store/types.ts";
import type { MonitorDatabase } from "../monitor/store/database.ts";
import { registerAuthRoutes } from "./auth.ts";

const clientId = "monitorbot-oidc-test-client";
const clientSecret = "synthetic-oidc-test-client-secret";
const organizationId = "00000000-0000-4000-8000-000000000001";
const projectId = "00000000-0000-4000-8000-000000000101";
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "monitorbot-oidc-test-key", alg: "RS256", use: "sig" };

interface IssuedCode {
  subject: string;
  nonce: string;
  codeChallenge: string;
  redirectUri: string;
  clientId: string;
  forceWrongNonce: boolean;
}

const issuedCodes = new Map<string, IssuedCode>();
let provider: Server;
let issuer: string;
let providerPort: number;

function json(reply: ServerResponse, body: unknown, status = 200): void {
  reply.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  reply.end(JSON.stringify(body));
}

async function readBody(request: IncomingMessage): Promise<URLSearchParams> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}

function signIdToken(input: { subject: string; nonce: string; wrongNonce: boolean; now: number }): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", kid: jwk.kid, typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({
    iss: issuer,
    aud: clientId,
    sub: input.subject,
    iat: input.now,
    exp: input.now + 300,
    nonce: input.wrongNonce ? "unexpected-nonce" : input.nonce,
    name: input.subject === "subject-admin" ? "Test Super Admin" : "Test Viewer",
  })).toString("base64url");
  const content = `${header}.${payload}`;
  const signature = createSign("RSA-SHA256").update(content).sign(privateKey).toString("base64url");
  return `${content}.${signature}`;
}

async function handleProvider(request: IncomingMessage, reply: ServerResponse): Promise<void> {
  const url = new URL(request.url ?? "/", `http://127.0.0.1:${providerPort}`);
  if (url.pathname === "/.well-known/openid-configuration" && request.method === "GET") {
    json(reply, {
      issuer,
      authorization_endpoint: new URL("authorize", issuer).href,
      token_endpoint: new URL("token", issuer).href,
      jwks_uri: new URL("jwks", issuer).href,
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      subject_types_supported: ["public"],
      id_token_signing_alg_values_supported: ["RS256"],
      token_endpoint_auth_methods_supported: ["client_secret_basic"],
      grant_types_supported: ["authorization_code"],
      scopes_supported: ["openid", "profile", "email"],
      code_challenge_methods_supported: ["S256"],
    });
    return;
  }
  if (url.pathname === "/jwks" && request.method === "GET") {
    json(reply, { keys: [jwk] });
    return;
  }
  if (url.pathname === "/authorize" && request.method === "GET") {
    const code = `synthetic-code-${randomBytes(18).toString("base64url")}`;
    issuedCodes.set(code, {
      subject: url.searchParams.get("test_subject") ?? "subject-admin",
      nonce: url.searchParams.get("nonce") ?? "",
      codeChallenge: url.searchParams.get("code_challenge") ?? "",
      redirectUri: url.searchParams.get("redirect_uri") ?? "",
      clientId: url.searchParams.get("client_id") ?? "",
      forceWrongNonce: url.searchParams.get("test_wrong_nonce") === "1",
    });
    const callback = new URL(url.searchParams.get("redirect_uri") ?? "http://127.0.0.1:4170/");
    callback.searchParams.set("code", code);
    callback.searchParams.set("state", url.searchParams.get("state") ?? "");
    reply.writeHead(302, { location: callback.href, "cache-control": "no-store" });
    reply.end();
    return;
  }
  if (url.pathname === "/token" && request.method === "POST") {
    const body = await readBody(request);
    const authorization = request.headers.authorization?.startsWith("Basic ")
      ? Buffer.from(request.headers.authorization.slice("Basic ".length), "base64").toString("utf8").split(":")
      : [];
    const code = body.get("code") ?? "";
    const issued = issuedCodes.get(code);
    const clientMatches = (authorization[0] === clientId && authorization[1] === clientSecret)
      || (body.get("client_id") === clientId && body.get("client_secret") === clientSecret);
    const verifier = body.get("code_verifier") ?? "";
    const expectedChallenge = createHash("sha256").update(verifier).digest("base64url");
    if (!issued || !clientMatches || issued.clientId !== clientId
      || body.get("grant_type") !== "authorization_code" || issued.redirectUri !== body.get("redirect_uri")
      || expectedChallenge !== issued.codeChallenge) {
      json(reply, { error: "invalid_grant" }, 400);
      return;
    }
    issuedCodes.delete(code);
    const idToken = signIdToken({
      subject: issued.subject,
      nonce: issued.nonce,
      wrongNonce: issued.forceWrongNonce,
      now: Math.floor(Date.now() / 1000),
    });
    json(reply, { access_token: "synthetic-access-token", token_type: "Bearer", expires_in: 300, id_token: idToken });
    return;
  }
  json(reply, { error: "not_found" }, 404);
}

class StubDatabase {
  readonly membershipRoles: string[] = [];
  readonly auditActions: string[] = [];
  membershipStatus = "ACTIVE";

  async transaction<T>(scope: StoreScope, work: (tx: StoreTransaction) => Promise<T>): Promise<T> {
    const tx = {
      scope,
      query: async <Row extends QueryResultRow = QueryResultRow>(text: string, values?: readonly unknown[]) => {
        let rows: Row[] = [];
        if (text.includes("INSERT INTO project_memberships")) this.membershipRoles.push(String(values?.[3]));
        if (text.includes("SELECT status FROM project_memberships")) rows = [{ status: this.membershipStatus } as unknown as Row];
        if (text.includes("INSERT INTO audit_log")) this.auditActions.push(String(values?.[4]));
        return { rows, rowCount: rows.length } as QueryResult<Row>;
      },
    } as StoreTransaction;
    return work(tx);
  }
}

function appConfig(): AppConfig {
  return loadConfig({
    NODE_ENV: "test",
    HOST: "127.0.0.1",
    PORT: "4170",
    DATABASE_URL: "postgres://unused",
    SESSION_SECRET: "synthetic-oidc-session-secret-for-tests-0123456789",
    LOCAL_FIXTURE_AUTH: "false",
    MONITOR_OIDC_ISSUER: issuer,
    MONITOR_OIDC_CLIENT_ID: clientId,
    MONITOR_OIDC_CLIENT_SECRET: clientSecret,
    MONITOR_OIDC_REDIRECT_URI: "http://127.0.0.1:4170/api/monitor/auth/oidc/callback",
    MONITOR_OIDC_SUPER_ADMIN_SUBJECTS: "subject-admin",
    MONITOR_OIDC_WORKSPACE_ORGANIZATION_ID: organizationId,
    MONITOR_OIDC_WORKSPACE_PROJECT_ID: projectId,
  });
}

async function createAuthApp(database: StubDatabase) {
  const config = appConfig();
  const app = fastify({ logger: false });
  await app.register(cookie);
  installAuthentication(app, config);
  await registerAuthRoutes(app, config, database as unknown as MonitorDatabase);
  return app;
}

function cookieValue(header: string, name: string): string {
  const pair = header.split(";")[0] ?? "";
  if (!pair.startsWith(`${name}=`)) throw new Error(`Cookie ${name} missing`);
  return pair;
}

function setCookies(response: { headers: Record<string, unknown> }): string[] {
  const value = response.headers["set-cookie"];
  return Array.isArray(value) ? value.map(String) : typeof value === "string" ? [value] : [];
}

async function prepareCallback(app: Awaited<ReturnType<typeof createAuthApp>>, subject = "subject-admin", options: { wrongState?: boolean; wrongNonce?: boolean } = {}) {
  const start = await app.inject({ method: "GET", url: "/api/monitor/auth/oidc/start" });
  expect(start.statusCode).toBe(302);
  const transactionCookie = cookieValue(String(start.headers["set-cookie"]), "monitor_oidc_transaction");
  const authorizationUrl = new URL(String(start.headers.location));
  authorizationUrl.searchParams.set("test_subject", subject);
  if (options.wrongNonce) authorizationUrl.searchParams.set("test_wrong_nonce", "1");
  const authorization = await fetch(authorizationUrl, { redirect: "manual" });
  expect(authorization.status).toBe(302);
  const callback = new URL(String(authorization.headers.get("location")));
  if (options.wrongState) callback.searchParams.set("state", "attacker-state");
  return { transactionCookie, callback };
}

beforeAll(async () => {
  provider = createServer((request, reply) => void handleProvider(request, reply));
  await new Promise<void>((resolve, reject) => {
    provider.once("error", reject);
    provider.listen(0, "127.0.0.1", () => resolve());
  });
  const address = provider.address();
  if (!address || typeof address === "string") throw new Error("OIDC test provider failed to bind");
  providerPort = address.port;
  issuer = `http://127.0.0.1:${providerPort}/`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => provider.close((error) => error ? reject(error) : resolve()));
});

describe("OIDC authorization code login", () => {
  it("uses PKCE, creates an audited super-admin membership, and issues a CSRF-protected session", async () => {
    const database = new StubDatabase();
    const app = await createAuthApp(database);
    try {
      const options = await app.inject({ method: "GET", url: "/api/monitor/auth/options" });
      expect(options.json()).toMatchObject({ fixtureLoginEnabled: false, oidcLoginEnabled: true, identities: [] });

      const { transactionCookie, callback } = await prepareCallback(app);
      const response = await app.inject({
        method: "GET",
        url: callback.pathname + callback.search,
        headers: { cookie: transactionCookie },
      });
      expect(response.statusCode).toBe(302);
      expect(response.headers.location).toBe("/");
      expect(database.membershipRoles).toEqual(["ADMIN"]);
      expect(database.auditActions).toEqual([`oidc:${issuer}`]);

      const sessionSetCookie = setCookies(response).find((value) => value.startsWith("monitor_session="));
      expect(sessionSetCookie).toContain("HttpOnly");
      expect(sessionSetCookie).toContain("SameSite=Lax");
      const session = await app.inject({
        method: "GET",
        url: "/api/monitor/session",
        headers: { cookie: cookieValue(sessionSetCookie!, "monitor_session") },
      });
      expect(session.statusCode).toBe(200);
      expect(session.json()).toMatchObject({
        actor: { displayName: "Test Super Admin", roles: ["super_admin"], authMode: "oidc", organizationId, projectId },
      });
      expect(session.json<{ csrfToken: string }>().csrfToken.length).toBeGreaterThan(20);
    } finally {
      await app.close();
    }
  });

  it("maps non-allowlisted subjects to read-only viewers and keeps revoked members revoked", async () => {
    const database = new StubDatabase();
    const app = await createAuthApp(database);
    try {
      const { transactionCookie, callback } = await prepareCallback(app, "ordinary-user");
      const response = await app.inject({ method: "GET", url: callback.pathname + callback.search, headers: { cookie: transactionCookie } });
      expect(response.headers.location).toBe("/");
      expect(database.membershipRoles).toEqual(["VIEWER"]);
      const sessionCookie = setCookies(response).find((value) => value.startsWith("monitor_session="));
      const session = await app.inject({ method: "GET", url: "/api/monitor/session", headers: { cookie: cookieValue(sessionCookie!, "monitor_session") } });
      expect(session.json()).toMatchObject({ actor: { roles: ["viewer"], authMode: "oidc" } });
    } finally {
      await app.close();
    }

    const revokedDatabase = new StubDatabase();
    revokedDatabase.membershipStatus = "REVOKED";
    const revokedApp = await createAuthApp(revokedDatabase);
    try {
      const { transactionCookie, callback } = await prepareCallback(revokedApp, "revoked-user");
      const response = await revokedApp.inject({ method: "GET", url: callback.pathname + callback.search, headers: { cookie: transactionCookie } });
      expect(response.headers.location).toBe("/?auth=not-authorized");
      expect(setCookies(response).some((value) => value.startsWith("monitor_session="))).toBe(false);
    } finally {
      await revokedApp.close();
    }
  });

  it("rejects callback state and nonce mismatches without creating a membership", async () => {
    for (const options of [{ wrongState: true }, { wrongNonce: true }]) {
      const database = new StubDatabase();
      const app = await createAuthApp(database);
      try {
        const { transactionCookie, callback } = await prepareCallback(app, "subject-admin", options);
        const response = await app.inject({ method: "GET", url: callback.pathname + callback.search, headers: { cookie: transactionCookie } });
        expect(response.headers.location).toBe("/?auth=failed");
        expect(database.membershipRoles).toEqual([]);
        expect(setCookies(response).some((value) => value.startsWith("monitor_session="))).toBe(false);
      } finally {
        await app.close();
      }
    }
  });
});
