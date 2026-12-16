// D8 说着改设置, D9 数据来源插件（含通知渠道）, D10「我的设置」 (roles plan), with 定法 14-23 and red lines 11-18.
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AppConfig } from "../config.ts";
import { createMonitorApp } from "../main.ts";
import { seedLocalFixture } from "./seed.ts";
import { MonitorDatabase } from "./store/database.ts";
import { applyMigrations } from "./store/migrations.ts";
import type { StoreTransaction } from "./store/types.ts";
import { isDisposableTestDatabaseUrl } from "./test-database.ts";
import { ensureMainSession } from "./tasks.ts";
import { checkSetting, inQuietHours, pickMonitor, settingNumber, type PollMonitor } from "./settings.ts";
import { seal, unseal, validateManifest, upgradeCategories } from "./plugins.ts";
import { usePluginFetch } from "./my-settings.ts";
import { pendingDecisions, tellNotice } from "./notice-reminders.ts";
import { queueChannelSend } from "./channels.ts";
import { enqueuePatrol, patrolBucket } from "./patrol.ts";
import { modelBudgetLeft } from "./model-budget.ts";
import { issueTaskKey, issueToken, gatewayEnv } from "./tools/gateway.ts";
import { versionTools } from "./tools/handlers.ts";
import { canSwitch } from "./tool-prefs.ts";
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
  endpoints: [{ method: "POST", url: "https://open.feishu.example/open-apis/im/v1/messages", sender: "server-only",
    params: { receive_id_type: "open_id", receive_id: "ou_7d8a6e" } }],
  needs: ["FEISHU_APP_ID", "FEISHU_APP_SECRET"],
  auth: { type: "feishu_tenant_token", url: "https://open.feishu.example/open-apis/auth/v3/tenant_access_token/internal", appId: "FEISHU_APP_ID", appSecret: "FEISHU_APP_SECRET" },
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
      return { status: reply.status, text: async () => JSON.stringify(reply.body) };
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
    expect(await q("SELECT outcome FROM monitor_channel_sends WHERE plugin_id='quietch' AND ref=$1", ["reminder:" + line!.id])).toEqual([{ outcome: "SKIPPED_QUIET" }]);
    await tx(t => queueChannelSend(t, { ref: "alert:x", tier: "alert", title: "支付监控 · 单笔 8800 元", quiet: true }));
    await tx(t => queueChannelSend(t, { ref: "decision:x", tier: "decision", title: "等你决定", quiet: true }));
    expect(await q("SELECT ref, outcome FROM monitor_channel_sends WHERE plugin_id='quietch' AND tier<>'notice' ORDER BY ref"))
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
    expect(blocked).toMatchObject({ objectKey: "api_call", taskId: task.id, yes: "打开它", no: "换个做法" });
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
    expect((await asks()).find(a => a.id === card.id)).toMatchObject({ stage: "draft", status: "OPEN", title: "GitHub 监控草稿等你审" });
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
    const up = JSON.parse(text(await moni("plugin_manage", { action: "install", manifest: { ...GITHUB, version: 2, provides: { ...GITHUB.provides, fields: ["sha"] } } })));
    expect(up.status).toBe("needs_owner");
    expect((await asks()).find(a => a.kind === "plugin.upgrade")!.categories).toContain("alert.criteria.change");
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
    // The "飞书加好了" line itself and one test message, both through the server's own path.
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
    const blocked = (await asks()).find(a => a.kind === "tool.blocked" && a.objectKey === "code_write" && a.status === "OPEN")!;
    expect(blocked).toMatchObject({ taskId: t.id, yes: "打开它", no: "换个做法" });
    // moni cannot turn it on; the owner's 打开它 does, and the next write card passes the switch.
    expect((await api("POST", "/tools/code_write/switch", { off: false }, { "x-monitor-internal": "x" })).statusCode).toBe(403);
    expect((await api("POST", `/setting-asks/${blocked.id}/answer`, { yes: true })).statusCode).toBe(200);
    expect(await tx(x => nativeRefusal(x, write, { id: t.id }))).toBeUndefined();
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
    expect(calls.map(c => c.url)).toEqual([FEISHU_APP.auth.url, "https://open.feishu.example/open-apis/im/v1/messages?receive_id_type=open_id"]);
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
});
