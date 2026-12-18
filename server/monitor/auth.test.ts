import cookie from "@fastify/cookie";
import fastify from "fastify";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import type { AppConfig } from "../config.ts";
import { fixtureIdentityFor, hasRole, installAuthentication, issueLaunchToken, localLaunchToken } from "./auth.ts";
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
    app.get("/api/monitor/tasks", async () => ({ items: [{ id: "t1" }] }));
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
      // R5 line S: ordinary writes need the browser cookie too, not just the CSRF token.
      const plain = await app.inject({ method: "POST", url: "/api/monitor/tasks", headers: { ...browser, "x-csrf-token": csrf }, payload: {} });
      expect(plain.statusCode).toBe(403);
      expect(plain.json().error.code).toBe("LOCAL_CONFIRM_REQUIRED");
    } finally {
      await app.close();
    }
  });

  it("the browser that opened the launch link gets an HttpOnly cookie and can confirm", async () => {
    const app = await personalApp();
    try {
      const csrf = (await app.inject({ method: "GET", url: "/api/monitor/session", headers: browser })).json().csrfToken as string;
      const token = localLaunchToken(app)!;
      const claim = await app.inject({ method: "POST", url: "/api/monitor/session/claim", headers: { ...browser, "x-csrf-token": csrf },
        payload: { token } });
      expect(claim.statusCode).toBe(200);
      const set = String(claim.headers["set-cookie"]);
      expect(set).toMatch(/HttpOnly/i);
      expect(set).toMatch(/SameSite=Strict/i);
      const cookieValue = set.split(";")[0]!;
      const session = await app.inject({ method: "GET", url: "/api/monitor/session", headers: { ...browser, cookie: cookieValue } });
      expect(session.json().confirmReady).toBe(true);
      expect(JSON.stringify(session.json())).not.toContain(token);
      const url = "/api/monitor/tasks/00000000-0000-4000-8000-000000000001/confirmations/00000000-0000-4000-8000-000000000002";
      expect((await app.inject({ method: "POST", url, headers: { ...browser, cookie: cookieValue, "x-csrf-token": csrf },
        payload: { behavior: "allow" } })).statusCode).toBe(200);
      // The cookie alone, replayed by a script without sec-fetch-site, is still refused.
      expect((await app.inject({ method: "POST", url, headers: { ...host, cookie: cookieValue, "x-csrf-token": csrf },
        payload: { behavior: "allow" } })).statusCode).toBe(403);
      // Retest P1-D: reads need the cookie too. With it the page reads; a process without it (curl, a page opened
      // without the launch link) gets nothing.
      expect((await app.inject({ method: "GET", url: "/api/monitor/tasks", headers: { ...browser, cookie: cookieValue } })).statusCode).toBe(200);
      for (const headers of [host, browser]) {
        const read = await app.inject({ method: "GET", url: "/api/monitor/tasks", headers });
        expect(read.statusCode).toBe(403);
        expect(read.json().error.code).toBe("LOCAL_CONFIRM_REQUIRED");
        expect(read.body).not.toContain("t1");
      }
    } finally {
      await app.close();
    }
  });

  it("R6 P1-12: with MONITOR_HOME the page that claimed the cookie keeps working after a server restart", async () => {
    const saved = process.env.MONITOR_HOME;
    const home = await mkdtemp(join(tmpdir(), "r6-p112-"));
    process.env.MONITOR_HOME = home;
    const first = await personalApp();
    try {
      const csrf = (await first.inject({ method: "GET", url: "/api/monitor/session", headers: browser })).json().csrfToken as string;
      const claim = await first.inject({ method: "POST", url: "/api/monitor/session/claim", headers: { ...browser, "x-csrf-token": csrf },
        payload: { token: localLaunchToken(first) } });
      const set = String(claim.headers["set-cookie"]);
      expect(set).toMatch(/Max-Age=2592000/);
      await first.close();
      expect((await stat(join(home, "browser-session.json"))).mode & 0o777).toBe(0o600);
      const restarted = await personalApp();
      try {
        const res = await restarted.inject({ method: "POST", url: "/api/monitor/tasks", headers: { ...browser, cookie: set.split(";")[0]!, "x-csrf-token": csrf }, payload: {} });
        expect(res.statusCode).toBe(200);
        // The launch token is still new each time and never kept.
        expect(localLaunchToken(restarted)).not.toBe(localLaunchToken(first));
        expect(await readFile(join(home, "browser-session.json"), "utf8")).not.toContain(localLaunchToken(restarted)!);
      } finally { await restarted.close(); }
    } finally {
      if (saved === undefined) delete process.env.MONITOR_HOME; else process.env.MONITOR_HOME = saved;
      await rm(home, { recursive: true, force: true });
    }
  });

  // R5 line S (P1-1): a launch token works once, and a new one retires the old one.
  it("a launch token is spent by its first claim; a forged sec-fetch-site curl with it gets no cookie", async () => {
    const app = await personalApp();
    try {
      const csrf = (await app.inject({ method: "GET", url: "/api/monitor/session", headers: browser })).json().csrfToken as string;
      const token = localLaunchToken(app)!;
      const claim = (headers: Record<string, string>, t = token) =>
        app.inject({ method: "POST", url: "/api/monitor/session/claim", headers: { ...headers, "x-csrf-token": csrf }, payload: { token: t } });
      expect((await claim(browser)).statusCode).toBe(200);
      // The same token again: the browser's history, a log line or a script that read it all get nothing.
      const second = await claim(browser);
      expect(second.statusCode).toBe(403);
      expect(second.json().error.code).toBe("LAUNCH_TOKEN_REJECTED");
      expect(second.headers["set-cookie"]).toBeUndefined();
      // curl -H 'sec-fetch-site: same-origin' with the spent token, or a guess, still sets no cookie,
      // and without that cookie its writes are refused.
      const forged = await claim({ ...host, "sec-fetch-site": "same-origin", "user-agent": "curl/8.7.1" });
      expect(forged.statusCode).toBe(403);
      expect(forged.headers["set-cookie"]).toBeUndefined();
      expect((await claim(browser, "x".repeat(43))).headers["set-cookie"]).toBeUndefined();
      const write = await app.inject({ method: "POST", url: "/api/monitor/tasks",
        headers: { ...host, "sec-fetch-site": "same-origin", "user-agent": "curl/8.7.1", "x-csrf-token": csrf }, payload: {} });
      expect(write.statusCode).toBe(403);
      expect(write.json().error.code).toBe("LOCAL_CONFIRM_REQUIRED");
      // A fresh token (start-up link or the launcher's IPC request) works once, and retires the one before it.
      const older = issueLaunchToken(app)!;
      const newer = issueLaunchToken(app)!;
      expect(newer).not.toBe(older);
      expect((await claim(browser, older)).statusCode).toBe(403);
      expect((await claim(browser, newer)).statusCode).toBe(200);
      expect((await claim(browser, newer)).statusCode).toBe(403);
      expect(localLaunchToken(app)).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it("pairs a second browser once, independently of launch links, with expiry and a shared attempt limit", async () => {
    const app=await personalApp();
    try {
      const url="/api/monitor/session/pairing";
      const csrf=(await app.inject({method:"GET",url:"/api/monitor/session",headers:browser})).json().csrfToken as string;
      const headers={...browser,"x-csrf-token":csrf};
      const claim=(payload:Record<string,string>,h:Record<string,string>=headers)=>
        app.inject({method:"POST",url:"/api/monitor/session/claim",headers:h,payload});
      expect((await app.inject({method:"POST",url,headers})).statusCode).toBe(403);
      const owner=await claim({token:localLaunchToken(app)!});
      const trusted={...headers,cookie:String(owner.headers["set-cookie"]).split(";")[0]!};
      const create=async()=>{
        const response=await app.inject({method:"POST",url,headers:trusted});
        expect(response.headers["cache-control"]).toBe("no-store");
        expect(response.json().code).toMatch(/^\d{8}$/);
        return response.json() as {code:string;id:string;expiresAt:number};
      };
      const status=(id:string,method:"GET"|"DELETE"="GET")=>app.inject({method,url:url+"/"+id,headers:trusted});
      const redeem=(code:string)=>claim({code});
      const launch=issueLaunchToken(app)!;
      const old=await create(), current=await create();
      expect((await status(old.id)).json()).toEqual({status:"expired"});
      expect((await status(old.id,"DELETE")).json().status).toBe("expired");
      expect((await status(current.id)).json()).toEqual({status:"pending"});
      expect((await claim({code:current.code},{...headers,"sec-fetch-site":"cross-site"})).statusCode).toBe(403);
      expect((await claim({code:current.code},browser)).statusCode).toBe(403);
      const both=await Promise.all([redeem(current.code),redeem(current.code)]);
      expect(both.map(r=>r.statusCode).sort()).toEqual([200,403]);
      const cookie=String(both.find(r=>r.statusCode===200)!.headers["set-cookie"]);
      expect(cookie).toContain("HttpOnly");
      expect((await app.inject({method:"GET",url:"/api/monitor/tasks",headers:{...browser,cookie:cookie.split(";")[0]!}})).statusCode).toBe(200);
      expect((await status(current.id)).json().status).toBe("paired");
      expect((await claim({token:launch})).statusCode).toBe(200);
      const cancelled=await create();
      await status(cancelled.id,"DELETE");
      expect((await redeem(cancelled.code)).statusCode).toBe(403);
      const locked=await create();
      for(let i=0;i<5;i++) expect((await redeem(locked.code==="00000000"?"11111111":"00000000")).statusCode).toBe(403);
      expect((await redeem(locked.code)).statusCode).toBe(403);
      const expired=await create();
      const clock=vi.spyOn(Date,"now").mockReturnValue(expired.expiresAt);
      try { expect((await redeem(expired.code)).statusCode).toBe(403); }
      finally { clock.mockRestore(); }
    } finally { await app.close(); }
  });

  // R5 line S (P1-3, P2-6): every write in personal mode needs the browser cookie, not only confirmations.
  it("every write needs the browser cookie; the page that claimed one can use them all", async () => {
    const app = await personalApp();
    const routes = [
      ["POST", "/api/monitor/requests/:id/strategy/actions"], ["POST", "/api/monitor/events/:id/actions"],
      ["POST", "/api/monitor/tasks/:id/commands"], ["POST", "/api/monitor/chats/messages"], ["POST", "/api/monitor/chats/bots"],
      ["POST", "/api/monitor/reminders/links"], ["POST", "/api/monitor/memory/decisions"], ["DELETE", "/api/monitor/memory/preferences/:id"],
      ["POST", "/api/monitor/combinations/:id/actions"], ["PATCH", "/api/monitor/assistant"], ["PUT", "/api/monitor/anything/new"],
    ] as const;
    for (const [method, url] of routes) if (!app.hasRoute({ method, url })) app.route({ method, url, handler: async () => ({ ok: true }) });
    app.post("/api/monitor/sources/:id/events", async () => ({ received: true }));
    try {
      const csrf = (await app.inject({ method: "GET", url: "/api/monitor/session", headers: browser })).json().csrfToken as string;
      const real = (url: string) => url.replace(":id", "00000000-0000-4000-8000-000000000001");
      for (const [method, url] of routes) {
        const res = await app.inject({ method, url: real(url), headers: { ...browser, "x-csrf-token": csrf }, payload: {} });
        expect(res.statusCode, method + " " + url).toBe(403);
        expect(res.json().error.code).toBe("LOCAL_CONFIRM_REQUIRED");
      }
      const set = String((await app.inject({ method: "POST", url: "/api/monitor/session/claim",
        headers: { ...browser, "x-csrf-token": csrf }, payload: { token: localLaunchToken(app) } })).headers["set-cookie"]);
      const cookieValue = set.split(";")[0]!;
      for (const [method, url] of routes) {
        const res = await app.inject({ method, url: real(url), headers: { ...browser, cookie: cookieValue, "x-csrf-token": csrf }, payload: {} });
        expect(res.statusCode, method + " " + url).toBe(200);
      }
      // Reads stay open to the page without the cookie.
      expect((await app.inject({ method: "GET", url: "/api/monitor/session", headers: browser })).statusCode).toBe(200);
      // A source push with its own Bearer credential is the one exception (its route checks the credential);
      // the same path without one is a member write and needs the cookie.
      const push = real("/api/monitor/sources/:id/events");
      expect((await app.inject({ method: "POST", url: push, headers: { ...host, authorization: "Bearer source-secret" }, payload: {} })).statusCode).toBe(200);
      expect((await app.inject({ method: "POST", url: push, headers: { ...browser, "x-csrf-token": csrf }, payload: {} })).statusCode).toBe(403);
    } finally {
      await app.close();
    }
  });
});
