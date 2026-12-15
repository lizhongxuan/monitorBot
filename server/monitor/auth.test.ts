import cookie from "@fastify/cookie";
import fastify from "fastify";
import { describe, expect, it } from "vitest";

import type { AppConfig } from "../config.ts";
import { fixtureIdentityFor, hasRole, installAuthentication, localLaunchToken } from "./auth.ts";
import { registerAuthRoutes } from "../routes/auth.ts";

const config: AppConfig = {
  nodeEnv: "test",
  host: "127.0.0.1",
  port: 4170,
  databaseUrl: "postgres://unused",
  sessionSecret: "test-only-secret-that-is-long-enough-0123456789",
  localFixtureAuth: true,
  botApiRateLimit: 10,
  botApiRateWindowMs: 60_000,
};

async function fixtureApp() {
  const app = fastify({ logger: false });
  await app.register(cookie);
  installAuthentication(app, config);
  await registerAuthRoutes(app, config);
  return app;
}

describe("local fixture session", () => {
  it("limits synthetic load identities to the local fixture set", () => {
    expect(fixtureIdentityFor("fixture-load-0100")).toMatchObject({ roles: ["viewer"] });
    expect(fixtureIdentityFor("fixture-load-0101")).toBeUndefined();
    expect(fixtureIdentityFor("real-user")).toBeUndefined();
  });

  it("grants super_admin every current action role while viewer remains read-only", () => {
    const superAdminIdentity = fixtureIdentityFor("fixture-super-admin");
    const viewerIdentity = fixtureIdentityFor("fixture-viewer");
    expect(superAdminIdentity?.roles).toEqual(["super_admin"]);
    expect(viewerIdentity?.roles).toEqual(["viewer"]);
    const superAdmin = {
      userId: "fixture-super-admin",
      displayName: "合成超级管理员",
      organizationId: "00000000-0000-4000-8000-000000000001",
      projectId: "00000000-0000-4000-8000-000000000101",
      roles: superAdminIdentity!.roles,
      authMode: "fixture" as const,
      csrfToken: "synthetic-test-token",
    };
    const viewer = {
      ...superAdmin,
      userId: "fixture-viewer",
      roles: viewerIdentity!.roles,
    };
    for (const role of ["admin", "operator", "reviewer", "viewer"] as const) {
      expect(hasRole(superAdmin, role)).toBe(true);
    }
    expect(hasRole(viewer, "viewer")).toBe(true);
    expect(hasRole(viewer, "admin", "operator", "reviewer")).toBe(false);
  });

  it("issues an httpOnly strict cookie and binds the actor and CSRF token", async () => {
    const app = await fixtureApp();
    try {
      const login = await app.inject({ method: "POST", url: "/api/monitor/fixture-login", payload: { identityId: "fixture-admin" } });
      expect(login.statusCode).toBe(200);
      expect(login.headers["set-cookie"]).toContain("HttpOnly");
      expect(login.headers["set-cookie"]).toContain("SameSite=Strict");
      const body = login.json<{ actor: { userId: string; roles: string[] }; csrfToken: string }>();
      expect(body.actor).toMatchObject({ userId: "fixture-admin", roles: ["admin"] });
      expect(body.csrfToken.length).toBeGreaterThan(20);

      const cookieValue = String(login.headers["set-cookie"]).split(";")[0];
      const session = await app.inject({ method: "GET", url: "/api/monitor/session", headers: { cookie: cookieValue } });
      expect(session.statusCode).toBe(200);
      expect(session.json()).toMatchObject({ actor: { userId: "fixture-admin", authMode: "fixture" }, csrfToken: body.csrfToken });
    } finally {
      await app.close();
    }
  });

  it("preserves the explicit super_admin role in its signed fixture session", async () => {
    const app = await fixtureApp();
    try {
      const login = await app.inject({ method: "POST", url: "/api/monitor/fixture-login", payload: { identityId: "fixture-super-admin" } });
      expect(login.statusCode).toBe(200);
      const body = login.json<{ actor: { userId: string; roles: string[] } }>();
      expect(body.actor).toMatchObject({ userId: "fixture-super-admin", roles: ["super_admin"] });
      const cookieValue = String(login.headers["set-cookie"]).split(";")[0];
      const session = await app.inject({ method: "GET", url: "/api/monitor/session", headers: { cookie: cookieValue } });
      expect(session.statusCode).toBe(200);
      expect(session.json()).toMatchObject({ actor: { userId: "fixture-super-admin", roles: ["super_admin"] } });
    } finally {
      await app.close();
    }
  });

  it("rejects unauthenticated requests, invalid fixture identities, and mutations without CSRF", async () => {
    const app = await fixtureApp();
    try {
      expect((await app.inject({ method: "GET", url: "/api/monitor/session" })).statusCode).toBe(401);
      expect((await app.inject({ method: "POST", url: "/api/monitor/fixture-login", payload: { identityId: "real-user" } })).statusCode).toBe(400);
      const login = await app.inject({ method: "POST", url: "/api/monitor/fixture-login", payload: { identityId: "fixture-operator" } });
      const cookieValue = String(login.headers["set-cookie"]).split(";")[0];
      expect((await app.inject({ method: "POST", url: "/api/monitor/logout", headers: { cookie: cookieValue } })).statusCode).toBe(403);
    } finally {
      await app.close();
    }
  });

  it("does not accept a modified signed session", async () => {
    const app = await fixtureApp();
    try {
      const login = await app.inject({ method: "POST", url: "/api/monitor/fixture-login", payload: { identityId: "fixture-viewer" } });
      const cookieValue = String(login.headers["set-cookie"]).split(";")[0] ?? "";
      const [name, value = ""] = cookieValue.split("=");
      const [payload, encodedSignature = ""] = value.split(".");
      const replacement = encodedSignature[0] === "A" ? "B" : "A";
      const changed = `${name}=${payload}.${replacement}${encodedSignature.slice(1)}`;
      const response = await app.inject({ method: "GET", url: "/api/monitor/session", headers: { cookie: changed } });
      expect(response.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });
});

describe("personal mode: only this computer's browser can confirm (P0-1)", () => {
  const personal: AppConfig = { ...config, localFixtureAuth: false, personal: "local" };
  async function personalApp() {
    const app = fastify({ logger: false });
    await app.register(cookie);
    installAuthentication(app, personal);
    await registerAuthRoutes(app, personal);
    app.post("/api/monitor/tasks/:id/confirmations/:cid", async () => ({ answered: true }));
    app.post("/api/monitor/chats/:id/respond", async () => ({ answered: true }));
    app.post("/api/monitor/tasks", async () => ({ accepted: true }));
    app.post("/api/monitor/memory/decisions", async () => ({ counted: true }));
    app.post("/api/monitor/memory/preferences", async () => ({ created: true }));
    app.patch("/api/monitor/memory/preferences/:id", async () => ({ preference: {} }));
    app.post("/api/monitor/rules/:id/actions", async () => ({}));
    app.post("/api/monitor/rules/:id/versions/:v/reviews", async () => ({}));
    app.post("/api/monitor/combinations/:id/actions", async () => ({}));
    app.post("/api/monitor/rules/:id/combinations/rollback", async () => ({}));
    return app;
  }
  const host = { host: "127.0.0.1:4170" };
  const browser = { ...host, "sec-fetch-site": "same-origin" };

  it("a curl-style request (no Origin, no sec-fetch-site) cannot read the CSRF token or approve a confirmation", async () => {
    const app = await personalApp();
    try {
      expect((await app.inject({ method: "GET", url: "/api/monitor/session", headers: host })).statusCode).toBe(403);
      // Even with the CSRF token (read the way a page does), the confirmation needs the browser cookie.
      const csrf = (await app.inject({ method: "GET", url: "/api/monitor/session", headers: browser })).json().csrfToken as string;
      const url = "/api/monitor/tasks/00000000-0000-4000-8000-000000000001/confirmations/00000000-0000-4000-8000-000000000002";
      const curl = await app.inject({ method: "POST", url, headers: { ...host, "x-csrf-token": csrf }, payload: { behavior: "allow" } });
      expect(curl.statusCode).toBe(403);
      expect(curl.json().error.code).toBe("LOCAL_CONFIRM_REQUIRED");
      const forged = await app.inject({ method: "POST", url, headers: { ...browser, "x-csrf-token": csrf }, payload: { behavior: "allow" } });
      expect(forged.statusCode).toBe(403);
      expect((await app.inject({ method: "POST", url: "/api/monitor/chats/x/respond", headers: { ...browser, "x-csrf-token": csrf },
        payload: {} })).statusCode).toBe(403);
      // R4 integration: a script must not plant "own" decisions (PA-08 delegation) or preferences (main Bot prompt).
      for (const [method, url] of [["POST", "/api/monitor/memory/decisions"], ["POST", "/api/monitor/memory/preferences"],
        ["PATCH", "/api/monitor/memory/preferences/00000000-0000-4000-8000-000000000003"],
        ["POST", "/api/monitor/rules/r1/actions"], ["POST", "/api/monitor/rules/r1/versions/2/reviews"],
        ["POST", "/api/monitor/combinations/c1/actions"], ["POST", "/api/monitor/rules/r1/combinations/rollback"]] as const) {
        const res = await app.inject({ method, url, headers: { ...browser, "x-csrf-token": csrf }, payload: {} });
        expect(res.statusCode).toBe(403);
        expect(res.json().error.code).toBe("LOCAL_CONFIRM_REQUIRED");
      }
      // A wrong launch token, or a claim without sec-fetch-site, sets nothing.
      expect((await app.inject({ method: "POST", url: "/api/monitor/session/claim", headers: { ...browser, "x-csrf-token": csrf },
        payload: { token: "guess" } })).statusCode).toBe(403);
      expect((await app.inject({ method: "POST", url: "/api/monitor/session/claim", headers: { ...host, "x-csrf-token": csrf },
        payload: { token: localLaunchToken(app) } })).statusCode).toBe(403);
      // Ordinary writes keep working with the CSRF token.
      expect((await app.inject({ method: "POST", url: "/api/monitor/tasks", headers: { ...host, "x-csrf-token": csrf }, payload: {} })).statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it("the browser that opened the launch link gets an HttpOnly cookie and can confirm", async () => {
    const app = await personalApp();
    try {
      const csrf = (await app.inject({ method: "GET", url: "/api/monitor/session", headers: browser })).json().csrfToken as string;
      const claim = await app.inject({ method: "POST", url: "/api/monitor/session/claim", headers: { ...browser, "x-csrf-token": csrf },
        payload: { token: localLaunchToken(app) } });
      expect(claim.statusCode).toBe(200);
      const set = String(claim.headers["set-cookie"]);
      expect(set).toMatch(/HttpOnly/i);
      expect(set).toMatch(/SameSite=Strict/i);
      const cookieValue = set.split(";")[0]!;
      const session = await app.inject({ method: "GET", url: "/api/monitor/session", headers: { ...browser, cookie: cookieValue } });
      expect(session.json().confirmReady).toBe(true);
      expect(JSON.stringify(session.json())).not.toContain(localLaunchToken(app)!);
      const url = "/api/monitor/tasks/00000000-0000-4000-8000-000000000001/confirmations/00000000-0000-4000-8000-000000000002";
      expect((await app.inject({ method: "POST", url, headers: { ...browser, cookie: cookieValue, "x-csrf-token": csrf },
        payload: { behavior: "allow" } })).statusCode).toBe(200);
      // The cookie alone, replayed by a script without sec-fetch-site, is still refused.
      expect((await app.inject({ method: "POST", url, headers: { ...host, cookie: cookieValue, "x-csrf-token": csrf },
        payload: { behavior: "allow" } })).statusCode).toBe(403);
    } finally {
      await app.close();
    }
  });
});
