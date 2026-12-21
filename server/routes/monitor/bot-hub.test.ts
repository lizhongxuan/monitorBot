import { describe, expect, it, vi, afterEach } from "vitest";
import { appRead, grantedApps, appSelectors, type AppServer } from "./app-connections.ts";
import { ownCredentials, routineList, directory, connect } from "./bot-hub.ts";

afterEach(() => vi.unstubAllGlobals());

describe("Bot settings projections", () => {
  it("never returns raw login, value, shared grants, linked items or another bot's records", () => {
    const login = {
      id: "my-login",
      site: "example.org",
      hosts: ["work.example.org"],
      username: "someone@example.org",
      password: "not-for-client",
      exactHost: true,
      bots: ["mine"],
      source: "settings",
    };
    const data = {
      logins: [login, { ...login, id: "other", bots: ["another"] }, { ...login, id: "many", bots: ["mine", "other"] }],
      secrets: [
        { name: "All", id: "all", source: "settings", bots: "all" as const },
        { name: "External", source: "linked", bots: ["mine"], id: "linked" },
      ],
    };
    const result = ownCredentials(data, "mine");
    expect(result).toEqual([
      { id: "my-login", kind: "login", account: "s•••rg", name: "work.example.org", used: null },
    ]);
  });
  it("keeps history and control local to the right bot and preserves advanced schedules", () => {
    const plan = {
      botId: "mine",
      id: "p",
      name: "测试",
      prompt: "本地测试",
      target: "bot",
      enabled: true,
      runOn: "maus",
      updatedAt: 42,
      schedule: { type: "daily", time: "09:30", weekdays: [1, 2] },
    };
    const run = { routineId: "p", botId: "mine", scheduledFor: 123, status: "completed", output: "token=hidden" };
    const result = routineList(
      {
        routines: [
          plan,
          { ...plan, id: "mixed", botIds: ["mine", "different"] },
          { ...plan, id: "group", groupId: "group" },
          { ...plan, id: "elsewhere", botId: "elsewhere" },
          { ...plan, id: "remote", runOn: "cloud" },
          { ...plan, id: "complex", checks: [{}] },
          { ...plan, id: "hourly", schedule: { type: "interval", everyMinutes: 60 } },
          { ...plan, id: "limited", schedule: { type: "interval", everyMinutes: 15, weekdays: [1, 2] } },
        ],
        runs: [run, { ...run, botId: "other" }, { ...run, groupId: "group" }],
      },
      "mine",
    );
    expect(result.map((r) => r.id)).toEqual(["p", "complex", "hourly", "limited"]);
    expect(result[0]?.schedule).toEqual(plan.schedule);
    expect(result[1]?.schedule).toBeNull();
    expect(result[2]).toMatchObject({ frequency: "每 1 小时", schedule: null });
    expect(result[3]).toMatchObject({ frequency: "指定时段 · 每 15 分钟", schedule: null });
    expect(result[0]?.runs).toEqual([{ state: "已完成", time: 123, result: "token=***" }]);
    const denied={...run,id:"original",status:"failed",error:"Stopped: nobody answered the approval to use private-value"};
    const skipped={...run,status:"missed",scheduledFor:124,skipped:{count:8,behind:"failed:original"},
      errorParams:{why:"routines.server.part.runsFailed"}};
    const [pending]=routineList({routines:[plan],runs:[denied,skipped]},"mine");
    expect(pending?.lastIssue).toBe("授权超时");
    expect(pending?.runs[0]?.result).toContain("跳过 8 次");
    expect(JSON.stringify(pending)).not.toContain("private-value");
    expect(routineList({routines:[plan],runs:[skipped,{...denied,botId:"other"}]},"mine")[0]?.lastIssue).toBe("连续失败");
    expect(routineList({routines:[plan],runs:[denied,skipped,{...run,scheduledFor:125}]},"mine")[0]?.lastIssue).toBeUndefined();
    expect(routineList({routines:[plan],runs:[{...denied,errorCode:"routines.server.signedOut"}]},"mine")[0]?.lastIssue).toBe("模型未登录");
  });
});

describe("local connector operations", () => {
  const local = { origin: "http://127.0.0.1:9", bot: "main" };
  function inventory() {
    const state = {
      account: "account1",
      complete: true,
      store: "available",
      auth: "https://connect.composio.dev/test",
    };
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname;
      calls.push([init.method ?? "GET", path].join(" "));
      if (path === "/api/mcp/servers") return Response.json({ servers: [] });
      if (path === "/api/connectors/catalog")
        return Response.json({
          configured: true,
          cards: [
            { slug: "mail", label: "Mail", blurb: "Inbox" },
            { slug: "noauth", noAuth: true },
          ],
        });
      if (path === "/api/connectors/connected")
        return Response.json({
          configured: true,
          inventoryComplete: state.complete,
          credentialStore: state.store,
          services: {
            calendar: { connected: true, accounts: [{ status: "ACTIVE", id: state.account }] },
          },
        });
      if (path === "/api/connectors/mail/authorize") return Response.json({ url: state.auth });
      if (path === "/api/connectors/calendar/accounts/account1") return Response.json({ removed: 1 });
      throw Error("unexpected request");
    });
    return { calls, state };
  }
  it("distinguishes catalog and inventory, rejects a changed account at confirmation", async () => {
    const { state, calls } = inventory();
    const { apps } = await directory(local);
    expect(apps.filter((a) => !a.direct).map((a) => a.status)).toEqual(["available", "connected"]);
    expect(JSON.stringify(apps)).not.toContain("account1");
    const body = { action: "disconnect", slug: "calendar", accountRef: apps[1]!.accountRef };
    state.store = "unavailable";
    await expect(connect(local, body)).rejects.toMatchObject({ statusCode: 409 });
    state.store = "available";
    state.account = "account2";
    await expect(connect(local, body)).rejects.toMatchObject({ statusCode: 409 });
    expect(calls.filter((s) => s.startsWith("DELETE"))).toHaveLength(0);
    state.account = "account1";
    await expect(connect(local, body)).resolves.toEqual({ ok: true });
    expect(calls.at(-1)).toBe("DELETE /api/connectors/calendar/accounts/account1");
  });
  it("does not equate incomplete status with disconnected or authorize unlisted services", async () => {
    const { state, calls } = inventory();
    state.complete = false;
    const { apps } = await directory(local);
    expect(apps[0]?.status).toBe("unknown");
    expect(apps[1]?.accountRef).toBeUndefined();
    await expect(connect(local, { action: "authorize", slug: "other" })).rejects.toMatchObject({ statusCode: 409 });
    expect(calls.filter((s) => s.startsWith("POST"))).toHaveLength(0);
  });
  it("returns only approved HTTPS authorization links", async () => {
    const { state } = inventory();
    const body = { action: "authorize", slug: "mail" };
    await expect(connect(local, body)).resolves.toEqual({ url: state.auth });
    state.auth = "https://connect.composio.dev.example.org/other";
    await expect(connect(local, body)).rejects.toMatchObject({ statusCode: 502 });
  });
});

describe("direct app authorization", () => {
  const local = { origin: "http://127.0.0.1:9", bot: "main" };
  const linear: AppServer = {
    name: "mb_linear_0123456789abcdef",
    url: "https://mcp.linear.app/mcp/readonly",
    bot: local.bot,
    type: "http",
    auth: "signed-in",
    enabled: true,
    apps: false,
    headerKeys: [],
  };
  it("only mounts named reads on one signed-in, dedicated owner's connection", () => {
    const read = appSelectors(grantedApps([linear], local.bot));
    expect(read).toContain("mcp:" + linear.name + ":list_issues");
    expect(read.every((tool) => /^mcp:mb_linear_[0-9a-f]{16}:(list|get)_/.test(tool))).toBe(true);
    const grants = grantedApps([linear], local.bot);
    expect(appRead("mcp__" + linear.name + "__list_issues", grants)?.slug).toBe("linear");
    expect(appRead("@" + linear.name + "/get_issue", grants)?.action).toBe("get_issue");
    expect(appRead("mcp__" + linear.name + "__delete_issue", grants)).toBeUndefined();
    expect(appRead("mcp__" + linear.name + "__list_issues", [])).toBeUndefined();
    expect(appSelectors([{ slug: "linear", name: "*" }])).toEqual([]);
    expect(grantedApps([linear], "other")).toEqual([]);
    expect(grantedApps([linear, { ...linear, name: "mb_linear_ffffffffffffffff" }], local.bot)).toEqual([]);
    for (const patch of [
      { enabled: false },
      { name: "linear" },
      { type: "stdio" },
      { url: "https://example.org/mcp" },
      { auth: "needs-sign-in" },
      { headerKeys: ["Authorization"] },
      { offFor: ["main"] },
      { apps: true },
      { runsOn: "remote" },
      { oauth: {} },
      { managedBy: "another" },
    ]) {
      expect(grantedApps([{ ...linear, ...patch }], local.bot)).toEqual([]);
    }
  });
  it("hides setup-only catalog examples and rejects stale cancellation after the callback", async () => {
    const server = { ...linear, auth: "needs-sign-in" };
    const deletes: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname;
      if (path === "/api/connectors/catalog") return Response.json({ configured: false, cards: [{ slug: "example" }] });
      if (path === "/api/mcp/servers") return Response.json({ servers: [server] });
      if (init.method === "DELETE") {
        deletes.push(path);
        return Response.json({ ok: true });
      }
      throw Error("unexpected request");
    });
    const { apps } = await directory(local);
    expect(apps.every((a) => a.direct)).toBe(true);
    const pending = apps.find((a) => a.slug === "linear")!;
    expect(pending.status).toBe("pending");
    const body = { action: "disconnect", slug: "linear", direct: true, accountRef: pending.accountRef };
    server.auth = "signed-in";
    await expect(connect(local, body)).rejects.toMatchObject({ statusCode: 409 });
    expect(deletes).toEqual([]);
    const live = (await directory(local)).apps.find((a) => a.slug === "linear")!;
    expect(live.status).toBe("connected");
    await expect(connect(local, { ...body, accountRef: live.accountRef })).resolves.toEqual({ ok: true });
    expect(deletes).toEqual(["/api/mcp/servers/" + server.name]);
  });
  it("creates disabled, binds before enabling and cleans up if login points away from the provider", async () => {
    const writes: { method: string; path: string; body: Record<string, unknown> }[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname;
      const method = init.method ?? "GET";
      if (method === "GET") return Response.json({ servers: [] });
      const body = JSON.parse(String(init.body ?? "{}"));
      writes.push({ method, path, body });
      if (method === "PUT") return Response.json({ servers: [{ ...body, name: path.split("/").pop() }] });
      if (path.endsWith("/sign-in"))
        return Response.json({
          auth: {
            phase: "waiting",
            authorizationUrl: "https://mcp.linear.app.example.org/?state=foo&code_challenge=bar",
          },
        });
      return Response.json({ ok: true });
    });
    await expect(connect(local, { slug: "linear", action: "authorize", direct: true })).rejects.toMatchObject({
      statusCode: 502,
    });
    expect(writes.map((w) => w.method)).toEqual(["POST", "PUT", "POST", "DELETE"]);
    expect(writes[0]!.body).toMatchObject({ enabled: false, url: linear.url });
    expect(writes[1]!.body).toMatchObject({ bot: local.bot, enabled: true, apps: false });
    expect(writes[3]!.path).toEqual(writes[1]!.path);
  });
});
