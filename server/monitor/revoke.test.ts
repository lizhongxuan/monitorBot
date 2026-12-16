import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AppConfig } from "../config.ts";
import { createMonitorApp } from "../main.ts";
import { savePreference } from "./memory/preferences.ts";
import { seedLocalFixture } from "./seed.ts";
import { MonitorDatabase } from "./store/database.ts";
import { applyMigrations } from "./store/migrations.ts";
import type { StoreTransaction } from "./store/types.ts";
import { isDisposableTestDatabaseUrl } from "./test-database.ts";
import { ensureMainSession } from "./tasks.ts";
import { NOTHING_TO_REVOKE, REVOKE_PROMPT, type RevokeCardView } from "../../web/monitor/src/revoke-contract.ts";

const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const ORG = "00000000-0000-4000-8000-000000000001";
const PROJECT = "00000000-0000-4000-8000-000000000101";
const USER = "fixture-super-admin";
const user = { organizationId: ORG, projectId: PROJECT, userId: USER };

describe.skipIf(!isDisposableTestDatabaseUrl(databaseUrl))("D5 revoke on the local database", () => {
  const schema = "d5_test_" + randomUUID().replaceAll("-", "");
  const pool = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + schema });
  const database = new MonitorDatabase(pool);
  let app: Awaited<ReturnType<typeof createMonitorApp>>;
  let headers: Record<string, string>;
  let main: string;
  const config = (): AppConfig => ({ nodeEnv: "test", host: "127.0.0.1", port: 4171, databaseUrl: databaseUrl!, localFixtureAuth: true,
    sessionSecret: "d5-test-only-session-secret-1234567890123456789012", botApiRateLimit: 100, botApiRateWindowMs: 60_000 });
  const tx = <T>(work: (t: StoreTransaction) => Promise<T>) => database.transaction(user, work);
  const call = (method: "GET" | "POST", url: string, payload?: object) =>
    app.inject({ method, url: "/api/monitor" + url, headers, ...(payload ? { payload } : {}) });
  const say = (message: string) => call("POST", "/chats/messages", { chatId: main, message, requestId: randomUUID() });
  const cards = async () => (await call("GET", `/chats/${main}/revoke-cards`)).json<{ items: RevokeCardView[] }>().items;
  const value = async (topic: string) => (await pool.query<{ value: string }>(
    `SELECT value FROM ${schema}.monitor_preferences WHERE user_id = $1 AND topic = $2`, [USER, topic])).rows[0]?.value;

  beforeAll(async () => {
    await pool.query("CREATE SCHEMA " + schema);
    await applyMigrations(pool);
    await seedLocalFixture(pool);
    app = await createMonitorApp({ database, webRoot: "/nonexistent", config: config() });
    const res = await app.inject({ method: "POST", url: "/api/monitor/fixture-login", payload: { identityId: USER } });
    headers = { cookie: String(res.headers["set-cookie"]).split(";")[0]!, "x-csrf-token": res.json().csrfToken as string };
    main = await tx(ensureMainSession);
  }, 60_000);
  afterAll(async () => {
    if (app) await app.close();
    try { await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE"); } finally { await database.close(); }
  });

  it("D2/D3 routes: the 细查记录 starts empty; deciding or correcting something that is not there is refused", async () => {
    expect((await call("GET", "/triage")).json()).toEqual({ title: "核查助手 · 细查记录", items: [] });
    expect((await call("POST", `/triage/${randomUUID()}/decide`, { choice: "risk" })).statusCode).toBe(404);
    expect((await call("POST", `/triage/${randomUUID()}/decide`, { choice: "maybe" })).statusCode).toBe(400);
    expect((await call("POST", `/proxy-answers/${randomUUID()}/correct`, { answer: "x", requestId: "proxy-fix-" + randomUUID() })).statusCode).toBe(404);
    expect((await call("POST", `/proxy-answers/${randomUUID()}/correct`, { answer: "", requestId: "proxy-fix-" + randomUUID() })).statusCode).toBe(400);
    expect((await call("GET", `/tasks/${randomUUID()}/proxy-answers`)).json()).toEqual({ items: [] });
  });

  it("with nothing to revoke, moni says so and opens no card", async () => {
    expect((await say("不对")).statusCode).toBeLessThan(300);
    const chat = (await call("GET", `/chats/${main}`)).json<{ messages: Array<{ role: string; content: string }> }>();
    expect(chat.messages.at(-1)).toMatchObject({ role: "ASSISTANT", content: NOTHING_TO_REVOKE });
    expect(await cards()).toEqual([]);
  });

  it("a preference change is revoked once, not listed again, and can be restored", async () => {
    await tx(t => savePreference(t, { topic: "报表格式", value: "Excel" }));
    await tx(t => savePreference(t, { topic: "报表格式", value: "CSV" }));
    await tx(t => savePreference(t, { topic: "时区", value: "CST" }));
    expect((await say("改回去。")).statusCode).toBeLessThan(300);
    const [card] = await cards();
    expect(card).toMatchObject({ status: "OPEN" });
    expect(card!.items.map(i => i.what)).toEqual(["记住「时区」：CST", "「报表格式」从「Excel」改成「CSV」"]);
    expect(card!.picked).toBe(card!.items[0]!.key);
    const report = card!.items[1]!;
    const done = await call("POST", `/revoke-cards/${card!.id}/revoke`, { key: report.key });
    expect(done.statusCode).toBe(200);
    expect(done.json().notice).toContain("已撤回");
    expect(await value("报表格式")).toBe("Excel");
    // A second click on the same card does nothing more.
    expect((await call("POST", `/revoke-cards/${card!.id}/revoke`, { key: report.key })).statusCode).toBe(409);

    // A new "不对" no longer lists the revoked change, and the revoke is not a change of its own.
    await say("不对");
    const [, next] = await cards();
    expect(next!.items.map(i => i.what)).toEqual(["记住「时区」：CST"]);

    // Another "不对" supersedes the open card: only one is open at a time.
    await say("撤回");
    const all = await cards();
    expect(all.map(c => c.status)).toEqual(["REVOKED", "SUPERSEDED", "OPEN"]);
    const stale = await call("POST", `/revoke-cards/${all[1]!.id}/revoke`, { key: all[1]!.items[0]!.key });
    expect(stale.statusCode).toBe(409);
    expect(stale.body).toContain("新卡");

    const restored = await call("POST", `/revocations/${all[0]!.revocation!.id}/restore`, {});
    expect(restored.statusCode).toBe(200);
    expect(await value("报表格式")).toBe("CSV");
    expect((await call("POST", `/revocations/${all[0]!.revocation!.id}/restore`, {})).statusCode).toBe(409);
  });

  it("revoking a created preference removes it; declining keeps it", async () => {
    await say("不对");
    const open = (await cards()).find(c => c.status === "OPEN")!;
    expect((await call("POST", `/revoke-cards/${open.id}/decline`, {})).statusCode).toBe(200);
    expect(await value("时区")).toBe("CST");
    await say("不对");
    const card = (await cards()).find(c => c.status === "OPEN")!;
    const zone = card.items.find(i => i.what.includes("时区"))!;
    expect((await call("POST", `/revoke-cards/${card.id}/revoke`, { key: zone.key })).statusCode).toBe(200);
    expect(await value("时区")).toBeUndefined();
  });

  it("an ordinary sentence with 不对 in it is not a revoke", async () => {
    const before = (await cards()).length;
    await say("不对劲，帮我查一下").catch(() => undefined);
    expect((await cards()).length).toBe(before);
    const chat = (await call("GET", `/chats/${main}`)).json<{ messages: Array<{ role: string; content: string }> }>();
    expect(chat.messages.filter(m => m.content === REVOKE_PROMPT).length).toBe(before);
  });
});
