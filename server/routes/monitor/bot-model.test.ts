import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { AppConfig } from "../../config.ts";
import { createMonitorApp } from "../../main.ts";
import { seedLocalFixture } from "../../monitor/seed.ts";
import { isDisposableTestDatabaseUrl } from "../../monitor/test-database.ts";
import { MonitorDatabase } from "../../monitor/store/database.ts";
import { applyMigrations } from "../../monitor/store/migrations.ts";
import type { BotDirectory, BotProfile } from "../../../web/monitor/src/native-contract.ts";
import type { UpstreamSessionList, UpstreamTranscript } from "../../../web/monitor/src/upstream-contract.ts";
import { MODEL_OFFLINE, verify } from "./native-bots.ts";
import { useKiroProbe, type KiroModel } from "./kiro-models.ts";

const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const ORG = "00000000-0000-4000-8000-000000000001";
const PROJECT = "00000000-0000-4000-8000-000000000101";
const USER = "fixture-super-admin";
const user = { organizationId: ORG, projectId: PROJECT, userId: USER };
type Selection = { instanceId: string; model: string; effort?: string; variant?: string };

/** A synthetic executor: one main Bot on Kiro's default with one thread, and Kiro whose own catalog is only the default. */
function fakeUpstream() {
  const state = {
    bot: { id: "main", name: "moni", approvalMode: "ask", browser: true, browserProfile: "guest", soul: "自定义主 Bot 指令",
      modelSelection: { instanceId: "kiro", model: "agent-default" } as Selection, busy: false },
    // A thread keeps the model it was created with (as the executor does).
    thread: { threadId: "th1", title: "Main chat", busy: false, createdAt: 1, updatedAt: 2, modelSelection: { instanceId: "kiro", model: "agent-default" } as Selection },
    patches: [] as { path: string; body: Record<string, unknown> }[],
    lines: [] as object[],
    reads: [] as string[],
  };
  const server = createServer(async (req, res) => {
    const path = new URL(req.url!, "http://x").pathname.replace(/^\/api\//, "") + (new URL(req.url!, "http://x").search);
    state.reads.push(path);
    let body = "";
    for await (const c of req) body += c;
    const json = (v: unknown, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(v)); };
    if (path === "instances") return json({ instances: [
      { instanceId: "kiro", driverKind: "kiroAgent", displayName: "Kiro", cliDefault: "kiro-cli", snapshot: { state: "available", authenticated: true },
        models: { default: "agent-default", options: [{ id: "agent-default", label: "Kiro default" }] } },
      { instanceId: "opencode", driverKind: "opencodeGo", displayName: "OpenCode", snapshot: { state: "available", authenticated: true },
        models: { options: [{ id: "m1", label: "M1", variants: [{ id: "high" }] }] } }] });
    if (path === "bots/main?messages=0") return json({ bot: { ...state.bot, busy: state.bot.busy || state.thread.busy, tasks: [state.thread] } });
    if (path === "bots/main" && req.method === "PATCH") {
      const input = JSON.parse(body);
      state.patches.push({ path, body: input });
      if (input.modelSelection) state.bot.modelSelection = input.modelSelection;
      return json({ bot: state.bot });
    }
    if (path === "bots/main/tasks/th1" && req.method === "PATCH") {
      const input = JSON.parse(body);
      state.patches.push({ path, body: input });
      state.thread.modelSelection = input.modelSelection;
      return json({ task: state.thread });
    }
    if (path.startsWith("threads/th1/messages")) return json({ messages: state.lines, hasMore: false });
    if (path === "routines") return json({ routines: [] });
    json({ error: "unexpected " + req.method + " " + path }, 404);
  });
  return { server, state };
}

describe.skipIf(!isDisposableTestDatabaseUrl(databaseUrl))("main Bot model, Kiro model lists and upstream sessions", () => {
  const schema = "botmodel_test_" + randomUUID().replaceAll("-", "");
  const pool = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + schema });
  const database = new MonitorDatabase(pool);
  const fake = fakeUpstream();
  let origin = "";
  let app: Awaited<ReturnType<typeof createMonitorApp>>;
  let headers: Record<string, string>;
  let config: AppConfig;
  const kiro: KiroModel[] = [{ id: "claude-sonnet-5.5", label: "claude-sonnet-5.5", levels: ["low", "high"] }, { id: "glm-5", label: "glm-5", levels: [] }];
  const api = (method: "GET" | "POST", url: string, payload?: object, h = headers) =>
    app.inject({ method, url: "/api/monitor" + url, headers: h, ...(payload ? { payload } : {}) });
  const profile = async () => (await database.transaction(user, tx => tx.query<{ profile: BotProfile }>(
    "SELECT profile FROM monitor_native_bots WHERE bot_id='main' AND origin=$1", [origin]))).rows[0]!.profile;
  const login = async (a: typeof app) => {
    const res = await a.inject({ method: "POST", url: "/api/monitor/fixture-login", payload: { identityId: USER } });
    return { cookie: String(res.headers["set-cookie"]).split(";")[0]!, "x-csrf-token": res.json().csrfToken as string };
  };

  beforeAll(async () => {
    await pool.query("CREATE SCHEMA " + schema);
    await applyMigrations(pool);
    await seedLocalFixture(pool);
    fake.server.listen(0, "127.0.0.1");
    await once(fake.server, "listening");
    const addr = fake.server.address();
    if (!addr || typeof addr === "string") throw new Error("no fake upstream");
    origin = "http://127.0.0.1:" + addr.port;
    config = { nodeEnv: "test", host: "127.0.0.1", port: 4170, databaseUrl: databaseUrl!, localFixtureAuth: true,
      sessionSecret: "bot-model-test-only-session-secret-12345678901234567",
      botApiRateLimit: 100, botApiRateWindowMs: 60_000, localTaskOrigin: origin, nativeBotIds: [], workspaceRoot: "/tmp/monitorbot-bot-model" } as AppConfig;
    app = await createMonitorApp({ database, webRoot: "/nonexistent", config });
    headers = await login(app);
    // Old data: a main Bot recorded before this change (Kiro default, no thinking level).
    await database.transaction(user, tx => tx.query(`INSERT INTO monitor_native_bots(organization_id,project_id,user_id,origin,bot_id,profile)
      VALUES ($1,$2,$3,$4,'main',$5)`, [ORG, PROJECT, USER, origin, JSON.stringify({ id: "main", name: "moni", instanceId: "kiro", model: "agent-default", intensity: "" })]));
  }, 30_000);
  afterEach(() => useKiroProbe(undefined));
  afterAll(async () => {
    useKiroProbe(undefined);
    if (app) await app.close();
    fake.server.close();
    try { await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE"); } finally { await database.close(); }
  });

  it("lists Kiro's own models and thinking levels next to its default, and falls back to the default with a reason", async () => {
    useKiroProbe(async cmd => { expect(cmd.command).toBe("kiro-cli"); return kiro; });
    const first = (await api("GET", "/chats/bots?refresh=1")).json<BotDirectory>();
    const k = first.engines.find(e => e.id === "kiro")!;
    expect(k.models.map(m => m.id)).toEqual(["agent-default", "claude-sonnet-5.5", "glm-5"]);
    expect(k.models[1]!.levels).toEqual(["variant:low", "variant:high"]);
    expect(k.note).toBeUndefined();
    expect(first.engines.find(e => e.id === "opencode")!.models[0]!.levels).toEqual(["variant:high"]);
    // The read fails: only the default is offered, with a plain reason.
    useKiroProbe(async () => { throw new Error("Kiro 拒绝了请求，可能还没登录"); });
    const failed = (await api("GET", "/chats/bots?refresh=1")).json<BotDirectory>().engines.find(e => e.id === "kiro")!;
    expect(failed.models.map(m => m.id)).toEqual(["agent-default"]);
    expect(failed.note).toContain("读不到 Kiro 的模型列表");
    expect(failed.note).toContain("可能还没登录");
    // A read still running never holds the page: the default now, pending, read again later.
    let release!: () => void;
    useKiroProbe(() => new Promise(r => { release = () => r(kiro); }));
    const pending = (await api("GET", "/chats/bots")).json<BotDirectory>().engines.find(e => e.id === "kiro")!;
    expect(pending.pending).toBe(true);
    expect(pending.models.map(m => m.id)).toEqual(["agent-default"]);
    release();
    await new Promise(r => setTimeout(r, 20));
    expect((await api("GET", "/chats/bots")).json<BotDirectory>().engines.find(e => e.id === "kiro")!.models).toHaveLength(3);
  });

  it("saves only the main Bot's modelSelection upstream, validates the choice, and moves an old thread on its next send", async () => {
    useKiroProbe(async () => kiro);
    await api("GET", "/chats/bots?refresh=1");
    expect((await api("POST", "/chats/bots/main/model", { instanceId: "kiro", model: "missing", intensity: "" })).statusCode).toBe(400);
    expect((await api("POST", "/chats/bots/main/model", { instanceId: "kiro", model: "claude-sonnet-5.5", intensity: "variant:max" })).statusCode).toBe(400);
    expect((await api("POST", "/chats/bots/main/model", { instanceId: "kiro", model: "glm-5", intensity: "", name: "x" })).statusCode).toBe(400);
    fake.state.bot.busy = true;
    const busy = await api("POST", "/chats/bots/main/model", { instanceId: "kiro", model: "claude-sonnet-5.5", intensity: "variant:high" });
    expect(busy.statusCode).toBe(409);
    expect(busy.json().message ?? busy.json().error?.message ?? busy.body).toContain("正在处理");
    fake.state.bot.busy = false;
    expect(fake.state.patches).toEqual([]);
    const saved = await api("POST", "/chats/bots/main/model", { instanceId: "kiro", model: "claude-sonnet-5.5", intensity: "variant:high" });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({ id: "main", instanceId: "kiro", model: "claude-sonnet-5.5", intensity: "variant:high" });
    // Nothing but the model goes upstream; a probed Kiro model is not in the executor's catalog, so it is not checked against it.
    expect(fake.state.patches).toEqual([{ path: "bots/main", body: {
      modelSelection: { instanceId: "kiro", model: "claude-sonnet-5.5", variant: "high" }, requireAvailableModel: false } }]);
    expect(fake.state.bot).toMatchObject({ name: "moni", soul: "自定义主 Bot 指令", approvalMode: "ask" });
    expect(await profile()).toMatchObject({ name: "moni", model: "claude-sonnet-5.5", intensity: "variant:high" });
    const audit = await database.transaction(user, tx => tx.query<{ details: { to: { model: string } } }>(
      "SELECT details FROM audit_log WHERE action='bot.model'"));
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]!.details.to.model).toBe("claude-sonnet-5.5");
    // The old thread still runs Kiro's default: a check refuses, the next send moves it first.
    const p = await profile();
    await expect(verify(origin, p, "th1", "check")).rejects.toMatchObject({ statusCode: 409 });
    fake.state.thread.busy = true;
    await expect(verify(origin, p, "th1", "send")).rejects.toMatchObject({ statusCode: 409 });
    fake.state.thread.busy = false;
    await verify(origin, p, "th1", "send");
    expect(fake.state.patches.at(-1)).toEqual({ path: "bots/main/tasks/th1", body: {
      modelSelection: { instanceId: "kiro", model: "claude-sonnet-5.5", variant: "high" }, requireAvailableModel: false } });
    // Final review P0-1: a turn resent at the default level leaves the thread on the same model without a level.
    // Its own checks accept that; the next send moves it back to the chosen level.
    fake.state.thread.modelSelection = { instanceId: "kiro", model: "claude-sonnet-5.5" };
    await verify(origin, p, "th1", "check");
    await verify(origin, p, "th1", "send");
    expect(fake.state.thread.modelSelection).toEqual({ instanceId: "kiro", model: "claude-sonnet-5.5", variant: "high" });
    // Another model without a level is still a different model.
    fake.state.thread.modelSelection = { instanceId: "kiro", model: "glm-5" };
    await expect(verify(origin, p, "th1", "check")).rejects.toMatchObject({ statusCode: 409 });
    fake.state.thread.modelSelection = { instanceId: "kiro", model: "claude-sonnet-5.5", variant: "high" };
    // The same choice again is a no-op; a service's own catalog model is checked against that catalog.
    const before = fake.state.patches.length;
    expect((await api("POST", "/chats/bots/main/model", { instanceId: "kiro", model: "claude-sonnet-5.5", intensity: "variant:high" })).statusCode).toBe(200);
    expect(fake.state.patches.length).toBe(before);
    expect((await api("POST", "/chats/bots/main/model", { instanceId: "opencode", model: "m1", intensity: "variant:high" })).statusCode).toBe(200);
    expect(fake.state.patches.at(-1)!.body).toEqual({ modelSelection: { instanceId: "opencode", model: "m1", variant: "high" }, requireAvailableModel: true });
  });

  it("says plainly when the executor is offline and changes nothing", async () => {
    const dead = "http://127.0.0.1:1";
    const offline = await createMonitorApp({ database, webRoot: "/nonexistent", config: { ...config, localTaskOrigin: dead } });
    try {
      await database.transaction(user, tx => tx.query(`INSERT INTO monitor_native_bots(organization_id,project_id,user_id,origin,bot_id,profile)
        VALUES ($1,$2,$3,$4,'main',$5)`, [ORG, PROJECT, USER, dead, JSON.stringify({ id: "main", name: "moni", instanceId: "kiro", model: "agent-default", intensity: "" })]));
      const res = await offline.inject({ method: "POST", url: "/api/monitor/chats/bots/main/model", headers: await login(offline),
        payload: { instanceId: "kiro", model: "glm-5", intensity: "" } });
      expect(res.statusCode).toBe(409);
      expect(res.body).toContain(MODEL_OFFLINE);
    } finally { await offline.close(); }
  });

  it("shows the main session's upstream thread: what was sent, replies, tools and card results", async () => {
    const chatId = randomUUID();
    await database.transaction(user, tx => tx.query(`INSERT INTO monitor_chats(organization_id,project_id,user_id,id,title,bot_id,thread_id,kind)
      VALUES ($1,$2,$3,$4,'主会话',$5,'th1','main')`, [ORG, PROJECT, USER, chatId, "native:" + origin + "/bots/main"]));
    fake.state.lines = [
      { id: "u1", at: 10, role: "user", kind: "text", sendId: "s1", text: "帮我开发一个五子棋小游戏" },
      { id: "r1", at: 11, role: "bot", kind: "text", text: "我来做一个单文件网页版五子棋" },
      { id: "t1", at: 12, role: "bot", kind: "activity", tool: { name: "Write File", ok: true, input: "{\"path\":\"gomoku.html\"}", step: { activity: "write", target: "gomoku.html" } } },
      { id: "c1", at: 13, role: "bot", kind: "options", card: { title: "Approval needed", subtitle: "Write File", requestType: "permission", answered: "allow", answeredBy: { kind: "loopback" } } },
      { id: "c2", at: 14, role: "bot", kind: "options", card: { title: "Approval needed", subtitle: "Review changes", requestType: "permission", answered: "deny", answeredBy: { kind: "loopback" } } },
      { id: "d1", at: 15, role: "bot", kind: "digest", text: "[digest] · tools" },
      { id: "r2", at: 16, role: "bot", kind: "text", text: "做好了", turnTerminal: true, turnSucceeded: true },
    ];
    expect((await api("GET", "/chats/upstream")).statusCode).toBe(400);
    expect((await api("GET", "/chats/upstream?chat=" + randomUUID())).statusCode).toBe(404);
    fake.state.reads.length = 0;
    const list = (await api("GET", "/chats/upstream?chat=" + chatId)).json<UpstreamSessionList>();
    expect(list.items).toHaveLength(1);
    expect(list.items[0]).toMatchObject({ role: "主会话", bot: "moni", live: false });
    expect(list.items[0]!.id).toMatch(/^[a-f0-9]{32}$/);
    // Final review P2-4: the full catalog reads every Bot of the member (here the main Bot and its planning Bot)...
    expect(fake.state.reads.filter(p => p.startsWith("bots/") && p.endsWith("?messages=0")).length).toBeGreaterThan(1);
    fake.state.reads.length = 0;
    const t = (await api("GET", "/chats/upstream/" + list.items[0]!.id)).json<UpstreamTranscript>();
    // ...a listed session's transcript reads only its own Bot.
    expect(fake.state.reads.filter(p => p.startsWith("bots/") && p.endsWith("?messages=0"))).toEqual(["bots/main?messages=0"]);
    expect(t.entries.map(e => e.kind)).toEqual(["sent", "reply", "tool", "card", "card", "reply"]);
    expect(t.entries[2]).toMatchObject({ kind: "tool", name: "Write File", activity: "write", target: "gomoku.html", ok: true });
    expect(t.entries[3]).toMatchObject({ kind: "card", title: "Write File", permission: true, answer: "allow", by: "monitorbot" });
    expect(t.entries[4]).toMatchObject({ answer: "deny" });
    expect(t.entries[5]).toMatchObject({ kind: "reply", final: true, text: "做好了" });
    // Upstream ids never leave the server.
    expect(JSON.stringify(t)).not.toMatch(/"(?:u1|r1|t1|c1|th1)"/);
    expect((await api("GET", "/chats/upstream/" + "0".repeat(32))).statusCode).toBe(404);
    expect((await api("GET", "/chats/upstream/" + list.items[0]!.id + "?before=" + "a".repeat(64))).statusCode).toBe(400);
  });
});
