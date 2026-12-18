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
    expect(readChoice('```json\n{"action":"preference","text":"以后都称呼用户为“李老板”"}\n```')).toEqual({ action: "preference" });
  });
  it("neighbours: a bare preference as before; any other field, a non-string or an oversized text is still refused", () => {
    expect(readChoice('{"action":"preference"}')).toEqual({ action: "preference" });
    expect(readChoice('{"action":"preference","text":null}')).toEqual({ action: "preference" });
    expect(readChoice('{"action":"preference","target":1}')).toBeUndefined();
    expect(readChoice('{"action":"preference","text":"x","topic":"称呼"}')).toBeUndefined();
    expect(readChoice('{"action":"preference","text":42}')).toBeUndefined();
    expect(readChoice(JSON.stringify({ action: "preference", text: "x".repeat(4001) }))).toBeUndefined();
    expect(readChoice(JSON.stringify({ action: "preference", text: "a\0b" }))).toBeUndefined();
    // Only preference gains this: other bare actions with text stay refused.
    expect(readChoice('{"action":"chat","text":"好的"}')).toBeUndefined();
    expect(readChoice('{"action":"revoke","text":"好的"}')).toBeUndefined();
    expect(readChoice('{"action":"retry","reply":"好的"}')).toBeUndefined();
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
  // While the main session is busy (not primary), as on the real base, so "answer" is offered.
  const say = (message: string) => tx(async t => (await routing.beginRouting(t, actor, { chat, bot: "dev", message, requestId: randomUUID(),
    digest: "a".repeat(64), semantic: true, primary: false, targets: await routing.activeTargets(t, chat, true) })).routingId);
  const decide = (id: string, choice: Choice | undefined) => tx(t => routing.finishRouting(t, actor, origin, id, choice, true));
  const turn = (id: string) => tx(async t => (await t.query<{ answer: string | null; status: string; routing: { state: string; action?: string; rechecked?: boolean;
    candidates?: { id: string }[] } }>("SELECT answer,status,routing FROM monitor_chat_turns WHERE id=$1", [id])).rows[0]!);
  // A turn handed to the main Bot stays SUBMITTING here (no native run in this test); put it back so the next one can start.
  const settle = (id: string) => tx(t => t.query("UPDATE monitor_chat_turns SET status='READY' WHERE id=$1", [id]));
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
    // Neighbour: the preference action itself goes to the main Bot at once, never read again.
    const asked = await say("以后结果都给我 CSV");
    await decide(asked, { action: "preference" });
    expect((await turn(asked)).routing).toMatchObject({ state: "done", action: "preference" });
    expect((await turn(asked)).routing.rechecked).toBeUndefined();
    await settle(asked);
    // Neighbour: an answer that promises nothing stays as written.
    const plain = await say("你叫我李老板");
    await decide(plain, { action: "answer", text: "好的，李老板。" });
    expect((await turn(plain)).answer).toBe("好的，李老板。");
  });

  it("② a 「记住了」 that is true (already saved) is not read again", async () => {
    await tx(t => savePreference(t, { topic: "称呼", value: "称呼主人为「李老板」", project: "" }, "chat"));
    const id = await say("以后都叫我李老板，记住");
    await decide(id, { action: "answer", text: "好的李老板，记住了，以后都这么称呼您。" });
    expect(await turn(id)).toMatchObject({ answer: "好的李老板，记住了，以后都这么称呼您。", routing: { state: "done", action: "answer" } });
    // But a true name does not cover another thing said in the same reply: 香菜 is not saved, so it is read again.
    const other = await say("记住我不喝咖啡");
    await decide(other, { action: "answer", text: "记住了，李老板——您不喝咖啡。" });
    expect(await turn(other)).toMatchObject({ answer: null, routing: { state: "start", rechecked: true } });
  });

  it("③ 「忘掉我的称呼」 cancels nothing and makes no task: the revoke card opens with the name picked", async () => {
    // seg3: the rename had become a task; 「忘掉我的称呼」 was then read as cancelling it.
    const rename = await task("把称呼从李老板更正为王总", "其实我姓王，叫我王总");
    await tx(t => savePreference(t, { topic: "饮食", value: "不吃香菜", project: "" }, "chat"));
    const forget = await say("忘掉我的称呼");
    await decide(forget, { action: "cancel", target: await number(forget, rename), evidence: "忘掉我的称呼" });
    expect(await status(rename)).toBe("RUNNING");
    expect(await turn(forget)).toMatchObject({ answer: REVOKE_PROMPT, routing: { state: "done", action: "revoke" } });
    // The change picked on the card is the remembered name, though 饮食 was saved after it.
    const card = await lastCard();
    expect(card?.picked).toMatch(/^preference:/);
    const picked = await tx(async t => (await t.query<{ topic: string }>("SELECT topic FROM monitor_preferences WHERE id=$1",
      [card!.picked!.split(":")[1]])).rows[0]?.topic);
    expect(picked).toBe("称呼");
    // seg7: the planner made it a new task instead. No task is made; the card opens.
    const before = await taskCount();
    const again = await say("忘掉我的称呼");
    await decide(again, { action: "work", items: [{ kind: "task", quote: "忘掉我的称呼" }] });
    expect(await turn(again)).toMatchObject({ answer: REVOKE_PROMPT, routing: { action: "revoke" } });
    expect(await taskCount()).toBe(before);
    await setStatus(rename, "DONE");
  });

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
      expect(told.answer).toBe(NOTHING_TO_REVOKE);
      expect((await db2.transaction(user, t => t.query("SELECT 1 FROM monitor_tasks"))).rowCount).toBe(0);
    } finally {
      try { await pool2.query("DROP SCHEMA IF EXISTS " + fresh + " CASCADE"); } finally { await db2.close(); }
    }
  }, 30_000);
});
