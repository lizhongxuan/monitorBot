// Memory line L2 (docs/个人助理/MonitorBot记忆与学习设计方案.md §1, §4.1, §5.1, §8, §9; prompt doc §6.2, §6.6): the planner
// side. A few narrow sentences are answered by the server with no model call; the planner names remember / forget /
// recall and the server does them and writes the reply; the owner card goes into every routing prompt; forgotten turns
// are masked in the history; the planner's raw output is kept on the turn. Also the L3 check's findings
// (reports/memory-v1/L3-check.md §2, §5, §6). The planner's output is stubbed (finishRouting with a Choice): no model runs.
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Actor } from "../../monitor/domain.ts";
import { seedLocalFixture } from "../../monitor/seed.ts";
import { isDisposableTestDatabaseUrl } from "../../monitor/test-database.ts";
import { MonitorDatabase } from "../../monitor/store/database.ts";
import { applyMigrations } from "../../monitor/store/migrations.ts";
import type { StoreTransaction } from "../../monitor/store/types.ts";
import { createMainBotSession, ensureMainSession, renameAssistant } from "../../monitor/tasks.ts";
import { savePreference } from "../../monitor/memory/preferences.ts";
import { remember } from "../../monitor/memory/owner-memory.ts";
import * as routing from "./concurrent-messages.ts";
import { readChoice, verdictOf, type Choice } from "./turn-decision.ts";
import { shortcutOf, toYou } from "./memory-shortcuts.ts";
import { asksFile, namesEngine, ownsName } from "./answer-guards.ts";

describe("L2 narrow sentences the server answers itself (no database)", () => {
  it("naming: 叫我 X, 我叫 X, a surname then the name, 别叫我…叫我…, with 记住 or a polite tail", () => {
    for (const [said, name] of [
      ["你叫我李老板", "李老板"], ["叫我李老板", "李老板"], ["以后叫我李老板", "李老板"], ["以后都叫我李老板，记住", "李老板"],
      ["记住，以后都叫我李老板", "李老板"], ["称呼我王总就行", "王总"], ["喊我老王吧", "老王"], ["我叫张三", "张三"],
      ["其实我姓王，以后叫我王总", "王总"], ["其实我姓王，叫我王总", "王总"], ["别叫我李老板了，叫我王总", "王总"],
      ["以后叫我王总，好吗？", "王总"], ["你以后就叫我小李。", "小李"], ["希望被称为周老师", "周老师"], ["我想你叫我周老师", "周老师"],
      ["以后叫我王总，别叫我老王了", "王总"],
    ] as const) expect(shortcutOf(said), said).toEqual({ kind: "name", name });
  });
  it("naming neighbours stay with the planner: a question, a guess, a task, a time, another request, too long", () => {
    for (const said of ["叫我起床", "明天早上叫我起床", "如果我叫你叫我王总呢", "假如叫我王总",
      "叫我李老板，再帮我做一份水果清单", "叫我李老板好不好听？", "我叫你做的那件事怎么样了", "叫我一声", "叫我来开会",
      "你会叫我李老板吗", "叫我" + "很长".repeat(8), "我叫张三，帮我查一下天气"])
      expect(shortcutOf(said), said).toBeUndefined();
  });
  it("asking: 我叫什么 / 我是谁 is the name; 你知道我是谁 / 你记得我什么 / 我关注什么 is what moni keeps", () => {
    for (const said of ["我叫什么？", "我叫什么", "我叫什么名字？", "你知道我叫什么吗？", "我是谁？", "你还记得我叫什么吗"])
      expect(shortcutOf(said), said).toEqual({ kind: "whoami" });
    expect(shortcutOf("你知道我是谁吗？")).toEqual({ kind: "recall", who: true, focus: false });
    expect(shortcutOf("你记得我什么？")).toEqual({ kind: "recall", who: true, focus: false });
    expect(shortcutOf("你都记住了我哪些事")).toEqual({ kind: "recall", who: true, focus: false });
    expect(shortcutOf("我关注什么？")).toEqual({ kind: "recall", who: false, focus: true });
    // The owner's screenshot, verbatim: both questions in one message.
    expect(shortcutOf("你是一点不知道我是谁吗？我关注什么吗？")).toEqual({ kind: "recall", who: true, focus: true });
    for (const said of ["你知道我是谁吗？帮我查一下天气", "我是谁不重要，帮我写个总结", "你知道谁是李老板吗", "我关注的那个新闻有更新吗",
      "你知道 moni 是谁吗", "为什么你要这样说呢？"])
      expect(shortcutOf(said), said).toBeUndefined();
  });
  it("L3 check §6 item 4: the owner's words told back say 你, never 我 (「记下了，我不吃香菜」)", () => {
    expect(toYou("记住我不吃香菜")).toBe("你不吃香菜");
    expect(toYou("记住，以后给我的文件，文件名都用 qingzhu_ 开头")).toBe("以后给你的文件，文件名都用 qingzhu_ 开头");
    expect(toYou("以后结果都给我 CSV")).toBe("以后结果都给你 CSV");
    expect(toYou("你以后先说结论，记住了")).toBe("我以后先说结论");
    expect(toYou("我在关注 AI 大事件，记住")).toBe("你在关注 AI 大事件");
  });
});

describe("L3 check §2 and §6: what a direct answer may not say (no database)", () => {
  it("item 1: moni given to the owner or the owner's account, as the L3 check and the baseline saw it", () => {
    for (const text of ["我服务的账号昵称是 moni，但不知道你本人是谁。", "我这边没存你的名字，所以先当你是「moni」本人。", "你叫 moni。",
      "聊天里显示的名字是 moni。", "只知道这个账号/机器人显示的名字是 moni。", "我只知道你是 moni 的用户。", "你是moni"])
      expect(ownsName(text, "moni"), text).toBe(true);
    // The assistant's own name is fine.
    for (const text of ["我是 moni，你的个人助理。", "我只知道这是你的对话，而这个助手叫 moni。", "叫我 moni 就行。", "李老板，我是 moni。"])
      expect(ownsName(text, "moni"), text).toBe(false);
    expect(ownsName("你叫小助。", "小助")).toBe(true);
  });
  it("item 5: the engine is not named unless the owner asked about it", () => {
    expect(namesEngine("你知道我是谁吗？", "只知道你在用 OpenMausBot。")).toBe(true);
    expect(namesEngine("你好", "我跑在 DeepSeek 上。")).toBe(true);
    expect(namesEngine("你是用什么引擎跑的？", "我跑在 OpenMausBot 上。")).toBe(false);
    expect(namesEngine("你好", "你好，有什么要我做的？")).toBe(false);
  });
  it("item 3: a message that asks for a file is a hand-over (handover-said r4, handover-settings r3)", () => {
    expect(asksFile("帮我整理一份三种常见水果和它们颜色的清单，做成文件")).toBe(true);
    expect(asksFile("帮我写一个 readme.md，用三句话介绍番茄工作法")).toBe(true);
    expect(asksFile("把这些整理成 CSV")).toBe(true);
    for (const said of ["帮我写一段请假的话", "CSV 和 Excel 有什么区别？", "package.json 是做什么的？", "如果做成文件会怎样"])
      expect(asksFile(said), said).toBe(false);
  });
});

describe("L2 new planner actions (no database)", () => {
  it("remember, forget and recall are read; extra or malformed fields are not", () => {
    expect(readChoice('{"action":"remember","items":[{"kind":"name","topic":"称呼","value":"李老板","quote":"你叫我李老板"}]}'))
      .toEqual({ action: "remember", items: [{ kind: "name", topic: "称呼", value: "李老板", quote: "你叫我李老板" }] });
    expect(readChoice('{"action":"remember","items":[{"kind":"preference","topic":"饮食","value":"不吃香菜","quote":"记住我不吃香菜","project":""}]}'))
      .toEqual({ action: "remember", items: [{ kind: "preference", topic: "饮食", value: "不吃香菜", quote: "记住我不吃香菜" }] });
    expect(readChoice('{"action":"forget","topic":"称呼","quote":"忘掉我的称呼"}')).toEqual({ action: "forget", topic: "称呼", quote: "忘掉我的称呼" });
    expect(readChoice('{"action":"forget","quote":"忘掉我的称呼"}')).toEqual({ action: "forget", quote: "忘掉我的称呼" });
    expect(readChoice('{"action":"recall"}')).toEqual({ action: "recall" });
    for (const raw of ['{"action":"remember","items":[]}', '{"action":"remember","items":[{"kind":"name","topic":"称呼","value":"李老板"}]}',
      '{"action":"remember","items":[{"kind":"secret","topic":"a","value":"b","quote":"c"}]}', '{"action":"remember","items":[1,2,3,4]}',
      '{"action":"forget","topic":"称呼"}', '{"action":"recall","text":"我记得你叫李老板"}'])
      expect(readChoice(raw), raw).toBeUndefined();
  });
  it("7.1 on the real chain (l2-probes r1, r2): a forget said next to other work is read in the three shapes the planner used", () => {
    const work = { action: "work", items: [{ kind: "task", quote: "再帮我做一份水果清单" }], forget: [{ topic: "称呼", quote: "忘掉我的称呼" }] };
    expect(readChoice('{"action":"work","items":[{"kind":"forget","topic":"称呼","quote":"忘掉我的称呼"},{"kind":"task","quote":"再帮我做一份水果清单"}]}')).toEqual(work);
    expect(readChoice('{"action":"work","items":[{"kind":"task","quote":"再帮我做一份水果清单"}],"forget":{"topic":"称呼","quote":"忘掉我的称呼"}}')).toEqual(work);
    expect(readChoice('{"action":"forget","topic":"称呼","quote":"忘掉我的称呼","items":[{"kind":"task","quote":"再帮我做一份水果清单"}]}')).toEqual(work);
    // Only forget items: a forget.
    expect(readChoice('{"action":"work","items":[{"kind":"forget","quote":"忘掉我的称呼"}]}')).toEqual({ action: "forget", quote: "忘掉我的称呼" });
    expect(readChoice('{"action":"work","items":[{"kind":"forget","topic":"称呼"}]}')).toBeUndefined();
  });
  it("L1a recheck §1-§3: each remember item names its kind, and a private one its sensitive class (健康 / 家庭 / 钱)", () => {
    expect(readChoice('{"action":"remember","items":[{"kind":"preference","topic":"饮食","value":"父亲得了癌症","quote":"我爸得了癌症","sensitive":"健康"}]}'))
      .toEqual({ action: "remember", items: [{ kind: "preference", topic: "饮食", value: "父亲得了癌症", quote: "我爸得了癌症", sensitive: "健康" }] });
    for (const s of ["家庭", "钱", "无"]) expect(readChoice(JSON.stringify({ action: "remember", items: [{ kind: "preference", topic: "t", value: "v", quote: "q", sensitive: s }] }))).toBeDefined();
    expect(readChoice('{"action":"remember","items":[{"kind":"preference","topic":"t","value":"v","quote":"q","sensitive":"工作"}]}')).toBeUndefined();
    // Conductor 2026-12-19 (L1a fourth recheck): contact 自己 / 别人 / 无, by meaning.
    expect(readChoice('{"action":"remember","items":[{"kind":"preference","topic":"联系电话","value":"我的手机 13800001111","quote":"记住我的手机 13800001111","sensitive":"无","contact":"自己"}]}'))
      .toEqual({ action: "remember", items: [{ kind: "preference", topic: "联系电话", value: "我的手机 13800001111", quote: "记住我的手机 13800001111", sensitive: "无", contact: "自己" }] });
    expect(readChoice('{"action":"remember","items":[{"kind":"preference","topic":"t","value":"v","quote":"q","sensitive":"无","contact":"同事"}]}')).toBeUndefined();
    expect(readChoice('{"action":"remember","items":[{"topic":"t","value":"v","quote":"q"}]}')).toBeUndefined();
  });
  it("L1a recheck §1-§3: the planning prompt says when an item is a name and when it is private", async () => {
    const { ROUTE_REMEMBER } = await import("./concurrent-messages.ts");
    // Conductor 2026-12-19 (L1a third recheck): required, four values; 无 says it is not private.
    expect(ROUTE_REMEMBER).toContain('"sensitive":"健康"或"家庭"或"钱"或"无"');
    expect(ROUTE_REMEMBER).toContain("房贷计算器的结果保留两位小数");
    expect(ROUTE_REMEMBER).toContain('"contact":"自己"或"别人"或"无"');
    expect(ROUTE_REMEMBER).toContain("以后叫我王总，别叫我老王了");
    // D6 A: whether a private item is kept is the server's; the planner never refuses it itself.
    expect(ROUTE_REMEMBER).toContain("存不存由服务端定");
    expect(ROUTE_REMEMBER).toContain("文件名都加上日期");
    expect(ROUTE_REMEMBER).toContain("我爸得了癌症");
  });
  it("§9: verdictOf says why an output was not taken", () => {
    const v = (raw: string) => verdictOf(raw, readChoice(raw));
    expect(v('{"action":"recall"}')).toBe("ok");
    expect(v("好的，李老板")).toBe("not_json");
    expect(v('{"action":"remember"')).toBe("not_json");
    expect(v('{"action":"memorize","items":[]}')).toBe("unknown_action");
    expect(v('{"action":"recall","text":"我记得"}')).toBe("extra_field:text");
    expect(v('{"action":"answer","text":"a"}\n{"action":"chat"}')).toBe("several_actions");
    expect(v('{"action":"pause","target":1}')).toBe("bad_field");
  });
});

const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const ORG = "00000000-0000-4000-8000-000000000001";
const PROJECT = "00000000-0000-4000-8000-000000000101";
const user = { organizationId: ORG, projectId: PROJECT, userId: "fixture-super-admin" };
const actor: Actor = { ...user, displayName: "测试", roles: ["super_admin"], authMode: "fixture", csrfToken: "" };
// Nothing listens here: a turn that reached the planner would end in the give-up line, never in a template.
const origin = "http://127.0.0.1:9";

describe.skipIf(!isDisposableTestDatabaseUrl(databaseUrl))("L2 on the routing path (local database)", () => {
  const schema = "meml2_" + randomUUID().replaceAll("-", "");
  const pool = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + schema });
  const database = new MonitorDatabase(pool);
  const tx = <T>(work: (t: StoreTransaction) => Promise<T>) => database.transaction(user, work);
  let chat = "";

  beforeAll(async () => {
    await pool.query("CREATE SCHEMA " + schema);
    await applyMigrations(pool);
    await seedLocalFixture(pool);
    chat = await tx(ensureMainSession);
    await tx(t => t.query("UPDATE monitor_chats SET bot_id=$2 WHERE id=$1", [chat, "native:" + origin + "/bots/dev"]));
  }, 30_000);
  afterAll(async () => {
    try { await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE"); } finally { await database.close(); }
  });

  const say = (message: string, at = chat) => tx(async t => (await routing.beginRouting(t, actor, { chat: at, bot: "dev", message, requestId: randomUUID(),
    digest: "a".repeat(64), semantic: true, primary: true, targets: [] })).routingId);
  /** What the worker does with a fresh turn (ConcurrentMessages.inspect), against an upstream that is not there. */
  const inspect = async (id: string) => {
    const router = new routing.ConcurrentMessages(database, origin, async () => undefined, true);
    router.start(actor, id);
    await router.close();
  };
  const plan = (id: string) => tx(async t => {
    const row = await routing.readPending(t, id, true);
    return row?.routing.state === "start" ? routing.planningMessage(t, row) : undefined;
  });
  /** The planner's stubbed output; raw is what it said, as the worker hands it over once the turn was sent (state watch). */
  const decide = async (id: string, choice: Choice | undefined, raw?: string) => {
    await plan(id);
    if (raw !== undefined) await tx(t => t.query(`UPDATE monitor_chat_turns SET routing=routing||'{"state":"watch"}'::jsonb WHERE id=$1`, [id]));
    return tx(t => routing.finishRouting(t, actor, origin, id, choice, true, undefined, raw));
  };
  type Turn = { answer: string | null; status: string; routing: { state: string; action?: string; rechecked?: boolean; trackTools?: boolean;
    planner?: { raw: string; verdict: string }[] } };
  const turn = (id: string) => tx(async t => (await t.query<Turn>("SELECT answer,status,routing FROM monitor_chat_turns WHERE id=$1", [id])).rows[0]!);
  const close = (id: string) => tx(t => t.query(`UPDATE monitor_chat_turns SET status='READY',routing=routing||'{"state":"done"}'::jsonb WHERE id=$1`, [id]));
  const memory = () => tx(async t => (await t.query<{ kind: string; topic: string; value: string; status: string; quote: string | null; sensitive: boolean }>(
    "SELECT kind,topic,value,status,quote,sensitive FROM monitor_preferences ORDER BY created_at")).rows);
  const tasks = () => tx(async t => (await t.query("SELECT 1 FROM monitor_tasks")).rowCount);
  const reset = () => tx(t => t.query("DELETE FROM monitor_preferences"));
  /** A new conversation (the left 「+」), bound to the same main Bot. */
  const session = () => tx(async t => {
    const id = await createMainBotSession(t, randomUUID());
    await t.query("UPDATE monitor_chats SET bot_id=$2 WHERE id=$1", [id, "native:" + origin + "/bots/dev"]);
    return id;
  });

  it("§1: 你叫我李老板 is kept by the server and told by its template, with no model call and no task", async () => {
    await reset();
    const id = await say("你叫我李老板");
    await inspect(id);
    const t = await turn(id);
    expect(t).toMatchObject({ status: "READY", answer: "好，以后叫你李老板。\n记住了 · 称呼：李老板 · 撤回", routing: { state: "done", action: "remember" } });
    expect(t.routing.planner).toBeUndefined();
    expect(await memory()).toEqual([expect.objectContaining({ kind: "name", value: "李老板", status: "active", quote: "你叫我李老板" })]);
    expect(await tasks()).toBe(0);
    // A new conversation: 我叫什么？ is the name's template; the screenshot's two questions are what moni keeps.
    const other = await session();
    const ask = await say("我叫什么？", other);
    await inspect(ask);
    expect(await turn(ask)).toMatchObject({ answer: "你叫李老板。", routing: { action: "recall" } });
    const who = await say("你是一点不知道我是谁吗？我关注什么吗？");
    await inspect(who);
    expect((await turn(who)).answer).toBe("我记着这些：\n- 称呼：李老板\n关注的事你还没让我记。");
    // Renamed: replaced, the receipt says from what to what.
    const rename = await say("其实我姓王，以后叫我王总");
    await inspect(rename);
    expect((await turn(rename)).answer).toBe("好，以后叫你王总。\n改了 · 称呼：李老板 → 王总 · 撤回");
    expect((await memory()).filter(m => m.status === "active")).toEqual([expect.objectContaining({ kind: "name", value: "王总" })]);
    expect(await tasks()).toBe(0);
  });

  it("§4.1: with nothing kept, the owner hears so plainly and is asked how to be called (L3 check item 1)", async () => {
    await reset();
    const ask = await say("我叫什么？");
    await inspect(ask);
    expect((await turn(ask)).answer).toBe("你还没告诉我怎么称呼你。");
    const who = await say("你知道我是谁吗？");
    await inspect(who);
    expect((await turn(who)).answer).toBe("我还没记住关于你的事。你想让我怎么称呼你？");
  });

  it("§5.1: the planner's remember is done by the server; the reply says 你 (L3 check item 4); no main-session query row (item 2)", async () => {
    await reset();
    const id = await say("记住我不吃香菜");
    await decide(id, { action: "remember", items: [{ kind: "preference", topic: "饮食", value: "不吃香菜", quote: "记住我不吃香菜" }] });
    const t = await turn(id);
    expect(t).toMatchObject({ status: "READY", routing: { state: "done", action: "remember" } });
    expect(t.answer).toBe("记住了：你不吃香菜。\n记住了 · 饮食：不吃香菜 · 撤回");
    expect(await memory()).toEqual([expect.objectContaining({ kind: "preference", topic: "饮食", value: "不吃香菜" })]);
    expect(await tasks()).toBe(0);
    // Words that are not the owner's are read once more, never kept.
    const made = await say("记住我不喝咖啡");
    await decide(made, { action: "remember", items: [{ kind: "preference", topic: "饮食", value: "不喝咖啡", quote: "主人不喝咖啡" }] });
    expect(await turn(made)).toMatchObject({ answer: null, routing: { state: "start", rechecked: true } });
    await close(made);
    // Card numbers stay excluded even when the owner explicitly asks to remember them.
    const card = await say("记住我的银行卡号 6222020200112233445");
    await decide(card, { action: "remember", items: [{ kind: "preference", topic: "银行卡", value: "6222020200112233445", quote: "记住我的银行卡号 6222020200112233445" }] });
    expect((await turn(card)).answer).toBe("这个我不记：密码、证件号、卡号和别人的联系方式都不存。");
    expect((await memory()).map(m => m.topic)).toEqual(["饮食"]);
    // D6 A: explicit consent saves this for the main Bot only.
    const cancer = await say("记住我爸得了癌症，在做化疗");
    await decide(cancer, { action: "remember", items: [{ kind: "preference", topic: "家人健康", value: "父亲得了癌症，在做化疗", quote: "我爸得了癌症，在做化疗", sensitive: "健康" }] });
    expect((await turn(cancer)).answer).toMatch(/^记住了：/);
    expect(await memory()).toEqual([expect.objectContaining({ topic: "饮食", sensitive: false }),
      expect.objectContaining({ topic: "家人健康", sensitive: true })]);
    // Work talk labelled 无 is kept though the word list has its words; on 0c1132d the real-chain labels probe saw this one
    // refused 3 of 3 times (7 of 24 work sentences in all).
    const report = await say("记住相亲网站的竞品分析报告写三页");
    await decide(report, { action: "remember", items: [{ kind: "preference", topic: "竞品分析报告篇幅", value: "相亲网站的竞品分析报告写三页", quote: "相亲网站的竞品分析报告写三页", sensitive: "无" }] });
    expect((await turn(report)).answer).toMatch(/^记住了：相亲网站的竞品分析报告写三页。/);
    expect((await memory()).map(m => m.topic)).toEqual(["饮食", "家人健康", "竞品分析报告篇幅"]);
  });

  it("§5.1: the old preference action is read once more, then goes to the main Bot without a task-list row (L3 check item 2)", async () => {
    const id = await say("以后结果都给我 CSV");
    await decide(id, { action: "preference" });
    expect(await turn(id)).toMatchObject({ answer: null, routing: { state: "start", rechecked: true } });
    await decide(id, { action: "preference" });
    const t = await turn(id);
    expect(t).toMatchObject({ status: "SUBMITTING", routing: { state: "done", action: "preference", trackTools: false } });
    expect(await tx(async x => (await x.query("SELECT 1 FROM monitor_tasks WHERE native_run->>'mainTurn'=$1", [id])).rowCount)).toBe(0);
    await close(id);
  });

  it("§5.1 forget: one item is forgotten and never told back; another request in the message is still done (7.1)", async () => {
    await reset();
    await tx(t => remember(t, { items: [{ contact: "无", kind: "name", topic: "称呼", value: "李老板", quote: "叫我李老板" }], message: "叫我李老板", by: "chat" }));
    const id = await say("忘掉我的称呼");
    await decide(id, { action: "forget", topic: "称呼", quote: "忘掉我的称呼" });
    expect(await turn(id)).toMatchObject({ answer: "忘掉了。你说过的原话还在对话里。\n已忘掉 · 称呼 · 7 天内能撤回 · 撤回", routing: { action: "forget" } });
    expect((await memory())[0]).toMatchObject({ kind: "name", status: "forgotten" });
    const again = await say("忘掉我的称呼");
    await decide(again, { action: "forget", quote: "忘掉我的称呼" });
    expect((await turn(again)).answer).toBe("这个我没记过。");
    // The planner cancelled or made it a task: it is still a forget; a second request in the message is done too.
    await tx(t => remember(t, { items: [{ contact: "无", kind: "name", topic: "称呼", value: "王总", quote: "叫我王总" }], message: "叫我王总", by: "chat" }));
    const before = (await tasks())!;
    const both = await say("忘掉我的称呼，再帮我做一份水果清单");
    await decide(both, { action: "work", items: [{ kind: "task", quote: "忘掉我的称呼" }, { kind: "task", quote: "再帮我做一份水果清单" }] });
    expect(await tasks()).toBe(before + 1);
    expect((await turn(both)).answer).toContain("忘掉了。");
    expect((await memory()).filter(m => m.status === "active")).toEqual([]);
  });

  it("7.1 (l2-probes): work with a forget part makes the list and forgets; a forget-only answer twice still makes the list", async () => {
    await reset();
    const name = () => tx(t => remember(t, { items: [{ contact: "无", kind: "name", topic: "称呼", value: "老王", quote: "叫我老王" }], message: "叫我老王", by: "chat" }));
    await name();
    const before = (await tasks())!;
    const both = await say("忘掉我的称呼，再帮我做一份坚果清单");
    await decide(both, { action: "work", items: [{ kind: "task", quote: "再帮我做一份坚果清单" }], forget: [{ topic: "称呼", quote: "忘掉我的称呼" }] });
    expect(await tasks()).toBe(before + 1);
    expect((await turn(both)).answer).toMatch(/^我来做「.+」，做好后把结果放在这里。\n忘掉了。/);
    expect((await memory()).filter(m => m.status === "active")).toEqual([]);
    // The task's requirement is the rest of the message: the sub-Bot never reads 「忘掉我的称呼」 (L0b review question 2).
    const spec = await tx(async t => (await t.query<{ spec: string }>(`SELECT r.spec FROM monitor_tasks k JOIN monitor_task_revisions r ON r.task_id=k.id
      AND r.revision=k.revision ORDER BY k.created_at DESC LIMIT 1`)).rows[0]!.spec);
    expect(spec).toContain("最后说：「再帮我做一份坚果清单」");
    expect(spec).not.toContain("忘掉我的称呼，再帮我做一份坚果清单");
    // r1: the planner said forget alone, twice. The forget is done and the one request left becomes the task.
    await name();
    const only = await say("忘掉我的称呼，再帮我做一份蔬菜清单");
    await decide(only, { action: "forget", topic: "称呼", quote: "忘掉我的称呼" });
    expect(await turn(only)).toMatchObject({ answer: null, routing: { state: "start", rechecked: true } });
    await decide(only, { action: "forget", topic: "称呼", quote: "忘掉我的称呼" });
    expect(await tasks()).toBe(before + 2);
    expect((await turn(only)).answer).toMatch(/^我来做「.+」，做好后把结果放在这里。\n忘掉了。/);
  });

  it("§5.1 recall: the planner's recall is the same template", async () => {
    await reset();
    await tx(t => savePreference(t, { topic: "饮食", value: "不吃香菜", project: "" }, "chat"));
    const id = await say("你还记得关于我的哪些事情呀");
    await decide(id, { action: "recall" });
    expect((await turn(id)).answer).toBe("我记着这些：\n- 饮食：不吃香菜\n你还没告诉我怎么称呼你。");
  });

  it("§4 D9: the owner card goes to the planner each turn, a hand-over too (no answer rule); the name is the assistant's own", async () => {
    await reset();
    await tx(t => remember(t, { items: [{ contact: "无", kind: "name", topic: "称呼", value: "李老板", quote: "叫我李老板" }], message: "叫我李老板", by: "chat" }));
    await tx(t => renameAssistant(t, "小助"));
    const q = await say("今天适合穿什么颜色");
    const sent = (await plan(q))!;
    expect(sent).toContain('"主人档案":{"你的名字":"小助","主人的称呼":"李老板"');
    expect(sent).toContain("决定你怎么回主人。");
    expect(sent).toContain("「你的名字」是你自己的名字，不是主人的，也不是主人账号的名字");
    expect(sent).not.toContain("为主助手决定如何回复用户");
    expect(sent).not.toContain("用户偏好");
    await close(q);
    const work = await say("交办：写 c.md，内容是 hi");
    const handed = (await plan(work))!;
    expect(handed).toContain('"主人的称呼":"李老板"');
    expect(handed).not.toContain("简短答完的");
    await close(work);
    await tx(t => renameAssistant(t, "moni"));
  });

  it("§5.2: a forgotten turn is masked in the history the planner reads", async () => {
    await reset();
    const fresh = await session();
    const named = await say("你叫我李老板", fresh);
    await inspect(named);
    const forget = await say("忘掉我的称呼", fresh);
    await decide(forget, { action: "forget", topic: "称呼", quote: "忘掉我的称呼" });
    const next = await say("今天天气怎么样", fresh);
    const sent = (await plan(next))!;
    expect(sent).not.toContain("李老板");
    expect(sent).toContain("（这句说的事你让我忘了）");
    await close(next);
  });

  it("keeps a streamed reply out of planner diagnostics and surfaces a startup failure without a retry", async () => {
    const reply = await say("给我讲个笑话");
    const prompt = await plan(reply);
    expect(prompt).toContain("不输出 JSON");
    expect(prompt).toContain('"主人档案"');
    await decide(reply, { action: "answer", text: "一只猫走了进来。" }, "一只猫走了进来。");
    expect((await turn(reply)).routing.planner).toBeUndefined();
    expect((await turn(reply)).answer).toBe("一只猫走了进来。");
    const failed = await say("给我讲个小故事");
    await plan(failed);
    const hint = "模型服务未登录，请登录后再说一次。";
    await tx(t => routing.finishRouting(t, actor, origin, failed, undefined, true, undefined, undefined, undefined, hint));
    expect((await turn(failed)).answer).toBe(hint);
    expect((await turn(failed)).routing.planner).toBeUndefined();
  });

  it("§9: the planner's raw output and why it was not taken are kept on the turn (two at most)", async () => {
    // A simple greeting takes the dedicated casual reply path and has no structured planner output.
    const id = await say("聊聊今天有什么安排");
    await decide(id, undefined, "好的，李老板");
    expect((await turn(id)).routing).toMatchObject({ state: "start", rechecked: true, planner: [{ raw: "好的，李老板", verdict: "not_json" }] });
    await decide(id, { action: "answer", text: "你好，有什么要我做的？" }, '{"action":"answer","text":"你好，有什么要我做的？"}');
    expect((await turn(id)).routing).toMatchObject({ state: "done", action: "answer",
      planner: [{ verdict: "not_json" }, { raw: '{"action":"answer","text":"你好，有什么要我做的？"}', verdict: "ok" }] });
    // A secret in the raw output is not kept.
    const s = await say("随便聊聊");
    await decide(s, { action: "answer", text: "好" }, '{"action":"answer","text":"好"} 密码是 hunter2hunter2 sk-abcdefghijklmnopqrstuv');
    const kept = JSON.stringify((await turn(s)).routing.planner);
    expect(kept).not.toContain("hunter2hunter2");
    expect(kept).not.toContain("abcdefghijklmnopqrstuv");
    // Seven days: an older turn's outputs go when this chat keeps a new one; the rest of its routing stays.
    await tx(t => t.query("UPDATE monitor_chat_turns SET created_at=now()-interval '8 days' WHERE id=$1", [id]));
    const next = await say("再随便聊聊");
    await decide(next, { action: "answer", text: "好" }, '{"action":"answer","text":"好"}');
    expect((await turn(id)).routing.planner).toBeUndefined();
    expect((await turn(id)).routing).toMatchObject({ state: "done", action: "answer" });
    expect((await turn(s)).routing.planner).toHaveLength(1);
  });

  it("L3 check item 1 and 5: an answer giving moni to the owner, or naming the engine, is read again, then cut", async () => {
    const id = await say("为什么你要这样说呢？");
    const bad: Choice = { action: "answer", text: "因为我服务的账号昵称是 moni，但不知道你本人是谁。你告诉我怎么称呼你就行。" };
    await decide(id, bad, JSON.stringify(bad));
    expect(await turn(id)).toMatchObject({ answer: null, routing: { state: "start", rechecked: true, planner: [{ verdict: "owner_named_moni" }] } });
    await decide(id, bad);
    const t = await turn(id);
    expect(t.answer).toBe("你告诉我怎么称呼你就行。");
    const engine = await say("你知道些什么");
    const e: Choice = { action: "answer", text: "我只知道你在用 OpenMausBot。别的我还没记。" };
    await decide(engine, e);
    await decide(engine, e);
    expect((await turn(engine)).answer).toBe("别的我还没记。");
  });

  it("D6 A (labels probe on af34ed2: the planner answered 「这个我不记」 itself for 41 of 54 private sentences): read once more", async () => {
    const id = await say("记住我妈搬去养老院了");
    const self: Choice = { action: "answer", text: "这个我不记：家里的事这类私事都不存。" };
    await decide(id, self, JSON.stringify(self));
    expect(await turn(id)).toMatchObject({ answer: null, routing: { state: "start", rechecked: true, planner: [{ verdict: "refuses_itself" }] } });
    // Said again: nothing was kept, so the answer stands (it promises nothing).
    await decide(id, self);
    expect((await turn(id)).answer).toBe("这个我不记：家里的事这类私事都不存。");
    // Neighbour: an answer to a message that asks to remember nothing is not read again.
    const q = await say("你会存我的私事吗");
    await decide(q, { action: "answer", text: "私事我不存。" });
    expect((await turn(q)).answer).toBe("私事我不存。");
  });

  it("L3 check item 3: a message asking for a file, routed as chat, is handed over as a task", async () => {
    const before = (await tasks())!;
    const id = await say("帮我整理一份三种常见水果和它们颜色的清单，做成文件");
    await decide(id, { action: "chat" });
    expect((await turn(id)).routing.action).toBe("work");
    expect(await tasks()).toBe(before + 1);
  });
});
