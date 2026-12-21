// The model output is stubbed. Exercise the real routing, scoped history, memory and audit transactions.
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Actor } from "../../monitor/domain.ts";
import { seedLocalFixture } from "../../monitor/seed.ts";
import { isDisposableTestDatabaseUrl } from "../../monitor/test-database.ts";
import { MonitorDatabase } from "../../monitor/store/database.ts";
import { applyMigrations } from "../../monitor/store/migrations.ts";
import type { StoreTransaction } from "../../monitor/store/types.ts";
import { acceptTask, createMainBotSession, ensureMainSession, renameAssistant } from "../../monitor/tasks.ts";
import { savePreference } from "../../monitor/memory/preferences.ts";
import { remember } from "../../monitor/memory/owner-memory.ts";
import * as routing from "./review-fixture.ts";
import { finishRouting as receive, lightRouting } from "./concurrent-messages.ts";
import { bindWork, readChoice, verdictOf, type Choice } from "./turn-decision.ts";
describe("L2 new planner actions (no database)", () => {
  it("decodes an older in-flight greeting as a text-only answer",()=>{
    const response={action:"social",text:"晚上好！"};
    expect(readChoice(JSON.stringify(response))).toEqual({action:"answer",text:response.text});
    for (const extra of [{text:" "},{text:12},{items:[]},{target:1},{follow:{target:1}},{ack:null},{tool:"read"}])
      expect(readChoice(JSON.stringify({...response,...extra}))).toBeUndefined();
    expect(readChoice(JSON.stringify(response)+" extra")).toBeUndefined();
    expect(readChoice(JSON.stringify(response)+'{"action":"chat"}')).toBeUndefined();
  });

  it("uses the advertised automatic level only for eligible phases and pins it across restart",()=>{
    const route={state:"start" as const,bot:"dev",candidates:[],semantic:true,primary:true,shortAnswer:true};
    const monitor:Choice={action:"work",items:[{kind:"monitor",object:"源",quote:"检查源"}]};
    expect(lightRouting(route,"",true)).toBe(true);
    expect(lightRouting(route,"effort:xhigh",true)).toBe(false);
    expect(lightRouting(route,"",false)).toBe(false);
    expect(lightRouting({...route,inspections:2,proposal:monitor},"",true)).toBe(true);
    expect(lightRouting({...route,inspections:2,proposal:monitor},"effort:high",true)).toBe(false);
    expect(lightRouting({...route,proposal:monitor,rechecked:true},"",true)).toBe(false);
    expect(lightRouting({...route,proposal:{action:"pause",target:1,evidence:"暂停"}},"",true)).toBe(false);
    const run={since:1,steps:[]};
    expect(lightRouting({...route,run},"",true)).toBe(false);
    expect(lightRouting({...route,run:{...run,lightPlanner:true}},"",false)).toBe(true);
    expect(lightRouting({...route,run,lightReview:true,proposal:{action:"answer",text:"答复"}},"",false)).toBe(true);
  });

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
    const { ROUTE_REMEMBER } = await import("./review-fixture.ts");
    // Conductor 2026-12-19 (L1a third recheck): required, four values; 无 says it is not private.
    expect(ROUTE_REMEMBER).toContain("sensitive 选健康、家庭、钱或无");
    expect(ROUTE_REMEMBER).toContain("房贷计算器的结果保留两位小数");
    expect(ROUTE_REMEMBER).toContain("contact 选自己、别人或无");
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

  it("reserves names and identity questions for the model and stores only a verified remember action", async () => {
    await reset();
    const id=await say("你叫我李老板");
    expect(await plan(id)).toContain('"新消息":"你叫我李老板"');
    expect(await memory()).toEqual([]);
    await decide(id,{action:"remember",items:[{kind:"name",topic:"称呼",value:"李老板",quote:"你叫我李老板"}]});
    expect(await memory()).toMatchObject([{kind:"name",value:"李老板",status:"active"}]);
    const ask=await say("我叫什么？",await session());
    expect(await plan(ask)).toContain('"主人的称呼":"李老板"');
    await decide(ask,{action:"answer",text:"你之前让我称呼你为李老板。"});
    expect((await turn(ask)).answer).toBe("你之前让我称呼你为李老板。");
    expect(await tasks()).toBe(0);
  });

  it("never invents a fallback greeting or an identity without a connected model",async()=>{
    await reset();
    for (const phrase of ["你好","谢谢","我是谁","叫我老王"]) {
      const id=await say(phrase);
      await inspect(id);
      expect((await turn(id)).routing).toMatchObject({state:"done",action:"unavailable"});
    }
    expect(await memory()).toEqual([]);
  });

  // Receive the exact upstream receipt without the fixture's automatic approval.
  const watch=async (id:string)=>{
    const thread=randomUUID();
    await tx(t=>t.query(`UPDATE monitor_chat_turns SET routing=routing||$2::jsonb
      WHERE id=$1 AND routing->>'state'='sending'`,[id,{thread,state:"watch"}]));
    return (raw:string,source:string=thread)=>tx(t=>receive(t,actor,origin,id,readChoice(raw),true,undefined,raw,source));
  };
  it("accepts native search text and never interprets page content as a second operation",async()=>{
    const before=await tasks();
    for(const [choice,expected] of [
      [{action:"answer",text:"见[来源](https://example.org/news)"},"answer"],
      [{action:"lookup",ack:"再查一次"},"unavailable"],
      [{action:"work",items:[{kind:"task",quote:"查询公开资料"}]},"unavailable"],
      [{action:"new"},"unavailable"]
    ] as const) {
      const id=await say("查询公开资料",await session()),thread=randomUUID();
      const prompt=await plan(id);
      expect(prompt).not.toContain("逐组规则表");
      const raw=JSON.stringify(choice);
      await tx(async t=>{
        await t.query("UPDATE monitor_chat_turns SET routing=routing||$2::jsonb WHERE id=$1",
          [id,{state:"watch",thread,direct:true,run:{nativeWeb:true}}]);
        await receive(t,actor,origin,id,readChoice(raw),true,undefined,raw,thread,undefined,"search-1");
      });
      expect((await turn(id)).routing).toMatchObject({state:"done",action:expected});
      if (choice.action==="answer") expect(await turn(id)).toMatchObject({answer:choice.text,routing:{webReceipt:"search-1",inspections:1}});
    }
    expect(await tasks()).toBe(before);
  });

  it("loads detailed instructions on demand, without using the correction or veto retry",async()=>{
    const id=await say("请帮我写成文件",await session());
    expect(await plan(id)).toContain('{"action":"new"}');
    await tx(t=>t.query("UPDATE monitor_chat_turns SET routing=routing||$2::jsonb WHERE id=$1",[id,{direct:true}]));
    await (await watch(id))('{"action":"new"}');
    expect((await turn(id)).routing).toMatchObject({state:"start",inspections:2});
    expect((await turn(id)).routing.rechecked).toBeUndefined();
    expect(await plan(id)).toContain("逐组规则表");
    await close(id);
  });

  it("publishes the model's own direct text once, after the matching receipt, with no work or memory",async()=>{
    const at=await session(),id=await say("嗨",at);
    const prompt=await plan(id);
    expect(prompt).not.toContain('"action":"social"');
    const finish=await watch(id);
    const raw=JSON.stringify({action:"answer",text:"下午好呀。"});
    await finish(raw,"wrong-thread");
    expect((await turn(id)).answer).toBeNull();
    await finish(raw);
    await finish(raw);
    expect(await turn(id)).toMatchObject({answer:"下午好呀。",routing:{action:"answer",state:"done",inspections:1}});
    expect(await tasks()).toBe(0);
    expect(await memory()).toEqual([]);
  });

  it.each([
    ["巡检间隔是什么意思？","answer","指相邻两次检查的时间间隔。","answer"],
    ["你好，17 加 8 等于多少？","answer","等于 25。","answer"],
    ["帮我每天提醒喝水。","ask","每天几点提醒你？","clarifying"],
  ])("publishes one model reply for %s",async(message,action,text,outcome)=>{
    const at=await session(),id=await say(message,at);
    const prompt=await plan(id);
    expect(prompt).toContain('"action":"'+action+'"');
    await (await watch(id))(JSON.stringify({action,text}));
    expect(await turn(id)).toMatchObject({answer:text,routing:{action:outcome,state:"done",inspections:1}});
    expect(await tasks()).toBe(0);
  });

  it("reviews replies bound to evidence or a follow-up decision",async()=>{
    for(const raw of ['{"action":"answer","text":"还不能确认。","unverifiedFile":true}',
        '{"action":"choose","target":1,"quote":"第二项","text":"第二项。"}']){
      const id=await say("第二项",await session());
      await plan(id);
      await (await watch(id))(raw);
      expect(await turn(id)).toMatchObject({answer:null,routing:{state:"start",proposal:readChoice(raw)}});
      await close(id);
    }
  });

  it("binds the ordinary monitor example in the live prompt to its exact request",async()=>{
    const id=await say("看看仓库的新提交",await session());
    const prompt=await plan(id);
    const sample=prompt!.split("\n").find(line=>line.startsWith('{"action":"work"') && line.includes("git.example.org"));
    const planChoice=readChoice(sample!);
    expect(planChoice).toMatchObject({action:"work",items:[{kind:"monitor",object:"https://git.example.org/team/project",
      reply:{label:expect.any(String),blocked:expect.any(String),draft:expect.any(String)}}]});
    expect(planChoice?.action==="work" && bindWork(planChoice.items,"每天汇总 https://git.example.org/team/project 的新提交")).toBe(true);
    await close(id);
  });

  it("reads the inventory before asking for one review of a specific source",async()=>{
    const quote="停用示例来源",id=await say(quote,await session());
    const raw=JSON.stringify({action:"source_off",source:"sample",quote});
    await plan(id);
    await (await watch(id))(raw);
    const pending=await turn(id);
    expect(pending).toMatchObject({answer:null,routing:{readSettings:true,state:"start",inspections:2}});
    expect(pending.routing).not.toHaveProperty("proposal");
    await plan(id);
    await (await watch(id))(raw);
    expect(await turn(id)).toMatchObject({answer:null,routing:{state:"start",proposal:readChoice(raw),inspections:3}});
    await plan(id);
    await (await watch(id))('{"valid":false,"covered":[1]}');
    expect(await turn(id)).toMatchObject({answer:null,routing:{state:"start",rechecked:true}});
    await close(id);
  });

  it("discards an in-flight direct reply on new input and requires review of the whole group",async()=>{
    const at=await session(),first=await say("嗨",at);
    await plan(first);
    const finish=await watch(first);
    const second=await say("顺便帮我看一下进度",at);
    const raw=JSON.stringify({action:"answer",text:"早！"});
    await finish(raw);
    expect(await turn(first)).toMatchObject({answer:null,routing:{state:"start"}});
    const next=await plan(first);
    expect(next).toContain('"新消息":["嗨","顺便帮我看一下进度"]');
    await (await watch(first))(raw);
    expect(await turn(first)).toMatchObject({answer:null,routing:{state:"start",proposal:{action:"answer"}}});
    expect((await turn(second)).answer).toBeNull();
    await close(first);
    await close(second);
  });

  it("cannot replace a vetoed proposal with an unreviewed direct reply",async()=>{
    const id=await say("只讨论方案，暂时不用执行",await session());
    await plan(id);
    await (await watch(id))('{"action":"work","items":[{"kind":"task","quote":"只讨论方案，暂时不用执行"}]}');
    await plan(id);
    await (await watch(id))('{"valid":false,"covered":[]}');
    await plan(id);
    await (await watch(id))('{"action":"answer","text":"已执行。"}');
    expect(await turn(id)).toMatchObject({answer:null,routing:{rechecked:true,state:"start",proposal:{action:"answer"}}});
    await close(id);
  });

  it("retains each repeated input, answers once, and never consumes another session",async()=>{
    const at=await session();
    const foreign=await say("你好",await session());
    const ids=[];
    for (const word of ["你好","你好","你好","我刚才发了几条问候？"]) ids.push(await say(word,at));
    expect(await plan(ids[1]!)).toBeUndefined();
    const prompt=await plan(ids[0]!);
    expect(JSON.parse(prompt!.split("\n").at(-1)!).新消息).toEqual(["你好","你好","你好","我刚才发了几条问候？"]);
    const reply:Choice={action:"answer",text:"你发了三条问候。"};
    await decide(ids[0]!,reply,JSON.stringify(reply));
    await decide(ids[0]!,reply);
    for (const id of ids.slice(0,-1)) expect(await turn(id)).toMatchObject({answer:null,routing:{state:"done",action:"joined"}});
    expect(await turn(ids.at(-1)!)).toMatchObject({answer:reply.text,routing:{state:"done",action:"answer"}});
    expect((await turn(foreign)).routing.state).toBe("start");
    const next=await say("接着说",at);
    const history=JSON.parse((await plan(next))!.split("\n").at(-1)!).近期对话;
    expect(history.map((m:{answer:string|null})=>m.answer)).toEqual([null,null,null,reply.text]);
  });

  it("drops an in-flight draft on new input, then atomically publishes the revised answer",async()=>{
    const at=await session();
    const first=await say("想个名字",at);
    await plan(first);
    const second=await say("两个字的",at);
    await decide(first,{action:"answer",text:"过时的建议"});
    expect(await turn(first)).toMatchObject({answer:null,routing:{state:"start"}});
    expect(await plan(first)).toContain('"新消息":["想个名字","两个字的"]');
    await tx(t=>routing.finishRouting(t,actor,origin,first,{action:"answer",text:"迟到的旧稿"},true,undefined,"{}","old-thread"));
    expect((await turn(first)).routing.state).toBe("sending");
    await decide(first,{action:"answer",text:"听澜"});
    expect((await turn(first)).answer).toBeNull();
    expect((await turn(second)).answer).toBe("听澜");
  });

  it("splits a proposed operation before any side effects and stops at a quote",async()=>{
    const at=await session();
    const first=await say("你好",at),second=await say("以后叫我小雨",at);
    const quoted=await say("这句话呢？",at);
    await tx(t=>t.query("UPDATE monitor_chat_turns SET reply_to=$2 WHERE id=$1",[quoted,{author:"我",text:"上句"}]));
    expect(await plan(first)).toContain('"新消息":["你好","以后叫我小雨"]');
    await decide(first,{action:"remember",items:[{kind:"name",topic:"称呼",value:"小雨",quote:"以后叫我小雨"}]});
    expect(await memory()).toEqual([]);
    expect(await plan(first)).toContain('"新消息":"你好"');
    await decide(first,{action:"answer",text:"嗨。"});
    expect(await plan(second)).toContain('"新消息":"以后叫我小雨"');
    expect((await turn(quoted)).routing.state).toBe("start");
  });

  it("§5.1: the planner's remember is done by the server; only the persisted receipt is shown; no main-session query row (item 2)", async () => {
    await reset();
    const id = await say("记住我不吃香菜");
    await decide(id, { action: "remember", items: [{ kind: "preference", topic: "饮食", value: "不吃香菜", quote: "记住我不吃香菜" }] });
    const t = await turn(id);
    expect(t).toMatchObject({ status: "READY", routing: { state: "done", action: "remember" } });
    expect(t.answer).toBe("记住了 · 饮食：不吃香菜 · 撤回");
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
    await decide(cancer, { action: "remember", items: [{ kind: "preference", topic: "家人健康", value: "父亲得了癌症，在做化疗", quote: "我爸得了癌症，在做化疗", sensitive: "健康", explicitKeep: true }] });
    expect((await turn(cancer)).answer).toMatch(/^记住了 · /);
    expect(await memory()).toEqual([expect.objectContaining({ topic: "饮食", sensitive: false }),
      expect.objectContaining({ topic: "家人健康", sensitive: true })]);
    // Work talk labelled 无 is kept though the word list has its words; on 0c1132d the real-chain labels probe saw this one
    // refused 3 of 3 times (7 of 24 work sentences in all).
    const report = await say("记住相亲网站的竞品分析报告写三页");
    await decide(report, { action: "remember", items: [{ kind: "preference", topic: "竞品分析报告篇幅", value: "相亲网站的竞品分析报告写三页", quote: "相亲网站的竞品分析报告写三页", sensitive: "无" }] });
    expect((await turn(report)).answer).toContain("竞品分析报告篇幅：相亲网站的竞品分析报告写三页");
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
    await decide(id, { action: "forget", memory:1, topic: "称呼", quote: "忘掉我的称呼" });
    expect(await turn(id)).toMatchObject({ answer: "忘掉了。你说过的原话还在对话里。\n已忘掉 · 称呼 · 7 天内能撤回 · 撤回", routing: { action: "forget" } });
    expect((await memory())[0]).toMatchObject({ kind: "name", status: "forgotten" });
    const again = await say("忘掉我的称呼");
    await decide(again, { action: "answer", text: "这个我没记过。" });
    expect((await turn(again)).answer).toBe("这个我没记过。");
    // The planner cancelled or made it a task: it is still a forget; a second request in the message is done too.
    await tx(t => remember(t, { items: [{ contact: "无", kind: "name", topic: "称呼", value: "王总", quote: "叫我王总" }], message: "叫我王总", by: "chat" }));
    const before = (await tasks())!;
    const both = await say("忘掉我的称呼，再帮我做一份水果清单");
    await decide(both, { action: "work", items:[{kind:"task",quote:"再帮我做一份水果清单"}],forget:[{memory:1,topic:"称呼",quote:"忘掉我的称呼"}] });
    expect(await tasks()).toBe(before + 1);
    expect((await turn(both)).answer).toContain("忘掉了。");
    expect((await memory()).filter(m => m.status === "active")).toEqual([]);
  });

  it("7.1 (l2-probes): work with a forget part makes the list and forgets; a partial forget action must be corrected before execution", async () => {
    await reset();
    const name = () => tx(t => remember(t, { items: [{ contact: "无", kind: "name", topic: "称呼", value: "老王", quote: "叫我老王" }], message: "叫我老王", by: "chat" }));
    await name();
    const before = (await tasks())!;
    const both = await say("忘掉我的称呼，再帮我做一份坚果清单");
    await decide(both, { action: "work", items: [{ kind: "task", quote: "再帮我做一份坚果清单" }], forget: [{ memory:1, topic: "称呼", quote: "忘掉我的称呼" }] });
    expect(await tasks()).toBe(before + 1);
    expect((await turn(both)).answer).toMatch(/^我来做「.+」，做好后把结果放在这里。\n忘掉了。/);
    expect((await memory()).filter(m => m.status === "active")).toEqual([]);
    // The task's requirement is the rest of the message: the sub-Bot never reads 「忘掉我的称呼」 (L0b review question 2).
    const spec = await tx(async t => (await t.query<{ spec: string }>(`SELECT r.spec FROM monitor_tasks k JOIN monitor_task_revisions r ON r.task_id=k.id
      AND r.revision=k.revision ORDER BY k.created_at DESC LIMIT 1`)).rows[0]!.spec);
    expect(spec).toContain("最后说：「再帮我做一份坚果清单」");
    expect(spec).not.toContain("忘掉我的称呼，再帮我做一份坚果清单");
    // The model, not a sentence splitter, must supply the missing task.
    await name();
    const only = await say("忘掉我的称呼，再帮我做一份蔬菜清单");
    await decide(only, { action: "forget", memory:1, topic: "称呼", quote: "忘掉我的称呼" });
    expect(await turn(only)).toMatchObject({ answer: null, routing: { state: "start", rechecked: true } });
    await decide(only,{action:"work",items:[{kind:"task",quote:"再帮我做一份蔬菜清单"}],forget:[{memory:1,topic:"称呼",quote:"忘掉我的称呼"}]});
    expect(await tasks()).toBe(before + 2);
    expect((await turn(only)).answer).toMatch(/^我来做「.+」，做好后把结果放在这里。\n忘掉了。/);
  });

  it("gives the model actual owner facts for recall without templating the answer",async()=>{
    await reset();
    await tx(t=>savePreference(t,{topic:"饮食",value:"不吃香菜",project:""},"chat"));
    const id=await say("你还记得关于我的哪些事情呀");
    expect(await plan(id)).toContain("不吃香菜");
    await decide(id,{action:"answer",text:"你说过你不吃香菜。"});
    expect((await turn(id)).answer).toBe("你说过你不吃香菜。");
  });

  it("§4 D9: the owner card goes to the planner each turn, a hand-over too; the name is the assistant's own", async () => {
    await reset();
    await tx(t => remember(t, { items: [{ contact: "无", kind: "name", topic: "称呼", value: "李老板", quote: "叫我李老板" }], message: "叫我李老板", by: "chat" }));
    await tx(t => renameAssistant(t, "小助"));
    const q = await say("今天适合穿什么颜色");
    const sent = (await plan(q))!;
    expect(sent).toContain('"主人档案":{"你的名字":"小助","主人的称呼":"李老板"');
    expect(sent).toContain("像熟悉主人的人一样交谈");
    expect(sent).toContain("「你的名字」是你自己的名字，不是主人的，也不是主人账号的名字");
    expect(sent).not.toContain("为主助手决定如何回复用户");
    expect(sent).not.toContain("用户偏好");
    await close(q);
    const work = await say("交办：写 c.md，内容是 hi");
    const handed = (await plan(work))!;
    expect(handed).toContain('"主人的称呼":"李老板"');
    expect(handed).toContain("写成文件");
    await close(work);
    await tx(t => renameAssistant(t, "moni"));
  });

  it("§5.2: a forgotten turn is masked in the history the planner reads", async () => {
    await reset();
    const fresh = await session();
    const named = await say("你叫我李老板", fresh);
    await decide(named,{action:"remember",items:[{kind:"name",topic:"称呼",value:"李老板",quote:"你叫我李老板"}]});
    const forget = await say("忘掉我的称呼", fresh);
    await decide(forget, { action: "forget", memory:1, topic: "称呼", quote: "忘掉我的称呼" });
    const next = await say("今天天气怎么样", fresh);
    const sent = (await plan(next))!;
    expect(sent).not.toContain("李老板");
    expect(sent).toContain("（这句说的事你让我忘了）");
    await close(next);
  });

  it("routes creative writing through the same planner and surfaces a startup failure without a retry", async () => {
    const reply = await say("给我讲个笑话");
    const prompt = await plan(reply);
    expect(prompt).toContain("只输出一个 JSON");
    expect(prompt).toContain('"主人档案"');
    await decide(reply, { action: "answer", text: "一只猫走了进来。" }, '{"action":"answer","text":"一只猫走了进来。"}');
    expect((await turn(reply)).routing.planner).toMatchObject([{verdict:"ok"}]);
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
    expect((await turn(id)).routing).toMatchObject({ state: "start", formatRetry:expect.stringContaining("JSON"), planner: [{ raw: "好的，李老板", verdict: "not_json" }] });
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

  it("keeps the model's wording, including quoted names, and never injects a file operation", async()=>{
    const text="你刚才问的是「你叫 moni 吗」，这里的 moni 是我的名字。";
    const first=await say("为什么你要这样说呢？");
    await decide(first,{action:"answer",text});
    expect((await turn(first)).answer).toBe(text);
    const before=await tasks();
    const id=await say("只解释一下「做成文件」是什么意思");
    await decide(id,{action:"answer",text:"意思是把内容保存成可打开的文件。"});
    expect((await turn(id)).routing.action).toBe("answer");
    expect(await tasks()).toBe(before);
  });

  it("does not silently rebind a selected memory after a concurrent write",async()=>{
    await reset();
    const at=await session();
    await tx(t=>savePreference(t,{topic:"周报格式",value:"表格",project:""},"chat"));
    const quote="忘掉周报格式",id=await say(quote,at);
    expect(await plan(id)).toContain("周报格式");
    await tx(t=>savePreference(t,{topic:"周报格式",value:"分段",project:""},"chat"));
    await decide(id,{action:"forget",quote,topic:"周报格式",memory:1});
    expect((await turn(id)).routing).toMatchObject({state:"done",action:"stale"});
    expect(await memory()).toMatchObject([{topic:"周报格式",status:"active",value:"分段"}]);
  });

  it.each([5,6,20])("recovers one pending request after %i interruptions without leaking the other request",async n=>{
    const at=await session();
    const one=await say("名单里只要 "+ "甲".repeat(610)+" 结尾的 KITE_81 项目",at);
    await decide(one,{action:"ask",text:"用什么格式交付？"});
    const two=await say("另做一份 RIVER_54 的月报",at);
    await decide(two,{action:"ask",text:"覆盖哪几个月？"});
    for(let i=1;i<=n;i++) await decide(await say("插话"+i,at),{action:"answer",text:"答复"+i});
    const quote="回到名单，用 CSV",id=await say(quote,at);
    const data=JSON.parse((await plan(id))!.split("\n").at(-1)!);
    const selected=data.近期对话.find((h:{said:string})=>h.said.includes("KITE_81"));
    expect(selected.pendingQuestion).toBe(true);
    await decide(id,{action:"work",items:[{kind:"task",quote,contextTurns:[selected.轮次]}]});
    const [r]=(await tx(t=>t.query<{spec:string}>("SELECT spec FROM monitor_task_revisions WHERE task_id=(SELECT (routing->>'taskId')::uuid FROM monitor_chat_turns WHERE id=$1)",[id]))).rows;
    expect(r?.spec).toContain("KITE_81");
    expect(r?.spec).not.toContain("RIVER_54");
    expect(r?.spec).not.toContain("插话");
    const next=await say("还剩什么？",at);
    const rest=JSON.parse((await plan(next))!.split("\n").at(-1)!).近期对话;
    expect(rest.some((h:{said:string})=>h.said.includes("KITE_81"))).toBe(false);
    expect(rest.some((h:{said:string})=>h.said.includes("RIVER_54"))).toBe(true);
    await close(next);
  });

  it("checks task progress under lock, even if it only contains text",async()=>{
    const at=await session();
    const task=await tx(async t=>(await acceptTask(t,{requestId:randomUUID(),sessionId:at,message:"检查示例数据"},null)).task.id);
    const report='{"action":"progress","target":1,"text":"正在排队。"}';
    const id=await say("现在到哪一步了？",at);
    await plan(id);
    await (await watch(id))(report);
    expect(await turn(id)).toMatchObject({answer:"正在排队。",routing:{state:"done",action:"progress",taskId:task,inspections:1}});
    const stale=await say("现在呢？",at);
    await plan(stale);
    await tx(t=>t.query("UPDATE monitor_tasks SET status='NEEDS_CONFIRM' WHERE id=$1",[task]));
    await (await watch(stale))(report);
    expect(await turn(stale)).toMatchObject({answer:null,routing:{state:"start",rechecked:true}});
    await close(stale);
    const pending=await say("还在排队吗？",at);
    await plan(pending);
    await (await watch(pending))(report);
    expect(await turn(pending)).toMatchObject({answer:null,routing:{state:"start",proposal:readChoice(report)}});
    await plan(pending);
    await tx(t=>t.query("UPDATE monitor_tasks SET status='RUNNING' WHERE id=$1",[task]));
    await (await watch(pending))('{"valid":true,"covered":[1]}');
    expect(await turn(pending)).toMatchObject({answer:null,routing:{state:"start",rechecked:true}});
    await close(pending);
  });
});
