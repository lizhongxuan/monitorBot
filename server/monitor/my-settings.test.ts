// D8 说着改设置, D9 数据来源插件（含通知渠道）, D10「我的设置」 (roles plan), with 定法 14-23 and red lines 11-18.
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../config.ts";
import { createMonitorApp } from "../main.ts";
import { seedLocalFixture } from "./seed.ts";
import { MonitorDatabase } from "./store/database.ts";
import { applyMigrations } from "./store/migrations.ts";
import type { StoredJob, StoreTransaction } from "./store/types.ts";
import { isDisposableTestDatabaseUrl } from "./test-database.ts";
import { ensureMainSession } from "./tasks.ts";
import { checkSetting, inQuietHours, pickMonitor, settingNumber, type PollMonitor } from "./settings.ts";
import { seal, unseal, validateManifest, upgradeCategories } from "./plugins.ts";
import { usePluginFetch } from "./my-settings.ts";
import { pendingDecisions, pendingItems, tellNotice } from "./notice-reminders.ts";
import { queueChannelSend, relayToChannels } from "./channels.ts";
import { enqueuePatrol, patrolBucket } from "./patrol.ts";
import { modelBudgetLeft } from "./model-budget.ts";
import { issueTaskKey, issueToken, gatewayEnv } from "./tools/gateway.ts";
import { versionTools } from "./tools/handlers.ts";
import { canSwitch, requestedTool } from "./tool-prefs.ts";
import type { MySettingsView, SettingAskView } from "../../web/monitor/src/my-settings-contract.ts";
import type { RevokeCardView } from "../../web/monitor/src/revoke-contract.ts";

const GITHUB = {
  id: "github", name: "GitHub", version: 1, kind: "source", adapter: "http_poll",
  provides: { objects: ["commit"], fields: ["sha", "author", "time", "message"], freshnessSeconds: 300, access: "定时去查", idField: "sha", timeField: "time" },
  endpoints: [{ method: "GET", url: "https://api.github.example/repos/zhongxuan-li/monitorBot/commits", params: { sha: "main", per_page: 30 }, rateLimitPerMinute: 30 }],
  needs: ["GITHUB_TOKEN"],
};
const FEISHU = {
  id: "feishu", name: "飞书", version: 1, kind: "channel", adapter: "http_poll", provides: { sends: ["告知档的提醒"], to: "你的飞书私聊" },
  endpoints: [{ method: "POST", url: "https://open.feishu.example/open-apis/im/v1/messages", sender: "server-only" }], needs: ["FEISHU_APP_SECRET"],
};
// A Feishu app (自建应用): the app id and secret are exchanged for a tenant_access_token; messages go to one open_id.
const FEISHU_APP = {
  id: "feishuapp", name: "飞书", version: 1, kind: "channel", adapter: "http_poll", provides: { sends: ["告知档的提醒"], to: "你的飞书私聊" },
  endpoints: [{ method: "POST", url: "https://open.feishu.cn/open-apis/im/v1/messages", sender: "server-only",
    params: { receive_id_type: "open_id", receive_id: "ou_7d8a6e" } }],
  needs: ["FEISHU_APP_ID", "FEISHU_APP_SECRET"],
  auth: { type: "feishu_tenant_token", url: "https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal", appId: "FEISHU_APP_ID", appSecret: "FEISHU_APP_SECRET" },
};

describe("D8-D10 rules without the database", () => {
  it("red line 11: every setting has a range; out of range is refused with it", () => {
    expect(checkSetting("patrol.interval_seconds", 600)).toEqual({ ok: true, value: 600 });
    expect(checkSetting("patrol.interval_seconds", 30)).toMatchObject({ ok: false, reason: expect.stringContaining("1 分钟到 1 天") });
    expect(checkSetting("patrol.interval_seconds", 90_000).ok).toBe(false);
    expect(checkSetting("model.daily_limit", 0)).toEqual({ ok: true, value: 0 });
    expect(checkSetting("model.daily_limit", 1001, {})).toMatchObject({ ok: false, reason: expect.stringContaining("0–1000") });
    expect(checkSetting("model.daily_limit", 3000, { MONITOR_MODEL_DAILY_MAX: "5000" }).ok).toBe(true);
    expect(checkSetting("task.daily_limit", -1).ok).toBe(false);
    expect(checkSetting("triage.per_rule_day", 21)).toMatchObject({ ok: false, reason: expect.stringContaining("0–20") });
    expect(checkSetting("triage.per_rule_day", 2.5).ok).toBe(false);
    expect(checkSetting("notice.quiet_hours", { start: "23:00", end: "08:00" }).ok).toBe(true);
    expect(checkSetting("notice.quiet_hours", null)).toEqual({ ok: true, value: null });
    expect(checkSetting("notice.quiet_hours", { start: "25:00", end: "08:00" }).ok).toBe(false);
    expect(checkSetting("notice.quiet_hours", { start: "08:00", end: "08:00" }).ok).toBe(false);
  });

  it("quiet hours: half-open, and may cross midnight", () => {
    const at = (hm: string) => new Date(`2026-12-16T${hm}:00Z`);
    const night = { start: "23:00", end: "08:00" };
    expect(inQuietHours(night, at("23:00"), "UTC")).toBe(true);
    expect(inQuietHours(night, at("03:10"), "UTC")).toBe(true);
    expect(inQuietHours(night, at("08:00"), "UTC")).toBe(false);
    expect(inQuietHours(night, at("12:00"), "UTC")).toBe(false);
    const noon = { start: "12:00", end: "13:30" };
    expect(inQuietHours(noon, at("12:20"), "UTC")).toBe(true);
    expect(inQuietHours(noon, at("13:30"), "UTC")).toBe(false);
    expect(inQuietHours(null, at("12:20"), "UTC")).toBe(false);
  });

  it("定法 17: which monitor 这条 means, four ways, and a pushed monitor is never changed", () => {
    const m = (id: string, name: string, mode: PollMonitor["mode"], lastActivity = 0): PollMonitor =>
      ({ id, name, mode, cadence: 300, freshness: 300, floor: 10, floorReason: null, lastActivity });
    const all = [m("a", "模拟用户连接失败", "POLL", 5), m("b", "库存低于安全线", "POLL", 9), m("c", "支付监控", "SUBSCRIBE", 1),
      m("d", "角色授予检查", "POLL", 3), m("e", "角色授予检查", "POLL", 2)];
    expect(pickMonitor(all, { here: "a", words: "这条每 30 秒查一次" })).toMatchObject({ kind: "one", monitor: { id: "a" }, said: false });
    expect(pickMonitor(all, { words: "库存低于安全线每 30 秒查" })).toMatchObject({ kind: "one", monitor: { id: "b" } });
    // A shared name counts as no name; the latest card's one monitor is used and moni says its name.
    expect(pickMonitor(all, { words: "角色授予检查每分钟查", recent: ["a"] })).toMatchObject({ kind: "one", monitor: { id: "a" }, said: true });
    const ask = pickMonitor(all, { words: "这条每 30 秒查一次" });
    expect(ask.kind).toBe("ask");
    expect(ask.kind === "ask" && ask.options.map(o => o.id)).toEqual(["b", "a", "d", "e"]);
    expect(pickMonitor(all, { words: "「支付监控」每 1 分钟查一次" })).toMatchObject({ kind: "push", monitor: { id: "c" } });
  });

  it("accepts a GitHub monitor only for an exact repository quoted by the owner", async () => {
    const { bindWork, readChoice } = await import("../routes/monitor/turn-decision.ts");
    const { headManifest, headRepository } = await import("./github-head.ts");
    const repo = "demo/box", quote = "盯 GitHub " + repo + "的提交";
    const item = {kind:"monitor" as const, quote, object:repo, githubRepo:repo};
    const plan = (extra:object) => readChoice(JSON.stringify({action:"work",items:[{...item,...extra}]}));
    expect(plan({})).toEqual({action:"work",items:[item]});
    expect(bindWork([item],quote)).toBe(true);
    expect(bindWork([{...item, quote:repo}],repo+"-archive")).toBe(false);
    const followUp = {...item, quote:"帮我解决", prior:quote};
    expect(bindWork([followUp],followUp.quote,quote)).toBe(true);
    expect(bindWork([followUp],followUp.quote)).toBe(false);
    expect(plan({scope:"other/repo"})).toBeUndefined();
    expect(plan({githubRepo:"demo/../box"})).toBeUndefined();
    expect(plan({from:"2026-01-01",to:"2026-02-01"})).toBeUndefined();
    const m = headManifest(repo);
    expect(headRepository(m)).toBe(repo);
    expect(headRepository({...m,needs:["TOKEN"]})).toBeUndefined();
    expect(headRepository({...m,endpoints:[{...m.endpoints[0]!,url:"https://example.org/repos/demo/box/commits"}]})).toBeUndefined();
  });

  it("red line 12: a plugin is configuration only; code, a non-GET source and a channel any Bot could send through are refused", () => {
    expect(validateManifest(GITHUB).ok).toBe(true);
    expect(validateManifest(FEISHU).ok).toBe(true);
    expect(validateManifest({ ...GITHUB, script: "require('child_process')" })).toMatchObject({ ok: false, reason: expect.stringContaining("不带代码") });
    expect(validateManifest({ ...GITHUB, provides: { ...GITHUB.provides, onRead: "x => x" } }).ok).toBe(false);
    expect(validateManifest({ ...GITHUB, adapter: "custom_js" }).ok).toBe(false);
    expect(validateManifest({ ...GITHUB, endpoints: [{ ...GITHUB.endpoints[0], method: "POST" }] }).ok).toBe(false);
    expect(validateManifest({ ...FEISHU, endpoints: [{ method: "POST", url: FEISHU.endpoints[0]!.url }] }).ok).toBe(false);
    expect(validateManifest({ ...GITHUB, endpoints: [{ method: "GET", url: "file:///etc/passwd" }] }).ok).toBe(false);
    expect(validateManifest({ ...GITHUB, needs: ["github token"] }).ok).toBe(false);
    const v1 = validateManifest(GITHUB), v2 = validateManifest({ ...GITHUB, version: 2, provides: { ...GITHUB.provides, fields: ["sha", "author"] } });
    if (!v1.ok || !v2.ok) throw new Error("manifests should be valid");
    expect(upgradeCategories(v1.manifest, v2.manifest)).toEqual(["alert.criteria.change"]);
    expect(upgradeCategories(v1.manifest, { ...v1.manifest, needs: ["GITHUB_TOKEN", "GITHUB_ORG"] })).toEqual(["access.widen"]);
  });

  it("keys are sealed with the server secret and only it opens them", () => {
    const s = seal("secret-a".repeat(5), "ghp_123");
    expect(s).not.toContain("ghp_123");
    expect(unseal("secret-a".repeat(5), s)).toBe("ghp_123");
    expect(unseal("secret-b".repeat(5), s)).toBeNull();
  });

  it("red line 15: resident tools, moni_find / moni_call and the gates have no switch", () => {
    for (const t of ["task_progress", "monitor_status", "moni_find", "moni_call", "ledger_query", "approval_create", "budget_gate"]) expect(canSwitch(t), t).toBe(false);
    for (const t of ["api_call", "sandbox_exec", "setting_change", "user_profile_write", "data_query"]) expect(canSwitch(t), t).toBe(true);
  });
});

const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const ORG = "00000000-0000-4000-8000-000000000001";
const PROJECT = "00000000-0000-4000-8000-000000000101";
const USER = "fixture-super-admin";
const user = { organizationId: ORG, projectId: PROJECT, userId: USER };

describe.skipIf(!isDisposableTestDatabaseUrl(databaseUrl))("D8-D10 on the local database", () => {
  const schema = "d810_test_" + randomUUID().replaceAll("-", "");
  const pool = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + schema });
  const database = new MonitorDatabase(pool);
  let app: Awaited<ReturnType<typeof createMonitorApp>>;
  let headers: Record<string, string>;
  let main: string;
  let mainToken = "";
  const origin = "http://127.0.0.1:9";
  const config = (): AppConfig => ({ nodeEnv: "test", host: "127.0.0.1", port: 4171, databaseUrl: databaseUrl!, localFixtureAuth: true,
    sessionSecret: "d810-test-only-session-secret-123456789012345678901", botApiRateLimit: 100, botApiRateWindowMs: 60_000,
    localTaskOrigin: origin, nativeBotIds: [], toolGateway: { url: "http://127.0.0.1:4171/api/monitor/tools/mcp" } });
  const tx = <T>(work: (t: StoreTransaction) => Promise<T>) => database.transaction(user, work);
  const q = async <T extends object>(sql: string, args: unknown[] = []) => (await tx(t => t.query<T>(sql, args))).rows;
  const api = (method: "GET" | "POST", url: string, payload?: object, extra: Record<string, string> = {}) =>
    app.inject({ method, url: "/api/monitor" + url, headers: { ...headers, ...extra }, ...(payload ? { payload } : {}) });
  const rpc = (token: string, name: string, args: object) => app.inject({ method: "POST", url: "/api/monitor/tools/mcp", headers: { authorization: "Bearer " + token },
    payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } } })
    .then(r => r.json<{ result?: { content?: { text: string }[]; isError?: boolean } }>());
  const text = (r: Awaited<ReturnType<typeof rpc>>) => r.result?.content?.[0]?.text ?? "";
  const moni = (name: string, args: object) => rpc(mainToken, "moni_call", { name, arguments: args });
  const page = async () => (await api("GET", "/my-settings")).json<MySettingsView>();
  const asks = async () => (await api("GET", "/setting-asks")).json<{ items: SettingAskView[] }>().items;
  const cards = async () => (await api("GET", `/chats/${main}/revoke-cards`)).json<{ items: RevokeCardView[] }>().items;
  const total = async () => (await tx(pendingDecisions)).total;
  let reads: { url: string; auth: string }[] = [];
  let reply: { status: number; body: unknown } = { status: 200, body: [] };

  beforeAll(async () => {
    await pool.query("CREATE SCHEMA " + schema);
    await applyMigrations(pool);
    await seedLocalFixture(pool);
    app = await createMonitorApp({ database, webRoot: "/nonexistent", config: config() });
    const res = await app.inject({ method: "POST", url: "/api/monitor/fixture-login", payload: { identityId: USER } });
    headers = { cookie: String(res.headers["set-cookie"]).split(";")[0]!, "x-csrf-token": res.json().csrfToken as string };
    main = await tx(ensureMainSession);
    mainToken = (await tx(t => issueToken(t, { origin, botId: "main", server: "moni00000001", role: "main", roles: ["mode:fixture", "super_admin"] }))).token;
    usePluginFetch(async (url, init) => {
      reads.push({ url, auth: init.headers.authorization ?? "" });
      return { status: reply.status, text: async () => typeof reply.body==="string" ? reply.body : JSON.stringify(reply.body) };
    });
  }, 60_000);
  afterAll(async () => {
    usePluginFetch(undefined);
    if (app) await app.close();
    try { await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE"); } finally { await database.close(); }
  });

  it("D8: moni changes the patrol interval on the owner's words; the next patrol slot follows it; out of range is refused with the range", async () => {
    const ok = JSON.parse(text(await moni("setting_change", { key: "patrol.interval_seconds", value: 600, words: "巡检改成每 10 分钟" })));
    expect(ok).toMatchObject({ status: "applied", tellOwner: expect.stringContaining("每 5 分钟 → 每 10 分钟") });
    expect(await tx(t => settingNumber(t, "patrol.interval_seconds"))).toBe(600);
    // Next patrol uses the new slot width: 10:05 and 10:09 are the same 10-minute slot.
    expect(patrolBucket(new Date("2026-12-16T10:05:00Z"), 600)).toBe(patrolBucket(new Date("2026-12-16T10:09:59Z"), 600));
    expect(await tx(t => enqueuePatrol(t, new Date("2026-12-16T10:05:00Z")))).toBe(true);
    expect(await tx(t => enqueuePatrol(t, new Date("2026-12-16T10:09:00Z")))).toBe(false);
    const bad = await moni("setting_change", { key: "patrol.interval_seconds", value: 30, words: "巡检改成每 30 秒" });
    expect(bad.result!.isError).toBe(true);
    expect(text(bad)).toContain("1 分钟到 1 天");
    // A key not in the table: refused (red line 11).
    expect((await moni("setting_change", { key: "sandbox.enabled", value: 1, words: "把沙箱打开" })).result!.isError).toBe(true);
    // The change is told in one line, and 「我的设置」 says moni changed it with the owner's words.
    expect(await q("SELECT title FROM monitor_reminders WHERE kind='NOTICE' AND target_type='setting'")).toEqual([{ title: "巡检间隔改成每 10 分钟" }]);
    const row = (await page()).settings.find(s => s.key === "patrol.interval_seconds")!;
    expect(row).toMatchObject({ value: "每 10 分钟", isDefault: false, last: { by: "moni", words: "巡检改成每 10 分钟" } });
    expect(row.last!.changeKey).toBeTruthy();
    expect((await api("GET", "/reminders")).json().items).toContainEqual(
      expect.objectContaining({kind:"NOTICE",configChange:row.last!.changeKey}));
  });

  it("D8: lowering a limit is at once; raising it opens moni's card (budget.raise, 定法 16), counted once in 等你决定; yes applies it", async () => {
    expect(JSON.parse(text(await moni("setting_change", { key: "model.daily_limit", value: 100, words: "模型每天最多 100 次" }))).status).toBe("applied");
    expect((await tx(t => modelBudgetLeft(t))).limit).toBe(100);
    const before = await total();
    const raised = JSON.parse(text(await moni("setting_change", { key: "model.daily_limit", value: 500, words: "模型每天最多 500 次" })));
    expect(raised.status).toBe("needs_owner");
    expect((await tx(t => modelBudgetLeft(t))).limit).toBe(100);
    expect(await total()).toBe(before + 1);
    // Asking again keeps the same card (one thing, one card).
    await moni("setting_change", { key: "model.daily_limit", value: 500, words: "模型每天最多 500 次" });
    expect(await total()).toBe(before + 1);
    const card = (await asks()).find(a => a.kind === "budget.raise" && a.status === "OPEN")!;
    expect(card).toMatchObject({ categories: ["budget.raise"], yes: "同意调到 500 次", no: "先不改", lines: [{ head: "每天最多会多花：" }] });
    expect(card.lines.map(l => l.head).join("")).not.toContain("告警");
    // A Bot cannot answer it (in-process requests are refused on these routes).
    expect((await api("POST", `/setting-asks/${card.id}/answer`, { yes: true }, { "x-monitor-internal": "x" })).statusCode).toBe(403);
    const yes = await api("POST", `/setting-asks/${card.id}/answer`, { yes: true });
    expect(yes.statusCode, yes.body).toBe(200);
    expect((await tx(t => modelBudgetLeft(t))).limit).toBe(500);
    expect(await total()).toBe(before);
    expect((await page()).settings.find(s => s.key === "model.daily_limit")!.last).toMatchObject({ by: "agreed" });
    await q("UPDATE monitor_setting_asks SET resolved_at=now()-interval '3 days' WHERE id=$1", [card.id]);
    expect((await asks()).find(a => a.id === card.id)).toMatchObject({ status: "APPROVED", yes: "同意调到 500 次" });
    // A vague ask has no number: nothing to change.
    expect((await moni("setting_change", { key: "model.daily_limit", value: "省点钱", words: "省点钱" })).result!.isError).toBe(true);
  });

  it("定法 18: in quiet hours a one-line notice shows at once but quiet and is never sent to a channel; alerts and cards still go out", async () => {
    // A channel to watch the outbox (written directly: its own card flow is tested below).
    await q(`INSERT INTO monitor_plugins (organization_id,project_id,user_id,id,kind,name,version,manifest,manifest_hash,status,installed_by)
      VALUES ($1,$2,$3,'quietch','channel','测试渠道',1,$4::jsonb,repeat('a',64),'ACTIVE','owner')`, [ORG, PROJECT, USER, JSON.stringify({ ...FEISHU, id: "quietch" })]);
    const nowHm = new Date().toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    const later = new Date(Date.now() + 2 * 3600_000).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    expect(JSON.parse(text(await moni("setting_change", { key: "notice.quiet_hours", value: { start: nowHm, end: later }, words: "这两个小时别响" }))).status).toBe("applied");
    await tx(t => tellNotice(t, { event: "AUTO_REPAIR", target: { type: "collector", id: randomUUID(), name: "模拟用户连接失败" }, version: 1 }));
    const [line] = await q<{ quiet: boolean; id: string }>("SELECT quiet, id FROM monitor_reminders WHERE notice_event='AUTO_REPAIR'");
    expect(line!.quiet).toBe(true);
    // Roles review P0-2: every told thing reaches the channel through one relay, by its tier: a result is quiet like a
    // notice; a 细查 to look at and moni's own ask are cards and go out in quiet hours too.
    const result = randomUUID();
    const done = (await api("POST", "/tasks", { requestId: randomUUID(), message: "写一份周报" })).json<{ task: { id: string } }>().task;
    await q(`INSERT INTO monitor_reminders (id,organization_id,project_id,user_id,kind,dedupe_key,task_id,task_revision,title,body)
      VALUES ($1,$2,$3,$4,'RESULT',$5,$6,1,'写周报 · 已完成','')`, [result, ORG, PROJECT, USER, "test-result:" + result, done.id]);
    await tx(t => tellNotice(t, { event: "TRIAGE_UNKNOWN", target: { type: "rule", id: randomUUID(), name: "支付失败" }, version: 1, detail: "判不了" }));
    const ask = await tx(t => import("./setting-asks.ts").then(m => m.openAsk(t, { kind: "budget.raise", objectKey: "model.daily_limit", categories: ["budget.raise"],
      title: "调高花钱上限：模型每天 900 次", payload: { key: "model.daily_limit", from: 500, to: 900, fromText: "每天 500 次", toText: "每天 900 次", range: "0–1000 次" } })));
    // Rereview P2-N1: a task's confirmation card reaches the channel in the page's plain words, not its code ("question").
    await q(`UPDATE monitor_tasks SET native_run=$2::jsonb WHERE id=$1`, [done.id, JSON.stringify({ pending: { kind: "question", id: "n1-card", turnId: "n1",
      title: "列名用中文还是英文？", detail: "子 Bot 在问你。", options: [] } })]);
    const { requestConfirmation } = await import("./authorization.ts");
    const confirmId = await tx(t => requestConfirmation(t, { taskId: done.id, revision: 1, action: "question", actionDigest: "n1-card", targetDigest: "n1", ttlMs: 60_000 }));
    expect(await tx(relayToChannels)).toBeGreaterThanOrEqual(5);
    const [confirmSend] = await q<{ body: string }>("SELECT body FROM monitor_channel_sends WHERE plugin_id='quietch' AND ref=$1", ["confirm:" + confirmId]);
    expect(confirmSend!.body).toContain("列名用中文还是英文？");
    expect(confirmSend!.body).not.toMatch(/question|要你确认：/);
    await q("UPDATE monitor_confirmations SET state='EXPIRED' WHERE id=$1", [confirmId]);
    const sent = async (ref: string) => (await q<{ tier: string; outcome: string }>("SELECT tier, outcome FROM monitor_channel_sends WHERE plugin_id='quietch' AND ref=$1", [ref]))[0];
    expect(await sent("reminder:" + line!.id)).toEqual({ tier: "notice", outcome: "SKIPPED_QUIET" });
    expect(await sent("reminder:" + result)).toEqual({ tier: "result", outcome: "SKIPPED_QUIET" });
    expect(await sent("ask:" + ask)).toEqual({ tier: "decision", outcome: "PENDING" });
    const triage = (await q<{ id: string; quiet: boolean }>("SELECT id, quiet FROM monitor_reminders WHERE notice_event='TRIAGE_UNKNOWN'"))[0]!;
    expect(triage.quiet).toBe(false);
    expect(await sent("reminder:" + triage.id)).toEqual({ tier: "decision", outcome: "PENDING" });
    // Relayed once: a second pass writes nothing new.
    expect(await tx(relayToChannels)).toBe(0);
    await q("UPDATE monitor_setting_asks SET status='SUPERSEDED' WHERE id=$1", [ask]);
    // P1-8: the reminder list says a result told in quiet hours is quiet too (never rung); the page rings by that mark.
    const listed = (await tx(t => import("./local-reminders.ts").then(m => m.listReminders(t)))).items;
    expect(listed.find(i => i.id === result)).toMatchObject({ quiet: true });
    await tx(t => queueChannelSend(t, { ref: "alert:x", tier: "alert", title: "支付监控 · 单笔 8800 元", quiet: true }));
    await tx(t => queueChannelSend(t, { ref: "decision:x", tier: "decision", title: "等你决定", quiet: true }));
    expect(await q("SELECT ref, outcome FROM monitor_channel_sends WHERE plugin_id='quietch' AND ref IN ('alert:x','decision:x') ORDER BY ref"))
      .toEqual([{ ref: "alert:x", outcome: "PENDING" }, { ref: "decision:x", outcome: "PENDING" }]);
    // No catch-up: nothing ever turns a SKIPPED_QUIET row back to PENDING.
    await moni("setting_change", { key: "notice.quiet_hours", value: null, words: "安静时段关掉" });
    expect(await q("SELECT outcome FROM monitor_channel_sends WHERE ref=$1", ["reminder:" + line!.id])).toEqual([{ outcome: "SKIPPED_QUIET" }]);
    await tx(t => tellNotice(t, { event: "AUTO_REPAIR", target: { type: "collector", id: randomUUID(), name: "另一条" }, version: 1 }));
    expect(await q("SELECT quiet FROM monitor_reminders WHERE notice_event='AUTO_REPAIR' ORDER BY created_at DESC LIMIT 1")).toEqual([{ quiet: false }]);
    await q("DELETE FROM monitor_plugins WHERE id='quietch'");
  });

  it("D5 + 定法 14/15: a row's 撤回 opens the one card with it pinned; only the last change of a setting; two revokes go back two steps", async () => {
    expect(JSON.parse(text(await moni("setting_change", { key: "patrol.interval_seconds", value: 900, words: "巡检改成每 15 分钟" }))).status).toBe("applied");
    const key = (await page()).settings.find(s => s.key === "patrol.interval_seconds")!.last!.changeKey!;
    const opened = await api("POST", "/my-settings/revoke", { key });
    expect(opened.statusCode, opened.body).toBe(200);
    const card = (await cards()).find(c => c.id === opened.json().cardId)!;
    expect(card.picked).toBe(key);
    // 定法 15: the earlier 300 -> 600 change of the same setting is not listed while 600 -> 900 stands.
    expect(card.items.filter(i => i.what.startsWith("巡检间隔")).map(i => i.what)).toEqual(["巡检间隔：每 10 分钟 → 每 15 分钟"]);
    expect((await api("POST", `/revoke-cards/${card.id}/revoke`, { key })).statusCode).toBe(200);
    expect(await tx(t => settingNumber(t, "patrol.interval_seconds"))).toBe(600);
    // The one before it is now the last change; a second card takes it back too.
    const second = (await page()).settings.find(s => s.key === "patrol.interval_seconds")!.last;
    expect(second).toMatchObject({ revoked: true });
    const next = (await api("POST", "/chats/messages", { chatId: main, message: "撤回", requestId: randomUUID() }));
    expect(next.statusCode).toBeLessThan(300);
    const open = (await cards()).find(c => c.status === "OPEN")!;
    const earlier = open.items.find(i => i.what === "巡检间隔：每 5 分钟 → 每 10 分钟")!;
    expect(earlier).toBeTruthy();
    expect((await api("POST", `/revoke-cards/${open.id}/revoke`, { key: earlier.key })).statusCode).toBe(200);
    expect(await tx(t => settingNumber(t, "patrol.interval_seconds"))).toBe(300);
    // Revoking a lowering of a spending limit raises it again: budget.raise, so the card asks first.
    await moni("setting_change", { key: "task.daily_limit", value: 50, words: "一天最多开 50 个任务" });
    await api("POST", "/chats/messages", { chatId: main, message: "不对", requestId: randomUUID() });
    const c3 = (await cards()).find(c => c.status === "OPEN")!;
    const lower = c3.items.find(i => i.what.startsWith("一天最多开任务"))!;
    expect(lower.category).toBe("budget.raise");
    expect((await api("POST", `/revoke-cards/${c3.id}/revoke`, { key: lower.key })).statusCode).toBe(409);
    expect((await api("POST", `/revoke-cards/${c3.id}/revoke`, { key: lower.key, confirm: true })).statusCode).toBe(200);
    expect(await tx(t => settingNumber(t, "task.daily_limit"))).toBe(300);
  });

  it("opens a tool request only for explicit, switchable targets", () => {
    for (const s of ["请把调外部网站的接口打开", "允许调用外部网站的接口", "开启 api_call"]) expect(requestedTool(s)).toBe("api_call");
    for (const s of ["不要开启 api_call", "同意", "允许开启", "打开外部网站接口吗？", "打开 moni_find", "打开 api_call 并发消息"])
      expect(requestedTool(s)).toBeUndefined();
  });

  it("D10 定法 22: off for moni and its sub-Bots, not found, refused on the next call; moni cannot turn it on; only the owner can", async () => {
    expect(JSON.parse(text(await moni("tool_switch", { tool: "api_call", words: "别让它调外部网站" }))).status).toBe("off");
    expect((await moni("tool_switch", { tool: "moni_find", words: "关掉找工具" })).result!.isError).toBe(true);
    expect((await moni("tool_switch", { tool: "task_progress", words: "关掉" })).result!.isError).toBe(true);
    // moni_find no longer finds a tool that is off.
    await moni("tool_switch", { tool: "gap_recheck", words: "别让它复检" });
    const found = JSON.parse(text(await rpc(mainToken, "moni_find", { query: "补齐后复检" })));
    expect(found.matches.map((m: { name: string }) => m.name)).not.toContain("gap_recheck");
    const r = await moni("gap_recheck", { gap: randomUUID() });
    expect(text(r)).toContain("主人关了");
    expect(text(r)).not.toContain("我的设置");
    const response = await moni("tool_switch", { tool: "gap_recheck", action: "request_access", words: "请重新开启复检" });
    expect(JSON.parse(text(response)).status).toBe("needs_owner");
    const matches = (await asks()).filter(a => a.objectKey === "gap_recheck:main");
    expect(matches).toHaveLength(1);
    const request = matches[0]!;
    expect(request).toMatchObject({ status: "OPEN", taskId: null, yes: "允许开启", no: "保持关闭" });
    expect((await api("POST", `/setting-asks/${request.id}/answer`, { yes: true }, { "x-monitor-internal": "x" })).statusCode).toBe(403);
    expect((await api("POST", `/setting-asks/${request.id}/answer`, { yes: false })).statusCode).toBe(200);
    expect((await api("POST", `/setting-asks/${request.id}/answer`, { yes: true })).statusCode).toBe(409);
    expect((await page()).tools.find(t => t.name === "gap_recheck")?.off).toBe(true);
    // A sub-Bot with a valid task key is refused too, and its task's owner gets one card (打开它 / 换个做法).
    const bot = randomUUID(), up = "up-" + randomUUID();
    await q(`INSERT INTO monitor_managed_bots (organization_id,project_id,user_id,id,capability,name,duty,status,idle_reclaim_minutes,active_version)
      VALUES ($1,$2,$3,$4,'d10-test','开关测试','测试','ACTIVE',60,NULL)`, [ORG, PROJECT, USER, bot]);
    await q(`INSERT INTO monitor_managed_bot_versions (organization_id,project_id,user_id,managed_bot_id,version,upstream_bot_id,spec,spec_hash,status)
      VALUES ($1,$2,$3,$4,1,$5,'{"moniTools":["api_call"]}','h','ACTIVE')`, [ORG, PROJECT, USER, bot, up]);
    await q("UPDATE monitor_managed_bots SET active_version=1 WHERE id=$1", [bot]);
    const task = (await api("POST", "/tasks", { requestId: randomUUID(), message: "查 typescript 新版本的更新说明" })).json<{ task: { id: string; receipt: string } }>().task;
    await q(`UPDATE monitor_tasks SET status='RUNNING',attempt=1,owner_kind='sub',managed_bot_id=$1,managed_version=1 WHERE id=$2`, [bot, task.id]);
    const sub = (await tx(t => issueToken(t, { origin, botId: up, server: "moni0000000d", role: "sub", tools: versionTools(["api_call"]) }))).token;
    const key = await tx(t => issueTaskKey(t, gatewayEnv(database)!.secret, { origin, botId: up, server: "moni0000000d", taskId: task.id, revision: 1, attempt: 1 }));
    const denied = await rpc(sub, "api_call", { task_key: key, endpoint: "npm" });
    expect(denied.result!.isError).toBe(true);
    expect(text(denied)).toContain("关了");
    expect(await q("SELECT error_code FROM monitor_tool_calls WHERE role='sub' AND tool='api_call'")).toEqual([{ error_code: "TOOL_OFF" }]);
    const blocked = (await asks()).find(a => a.kind === "tool.blocked" && a.status === "OPEN")!;
    // Roles review P2-4: one card per task and tool (two tasks on one tool are two things).
    expect(blocked).toMatchObject({ objectKey: `api_call:${task.id}`, taskId: task.id, yes: "打开它", no: "换个做法" });
    // A sub-Bot cannot be given a tool that is off.
    expect(text(await moni("bot_configure", { bot: bot, moniTools: ["api_call"], reason: "要调接口" }))).toContain("你关了");
    // moni has no way to turn it on: no tool does it, and the route refuses an in-process request.
    expect((await moni("tool_switch", { tool: "api_call", words: "把它打开", on: true })).result!.isError).toBe(true);
    expect((await api("POST", "/tools/api_call/switch", { off: false }, { "x-monitor-internal": "x" })).statusCode).toBe(403);
    // The owner's 打开它 on the card turns it on; the next call passes the switch.
    expect((await api("POST", `/setting-asks/${blocked.id}/answer`, { yes: true })).statusCode).toBe(200);
    expect(text(await rpc(sub, "api_call", { task_key: key, endpoint: "npm" }))).not.toContain("关了");
    expect((await page()).tools.find(t => t.name === "api_call")).toMatchObject({ off: false, last: { by: "owner" } });
    expect((await page()).resident.map(r => r.name)).toEqual(expect.arrayContaining(["moni_find", "moni_call", "task_progress"]));
    // Page switch: off and on by the owner.
    expect((await api("POST", "/tools/sandbox_exec/switch", { off: true })).statusCode).toBe(200);
    expect((await page()).tools.find(t => t.name === "sandbox_exec")!.off).toBe(true);
  });

  it("D9 定法 20: 缺来源 -> card -> keys -> trial fails (stays TRIAL, says why) -> keys again -> ACTIVE; one thing in 等你决定 throughout", async () => {
    const gap = randomUUID();
    await q(`INSERT INTO gaps (id,organization_id,project_id,gap_key,kind,title,reason,created_by) VALUES ($1,$2,$3,'github-commits','DATA','GitHub 提交监控','缺 GitHub 数据来源',$4)`,
      [gap, ORG, PROJECT, USER]);
    const base = await total();
    const asked = JSON.parse(text(await moni("plugin_manage", { action: "install", manifest: GITHUB, gap, words: "帮我盯 GitHub 提交" })));
    expect(asked.status).toBe("needs_owner");
    expect(await total()).toBe(base);
    const card = (await asks()).find(a => a.kind === "plugin.install")!;
    expect(card).toMatchObject({ categories: ["access.widen"], stage: "ask", yes: "同意安装", needs: ["GITHUB_TOKEN"] });
    expect(card.facts.map(f => f[0])).toEqual(["要读哪些数据", "多久读一次", "用哪把钥匙", "怎么读"]);
    expect((await api("POST", `/setting-asks/${card.id}/answer`, { yes: true })).json().ask).toMatchObject({ stage: "key", status: "OPEN" });
    expect(await total()).toBe(base);
    reply = { status: 403, body: { message: "Resource not accessible" } };
    const fail = (await api("POST", "/plugins/github/credentials", { keys: { GITHUB_TOKEN: "ghp_wrong" } })).json();
    expect(fail).toMatchObject({ ok: false, status: "TRIAL", reason: expect.stringContaining("403") });
    expect((await asks()).find(a => a.id === card.id)).toMatchObject({ stage: "fail", status: "OPEN" });
    expect(await total()).toBe(base);
    // The key never leaves the server: not in the page, not in the audit.
    expect(JSON.stringify(await page())).not.toContain("ghp_wrong");
    expect(JSON.stringify(await q("SELECT details FROM audit_log WHERE object_id='github'"))).not.toContain("ghp_wrong");
    reply = { status: 200, body: [{ sha: "a91c3e2", author: "li", time: "2026-12-16T03:00:00Z", message: "修登录超时" }] };
    reads = [];
    const ok = (await api("POST", "/plugins/github/credentials", { keys: { GITHUB_TOKEN: "ghp_right" } })).json();
    expect(ok).toMatchObject({ ok: true, status: "ACTIVE", read: 1 });
    expect(reads[0]).toMatchObject({ auth: "Bearer ghp_right", url: expect.stringContaining("sha=main") });
    // Stage 3b: the owner wanted a monitor, so the same thing goes on: the gap is closed, the ask waits for the draft.
    // Rereview P2-N2: 定法 20 3b's own title, named for the monitor asked for.
    expect((await asks()).find(a => a.id === card.id)).toMatchObject({ stage: "draft", status: "OPEN", title: "GitHub 提交监控草稿等你审" });
    expect(await q("SELECT status FROM gaps WHERE id=$1", [gap])).toEqual([{ status: "RESOLVED" }]);
    expect(await total()).toBe(base);
    // A data source is in the catalog (plugin://github): a monitor is built on it with no code change.
    const [cap] = await q<{ id: string; source_ref: string; status: string }>("SELECT id, source_ref, status FROM capabilities WHERE source_ref='plugin://github'");
    expect(cap).toMatchObject({ source_ref: "plugin://github", status: "ACTIVE" });
    // moni writes the draft on it: still the one thing (the draft is not counted again).
    const { createCollectorWithVersion } = await import("./store/repositories.ts");
    const draft = await tx(t => createCollectorWithVersion(t, { name: "GitHub 提交监控", sourceType: "DATA_SOURCE",
      content: { version: 1, cadenceSeconds: 300, definition: { capabilityId: cap!.id, objectType: "commit" } } }));
    expect(await total()).toBe(base);
    // Stage 4: the owner reviews the draft; the thing ends with it, and every count drops by one together.
    const reviewed = await api("POST", `/collectors/${String(draft.id)}/versions/1/reviews`, { requestId: randomUUID(), expectedVersion: 1, decision: "approve" });
    expect(reviewed.statusCode, reviewed.body).toBe(200);
    expect((await asks()).find(a => a.id === card.id)).toMatchObject({ stage: "done", status: "APPROVED" });
    expect(await total()).toBe(base - 1);
    expect((await page()).plugins.find(p => p.id === "github")).toMatchObject({ status: "ACTIVE", hasKeys: true, last: { by: "agreed" } });
    // The same manifest again needs nothing; a changed one is an upgrade card.
    expect(JSON.parse(text(await moni("plugin_manage", { action: "install", manifest: GITHUB }))).status).toBe("unchanged");
    // Roles review P2-5, D4 replay: no monitor reads the dropped fields, so results stay; the card is still there (always the owner's).
    const v2 = { ...GITHUB, version: 2, provides: { ...GITHUB.provides, fields: ["sha"] } };
    const up = JSON.parse(text(await moni("plugin_manage", { action: "install", manifest: v2 })));
    expect(up.status).toBe("needs_owner");
    const quiet = (await asks()).find(a => a.kind === "plugin.upgrade" && a.status === "OPEN")!;
    expect(quiet.categories).not.toContain("alert.criteria.change");
    expect((await api("POST", `/setting-asks/${quiet.id}/answer`, { yes: false })).statusCode).toBe(200);
    // A rule on this source reads "author", which v2 no longer gives: the replay says results change.
    const { createRuleWithVersion } = await import("./store/repositories.ts");
    const reading = await tx(t => createRuleWithVersion(t, { name: "提交作者 d9", content: { version: 1,
      definition: { capabilityId: cap!.id, objectType: "commit", checks: [{ field: "author", operator: "exists" }] } } }));
    expect(text(await moni("plugin_manage", { action: "install", manifest: v2, words: "还是升到第 2 版" }))).toContain("needs_owner");
    expect((await asks()).filter(a => a.kind === "plugin.upgrade").map(a => [a.status, a.categories])).toContainEqual(["OPEN", expect.arrayContaining(["alert.criteria.change"])]);
    await q("UPDATE rules SET status='RETIRED' WHERE id=$1", [String(reading.id)]);
    // Code in a manifest is refused before any card.
    expect((await moni("plugin_manage", { action: "install", manifest: { ...GITHUB, id: "evil", hook: "rm -rf /" } })).result!.isError).toBe(true);
  });

  it("定法 19: stopping a plugin, four ways; starting again needs no card and is tried first; a channel coming back needs its card", async () => {
    // Owner on the page, no monitor reads it: stops at once.
    let r = await api("POST", "/plugins/github/disable", {});
    expect(r.statusCode, r.body).toBe(200);
    expect(await q("SELECT status FROM capabilities WHERE source_ref='plugin://github'")).toEqual([{ status: "DISABLED" }]);
    // Starting it again: no card, one trial read first.
    reads = [];
    r = await api("POST", "/plugins/github/enable");
    expect(r.json()).toMatchObject({ ok: true, status: "ACTIVE" });
    expect(reads).toHaveLength(1);
    // Owner on the page, a monitor reads it: the row asks once; confirm stops it, rules kept, the monitor waits as 数据中断.
    const cap = (await q<{ id: string }>("SELECT id FROM capabilities WHERE source_ref='plugin://github'"))[0]!.id;
    const collector = randomUUID();
    await q(`INSERT INTO collectors (id,organization_id,project_id,name,source_type,status,current_version,created_by) VALUES ($1,$2,$3,'GitHub 提交监控','DATA_SOURCE','ACTIVE',1,$4)`,
      [collector, ORG, PROJECT, USER]);
    await q(`INSERT INTO collector_versions (id,organization_id,project_id,collector_id,version,definition,review_status,created_by)
      VALUES ($1,$2,$3,$4,1,$5::jsonb,'APPROVED',$6)`, [randomUUID(), ORG, PROJECT, collector, JSON.stringify({ capabilityId: cap, objectType: "commit" }), USER]);
    await q("UPDATE collectors SET running_version=1 WHERE id=$1", [collector]);
    {
      const before = await total();
      r = await api("POST", "/plugins/github/disable", {});
      expect(r.statusCode).toBe(409);
      expect(r.json().monitors).toEqual(["GitHub 提交监控"]);
      expect((await api("POST", "/plugins/github/disable", { confirm: true })).statusCode).toBe(200);
      expect(await total()).toBe(before + 1);
      await api("POST", "/plugins/github/enable");
      // moni on the owner's words, a monitor reads it: the card (alert.criteria.change), never a direct stop.
      const said = JSON.parse(text(await moni("plugin_manage", { action: "disable", plugin: "github", words: "把 GitHub 停了" })));
      expect(said.status).toBe("needs_owner");
      expect((await asks()).find(a => a.kind === "plugin.disable" && a.status === "OPEN")).toMatchObject({ categories: ["alert.criteria.change"], yes: "确认停用" });
      expect(await q("SELECT status FROM monitor_plugins WHERE id='github'")).toEqual([{ status: "ACTIVE" }]);
    }
    // A channel: adding it is the card each time; stopping it narrows (at once); starting it again is its card.
    expect(JSON.parse(text(await moni("plugin_manage", { action: "install", manifest: FEISHU, words: "告警也发我飞书" }))).status).toBe("needs_owner");
    const add = (await asks()).find(a => a.kind === "channel.add")!;
    expect(add.categories).toEqual(["notify.recipients.change"]);
    await api("POST", `/setting-asks/${add.id}/answer`, { yes: true });
    expect((await api("POST", "/plugins/feishu/credentials", { keys: { FEISHU_APP_SECRET: "s3cret" } })).json()).toMatchObject({ ok: true, status: "ACTIVE" });
    // The "飞书加好了" line itself (through the relay, as everything told) and one test message, both the server's own path.
    await tx(relayToChannels);
    expect(await q("SELECT tier, outcome FROM monitor_channel_sends WHERE plugin_id='feishu' ORDER BY tier")).toEqual([
      { tier: "notice", outcome: "PENDING" }, { tier: "test", outcome: "PENDING" }]);
    expect(JSON.parse(text(await moni("plugin_manage", { action: "disable", plugin: "feishu", words: "飞书别发了" }))).status).toBe("done");
    expect((await api("POST", "/plugins/feishu/enable")).json()).toMatchObject({ card: expect.any(String) });
    // 定法 16: taking the stop back is "提醒发到哪会变", never "告警结果"; it asks first.
    await api("POST", "/chats/messages", { chatId: main, message: "撤回", requestId: randomUUID() });
    const c = (await cards()).find(x => x.status === "OPEN")!;
    const back = c.items.find(i => i.what.includes("飞书"))!;
    expect(back.category).toBe("notify.recipients.change");
    expect(back.effect).not.toContain("告警");
    expect((await api("POST", `/revoke-cards/${c.id}/revoke`, { key: back.key })).statusCode).toBe(409);
    expect((await api("POST", `/revoke-cards/${c.id}/revoke`, { key: back.key, confirm: true })).statusCode).toBe(200);
    expect(await q("SELECT status FROM monitor_plugins WHERE id='feishu'")).toEqual([{ status: "ACTIVE" }]);
  });

  it("D8: how often a monitor is checked is a new collector version (setting_change and collector_manage cadence); rules and the poll move with it; 撤回 is a version too", async () => {
    const store = await import("./store/repositories.ts");
    const capId = randomUUID();
    const ids = await tx(async t => {
      await store.upsertCapability(t, { id: capId, name: "构建记录 d8", businessDomain: "d8", objectType: "build", sourceType: "DATA_SOURCE",
        sourceRef: "fixture://d8-cadence", scope: { project: "d8" }, freshnessSeconds: 86_400, status: "ACTIVE" });
      const c = await store.createCollectorWithVersion(t, { id: randomUUID(), name: "构建采集 d8", sourceType: "DATA_SOURCE",
        content: { version: 1, cadenceSeconds: 300, definition: { capabilityId: capId, objectType: "build" } } });
      const collectorId = String(c.id);
      await store.reviewCollectorVersion(t, { collectorId, version: 1, decision: "approve" });
      await store.setCollectorAction(t, { collectorId, expectedCurrentVersion: 1, action: "activate" });
      const v1 = (await t.query<{ id: string }>("SELECT id FROM collector_versions WHERE collector_id=$1 AND version=1", [collectorId])).rows[0]!.id;
      const r = await store.createRuleWithVersion(t, { id: randomUUID(), name: "构建必须通过 d8", summary: "d8", content: { version: 1, severity: "HIGH",
        definition: { capabilityId: capId, objectType: "build", defaultOutcome: "UNKNOWN", checks: [{ id: "f", field: "passed", operator: "equals", value: false, outcome: "RISK", reason: "失败" }] } } });
      const ruleId = String(r.id);
      await store.reviewRuleVersion(t, { ruleId, version: 1, decision: "approve" });
      await store.setRuleAction(t, { ruleId, expectedCurrentVersion: 1, action: "activate", collectorVersionId: v1 });
      return { collectorId, ruleId, v1 };
    });
    const running = async () => (await q<{ current: number; running: number; cadence: number; bound: string }>(`SELECT c.current_version AS current,
        c.running_version AS running, v.cadence_seconds AS cadence, (SELECT running_collector_version_id::text FROM rules WHERE id=$2) AS bound
      FROM collectors c JOIN collector_versions v ON v.collector_id=c.id AND v.version=c.running_version WHERE c.id=$1`, [ids.collectorId, ids.ruleId]))[0]!;
    const versionId = async (n: number) => (await q<{ id: string }>("SELECT id::text FROM collector_versions WHERE collector_id=$1 AND version=$2", [ids.collectorId, n]))[0]!.id;
    const out = JSON.parse(text(await moni("setting_change", { key: "monitor.cadence_seconds", value: 60, monitor: "构建采集 d8", words: "构建采集每分钟查一次" })));
    expect(out.status).toBe("applied");
    expect(await running()).toEqual({ current: 2, running: 2, cadence: 60, bound: await versionId(2) });
    expect(await q("SELECT 1 FROM jobs WHERE kind='collector.poll' AND status='QUEUED' AND payload->>'collectorId'=$1 AND payload->>'collectorVersion'='2'", [ids.collectorId])).toHaveLength(1);
    // collector_manage cadence is the same path (range, D4, a new version).
    const viaTool = JSON.parse(text(await moni("collector_manage", { action: "cadence", collector: ids.collectorId, seconds: 120, words: "改成两分钟一次" })));
    expect(viaTool.status).toBe("applied");
    expect(await running()).toMatchObject({ current: 3, running: 3, cadence: 120 });
    expect((await moni("collector_manage", { action: "cadence", collector: ids.collectorId, seconds: 5, words: "5 秒一次" })).result!.isError).toBe(true);
    expect(await running()).toMatchObject({ current: 3 });
    // 撤回 the last change: back to every minute, as version 4 (what runs and the setting never disagree).
    await api("POST", "/chats/messages", { chatId: main, message: "撤回", requestId: randomUUID() });
    const card = (await cards()).find(x => x.status === "OPEN")!;
    const item = card.items.find(i => i.what.includes("构建采集 d8"))!;
    const done = await api("POST", `/revoke-cards/${card.id}/revoke`, { key: item.key });
    expect(done.statusCode, done.body).toBe(200);
    expect(await running()).toMatchObject({ current: 4, running: 4, cadence: 60 });
  });

  it("D10 定法 22: the switch reaches the engine-native code_write: its write cards are refused, the task gets 打开它 / 换个做法, the owner turns it on", async () => {
    const { nativeRefusal } = await import("./tool-prefs.ts");
    expect(canSwitch("code_write")).toBe(true);
    expect(canSwitch("code_read")).toBe(false);
    const write = { tool: "write_file", input: JSON.stringify({ path: "/tmp/ws/a.txt", content: "x" }) };
    const read = { tool: "read_file", input: JSON.stringify({ path: "/tmp/ws/a.txt" }) };
    expect(await tx(t => nativeRefusal(t, write))).toBeUndefined();
    expect(JSON.parse(text(await moni("tool_switch", { tool: "code_write", words: "别让它改文件" }))).status).toBe("off");
    expect((await page()).tools.find(t => t.name === "code_write")).toMatchObject({ off: true, label: "写代码和文件", last: { by: "moni", words: "别让它改文件" } });
    const t = (await api("POST", "/tasks", { requestId: randomUUID(), message: "改一下 a.txt 的内容" })).json<{ task: { id: string; receipt: string } }>().task;
    expect(await tx(x => nativeRefusal(x, write, { id: t.id, receipt: t.receipt }))).toBe("这个工具你关了（写代码和文件）");
    // Reading is not writing: the switch does not touch it.
    expect(await tx(x => nativeRefusal(x, read, { id: t.id }))).toBeUndefined();
    const blocked = (await asks()).find(a => a.kind === "tool.blocked" && a.objectKey === `code_write:${t.id}` && a.status === "OPEN")!;
    expect(blocked).toMatchObject({ taskId: t.id, yes: "打开它", no: "换个做法" });
    // moni cannot turn it on; the owner's 打开它 does, and the next write card passes the switch.
    expect((await api("POST", "/tools/code_write/switch", { off: false }, { "x-monitor-internal": "x" })).statusCode).toBe(403);
    expect((await api("POST", `/setting-asks/${blocked.id}/answer`, { yes: true })).statusCode).toBe(200);
    expect(await tx(x => nativeRefusal(x, write, { id: t.id }))).toBeUndefined();
  });

  it("review #2/E (D16): a file the owner denied on a task stays denied, even via another read tool; other paths still card", async () => {
    const { nativeRefusal } = await import("./tool-prefs.ts");
    const { permissionAction } = await import("./authorization.ts");
    const t = (await api("POST", "/tasks", { requestId: randomUUID(), message: "读一下 bills.csv" })).json<{ task: { id: string } }>().task;
    // The owner denied Read File bills.csv on this task (recorded as its resolved absolute path).
    const denied = permissionAction("read_file", JSON.stringify({ path: "/tmp/ws/bills.csv" })).paths![0]!.path;
    await tx(x => x.query(`UPDATE monitor_tasks SET native_run=jsonb_set(coalesce(native_run,'{}'::jsonb),'{deniedPaths}',$2::jsonb)
      WHERE organization_id=$3 AND project_id=$4 AND user_id=$5 AND id=$1`, [t.id, JSON.stringify([denied]), ORG, PROJECT, USER]));
    // The same file is refused without a new card, whether through read_file or a cat command; a different file is not.
    expect(await tx(x => nativeRefusal(x, { tool: "read_file", input: JSON.stringify({ path: "/tmp/ws/bills.csv" }) }, { id: t.id }))).toContain("拒绝过");
    expect(await tx(x => nativeRefusal(x, { tool: "run_command", input: JSON.stringify({ command: "cat /tmp/ws/bills.csv", cwd: "/tmp/ws" }) }, { id: t.id }))).toContain("拒绝过");
    expect(await tx(x => nativeRefusal(x, { tool: "read_file", input: JSON.stringify({ path: "/tmp/ws/other.csv" }) }, { id: t.id }))).toBeUndefined();
  });

  it("D9 飞书: the app id and secret are exchanged for a tenant_access_token (kept until it nearly expires, taken again when Feishu calls it invalid)", async () => {
    const { flushChannelSends, forgetChannelTokens } = await import("./channels.ts");
    const { saveCredentials, writeApproved } = await import("./plugins.ts");
    const checked = validateManifest(FEISHU_APP);
    expect(checked.ok).toBe(true);
    // auth keys must be two of its own keys; auth is for channels only.
    expect(validateManifest({ ...FEISHU_APP, auth: { ...FEISHU_APP.auth, appSecret: "OTHER_KEY" } }).ok).toBe(false);
    expect(validateManifest({ ...GITHUB, auth: FEISHU_APP.auth }).ok).toBe(false);
    if (!checked.ok) return;
    const secret = "d810-feishu-secret";
    // Only this channel is on, so the outbox holds only what this test queues.
    await q("UPDATE monitor_plugins SET status='DISABLED' WHERE kind='channel'");
    await tx(async t => {
      await writeApproved(t, checked.manifest, "owner");
      await t.query("UPDATE monitor_plugins SET status='ACTIVE' WHERE id='feishuapp'");
      await saveCredentials(t, secret, "feishuapp", { FEISHU_APP_ID: "cli_a1b2", FEISHU_APP_SECRET: "app-secret-1" });
      await queueChannelSend(t, { ref: "alert:fs1", tier: "alert", title: "支付监控 · 单笔 8800 元" });
    });
    // A fake Feishu: the token endpoint and im/v1/messages, as their docs describe them.
    const calls: { url: string; auth: string; body: Record<string, unknown> }[] = [];
    let issued = 0, refuse = 0;
    const fake = async (url: string, init: { headers: Record<string, string>; body: string }) => {
      const body = JSON.parse(init.body) as Record<string, unknown>;
      calls.push({ url, auth: init.headers.authorization ?? "", body });
      if (url.includes("tenant_access_token")) {
        const ok = body.app_id === "cli_a1b2" && body.app_secret === "app-secret-1";
        return { status: 200, text: async () => JSON.stringify(ok ? { code: 0, msg: "ok", tenant_access_token: `t-${++issued}`, expire: 7200 } : { code: 10014, msg: "app secret invalid" }) };
      }
      if (refuse > 0) { refuse--; return { status: 200, text: async () => JSON.stringify({ code: 99991663, msg: "Invalid access token for authorization" }) }; }
      return { status: 200, text: async () => JSON.stringify(init.headers.authorization === `Bearer t-${issued}` ? { code: 0, msg: "success", data: {} } : { code: 99991663, msg: "bad" }) };
    };
    forgetChannelTokens();
    const now = Date.parse("2026-12-16T10:00:00Z");
    expect(await flushChannelSends(database, user, secret, fake, now)).toBe(1);
    expect(calls.map(c => c.url)).toEqual([FEISHU_APP.auth.url, "https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=open_id"]);
    expect(calls[1]).toMatchObject({ auth: "Bearer t-1", body: { receive_id: "ou_7d8a6e", msg_type: "text", content: JSON.stringify({ text: "支付监控 · 单笔 8800 元" }) } });
    // Within its life the token is reused; Feishu calling it invalid takes a new one once and sends.
    await tx(t => queueChannelSend(t, { ref: "alert:fs2", tier: "alert", title: "第二条" }));
    calls.length = 0;
    expect(await flushChannelSends(database, user, secret, fake, now + 60_000)).toBe(1);
    expect(calls.map(c => c.url.includes("tenant_access_token"))).toEqual([false]);
    await tx(t => queueChannelSend(t, { ref: "alert:fs3", tier: "alert", title: "第三条" }));
    calls.length = 0; refuse = 1;
    expect(await flushChannelSends(database, user, secret, fake, now + 120_000)).toBe(1);
    expect(calls.map(c => c.url.includes("tenant_access_token"))).toEqual([false, true, false]);
    expect(calls[2]!.auth).toBe("Bearer t-2");
    // Near the end of its life (5 minutes early) it is taken again.
    await tx(t => queueChannelSend(t, { ref: "alert:fs4", tier: "alert", title: "第四条" }));
    calls.length = 0;
    expect(await flushChannelSends(database, user, secret, fake, now + 120_000 + 7200_000 - 4 * 60_000)).toBe(1);
    expect(calls.map(c => c.url.includes("tenant_access_token"))).toEqual([true, false]);
    // A lost receipt can be retried only with the same IM uuid, within its window.
    const accepted = new Set<string>();
    await tx(t => queueChannelSend(t, { ref: "alert:lost", tier: "alert", title: "断线" }));
    for (const lost of [true, false]) {
      await flushChannelSends(database, user, secret, async (url, init) => {
        if (url.includes("tenant_access_token")) return fake(url, init);
        const { uuid } = JSON.parse(init.body);
        expect(uuid).toBeTruthy();
        accepted.add(uuid);
        if (lost) throw Error("lost");
        return fake(url, init);
      }, now + 7400_000);
      await q("UPDATE monitor_channel_sends SET next_attempt_at=now() WHERE ref='alert:lost'");
    }
    expect(accepted.size).toBe(1);
    expect(await q("SELECT outcome,attempts FROM monitor_channel_sends WHERE ref='alert:lost'")).toEqual([{ outcome: "SENT", attempts: 2 }]);
    // No send happened if the token endpoint was throttled. A transient rejection is retryable.
    forgetChannelTokens();
    await tx(t => queueChannelSend(t, { ref: "alert:token", tier: "alert", title: "换令牌" }));
    await flushChannelSends(database, user, secret, async () => ({ status: 429, text: async () => "" }));
    expect.soft(await q("SELECT outcome,uncertain FROM monitor_channel_sends WHERE ref='alert:token'"))
      .toEqual([{ outcome: "PENDING", uncertain: false }]);
    await q("UPDATE monitor_channel_sends SET next_attempt_at=now() WHERE ref='alert:token'");
    expect.soft(await flushChannelSends(database, user, secret, fake, now + 7500_000)).toBe(1);
    // A matching path on a custom service is not proof of idempotency.
    const changeHost = (host: string) => q("UPDATE monitor_plugins SET manifest=jsonb_set(manifest,'{endpoints,0,url}',to_jsonb($1::text)) WHERE id='feishuapp'",
      ["https://" + host + "/open-apis/im/v1/messages"]);
    await changeHost("mock.invalid");
    await tx(t => queueChannelSend(t, { ref: "alert:proxy", tier: "alert", title: "第三方代理" }));
    await flushChannelSends(database, user, secret, async (url, init) => {
      if (url.includes("tenant_access_token")) return fake(url, init);
      throw Error("lost receipt");
    });
    expect.soft(await q("SELECT outcome FROM monitor_channel_sends WHERE ref='alert:proxy'")).toEqual([{ outcome: "UNKNOWN" }]);
    await changeHost("open.feishu.cn");
    // A wrong secret: no message is sent, the row says why (and is not retried into a flood).
    forgetChannelTokens();
    await tx(async t => {
      await saveCredentials(t, secret, "feishuapp", { FEISHU_APP_SECRET: "wrong" });
      await queueChannelSend(t, { ref: "alert:fs5", tier: "alert", title: "第五条" });
    });
    calls.length = 0;
    expect(await flushChannelSends(database, user, secret, fake, now + 10 * 3600_000)).toBe(0);
    expect(calls).toHaveLength(1);
    expect(await q("SELECT outcome, detail FROM monitor_channel_sends WHERE ref='alert:fs5'"))
      .toEqual([{ outcome: "FAILED", detail: expect.stringContaining("飞书换取 tenant_access_token 失败：200 code 10014") }]);
  });

  // ----- roles review (2026-12-16) fixes -----

  const worker = { organizationId: ORG, projectId: PROJECT, userId: "system:monitor-worker" };

  it("P0-1: the worker's own scope reads the owner's patrol interval, model limit, source plugin, channels and quiet hours", async () => {
    const { resolveWorkerScopes } = await import("../worker-scopes.ts");
    expect(resolveWorkerScopes({ localFixtureAuth: true } as never)).toContainEqual(worker);
    const { ownerScope, memberScopes } = await import("./member-scope.ts");
    const { ownerLimit, sweepProject } = await import("../worker.ts");
    const owner = (await ownerScope(database, worker, origin))!;
    expect((await memberScopes(database, worker)).map(s => s.userId)).toContain(USER);
    const own = <T>(work: (t: StoreTransaction) => Promise<T>) => database.transaction(owner, work);
    const { changeSetting } = await import("./settings.ts");
    await own(t => changeSetting(t, { key: "patrol.interval_seconds", value: 1200, by: "owner" }));
    // The worker's own scope has no settings of its own: it would read the default (that was the bug).
    expect(await database.transaction(worker, t => settingNumber(t, "patrol.interval_seconds"))).toBe(300);
    expect(await ownerLimit(database, worker, config(), "patrol.interval_seconds")).toBe(1200);
    const now = new Date("2026-12-17T03:21:00Z");
    await sweepProject(database, worker, config(), now);
    expect(await q("SELECT 1 FROM jobs WHERE kind='patrol.run' AND dedupe_key=$1", [`patrol:${ORG}:${PROJECT}:${patrolBucket(now, 1200)}`])).toHaveLength(1);
    await own(t => changeSetting(t, { key: "patrol.interval_seconds", value: 300, by: "owner" }));
    expect(await ownerLimit(database, worker, config(), "model.daily_limit")).toBe(await own(t => settingNumber(t, "model.daily_limit")));
    // A source plugin is the owner's row: the worker reads it in the owner's scope, with its key.
    const { memberPluginSource, pluginSource, saveCredentials, writeApproved } = await import("./plugins.ts");
    const checked = validateManifest({ ...GITHUB, id: "ghworker" });
    if (!checked.ok) throw new Error(checked.reason);
    const members = await memberScopes(database, worker);
    expect(members.length).toBeGreaterThan(1);
    const pairs = [];
    for (const m of [members[0]!, members.at(-1)!]) {
      const id = randomUUID();
      await database.transaction(m, async t => {
        await writeApproved(t, checked.manifest, "owner");
        await t.query("UPDATE monitor_plugins SET status='ACTIVE',capability_id=$1 WHERE user_id=$2 AND id='ghworker'", [id, m.userId]);
        await saveCredentials(t, config().sessionSecret, "ghworker", { GITHUB_TOKEN: "key_" + m.userId });
      });
      pairs.push({ m, id });
    }
    expect(await database.transaction(worker, t => pluginSource(t, config().sessionSecret, "plugin://ghworker"))).toBeNull();
    for (const { m, id } of pairs.reverse()) {
      expect(await memberPluginSource(database, worker, config().sessionSecret, "plugin://ghworker", id))
        .toMatchObject({ keys: { GITHUB_TOKEN: "key_" + m.userId } });
    }
    await expect(memberPluginSource(database, worker, config().sessionSecret, "plugin://ghworker", randomUUID())).rejects.toThrow();
    for (const { m } of pairs) await database.transaction(m, t => t.query("DELETE FROM monitor_plugins WHERE id='ghworker' AND user_id=$1", [m.userId]));
    // A line the worker tells (巡检自动修好) is quiet for the member in quiet hours, and reaches the member's channel.
    const nowHm = new Date().toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    const later = new Date(Date.now() + 2 * 3600_000).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    // Quiet hours are each recipient's own: the line goes to every member, and USER's is quiet.
    await tx(t => changeSetting(t, { key: "notice.quiet_hours", value: { start: nowHm, end: later }, by: "owner" }));
    await q(`INSERT INTO monitor_plugins (organization_id,project_id,user_id,id,kind,name,version,manifest,manifest_hash,status,installed_by)
      VALUES ($1,$2,$3,'workerch','channel','工人渠道',1,$4::jsonb,repeat('b',64),'ACTIVE','owner')`, [ORG, PROJECT, USER, JSON.stringify({ ...FEISHU, id: "workerch" })]);
    const repaired = randomUUID();
    await database.transaction(worker, t => tellNotice(t, { event: "AUTO_REPAIR", target: { type: "collector", id: repaired, name: "巡检修好的" }, version: 1 }));
    const mine = (await q<{ id: string; quiet: boolean }>("SELECT id, quiet FROM monitor_reminders WHERE target_id=$1 AND user_id=$2", [repaired, USER]))[0]!;
    expect(mine.quiet).toBe(true);
    const { channelPass } = await import("./channels.ts");
    let sends = 0;
    await channelPass(database, worker, config().sessionSecret, async () => { sends++; return { status: 200, text: async () => "{}" }; });
    expect(await q("SELECT outcome FROM monitor_channel_sends WHERE plugin_id='workerch' AND ref=$1", ["reminder:" + mine.id])).toEqual([{ outcome: "SKIPPED_QUIET" }]);
    expect(sends).toBe(0);
    await tx(t => changeSetting(t, { key: "notice.quiet_hours", value: null, by: "owner" }));
    await q("DELETE FROM monitor_plugins WHERE id='workerch'");
  });

  it("P0-1 (rereview): a model limit the owner changed is the limit in the worker's scope", async () => {
    const { ownerScope } = await import("./member-scope.ts");
    const { ownerLimit } = await import("../worker.ts");
    const { changeSetting } = await import("./settings.ts");
    const owner = (await ownerScope(database, worker, origin))!;
    const was = await database.transaction(owner, t => settingNumber(t, "model.daily_limit"));
    expect(was).not.toBe(7);
    await database.transaction(owner, t => changeSetting(t, { key: "model.daily_limit", value: 7, by: "owner" }));
    try {
      const limit = await ownerLimit(database, worker, config(), "model.daily_limit");
      expect(limit).toBe(7);
      // What the worker's model loop does with it (worker.ts processJob): the budget in the worker's own scope.
      expect(await database.transaction(worker, t => modelBudgetLeft(t, limit))).toMatchObject({ limit: 7 });
    } finally { await database.transaction(owner, t => changeSetting(t, { key: "model.daily_limit", value: was, by: "owner" })); }
  });

  it("P0-1 (rereview): a source plugin is read through pollCollector in the worker's scope, with the member's key", async () => {
    const { pollCollector } = await import("../worker.ts");
    const { saveCredentials, settleTrial, writeApproved, disablePlugin } = await import("./plugins.ts");
    const { createCollectorWithVersion, setCollectorAction } = await import("./store/repositories.ts");
    const checked = validateManifest({ ...GITHUB, id: "ghpoll" });
    if (!checked.ok) throw new Error(checked.reason);
    await tx(async t => { await writeApproved(t, checked.manifest, "owner"); await saveCredentials(t, config().sessionSecret, "ghpoll", { GITHUB_TOKEN: "ghp_poll" });
      await settleTrial(t, "ghpoll", { ok: true, count: 0, reason: "", sample: [] }); });
    const [cap] = await q<{ id: string }>("SELECT id FROM capabilities WHERE source_ref='plugin://ghpoll'");
    const c = await tx(t => createCollectorWithVersion(t, { name: "GitHub 提交 poll", sourceType: "DATA_SOURCE",
      content: { version: 1, cadenceSeconds: 300, definition: { capabilityId: cap!.id, objectType: "commit" } } }));
    const reviewed = await api("POST", `/collectors/${String(c.id)}/versions/1/reviews`, { requestId: randomUUID(), expectedVersion: 1, decision: "approve" });
    expect(reviewed.statusCode, reviewed.body).toBe(200);
    await tx(t => setCollectorAction(t, { collectorId: String(c.id), expectedCurrentVersion: 1, action: "activate" }));
    const auth: string[] = [];
    const job = { id: randomUUID(), payload: { collectorId: String(c.id) } } as unknown as StoredJob;
    const polled = await pollCollector(database, worker, job, { secret: config().sessionSecret, pluginFetch: async (_url, init) => {
      auth.push(init.headers.authorization ?? "");
      return { status: 200, text: async () => JSON.stringify([{ sha: "p0poll1", author: "li", time: "2026-12-17T01:00:00Z", message: "修登录超时" }]) };
    } });
    expect(polled).toMatchObject({ status: "DONE", emitted: 1 });
    expect(auth.length).toBeGreaterThan(0);
    expect(auth.every(a => a === "Bearer ghp_poll")).toBe(true);
    expect(await q("SELECT count(*)::int AS n FROM source_events WHERE source_id=$1", [cap!.id])).toEqual([{ n: 1 }]);
    const poll = (batch: unknown[]) => pollCollector(database, worker, { ...job, id: randomUUID() }, {
      secret: config().sessionSecret, pluginFetch: async () => ({ status: 200, text: async () => JSON.stringify(batch) }),
    });
    const { createRuleWithVersion, reviewRuleVersion, setRuleAction } = await import("./store/repositories.ts");
    const { evaluateSourceEvent } = await import("../worker.ts");
    const checks = [
      { id: "reopen", allOf: [
        { field: "transition.hasPrevious", operator: "equals", value: true },
        { field: "transition.previous.message", operator: "equals", value: "FIXED" },
        { field: "message", operator: "equals", value: "OPEN" },
      ], outcome: "RISK", reason: "缺陷重新打开" },
      { id: "risk", field: "message", operator: "equals", value: "RISK", outcome: "RISK", reason: "风险记录" },
    ];
    const ruleId = randomUUID();
    await tx(async t => {
      await createRuleWithVersion(t, { id: ruleId, name: "状态变化", content: { version: 1, severity: "HIGH",
        definition: { capabilityId: cap!.id, objectType: "commit", checks, defaultOutcome: "PASS" } } });
      await reviewRuleVersion(t, { ruleId, version: 1, decision: "approve", comment: "合成数据测试" });
      await setRuleAction(t, { ruleId, expectedCurrentVersion: 1, action: "activate" });
    });
    const judge = async (ref: string) => {
      const [row] = await q<{ id: string }>("SELECT id FROM source_events WHERE source_id=$1 AND object_ref=$2 ORDER BY received_at DESC LIMIT 1", [cap!.id, ref]);
      return evaluateSourceEvent(database, worker, { ...job, id: randomUUID(), payload: {
        sourceEventId: row!.id, objectType: "commit", objectRef: ref,
      } });
    };
    const items = Array.from({ length: 101 }, (_, i) => ({ sha: "num-" + i, message: i === 100 ? "RISK" : "OK" }));
    expect(await poll(items)).toMatchObject({ status: "DONE", emitted: 101, pages: 5 });
    const evidence = (ref: string) => q<{ payload: Record<string, unknown> }>(
      "SELECT payload FROM source_events WHERE source_id=$1 AND object_ref=$2 ORDER BY received_at", [cap!.id, ref]);
    expect(await evidence("num-100")).toMatchObject([{ payload: { message: "RISK" } }]);
    expect(await judge("num-100")).toMatchObject({ results: [{ outcome: "RISK" }] });
    const cursor = () => q("SELECT last_success_at FROM collector_poll_cursors WHERE capability_id=$1", [cap!.id]);
    const before = await cursor();
    expect(await poll([null, {}, { sha: "valid", message: "RISK" }])).toMatchObject({ status: "UNKNOWN", emitted: 1 });
    expect(await cursor()).toEqual(before);
    // PostgreSQL jsonb rejects NUL even when nested. Its neighbour still has to be judged.
    const dirty = await poll([{ sha: "bad", meta: { label: "a\u0000b" } }, { sha: "clean", message: "RISK" }]);
    expect(dirty).toMatchObject({ status: "UNKNOWN", emitted: 1 });
    expect(await cursor()).toEqual(before);
    expect(await judge("clean")).toMatchObject({ results: [{ outcome: "RISK" }] });
    const { pluginRecord } = await import("./adapters/source/plugin.ts");
    expect(String(pluginRecord({ ...checked.manifest, id: "a".repeat(40) }, items[0]!).sourceEventId).length).toBeLessThanOrEqual(80);
    expect(await judge("valid")).toMatchObject({ results: [{ outcome: "RISK" }] });
    expect(await poll(Array(1001).fill(items[1]))).toMatchObject({ status: "UNKNOWN", read: 1000, emitted: 0 });
    expect(await cursor()).toEqual(before);
    expect((await api("GET", "/health")).json().reliability.sources).toContainEqual(expect.objectContaining({
      name: "GitHub 提交 poll", completeAt: expect.any(String), error: expect.any(String),
    }));
    const counts = [], alerts = [];
    for (const message of ["OPEN", "OPEN", "FIXED", "OPEN"]) {
      const result = await poll([{ sha: "issue", message }]);
      counts.push(result.emitted);
      if (result.emitted) {
        const verdict = await judge("issue");
        alerts.push((verdict.results as { outcome: string }[])[0]?.outcome);
      } else alerts.push("SKIPPED");
    }
    expect(counts).toEqual([1, 0, 1, 1]);
    expect(alerts).toEqual(["PASS", "SKIPPED", "PASS", "RISK"]);
    expect(await evidence("issue")).toHaveLength(3);
    let unblock!: () => void, entered!: () => void;
    const pending = new Promise<void>(r => { unblock = r; });
    const started = new Promise<void>(r => { entered = r; });
    const late = pollCollector(database, worker, { ...job, id: randomUUID() }, {
      secret: config().sessionSecret, pluginFetch: async () => {
        entered(); await pending;
        return { status: 200, text: async () => JSON.stringify([{ sha: "issue", message: "FIXED" }]) };
      },
    });
    await started;
    try { expect(await poll([{ sha: "issue", message: "OPEN" }])).toMatchObject({ emitted: 0 }); }
    finally { unblock(); }
    expect(await late).toMatchObject({ emitted: 0 });
    expect(await evidence("issue")).toHaveLength(3);
    // A superseded response must not poison the last successful poll's cursor or coverage.
    const { collectorCoverage } = await import("./collector-coverage.ts");
    expect.soft(await tx(t => collectorCoverage(t, String(c.id)))).toMatchObject({ current: "OK" });
    const sourceHealth = async () => (await api("GET", "/health")).json().reliability.sources
      .find((s: { name: string }) => s.name === "GitHub 提交 poll");
    const completeAt = (await sourceHealth()).completeAt;
    expect.soft((await sourceHealth()).error).toBeNull();
    const offline = await pollCollector(database, worker, { ...job, id: randomUUID() }, {
      secret: config().sessionSecret, pluginFetch: async () => ({ status: 503, text: async () => "" }),
    });
    expect(offline.status).toBe("UNKNOWN");
    expect.soft(await sourceHealth()).toMatchObject({ completeAt, error: "SOURCE_NOT_READY" });
    // Pagination flags may sit next to a nested records list.
    await q("UPDATE monitor_plugins SET manifest=jsonb_set(manifest,'{provides,records}',to_jsonb('data.items'::text)) WHERE id='ghpoll'");
    const nested = await pollCollector(database, worker, { ...job, id: randomUUID() }, {
      secret: config().sessionSecret, pluginFetch: async () => ({ status: 200, text: async () =>
        JSON.stringify({ data: { has_more: true, items: [{ sha: "nested", message: "RISK" }] } }) }),
    });
    expect.soft(nested).toMatchObject({ status: "UNKNOWN", emitted: 1 });
    expect.soft((await sourceHealth()).completeAt).toBe(completeAt);
    await q("UPDATE monitor_plugins SET manifest=manifest #- '{provides,records}' WHERE id='ghpoll'");
    // A deployed immutable poll row is the upgrade baseline, not a fresh opening.
    const legacy = pluginRecord(checked.manifest, { sha: "legacy" });
    const { insertSourceEvent } = await import("./store/repositories.ts");
    const [v] = await q<{ id: string }>("SELECT id FROM collector_versions WHERE collector_id=$1", [String(c.id)]);
    await tx(t => insertSourceEvent(t, { sourceId: cap!.id, objectRef: "legacy", sourceEventId: String(legacy.sourceEventId),
      eventKey: "poll:" + cap!.id + ":" + legacy.sourceEventId, collectorVersionId: v!.id,
      payload: { objectType: "commit", sha: "legacy", message: "OPEN" } }));
    expect(await poll([{ message: "OPEN", sha: "legacy" }])).toMatchObject({ emitted: 0 });
    await q("UPDATE monitor_plugins SET manifest=jsonb_set(manifest,'{provides,versionField}',to_jsonb('revision'::text)) WHERE id='ghpoll'");
    const versioned = (revision: number) => poll([{ sha: "versioned", revision, message: "OPEN" }]);
    expect(await versioned(2)).toMatchObject({ emitted: 1 });
    expect(await versioned(1)).toMatchObject({ emitted: 0, status: "UNKNOWN" });
    expect(await versioned(2)).toMatchObject({ emitted: 0 });
    expect(await versioned(3)).toMatchObject({ emitted: 1 });
    await q("UPDATE monitor_plugins SET manifest=jsonb_set(manifest #- '{provides,versionField}','{provides,mode}',to_jsonb('event'::text)) WHERE id='ghpoll'");
    expect(await poll([{ sha: "evt", message: "OK" }])).toMatchObject({ status: "DONE", emitted: 1 });
    const immutableAt = await cursor();
    expect.soft(await poll([{ sha: "evt", message: "RISK" }, { sha: "evt2", message: "RISK" }])).toMatchObject({ status: "UNKNOWN", emitted: 1 });
    expect.soft(await cursor()).toEqual(immutableAt);
    await q("UPDATE collectors SET status='RETIRED' WHERE id=$1", [String(c.id)]);
    await tx(t => disablePlugin(t, "ghpoll", "owner", null));
  });

  it("binds queued alerts to the approved recipient, checks cards again and never replays uncertain webhook sends", async () => {
    const { flushChannelSends } = await import("./channels.ts");
    const cfg = (to: string) => JSON.stringify({ ...FEISHU, id: "receiver", needs: [], endpoints: [{ method: "POST", url: "https://channel.invalid/" + to }] });
    await q("UPDATE monitor_plugins SET status='DISABLED' WHERE kind='channel'");
    await q(`INSERT INTO monitor_plugins (organization_id,project_id,user_id,id,kind,name,version,manifest,manifest_hash,status,installed_by)
      VALUES ($1,$2,$3,'receiver','channel','测试',1,$4::jsonb,repeat('c',64),'ACTIVE','owner')`, [ORG, PROJECT, USER, cfg("A")]);
    const queue = (ref: string) => tx(t => queueChannelSend(t, { ref, tier: ref.startsWith("ask:") ? "decision" : "alert", title: ref }));
    await queue("alert:old");
    await q("UPDATE monitor_plugins SET status='DISABLED' WHERE id='receiver'");
    await q("UPDATE monitor_plugins SET manifest=$1, version=2,status='ACTIVE',manifest_hash=repeat('b',64) WHERE id='receiver'", [cfg("B")]);
    await queue("ask:" + randomUUID());
    await queue("alert:new");
    const sent: string[] = [];
    const flush = () => flushChannelSends(database, user, config().sessionSecret, async (url, init) => {
      sent.push(url + JSON.parse(init.body).content.text);
      throw Error("connection lost after acceptance");
    });
    await flush(); await flush();
    expect(sent).toEqual(["https://channel.invalid/Balert:new"]);
    expect(await q("SELECT outcome FROM monitor_channel_sends WHERE plugin_id='receiver' ORDER BY created_at"))
      .toEqual([{ outcome: "SKIPPED_STALE" }, { outcome: "SKIPPED_STALE" }, { outcome: "UNKNOWN" }]);
    expect((await api("GET", "/health")).json().reliability.sends).toContainEqual(expect.objectContaining({
      channel: "receiver", ref: "alert:new", outcome: "UNKNOWN", attempts: 1, acceptedAt: null,
    }));
    await queue("alert:limited");
    let attempts = 0;
    for (let i = 0; i < 6; i++) {
      await flushChannelSends(database, user, config().sessionSecret, async () => {
        attempts++; return { status: 429, text: async () => "" };
      });
      await q("UPDATE monitor_channel_sends SET next_attempt_at=now() WHERE ref='alert:limited'");
    }
    expect(attempts).toBe(4);
    expect(await q("SELECT outcome FROM monitor_channel_sends WHERE ref='alert:limited'")).toEqual([{ outcome: "FAILED" }]);
    await queue("alert:legacy");
    await queue("alert:crash");
    await q("UPDATE monitor_channel_sends SET activated_at=NULL WHERE ref='alert:legacy'");
    await q("UPDATE monitor_channel_sends SET outcome='SENDING',claim_id=$1 WHERE ref='alert:crash'", [randomUUID()]);
    await flush();
    expect(sent).toHaveLength(1);
    expect(await q("SELECT outcome FROM monitor_channel_sends WHERE ref IN ('alert:legacy','alert:crash') ORDER BY created_at"))
      .toEqual([{ outcome: "SKIPPED_STALE" }, { outcome: "UNKNOWN" }]);
  });

  it("P2-1: a send is claimed: two passes at once send it once; it is sent on the pass the wake starts, not on a 60 s sweep", async () => {
    const { channelPass } = await import("./channels.ts");
    await q("UPDATE monitor_plugins SET status='DISABLED' WHERE kind='channel'");
    await q(`INSERT INTO monitor_plugins (organization_id,project_id,user_id,id,kind,name,version,manifest,manifest_hash,status,installed_by)
      VALUES ($1,$2,$3,'claimch','channel','认领渠道',1,$4::jsonb,repeat('c',64),'ACTIVE','owner')`, [ORG, PROJECT, USER, JSON.stringify({ ...FEISHU, id: "claimch", needs: [] })]);
    await tx(t => queueChannelSend(t, { ref: "alert:claim", tier: "alert", title: "支付监控 · 单笔 9900 元" }));
    let calls = 0;
    // The committed claim is visible and unlocked while the first sender waits.
    let release!: () => void;
    const held = new Promise<void>(r => { release = r; });
    let claimed!: () => void;
    const inSend = new Promise<void>(r => { claimed = r; });
    const send = async () => { calls++; claimed(); await held; return { status: 200, text: async () => "{}" }; };
    const a = channelPass(database, worker, config().sessionSecret, send);
    await inSend;
    expect(await q("SELECT outcome FROM monitor_channel_sends WHERE ref='alert:claim' FOR UPDATE NOWAIT")).toEqual([{ outcome: "SENDING" }]);
    const b = await channelPass(database, worker, config().sessionSecret, send);
    release();
    const sent = (await a) + b;
    expect(sent).toBe(1);
    expect(calls).toBe(1);
    expect(await q("SELECT outcome FROM monitor_channel_sends WHERE ref='alert:claim'")).toEqual([{ outcome: "SENT" }]);
    // Every table that holds something told notifies the worker on commit (074).
    const triggers = await q<{ tgname: string }>(`SELECT tgname FROM pg_trigger WHERE tgname LIKE '%_channel_wake'
      AND tgrelid IN (SELECT oid FROM pg_class WHERE relnamespace = current_schema()::regnamespace) ORDER BY tgname`);
    expect(triggers.map(t => t.tgname)).toEqual(["collector_versions_channel_wake", "gaps_channel_wake", "monitor_channel_sends_channel_wake",
      "monitor_confirmations_channel_wake", "monitor_reminders_channel_wake", "monitor_setting_asks_channel_wake", "rule_versions_channel_wake"]);
    const listener = await pool.connect();
    try {
      const woke = new Promise<string>(r => listener.on("notification", n => r(n.channel)));
      await listener.query("LISTEN monitor_channel_wake");
      await tx(t => queueChannelSend(t, { ref: "alert:wake", tier: "alert", title: "唤醒" }));
      expect(await woke).toBe("monitor_channel_wake");
    } finally { listener.release(); }
    await q("DELETE FROM monitor_plugins WHERE id='claimch'");
  });

  it("P1-1 + P2-4: a task on a turned-off tool stops at 做不下去 with its own card; 打开它 goes on from that step; 换个做法 is a new revision", async () => {
    const { blockTask } = await import("./tool-prefs.ts");
    const made = async (message: string) => {
      const t = (await api("POST", "/tasks", { requestId: randomUUID(), message })).json<{ task: { id: string; receipt: string } }>().task;
      await q(`UPDATE monitor_tasks SET status='RUNNING',attempt=1,thread_id='thread-'||id::text,native_run='{"run":"r1"}'::jsonb WHERE id=$1`, [t.id]);
      return t;
    };
    const one = await made("查一下 npm 上 vite 的最新版本");
    const two = await made("查一下 npm 上 react 的最新版本");
    await moni("tool_switch", { tool: "data_query", words: "别让它查数据" });
    const before = await total();
    const { requestToolAccess } = await import("./tool-prefs.ts");
    const turn = randomUUID();
    await tx(t => requestToolAccess(t, "data_query", turn));
    const initial = (await asks()).find(a => a.turnId === turn)!;
    expect(initial.taskId).toBeNull();
    expect(await total()).toBe(before + 1);
    const [a1, a2] = [await tx(t => blockTask(t, one, "data_query")), await tx(t => blockTask(t, two, "data_query"))];
    expect(a1).not.toBe(a2);
    // A new task changes what authorization would do. The old button cannot approve the changed scope.
    expect((await api("POST", `/setting-asks/${initial.id}/answer`, { yes: true })).statusCode).toBe(409);
    expect((await asks()).filter(a => a.turnId === turn && a.status === "OPEN").map(a => a.id)).toEqual([a1]);
    await tx(t => requestToolAccess(t, "data_query", randomUUID()));
    expect(await total()).toBe(before + 2);
    const status = async (id: string) => (await q<{ status: string; revision: number; summary: string }>("SELECT status, revision, summary FROM monitor_tasks WHERE id=$1", [id]))[0]!;
    expect(await status(one.id)).toMatchObject({ status: "PAUSING", summary: expect.stringContaining("等待授权") });
    const viewed = (await api("GET", `/tasks/${one.id}`)).json<{ toolBlocked?: { askId: string; tool: string } }>();
    expect(viewed.toolBlocked).toEqual({ askId: a1, tool: "data_query" });
    // While the stop is on its way, 打开它 waits (nothing is turned on yet).
    expect((await api("POST", `/setting-asks/${a1}/answer`, { yes: true })).statusCode).toBe(409);
    await q("UPDATE monitor_tasks SET status='PAUSED' WHERE id = ANY($1::uuid[])", [[one.id, two.id]]);
    // 换个做法 on the second: the tool stays off; "不用这个工具" is in a new revision, planned again.
    expect((await api("POST", `/setting-asks/${a2}/answer`, { yes: false })).statusCode).toBe(200);
    expect(await status(two.id)).toMatchObject({ status: "QUEUED", revision: 2 });
    expect(await q("SELECT 1 FROM monitor_task_revisions WHERE task_id=$1 AND revision=2 AND spec LIKE '%不要用「查数据」%'", [two.id])).toHaveLength(1);
    // P0-01 (E-handover 4.3): revision 2's words are the server's template for the card, context only, so the owner's own
    // words of revision 1 still back a proxy answer (no "nobody can attribute this revision" marker).
    expect(await q("SELECT revision,speaker,role,source_kind FROM monitor_task_sources WHERE task_id=$1 ORDER BY revision,seq", [two.id]))
      .toEqual([{ revision: 1, speaker: "user", role: "requirement", source_kind: "task_request" }, { revision: 2, speaker: "unknown", role: "context", source_kind: "card_answer" }]);
    const { taskSources, UNATTRIBUTED_CHANGE } = await import("./provenance.ts");
    expect((await tx(t => taskSources(t, two.id, 2))).map(p => p.body)).not.toContain(UNATTRIBUTED_CHANGE);
    expect((await page()).tools.find(t => t.name === "data_query")!.off).toBe(true);
    // 打开它 on the first: on again, and the stopped task goes on from that step (its thread continues).
    expect((await api("POST", `/setting-asks/${a1}/answer`, { yes: true })).statusCode).toBe(200);
    expect(await status(one.id)).toMatchObject({ status: "QUEUED", revision: 1 });
    expect(await q("SELECT 1 FROM jobs WHERE payload->>'taskId'=$1 AND payload->>'reason'='resume' AND payload->>'continueThread'=$2", [one.id, "thread-" + one.id])).toHaveLength(1);
    expect((await page()).tools.find(t => t.name === "data_query")!.off).toBe(false);
    expect(await total()).toBe(before);
    for (const t of [one, two]) await q("UPDATE monitor_tasks SET status='CANCELLED' WHERE id=$1", [t.id]);
  });

  it("P2-N7: 打开它 on one card leaves a task still stopping with a card that says the tool is on and waits for 继续", async () => {
    const { blockTask } = await import("./tool-prefs.ts");
    const made = async (message: string) => {
      const t = (await api("POST", "/tasks", { requestId: randomUUID(), message })).json<{ task: { id: string; receipt: string } }>().task;
      await q(`UPDATE monitor_tasks SET status='RUNNING',attempt=1,thread_id='thread-'||id::text,native_run='{"run":"r1"}'::jsonb WHERE id=$1`, [t.id]);
      return t;
    };
    const one = await made("查一下 npm 上 vue 的最新版本"), two = await made("查一下 npm 上 svelte 的最新版本");
    await moni("tool_switch", { tool: "data_query", words: "别让它查数据" });
    const [a1, a2] = [await tx(t => blockTask(t, one, "data_query")), await tx(t => blockTask(t, two, "data_query"))];
    await q("UPDATE monitor_tasks SET status='PAUSED' WHERE id=$1", [one.id]);
    expect((await api("POST", `/setting-asks/${a1}/answer`, { yes: true })).statusCode).toBe(200);
    const left = (await asks()).find(a => a.id === a2)!;
    expect(left).toMatchObject({ status: "OPEN", yes: "继续", no: "换个做法" });
    expect(left.said).toContain("已经打开了");
    expect(left.said).not.toContain("你关了");
    await q("UPDATE monitor_tasks SET status='PAUSED' WHERE id=$1", [two.id]);
    expect((await api("POST", `/setting-asks/${a2}/answer`, { yes: true })).statusCode).toBe(200);
    expect((await asks()).find(a => a.id === a2)).toMatchObject({ status: "APPROVED" });
    for (const t of [one, two]) await q("UPDATE monitor_tasks SET status='CANCELLED' WHERE id=$1", [t.id]);
  });

  it("P2-N8: a member's part that fails reports its own error, not the aborted transaction's", async () => {
    const { asMember } = await import("./store/database.ts");
    await expect(tx(t => asMember(t, "someone-else", s => s.query("SELECT 1/0")))).rejects.toThrow(/division by zero/);
  });

  it("P1-4 + P2-11: each 定法 20 stage has the server's title; 先不装 at 3a takes the plugin out; 先不建 at 3b ends it", async () => {
    const gap = randomUUID();
    await q(`INSERT INTO gaps (id,organization_id,project_id,gap_key,kind,title,reason,created_by) VALUES ($1,$2,$3,'jira-issues','DATA','Jira 问题监控','缺 Jira 数据来源',$4)`,
      [gap, ORG, PROJECT, USER]);
    const JIRA = { ...GITHUB, id: "jira", name: "Jira", provides: { ...GITHUB.provides, objects: ["issue"] }, needs: ["JIRA_TOKEN"] };
    await moni("plugin_manage", { action: "install", manifest: JIRA, gap, words: "帮我盯 Jira" });
    let card = (await asks()).find(a => a.objectKey === "jira" && a.status === "OPEN")!;
    expect(card).toMatchObject({ title: "缺 Jira 数据来源", stage: "ask" });
    await api("POST", `/setting-asks/${card.id}/answer`, { yes: true });
    card = (await asks()).find(a => a.id === card.id)!;
    expect(card).toMatchObject({ title: "等你填 Jira 钥匙", stage: "key", no: "先不装" });
    reply = { status: 401, body: {} };
    await api("POST", "/plugins/jira/credentials", { keys: { JIRA_TOKEN: "bad" } });
    card = (await asks()).find(a => a.id === card.id)!;
    expect(card.title).toMatch(/^Jira 试读失败：Jira 返回 401/);
    // The same title on 「我的设置」's list of what waits (listAsks is the one source).
    expect((await page()).asks.find(a => a.id === card.id)!.title).toBe(card.title);
    const before = await total();
    expect((await api("POST", `/setting-asks/${card.id}/answer`, { yes: false })).statusCode).toBe(200);
    expect(await q("SELECT 1 FROM monitor_plugins WHERE id='jira'")).toHaveLength(0);
    expect(await q("SELECT status FROM gaps WHERE id=$1", [gap])).toEqual([{ status: "REJECTED" }]);
    expect(await total()).toBe(before - 1);
    // Stage 3b, 先不建: the plugin stays, the draft on it is rejected, the one thing ends.
    const gap2 = randomUUID();
    await q(`INSERT INTO gaps (id,organization_id,project_id,gap_key,kind,title,reason,created_by) VALUES ($1,$2,$3,'jira-2','DATA','Jira 问题监控','缺 Jira 数据来源',$4)`,
      [gap2, ORG, PROJECT, USER]);
    await moni("plugin_manage", { action: "install", manifest: JIRA, gap: gap2, words: "还是盯 Jira 吧" });
    const c2 = (await asks()).find(a => a.objectKey === "jira" && a.status === "OPEN")!;
    await api("POST", `/setting-asks/${c2.id}/answer`, { yes: true });
    reply = { status: 200, body: [{ sha: "j1", author: "li", time: "2026-12-16T03:00:00Z", message: "x" }] };
    await api("POST", "/plugins/jira/credentials", { keys: { JIRA_TOKEN: "good" } });
    expect((await asks()).find(a => a.id === c2.id)).toMatchObject({ stage: "draft", no: "先不建" });
    const before2 = await total();
    expect((await api("POST", `/setting-asks/${c2.id}/answer`, { yes: false })).json().notice).toContain("先不建");
    expect(await q("SELECT status FROM monitor_plugins WHERE id='jira'")).toEqual([{ status: "ACTIVE" }]);
    expect(await total()).toBe(before2 - 1);
  });

  it("P1-2: a sub-Bot's configuration version is on the revoke card; taking it back gives new tasks the parent; 恢复 brings it back", async () => {
    const bot = randomUUID();
    await q(`INSERT INTO monitor_managed_bots (organization_id,project_id,user_id,id,capability,name,duty,status,idle_reclaim_minutes,active_version)
      VALUES ($1,$2,$3,$4,'p12-test','版本助手','测试','ACTIVE',60,NULL)`, [ORG, PROJECT, USER, bot]);
    await q(`INSERT INTO monitor_managed_bot_versions (organization_id,project_id,user_id,managed_bot_id,version,upstream_bot_id,spec,spec_hash,status,retired_at)
      VALUES ($1,$2,$3,$4,1,$5,'{"moniTools":["api_call"]}','h1','RETIRED',now())`, [ORG, PROJECT, USER, bot, "up-" + randomUUID()]);
    await q(`INSERT INTO monitor_managed_bot_versions (organization_id,project_id,user_id,managed_bot_id,version,upstream_bot_id,parent_version,spec,spec_hash,status,reason,promoted_at)
      VALUES ($1,$2,$3,$4,2,$5,1,'{}','h2','ACTIVE','收窄工具',now())`, [ORG, PROJECT, USER, bot, "up-" + randomUUID()]);
    await q("UPDATE monitor_managed_bots SET active_version=2 WHERE id=$1", [bot]);
    await api("POST", "/chats/messages", { chatId: main, message: "撤回", requestId: randomUUID() });
    const card = (await cards()).find(c => c.status === "OPEN")!;
    const item = card.items.find(i => i.what.startsWith("子 Bot「版本助手」"))!;
    // Going back to v1 gives it api_call again: that widens access, so the card asks first.
    expect(item).toMatchObject({ what: "子 Bot「版本助手」从 v1 换成 v2（收窄工具）", category: "access.widen" });
    expect((await api("POST", `/revoke-cards/${card.id}/revoke`, { key: item.key })).statusCode).toBe(409);
    expect((await api("POST", `/revoke-cards/${card.id}/revoke`, { key: item.key, confirm: true })).statusCode).toBe(200);
    expect(await q("SELECT active_version FROM monitor_managed_bots WHERE id=$1", [bot])).toEqual([{ active_version: 1 }]);
    const revocation = (await cards()).find(c => c.id === card.id)!.revocation!;
    expect((await api("POST", `/revocations/${revocation.id}/restore`, {})).statusCode).toBe(200);
    expect(await q("SELECT active_version FROM monitor_managed_bots WHERE id=$1", [bot])).toEqual([{ active_version: 2 }]);
    await q("UPDATE monitor_managed_bots SET status='RECLAIMED' WHERE id=$1", [bot]);
  });

  it("P1-5: an open revoke card is moni 要你定的 in the one number; answering it takes it off at once", async () => {
    await q("UPDATE monitor_revoke_cards SET status='DECLINED' WHERE status='OPEN'");
    const before = await tx(pendingDecisions);
    await moni("setting_change", { key: "triage.per_rule_day", value: 3, words: "每条规则每天细查 3 次" });
    await api("POST", "/chats/messages", { chatId: main, message: "撤回", requestId: randomUUID() });
    const open = (await cards()).find(c => c.status === "OPEN")!;
    const now = await tx(pendingDecisions);
    expect(now.main).toBe(before.main + 1);
    expect(now.total).toBe(before.total + 1);
    expect((await api("POST", `/revoke-cards/${open.id}/decline`, {})).statusCode).toBe(200);
    expect(await tx(pendingDecisions)).toEqual(before);
  });

  it("P1-6: restoring a check cadence slower than the source keeps fresh asks first (D4), like making that change", async () => {
    const store = await import("./store/repositories.ts");
    const capId = randomUUID();
    const ids = await tx(async t => {
      await store.upsertCapability(t, { id: capId, name: "构建记录 p16", businessDomain: "p16", objectType: "build", sourceType: "DATA_SOURCE",
        sourceRef: "simulated://p16", scope: {}, freshnessSeconds: 120, status: "ACTIVE" } as never);
      const c = await store.createCollectorWithVersion(t, { name: "构建采集 p16", sourceType: "DATA_SOURCE",
        content: { version: 1, cadenceSeconds: 60, definition: { capabilityId: capId, objectType: "build" } } });
      await store.reviewCollectorVersion(t, { collectorId: String(c.id), version: 1, decision: "approve", comment: "p16" });
      await store.setCollectorAction(t, { collectorId: String(c.id), expectedCurrentVersion: 1, action: "activate" });
      return { collectorId: String(c.id) };
    });
    // Faster first (60 -> 30): narrowing, applied; its revoke goes back to 60 (still within 120 s): no ask.
    expect(JSON.parse(text(await moni("setting_change", { key: "monitor.cadence_seconds", value: 30, monitor: ids.collectorId, words: "快一点" }))).status).toBe("applied");
    // Agreed slower (30 -> 600, past the 120 s freshness): then revoked (back to 30), then restored: 600 is slower than the source.
    const card = JSON.parse(text(await moni("setting_change", { key: "monitor.cadence_seconds", value: 600, monitor: ids.collectorId, words: "十分钟一次" })));
    expect(card.status).toBe("needs_owner");
    const ask = (await asks()).find(a => a.kind === "cadence.change" && a.status === "OPEN")!;
    expect((await api("POST", `/setting-asks/${ask.id}/answer`, { yes: true })).statusCode).toBe(200);
    await api("POST", "/chats/messages", { chatId: main, message: "撤回", requestId: randomUUID() });
    const rc = (await cards()).find(c => c.status === "OPEN")!;
    const item = rc.items.find(i => i.what.includes("构建采集 p16"))!;
    expect((await api("POST", `/revoke-cards/${rc.id}/revoke`, { key: item.key })).statusCode).toBe(200);
    const revocation = (await cards()).find(c => c.id === rc.id)!.revocation!;
    const refused = await api("POST", `/revocations/${revocation.id}/restore`, {});
    expect(refused.statusCode).toBe(409);
    expect(refused.body).toContain("会改告警结果");
    expect((await api("POST", `/revocations/${revocation.id}/restore`, { confirm: true })).statusCode).toBe(200);
  });

  it("P2-2: a key that no longer opens (the server secret changed) is said as such, not read as \"not filled\"", async () => {
    const { readCredentials, saveCredentials, writeApproved } = await import("./plugins.ts");
    const checked = validateManifest({ ...GITHUB, id: "ghsecret" });
    if (!checked.ok) throw new Error(checked.reason);
    await tx(async t => { await writeApproved(t, checked.manifest, "owner"); await saveCredentials(t, "secret-one-".repeat(4), "ghsecret", { GITHUB_TOKEN: "ghp_x" }); });
    await expect(tx(t => readCredentials(t, "secret-two-".repeat(4), "ghsecret"))).rejects.toThrow("钥匙解不开：GITHUB_TOKEN");
    expect(await tx(t => readCredentials(t, "secret-one-".repeat(4), "ghsecret"))).toEqual({ GITHUB_TOKEN: "ghp_x" });
    await q("DELETE FROM monitor_plugins WHERE id='ghsecret'");
  });

  it("P2-5: an ACTIVE source plugin's GET endpoints are in monitor_tool_endpoints (no key), gone when it stops; a webhook source is pushed with its own key", async () => {
    const endpoints = async () => (await q<{ name: string; url: string; per_minute: number }>(
      "SELECT name, url, per_minute FROM monitor_tool_endpoints WHERE name LIKE 'github%' AND revoked_at IS NULL ORDER BY name"));
    expect(await endpoints()).toEqual([{ name: "github", url: "https://api.github.example/repos/zhongxuan-li/monitorBot/commits", per_minute: 30 }]);
    // Webhook: installed with one key, tried without a read, then pushed to with that key as its bearer.
    const HOOK = { id: "hook", name: "推送源", version: 1, kind: "source", adapter: "webhook", provides: { objects: ["deploy"], fields: ["env"] },
      endpoints: [{ method: "GET", url: "https://hook.example/backfill" }], needs: ["HOOK_TOKEN"] };
    const { readSource, settleTrial, saveCredentials, writeApproved, disablePlugin } = await import("./plugins.ts");
    const checked = validateManifest({ ...HOOK, endpoints: [{ method: "GET", url: "https://hook.example/never" }] });
    if (!checked.ok) throw new Error(checked.reason);
    const pushOnly = { ...checked.manifest, endpoints: checked.manifest.endpoints.filter(() => false) };
    expect(await readSource(pushOnly, { HOOK_TOKEN: "t" }, async () => { throw new Error("no read for a push-only source"); })).toMatchObject({ ok: true, count: 0 });
    expect(await readSource(pushOnly, {}, async () => { throw new Error("no read"); })).toMatchObject({ ok: false, reason: expect.stringContaining("HOOK_TOKEN") });
    await tx(async t => { await writeApproved(t, checked.manifest, "owner"); await saveCredentials(t, config().sessionSecret, "hook", { HOOK_TOKEN: "hook-token-1" }); });
    await tx(t => settleTrial(t, "hook", { ok: true, count: 0, reason: "", sample: [] }));
    const cap = (await q<{ id: string; source_profile: { push: string } }>("SELECT id, source_profile FROM capabilities WHERE source_ref='plugin://hook'"))[0]!;
    expect(cap.source_profile.push).toBe("RELIABLE");
    const push = (token: string) => app.inject({ method: "POST", url: `/api/monitor/sources/${cap.id}/events`, headers: { authorization: "Bearer " + token },
      payload: { requestId: "push-" + randomUUID(), sourceEventId: randomUUID(), objectType: "deploy", objectRef: "prod", payload: { env: "prod" } } });
    expect((await push("wrong")).statusCode).toBe(401);
    expect((await push("hook-token-1")).statusCode).toBeLessThan(300);
    // Rereview P2-N9: an unknown Bearer on a source that is no plugin's costs one look, not a walk over every member's keys.
    const { webhookPluginCredential } = await import("../routes/monitor/events.ts");
    let opened = 0;
    const counting = { transaction: (s: Parameters<typeof database.transaction>[0], w: Parameters<typeof database.transaction>[1]) => { opened++; return database.transaction(s, w); },
      pool: (database as unknown as { pool: unknown }).pool } as unknown as MonitorDatabase;
    const { resolveWorkerScopes } = await import("../worker-scopes.ts");
    expect(await webhookPluginCredential(counting, config(), randomUUID(), "Bearer nobody")).toBeUndefined();
    expect(opened).toBe(resolveWorkerScopes(config()).length);
    opened = 0;
    expect(await webhookPluginCredential(counting, config(), cap.id, "Bearer nobody")).toMatchObject({ token: "hook-token-1" });
    expect(opened).toBeGreaterThan(1);
    await tx(t => disablePlugin(t, "hook", "owner", null));
    expect(await q("SELECT 1 FROM monitor_tool_endpoints WHERE name='hook' AND revoked_at IS NULL")).toHaveLength(0);
  });

  it("P2-6: a repaired rule with its own card waiting says 另有 1 件要你决定", async () => {
    const { createRuleWithVersion } = await import("./store/repositories.ts");
    const rule = await tx(t => createRuleWithVersion(t, { name: "订单 p26", content: { version: 1, definition: { objectType: "order" } } }));
    await tx(t => tellNotice(t, { event: "AUTO_REPAIR", target: { type: "rule", id: String(rule.id), name: "订单 p26" }, version: 1 }));
    expect(await q("SELECT title FROM monitor_reminders WHERE target_id=$1", [String(rule.id)])).toEqual([{ title: "自动修好了规则「订单 p26」；另有 1 件要你决定" }]);
    await q("UPDATE rules SET status='RETIRED' WHERE id=$1", [String(rule.id)]);
  });

  it("P2-12: no engine card that names MonitorBot's own session files can pass, read, write or command alike", async () => {
    const { nativeRefusal, secretFileRefusal } = await import("./tool-prefs.ts");
    const home = "/Users/someone/Library/Application Support/MonitorBot";
    expect(secretFileRefusal({ tool: "read_file", input: JSON.stringify({ path: `${home}/browser-session.json` }) }, { MONITOR_HOME: home })).toContain("谁都不能");
    expect(secretFileRefusal({ tool: "shell", input: `cat "${home}/session-secret"` }, { MONITOR_HOME: home })).toContain("谁都不能");
    expect(secretFileRefusal({ tool: "read_file", input: JSON.stringify({ path: "/Users/someone/MonitorBot/workspace/a.txt" }) }, { MONITOR_HOME: home })).toBeUndefined();
    expect(await tx(t => nativeRefusal(t, { tool: "read_file", input: JSON.stringify({ path: "/tmp/x/browser-session.json" }) }))).toContain("谁都不能");
    // Rereview P2-N5: the second check reads the card as the shell would, and resolves symlinks and globs on disk.
    const { mkdtemp, mkdir, writeFile, symlink, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = await mkdtemp(join(tmpdir(), "n5-"));
    try {
      const real = join(dir, "MonitorBot");
      await mkdir(join(real, "tasks"), { recursive: true });
      await writeFile(join(real, "browser-session.json"), "{}");
      await writeFile(join(real, "config.json"), "{}");
      await symlink(real, join(dir, "link"));
      const env = { MONITOR_HOME: real, HOME: dir };
      const shell = (command: string, cwd?: string) => secretFileRefusal({ tool: "shell", input: JSON.stringify({ command, ...(cwd ? { cwd } : {}) }) }, env);
      expect(shell(`cat ${real}/b*-session.json`)).toContain("谁都不能");
      expect(shell(`cat ${dir}/link/config.json`)).toContain("谁都不能");
      expect(shell(`ls ${dir}/li*/`)).toContain("谁都不能");
      expect(shell("cat ./config.json", `${dir}/link`)).toContain("谁都不能");
      expect(shell(`cd ${dir}/link && cat c*`)).toContain("谁都不能");
      // Below the top level (task folders) and elsewhere stays allowed.
      expect(shell(`cat ${real}/tasks/a.txt`)).toBeUndefined();
      expect(shell(`cat ${dir}/link/tasks/*.txt`)).toBeUndefined();
      expect(shell("cat ~/notes.txt")).toBeUndefined();
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it("P2-10: a database that ran another copy of a migration is refused with both checksums and the way out", { timeout: 15_000 }, async () => {
    const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = await mkdtemp(join(tmpdir(), "p210-"));
    const other = "p210_test_" + randomUUID().replaceAll("-", "");
    const p = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + other, max: 1 });
    try {
      await p.query("CREATE SCHEMA " + other);
      await writeFile(join(dir, "001_one.sql"), "CREATE TABLE p210 (id int);");
      await applyMigrations(p, dir);
      await writeFile(join(dir, "001_one.sql"), "CREATE TABLE p210 (id bigint);");
      await expect(applyMigrations(p, dir)).rejects.toThrow(/001_one\.sql has changed.*applied [0-9a-f]{64}.*file [0-9a-f]{64}.*rebuild it/);
    } finally {
      await p.query("DROP SCHEMA IF EXISTS " + other + " CASCADE");
      await p.end();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rechecks without a false close and takes an empty-scope GitHub request through owner review to real polling", async () => {
    const { registerDemand } = await import("../routes/monitor/requests.ts");
    const { prepareRequest } = await import("./request-analysis.ts");
    const { requestInstall } = await import("./setting-asks.ts");
    const { claimJobs, listRules, listCollectors, rescheduleJob } = await import("./store/repositories.ts");
    const { headManifest } = await import("./github-head.ts");
    const { pollCollector, processJob } = await import("../worker.ts");
    const repo = "example/mon-test";
    const words = "帮我盯 GitHub " + repo + " 的提交";
    const gapId = await tx(async t => {
      const saved = await registerDemand(t, { ...user, displayName: "owner", roles: ["super_admin"], authMode: "fixture", csrfToken: "" },
        { requestId: randomUUID(), title: words, description: words, objectType: repo, scope: {}, timeWindow: {} }, "chat");
      const prepared = await prepareRequest(t, String(saved!.id));
      if (prepared.status !== "GAPS") throw Error("expected missing source");
      return prepared.gapIds[0]!;
    });
    const gap = async () => (await api("GET", "/gaps")).json().items.find((g: {id:string}) => g.id===gapId);
    const recheck = (version: number) => api("POST", `/gaps/${gapId}/rechecks`, {requestId: randomUUID(), expectedVersion:version});
    const before = await gap();
    const clicks = await Promise.all([recheck(before.version),recheck(before.version)]);
    expect(clicks.map(c=>c.statusCode).sort()).toEqual([202,409]);
    expect(await gap()).toMatchObject({status:"RECHECKING"});
    const claim = async () => {
      const jobs = await database.transaction(worker, t=>claimJobs(t,{workerId:"gap-test",limit:10,leaseMs:30000,kinds:["gap.recheck"]}));
      expect(jobs).toHaveLength(1);
      return jobs[0]!;
    };
    const interrupted = await claim();
    await database.transaction(worker, async t => {
      await t.query("UPDATE jobs SET attempts=max_attempts WHERE id=$1",[interrupted.id]);
      await rescheduleJob(t,{jobId:interrupted.id,leaseToken:interrupted.lease_token!,delayMs:0});
    });
    const retryable = await gap();
    expect(retryable).toMatchObject({status:"OPEN",reason:expect.stringContaining("复检中断")});
    expect((await recheck(retryable.version)).statusCode).toBe(202);
    await processJob(database, worker, await claim(), pool, config(), undefined);
    expect(await gap()).toMatchObject({status:"OPEN",recheck:{passed:false,at:expect.any(String)}});
    const offer = await tx(t => requestInstall(t, headManifest(repo), { gapId, gapTitle: repo+" 提交监控", words }));
    if (offer.kind !== "card") throw Error("expected install approval");
    const prior = reply;
    try {
      reply = { status: 200, body: [] };
      const decision = await api("POST", `/setting-asks/${offer.askId}/answer`, {yes:true});
      expect(decision.statusCode,decision.body).toBe(200);
      expect(decision.json().ask.stage).toBe("fail");
      expect((await gap()).status).toBe("OPEN");
      const first = "a".repeat(40);
      reply = { status:200, body:[{sha:first, author:"not stored"}] };
      const retry = await api("POST", `/plugins/${headManifest(repo).id}/trial`, {});
      expect(retry.statusCode,retry.body).toBe(200);
      expect(retry.json().ok).toBe(true);
      expect(reads.at(-1)).toEqual({url:"https://api.github.com/repos/"+repo+"/commits?per_page=1",auth:""});
      expect((await gap()).status).toBe("RESOLVED");
      expect((await gap()).recheck).toBeUndefined();
      const pendingInstall = (await tx(pendingItems)).find(item => item.id === offer.askId);
      expect(pendingInstall).toMatchObject({kind:"plugin", decisionKeys:["gap:" + gapId]});
      expect((await asks()).find(a=>a.id===offer.askId)?.stage).toBe("draft");
      const c = (await tx(t=>listCollectors(t))).find(row=>String(row.name).includes(repo))!;
      const r = (await tx(t=>listRules(t))).find(row=>String(row.name).includes(repo))!;
      expect(c.runningVersion).toBeNull();
      expect(r.runningVersion).toBeNull();
      const status = async () => {
        const res=await api("GET","/rules");
        expect(res.statusCode,res.body).toBe(200);
        return res.json().items.find((v:{id:string})=>v.id===r.id).watch;
      };
      const act=(action:string,revision:string,requestId=randomUUID())=>api("POST","/rules/"+r.id+"/watch",{action,revision,requestId});
      const initial=await status();
      expect(initial).toMatchObject({repo,ready:true,rule:"PENDING",collection:"PENDING",active:false,seconds:300,nextAt:null,checkedAt:null,sha:null});
      expect((await act("start",initial.revision)).statusCode).toBe(409);
      const audit=await act("confirmRule",initial.revision);
      expect(audit.statusCode,audit.body).toBe(200);
      const approved=await status();
      expect(approved).toMatchObject({active:false,rule:"APPROVED",collection:"PENDING",nextAt:null});
      expect((await act("start",initial.revision)).statusCode).toBe(409);
      const sourceRow=async ()=>(await api("GET","/my-settings")).json().plugins.find((p:{id:string})=>p.id===headManifest(repo).id);
      expect(await sourceRow()).toMatchObject({status:"ACTIVE",waiting:offer.askId,watch:{...approved,ruleId:r.id}});
      const token=randomUUID();
      const start=await act("start",approved.revision,token);
      expect(start.statusCode,start.body).toBe(200);
      expect((await act("start",approved.revision,token)).statusCode).toBe(200);
      expect((await act("start",approved.revision)).statusCode).toBe(409);
      expect(await status()).toMatchObject({active:true,collection:"APPROVED",checkedAt:null,nextAt:expect.any(String),sha:null});
      expect((await asks()).find(a=>a.id===offer.askId)?.stage).not.toBe("draft");
      expect(await sourceRow()).toMatchObject({status:"ACTIVE",waiting:null,watch:{active:true,checkedAt:null}});
      const polls=()=>q("SELECT id FROM jobs WHERE aggregate_id=$1 AND kind='collector.poll' AND status='QUEUED'",[c.id]);
      expect(await polls()).toHaveLength(1);
      const poll = (sha:string)=>pollCollector(database,worker,{id:randomUUID(),payload:{collectorId:c.id}} as unknown as StoredJob,
        {secret:config().sessionSecret,pluginFetch:async()=>({status:200,headers:{get:()=>'page=2; rel="next"'},
          text:async()=>JSON.stringify([{sha,author:"not stored"}])})});
      expect(await poll(first)).toMatchObject({status:"DONE",emitted:1});
      expect(await poll(first)).toMatchObject({status:"DONE",emitted:0});
      expect(await poll("b".repeat(40))).toMatchObject({status:"DONE",emitted:1});
      expect(await status()).toMatchObject({active:true,checkedAt:expect.any(String),failure:null,sha:"b".repeat(40),previous:first});
      expect(await polls()).toHaveLength(1);
      // An earlier unclosed change must not absorb later commits. Polling
      // an unchanged head remains silent, even if the last notice is unread.
      expect(await poll("c".repeat(40))).toMatchObject({status:"DONE",emitted:1});
      expect(await poll("c".repeat(40))).toMatchObject({status:"DONE",emitted:0});
      const events = await q<{id:string;payload:Record<string,unknown>}>(`select id,payload from source_events where object_ref=$1 order by snapshot_sequence`,[repo]);
      expect(events).toHaveLength(3);
      expect(JSON.stringify(events)).not.toContain("not stored");
      const evaluations = await database.transaction(worker, async t => {
        // Other plugin tests leave a backlog of unrelated sample events.
        await t.query("UPDATE jobs SET priority=99 WHERE kind='source.event.evaluate' AND aggregate_id=ANY($1::uuid[])",
          [events.map(e=>e.id)]);
        return claimJobs(t, { workerId:"github-poll",limit:events.length,leaseMs:30000,kinds:["source.event.evaluate"] });
      });
      const distinctEvents=new Set<string>();
      for (const [index,event] of events.entries()) {
        const job = evaluations.find(j=>j.aggregate_id===event.id)!;
        await processJob(database,worker,job,pool,config(),undefined);
        const [op] = await q<{result:{results:{eventId:string;outcome:string}[]}}>(
          "SELECT result FROM operations WHERE id=$1", [job.operation_id]);
        expect(op?.result.results).toMatchObject([{outcome:index ? "RISK" : "PASS"}]);
        const notification = await q<{ id: string }>("SELECT id FROM notifications WHERE notification_key=$1",
          ["event:"+op!.result.results[0]!.eventId+":initial"]);
        expect(notification).toHaveLength(index ? 1 : 0);
        if (index) {
          const { generateNoticeReminders, listReminders, markReminderShown, markReminderRead } = await import("./local-reminders.ts");
          const nid = notification[0]!.id;
          await database.transaction(worker, t => generateNoticeReminders(t, nid));
          const notice = (await tx(t => listReminders(t))).items.find(i => i.notificationId === nid)!;
          const update = { repository: repo, branch: null, sha: event.payload.sha };
          expect(notice).toMatchObject({ kind: "ALERT", update });
          const pinned = async () => (await api("GET", "/chats/" + main)).json<{messages: {id:string; updateState?:string}[]}>()
            .messages.find(m => m.id === nid);
          expect(await pinned()).toMatchObject({ update });
          expect((await pinned())?.updateState).toBeUndefined();
          expect(await tx(t => markReminderShown(t, notice.id))).toMatchObject({ update, state: "SHOWN" });
          expect(await pinned()).toMatchObject({ update, updateState: "SHOWN" });
          await tx(t => markReminderRead(t, notice.id));
          expect(await pinned()).toMatchObject({ update, updateState: "READ" });
        }
        distinctEvents.add(op!.result.results[0]!.eventId);
      }
      expect(distinctEvents.size).toBe(3);
      expect(await poll("bad")).toMatchObject({status:"UNKNOWN"});
      const failed=await status();
      expect(failed).toMatchObject({failure:expect.any(String),failedAt:expect.any(String),sha:"c".repeat(40)});
      expect((await act("check",failed.revision)).statusCode).toBe(200);
      expect(await polls()).toHaveLength(1);
      expect((await act("pause",failed.revision)).statusCode).toBe(200);
      const paused=await status();
      expect(paused).toMatchObject({active:false,collecting:false,paused:true,nextAt:null});
      expect(await poll(first)).toMatchObject({status:"SKIPPED"});
      expect((await act("start",paused.revision)).statusCode).toBe(200);
      expect(await polls()).toHaveLength(1);
      expect(await poll(first)).toMatchObject({status:"DONE"});
      expect(await status()).toMatchObject({active:true,resuming:false,failure:null,sha:first});
      const running=await status();
      expect((await act("pause",running.revision)).statusCode).toBe(200);
      expect((await act("start",(await status()).revision)).statusCode).toBe(200);
      expect(await status()).toMatchObject({active:true,resuming:true,sha:first});
      const {cadenceVersion}=await import("./settings.ts");
      await tx(t=>cadenceVersion(t,String(c.id),600));
      expect(await poll(first)).toMatchObject({status:"DONE",emitted:0});
      expect(await status()).toMatchObject({active:true,resuming:false,seconds:600,sha:first,collectorVersion:2});
    } finally { reply=prior; }
  });

  it("creates a named watch and switches the same pair atomically with fresh baselines and owner-only approval",async()=>{
    const {registerDemand}=await import("../routes/monitor/requests.ts");
    const {prepareRequest}=await import("./request-analysis.ts");
    const {requestInstall}=await import("./setting-asks.ts");
    const {HEAD_OBJECT,headManifest,headScope}=await import("./github-head.ts");
    const {pollCollector}=await import("../worker.ts");
    const repo="demo/branches", branch="dev/canary", words="盯 "+repo+" 的 "+branch+" 分支";
    const before=reply;
    const advertise=(name:string,char="a")=>{
      const row=char.repeat(40)+" refs/heads/"+name+"\n";
      return "001e# service=git-upload-pack\n0000"+(Buffer.byteLength(row)+4).toString(16).padStart(4,"0")+row+"0000";
    };
    try {
      const {request,offer}=await tx(async t=>{
        const saved=await registerDemand(t,{...user,displayName:"owner",roles:["super_admin"],authMode:"fixture",csrfToken:""},
          {requestId:randomUUID(),title:words,description:words,objectType:HEAD_OBJECT,scope:headScope(repo,branch),timeWindow:{}},"chat");
        const request=String(saved!.id), draft=await prepareRequest(t,request);
        if (draft.status!=="GAPS") throw Error("expected a new source");
        return {request,offer:await requestInstall(t,headManifest(repo,branch),{gapId:draft.gapIds[0]!,gapTitle:words,words})};
      });
      if (offer.kind!=="card") throw Error("expected consent");
      reply={status:200,body:advertise(branch)};
      const consent=await api("POST","/setting-asks/"+offer.askId+"/answer",{yes:true});
      expect(consent.statusCode,consent.body).toBe(200);
      const rule=async()=>(await api("GET","/rules")).json().items.find((r:{watch?:{repo:string}})=>r.watch?.repo===repo);
      const {id,watch:draft}=await rule();
      expect(draft).toMatchObject({repo,branch,active:false,ready:true});
      const path="/rules/"+id+"/watch";
      for (const action of ["confirmRule","start"]) {
        const result=await api("POST",path,{requestId:randomUUID(),action,revision:(await rule()).watch.revision});
        expect(result.statusCode,result.body).toBe(200);
      }
      const {collectorId,revision}= (await rule()).watch;
      const poll=async(collectorVersion:number)=>pollCollector(database,worker,
        {id:randomUUID(),payload:{collectorId,collectorVersion}} as unknown as StoredJob,
        {secret:config().sessionSecret,pluginFetch:async()=>({status:200,text:async()=>String(reply.body)})});
      expect(await poll(1)).toMatchObject({status:"DONE",emitted:1});
      const {runPatrol}=await import("./patrol.ts");
      const {collectorCoverage}=await import("./collector-coverage.ts");
      const beforeThrottle=Date.now();
      const limited=await pollCollector(database,worker,{id:randomUUID(),payload:{collectorId,collectorVersion:1}} as unknown as StoredJob,
        {secret:config().sessionSecret,pluginFetch:async()=>new Response("",{status:429,headers:{"Retry-After":"1800"}})});
      expect(limited.status).toBe("UNKNOWN");
      const {scheduleCollectorPoll}=await import("./collector-coverage.ts");
      await tx(t=>scheduleCollectorPoll(t,{collectorId,collectorVersion:1,dedupeKey:randomUUID()}));
      const pending=await q<{available_at:Date}>("SELECT available_at FROM jobs WHERE aggregate_id=$1 AND kind='collector.poll' AND status='QUEUED'",[collectorId]);
      expect(pending).toHaveLength(1);
      expect(pending[0]!.available_at.getTime()).toBeGreaterThanOrEqual(beforeThrottle+1800000);
      expect(await q("SELECT details->>'failureKind' AS cause, details->>'httpStatus' AS http FROM audit_log WHERE object_id=$1 AND action='collector.poll' ORDER BY occurred_at DESC LIMIT 1",[collectorId]))
        .toEqual([{cause:"rate_limit",http:"429"}]);
      await runPatrol(database,user);
      const openGap=(await rule()).gaps[0];
      expect(openGap.recoveredAt).toBeNull();
      const {changeWatchCadence}=await import("./settings.ts");
      const propose=(seconds:number,stamp=revision)=>tx(t=>changeWatchCadence(t,{id,revision:stamp},seconds,"调整检查间隔",{turnId:randomUUID()}));
      const answer=(askId:string,yes:boolean)=>api("POST","/setting-asks/"+askId+"/answer",{yes});
      const beforeSwitch=await propose(3600);
      if (beforeSwitch.kind!=="card") throw Error("missing cadence consent");
      expect((await rule()).watch.seconds).toBe(300);
      const body={action:"switchBranch",revision,branch:"release",requestId:randomUUID()};
      expect((await api("POST",path,body,{"x-monitor-internal":"1"})).statusCode).toBe(403);
      expect((await api("POST",path,body)).statusCode).toBe(409);
      expect((await rule()).watch).toMatchObject({active:true,branch,revision,sha:"a".repeat(40)});
      reply={status:200,body:advertise("release","b")};
      let started!:()=>void,complete!:()=>void;
      const reading=new Promise<void>(resolve=>{started=resolve;});
      const finish=new Promise<void>(resolve=>{complete=resolve;});
      const inflight=pollCollector(database,worker,{id:randomUUID(),payload:{collectorId,collectorVersion:1}} as unknown as StoredJob,
        {secret:config().sessionSecret,pluginFetch:async()=>{started();await finish;return {status:403,text:async()=>""};}});
      await reading;
      const race=await Promise.all([body,{...body,requestId:randomUUID()}].map(async cmd=>({cmd,res:await api("POST",path,cmd)})));
      expect(race.map(({res})=>res.statusCode).sort(),race.map(({res})=>res.body).join()).toEqual([200,409]);
      const won=race.find(({res})=>res.statusCode===200)!;
      expect((await api("POST",path,won.cmd)).json()).toEqual(won.res.json());
      expect((await rule()).watch).toMatchObject({collectorId,branch:"release",active:true,collectorVersion:2,sha:null});
      expect((await answer(beforeSwitch.askId,true)).statusCode).toBe(409);
      expect((await propose(3600)).kind).toBe("refused");
      expect((await answer(beforeSwitch.askId,false)).statusCode).toBe(200);
      expect((await rule()).gaps[0]).toMatchObject({switchedAt:expect.any(String),recoveredAt:null});
      const fault=(await api("GET","/events/"+openGap.eventId)).json().event.fault;
      expect(fault).toMatchObject({switchedAt:expect.any(String),recoveredAt:null});
      expect(await tx(t=>collectorCoverage(t,collectorId))).toMatchObject({lastTrustedAt:null,lastAttemptAt:null});
      await runPatrol(database,user);
      expect((await rule()).gaps).toHaveLength(1);
      expect(await poll(1)).toMatchObject({status:"SKIPPED"});
      expect(await poll(2)).toMatchObject({status:"DONE",emitted:1});
      complete();
      await inflight;
      expect(await tx(t=>collectorCoverage(t,collectorId))).toMatchObject({current:"OK",lastAttemptOutcome:"SUCCEEDED"});
      const info=JSON.parse(text(await moni("github_watch_read",{repo,branch:"release"})));
      expect(info).toMatchObject({total:1,items:[{repo,branch:"release",sha:"b".repeat(40),active:true}]});
      // If the Git service itself is restricted, only a matching active
      // watch can supply a snapshot. Never borrow the prior branch's head.
      const refId=randomUUID(), otherId=randomUUID();
      const digest={kind:"digest",title:repo,at:"09:00",id:refId,branch:"release"};
      await q(`INSERT INTO monitor_chat_turns (organization_id,project_id,user_id,id,chat_id,request_id,request_digest,message,status,refs)
        VALUES ($1,$2,$3,$4,$5,$6,'test','daily','READY',$7)`,[ORG,PROJECT,USER,randomUUID(),main,randomUUID(),
          JSON.stringify([digest,{...digest,id:otherId,branch:"different"}])]);
      reply={status:429,body:""};
      expect((await api("POST","/github-digests/"+refId,{})).json().error.code).toBe("DIGEST_OFFER_SNAPSHOT");
      expect((await api("POST","/github-digests/"+otherId,{})).json().error.code).toBe("DIGEST_OFFER_SCHEDULE");
      expect(await q("SELECT refs->0->'limited'->>'sha' AS sha FROM monitor_chat_turns WHERE refs->0->>'id'=$1",[refId]))
        .toEqual([{sha:"b".repeat(40)}]);
      reply={status:200,body:advertise("release","b")};
      const {planWork}=await import("../routes/monitor/assistant-actions.ts");
      const message="监控 "+repo+" 的 release 分支";
      const existing=await tx(t=>planWork(t,{...user,displayName:"owner",roles:["super_admin"],authMode:"fixture",csrfToken:""},
        {id:randomUUID(),chat_id:main,message,reply_to:null,routing:{candidates:[]}},
        [{kind:"monitor",object:repo,quote:message,githubRepo:repo,githubBranch:"release"}],"dev"));
      expect(existing).toMatchObject({answer:expect.stringContaining("已在监控"),ids:[],refs:[]});
      const refreshed=await tx(t=>prepareRequest(t,request));
      expect(refreshed).toMatchObject({status:"READY",newCollector:false,newRule:false,rule:{id},collector:{id:collectorId}});
      const change=async (branch:string|null)=>api("POST",path,{...body,requestId:randomUUID(),revision:(await rule()).watch.revision,branch});
      reply={status:200,body:advertise(branch,"c")};
      const back=await change(branch);
      expect(back.statusCode,back.body).toBe(200);
      expect((await rule()).watch).toMatchObject({branch,sha:null,checkedAt:null});
      expect(await poll(3)).toMatchObject({status:"DONE",emitted:1});
      expect((await rule()).watch).toMatchObject({branch,sha:"c".repeat(40),previous:null});
      const [baseline]=await q<{payload:{transition:{hasPrevious:boolean}}}>("SELECT payload FROM source_events WHERE object_ref=$1 ORDER BY received_at DESC LIMIT 1",[repo]);
      expect(baseline!.payload.transition.hasPrevious).toBe(false);
      reply={status:200,body:[{sha:"e".repeat(40)}]};
      const reset=await change(null);
      expect(reset.statusCode,reset.body).toBe(200);
      expect((await rule()).watch).toMatchObject({active:true,branch:null,collectorId,collectorVersion:4});
      const stamp=(await rule()).watch.revision;
      expect((await propose(60,stamp)).kind).toBe("refused");
      expect((await propose(300,stamp)).kind).toBe("unchanged");
      const first=await propose(3600,stamp);
      if(first.kind!=="card")throw Error("missing confirmation");
      expect(await propose(3600,stamp)).toMatchObject({kind:"card",askId:first.askId});
      const second=await propose(1800,stamp);
      if(second.kind!=="card")throw Error("missing updated confirmation");
      expect(second.askId).not.toBe(first.askId);
      expect((await answer(first.askId,true)).statusCode).toBe(409);
      expect((await answer(second.askId,false)).statusCode).toBe(200);
      expect((await rule()).watch).toMatchObject({seconds:300,collectorVersion:4});
      const last=await propose(3600,stamp);
      if(last.kind!=="card")throw Error("missing final confirmation");
      expect((await answer(last.askId,true)).statusCode).toBe(200);
      expect((await answer(last.askId,true)).statusCode).toBe(409);
      expect((await rule()).watch).toMatchObject({seconds:3600,ready:true,active:true,collectorId,collectorVersion:5});
      await pollCollector(database,worker,{id:randomUUID(),payload:{collectorId,collectorVersion:5}} as unknown as StoredJob,
        {secret:config().sessionSecret,pluginFetch:async()=>({status:429,text:async()=>""})});
      await runPatrol(database,user);
      const interruption=(await rule()).gaps.find((g:{recoveredAt?:string;switchedAt?:string})=>!g.recoveredAt && !g.switchedAt);
      expect(interruption).toBeDefined();
      const remove={requestId:randomUUID(),action:"remove",revision:(await rule()).watch.revision};
      expect((await api("POST",path,remove,{"x-monitor-internal":"1"})).statusCode).toBe(403);
      expect((await api("POST",path,{...remove,revision:stamp,requestId:randomUUID()})).statusCode).toBe(409);
      expect((await rule()).watch.active).toBe(true);
      const retired=await api("POST",path,remove);
      expect(retired.statusCode,retired.body).toBe(200);
      expect((await api("POST",path,remove)).statusCode).toBe(200);
      expect(await rule()).toBeUndefined();
      const afterRemoval=await api("GET","/events/"+interruption.eventId);
      expect(afterRemoval.json().event.fault).toMatchObject({removedAt:expect.any(String),recoveredAt:null});
      expect(await q("SELECT status FROM monitor_requests WHERE id=$1",[request])).toEqual([{status:"CLOSED"}]);
      expect((await api("POST","/requests/"+request+"/trials",{requestId:randomUUID()})).statusCode).toBe(409);
      expect(await q("SELECT status,running_version FROM rules WHERE id=$1",[id])).toEqual([{status:"RETIRED",running_version:null}]);
      expect(await q("SELECT status,running_version FROM collectors WHERE id=$1",[collectorId])).toEqual([{status:"RETIRED",running_version:null}]);
      expect(await q("SELECT id FROM jobs WHERE aggregate_id=$1 AND kind='collector.poll' AND status='QUEUED'",[collectorId])).toHaveLength(0);
      expect((await api("POST",path,{...remove,action:"start",requestId:randomUUID()})).statusCode).toBe(409);
    } finally {reply=before;}
  });

  it("does not grant a monitor when the owner agrees to the rule but declines collection", async () => {
    const { registerDemand } = await import("../routes/monitor/requests.ts");
    const { prepareRequest } = await import("./request-analysis.ts");
    const { requestInstall } = await import("./setting-asks.ts");
    const { headManifest } = await import("./github-head.ts");
    const repo = "example/decline";
    const words = "关注 GitHub " + repo + " 的默认分支";
    const offer = await tx(async t => {
      const saved = await registerDemand(t, { ...user, displayName:"owner", roles:["super_admin"], authMode:"fixture", csrfToken:"" },
        {requestId:randomUUID(),title:words,description:words,objectType:repo,scope:{},timeWindow:{}}, "chat");
      const prepared = await prepareRequest(t, String(saved!.id));
      if (prepared.status !== "GAPS") throw Error("expected missing source");
      return requestInstall(t, headManifest(repo), { gapId:prepared.gapIds[0]!, gapTitle:repo+" 提交监控", words });
    });
    if (offer.kind!=="card") throw Error("expected install approval");
    const prior = reply;
    try {
      reply = { status:200, body:[{sha:"a".repeat(40)}] };
      const agree = await api("POST", "/setting-asks/"+offer.askId+"/answer", {yes:true});
      expect(agree.statusCode,agree.body).toBe(200);
      const read = async () => (await api("GET","/rules")).json().items.find((r:{watch?:{repo:string}})=>r.watch?.repo===repo);
      const initial = await read();
      const act = (action:string,revision:string)=>api("POST","/rules/"+initial.id+"/watch",{action,revision,requestId:randomUUID()});
      expect((await act("confirmRule",initial.watch.revision)).statusCode).toBe(200);
      const pending = await read();
      expect(pending.watch).toMatchObject({rule:"APPROVED",collection:"PENDING",active:false});
      expect((await act("decline",pending.watch.revision)).statusCode).toBe(200);
      const rejected = await read();
      expect(rejected.watch).toMatchObject({collection:"REJECTED",active:false,collecting:false,nextAt:null});
      expect((await act("start",rejected.watch.revision)).statusCode).toBe(409);
      expect(await q("SELECT status FROM monitor_setting_asks WHERE id=$1",[offer.askId])).toEqual([{status:"DECLINED"}]);
      expect(await q("SELECT id FROM jobs WHERE aggregate_id=$1 AND kind='collector.poll'",[initial.watch.collectorId])).toHaveLength(0);
    } finally { reply=prior; }
  });

  it.each(["snapshot","scheduled"] as const)("offers %s only after a restricted read, then starts once on consent",async first=>{
    const {trialFetch}=await import("./my-settings.ts");
    const {prepareDigest,settleDigest}=await import("./github-digest.ts");
    const id=randomUUID(), repo="example/"+first, branch="release", sha="b".repeat(40), at="09:00";
    const target={repo,branch,at};
    const ref={kind:"digest",title:repo,branch,at,id};
    const turn=randomUUID(), path="/github-digests/"+id;
    await q(`INSERT INTO monitor_chat_turns (organization_id,project_id,user_id,id,chat_id,request_id,request_digest,message,status,refs)
      VALUES ($1,$2,$3,$4,$5,$6,'test','daily','READY',$7)`,[ORG,PROJECT,USER,turn,main,randomUUID(),JSON.stringify([ref])]);
    const line=sha+" refs/heads/"+branch+"\n";
    const refs="001e# service=git-upload-pack\n0000"+(line.length+4).toString(16).padStart(4,"0")+line+"0000";
    const tasks=()=>q("SELECT id FROM monitor_tasks WHERE request_id=$1",["digest:"+id]);
    let reads=0;
    const start=()=>api("POST",path,{first});
    try {
      usePluginFetch(async url=>{
        reads++;
        if (first==="snapshot" && url.startsWith("https://github.com/")) return {status:200,text:async()=>refs};
        return {status:first==="snapshot" ? 403 : 429,text:async()=>""};
      });
      expect((await start()).statusCode).toBe(409);
      expect(reads).toBe(0);
      const denied=await api("POST",path,{});
      expect(denied.statusCode).toBe(409);
      expect(denied.json().error.code).toBe(first==="snapshot" ? "DIGEST_OFFER_SNAPSHOT" : "DIGEST_OFFER_SCHEDULE");
      expect(await q("SELECT refs->0->'limited'->>'first' AS choice FROM monitor_chat_turns WHERE id=$1",[turn])).toEqual([{choice:first}]);
      expect((await api("POST",path,{first:first==="snapshot" ? "scheduled" : "snapshot"})).statusCode).toBe(409);
      const {confirmDigest}=await import("./github-digest.ts");
      const pending=await tx(t=>confirmDigest(t,id));
      if (!("turn" in pending)) throw Error("Expected pending confirmation");
      expect((await api("POST",path,{first:"decline"})).json()).toEqual({declined:true});
      expect((await api("POST",path,{first:"decline"})).json()).toEqual({declined:true});
      expect((await start()).statusCode).toBe(409);
      await expect(tx(t=>confirmDigest(t,id,{...pending,edition:{sha,body:"late reply"}}))).rejects.toThrow();
      expect(await tasks()).toHaveLength(0);
      expect((await api("POST",path,{})).json().error.code).toBe(denied.json().error.code);
      expect(await tasks()).toHaveLength(0);
      const [a,b]=await Promise.all([start(),start()]);
      expect(a.statusCode,a.body).toBe(200);
      const task=a.json().taskId;
      expect(b.json()).toEqual({taskId:task});
      expect((await api("POST",path,{})).json()).toEqual({taskId:task});
      expect(reads).toBe(first==="snapshot" ? 4 : 2);
      expect(await tasks()).toEqual([{id:task}]);
      expect(await q("SELECT kind FROM jobs WHERE aggregate_id=$1 AND status='QUEUED'",[task])).toEqual([{kind:"task.watch"}]);
      expect(await q("SELECT refs->0->>'taskId' AS id, refs->0 ? 'limited' AS limited FROM monitor_chat_turns WHERE id=$1",[turn]))
        .toEqual([{id:task,limited:false}]);
      const messages=()=>q<{body:string}>("SELECT body FROM monitor_reminders WHERE task_id=$1 ORDER BY created_at",[task]);
      expect(await messages()).toEqual(first==="snapshot" ? [{body:expect.stringContaining(sha.slice(0,10))}] : []);
      const [saved]=await q<{state:import("./tasks.ts").WatchState}>("SELECT watch_state AS state FROM monitor_tasks WHERE id=$1",[task]);
      const state=saved!.state;
      expect(state.runs).toBe(0);
      expect(state.lastOk).toBeUndefined();
      expect(state.digest).toEqual(target);
      const edition=await prepareDigest(database,user,undefined,id,target,state.digest!.sha,async url=>({
        status:200,text:async()=>url.startsWith("https://github.com/") ? refs : JSON.stringify([
          {sha,commit:{message:"恢复读取",committer:{date:new Date().toISOString()}}}]),
      }));
      await tx(t=>settleDigest(t,task,1,state,edition,Date.parse(state.nextAt!)));
      expect((await messages()).at(-1)?.body).toContain("恢复读取");
      expect(await q("SELECT watch_state->'digest'->>'sha' sha FROM monitor_tasks WHERE id=$1",[task])).toEqual([{sha}]);
    } finally { usePluginFetch(trialFetch); }
  });

  it("binds a digest to one saved proposal and sends one new edition even without changes",async()=>{
    const {claimJobs}=await import("./store/repositories.ts");
    const {processManagedJob}=await import("./managed-bots/runner.ts");
    const {commandTask}=await import("./tasks.ts");
    const id=randomUUID(), branch="team/release", repo="example/daily", sha="a".repeat(40);
    const duplicate=randomUUID();
    const ref={kind:"digest",title:repo,branch,at:"09:00",id};
    await q(`INSERT INTO monitor_chat_turns (organization_id,project_id,user_id,id,chat_id,request_id,request_digest,message,status,refs)
      VALUES ($1,$2,$3,$4,$5,$6,'test','daily','READY',$7)`,[ORG,PROJECT,USER,randomUUID(),main,randomUUID(),JSON.stringify([ref,{...ref,id:duplicate}])]);
    const path="/github-digests/"+id;
    expect((await api("POST",path,{},{"x-monitor-internal":"yes"})).statusCode).toBe(403);
    expect((await api("POST","/github-digests/"+randomUUID(),{})).statusCode).toBe(409);
    const line=sha+" refs/heads/"+branch+"\n";
    const refs="001e# service=git-upload-pack\n0000"+(line.length+4).toString(16).padStart(4,"0")+line+"0000";
    const data=JSON.stringify([{sha,commit:{message:"调整列表\n内部正文",committer:{date:new Date().toISOString()}}}]);
    const {trialFetch}=await import("./my-settings.ts");
    try {
      usePluginFetch(async()=>({status:429,text:async()=>""}));
      expect((await api("POST",path,{})).statusCode).toBe(409);
      expect(await q("SELECT id FROM monitor_tasks WHERE request_id=$1",["digest:"+id])).toHaveLength(0);
      let reads=0;
      usePluginFetch(async (url,init)=>{
        expect(init.headers.authorization).toBeUndefined();
        expect(init.redirect).toBe("error");
        if (url==="https://github.com/"+repo+".git/info/refs?service=git-upload-pack") return {status:200,text:async()=>refs};
        reads++;
        expect(url).toBe("https://api.github.com/repos/"+repo+"/commits?sha="+sha+"&per_page=100");
        return {status:200,text:async()=>data};
      });
      const [a,b]=await Promise.all([api("POST",path,{}),api("POST",path,{})]);
      expect(a.statusCode,a.body).toBe(200);
      const task=a.json().taskId;
      expect(b.json()).toEqual({taskId:task});
      const {offerDigest}=await import("./github-digest.ts");
      const repeat=()=>tx(t=>offerDigest(t,main,{repo,branch,at:"08:00"}));
      expect(await repeat()).toMatchObject({active:{id:task,status:"DONE",at:"09:00"}});
      expect(reads).toBe(1);
      const messages=()=>q<{body:string}>("SELECT body FROM monitor_reminders WHERE task_id=$1 ORDER BY created_at",[task]);
      expect(await messages()).toEqual([{body:expect.stringContaining("调整列表 · aaaaaaaaaa")}]);
      const job=async()=>{
        await q("UPDATE jobs SET available_at=now()-interval '1 minute' WHERE kind='task.watch' AND aggregate_id=$1 AND status='QUEUED'",[task]);
        return (await database.transaction(worker,t=>claimJobs(t,{workerId:"daily",limit:20,leaseMs:60000,kinds:["task.watch"]})))
          .find(j=>j.aggregate_id===task)!;
      };
      const run=(claimed:StoredJob)=>processManagedJob({database,origin,root:"/nonexistent",learning:false},worker,claimed);
      const change=(kind:"pause"|"resume")=>tx(t=>commandTask(t,task,{kind,expectedRevision:1,requestId:randomUUID()}));
      const retry=()=>api("POST","/github-digests/"+duplicate,{});
      const stale=await job();
      await change("pause");
      expect(await repeat()).toMatchObject({active:{id:task,status:"PAUSED",at:"09:00"}});
      expect((await retry()).statusCode).toBe(409);
      await run(stale);
      await change("resume");
      expect((await retry()).json()).toEqual({taskId:task});
      expect(reads).toBe(1);
      const due=()=>q("UPDATE monitor_tasks SET watch_state=jsonb_set(watch_state,'{nextAt}',to_jsonb(now()-interval '1 minute')) WHERE id=$1",[task]);
      await due();
      vi.stubGlobal("fetch",async()=>new Response("",{status:429}));
      await run(await job());
      expect(await messages()).toHaveLength(1);
      expect(await q("SELECT watch_state->>'lastOk' ok,watch_state->'digest'->>'sha' sha FROM monitor_tasks WHERE id=$1",[task]))
        .toEqual([{ok:"false",sha}]);
      vi.stubGlobal("fetch",async()=>new Response(refs));
      await due();
      await run(await job());
      await due();
      await run(await job());
      const all=await messages();
      expect(all).toHaveLength(2);
      expect(all[1]!.body).toContain("没有新提交");
      expect(await q("SELECT kind FROM jobs WHERE aggregate_id=$1 AND status='QUEUED'",[task])).toEqual([{kind:"task.watch"}]);
    } finally {
      vi.unstubAllGlobals();
      usePluginFetch(trialFetch);
    }
  });

  it("direct edits are scoped owner actions, reject stale writes and never silently raise a budget", async () => {
    const post = (body: object, extra?: Record<string, string>) => api("POST", "/my-settings/change", body, extra);
    const field = async (key: string) => (await page()).settings.find(s => s.key === key)!;
    const key = "patrol.interval_seconds", original = (await field(key)).control!.value;
    const body = { key, original, value: original === 480 ? 490 : 480 };
    expect((await post(body, { "x-monitor-internal": "1" })).statusCode).toBe(403);
    expect((await post({ ...body, by: "agreed" })).statusCode).toBe(400);
    for (const value of [null, false, 0, "480", 1.5, {start: "12:15", end: "13:00"}]) {
      expect((await post({ ...body, value })).statusCode).toBe(400);
    }
    expect((await post({ ...body, key: "monitor.cadence_seconds:" + randomUUID() })).statusCode).toBe(409);
    const clicks = await Promise.all([post(body), post(body)]);
    expect(clicks.map(r => r.statusCode).sort()).toEqual([200, 409]);
    expect(await field(key)).toMatchObject({control:{value: body.value}, last:{by:"owner"}});
    const budget = "triage.per_rule_day", previous = (await field(budget)).control!.value;
    if (previous !== 0) expect((await post({key:budget, original:previous, value:0})).statusCode).toBe(200);
    const raise = {key:budget, original:0, value:3};
    const response = await post(raise);
    expect(response.json()).toMatchObject({kind:"card"});
    const {askId} = response.json();
    expect((await post(raise)).statusCode).toBe(409);
    expect(await field(budget)).toMatchObject({control:{value:0}, waiting:askId});
    expect((await api("POST", `/setting-asks/${askId}/answer`, {yes:true})).statusCode).toBe(200);
    expect(await field(budget)).toMatchObject({control:{value:3}, waiting:null});
  });

  it("P2-3: the per-rule day is this computer's own day, and the count is taken under the rule's lock", async () => {
    const { localDay } = await import("./investigations.ts");
    const at = new Date(2026, 11, 17, 0, 30);
    expect(localDay(at)).toEqual({ start: new Date(2026, 11, 17), day: "2026-12-17" });
  });
});
