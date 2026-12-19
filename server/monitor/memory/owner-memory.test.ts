// Memory line L1 (docs/个人助理/MonitorBot记忆与学习设计方案.md §2, §3, §5, §7, §11.1): the owner's memory in MonitorBot's
// own table. Migration 101 adds kind / status / quote / where said / use / sensitive / forgotten_at to monitor_preferences.
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedLocalFixture } from "../seed.ts";
import { isDisposableTestDatabaseUrl } from "../test-database.ts";
import { MonitorDatabase } from "../store/database.ts";
import { applyMigrations } from "../store/migrations.ts";
import type { StoreTransaction } from "../store/types.ts";
import { listPreferences, preferencesFor, savePreference } from "./preferences.ts";
import { briefPreferences, forget, forgetAll, forgottenTurns, MEMORY_LINES, ownerCard, PRIVATE_ITEMS, recall, remember, type MemoryItem } from "./owner-memory.ts";
import { listDecisions, recordDecision } from "./decisions.ts";
import { knownProjects } from "../provenance.ts";
import { liveChanges } from "../revoke.ts";
import { mySettings } from "../my-settings.ts";
import { acceptTask, ensureMainSession } from "../tasks.ts";
import { recordProxyAnswer } from "../proxy-answer.ts";
import { toolSweep } from "../tools/sweeps.ts";

const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const ORG = "00000000-0000-4000-8000-000000000001";
const PROJECT = "00000000-0000-4000-8000-000000000101";
const user = { organizationId: ORG, projectId: PROJECT, userId: "fixture-super-admin" };

describe.skipIf(!isDisposableTestDatabaseUrl(databaseUrl))("L1 memory store (local database)", () => {
  const schema = "meml1_" + randomUUID().replaceAll("-", "");
  const pool = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + schema });
  const database = new MonitorDatabase(pool);
  const tx = <T>(work: (t: StoreTransaction) => Promise<T>) => database.transaction(user, work);
  const owner = [ORG, PROJECT, user.userId];

  beforeAll(async () => {
    await pool.query("CREATE SCHEMA " + schema);
    await applyMigrations(pool);
    await seedLocalFixture(pool);
  }, 30_000);
  afterAll(async () => {
    try { await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE"); } finally { await database.close(); }
  });

  it("migration 101: a forgotten item sits beside the active one of the same topic, and no reader sees it", async () => {
    // A forgotten 结果格式 of project 乙 (its row stays 7 days so it can be put back), and the active one.
    await tx(t => t.query(`INSERT INTO monitor_preferences (organization_id,project_id,user_id,id,subject_project,topic,value,source,kind,status,forgotten_at,quote)
      VALUES ($1,$2,$3,$4,'乙','结果格式','乙的结果用 Excel','chat','preference','forgotten',clock_timestamp(),'乙项目的结果用 Excel')`, [...owner, randomUUID()]));
    await tx(t => savePreference(t, { topic: "结果格式", value: "乙的结果用 CSV", project: "乙" }, "chat"));
    // One more forgotten row of a project nobody else names.
    await tx(t => t.query(`INSERT INTO monitor_preferences (organization_id,project_id,user_id,id,subject_project,topic,value,source,kind,status,forgotten_at)
      VALUES ($1,$2,$3,$4,'丙','饮食','不吃香菜','chat','preference','forgotten',clock_timestamp())`, [...owner, randomUUID()]));
    expect((await tx(listPreferences)).items.map(p => p.value)).toEqual(["乙的结果用 CSV"]);
    expect((await tx(t => preferencesFor(t, "乙"))).map(p => p.value)).toEqual(["乙的结果用 CSV"]);
    expect(await tx(knownProjects)).toEqual(["乙"]);
    // The revoke card lists a forget as 忘掉「topic」 (L1 block 3), never with the value forgotten.
    const changes = (await tx(liveChanges)).filter(c => c.type === "preference");
    expect(changes.map(c => c.before.value).filter(Boolean)).toEqual(["乙的结果用 CSV"]);
    expect(changes.map(c => c.what).sort()).toEqual(["忘掉「结果格式」", "忘掉「饮食」", "记住「结果格式」：乙的结果用 CSV"].sort());
    expect(changes.map(c => c.what).join("\n")).not.toMatch(/Excel|香菜/);
    expect((await tx(t => mySettings(t))).preferences.map(p => p.value)).toEqual(["乙的结果用 CSV"]);
  });

  it("migration 101: one name per member, the columns and their checks", async () => {
    const cols = (await pool.query<{ column_name: string }>(`SELECT column_name FROM information_schema.columns
      WHERE table_schema=$1 AND table_name='monitor_preferences'`, [schema])).rows.map(r => r.column_name);
    for (const c of ["kind", "status", "quote", "chat_id", "turn_id", "previous_quote", "use", "sensitive", "forgotten_at", "used_at"]) expect(cols).toContain(c);
    const insert = (extra: string, values: unknown[]) => tx(t => t.query(`INSERT INTO monitor_preferences (organization_id,project_id,user_id,id,topic,value,source${extra})
      VALUES ($1,$2,$3,$4,${values.map((_, i) => "$" + (i + 5)).join(",")})`, [...owner, randomUUID(), ...values]));
    await insert(",kind", ["称呼", "称呼主人为「李老板」", "chat", "name"]);
    await expect(insert(",kind", ["叫法", "称呼主人为「王总」", "chat", "name"])).rejects.toThrow();
    // A forgotten one needs its time; the source may now be records (D4 B's 〔记下〕).
    await expect(insert(",status", ["饮食2", "x", "chat", "forgotten"])).rejects.toThrow();
    await insert(",kind", ["关注", "AI 大事件", "records", "focus"]);
  });
});

describe.skipIf(!isDisposableTestDatabaseUrl(databaseUrl))("L1 remember, forget, recall and the owner card (local database)", () => {
  const schema = "meml1b_" + randomUUID().replaceAll("-", "");
  const pool = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + schema });
  const database = new MonitorDatabase(pool);
  const tx = <T>(work: (t: StoreTransaction) => Promise<T>) => database.transaction(user, work);
  let chat = "";
  /** One owner turn in the main chat, as the planner would see it. */
  const said = async (message: string, answer = "") => {
    const id = randomUUID();
    await tx(t => t.query(`INSERT INTO monitor_chat_turns (organization_id,project_id,user_id,id,chat_id,request_id,request_digest,message,answer,status)
      VALUES ($1,$2,$3,$4,$5,$6,'d',$7,$8,'READY')`, [ORG, PROJECT, user.userId, id, chat, randomUUID(), message, answer || null]));
    return id;
  };
  // The planner sends contact on every item; 无 unless a case says whose.
  const keep = async (message: string, items: Array<Omit<MemoryItem, "contact"> & Partial<Pick<MemoryItem, "contact">>>) => {
    const turnId = await said(message);
    return { turnId, ...await tx(t => remember(t, { items: items.map(i => ({ ...i, contact: i.contact ?? "无" })), chatId: chat, turnId, message, by: "chat" })) };
  };
  const row = (id: string) => tx(async t => (await t.query("SELECT * FROM monitor_preferences WHERE id=$1", [id])).rows[0]!);

  beforeAll(async () => {
    await pool.query("CREATE SCHEMA " + schema);
    await applyMigrations(pool);
    await seedLocalFixture(pool);
    chat = await tx(ensureMainSession);
  }, 30_000);
  afterAll(async () => {
    try { await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE"); } finally { await database.close(); }
  });

  it("D6, decided A: a private item is kept for the main Bot only", () => {
    expect(PRIVATE_ITEMS).toBe("main-only");
  });

  it("remember: a name, then a new one replaces it with the old words kept; the owner's words are where they were said", async () => {
    const first = await keep("你叫我李老板吧", [{ kind: "name", topic: "称呼", value: "李老板", quote: "你叫我李老板" }]);
    expect(first.refused).toEqual([]);
    expect(first.saved).toMatchObject([{ kind: "name", topic: "称呼", value: "李老板", reply: "好，以后叫你李老板。", receipt: "记住了 · 称呼：李老板 · 撤回" }]);
    expect(await row(first.saved[0]!.id)).toMatchObject({ kind: "name", status: "active", quote: "你叫我李老板", chat_id: chat, turn_id: first.turnId, source: "chat" });
    const again = await keep("其实我姓王，叫我王总", [{ kind: "name", topic: "称呼", value: "王总", quote: "叫我王总" }]);
    expect(again.saved).toMatchObject([{ id: first.saved[0]!.id, reply: "好，以后叫你王总。", receipt: "改了 · 称呼：李老板 → 王总 · 撤回" }]);
    expect(await row(first.saved[0]!.id)).toMatchObject({ value: "王总", previous_value: "李老板", quote: "叫我王总", previous_quote: "你叫我李老板",
      turn_id: again.turnId });
    expect((await tx(t => ownerCard(t, {}))).card.主人的称呼).toBe("王总");
  });

  it("remember: the quote must be the owner's own words of that turn (trimmed, full and half width alike), else nothing is kept", async () => {
    const wide = await keep("以后结果都给我ＣＳＶ文件", [{ kind: "preference", topic: "结果格式", value: "结果都用 CSV 文件", quote: " 以后结果都给我CSV文件 " }]);
    expect(wide.saved).toMatchObject([{ topic: "结果格式", reply: "记住了：结果都用 CSV 文件。", receipt: "记住了 · 结果格式：结果都用 CSV 文件 · 撤回" }]);
    expect(await row(wide.saved[0]!.id)).toMatchObject({ use: "交付", sensitive: false, kind: "preference" });
    const made = await keep("帮我把两张表合起来", [{ kind: "preference", topic: "表头", value: "表头用中文", quote: "表头都用中文" }]);
    expect(made.saved).toEqual([]);
    expect(made.refused).toMatchObject([{ why: "quote" }]);
    expect(made.refused[0]!.line).toBeUndefined();
  });

  it("the do-not-remember list: secrets, ID and card numbers, other people's contacts, unasked private items (A), one-off asks, questions, guesses", async () => {
    const no = async (message: string, item: Partial<MemoryItem> = {}) =>
      (await keep(message, [{ kind: "preference", topic: "备注", value: message, quote: message, ...item }])).refused[0];
    const SECRET_LINE = "这个我不记：密码、证件号、卡号和别人的联系方式都不存。";
    expect(await no("记住我的密码是 abc12345")).toMatchObject({ why: "secret", line: SECRET_LINE });
    expect(await no("记住我的身份证号 110101199003071234")).toMatchObject({ why: "secret", line: SECRET_LINE });
    expect(await no("记住这张卡 6222 0212 3456 7890 123")).toMatchObject({ why: "secret", line: SECRET_LINE });
    expect(await no("记住验证码 482913")).toMatchObject({ why: "secret" });
    expect(await no("记住小陈的手机号 13812345678")).toMatchObject({ why: "contact", line: SECRET_LINE });
    expect(await no("记住小陈的邮箱 chen@example.com")).toMatchObject({ why: "contact", line: SECRET_LINE });
    expect(await no("记住小陈住在朝阳区建国路 8 号")).toMatchObject({ why: "contact" });
    // D6 A: tagged private and not asked for in this turn, it is not kept, and the reply does not say it was.
    expect(await no("我最近在看牙医", { topic: "看牙", sensitive: "健康" })).toMatchObject({ why: "private", line: MEMORY_LINES.unsaid });
    // Asked for, it is kept, marked private.
    const peanut = await keep("记住我对花生过敏", [{ kind: "preference", topic: "健康", value: "对花生过敏", quote: "我对花生过敏", sensitive: "健康" }]);
    expect(await row(peanut.saved[0]!.id)).toMatchObject({ sensitive: true });
    expect(await no("这次用英文写")).toMatchObject({ why: "once" });
    expect(await no("我叫什么？", { kind: "name", topic: "称呼" })).toMatchObject({ why: "question" });
    expect(await no("假如我是王总", { kind: "name", topic: "称呼" })).toMatchObject({ why: "guess" });
    // The owner's own contact may be kept; 「好吗」 after a clear ask is not a question.
    expect((await keep("记住我的邮箱是 boss@example.com", [{ kind: "preference", topic: "我的邮箱", value: "boss@example.com", quote: "我的邮箱是 boss@example.com",
      contact: "自己" }])).saved).toHaveLength(1);
    expect((await keep("以后先说结论，好吗？", [{ kind: "preference", topic: "怎么跟你说事", value: "先说结论", quote: "以后先说结论，好吗？" }])).saved)
      .toMatchObject([{ topic: "怎么跟你说事" }]);
    // At most three items at once; nothing refused is in the store.
    const four = await keep("记住：甲、乙、丙、丁", ["甲", "乙", "丙", "丁"].map(x => ({ kind: "preference" as const, topic: "项" + x, value: x, quote: x })));
    expect([four.saved.length, four.refused.map(r => r.why)]).toEqual([3, ["invalid"]]);
    const values = (await tx(t => t.query<{ value: string }>("SELECT value FROM monitor_preferences"))).rows.map(r => r.value).join("\n");
    for (const kept of ["abc12345", "110101199003071234", "13812345678", "chen@example.com", "牙医", "英文"]) expect(values).not.toContain(kept);
    // The settings page and the main Bot's tool go through the same list; on the page a private word marks it private.
    expect((await tx(t => savePreference(t, { topic: "健康", value: "对花生过敏" }))).preference.sensitive).toBe(true);
    await expect(tx(t => savePreference(t, { topic: "银行卡", value: "6222021234567890123" }))).rejects.toMatchObject({ statusCode: 400 });
  });

  it("focus: at most five; the topic is what the owner follows", async () => {
    const topics = ["AI 大事件", "油价", "汇率", "芯片", "新能源车"];
    for (const f of topics) {
      const r = await keep(`记住，我在关注${f}`, [{ kind: "focus", topic: "关注", value: f, quote: `我在关注${f}` }]);
      expect(r.saved).toMatchObject([{ kind: "focus", topic: f, reply: `记住了：${f}。` }]);
    }
    expect((await keep("记住，我在关注房价", [{ kind: "focus", topic: "关注", value: "房价", quote: "我在关注房价" }])).refused)
      .toMatchObject([{ why: "full", line: "关注最多记 5 条，先忘掉一条再记。" }]);
    // JS Dates collapse these five different PostgreSQL instants to the same millisecond.
    await tx(t => t.query(`UPDATE monitor_preferences SET created_at = date_trunc('milliseconds', now())
      + array_position($1::text[], topic) * interval '1 microsecond' WHERE kind='focus' AND status='active' AND topic=ANY($1::text[])`,
      [topics]));
    expect((await tx(t => ownerCard(t, {}))).card.关注).toEqual(topics);
  });

  it("forget: one match is forgotten at once; several are asked first; none is said; the card keeps only the kind", async () => {
    await keep("我不吃香菜", [{ kind: "preference", topic: "饮食", value: "不吃香菜", quote: "我不吃香菜" }]);
    const turnId = await said("忘掉我不吃香菜这件事");
    const one = await tx(t => forget(t, { topic:"饮食",quote: "忘掉我不吃香菜这件事", chatId: chat, turnId }));
    expect(one).toMatchObject({ forgotten: [{ kind: "preference", topic: "饮食", label: "饮食" }] });
    const gone = "forgotten" in one ? one.forgotten[0]! : undefined;
    expect(await row(gone!.id)).toMatchObject({ status: "forgotten" });
    expect((await row(gone!.id)).forgotten_at).toBeInstanceOf(Date);
    expect(await tx(t => forget(t, { quote: "忘掉我的车牌", chatId: chat, turnId }))).toEqual({ none: true });
    const many = await tx(t => forget(t, { kind:"focus",quote: "忘掉我关注的", chatId: chat, turnId }));
    expect("ambiguous" in many && many.ambiguous.map(i => i.topic)).toEqual(expect.arrayContaining(["AI 大事件", "油价"]));
    expect((await tx(t => recall(t))).counts.focus).toBe(5);
    expect(await tx(t => forget(t, { kind:"name", quote:"忘掉别的称呼", chatId:chat, turnId }))).toEqual({none:true});
    const name = await tx(t => forget(t, { topic: "称呼", quote: "忘掉我的称呼", chatId: chat, turnId }));
    expect(name).toMatchObject({ forgotten: [{ kind: "name", label: "称呼" }] });
    const card = (await tx(t => ownerCard(t, {}))).card;
    expect(card.主人的称呼).toBeUndefined();
    expect(card.已忘掉).toEqual(expect.arrayContaining(["称呼", "饮食"]));
    expect(JSON.stringify(card)).not.toMatch(/王总|李老板|香菜/);
  });

  it("forgottenTurns: the turns that said a forgotten item, by where it was kept and by its words", async () => {
    const asked = await said("我叫什么来着", "你叫王总。");
    const turns = await tx(t => forgottenTurns(t, chat));
    const nameTurns = (await tx(t => t.query<{ id: string }>("SELECT id FROM monitor_chat_turns WHERE message LIKE '%叫我%' OR message LIKE '%香菜%'"))).rows.map(r => r.id);
    expect(turns).toEqual(expect.arrayContaining([...nameTurns, asked]));
    const kept = (await tx(t => t.query<{ turn_id: string }>("SELECT turn_id FROM monitor_preferences WHERE topic='结果格式'"))).rows[0]!.turn_id;
    expect(turns).not.toContain(kept);
  });

  it("recall lists what is kept, with the counts the settings page shows; briefPreferences reads use and sensitive", async () => {
    const { lines, counts } = await tx(t => recall(t));
    expect(counts).toEqual({ active: 12, name: 0, preference: 7, focus: 5, forgotten: 2, candidate: 0 });
    expect(lines).toEqual(expect.arrayContaining(["结果格式：结果都用 CSV 文件", "关注：AI 大事件"]));
    expect(lines.join("\n")).not.toMatch(/香菜|王总/);
    // D6 A: a private item (健康, kept above) never reaches a sub-Bot, even set to 交付 on the page; the main Bot's card has it.
    await tx(t => t.query("UPDATE monitor_preferences SET use='交付' WHERE topic IN ('怎么跟你说事','健康')"));
    expect((await tx(t => ownerCard(t, {}))).card.偏好).toEqual(expect.arrayContaining([["健康", "对花生过敏"]]));
    expect(await tx(t => briefPreferences(t, ""))).toEqual(["怎么跟你说事：先说结论", "结果格式：结果都用 CSV 文件"]);
  });

  it("§5.2 copies: a proxy answer from a forgotten item loses its source words; its silent notice never had them", async () => {
    const pref = (await keep("以后表格都加一列来源", [{ kind: "preference", topic: "表格来源列", value: "表格都加一列来源", quote: "以后表格都加一列来源" }])).saved[0]!;
    const { task } = await tx(t => acceptTask(t, { requestId: randomUUID(), message: "合并两张表", sessionId: chat, title: "合并两张表" }, null));
    const proxyId = await tx(t => recordProxyAnswer(t, { taskId: task.id, revision: 1, attempt: 1, question: "要不要加来源列？", title: "合并两张表",
      proxied: { answer: "要加。", quote: "表格都加一列来源", source: { kind: "preference", id: pref.id, label: "偏好「表格来源列」", text: "表格来源列：表格都加一列来源" } } }));
    const notice = (await tx(t => t.query<{ details: { detail: string } }>("SELECT details FROM audit_log WHERE action='notice.silent' ORDER BY occurred_at DESC LIMIT 1"))).rows[0]!;
    expect(notice.details.detail).toMatch(/\n出处：偏好「表格来源列」$/);
    expect(notice.details.detail).not.toContain("加一列来源」");
    const turnId = await said("忘掉表格加来源列这条");
    expect(await tx(t => forget(t, { quote: "忘掉表格加来源列这条", topic: "表格来源列", chatId: chat, turnId }))).toMatchObject({ forgotten: [{ id: pref.id }] });
    const kept = (await tx(t => t.query("SELECT question,answer,quote,source_text FROM monitor_proxy_answers WHERE id=$1", [proxyId]))).rows[0];
    expect(kept).toEqual({ question: "要不要加来源列？", answer: "要加。", quote: "（这条你让我忘了）", source_text: "（这条你让我忘了）" });
  });

  it("the 7-day cleanup: a forgotten item older than 7 days is deleted, and the turns that said it stay masked", async () => {
    const said1 = await said("我喜欢周报用表格");
    const item = (await tx(t => remember(t, { items: [{ kind: "preference", topic: "周报格式", value: "周报用表格", quote: "周报用表格", contact: "无" }],
      chatId: chat, turnId: said1, message: "我喜欢周报用表格", by: "chat" }))).saved[0]!;
    await tx(t => forget(t, { topic: "周报格式", quote: "忘掉周报格式", chatId: chat }));
    const sweep = () => toolSweep(database, { organizationId: ORG, projectId: PROJECT, userId: user.userId }, { learning: true });
    await tx(t => t.query(`UPDATE monitor_chat_turns SET routing='{"action":"remember","planner":[{"verdict":"ok"}]}'::jsonb,
      created_at=clock_timestamp()-interval '8 days' WHERE id=$1`, [said1]));
    expect((await sweep()).purged).toBe(0);
    expect(await tx(async t => (await t.query("SELECT routing FROM monitor_chat_turns WHERE id=$1", [said1])).rows[0]!.routing))
      .toEqual({ action: "remember" });
    await tx(t => t.query("UPDATE monitor_preferences SET forgotten_at=clock_timestamp()-interval '8 days' WHERE id=$1", [item.id]));
    expect((await sweep()).purged).toBe(1);
    expect((await tx(t => t.query("SELECT 1 FROM monitor_preferences WHERE id=$1", [item.id]))).rowCount).toBe(0);
    expect((await tx(t => t.query<{ forgotten_at: Date | null }>("SELECT forgotten_at FROM monitor_chat_turns WHERE id=$1", [said1]))).rows[0]!.forgotten_at)
      .toBeInstanceOf(Date);
    expect(await tx(t => forgottenTurns(t, chat))).toContain(said1);
  });

  it("forgetAll forgets the name, preferences and focus, never a decision", async () => {
    await keep("叫我老王", [{ kind: "name", topic: "称呼", value: "老王", quote: "叫我老王" }]);
    for (const item of ["a", "b", "c"]) await tx(t => recordDecision(t, { pattern: { project: "orders", action: "rework.extend", conditions: {},
      impact: "task-folder" }, itemRef: item, choice: "按现状结束" }));
    const turnId = await said("全部忘掉");
    const all = await tx(t => forgetAll(t, { chatId: chat, turnId }));
    expect(all.forgotten.length).toBe(13);
    expect((await tx(t => recall(t))).counts).toMatchObject({ active: 0, name: 0, preference: 0, focus: 0 });
    expect((await tx(listDecisions)).items).toHaveLength(1);
    expect((await tx(t => ownerCard(t, {}))).card).toMatchObject({ 偏好: [], 关注: [] });
  });
});
