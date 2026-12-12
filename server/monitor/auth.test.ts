import cookie from "@fastify/cookie";
import fastify from "fastify";
import { describe, expect, it } from "vitest";

import type { AppConfig } from "../config.ts";
import { fixtureIdentityFor, installAuthentication } from "./auth.ts";
import { registerAuthRoutes } from "../routes/auth.ts";

const config: AppConfig = {
  nodeEnv: "test",
  host: "127.0.0.1",
  port: 4170,
  databaseUrl: "postgres://unused",
  sessionSecret: "test-only-secret-that-is-long-enough-0123456789",
  localFixtureAuth: true,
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
