import type { FastifyInstance } from "fastify";
import { createHash } from "node:crypto";
import {
  allowInsecureRequests,
  authorizationCodeGrant,
  buildAuthorizationUrl,
  calculatePKCECodeChallenge,
  discovery,
  randomNonce,
  randomPKCECodeVerifier,
  randomState,
  type Configuration,
} from "openid-client";

import type { AppConfig } from "../config.ts";
import {
  actorFromRequest,
  claimLocalBrowser,
  claimPairing,
  issuePairing,
  pairingStatus,
  clearOidcLoginTransaction,
  localBrowserConfirmed,
  clearSession,
  fixtureIdentities,
  fixtureIdentityFor,
  oidcLoginTransactionFromRequest,
  publicActor,
  setFixtureSession,
  setOidcLoginTransaction,
  setOidcSession,
} from "../monitor/auth.ts";
import type { MonitorDatabase } from "../monitor/store/database.ts";
import type { StoreScope } from "../monitor/store/types.ts";

const oidcClients = new Map<string, Promise<Configuration>>();

async function oidcClient(config: AppConfig): Promise<Configuration> {
  const oidc = config.oidc;
  if (!oidc) throw new Error("OIDC is not configured");
  const key = `${oidc.issuer}\u0000${oidc.clientId}`;
  const existing = oidcClients.get(key);
  if (existing) return existing;
  const options = oidc.issuer.startsWith("http://") ? { execute: [allowInsecureRequests] } : undefined;
  const pending = discovery(new URL(oidc.issuer), oidc.clientId, oidc.clientSecret, undefined, options);
  oidcClients.set(key, pending);
  pending.catch(() => {
    if (oidcClients.get(key) === pending) oidcClients.delete(key);
  });
  return pending;
}

function oidcUserId(issuer: string, subject: string): string {
  const digest = createHash("sha256").update(`${issuer}\n${subject}`).digest("hex");
  return `oidc:${digest}`;
}

function displayName(claims: Record<string, unknown>, subject: string): string {
  for (const value of [claims.name, claims.preferred_username, claims.email, subject]) {
    if (typeof value !== "string") continue;
    const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 120);
    if (cleaned) return cleaned;
  }
  return "工作区成员";
}

async function provisionOidcMembership(
  database: MonitorDatabase,
  config: AppConfig,
  identity: { userId: string; superAdmin: boolean },
): Promise<boolean> {
  const oidc = config.oidc;
  if (!oidc) return false;
  const scope: StoreScope = {
    organizationId: oidc.organizationId,
    projectId: oidc.projectId,
    userId: identity.userId,
  };
  return database.transaction(scope, async (tx) => {
    await tx.query(
      `INSERT INTO organizations (id, name, slug) VALUES ($1, 'MonitorBot', $2)
       ON CONFLICT (id) DO NOTHING`,
      [oidc.organizationId, `monitorbot-${oidc.organizationId.toLowerCase()}`],
    );
    await tx.query(
      `INSERT INTO projects (id, organization_id, name) VALUES ($1, $2, '默认工作区')
       ON CONFLICT (organization_id, id) DO NOTHING`,
      [oidc.projectId, oidc.organizationId],
    );
    await tx.query(
      `INSERT INTO project_memberships (organization_id, project_id, user_id, role, status)
       VALUES ($1, $2, $3, $4, 'ACTIVE')
       ON CONFLICT (organization_id, project_id, user_id)
       DO UPDATE SET role = CASE WHEN EXCLUDED.role = 'ADMIN' THEN 'ADMIN' ELSE project_memberships.role END
         WHERE project_memberships.status = 'ACTIVE'`,
      [oidc.organizationId, oidc.projectId, identity.userId, identity.superAdmin ? "ADMIN" : "VIEWER"],
    );
    const membership = await tx.query<{ status: string }>(
      `SELECT status FROM project_memberships
        WHERE organization_id = $1 AND project_id = $2 AND user_id = $3`,
      [oidc.organizationId, oidc.projectId, identity.userId],
    );
    if (membership.rows[0]?.status !== "ACTIVE") return false;
    await tx.query(
      `INSERT INTO audit_log
        (id, organization_id, project_id, user_id, action, object_type, object_id, outcome, authorization_ref, details)
       VALUES (gen_random_uuid(), $1, $2, $3, 'auth.login', 'identity', $4, 'SUCCEEDED', $5, $6::jsonb)`,
      [oidc.organizationId, oidc.projectId, identity.userId, identity.userId,
        `oidc:${oidc.issuer}`, JSON.stringify({ superAdmin: identity.superAdmin })],
    );
    return true;
  });
}

export async function registerAuthRoutes(app: FastifyInstance, config: AppConfig, database?: MonitorDatabase): Promise<void> {
  app.get("/api/monitor/session", async (request) => {
    const actor=actorFromRequest(request);
    return {actor:publicActor(actor),csrfToken:actor.csrfToken,
      ...(config.personal ? {localSamples:config.personal==="previous-demo" && config.nodeEnv!=="production",
        confirmReady:localBrowserConfirmed(app,request)} : {})};
  });
  if(config.personal){
    // All pairing management routes require the existing confirmed-browser cookie.
    app.post("/api/monitor/session/pairing",async()=>issuePairing(app));
    const pairingParams={params:{type:"object",required:["id"],properties:{id:{type:"string",pattern:"^[a-f0-9]{32}$"}}}};
    app.get<{Params:{id:string}}>("/api/monitor/session/pairing/:id",{schema:pairingParams},
      async request=>({status:pairingStatus(app,request.params.id)}));
    app.delete<{Params:{id:string}}>("/api/monitor/session/pairing/:id",{schema:pairingParams},
      async request=>({status:pairingStatus(app,request.params.id,true)}));
    // P0-1: the start-up link's launch token becomes an HttpOnly cookie that confirmations require.
    app.post<{Body:{token?:string;code?:string}}>("/api/monitor/session/claim",{schema:{body:{type:"object",additionalProperties:false,
      minProperties:1,maxProperties:1,properties:{token:{type:"string",minLength:1,maxLength:200},
      code:{type:"string",pattern:"^[0-9]{8}$"}}}}},async(request,reply)=>{
      if (request.body.code!==undefined) {
        if (!claimPairing(app,request,reply,request.body.code))
          return reply.code(403).send({error:{code:"PAIRING_REJECTED",message:"配对码有误或已失效。请核对，或在已授权的浏览器中重新生成。"}});
        return {confirmReady:true};
      }
      if(!claimLocalBrowser(app,request,reply,request.body.token))
        return reply.code(403).send({error:{code:"LAUNCH_TOKEN_REJECTED",message:"本机链接无效或已过期，请用最近一次启动时给出的链接打开。"}});
      return {confirmReady:true};
    });
    app.get("/api/monitor/auth/options",async()=>({fixtureLoginEnabled:false,oidcLoginEnabled:false,identities:[]}));
    return;
  }
  app.get("/api/monitor/auth/options", async () => ({
    fixtureLoginEnabled: config.localFixtureAuth && config.nodeEnv !== "production",
    oidcLoginEnabled: Boolean(config.oidc),
    identities: config.localFixtureAuth && config.nodeEnv !== "production"
      ? fixtureIdentities.map(({ id, displayName, roles }) => ({ id, displayName, roles }))
      : [],
  }));

  app.post<{ Body: { identityId?: string } }>("/api/monitor/fixture-login", {
    schema: {
      body: {
        type: "object",
        additionalProperties: false,
        required: ["identityId"],
        properties: { identityId: { type: "string", minLength: 1, maxLength: 64 } },
      },
    },
  }, async (request, reply) => {
    if (!config.localFixtureAuth || config.nodeEnv === "production") {
      return reply.code(404).send({ error: { code: "NOT_FOUND", message: "登录方式不可用", requestId: request.id } });
    }
    const identity = fixtureIdentityFor(request.body.identityId);
    if (!identity) return reply.code(400).send({ error: { code: "INVALID_FIXTURE_IDENTITY", message: "无效的合成身份", requestId: request.id } });
    const actor = setFixtureSession(reply, config, identity);
    return { actor: publicActor(actor), csrfToken: actor.csrfToken };
  });

  app.get("/api/monitor/auth/oidc/start", async (_request, reply) => {
    if (!config.oidc) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "账号登录尚未配置" } });
    try {
      const client = await oidcClient(config);
      const state = randomState();
      const nonce = randomNonce();
      const codeVerifier = randomPKCECodeVerifier();
      const codeChallenge = await calculatePKCECodeChallenge(codeVerifier);
      setOidcLoginTransaction(reply, config, { state, nonce, codeVerifier });
      const authorizationUrl = buildAuthorizationUrl(client, {
        response_type: "code",
        redirect_uri: config.oidc.redirectUri,
        scope: "openid profile",
        state,
        nonce,
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
      });
      return reply.redirect(authorizationUrl.href);
    } catch (error) {
      // Retest F P2: the reason goes to the server log (it was dropped).
      _request.log.warn({ err: error }, "oidc start failed");
      return reply.code(503).send({ error: { code: "OIDC_UNAVAILABLE", message: "企业身份服务暂时不可用" } });
    }
  });

  app.get("/api/monitor/auth/oidc/callback", async (request, reply) => {
    clearOidcLoginTransaction(reply, config);
    const transaction = oidcLoginTransactionFromRequest(request, config);
    const oidc = config.oidc;
    if (!transaction || !oidc || !database) return reply.redirect("/?auth=failed");

    try {
      const callbackUrl = new URL(request.url, oidc.redirectUri);
      const expectedRedirect = new URL(oidc.redirectUri);
      if (callbackUrl.origin !== expectedRedirect.origin || callbackUrl.pathname !== expectedRedirect.pathname) {
        return reply.redirect("/?auth=failed");
      }
      const client = await oidcClient(config);
      const tokens = await authorizationCodeGrant(client, callbackUrl, {
        expectedState: transaction.state,
        expectedNonce: transaction.nonce,
        pkceCodeVerifier: transaction.codeVerifier,
        idTokenExpected: true,
      });
      const claims = tokens.claims();
      if (!claims || typeof claims.iss !== "string" || claims.iss !== oidc.issuer
        || typeof claims.sub !== "string" || !claims.sub.trim() || claims.sub.length > 512) {
        return reply.redirect("/?auth=failed");
      }
      const superAdmin = oidc.superAdminSubjects.includes(claims.sub);
      const userId = oidcUserId(oidc.issuer, claims.sub);
      const allowed = await provisionOidcMembership(database, config, { userId, superAdmin });
      if (!allowed) return reply.redirect("/?auth=not-authorized");
      setOidcSession(reply, config, {
        userId,
        displayName: displayName(claims as Record<string, unknown>, claims.sub),
        organizationId: oidc.organizationId,
        projectId: oidc.projectId,
        roles: superAdmin ? ["super_admin"] : ["viewer"],
        authMode: "oidc",
      });
      return reply.redirect("/");
    } catch (error) {
      request.log.warn({ err: error }, "oidc callback failed");
      return reply.redirect("/?auth=failed");
    }
  });

  app.post("/api/monitor/logout", async (_request, reply) => {
    clearSession(reply, config);
    return reply.code(204).send();
  });
}
