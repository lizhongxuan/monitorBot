// Memory line L3 (docs/个人助理/MonitorBot记忆与学习设计方案.md §4): a turn the planner hands to the main Bot (personal
// mode, chat.ts's ConcurrentMessages callback) carries the owner card for the business project the message names, as data,
// and only when this thread has not had this card yet (R0d: it carried every preference on every turn, never a project's).
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Actor } from "../../monitor/domain.ts";
import { seedLocalFixture } from "../../monitor/seed.ts";
import { isDisposableTestDatabaseUrl } from "../../monitor/test-database.ts";
import { MonitorDatabase } from "../../monitor/store/database.ts";
import { applyMigrations } from "../../monitor/store/migrations.ts";
import type { StoreTransaction } from "../../monitor/store/types.ts";
import { ensureMainSession } from "../../monitor/tasks.ts";
import { savePreference } from "../../monitor/memory/preferences.ts";
import { OWNER_CARD_HEAD } from "../../monitor/memory/owner-memory.ts";
import { beginRouting } from "./concurrent-messages.ts";
import { mainBotMessage, PREFERENCE_HINT } from "./chat.ts";

const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const ORG = "00000000-0000-4000-8000-000000000001";
const PROJECT = "00000000-0000-4000-8000-000000000101";
const user = { organizationId: ORG, projectId: PROJECT, userId: "fixture-super-admin" };
const actor: Actor = { ...user, displayName: "测试", roles: ["super_admin"], authMode: "fixture", csrfToken: "" };

describe.skipIf(!isDisposableTestDatabaseUrl(databaseUrl))("L3: the owner card on a turn handed to the main Bot", () => {
  const schema = "meml3card_" + randomUUID().replaceAll("-", "");
  const pool = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + schema });
  const database = new MonitorDatabase(pool);
  const tx = <T>(work: (t: StoreTransaction) => Promise<T>) => database.transaction(user, work);
  let chat = "";
  const turn = (message: string) => tx(async t => (await beginRouting(t, actor, { chat, bot: "dev", message, requestId: randomUUID(),
    digest: "a".repeat(64), semantic: true, primary: true, targets: [] })).routingId);
  const handed = async (message: string, thread: string | null, preference = false) =>
    tx(async t => mainBotMessage(t, await turn(message), thread, message, preference));

  beforeAll(async () => {
    await pool.query("CREATE SCHEMA " + schema);
    await applyMigrations(pool);
    await seedLocalFixture(pool);
    chat = await tx(ensureMainSession);
    await tx(t => savePreference(t, { topic: "称呼", value: "称呼主人为「李老板」", project: "" }, "chat"));
    await tx(t => savePreference(t, { topic: "结果格式", value: "结果都用 CSV 文件", project: "" }, "chat"));
    await tx(t => savePreference(t, { topic: "结果格式", value: "甲项目的结果用 Excel", project: "甲" }, "chat"));
  }, 30_000);
  afterAll(async () => {
    try { await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE"); } finally { await database.close(); }
  });

  it("a new thread gets the card; the same card is not sent again; a changed card is sent once, marked as replacing the old", async () => {
    const first = await handed("帮我写一段周报", null);
    expect(first.startsWith("帮我写一段周报\n\n" + OWNER_CARD_HEAD)).toBe(true);
    expect(first).toContain("李老板");
    expect(first).toContain("结果都用 CSV 文件");
    expect(await handed("再短一点", "th-1")).toBe("再短一点");
    await tx(t => savePreference(t, { topic: "表头", value: "表头用中文", project: "" }, "chat"));
    const changed = await handed("再加一段", "th-1");
    expect(changed).toContain("主人档案有更新，从这条起以下面为准，之前附过的作废。");
    expect(changed).toContain("表头用中文");
    expect(await handed("好", "th-1")).toBe("好");
  });

  it("the card is the one of the business project the message names (as chat.ts:535 does), and a saving turn keeps its hint", async () => {
    const own = await handed("甲项目的周报结果用什么格式", "th-1");
    expect(own).toContain("甲项目的结果用 Excel");
    expect(own).not.toContain("结果都用 CSV 文件");
    const saving = await handed("以后都叫我王总", "th-1", true);
    expect(saving.endsWith("\n\n" + PREFERENCE_HINT)).toBe(true);
  });
});
