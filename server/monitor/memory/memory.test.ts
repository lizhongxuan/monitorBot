import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AppConfig } from "../../config.ts";
import { createMonitorApp } from "../../main.ts";
import { ALWAYS_CONFIRM, answerTaskConfirmation, requestGrant, revokeGrant, type Evaluation } from "../authorization.ts";
import { seedLocalFixture } from "../seed.ts";
import { MonitorDatabase } from "../store/database.ts";
import { applyMigrations } from "../store/migrations.ts";
import type { StoreTransaction } from "../store/types.ts";
import { isDisposableTestDatabaseUrl } from "../test-database.ts";
import { oneItemGoal } from "../ledger/test-fixtures.ts";
import { delegateDecision, delegationFor, normalizePattern, patternDigest, recordDecision, type DecisionRecord } from "./decisions.ts";
import type { DecisionPatternView, MemoryPage, PreferenceView } from "../../../web/monitor/src/memory-contract.ts";
import { recall, remember, type MemoryItem } from "./owner-memory.ts";
import { ensureMainSession } from "../tasks.ts";
import { rememberedAnswer, withPreferences } from "../../routes/monitor/chat.ts";

const auto: Evaluation = { decision: "auto", reason: "在任务文件夹内", grantIds: [] };
const ask: Evaluation = { decision: "ask", reason: "超出授权范围：/etc", grantIds: [] };
const pattern = normalizePattern({ project: "orders", action: "question.export-format", conditions: { source: "erp" }, impact: "task-folder" });
let n = 0;
const rec = (itemRef: string, choice: string, extra: Partial<DecisionRecord> = {}): DecisionRecord =>
  ({ id: "r" + String(++n).padStart(3, "0"), itemRef, choice, source: "user", decidedAt: new Date(Date.UTC(2026, 11, 15, 0, n)), ...extra });
const ctx = (history: DecisionRecord[], extra: object = {}) => ({ action: { kind: "develop" }, pattern, itemRef: "S4", history, ...extra });

describe("PA-08 chat wiring (R4 integration)", () => {
  const pref = (topic: string, value: string, project = ""): PreferenceView =>
    ({ id: randomUUID(), topic, value, project, source: "settings", kind: "preference", use: "说话", sensitive: false, status: "active", createdAt: "", updatedAt: "" });
  it("adds saved preferences after the message, never before it, and answers 'what do you remember' from them", () => {
    expect(withPreferences("导出订单", [])).toBe("导出订单");
    const sent = withPreferences("导出订单", [pref("报表格式", "CSV"), pref("时区", "CST", "orders")]);
    expect(sent.startsWith("导出订单\n\n")).toBe(true);
    expect(sent).toContain("- 报表格式：CSV");
    expect(sent).toContain("（适用 orders）");
    expect(rememberedAnswer([])).toContain("还没有记住");
    expect(rememberedAnswer([pref("报表格式", "CSV")])).toContain("- 报表格式：CSV");
  });
});

describe("PA-08 delegation rule (pure)", () => {
  it("delegates the fourth independent matter after three identical explicit answers, with the three bases", () => {
    const three = [rec("S1", "CSV"), rec("S2", "CSV"), rec("S3", "CSV")];
    expect(delegateDecision(auto, ctx(three.slice(0, 2)))).toMatchObject({ delegate: false, basis: [] });
    const d = delegateDecision(auto, ctx(three));
    expect(d).toMatchObject({ delegate: true, choice: "CSV" });
    expect(d.basis.map(b => b.itemRef)).toEqual(["S3", "S2", "S1"]);
  });

  it("never turns ask into auto and never delegates the per-use actions", () => {
    const three = [rec("S1", "同意"), rec("S2", "同意"), rec("S3", "同意")];
    expect(delegateDecision(ask, ctx(three))).toMatchObject({ delegate: false });
    for (const kind of ALWAYS_CONFIRM) {
      expect(delegateDecision(auto, ctx(three, { action: { kind } })).delegate, kind).toBe(false);
      expect(delegateDecision(auto, ctx(three, { pattern: { ...pattern, action: kind } })).delegate, kind).toBe(false);
    }
  });

  it("stops at once when the owner chooses differently, and counts again from there", () => {
    const h = [rec("S1", "CSV"), rec("S2", "CSV"), rec("S3", "CSV"), rec("S4", "Excel")];
    expect(delegateDecision(auto, ctx(h, { itemRef: "S5" }))).toMatchObject({ delegate: false });
    h.push(rec("S5", "Excel"), rec("S6", "Excel"));
    expect(delegateDecision(auto, ctx(h, { itemRef: "S7" }))).toMatchObject({ delegate: true, choice: "Excel" });
  });

  it("ignores delegated answers, the current matter, revokes and stale task versions", () => {
    const h = [rec("S1", "CSV"), rec("S2", "CSV"), rec("S4", "CSV", { source: "delegated" })];
    expect(delegateDecision(auto, ctx(h, { itemRef: "S5" })).delegate).toBe(false);
    const three = [rec("S1", "CSV"), rec("S2", "CSV"), rec("S3", "CSV")];
    expect(delegateDecision(auto, ctx(three, { itemRef: "S3" })).reason).toBe("这件事你已经决定过");
    expect(delegateDecision(auto, ctx(three, { revokedAt: new Date(three[1]!.decidedAt.getTime() + 1) })).delegate).toBe(false);
    expect(delegateDecision(auto, ctx(three, { revokedAt: new Date(three[0]!.decidedAt.getTime() - 1) })).delegate).toBe(true);
    const stale = [rec("S1", "CSV"), rec("S2", "CSV", { stale: true }), rec("S3", "CSV"), rec("S5", "CSV")];
    expect(delegateDecision(auto, ctx(stale, { itemRef: "S6" })).delegate).toBe(false);
  });

  it("treats another project, condition or impact as another pattern", () => {
    const d = patternDigest(pattern);
    expect(patternDigest(normalizePattern({ ...pattern, conditions: { source: "erp" } }))).toBe(d);
    expect(patternDigest(normalizePattern({ ...pattern, project: "billing" }))).not.toBe(d);
    expect(patternDigest(normalizePattern({ ...pattern, conditions: { source: "crm" } }))).not.toBe(d);
    expect(patternDigest(normalizePattern({ ...pattern, impact: "shared" }))).not.toBe(d);
    expect(() => normalizePattern({ ...pattern, extra: 1 })).toThrow();
    expect(() => normalizePattern({ ...pattern, project: "a\nb" })).toThrow();
  });
});

const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const ORG = "00000000-0000-4000-8000-000000000001";
const PROJECT = "00000000-0000-4000-8000-000000000101";
const USER = "fixture-super-admin";
const user = { organizationId: ORG, projectId: PROJECT, userId: USER };

describe.skipIf(!isDisposableTestDatabaseUrl(databaseUrl))("PA-08 memory on the local database", () => {
  const schema = "pa08_test_" + randomUUID().replaceAll("-", "");
  const options = "-c search_path=" + schema;
  let pool = new Pool({ connectionString: databaseUrl, options });
  let database = new MonitorDatabase(pool);
  let app: Awaited<ReturnType<typeof createMonitorApp>>;
  let headers: Record<string, string>;
  const config = (): AppConfig => ({ nodeEnv: "test", host: "127.0.0.1", port: 4170, databaseUrl: databaseUrl!, localFixtureAuth: true,
    sessionSecret: "pa08-test-only-session-secret-12345678901234567890", botApiRateLimit: 100, botApiRateWindowMs: 60_000 });
  async function start() {
    app = await createMonitorApp({ database, webRoot: "/nonexistent", config: config() });
    const res = await app.inject({ method: "POST", url: "/api/monitor/fixture-login", payload: { identityId: USER } });
    headers = { cookie: String(res.headers["set-cookie"]).split(";")[0]!, "x-csrf-token": res.json().csrfToken as string };
  }
  const api = (method: "GET" | "POST" | "PATCH", url: string, payload?: object) =>
    app.inject({ method, url: "/api/monitor/memory" + url, headers, ...(payload ? { payload } : {}) });
  const tx = <T>(work: (t: StoreTransaction) => Promise<T>) => database.transaction(user, work);
  async function newTask(): Promise<string> {
    const id = randomUUID();
    await tx(async t => {
      await oneItemGoal(t, id);
      await t.query(`INSERT INTO monitor_tasks(organization_id,project_id,user_id,id,request_id,request_digest,title,bot_id,goal_id)
        VALUES ($1,$2,$3,$4,$5,'d','测试任务','dev',$4)`, [ORG, PROJECT, USER, id, randomUUID()]);
    });
    return id;
  }
  const decide = (p: object, itemRef: string, choice: string, taskId?: string) =>
    api("POST", "/decisions", { pattern: p, itemRef, choice, ...(taskId ? { taskId } : {}) });
  const patterns = async () => (await api("GET", "/decisions")).json<{ items: DecisionPatternView[] }>().items;

  beforeAll(async () => {
    await pool.query("CREATE SCHEMA " + schema);
    await applyMigrations(pool);
    await seedLocalFixture(pool);
    await start();
  }, 30_000);
  afterAll(async () => {
    if (app) await app.close();
    try { await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE"); } finally { await database.close(); }
  });

  it("remembers a preference once and keeps it across a restart, where it can be read, changed and deleted", async () => {
    const created = await api("POST", "/preferences", { topic: "报表格式", value: "CSV，UTF-8 带表头" });
    expect(created.statusCode).toBe(201);
    const again = await api("POST", "/preferences", { topic: "报表格式", value: "CSV，UTF-8 带表头" });
    expect(again.statusCode).toBe(200);
    expect(again.json().preference.id).toBe(created.json().preference.id);
    await api("POST", "/preferences", { topic: "提醒时间", value: "工作日 9 点后", project: "orders" });

    // Restart: a new pool, database and app read the same rows.
    await app.close();
    await database.close();
    pool = new Pool({ connectionString: databaseUrl, options });
    database = new MonitorDatabase(pool);
    await start();
    let items = (await api("GET", "/preferences")).json<{ items: PreferenceView[] }>().items;
    expect(items.map(p => [p.topic, p.value, p.project]).sort()).toEqual([["报表格式", "CSV，UTF-8 带表头", ""], ["提醒时间", "工作日 9 点后", "orders"]]);
    const id = items.find(p => p.topic === "报表格式")!.id;
    const changed = await api("PATCH", "/preferences/" + id, { value: "Excel" });
    expect(changed.json().preference).toMatchObject({ id, value: "Excel" });
    expect((await api("PATCH", "/preferences/" + id, { topic: "提醒时间", project: "orders" })).statusCode).toBe(409);
    expect((await api("PATCH", "/preferences/" + id, { colour: "red" })).statusCode).toBe(400);
    expect((await api("POST", "/preferences/" + id + "/delete", {})).json()).toEqual({ deleted: true });
    expect((await api("POST", "/preferences/" + id + "/delete", {})).statusCode).toBe(404);
    items = (await api("GET", "/preferences")).json<{ items: PreferenceView[] }>().items;
    expect(items.map(p => p.topic)).toEqual(["提醒时间"]);
    // Memory L1: 删除 is a forget (7 days to put it back, §5.3); the row is gone from every prompt at once.
    expect((await api("GET", "/items")).json<MemoryPage>().forgotten.map(p => p.id)).toEqual([id]);
    const audit = await tx(t => t.query<{ action: string }>("SELECT action FROM audit_log WHERE object_type='preference' ORDER BY occurred_at"));
    expect(audit.rows.map(r => r.action)).toEqual(["memory.preference.created", "memory.preference.updated", "memory.preference.created",
      "memory.preference.updated", "memory.preference.forgotten"]);
    // Cleared for the page test below, which expects no forgotten item at first.
    await tx(t => t.query("DELETE FROM monitor_preferences WHERE id=$1", [id]));
    // Another user sees none of it.
    const login = await app.inject({ method: "POST", url: "/api/monitor/fixture-login", payload: { identityId: "fixture-admin" } });
    const other = await app.inject({ method: "GET", url: "/api/monitor/memory/preferences",
      headers: { cookie: String(login.headers["set-cookie"]).split(";")[0]! } });
    expect(other.statusCode).toBe(200);
    expect(other.json().items).toEqual([]);
  });

  it("counts a repeated submission of one matter once, delegates the fourth inside the scope and keeps the three bases", async () => {
    const p = { project: "orders", action: "question.export-format", conditions: { source: "erp" }, impact: "task-folder" };
    const tasks = [await newTask(), await newTask(), await newTask(), await newTask()];
    expect((await decide(p, "S1", "CSV", tasks[0])).statusCode).toBe(201);
    for (let i = 0; i < 3; i++) expect((await decide(p, "S1", "CSV", tasks[0])).json()).toMatchObject({ counted: false, changed: false });
    expect((await decide(p, "S2", "CSV", tasks[1])).statusCode).toBe(201);
    const pending = await tx(t => delegationFor(t, auto, { action: { kind: "develop" }, pattern: p, itemRef: "S4", taskId: tasks[3] }));
    expect(pending).toMatchObject({ delegate: false });
    expect(pending.reason).toContain("已连续 2 次");
    await decide(p, "S3", "CSV", tasks[2]);
    // Out of scope: still asks, even with three matching answers.
    expect(await tx(t => delegationFor(t, ask, { action: { kind: "develop" }, pattern: p, itemRef: "S4" }))).toMatchObject({ delegate: false });
    const d = await tx(t => delegationFor(t, auto, { action: { kind: "develop" }, pattern: p, itemRef: "S4", taskId: tasks[3] }));
    expect(d).toMatchObject({ delegate: true, choice: "CSV" });
    expect(d.basis.map(b => b.itemRef)).toEqual(["S3", "S2", "S1"]);
    // Asking again for the same matter returns the same delegation, not a second one.
    const twice = await tx(t => delegationFor(t, auto, { action: { kind: "develop" }, pattern: p, itemRef: "S4", taskId: tasks[3] }));
    expect(twice.recordId).toBe(d.recordId);
    const [view] = (await patterns()).filter(v => v.pattern.action === "question.export-format");
    expect(view!.streak).toMatchObject({ ready: true, choice: "CSV", count: 3 });
    const delegated = view!.records.filter(r => r.source === "delegated");
    expect(delegated).toHaveLength(1);
    expect(delegated[0]!.basis!.map(b => b.itemRef)).toEqual(["S3", "S2", "S1"]);
    const audit = await tx(t => t.query<{ details: { basis: string[] } }>("SELECT details FROM audit_log WHERE action='memory.decision.delegated'"));
    expect(audit.rows[0]!.details.basis).toHaveLength(3);
    // Another project or condition shares nothing.
    for (const other of [{ ...p, project: "billing" }, { ...p, conditions: { source: "crm" } }])
      expect((await tx(t => delegationFor(t, auto, { action: { kind: "develop" }, pattern: other, itemRef: "S9" }))).delegate).toBe(false);
  });

  it("stops at once on a reverse choice, a forget, a revoke and a new task version", async () => {
    const p = { project: "orders", action: "question.rework", impact: "task-folder" };
    const tasks = [await newTask(), await newTask(), await newTask(), await newTask()];
    const three = async (choice: string, prefix: string) => {
      for (let i = 0; i < 3; i++) await decide(p, prefix + i, choice, tasks[i]);
    };
    const next = () => tx(t => delegationFor(t, auto, { action: { kind: "develop" }, pattern: p, itemRef: "next-" + randomUUID() }));
    await three("返工", "a");
    expect((await next()).delegate).toBe(true);
    // The owner changes their answer on one of the same matters: it counts once, and reuse stops.
    expect((await decide(p, "a2", "接受", tasks[2])).json()).toMatchObject({ counted: false, changed: true });
    expect((await next()).delegate).toBe(false);
    await three("接受", "b");
    expect((await next())).toMatchObject({ delegate: true, choice: "接受" });

    // Revoking a grant voids every decision before it (024's monitor_grants.revoked_at).
    const confirmation = await tx(t => requestGrant(t, { taskId: tasks[3]!, kind: "action", scope: { action: "query" } }));
    const { grantId } = await tx(t => answerTaskConfirmation(t, tasks[3]!, confirmation.id, { behavior: "allow" }));
    expect((await next()).delegate).toBe(true);
    await tx(t => revokeGrant(t, grantId!, "我收回了"));
    const afterRevoke = await next();
    expect(afterRevoke).toMatchObject({ delegate: false });
    await three("接受", "c");
    expect((await next()).delegate).toBe(true);

    // A new version of a task a basis belonged to voids it (024's trigger also revokes that task's grants).
    await tx(t => t.query("UPDATE monitor_tasks SET revision=revision+1 WHERE id=$1", [tasks[1]]));
    expect((await next()).delegate).toBe(false);
    // Three new answers, recorded on the current versions, count again.
    await three("接受", "d");
    expect((await next()).delegate).toBe(true);
  });

  it("forgets a pattern so nothing is rebuilt, and never delegates the four per-use kinds after three approvals", async () => {
    const p = { project: "orders", action: "question.forget-me", impact: "task-folder" };
    for (const item of ["f1", "f2", "f3"]) await decide(p, item, "是");
    const digest = patternDigest(normalizePattern(p));
    expect((await tx(t => delegationFor(t, auto, { action: { kind: "test" }, pattern: p, itemRef: "f4" }))).delegate).toBe(true);
    expect((await api("POST", "/decisions/" + digest + "/forget", {})).json()).toMatchObject({ deleted: 4 });
    expect((await patterns()).some(v => v.digest === digest)).toBe(false);
    expect((await tx(t => delegationFor(t, auto, { action: { kind: "test" }, pattern: p, itemRef: "f5" }))).delegate).toBe(false);
    expect((await api("POST", "/decisions/" + digest + "/forget", {})).statusCode).toBe(404);

    for (const action of ["code.merge", "production.release", "scope.expand", "alert.criteria.change", "alert.recipient.change"]) {
      const merge = { project: "orders", action, impact: "main" };
      for (const item of ["m1", "m2", "m3"]) await decide(merge, item, "同意");
      const fourth = await tx(t => delegationFor(t, auto, { action: { kind: action }, pattern: merge, itemRef: "m4" }));
      expect(fourth, action).toMatchObject({ delegate: false, reason: "这类操作必须每次由你确认，不按以往决定代办" });
      const view = (await patterns()).find(v => v.pattern.action === action)!;
      expect(view.alwaysConfirm).toBe(true);
    }
  });

  it("memory L1 settings page: what moni keeps by kind, with the owner's words and where; forget, put back, and the same counts as recall", async () => {
    const chat = await tx(ensureMainSession);
    const turn = randomUUID();
    const keep = (message: string, items: Omit<MemoryItem, "contact">[]) =>
      tx(t => remember(t, { items: items.map(i => ({ ...i, contact: "无" as const })), chatId: chat, turnId: turn, message, by: "chat" }));
    await keep("你叫我李老板", [{ kind: "name", topic: "称呼", value: "李老板", quote: "你叫我李老板" }]);
    const diet = (await keep("我不吃香菜", [{ kind: "preference", topic: "饮食", value: "不吃香菜", quote: "我不吃香菜" }])).saved[0]!;
    await keep("我在关注油价", [{ kind: "focus", topic: "关注", value: "油价", quote: "我在关注油价" }]);
    await tx(t => t.query(`INSERT INTO monitor_preferences (organization_id,project_id,user_id,id,topic,value,source,kind,status,quote)
      VALUES ($1,$2,$3,$4,'AI 大事件','AI 大事件','records','focus','candidate','你点了记下（来自 3 件任务）')`, [ORG, PROJECT, USER, randomUUID()]));
    const page = async () => (await api("GET", "/items")).json<MemoryPage>();
    let view = await page();
    expect(view.name).toMatchObject({ kind: "name", value: "李老板", quote: "你叫我李老板", chatId: chat, turnId: turn, source: "chat" });
    expect(view.preferences.map(p => p.topic)).toEqual(expect.arrayContaining(["饮食", "提醒时间"]));
    expect(view.focus.map(p => p.topic)).toEqual(["油价"]);
    expect(view.candidates.map(p => p.topic)).toEqual(["AI 大事件"]);
    expect(view.forgotten).toEqual([]);
    expect(view.counts).toEqual((await tx(recall)).counts);
    // 撤回 on a row goes through the one revoke card (/my-settings/revoke) with the row's key.
    expect(view.preferences.find(p => p.id === diet.id)!.key).toBe(diet.key);

    expect((await api("POST", `/items/${diet.id}/forget`, {})).json()).toMatchObject({ forgotten: { id: diet.id, label: "饮食" } });
    expect((await api("POST", `/items/${diet.id}/forget`, {})).statusCode).toBe(404);
    view = await page();
    const gone = view.forgotten.find(p => p.id === diet.id)!;
    expect(gone).toMatchObject({ status: "forgotten", topic: "饮食" });
    expect(Date.parse(gone.restoreBy!) - Date.parse(gone.forgottenAt!)).toBe(7 * 86_400_000);
    expect(view.counts).toMatchObject({ forgotten: 1, preference: view.preferences.length });
    expect((await api("POST", `/items/${diet.id}/restore`, {})).json()).toMatchObject({ item: { id: diet.id, status: "active" } });
    expect((await api("POST", `/items/${diet.id}/restore`, {})).statusCode).toBe(404);
    // Not over one said after it, and not past 7 days.
    await api("POST", `/items/${diet.id}/forget`, {});
    await keep("我不吃葱", [{ kind: "preference", topic: "饮食", value: "不吃葱", quote: "我不吃葱" }]);
    expect((await api("POST", `/items/${diet.id}/restore`, {})).statusCode).toBe(409);
    await tx(t => t.query("DELETE FROM monitor_preferences WHERE id<>$1 AND topic='饮食'", [diet.id]));
    await tx(t => t.query("UPDATE monitor_preferences SET forgotten_at=clock_timestamp()-interval '8 days' WHERE id=$1", [diet.id]));
    expect((await api("POST", `/items/${diet.id}/restore`, {})).statusCode).toBe(409);

    // 改 may set where a preference applies; anything else is refused.
    const tip = view.preferences.find(p => p.topic === "提醒时间")!;
    expect((await api("PATCH", "/preferences/" + tip.id, { use: "交付" })).json().preference).toMatchObject({ use: "交付" });
    expect((await api("PATCH", "/preferences/" + tip.id, { use: "随便" })).statusCode).toBe(400);
    // The page's words never go past the do-not-remember list either.
    expect((await api("POST", "/preferences", { topic: "银行卡", value: "6222021234567890123" })).statusCode).toBe(400);

    const login = await app.inject({ method: "POST", url: "/api/monitor/fixture-login", payload: { identityId: "fixture-admin" } });
    const otherHeaders = { cookie: String(login.headers["set-cookie"]).split(";")[0]!, "x-csrf-token": login.json().csrfToken as string };
    const other = await app.inject({ method: "GET", url: "/api/monitor/memory/items", headers: otherHeaders });
    expect(other.json<MemoryPage>()).toMatchObject({ preferences: [], focus: [], forgotten: [], counts: { active: 0 } });
    // L1a re-check §3: another member's row key opens no card for them; it is not theirs to take back.
    const mine = (await page()).preferences.find(p => p.topic === "提醒时间")!;
    // With a change of their own, a card could open for them: it must not.
    expect((await app.inject({ method: "POST", url: "/api/monitor/memory/preferences", headers: otherHeaders,
      payload: { topic: "回复风格", value: "先说结论" } })).statusCode).toBe(201);
    const stranger = await app.inject({ method: "POST", url: "/api/monitor/my-settings/revoke", headers: otherHeaders, payload: { key: mine.key } });
    expect(stranger.statusCode).toBe(409);
    expect((await pool.query(`SELECT 1 FROM ${schema}.monitor_revoke_cards WHERE user_id='fixture-admin'`)).rowCount).toBe(0);
    expect((await app.inject({ method: "POST", url: "/api/monitor/my-settings/revoke", headers, payload: { key: mine.key } })).statusCode).toBe(200);
  });

  it("L1a second re-check over HTTP (feat/memory-live e8fba8a http-recheck.mjs): private items, numbers and contacts, names, a 名字 topic", async () => {
    const login = await app.inject({ method: "POST", url: "/api/monitor/fixture-login", payload: { identityId: "fixture-operator" } });
    const h = { cookie: String(login.headers["set-cookie"]).split(";")[0]!, "x-csrf-token": login.json().csrfToken as string };
    const post = (payload: object) => app.inject({ method: "POST", url: "/api/monitor/memory/preferences", headers: h, payload });
    // D6 A: a private item is kept, marked private (the main Bot's only), never refused for it.
    const rows: Array<[object, number | "private"]> = [
      // 1: private, said in words the list did not know; the work talk around them
      [{ topic: "家人", value: "我爸得了癌症，在做化疗" }, "private"], [{ topic: "近况", value: "我最近失业了，手头很紧" }, "private"],
      [{ topic: "家里", value: "我跟老婆分开住了" }, "private"], [{ topic: "身体", value: "我有痛风，海鲜不能吃" }, "private"],
      [{ topic: "家里", value: "孩子在实验小学读书" }, "private"], [{ topic: "房贷", value: "每月房贷 8000" }, "private"],
      [{ topic: "排班", value: "医院排班表用 Excel" }, 201], [{ topic: "工资条格式", value: "工资条按部门分 sheet" }, 201],
      [{ topic: "工资表", value: "我们这个月的工资表格式用 Excel" }, 201], [{ topic: "药品库存表格式", value: "药品库存表用 Excel，表头用中文" }, 201],
      // 2: numbers and contacts
      [{ topic: "订单查询", value: "订单号 2024121912345678 的格式按这个来" }, 201], [{ topic: "快递", value: "快递单号 773012345678901 那种格式" }, 201],
      [{ topic: "编号", value: "编号格式像 110101199003071234" }, 201], [{ topic: "备注", value: "110101199003071233" }, 400],
      [{ topic: "银行卡", value: "卡号 6222 0212 3456 7890 123" }, 400],
      [{ topic: "小陈的手机", value: "小陈的手机 13812345678" }, 400], [{ topic: "小陈电话", value: "小陈电话 13812345678" }, 400],
      [{ topic: "小陈住址", value: "小陈住在朝阳区建国路 8 号" }, 400],
      // Third re-check (L1a-recheck2.md §2.3): by shape, kept only when clearly the owner's.
      [{ topic: "手机", value: "13812345678" }, 400], [{ topic: "邮箱", value: "boss@example.com" }, 400],
      [{ topic: "联系51", value: "小陈 13812345678" }, 400], [{ topic: "联系", value: "老王住朝阳区建国路 8 号" }, 400],
      [{ topic: "联系", value: "Tom's email: tom@abc.com" }, 400], [{ topic: "联系80", value: "发票邮箱 invoice@corp.com" }, 201],
      [{ topic: "我的手机", value: "13812345678" }, 201],
      // §2.1 untagged on the page: the backstop marks them private
      [{ topic: "条目6", value: "表哥得了白血病" }, "private"], [{ topic: "家里", value: "老婆刚生了二胎" }, "private"],
    ];
    for (const [payload, want] of rows) {
      const r = await post(payload);
      if (want !== "private") expect(r.statusCode, JSON.stringify(payload)).toBe(want);
      else expect([[200, 201].includes(r.statusCode), r.json().preference?.sensitive], JSON.stringify(payload)).toEqual([true, true]);
    }
    // 3: names said in more ways (the page's 称呼)
    const name = async () => (await app.inject({ method: "GET", url: "/api/monitor/memory/items", headers: h })).json<MemoryPage>().name?.value;
    for (const [value, want] of [["叫我老李", "老李"], ["主人叫王总", "王总"], ["叫主人李老板", "李老板"], ["称呼主人为「李老板」", "李老板"],
      ["以后就叫我李老板吧。", "李老板"], ["希望被称为周老师", "周老师"], ["我叫张三", "张三"], ["主人希望被称为王总", "王总"],
      ["你可以叫我小王", "小王"], ["主人让我叫他张总", "张总"], ["王总（本姓王，之前说的李老板作废）", "王总"], ["李老板", "李老板"]]) {
      expect([200, 201]).toContain((await post({ topic: "称呼", value })).statusCode);
      expect(await name(), value).toBe(want);
    }
    // 4: a topic with 名字 in it is a preference; a second name-like topic by PATCH is refused
    const file = await post({ topic: "文件名字", value: "文件名字都加上日期" });
    expect([file.json().preference.kind, await name()]).toEqual(["preference", "李老板"]);
    const other = (await post({ topic: "汇报顺序", value: "先说结论" })).json().preference.id;
    expect((await app.inject({ method: "PATCH", url: "/api/monitor/memory/preferences/" + other, headers: h, payload: { topic: "叫法" } })).statusCode).toBe(409);
    // The page's name field says kind=name outright.
    expect((await post({ topic: "怎么叫我", value: "叫我王总", kind: "name" })).json().preference).toMatchObject({ kind: "name", value: "王总" });
    expect((await post({ topic: "备注", value: "x", kind: "focus" })).statusCode).toBe(400);
  });

  it("refuses bad input and other people's tasks", async () => {
    const p = { project: "orders", action: "question.x", impact: "task-folder" };
    expect((await decide({ ...p, secret: 1 }, "x", "y")).statusCode).toBe(400);
    expect((await decide(p, "x", "y", randomUUID())).statusCode).toBe(404);
    expect((await api("POST", "/decisions", { pattern: p, itemRef: "x", choice: "y", source: "delegated" })).statusCode).toBe(400);
    expect((await api("POST", "/decisions/" + "0".repeat(64) + "/forget", {})).statusCode).toBe(404);
  });
});
