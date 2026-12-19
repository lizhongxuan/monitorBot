import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AppConfig } from "../config.ts";
import { createMonitorApp } from "../main.ts";
import { savePreference } from "./memory/preferences.ts";
import { forget, ownerCard, remember, type MemoryItem } from "./memory/owner-memory.ts";
import { liveChanges, openRevokeCard, restoreRevocation, revokeChange } from "./revoke.ts";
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

  // Opens cards without a 不对 in the chat, so it runs after the test above that counts both.
  it("memory L1: a forget is on the card for 7 days and taking it back puts the item back; a remembered item comes back whole", async () => {
    const turn = randomUUID();
    const keep = (message: string, items: Omit<MemoryItem, "contact">[]) =>
      tx(t => remember(t, { items: items.map(i => ({ ...i, contact: "无" as const })), chatId: main, turnId: turn, message, by: "chat" }));
    const open = async (pin: string) => {
      const id = (await tx(t => openRevokeCard(t, { chatId: main, turnId: turn, pin })))!;
      return (await cards()).find(c => c.id === id)!;
    };
    const name = (await keep("你叫我李老板", [{ kind: "name", topic: "称呼", value: "李老板", quote: "你叫我李老板" }])).saved[0]!;
    const forgot = await tx(t => forget(t, { topic: "称呼", quote: "忘掉我的称呼", chatId: main, turnId: turn }));
    const gone = "forgotten" in forgot ? forgot.forgotten[0]! : undefined;
    // The forget is a change of its own, named by its kind, never by the old value.
    let card = await open(gone!.key);
    const item = card.items.find(i => i.key === gone!.key)!;
    expect(item.what).toBe("忘掉「称呼」");
    expect(card.items.map(i => i.what).join("\n")).not.toContain("李老板");
    expect(card.picked).toBe(gone!.key);
    const taken = await tx(t => revokeChange(t, card.id, gone!.key, false));
    expect((await tx(t => ownerCard(t, {}))).card.主人的称呼).toBe("李老板");
    // Not listed again; 恢复 forgets it again.
    expect((await tx(liveChanges)).map(c => c.key)).not.toContain(gone!.key);
    await tx(t => restoreRevocation(t, taken.revocationId, false));
    expect((await tx(t => ownerCard(t, {}))).card.主人的称呼).toBeUndefined();
    // A forget is not put back over a name said after it.
    const again = await tx(liveChanges);
    const forgetAgain = again.find(c => c.objectId === name.id)!;
    expect(forgetAgain.what).toBe("忘掉「称呼」");
    await keep("叫我王总", [{ kind: "name", topic: "称呼", value: "王总", quote: "叫我王总" }]);
    card = await open(forgetAgain.key);
    await expect(tx(t => revokeChange(t, card.id, forgetAgain.key, false))).rejects.toMatchObject({ statusCode: 409 });
    // Past 7 days a forget is not on the card any more.
    await tx(t => t.query("UPDATE monitor_preferences SET forgotten_at=clock_timestamp()-interval '8 days' WHERE id=$1", [name.id]));
    expect((await tx(liveChanges)).map(c => c.objectId)).not.toContain(name.id);

    // 撤回 right after 记住 takes it out; 恢复 brings back its kind, use, project and where it was said.
    const diet = (await keep("我不吃香菜", [{ kind: "preference", topic: "饮食", value: "不吃香菜", quote: "我不吃香菜" }])).saved[0]!;
    card = await open(diet.key);
    const out = await tx(t => revokeChange(t, card.id, diet.key, false));
    expect(await value("饮食")).toBeUndefined();
    await tx(t => restoreRevocation(t, out.revocationId, false));
    expect((await pool.query(`SELECT kind,use,subject_project,chat_id,turn_id,status FROM ${schema}.monitor_preferences WHERE id=$1`, [diet.id])).rows[0])
      .toEqual({ kind: "preference", use: "生活", subject_project: "", chat_id: main, turn_id: turn, status: "active" });
    // The owner's words stay out of the revocations and the audit trail (§7).
    const copies = await pool.query<{ t: string }>(`SELECT before_value::text || after_value::text AS t FROM ${schema}.monitor_revocations
      UNION ALL SELECT details::text FROM ${schema}.audit_log WHERE action LIKE 'revoke.%' OR action LIKE 'memory.%'`);
    for (const words of ["你叫我李老板", "我不吃香菜", "叫我王总"]) expect(copies.rows.map(r => r.t).join("\n")).not.toContain(words);
  });

});
