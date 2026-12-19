// Memory line L0 (docs/个人助理/MonitorBot记忆与学习设计方案.md §11.1): the three fixes that need no design decision.
// ① a preference the planner sends with its own text or reply is still a preference (R0a seg8: 9 of 28 were dropped);
// ② an answer that says 「记住了」 when nothing was saved is read again (R0a seg1/5/7/8);
// ③ 「忘掉我的称呼」 never cancels a task or makes one; it opens the existing revoke card (R0a seg3, seg7).
// The planner's output is stubbed (finishRouting with a Choice), as in concurrent-routing.test.ts: no model runs.
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Actor } from "../../monitor/domain.ts";
import { seedLocalFixture } from "../../monitor/seed.ts";
import { isDisposableTestDatabaseUrl } from "../../monitor/test-database.ts";
import { MonitorDatabase } from "../../monitor/store/database.ts";
import { applyMigrations } from "../../monitor/store/migrations.ts";
import type { StoreTransaction } from "../../monitor/store/types.ts";
import { acceptTask, ensureMainSession } from "../../monitor/tasks.ts";
import { savePreference } from "../../monitor/memory/preferences.ts";
import { NOTHING_TO_REVOKE, REVOKE_PROMPT } from "../../../web/monitor/src/revoke-contract.ts";
import * as routing from "./concurrent-messages.ts";
import { readChoice, type Choice } from "./turn-decision.ts";

describe("L0 ①: a preference with the planner's own words is still a preference", () => {
  it("keeps the action and drops text and reply (R0a seg8 outputs, verbatim)", () => {
    expect(readChoice('{"action":"preference","text":"好的，以后结果我都给你 CSV 文件。"}')).toEqual({ action: "preference" });
    expect(readChoice('{"action":"preference","text":"以后结果都用 CSV 文件给出（已记下，之后所有会话都按这条来）"}')).toEqual({ action: "preference" });
    expect(readChoice('{"action":"preference","text":"我不吃香菜","reply":"记住了，李老板：您不吃香菜。"}')).toEqual({ action: "preference" });
    expect(readChoice('{"action":"preference","reply":"好的，记住了。"}')).toEqual({ action: "preference" });
    // L0 review 7.8: the design says extra fields are ignored; the planner's topic and value are dropped the same way.
    expect(readChoice('{"action":"preference","text":"x","topic":"称呼"}')).toEqual({ action: "preference" });
    expect(readChoice('{"action":"preference","topic":"称呼","value":"李老板"}')).toEqual({ action: "preference" });
    expect(readChoice('```json\n{"action":"preference","text":"以后都称呼用户为“李老板”"}\n```')).toEqual({ action: "preference" });
  });
  it("neighbours: a bare preference as before; any other field, a non-string or an oversized text is still refused", () => {
    expect(readChoice('{"action":"preference"}')).toEqual({ action: "preference" });
    expect(readChoice('{"action":"preference","text":null}')).toEqual({ action: "preference" });
    expect(readChoice('{"action":"preference","target":1}')).toBeUndefined();
    expect(readChoice('{"action":"preference","text":42}')).toBeUndefined();
    expect(readChoice('{"action":"preference","topic":42}')).toBeUndefined();
    expect(readChoice(JSON.stringify({ action: "preference", text: "x".repeat(4001) }))).toBeUndefined();
    expect(readChoice(JSON.stringify({ action: "preference", text: "a\0b" }))).toBeUndefined();
    // Round 8: parameterless actions drop any model-supplied reply.
    expect(readChoice('{"action":"chat","text":"好的"}')).toEqual({ action: "chat" });
    expect(readChoice('{"action":"revoke","text":"好的"}')).toEqual({ action: "revoke" });
    expect(readChoice('{"action":"retry","reply":"好的"}')).toEqual({ action: "retry" });
  });
});

describe("L0 ② and ③: which words count (no database)", () => {
  it("an answer claims a save only when the owner asked to remember and it says it did", () => {
    expect(routing.claimsMemory("记住我不吃香菜", "记下了：你不吃香菜。以后聊到吃什么时，我会避开香菜。")).toBe(true);
    expect(routing.claimsMemory("你叫我李老板", "好的，李老板。以后我就这么称呼您。")).toBe(true);
    expect(routing.claimsMemory("以后结果都给我 CSV", "好的李老板，以后的结果都用 CSV 格式发给您。")).toBe(true);
    expect(routing.claimsMemory("记住我不吃香菜", "记住了，李老板——您不吃香菜。")).toBe(true);
    // Neighbours: no claim, a question, nothing asked.
    expect(routing.claimsMemory("你叫我李老板", "好的，李老板。")).toBe(false);
    expect(routing.claimsMemory("我叫什么？", "你叫李老板，你之前让我记下了。")).toBe(false);
    expect(routing.claimsMemory("你会记住我的称呼吗？", "会记住的，你说一声就行。")).toBe(false);
    expect(routing.claimsMemory("今天出门要注意什么", "记住了要带伞。")).toBe(false);
    expect(routing.claimsMemory("如果我说以后都叫我王总，你会怎么做", "我会记下来，以后都这么叫你。")).toBe(false);
  });
  it("7.4: the promises, the asks and the polite questions the first word lists missed (L0 review §2)", () => {
    expect(routing.claimsMemory("其实我姓王，叫我王总", "好的，王总，以后就称呼您为王总。")).toBe(true); // seg7 verbatim
    expect(routing.claimsMemory("记住我不吃香菜", "收到，往后都不放香菜。")).toBe(true);
    expect(routing.claimsMemory("我对花生过敏", "记住了，您对花生过敏。")).toBe(true);
    expect(routing.claimsMemory("我是素食者，记得哦", "记住了，你吃素。")).toBe(true);
    expect(routing.claimsMemory("喊我老王就行", "好的老王，记住了。")).toBe(true);
    expect(routing.claimsMemory("以后叫我王总，好吗？", "好的王总，记住了。")).toBe(true);
    expect(routing.claimsMemory("以后不管什么结果都给我 CSV", "好的，记住了，以后都用 CSV。")).toBe(true);
    // Neighbours: a question is still a question.
    expect(routing.claimsMemory("你还记得我叫什么吗", "记得，你叫李老板，记住了。")).toBe(false);
    expect(routing.claimsMemory("你会记住我的称呼吗？", "会记住的。")).toBe(false);
    expect(routing.claimsMemory("我以前对花生过敏，现在好了，你觉得为什么", "记住了。")).toBe(false);
  });
  it("7.5: forgetting is told from the owner forgetting and from dropping a task, in the cases the first lists got wrong", () => {
    expect(routing.forgetsMemory("别记我叫李老板了")).toBe(true);
    expect(routing.forgetsMemory("帮我忘掉我的称呼")).toBe(true);
    expect(routing.forgetsMemory("给我忘掉我说的那个叫法")).toBe(true);
    expect(routing.forgetsMemory("忘掉我的称呼，好吗")).toBe(true);
    expect(routing.forgetsMemory("忘掉我的那张表，重新做")).toBe(false);
    expect(routing.forgetsMemory("忘掉这个任务，按我的习惯重新做")).toBe(false);
    expect(routing.forgetsMemory("忘掉我叫你做的那件事")).toBe(false);
    // Neighbours kept: a habit alone is still what moni remembers; the owner forgetting is not.
    expect(routing.forgetsMemory("忘掉我的习惯")).toBe(true);
    expect(routing.forgetsMemory("我忘了我的称呼是什么")).toBe(false);
  });
  it("7.1 words: forgetOnly reads the planner's evidence or quote", () => {
    for (const w of ["忘掉我的称呼", "帮我忘掉我的称呼吧", "顺便忘掉我的称呼", "忘掉我的称呼，好吗", "别记我的偏好了。谢谢"])
      expect(routing.forgetOnly(w), w).toBe(true);
    for (const w of ["忘掉我的称呼，再帮我做一份水果清单", "忘掉我的称呼再帮我做一份水果清单", "别管甲表了，顺便忘掉我的称呼",
      "别管甲表了", "再帮我做一份水果清单", ""])
      expect(routing.forgetOnly(w), w).toBe(false);
  });
  it("forgetting what moni remembers is told apart from dropping a task and from the owner forgetting", () => {
    expect(routing.forgetsMemory("忘掉我的称呼")).toBe(true);
    expect(routing.forgetsMemory("别记我的偏好了")).toBe(true);
    expect(routing.forgetsMemory("把你记的关于我的都忘掉")).toBe(true);
    expect(routing.forgetsMemory("忘记我说的那个叫法")).toBe(true);
    expect(routing.forgetsMemory("忘掉这件任务")).toBe(false);
    expect(routing.forgetsMemory("「甲表选最新行」不要了")).toBe(false);
    expect(routing.forgetsMemory("我忘记了我的密码放哪")).toBe(false);
    expect(routing.forgetsMemory("你会忘记我的称呼吗？")).toBe(false);
    expect(routing.forgetsMemory("为什么你忘掉了我的称呼")).toBe(false);
  });
});

const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const ORG = "00000000-0000-4000-8000-000000000001";
const PROJECT = "00000000-0000-4000-8000-000000000101";
const user = { organizationId: ORG, projectId: PROJECT, userId: "fixture-super-admin" };
const actor: Actor = { ...user, displayName: "测试", roles: ["super_admin"], authMode: "fixture", csrfToken: "" };
const origin = "http://127.0.0.1:9";

describe.skipIf(!isDisposableTestDatabaseUrl(databaseUrl))("L0 ② and ③ on the routing path (local database)", () => {
  const schema = "meml0_" + randomUUID().replaceAll("-", "");
  const pool = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + schema });
  const database = new MonitorDatabase(pool);
  const tx = <T>(work: (t: StoreTransaction) => Promise<T>) => database.transaction(user, work);
  let chat = "";

  beforeAll(async () => {
    await pool.query("CREATE SCHEMA " + schema);
    await applyMigrations(pool);
    await seedLocalFixture(pool);
    chat = await tx(ensureMainSession);
    // The member's main Bot owns the main session, so a preference can be handed to it (startReply).
    await tx(t => t.query("UPDATE monitor_chats SET bot_id=$2 WHERE id=$1", [chat, "native:" + origin + "/bots/dev"]));
  }, 30_000);
  afterAll(async () => {
    try { await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE"); } finally { await database.close(); }
  });

  const task = (title: string, message: string, status = "RUNNING") => tx(async t => {
    const { task: made } = await acceptTask(t, { requestId: randomUUID(), message, sessionId: chat, title }, null);
    await t.query("UPDATE monitor_tasks SET status=$2,thread_id=$3,native_run='{}'::jsonb WHERE id=$1", [made.id, status, "th-" + made.id]);
    return made.id;
  });
  const setStatus = (id: string, status: string) => tx(t => t.query("UPDATE monitor_tasks SET status=$2 WHERE id=$1", [id, status]));
  const say = (message: string) => tx(async t => (await routing.beginRouting(t, actor, { chat, bot: "dev", message, requestId: randomUUID(),
    digest: "a".repeat(64), semantic: true, primary: false, targets: await routing.activeTargets(t, chat, true) })).routingId);
  // L0 review 7.3 (test problem 1): as the worker does (cm:712), the planning message is built from the database first. It
  // sets primary (no other turn of this chat running) and shortAnswer; a recheck builds it again. Only then does the
  // planner's stubbed output land. Before, primary:false was given with nothing running, so a hand-over could not be busy.
  const plan = (id: string) => tx(async t => {
    const row = await routing.readPending(t, id, true);
    if (row?.routing.state === "start") await routing.planningMessage(t, row);
  });
  const decide = async (id: string, choice: Choice | undefined) => {
    await plan(id);
    return tx(t => routing.finishRouting(t, actor, origin, id, choice, true));
  };
  const turn = (id: string) => tx(async t => (await t.query<{ answer: string | null; status: string; routing: { state: string; action?: string; rechecked?: boolean;
    primary?: boolean; candidates?: { id: string }[] } }>("SELECT answer,status,routing FROM monitor_chat_turns WHERE id=$1", [id])).rows[0]!);
  // A turn handed to the main Bot stays SUBMITTING here (no native run in this test); put it back so the next one can start.
  const settle = (id: string) => tx(t => t.query("UPDATE monitor_chat_turns SET status='READY' WHERE id=$1", [id]));
  // A turn left to be read again blocks the next one's planning message (cm:621-624); close it after the assertion.
  const close = (id: string) => tx(t => t.query(`UPDATE monitor_chat_turns SET routing=routing||'{"state":"done"}'::jsonb WHERE id=$1`, [id]));
  // A turn the main Bot is really working on, as chat.ts leaves it: WORKING, its routing done.
  const running = () => tx(async t => {
    const id = (await routing.beginRouting(t, actor, { chat, bot: "dev", message: "帮我查一下今天的天气", requestId: randomUUID(),
      digest: "b".repeat(64), semantic: true, primary: true, targets: [] })).routingId;
    await t.query("UPDATE monitor_chat_turns SET status='WORKING',routing=$2 WHERE id=$1", [id, { state: "done", action: "chat" }]);
    return id;
  });
  const BUSY_PREFERENCE = "我正忙着上一件事，这条偏好先没记下。等它结束你再说一次，我就记到你的偏好里。";
  const number = async (turnId: string, taskId: string) => (await turn(turnId)).routing.candidates!.findIndex(c => c.id === taskId) + 1;
  const status = (id: string) => tx(async t => (await t.query<{ status: string }>("SELECT status FROM monitor_tasks WHERE id=$1", [id])).rows[0]!.status);
  const taskCount = () => tx(async t => (await t.query("SELECT 1 FROM monitor_tasks")).rowCount);
  const lastCard = () => tx(async t => (await t.query<{ picked: string | null; keys: string[] }>(
    "SELECT picked,keys FROM monitor_revoke_cards WHERE chat_id=$1 ORDER BY created_at DESC LIMIT 1", [chat])).rows[0]);

  it("② 「记下了」 with nothing saved is read again; said twice, it goes to the main Bot as a preference", async () => {
    const said = "记住我不吃香菜";
    const lie = await say(said);
    const claim: Choice = { action: "answer", text: "记下了：你不吃香菜。以后聊到吃什么时，我会避开香菜。" };
    await decide(lie, claim);
    expect(await turn(lie)).toMatchObject({ answer: null, routing: { state: "start", rechecked: true } });
    await decide(lie, claim);
    const handed = await turn(lie);
    expect(handed.routing).toMatchObject({ state: "done", action: "preference" });
    expect(handed.status).toBe("SUBMITTING");
    expect(handed.answer).toBeNull();
    await settle(lie);
    // Neighbour (L2: the old preference action is read once more for a remember first): said twice, the main Bot.
    const asked = await say("以后结果都给我 CSV");
    await decide(asked, { action: "preference" });
    expect((await turn(asked)).routing).toMatchObject({ state: "start", rechecked: true });
    await decide(asked, { action: "preference" });
    expect((await turn(asked)).routing).toMatchObject({ state: "done", action: "preference" });
    await settle(asked);
    // Neighbour: an answer that promises nothing stays as written.
    const plain = await say("你叫我李老板");
    await decide(plain, { action: "answer", text: "好的，李老板。" });
    expect((await turn(plain)).answer).toBe("好的，李老板。");
  });

  it("② 7.2: nothing already saved makes an answer's 「记住了」 true: the answer saved nothing in this turn", async () => {
    // The old value fooled the 「already saved」 check (L0 review §2): 李老板 and 不吃香菜 were in both the words and the answer.
    await tx(t => savePreference(t, { topic: "称呼", value: "称呼主人为「李老板」", project: "" }, "chat"));
    await tx(t => savePreference(t, { topic: "饮食", value: "不吃香菜", project: "" }, "chat"));
    for (const [said, answer] of [
      ["别叫我李老板了，叫我王总", "好的王总，记住了，以后不叫您李老板了。"],
      ["记住我不吃香菜，也不吃葱", "记住了，您不吃香菜也不吃葱。"],
      ["记住我不喝咖啡", "记住了，李老板——您不喝咖啡。"],
      // Saved already, and still read again: only the main Bot's save makes 「记住了」 true (one more turn, never a false one).
      ["以后都叫我李老板，记住", "好的李老板，记住了，以后都这么称呼您。"],
    ] as const) {
      const id = await say(said);
      await decide(id, { action: "answer", text: answer });
      expect(await turn(id), said).toMatchObject({ answer: null, routing: { state: "start", rechecked: true } });
      await close(id);
    }
    // Said again, the rename goes to the main Bot as a preference (it saves 王总 with its tool, then says so).
    const rename = await say("别叫我李老板了，叫我王总");
    await decide(rename, { action: "answer", text: "好的王总，记住了，以后不叫您李老板了。" });
    await decide(rename, { action: "answer", text: "好的王总，记住了。" });
    expect(await turn(rename)).toMatchObject({ answer: null, status: "SUBMITTING", routing: { state: "done", action: "preference" } });
    await settle(rename);
  });

  it("② 7.3: with another turn really running, the preference is not lost silently: moni says so in Codex X17's words", async () => {
    const busy = await running();
    const id = await say("记住我不吃葱");
    await decide(id, { action: "answer", text: "记下了：你不吃葱。" });
    expect(await turn(id)).toMatchObject({ answer: null, routing: { state: "start", rechecked: true, primary: false } });
    await decide(id, { action: "answer", text: "记下了：你不吃葱。" });
    expect(await turn(id)).toMatchObject({ answer: BUSY_PREFERENCE, status: "READY", routing: { state: "done", action: "busy" } });
    // The planner's own preference action while busy says the same, not 「当前有其他请求正在执行……」 (L2: once read again).
    const asked = await say("以后结果都给我 CSV");
    await decide(asked, { action: "preference" });
    await decide(asked, { action: "preference" });
    expect(await turn(asked)).toMatchObject({ answer: BUSY_PREFERENCE, routing: { state: "done", action: "busy" } });
    // L2 (design N2 / M12): the planner's remember is kept at once, busy or not; no main Bot is needed.
    const kept = await say("记住我不吃葱");
    await decide(kept, { action: "remember", items: [{ kind: "preference", topic: "葱", value: "不吃葱", quote: "记住我不吃葱" }] });
    expect(await turn(kept)).toMatchObject({ answer: "记住了：你不吃葱。\n记住了 · 葱：不吃葱 · 撤回", status: "READY", routing: { action: "remember" } });
    // Neighbour: another busy hand-over keeps its own words.
    const other = await say("你写一段长一点的自我介绍");
    await decide(other, { action: "chat" });
    expect((await turn(other)).answer).toBe("当前有其他请求正在执行，请明确要查询或修改的内容。");
    await settle(busy);
  });

  it("③ 「忘掉我的称呼」 cancels nothing and makes no task: L2 forgets the name itself, never the newest other item", async () => {
    // seg3: the rename had become a task; 「忘掉我的称呼」 was then read as cancelling it.
    const rename = await task("把称呼从李老板更正为王总", "其实我姓王，叫我王总");
    // L0 review 7.9: this test saves its own name, so it also holds when run alone.
    await tx(t => savePreference(t, { topic: "称呼", value: "称呼主人为「李老板」", project: "" }, "chat"));
    await tx(t => savePreference(t, { topic: "饮食", value: "不吃香菜", project: "" }, "chat"));
    const forget = await say("忘掉我的称呼");
    await plan(forget);
    await decide(forget, { action: "cancel", target: await number(forget, rename), evidence: "忘掉我的称呼" });
    expect(await status(rename)).toBe("RUNNING");
    expect(await turn(forget)).toMatchObject({ answer: expect.stringMatching(/^忘掉了。/), routing: { state: "done", action: "forget" } });
    // The name is forgotten, though 饮食 was saved after it; the answer never says the name.
    const live = await tx(async t => (await t.query<{ topic: string; status: string }>("SELECT topic,status FROM monitor_preferences WHERE topic IN ('称呼','饮食')")).rows);
    expect(Object.fromEntries(live.map(r => [r.topic, r.status]))).toEqual({ 称呼: "forgotten", 饮食: "active" });
    expect((await turn(forget)).answer).not.toContain("李老板");
    // seg7: the planner made it a new task instead. No task is made; nothing is left to forget, and moni says so.
    const before = await taskCount();
    const again = await say("忘掉我的称呼");
    await decide(again, { action: "work", items: [{ kind: "task", quote: "忘掉我的称呼" }] });
    expect(await turn(again)).toMatchObject({ answer: "这个我没记过。", routing: { action: "forget" } });
    expect(await taskCount()).toBe(before);
    await setStatus(rename, "DONE");
  });

  it("③ 7.1: another request in the same message is still done, and (L2) its forget part too", async () => {
    const named = (value: string) => tx(t => savePreference(t, { topic: "称呼", value, project: "" }, "chat"));
    const name = () => tx(async t => (await t.query<{ status: string }>("SELECT status FROM monitor_preferences WHERE kind='name' ORDER BY updated_at DESC LIMIT 1")).rows[0]?.status);
    const before = (await taskCount())!;
    // The planner quotes the whole message for its one item (单项用完整新消息): the list is made, not swallowed.
    await named("称呼主人为「李老板」");
    const whole = await say("忘掉我的称呼，再帮我做一份水果清单");
    await decide(whole, { action: "work", items: [{ kind: "task", quote: "忘掉我的称呼，再帮我做一份水果清单" }] });
    expect((await turn(whole)).routing.action).toBe("work");
    expect(await taskCount()).toBe(before + 1);
    // The forget half is done too, after the list, and said.
    expect((await turn(whole)).answer).toMatch(/^我来做「再帮我做一份水果清单」，做好后把结果放在这里。\n忘掉了。/);
    expect(await name()).toBe("forgotten");
    // Split in two: the forget item makes no task (it is not work); the other item does.
    await named("称呼主人为「王总」");
    const split = await say("忘掉我的称呼，再帮我整理一份蔬菜清单");
    await decide(split, { action: "work", items: [{ kind: "task", quote: "忘掉我的称呼" }, { kind: "task", quote: "再帮我整理一份蔬菜清单" }] });
    expect(await taskCount()).toBe(before + 2);
    expect((await turn(split)).answer).toContain("忘掉了。");
    // 「别管甲表了」 still cancels 甲表, with the cancel words or the whole message as evidence; the name is forgotten too.
    const a = await task("甲表合并", "交办：合并甲表"), b = await task("乙表合并", "交办：合并乙表");
    await named("称呼主人为「老王」");
    const one = await say("别管甲表了，顺便忘掉我的称呼");
    await plan(one);
    await decide(one, { action: "cancel", target: await number(one, a), evidence: "别管甲表了" });
    expect(await status(a)).toBe("PAUSING");
    expect((await turn(one)).answer).toMatch(/^「甲表合并」正在取消。\n忘掉了。/);
    const all = await say("别管乙表了，顺便忘掉我的称呼");
    await plan(all);
    await decide(all, { action: "cancel", target: await number(all, b), evidence: "别管乙表了，顺便忘掉我的称呼" });
    expect(await status(b)).toBe("PAUSING");
    // Nothing named is left: moni says so, and the cancel stands.
    expect((await turn(all)).answer).toBe("「乙表合并」正在取消。\n这个我没记过。");
    await tx(t => t.query("UPDATE monitor_tasks SET status='DONE' WHERE status<>'DONE'"));
  });


  it("7.6: the planning message says a reminder at set times is watch or a task, not a preference", async () => {
    const id = await say("以后每天 9 点提醒我开会");
    const sent = await tx(async t => routing.planningMessage(t, (await routing.readPending(t, id, true))!));
    expect(sent).toContain("按时间重复的事（每天 9 点提醒我开会）仍用 watch 或任务，不是 remember。");
    await close(id);
  });

  it("③ 7.7 (L2): the item is found by its topic or its value; when the words name several, the owner is asked which, by label", async () => {
    // A schema of its own: which item is newest matters here.
    const fresh = "meml0b_pin_" + randomUUID().replaceAll("-", "");
    const pool2 = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + fresh });
    const db2 = new MonitorDatabase(pool2);
    const t2 = <T>(work: (t: StoreTransaction) => Promise<T>) => db2.transaction(user, work);
    try {
      await pool2.query("CREATE SCHEMA " + fresh);
      await applyMigrations(pool2);
      await seedLocalFixture(pool2);
      const chat2 = await t2(ensureMainSession);
      // The main Bot names the topic itself (handlers.ts:550): 「用户称呼」 is not in 「忘掉我的称呼」. Saved oldest first.
      for (const [topic, value] of [["饮食", "不吃香菜"], ["用户称呼", "称呼主人为「王总」"], ["结果格式", "交付的结果都用 CSV 文件"]] as const)
        await t2(t => savePreference(t, { topic, value, project: "" }, "chat"));
      await t2(t => savePreference(t, { topic: "表头", value: "表头用中文", project: "" }, "chat"));
      const gone = () => t2(async t => (await t.query<{ topic: string }>("SELECT topic FROM monitor_preferences WHERE status='forgotten' ORDER BY forgotten_at")).rows.map(r => r.topic));
      const forget = async (message: string) => {
        const id = await t2(async t => (await routing.beginRouting(t, actor, { chat: chat2, bot: "dev", message, requestId: randomUUID(),
          digest: "a".repeat(64), semantic: true, primary: false, targets: [] })).routingId);
        await t2(t => routing.finishRouting(t, actor, origin, id, { action: "work", items: [{ kind: "task", quote: message }] }, true));
        return (await t2(t => t.query<{ answer: string }>("SELECT answer FROM monitor_chat_turns WHERE id=$1", [id]))).rows[0]!.answer;
      };
      expect(await forget("忘掉我的称呼")).toMatch(/^忘掉了。/);      // a name word, a name topic
      expect(await gone()).toEqual(["用户称呼"]);
      expect(await forget("忘掉我说的不吃香菜")).toMatch(/^忘掉了。/); // by value
      expect(await gone()).toEqual(["用户称呼", "饮食"]);
      // Two preferences are left: neither is picked for the owner (not the newest); asked by label, nothing forgotten.
      expect(await forget("忘掉我的偏好")).toBe("对得上的有好几条：表头、结果格式。要忘掉哪一条？");
      expect(await gone()).toEqual(["用户称呼", "饮食"]);
    } finally {
      try { await pool2.query("DROP SCHEMA IF EXISTS " + fresh + " CASCADE"); } finally { await db2.close(); }
    }
  }, 30_000);

  it("③ neighbours: 「X」不要了 and 「忘掉这件任务」 still cancel the task they name", async () => {
    const a = await task("甲表选最新行", "交办：甲表按客户取最新一行"), b = await task("乙表选最新行", "交办：乙表按客户取最新一行");
    const drop = await say("「甲表选最新行」不要了");
    await decide(drop, { action: "cancel", target: await number(drop, a), evidence: "不要了" });
    expect(await status(a)).toBe("PAUSING");
    expect((await turn(drop)).answer).toBe("「甲表选最新行」正在取消。");
    // Naming the task, 忘掉 is the owner dropping it (as 不要了), not a memory: the planner's cancel stands.
    const forgetTask = await say("「乙表选最新行」忘掉这件任务吧");
    await decide(forgetTask, { action: "cancel", target: await number(forgetTask, b), evidence: "忘掉这件任务吧" });
    expect(await status(b)).toBe("PAUSING");
    for (const id of [a, b]) await setStatus(id, "DONE");
  });

  it("③ with nothing remembered and nothing changed the owner hears so, and no task is touched", async () => {
    const fresh = "meml0_empty_" + randomUUID().replaceAll("-", "");
    const pool2 = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + fresh });
    const db2 = new MonitorDatabase(pool2);
    try {
      await pool2.query("CREATE SCHEMA " + fresh);
      await applyMigrations(pool2);
      await seedLocalFixture(pool2);
      const chat2 = await db2.transaction(user, ensureMainSession);
      const id = await db2.transaction(user, async t => (await routing.beginRouting(t, actor, { chat: chat2, bot: "dev", message: "忘掉我的称呼",
        requestId: randomUUID(), digest: "a".repeat(64), semantic: true, primary: false, targets: [] })).routingId);
      await db2.transaction(user, t => routing.finishRouting(t, actor, origin, id, { action: "work", items: [{ kind: "task", quote: "忘掉我的称呼" }] }, true));
      const told = (await db2.transaction(user, t => t.query<{ answer: string }>("SELECT answer FROM monitor_chat_turns WHERE id=$1", [id]))).rows[0]!;
      expect(told.answer).toBe("这个我没记过。");
      expect((await db2.transaction(user, t => t.query("SELECT 1 FROM monitor_tasks"))).rowCount).toBe(0);
    } finally {
      try { await pool2.query("DROP SCHEMA IF EXISTS " + fresh + " CASCADE"); } finally { await db2.close(); }
    }
  }, 30_000);
});
