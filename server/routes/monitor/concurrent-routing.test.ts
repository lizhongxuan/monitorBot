// Flywheel R2e: the main session's concurrent routing on the real base (records r05b, r12c, r14b, r15c of
// .worktrees/final-polish/tests/monitor/flywheel-e2e/record-20261218). The planner's choice is fixed here, as the
// real model gave it; tests/monitor/flywheel-routing/route-probe.mts asks real DeepSeek for it instead.
// Use the raw protocol for the review boundary, and explicit model verdicts for the task transactions.
import { answerCases } from "./review-cases.ts";
import { inspect as trace } from "../../monitor/trace/index.ts";
import { finishRouting as submit, retryFailedPlan, planningMessage, readPending } from "./concurrent-messages.ts";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Actor } from "../../monitor/domain.ts";
import { seedLocalFixture } from "../../monitor/seed.ts";
import { isDisposableTestDatabaseUrl } from "../../monitor/test-database.ts";
import { MonitorDatabase } from "../../monitor/store/database.ts";
import { applyMigrations } from "../../monitor/store/migrations.ts";
import type { StoreTransaction } from "../../monitor/store/types.ts";
import { upsertCapability } from "../../monitor/store/repositories.ts";
import { settleResearch } from "../../monitor/scheduled-research.ts";
import { changeScheduledMonitor, scheduledMonitors, taskChanges, cancelTask, mainBotId, acceptTask, commandTask, ensureMainSession, getTask, taskWork } from "../../monitor/tasks.ts";
import { selectionForTask } from "../../monitor/managed-bots/selection-input.ts";
import { issueTaskKey } from "../../monitor/tools/gateway.ts";
import { activeTargets, beginRouting, finishRouting, rejectProposal } from "./review-fixture.ts";
import { localGuide, localReview } from "./local-intent.ts";
import { botEditGuide } from "./conversation-settings.ts";
import { followGuide } from "../../monitor/follow-links.ts";
import { isMonitorRegistration, rejectedService, reviewFailure, reviewPrompt, reviewVerdict } from "./proposal-review.ts";
import { clockField, correctionFor, dailyExample, readChoice, type Choice } from "./turn-decision.ts";
import { writeBack } from "../../monitor/task-runner.ts";
import { UNREAD_FILE } from "./native-run.ts";

// Read only instructions generated in tests, never production messages.
// Exercise the literal examples (including nested objects) with the real decoder.
function examples(instructions:string, field:"action"|"valid") {
  const raw:string[]=[];
  for (const part of instructions.split('{"'+field+'":').slice(1)) {
    const start='{"'+field+'":'+part;
    let end=start.indexOf("}");
    while(end>=0) {
      const example=start.slice(0,end+1);
      try { JSON.parse(example); raw.push(example); break; }
      catch { end=start.indexOf("}",end+1); }
    }
    if(end<0) throw new Error("Invalid protocol example: "+start.slice(0,130));
  }
  return raw;
}

const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const ORG = "00000000-0000-4000-8000-000000000001";
const PROJECT = "00000000-0000-4000-8000-000000000101";
const user = { organizationId: ORG, projectId: PROJECT, userId: "fixture-super-admin" };
const actor: Actor = { ...user, displayName: "测试", roles: ["super_admin"], authMode: "fixture", csrfToken: "" };
const origin = "http://127.0.0.1:9";

// The real base's hand-over (tests/monitor/flywheel-e2e/scenarios.mjs POLICY and S1_TABLE), one table per letter.
const POLICY = "交办：按客户分组，按更新时间取最新，时间相同时取序号最小，缺失单行核对。输出行标到 result.json";
const table = (x: string) => ["客户|行标|序号|下单时间|更新时间", `甲|${x}1|3|2026-12-02T11:00Z|2026-12-03T02:00Z`,
  `甲|${x}2|9||2026-12-03T10:00+08:00`, `乙|${x}3|8|2026-12-01T10:00Z|`, `丙|${x}6|4|2026-12-06T10:00Z|2026-12-06T18:00+08:00`];
const handOver = (x: string, policy = POLICY) => [policy, ...table(x)].join("\n");

describe.skipIf(!isDisposableTestDatabaseUrl(databaseUrl))("R2e main-session routing on the local database", () => {
  const schema = "flyr_route_" + randomUUID().replaceAll("-", "");
  const pool = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + schema });
  const database = new MonitorDatabase(pool);
  const tx = <T>(work: (t: StoreTransaction) => Promise<T>) => database.transaction(user, work);
  let chat = "";

  beforeAll(async () => {
    await pool.query("CREATE SCHEMA " + schema);
    await applyMigrations(pool);
    await seedLocalFixture(pool);
    chat = await tx(ensureMainSession);
  }, 30_000);
  afterAll(async () => {
    try { await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE"); } finally { await database.close(); }
  });

  // A task of the main session that a sub-Bot is working on (sent: a thread and a run).
  const task = (title: string, message: string, status = "RUNNING") => tx(async t => {
    const { task: made } = await acceptTask(t, { requestId: randomUUID(), message, sessionId: chat, title }, null);
    await t.query("UPDATE monitor_tasks SET status=$2,thread_id=$3,native_run='{}'::jsonb WHERE id=$1", [made.id, status, "th-" + made.id]);
    return made.id;
  });
  const setStatus = (id: string, status: string) => tx(t => t.query("UPDATE monitor_tasks SET status=$2 WHERE id=$1", [id, status]));
  // While the main session is busy (not primary), as on the real base, so "answer" is offered.
  const say = (message: string, reply?: { author: string; text: string }) => tx(async t => (await beginRouting(t, actor, { chat, bot: "dev", message, ...(reply ? { reply } : {}), requestId: randomUUID(),
    digest: "a".repeat(64), semantic: true, primary: false, targets: await activeTargets(t, chat, true) })).routingId);
  const decide = (id: string, choice: Choice | undefined) => tx(t => finishRouting(t, actor, origin, id, choice, true));
  const rejected=(id:string,choice:Choice)=>tx(t=>rejectProposal(t,actor,origin,id,choice,true));
  const turn = (id: string) => tx(async t => (await t.query<{ answer: string | null; routing: { state: string; action?: string; rechecked?: boolean;
    taskId?: string; lookupAck?: {id: string; text: string; at:string}; candidates?: { id: string }[] } }>("SELECT answer,routing FROM monitor_chat_turns WHERE id=$1", [id])).rows[0]!);
  // The target number the planner saw for this task (the turn's saved candidates).
  const number = async (turnId: string, taskId: string) => (await turn(turnId)).routing.candidates!.findIndex(c => c.id === taskId) + 1;
  const row = (id: string) => tx(async t => (await t.query<{ status: string; revision: number; cancel_reason: string | null }>(
    "SELECT status,revision,cancel_reason FROM monitor_tasks WHERE id=$1", [id])).rows[0]!);
  const commands = (id: string) => tx(async t => (await t.query<{ kind: string; status: string }>(
    "SELECT kind,status FROM monitor_task_commands WHERE task_id=$1 ORDER BY requested_at", [id])).rows);

  it("delegates a primary lookup once, attributes the work and publishes only a current receipt",async()=>{
    const bot=randomUUID(), requestId=randomUUID(), message="帮我去看最近有什么新闻？";
    const id=await tx(async t=>{
      await t.query(`INSERT INTO monitor_native_bots(organization_id,project_id,user_id,origin,bot_id,profile)
        VALUES ($1,$2,$3,$4,$5,$6)`,[ORG,PROJECT,user.userId,origin,bot,{id:bot,name:"moni",instanceId:"codex",model:"test",intensity:null}]);
      return (await beginRouting(t,actor,{chat,bot,message,requestId,digest:"a".repeat(64),semantic:true,primary:true,targets:[]})).routingId;
    });
    const choice={action:"lookup" as const,ack:"我来核对相关新闻和出处。"};
    await decide(id,choice);
    await decide(id,choice);
    const {routing,answer}=await turn(id);
    expect(answer).toBe(choice.ack);
    expect(routing).toMatchObject({state:"done",action:"lookup",research:{id:bot},
      lookupAck:{id:expect.any(String),text:choice.ack,at:expect.any(String)}});
    expect(routing.lookupAck!.id).not.toBe(id);
    const taskId=routing.taskId!;
    await tx(async t=>{
      const tasks=await t.query("SELECT bot_id,chat_id,parent_chat_id,holder_seq FROM monitor_tasks WHERE request_id=$1",["follow:"+id]);
      expect(tasks.rowCount).toBe(1);
      const task=tasks.rows[0]!;
      expect(task.chat_id).toBeTruthy();
      expect(task.parent_chat_id).toBe(chat);
      expect(task.bot_id).not.toContain(bot);
      expect(await getTask(t,taskId)).toMatchObject({owner:{name:"资料助手",kind:"sub"},publicLookup:true,sessionId:task.chat_id});
      const holderSeq=Number(task.holder_seq);
      expect(await writeBack(t,{taskId,revision:1,holderSeq:holderSeq+1},{status:"DONE",lookupAnswer:"过期结果"})).toBe(false);
    });
    expect((await turn(id)).answer).toBe(choice.ack);
    const result="**周六｜**公开资料 [来源](https://example.org/)";
    await tx(async t=>{
      const held=await t.query("UPDATE monitor_tasks SET status='RUNNING' WHERE id=$1 RETURNING holder_seq",[taskId]);
      const key={taskId,revision:1,holderSeq:Number(held.rows[0]!.holder_seq)};
      expect(await writeBack(t,key,{status:"DONE",lookupAnswer:result,summary:"查询结果已返回主对话"})).toBe(true);
      const work=await taskWork(t,taskId);
      expect(work?.groups[1]?.actor).toEqual({kind:"sub",name:"资料助手",botId:null});
      expect(work?.groups[0]?.items.find(i=>i.kind==="result")?.detail?.text).toBe(result);
    });
    expect(await turn(id)).toMatchObject({answer:result,routing:{lookupAck:routing.lookupAck}});
  });

  it("times the current phase, not previous planning and queue time", async () => {
    const id = await say("核对进度");
    await tx(async t => {
      await t.query("UPDATE monitor_chat_turns SET created_at=now()-interval '4 minutes',updated_at=now() WHERE id=$1", [id]);
      expect((await readPending(t,id))?.expired).toBe(false);
      await t.query("UPDATE monitor_chat_turns SET updated_at=now()-interval '3 minutes' WHERE id=$1", [id]);
      expect((await readPending(t,id))?.expired).toBe(true);
      await t.query("DELETE FROM monitor_chat_turns WHERE id=$1", [id]);
    });
  });

  const stage = async (id:string, proposal:Choice) => {
    const thread = randomUUID();
    await tx(async t=>{
      await submit(t,actor,origin,id,proposal,true,undefined,JSON.stringify(proposal));
      const pending = await readPending(t,id);
      expect(pending?.routing).toMatchObject({state:"start",proposal});
      const prompt = await planningMessage(t,pending!);
      const input = JSON.parse(prompt!.split("\n").at(-1)!);
      expect(input.本轮原话).toEqual([pending!.message]);
      expect(input.待复核提议).toEqual(proposal);
      await t.query(`UPDATE monitor_chat_turns SET routing=routing||$2::jsonb
        WHERE id=$1 AND routing->>'state'='sending'`,[id,{thread,state:"watch"}]);
    });
    return thread;
  };
  const verdict = (id:string,thread:string,valid:boolean) => tx(t=>
    submit(t,actor,origin,id,undefined,true,undefined,JSON.stringify({valid,covered:[1]}),thread));

  it.each([true,false])("guards changing task state unless a reviewer confirms an independent answer (%s)",async independent=>{
    const id=await say("另一个问题");
    const thread=await stage(id,{action:"answer",text:"独立回复"});
    await tx(async t=>{
      await t.query(`UPDATE monitor_chat_turns SET routing=routing||'{"taskDigest":"changed"}'::jsonb WHERE id=$1`,[id]);
      await submit(t,actor,origin,id,undefined,true,undefined,JSON.stringify({valid:true,covered:[1],independent}),thread);
    });
    const result=await turn(id);
    if(independent) expect(result).toMatchObject({answer:"独立回复",routing:{state:"done"}});
    else {
      expect(result).toMatchObject({answer:null,routing:{state:"start",rechecked:true}});
      await tx(t=>t.query("DELETE FROM monitor_chat_turns WHERE id=$1",[id]));
    }
  });

  it("reports two rejected plans without creating work or exposing the output in a follow-up",async()=>{
    const id=await say("调整到一小时");
    const count=()=>tx(async t=>(await t.query("SELECT id FROM monitor_tasks")).rowCount);
    const before=await count();
    for (const raw of ['{"action":"clarify","target":1,"text":"private field"}','{"action":"work","items":[]}']) {
      const thread=randomUUID();
      await tx(async t=>{
        await t.query(`UPDATE monitor_chat_turns SET routing=routing||$2::jsonb WHERE id=$1`,[id,{state:"watch",thread}]);
        await submit(t,actor,origin,id,readChoice(raw),true,undefined,raw,thread);
      });
    }
    const failed=await turn(id);
    expect(failed.routing).toMatchObject({action:"unavailable",state:"done",invalidPlan:true});
    expect(failed.answer).toContain("尚未执行任何操作");
    expect(await count()).toBe(before);
    const next=await say("为什么失败了");
    const {previousMessages}=await import("./assistant-actions.ts");
    const recent=await tx(t=>previousMessages(t,chat,next));
    expect(recent.at(-1)).toMatchObject({said:"调整到一小时",answer:null,系统回执:failed.answer});
    expect(JSON.stringify(recent)).not.toContain("private field");
    await decide(next,{action:"answer",text:"操作未执行。"});
  });

  it("narrows a rejected script to a native digest and reuses one pending confirmation",async()=>{
    const repo="example/project";
    const quote="每天早上帮我整理 "+repo+" release 分支的提交简报";
    const wrong:Choice={action:"work",items:[{kind:"watch",quote,minutes:1440,until:null}]};
    const right:Choice={action:"work",items:[{kind:"monitor",quote,object:repo,githubRepo:repo,githubBranch:"release",githubDailyAt:"09:00"}]};
    const redirect=async()=>{
      const id=await say(quote);
      const thread=await stage(id,wrong);
      await tx(t=>submit(t,actor,origin,id,undefined,true,undefined,
        JSON.stringify({valid:false,covered:[1],service:"github_daily"}),thread));
      expect((await turn(id)).routing).toMatchObject({state:"start",rechecked:true,service:"github_daily"});
      return id;
    };
    const blocked=await redirect();
    await decide(blocked,wrong);
    expect((await turn(blocked)).routing.action).toBe("unavailable");
    const id=await redirect();
    await decide(id,right);
    const refs=(key:string)=>tx(async t=>(await t.query<{refs:unknown[]}>("SELECT refs FROM monitor_chat_turns WHERE id=$1",[key])).rows[0]!.refs);
    const original=await refs(id);
    expect(original).toMatchObject([{kind:"digest",id:expect.any(String),at:"09:00",branch:"release"}]);
    const again=await say(quote);
    await decide(again,right);
    expect(await refs(again)).toEqual(original);
    expect(await refs(id)).toEqual([]);
    expect((await turn(id)).answer).toContain("09:00");
  });

  it.each(answerCases.map(([message,text,valid])=>({message,text,valid})))(
    "publishes only the reviewed answer for $message",async({message,text,valid})=>{
      const id = await say(message);
      const thread = await stage(id,{action:"answer",text});
      expect((await turn(id)).answer).toBeNull();
      await verdict(id,randomUUID(),true);
      expect(await turn(id)).toMatchObject({answer:null,routing:{state:"watch"}});
      await verdict(id,thread,valid);
      if (valid) {
        expect(await turn(id)).toMatchObject({answer:text,routing:{state:"done",action:"answer"}});
      } else {
        expect(await turn(id)).toMatchObject({answer:null,routing:{state:"start",rechecked:true}});
        const second = await stage(id,{action:"answer",text});
        await verdict(id,thread,true);
        expect((await turn(id)).answer).toBeNull();
        await verdict(id,second,false);
        expect((await turn(id)).routing.action).toBe("unavailable");
        expect((await turn(id)).answer).not.toContain(text);
      }
    });

  it("discards a reviewed control proposal superseded while the reviewer was running", async()=>{
    const taskId = await task("账单核对", "核对账单");
    const id = await say("暂停账单核对");
    const thread = await stage(id,{action:"pause",target:await number(id,taskId),evidence:"暂停账单核对"});
    expect(await commands(taskId)).toEqual([]);
    const correction = await say("我改主意了，保持原样");
    await verdict(id,thread,true);
    expect(await turn(id)).toMatchObject({answer:null,routing:{state:"start"}});
    await tx(async t=>{
      const next = await planningMessage(t,(await readPending(t,id))!);
      expect(JSON.parse(next!.split("\n").at(-1)!).新消息).toEqual(["暂停账单核对","我改主意了，保持原样"]);
    });
    await decide(id,{action:"answer",text:"账单核对仍在进行。"});
    await verdict(id,thread,true);
    expect((await turn(correction)).answer).toBe("账单核对仍在进行。");
    expect(await commands(taskId)).toEqual([]);
    expect((await row(taskId)).status).toBe("RUNNING");
    await setStatus(taskId,"DONE");
  });

  it("names the queued task from the conversation, with the choice kept as evidence and never a cross-task duplicate", async () => {
    const ack = "那我来选主题和画风，画好后把图放在这里。";
    const created = new Set<string>();
    for (const [request, title] of [["你帮我生成一张图片","随机生成一张图片"], ["你帮我写一首诗","随机写一首诗"]] as const) {
      await decide(await say(request), {action:"ask",text:"想要什么主题？"});
      const id = await say("随机");
      const presentation = { title, ack:created.size ? "我来选个主题写首诗。" : ack };
      await decide(id,readChoice(JSON.stringify({action:"work",items:[{kind:"task",quote:"随机",...presentation}]})));
      const result = await turn(id);
      expect(result.routing.action).toBe("work");
      const taskId = result.routing.taskId!;
      expect((await tx(t=>getTask(t,taskId)))).toMatchObject({title,objective:title,request:"随机",status:"QUEUED"});
      const first = (await tx(t=>taskWork(t,taskId)))?.groups[0]?.items[0];
      expect(first).toMatchObject({line:title,detail:{text:"随机"}});
      expect(result.answer).toBe(presentation.ack);
      const spec = await tx(async t => (await t.query<{spec:string}>(
        "SELECT spec FROM monitor_task_revisions WHERE task_id=$1 AND revision=1",[taskId])).rows[0]!.spec);
      expect(spec).toContain(request);
      expect(spec).not.toContain(presentation.ack);
      created.add(taskId);
    }
    expect(created.size).toBe(2);
    for (const id of created) await setStatus(id,"DONE");
  });

  it("item 1: 「X」先停一下 pauses X; an answer that only says so is read again and never shown as done", async () => {
    const a = await task("甲表选最新行", handOver("P")), b = await task("乙表选最新行", handOver("Q"));
    const said = "「甲表选最新行」先停一下";
    // r05b / r15c: the planner answered "收到，先停一下" and nothing was paused.
    const lie = await say(said);
    const claim: Choice = { action: "answer", text: "收到，「甲表选最新行」先暂停，暂不推进；等你说继续时再接着做。" };
    await rejected(lie, claim);
    expect(await turn(lie)).toMatchObject({ answer: null, routing: { state: "start", rechecked: true } });
    // Said the same once more: the owner hears it was not done, and nothing changed.
    await rejected(lie, claim);
    const told = await turn(lie);
    expect(told.routing.state).toBe("done");
    expect(told.routing).toMatchObject({action:"unavailable",rejectedPlan:true});
    expect(told.answer).toContain("尚未执行任何操作");
    expect(told.answer).toContain("原消息已保留");
    expect(told.answer).not.toContain("先暂停");
    expect((await row(a)).status).toBe("RUNNING");
    // The pause the prompt asks for: the task really pauses (no receipt yet: 暂停中).
    const pause = await say(said);
    await decide(pause, { action: "pause", target: await number(pause, a), evidence: "先停一下" });
    expect(await row(a)).toMatchObject({ status: "PAUSING" });
    expect(await commands(a)).toEqual([{ kind: "pause", status: "ACCEPTED" }]);
    expect((await turn(pause)).answer).toBe("「甲表选最新行」正在暂停。");
    // S5: said again while it is pausing (the task page pressed first): said as it is, nothing sent twice.
    const again = await say(said);
    await decide(again, { action: "pause", target: await number(again, a), evidence: "先停一下" });
    expect((await turn(again)).answer).toBe("「甲表选最新行」正在暂停，停下了告诉你。");
    expect(await commands(a)).toHaveLength(1);
    // A paraphrased evidence is read again, never executed and never "changed".
    const loose = await say("「乙表选最新行」也先暂停一下吧");
    await decide(loose, { action: "pause", target: await number(loose, b), evidence: "请暂停乙表" });
    expect(await turn(loose)).toMatchObject({ answer: null, routing: { state: "start", rechecked: true } });
    expect((await row(b)).status).toBe("RUNNING");
    // A second bad quote ends the turn without blocking subsequent sends.
    await decide(loose, { action: "pause", target: await number(loose, b), evidence: "请暂停乙表" });
    expect((await turn(loose)).routing.state).toBe("done");
    expect(await commands(b)).toEqual([]);
    // Neighbour: talking about pausing is not a claim, the answer stays as written.
    const talk = await say("如果我说先停一下，你会怎么做？");
    await decide(talk, { action: "answer", text: "你说先停一下，我就会暂停你点名的那件任务，停下了告诉你。" });
    expect((await turn(talk)).answer).toBe("你说先停一下，我就会暂停你点名的那件任务，停下了告诉你。");
    for (const id of [a, b]) await setStatus(id, "DONE");
  });

  it("item 2: 「X」我来办，你那边别管了 cancels X with the owner's own words, also when it became paused meanwhile", async () => {
    const a = await task("丙表选最新行", handOver("R"), "PAUSING"), b = await task("丁表选最新行", handOver("S"));
    const said = "「丙表选最新行」我来办，你那边别管了";
    const take = await say(said);
    // r14b / r15c: the stop receipt lands between the snapshot and the decision.
    await setStatus(a, "PAUSED");
    await decide(take, { action: "cancel", target: await number(take, a), evidence: "我来办，你那边别管了" });
    expect(await row(a)).toMatchObject({ status: "CANCELLED", cancel_reason: said });
    expect((await turn(take)).answer).toBe("「丙表选最新行」已取消。");
    // r14b: "由你来办，我这边不再安排处理" as a plain answer left the task as it was.
    const lie = await say("「丁表选最新行」我来办，你那边别管了");
    await rejected(lie, { action: "answer", text: "好，「丁表选最新行」由你来办，我这边不再安排处理。" });
    expect(await turn(lie)).toMatchObject({ answer: null, routing: { state: "start", rechecked: true } });
    await decide(lie, { action: "cancel", target: await number(lie, b), evidence: "我来办，你那边别管了" });
    // A running one stops first; the stop ends it as cancelled (task-runner), with the owner's words as the reason.
    expect(await row(b)).toMatchObject({ status: "PAUSING", cancel_reason: "「丁表选最新行」我来办，你那边别管了" });
    expect((await turn(lie)).answer).toBe("「丁表选最新行」正在取消。");
    await setStatus(b, "DONE");
  });

  it("hand-over item 3: a spoken pause or cancel and the task page's pause take back the task's tool key, as moni's task_pause and task_cancel do; a cancel also its live grants", async () => {
    // A sub-Bot's key for the task's current attempt, and a live action grant for it.
    const key = (id: string) => tx(t => issueTaskKey(t, "k".repeat(32), { origin, botId: "sub-" + id.slice(0, 8), server: "moni0000000k", taskId: id, revision: 1, attempt: 1 }));
    const keys = (id: string) => tx(async t => (await t.query<{ reason: string | null }>(
      "SELECT revoke_reason AS reason FROM monitor_tool_tokens WHERE task_id=$1 AND kind='task'", [id])).rows.map(r => r.reason));
    const grant = (id: string) => tx(async t => {
      const confirmation = randomUUID(), grantId = randomUUID();
      await t.query(`INSERT INTO monitor_confirmations (organization_id,project_id,user_id,id,task_id,task_revision,action,action_digest,target_digest,expires_at,state)
        VALUES ($1,$2,$3,$4,$5,1,'scope.expand','a','b',now()+interval '1 hour','CONSUMED')`, [ORG, PROJECT, user.userId, confirmation, id]);
      await t.query(`INSERT INTO monitor_grants (organization_id,project_id,user_id,id,task_id,task_revision,executor,kind,scope,source_confirmation_id,expires_at)
        VALUES ($1,$2,$3,$4,$5,1,monitor_task_executor(NULL,NULL,NULL),'action','{"action":"test"}',$6,now()+interval '1 hour')`,
        [ORG, PROJECT, user.userId, grantId, id, confirmation]);
      return grantId;
    });
    const grantReason = (id: string) => tx(async t => (await t.query<{ reason: string | null }>(
      "SELECT revoke_reason AS reason FROM monitor_grants WHERE id=$1", [id])).rows[0]!.reason);
    // Said: 「X」先停一下.
    const a = await task("庚表选最新行", handOver("A"));
    await key(a);
    const pause = await say("「庚表选最新行」先停一下");
    await decide(pause, { action: "pause", target: await number(pause, a), evidence: "先停一下" });
    expect(await row(a)).toMatchObject({ status: "PAUSING" });
    expect(await keys(a)).toEqual(["paused"]);
    // The task page's 暂停 (POST /tasks/:id/commands runs commandTask as it is).
    const b = await task("辛表选最新行", handOver("B"));
    await key(b);
    await tx(t => commandTask(t, b, { requestId: randomUUID(), kind: "pause", expectedRevision: 1 }));
    expect(await keys(b)).toEqual(["paused"]);
    // Said: 「X」我来办 on a running task: it stops first, and its key and live grant go at once, as task_cancel.
    const c = await task("壬表选最新行", handOver("C"));
    await key(c);
    const g = await grant(c);
    const said = "「壬表选最新行」我来办，你那边别管了";
    const take = await say(said);
    await decide(take, { action: "cancel", target: await number(take, c), evidence: "我来办，你那边别管了" });
    expect(await row(c)).toMatchObject({ status: "PAUSING", cancel_reason: said });
    expect(await keys(c)).toEqual(["cancelled"]);
    expect(await grantReason(g)).toBe("任务已取消：" + said);
    for (const id of [a, b, c]) await setStatus(id, "DONE");
  });

  it("item 3: the unread-file note stays only when the owner asked about a file's content or the answer speaks of one", async () => {
    // nativeTurn prefixes it because the planning prompt names task files; this turn is about nothing of the kind.
    const busy = await say("你现在忙吗？");
    await decide(busy, readChoice(UNREAD_FILE + '{"action":"answer","text":"在忙两件表格的事，做好告诉你。"}'));
    expect((await turn(busy)).answer).toBe("在忙两件表格的事，做好告诉你。");
    // Neighbours: a question about a file's content keeps it; an answer about one gets it; plain words stay plain.
    const file = await say("result.json 第一行是什么？");
    await decide(file, readChoice(UNREAD_FILE + '{"action":"answer","text":"我还没读这个文件。","unverifiedFile":true}'));
    expect((await turn(file)).answer).toBe(UNREAD_FILE + "我还没读这个文件。");
    const spoke = await say("结果怎么样了？");
    await rejected(spoke, {action:"answer",text:"result.json 里面有 3 个行标。"});
    expect((await turn(spoke)).answer).toBeNull();
    await decide(spoke, readChoice('{"action":"answer","text":"我无法核实 result.json 里的行标。","unverifiedFile":true}'));
    expect((await turn(spoke)).answer).toBe(UNREAD_FILE + "我无法核实 result.json 里的行标。");
    const plain = await say("好的，谢谢");
    await decide(plain, readChoice('{"action":"answer","text":"不客气。"}'));
    expect((await turn(plain)).answer).toBe("不客气。");
  });

  it("S8 in personal mode: the same hand-over again makes no second task, while open or done in the last day", async () => {
    const tasksNow = () => tx(async t => (await t.query<{ n: number }>("SELECT count(*)::int AS n FROM monitor_tasks")).rows[0]!.n);
    const words = handOver("K");
    const first = await say(words);
    await decide(first, { action: "work", items: [{ kind: "task", quote: words }] });
    const made = (await turn(first)).routing.taskId!;
    const n = await tasksNow();
    // Said again while it runs: the routed task's requirement has no 交办： (item 4), the owner's message still has it.
    const again = await say(words);
    await decide(again, {action:"same",target:await number(again,made),evidence:"按客户分组"});
    expect(await turn(again)).toMatchObject({ routing: { state: "done", action: "same", taskId: made } });
    // r17b / r15b: once done, the same words made a second task. Now it is said as it is, with how to ask for a copy.
    await setStatus(made, "DONE");
    const after = await say(words);
    await decide(after, { action: "answer",text:"「按客户分组」已经做好了，结果在上面。要重新做一份，就说「再做一份」。" });
    expect((await turn(after)).answer).toBe("「按客户分组」已经做好了，结果在上面。要重新做一份，就说「再做一份」。");
    expect(await tasksNow()).toBe(n);
    // A done one from more than a day ago is a new ask (a daily one).
    await pool.query("ALTER TABLE monitor_tasks DISABLE TRIGGER monitor_tasks_touch");
    try { await tx(t => t.query("UPDATE monitor_tasks SET updated_at=now()-interval '25 hours' WHERE id=$1", [made])); }
    finally { await pool.query("ALTER TABLE monitor_tasks ENABLE TRIGGER monitor_tasks_touch"); }
    const later = await say(words);
    await decide(later, { action: "work", items: [{ kind: "task", quote: words }] });
    expect(await tasksNow()).toBe(n + 1);
    await setStatus((await turn(later)).routing.taskId!, "DONE");
  });

  it("binds the chosen owner policy to the new table without copying earlier rows",async()=>{
    const prior = handOver("OLD");
    const first = await say(prior);
    await decide(first,{action:"work",items:[{kind:"task",quote:prior}]});
    const a = (await turn(first)).routing.taskId!;
    const quote = ["再按同样的规则处理这张：",...table("FRESH")].join("\n");
    const id = await say(quote);
    const prepare = () => tx(async t=>{
      const prompt = await planningMessage(t,(await readPending(t,id))!);
      const data = JSON.parse(prompt!.split("\n").at(-1)!);
      return data.近期对话.at(-1).轮次 as number;
    });
    const rowPolicy = {groupBy:["客户"],field:"更新时间",direction:"最新",tie:"小",blank:"单行",path:"result.json"} as const;
    const work = (policyTurn:number)=>readChoice(JSON.stringify({action:"work",items:[{kind:"task",quote,policyTurn,rowPolicy}]}));
    await decide(id, work((await prepare())+1));
    expect(await turn(id)).toMatchObject({answer:null,routing:{state:"start",rechecked:true}});
    await decide(id, work(await prepare()));
    const b = (await turn(id)).routing.taskId!;
    expect(b).toBeDefined();
    expect(b).not.toBe(a);
    const spec = await tx(async t=>(await t.query<{spec:string}>(
      "SELECT spec FROM monitor_task_revisions WHERE task_id=$1 AND revision=1",[b])).rows[0]!.spec);
    expect(spec).not.toContain("|OLD");
    expect(spec).toContain("|FRESH2|");
    expect(selectionForTask(spec)).toEqual(selectionForTask(handOver("FRESH",POLICY.slice(3))));
    const sources = await tx(async t=>(await t.query<{source_id:string}>(`
      SELECT source_id FROM monitor_task_sources WHERE task_id=$1 AND role='requirement'`,[b])).rows);
    expect(sources.map(s=>s.source_id).sort()).toEqual([first,id].sort());
    expect((await row(a)).revision).toBe(1);
    for (const taskId of [a,b]) await setStatus(taskId,"DONE");
  });

  it("keeps empty final spreadsheet cells through routing and excludes a quoted table from the rule", async () => {
    for (const quoted of [false, true]) {
      const prefix = quoted ? "QX" : "TX";
      const words = [POLICY, ...table(prefix).slice(0, 4)].join("\n").replaceAll("|", "\t");
      const id = await say(words, quoted ? { author: "moni", text: handOver("OLD") } : undefined);
      await decide(id, { action: "work", items: [{ kind: "task", quote: words }] });
      const taskId = (await turn(id)).routing.taskId!;
      const spec = await tx(async t => (await t.query<{ spec: string }>("SELECT spec FROM monitor_task_revisions WHERE task_id=$1 AND revision=1", [taskId])).rows[0]!.spec);
      const expected = selectionForTask([POLICY.slice(3), ...table(prefix).slice(0, 4)].join("\n"));
      expect(expected).toHaveProperty("rows");
      expect(selectionForTask(spec)).toEqual(expected);
      if (quoted) expect(spec).toContain("OLD1");
      await setStatus(taskId, "DONE");
    }
  });

  it("r19f (S5): two numbered items in one routed hand-over each get the row check; the list marker is not the requirement", async () => {
    const policy = POLICY.replace(/^交办：/, "");
    const one = `1) ${policy}\n${table("M").join("\n")}`, two = `2) ${policy}\n${table("N").join("\n")}`;
    const both = await say(`帮我同时做两件事：\n${one}\n${two}`);
    // The planner copies each item word for word, its number included (r19f).
    await decide(both, { action: "work", items: [{ kind: "task", quote: one }, { kind: "task", quote: two }] });
    const made = await tx(async t => (await t.query<{ id: string; spec: string }>(`SELECT t.id,r.spec FROM monitor_tasks t
      JOIN monitor_task_revisions r ON r.task_id=t.id AND r.revision=1 WHERE t.request_id LIKE $1 ORDER BY t.request_id`, ["follow:" + both + ":%"])).rows);
    expect(made).toHaveLength(2);
    for (const m of made) {
      expect(selectionForTask(m.spec), m.spec.slice(0, 80)).toHaveProperty("rows");
      await setStatus(m.id, "DONE");
    }
    // R3 P2-4 (r19g S7): the merged result was named by the message's first 120 characters (a table in it), and both
    // receipts said 「按客户分组」. The goal is named by its items, and each receipt line has its number and own name.
    const names = await tx(async t => (await t.query<{ title: string; goal: string }>(`SELECT t.title,g.title AS goal FROM monitor_tasks t
      JOIN monitor_work_goals g ON g.id=t.goal_id WHERE t.request_id LIKE $1 ORDER BY t.request_id`, ["follow:" + both + ":%"])).rows);
    expect(new Set(names.map(n => n.title)).size).toBe(2);
    expect(names[0]!.goal).toBe(names.map(n => n.title).join("、"));
    expect(names[0]!.goal).not.toMatch(/帮我同时做两件事|\|/);
    expect((await turn(both)).answer!.split("\n")).toEqual(names.map((n, i) => `${i + 1}. 我来做「${n.title}」，做好后把结果放在这里。`));
  });

  it("R3 P1-3 (design P0-02): a later hand-over names the earlier one in one line and carries none of its rows", async () => {
    const first = handOver("H");
    const a = await say(first);
    await decide(a, { action: "work", items: [{ kind: "task", quote: first }] });
    const aId = (await turn(a)).routing.taskId!;
    const receipt = await tx(async t => (await t.query<{ receipt: string; title: string }>("SELECT receipt,title FROM monitor_tasks WHERE id=$1", [aId])).rows[0]!);
    // X10's neighbour: a turn that became no task still goes along as said.
    const note = await say("订单表在 ~/work/orders.xlsx，先别动");
    await decide(note, { action: "answer", text: "好，记下了。" });
    const second = handOver("J");
    const b = await say(second);
    await decide(b, { action: "work", items: [{ kind: "task", quote: second }] });
    const bId = (await turn(b)).routing.taskId!;
    const spec = await tx(async t => (await t.query<{ spec: string }>("SELECT spec FROM monitor_task_revisions WHERE task_id=$1 AND revision=1", [bId])).rows[0]!.spec);
    expect(spec).toContain(`${receipt.receipt}「${receipt.title}」已交办`);
    for (const row of ["H1", "H2", "H3", "H6"]) expect(spec).not.toContain(`|${row}|`);
    expect(spec).toContain("用户：订单表在 ~/work/orders.xlsx，先别动");
    expect(spec).toContain("|J2|");
    expect(selectionForTask(spec)).toHaveProperty("rows");
    // The recorded context agrees: A's turn is not B's context.
    const context = await tx(async t => (await t.query<{ id: string }>(`SELECT source_id AS id FROM monitor_task_sources WHERE task_id=$1 AND role='context'`, [bId])).rows.map(r => r.id));
    expect(context).not.toContain(a);
    expect(context).toContain(note);
    for (const id of [aId, bId]) await setStatus(id, "DONE");
  });

  // R3b P3-8: 「「A」先停一下」, 「我来办，你那边别管了」 went into later tasks' requirements word for word.
  it("R3b P3-8: turns that paused or took back an earlier task go along as that task's one line, not as said", async () => {
    const first = handOver("T");
    const a = await say(first);
    await decide(a, { action: "work", items: [{ kind: "task", quote: first }] });
    const aId = (await turn(a)).routing.taskId!;
    const { receipt, title } = await tx(async t => (await t.query<{ receipt: string; title: string }>("SELECT receipt,title FROM monitor_tasks WHERE id=$1", [aId])).rows[0]!);
    const numberOf = (id: string) => number(id, aId);
    const stop = await say(`「${title}」先停一下`);
    const at = await numberOf(stop);
    expect(at, JSON.stringify((await turn(stop)).routing.candidates?.length)).toBeGreaterThan(0);
    await decide(stop, { action: "pause", target: at, evidence: "先停一下" });
    expect((await turn(stop)).routing.action).toBe("pause");
    const mine = await say(`「${title}」我来办，你那边别管了`);
    await decide(mine, { action: "cancel", target: await numberOf(mine), evidence: "我来办，你那边别管了" });
    expect((await turn(mine)).routing.action).toBe("cancel");
    // A turn about no task still goes along as said (X10's neighbour).
    const note = await say("结果放桌面就行");
    await decide(note, { action: "answer", text: "好。" });
    const second = handOver("U");
    const b = await say(second);
    await decide(b, { action: "work", items: [{ kind: "task", quote: second }] });
    const bId = (await turn(b)).routing.taskId!;
    const spec = await tx(async t => (await t.query<{ spec: string }>("SELECT spec FROM monitor_task_revisions WHERE task_id=$1 AND revision=1", [bId])).rows[0]!.spec);
    expect(spec).not.toContain("先停一下");
    expect(spec).not.toContain("别管了");
    expect(spec).toContain(`${receipt}「${title}」已交办`);
    expect(spec).toContain("用户：结果放桌面就行");
    expect(spec).toContain("|U2|");
    const context = await tx(async t => (await t.query<{ id: string }>(`SELECT source_id AS id FROM monitor_task_sources WHERE task_id=$1 AND role='context'`, [bId])).rows.map(r => r.id));
    expect(context).not.toContain(stop);
    expect(context).not.toContain(mine);
    expect(context).toContain(note);
    await setStatus(bId, "DONE");
  });

  it("R3 P2-5: other list numbers are not the requirement either; a row rule it cannot read is said on the receipt", async () => {
    const policy = POLICY.replace(/^交办：/, "");
    const one = `一、${policy}\n${table("E").join("\n")}`, two = `第二件：${policy}\n${table("F").join("\n")}`;
    const both = await say(`帮我做两件事：\n${one}\n${two}`);
    await decide(both, { action: "work", items: [{ kind: "task", quote: one }, { kind: "task", quote: two }] });
    const made = await tx(async t => (await t.query<{ id: string; spec: string }>(`SELECT t.id,r.spec FROM monitor_tasks t
      JOIN monitor_task_revisions r ON r.task_id=t.id AND r.revision=1 WHERE t.request_id LIKE $1 ORDER BY t.request_id`, ["follow:" + both + ":%"])).rows);
    for (const m of made) expect(selectionForTask(m.spec), m.spec.slice(0, 60)).toHaveProperty("rows");
    expect((await turn(both)).answer).not.toContain("没有逐行核对");
    // A rule in a shape it cannot read: the task still goes, and the owner hears it has no row check.
    const odd = `按客户分组，按更新时间取最新，但东区相反。输出行标到 result.json\n${table("G").join("\n")}`;
    const third = await say(odd);
    await decide(third, { action: "work", items: [{ kind: "task", quote: odd }] });
    expect((await turn(third)).answer).toMatch(/^我来做「.+」，做好后把结果放在这里。这件没有逐行核对：选行规则那句没读懂/);
    // R3b N2 (probe Pa2): 去重 instead of 分组 is said too.
    const pa2 = `帮我把下面的表按客户去重：按更新时间取最新，时间相同取序号小的，缺的单独核对。输出行标到 result.json。\n${table("H").join("\n")}`;
    const fourth = await say(pa2);
    await decide(fourth, { action: "work", items: [{ kind: "task", quote: pa2 }] });
    expect((await turn(fourth)).answer).toMatch(/^我来做「.+」，做好后把结果放在这里。这件没有逐行核对：选行规则那句没读懂/);
    for (const id of [...made.map(m => m.id), (await turn(third)).routing.taskId!, (await turn(fourth)).routing.taskId!]) await setStatus(id, "DONE");
  });

  it("item 4: a second hand-over of another table while busy is a new task; a named or explicit change still updates", async () => {
    const a = await task("戊表选最新行", handOver("V"));
    // r05b: the same rules over another table, routed as an update of the first.
    const other = handOver("W");
    const second = await say(other);
    await rejected(second, { action: "update", target: await number(second, a), delta: "按客户分组，按更新时间取最新" });
    expect(await row(a)).toMatchObject({ revision: 1 });
    expect((await turn(second)).routing).toMatchObject({state:"start",rechecked:true});
    await decide(second,{action:"work",items:[{kind:"task",quote:other}]});
    const made = (await turn(second)).routing;
    expect(made).toMatchObject({ state: "done", action: "work" });
    const spec = await tx(async t => (await t.query<{ spec: string }>(`SELECT r.spec FROM monitor_tasks t JOIN monitor_task_revisions r
      ON r.task_id=t.id AND r.revision=1 WHERE t.id=$1`, [made.taskId])).rows[0]?.spec);
    expect(spec).toContain("|W2|");
    // Hand-over item 4 and r17b: the starter word stays out of the task (its name was 「交办」), so the owner's own line
    // reads as the row rule and the routed hand-over gets its row check, as a scripted one does.
    // (The earlier turns of this chat wrap it in handoverSpec, as in r17b; they keep their words as said.)
    expect(spec).toMatch(/^用户在主会话里最后说：「按客户分组/);
    expect(selectionForTask(spec!)).toHaveProperty("rows");
    expect((await tx(t => getTask(t, made.taskId!)))!.title).toBe("按客户分组");
    // S4a: the whole request pasted again over the same table, opened as a change: an update.
    const change = await say("改一下：" + handOver("V", POLICY.replace("更新时间", "下单时间")).replace(/^交办：/, ""));
    await decide(change, { action: "update", target: await number(change, a), delta: "按下单时间取最新" });
    expect(await row(a)).toMatchObject({ revision: 2 });
    // A new table for a task the owner names is a change of that task.
    const b = await task("己表选最新行", handOver("X"));
    const named = await say("「己表选最新行」换成这张表：\n" + table("Y").join("\n"));
    await decide(named, { action: "update", target: await number(named, b), delta: "换成这张表" });
    expect(await row(b)).toMatchObject({ revision: 2 });
    for (const id of [a, b, made.taskId!]) await setStatus(id, "DONE");
  });

  it("binds grouping to a table turn, never to file inputs, a replay, or invented columns", () => {
    const parse=(fields:object)=>readChoice(JSON.stringify({action:"work",items:[{kind:"task",quote:"按订单",...fields}]}));
    const valid={groupBy:["订单","客户"],tableTurn:2};
    expect(parse(valid)).toMatchObject({items:[valid]});
    for (const fields of [{tableTurn:1},{groupTurn:1},{...valid,groupTurn:1},{...valid,tableTurn:0},{...valid,inputs:[1]},{...valid,repeatOf:1},
      {groupBy:[]},{groupBy:["客户","客户"]},{groupBy:["客户、订单"]},{groupBy:["订单\n列"]}])
      expect(parse(fields)).toBeUndefined();
  });

  it("asks before dispatch, binds only the owner's choice, and keeps the complete TSV beyond the history preview", async () => {
    const rows=["客户\t订单\t行标\t序号\t更新时间",...Array.from({length:24},(_,i)=>
      ["甲","订单"+(i%3),"Z"+i,String(i+1),i===23 ? "" : "2026-12-01T10:00Z"].join("\t"))].join("\n");
    expect(rows.length).toBeGreaterThan(600);
    const rule=POLICY.replace("交办：按客户分组，","");
    const message=rule+"\n"+rows;
    const count=()=>tx(async t=>(await t.query<{count:string}>("SELECT count(*) FROM monitor_tasks WHERE parent_chat_id=$1",[chat])).rows[0]!.count);
    const before=await count();
    const id=await say(message);
    await decide(id,{action:"work",items:[{kind:"task",quote:rule,groupBy:["客户"]}]});
    expect((await turn(id)).routing).toMatchObject({state:"start",rechecked:true,needsGroup:true});
    await decide(id,{action:"ask",text:"按客户还是按订单分组？"});
    expect((await turn(id)).routing.action).toBe("clarifying");
    const quote="按订单。";
    const reply=await say(quote);
    await decide(reply,{action:"work",items:[{kind:"task",quote,groupBy:["客户","订单"]}]});
    expect((await turn(reply)).routing).toMatchObject({state:"start",needsGroup:["客户"]});
    expect(await count()).toBe(before);
    await decide(reply,{action:"work",items:[{kind:"task",quote,groupBy:["订单"]}]});
    const made=await turn(reply);
    expect(made.routing.action).toBe("work");
    const spec=await tx(async t=>(await t.query<{spec:string}>("SELECT spec FROM monitor_task_revisions WHERE task_id=$1",[made.routing.taskId])).rows[0]!.spec);
    expect(spec).toBe("按订单分组，"+message);
    expect(selectionForTask(spec)).toHaveProperty("rows");
    await setStatus(made.routing.taskId!,"DONE");
  });

  it("cannot use a column mentioned only by the assistant as a grouping instruction", async () => {
    const first=await say("这一张表的分组我还没定。");
    await decide(first,{action:"ask",text:"按客户分组吗？"});
    const message=handOver("AA",POLICY.replace("按客户分组，",""));
    const id=await say(message);
    await tx(async t=>{
      const tableTurns=[first];
      await t.query("UPDATE monitor_chat_turns SET routing=routing||$2::jsonb WHERE id=$1",[id,{tableTurns}]);
    });
    await decide(id,{action:"work",items:[{kind:"task",quote:message,groupBy:["客户"],groupTurn:1}]});
    expect((await turn(id)).routing).toMatchObject({needsGroup:true,rechecked:true});
    await decide(id,{action:"ask",text:"请确认分组列。"});
    expect((await turn(id)).routing.taskId).toBeUndefined();
  });

  async function bindMain() {
    return tx(async t=>{
      const id=randomUUID();
      await t.query(`INSERT INTO monitor_native_bots(organization_id,project_id,user_id,origin,bot_id,profile)
        VALUES ($1,$2,$3,$4,$5,$6)`,[ORG,PROJECT,user.userId,origin,id,{id,name:"moni",instanceId:"codex",model:"test",intensity:null}]);
      return (await mainBotId(t,origin))!;
    });
  }

  it("requires independent review, then delivers one daily public query on the Beijing clock",async()=>{
    const local:Actor={...actor,authMode:"local"};
    const quote="每天早上9点都给我看下最近personal agent相关的新闻";
    const choice={action:"daily_lookup" as const,at:"09:00",title:"每日资讯",query:"查最近的 personal agent 新闻并附来源",quote,ack:"每天早上 9 点把最新资讯发回这里。"};
    const bot=await bindMain();
    const input=()=>tx(async t=>(await beginRouting(t,local,{chat,bot,message:quote,requestId:randomUUID(),digest:"a".repeat(64),
      semantic:true,primary:true,dailyLookup:true,targets:await activeTargets(t,chat,true)})).routingId);
    const count=()=>tx(async t=>(await t.query("SELECT id FROM monitor_tasks WHERE watch_state ? 'brief'")).rows.length);
    const veto=await input();
    await tx(t=>rejectProposal(t,local,origin,veto,choice,true));
    await tx(t=>rejectProposal(t,local,origin,veto,choice,true));
    expect((await turn(veto)).routing.action).toBe("unavailable");
    expect(await count()).toBe(0);
    // A manual retry consumes one version of the original request. Racing
    // clicks and old callbacks may neither reset its budget nor create a task.
    const snapshot=()=>tx(async t=>(await t.query("SELECT id,seq,version,message,request_id,created_at FROM monitor_chat_turns WHERE id=$1",[veto])).rows[0]!);
    const prior=await snapshot();
    const retry=()=>tx(t=>retryFailedPlan(t,local,chat,bot,veto,prior.version));
    const results=await Promise.allSettled([retry(),retry()]);
    expect(results.map(r=>r.status).sort()).toEqual(["fulfilled","rejected"]);
    await expect(retry()).rejects.toMatchObject({statusCode:409});
    expect(await snapshot()).toEqual({...prior,version:prior.version+1});
    const id=veto;
    const thread=await stage(id,{action:"work",items:[{kind:"watch",quote,minutes:1440,until:null}]});
    await tx(t=>submit(t,local,origin,id,undefined,true,undefined,JSON.stringify({valid:false,covered:[1],service:"daily_lookup"}),thread));
    expect((await turn(id)).routing).toMatchObject({state:"start",rechecked:true,service:"daily_lookup"});
    expect(await count()).toBe(0);
    const malformed=JSON.stringify({...choice,at:"北京时间 09:00"});
    await tx(async t=>{
      const prompt=await planningMessage(t,(await readPending(t,id))!);
      const instructions=prompt!.split("\n").slice(0,-1).join("\n");
      const proposals=examples(instructions,"action");
      expect(proposals).toContain(JSON.stringify(dailyExample));
      for(const example of proposals) expect(readChoice(example),example).toBeDefined();
      const tr=randomUUID();
      await t.query(`UPDATE monitor_chat_turns SET routing=routing||$2::jsonb WHERE id=$1`,[id,{state:"watch",thread:tr}]);
      await submit(t,local,origin,id,readChoice(malformed),true,undefined,malformed,tr);
    });
    expect((await turn(id)).routing).toMatchObject({state:"start",rechecked:true,formatRetry:expect.stringContaining(clockField)});
    expect(await count()).toBe(0);
    const review=await stage(id,choice);
    await tx(t=>submit(t,local,origin,id,undefined,true,undefined,"{",review));
    expect((await turn(id)).routing).toMatchObject({state:"start",reviewRetry:true,proposal:choice});
    const ok=JSON.stringify({valid:true,covered:[1]});
    await tx(t=>submit(t,local,origin,id,undefined,true,undefined,ok,review));
    expect(await count()).toBe(0);
    await tx(async t=>{
      const fresh=randomUUID();
      await planningMessage(t,(await readPending(t,id))!);
      await t.query(`UPDATE monitor_chat_turns SET routing=routing||$2::jsonb WHERE id=$1`,[id,{state:"watch",thread:fresh}]);
      await submit(t,local,origin,id,undefined,true,undefined,ok,fresh);
    });
    await expect(retry()).rejects.toMatchObject({statusCode:409});
    const created=await turn(id);
    expect(created.answer).toBe(choice.ack);
    const taskId=created.routing.taskId!;
    expect(taskId).toBeTruthy();
    const work=await tx(t=>taskChanges(t,undefined,{workOnly:true}));
    expect(work.items.some(r=>r.id===taskId)).toBe(false);
    const [record]=await tx(scheduledMonitors);
    expect(record).toMatchObject({id:taskId,at:"09:00",kind:"brief",paused:false});
    expect(record).not.toHaveProperty("query");
    const other={...user,userId:"fixture-reviewer"};
    expect(await database.transaction(other,scheduledMonitors)).toEqual([]);
    await expect(database.transaction(other,t=>changeScheduledMonitor(t,taskId,
      {action:"pause",version:record!.version},origin,false))).rejects.toMatchObject({statusCode:409});
    const twice=await input();
    await tx(t=>finishRouting(t,local,origin,twice,{...choice,query:"另一种说法"},true));
    expect((await turn(twice)).routing.taskId).toBe(taskId);
    expect(await count()).toBe(1);
    await tx(async t=>{
      const task=await getTask(t,taskId);
      expect(task?.monitor).toMatchObject({dailyAt:"09:00",publicBrief:true,watching:true});
      expect((await t.query("SELECT refs FROM monitor_chat_turns WHERE id=ANY($1::uuid[])",[[id,twice]])).rows)
        .toEqual([{refs:[]},{refs:[]}]);
      const state=(await t.query("SELECT watch_state FROM monitor_tasks WHERE id=$1",[taskId])).rows[0]!.watch_state;
      expect(state.nextAt).toMatch(/T01:00:00.000Z$/);
      const due=Date.parse(state.nextAt);
      const edition={body:"已核对的内容和来源"};
      for (let i=0;i<2;i++)
        expect(await settleResearch(t,taskId,1,choice.title,state,edition,due+110000)).toBe(due+86400000);
      expect((await t.query("SELECT body FROM monitor_reminders WHERE task_id=$1 AND dedupe_key LIKE 'digest:brief:%'",[taskId])).rows).toEqual([edition]);
      const log=await trace(t,{mode:"task",id:taskId,limit:50,offset:0});
      const deliveries=log.sections.audit!.filter(r=>r.action==="brief.delivery");
      expect(deliveries.filter(r=>r.reminder_inserted)).toMatchObject([{reminder_id:log.sections.reminders![0]!.id,due:state.nextAt}]);
      expect(JSON.stringify(log)).not.toContain(edition.body);
      await commandTask(t,taskId,{kind:"pause",requestId:randomUUID(),expectedRevision:1});
      expect((await getTask(t,taskId))?.monitor?.watching).toBe(false);
      const [paused]=await scheduledMonitors(t);
      expect(paused?.paused).toBe(true);
      expect(paused).not.toHaveProperty("nextAt");
      await expect(changeScheduledMonitor(t,taskId,{version:record!.version,action:"cancel"},origin,false))
        .rejects.toMatchObject({statusCode:409});
      await t.query(`UPDATE monitor_tasks SET watch_state=watch_state||'{"nextAt":"2001-01-01T01:00:00.000Z"}' WHERE id=$1`,[taskId]);
      await commandTask(t,taskId,{kind:"resume",requestId:randomUUID(),expectedRevision:1});
      const next=(await t.query("SELECT watch_state->>'nextAt' AS at FROM monitor_tasks WHERE id=$1",[taskId])).rows[0]!.at;
      expect(next).toMatch(/T01:00:00.000Z$/);
      expect(Date.parse(next)).toBeGreaterThan(Date.now());
      await cancelTask(t,taskId,{requestId:randomUUID(),reason:"停止",learning:false});
      expect((await getTask(t,taskId))?.monitor?.watching).toBe(false);
      expect(await scheduledMonitors(t)).toEqual([]);
      const delta=await taskChanges(t,work.cursor,{workOnly:true});
      expect(delta.counts).toEqual(work.counts);
      expect(delta.items.some(r=>r.id===taskId)).toBe(false);
    });
  });
  it("binds the same answer to different pending questions without merging schedules",async()=>{
    const local:Actor={...actor,authMode:"local"};
    const bot=await bindMain();
    const send=(message:string)=>tx(async t=>(await beginRouting(t,local,{chat,bot,message,requestId:randomUUID(),
      digest:"a".repeat(64),semantic:true,primary:true,dailyLookup:true,targets:await activeTargets(t,chat,true)})).routingId);
    const saved=new Set<string>();
    for (const topic of ["航天","数据库"]) {
      const request="每天给我一份"+topic+"新闻";
      const question=await send(request);
      await tx(t=>finishRouting(t,local,origin,question,{action:"ask",text:"每天几点？"},true));
      const quote="早上九点";
      const answer=await send(quote);
      await tx(async t=>{
        const prompt=await planningMessage(t,(await readPending(t,answer))!);
        const history=JSON.parse(prompt!.split("\n").at(-1)!).近期对话;
        const q=history.at(-1);
        expect(q).toMatchObject({said:request,pendingQuestion:true});
        await finishRouting(t,local,origin,answer,{...dailyExample,at:"09:00",title:"新闻简报",quote,
          questionTurn:q.轮次,query:topic+"新闻和来源",ack:"每天九点发来"+topic+"新闻。"},true);
      });
      const taskId=(await turn(answer)).routing.taskId!;
      expect((await turn(answer)).routing).toMatchObject({usedTurns:[question]});
      const spec=await tx(async t=>(await t.query("SELECT spec FROM monitor_task_revisions WHERE task_id=$1",[taskId])).rows[0]!.spec);
      expect(spec).toEqual(request+"\n"+quote);
      saved.add(taskId);
    }
    expect(saved.size).toBe(2);
    for (const id of saved) await tx(t=>cancelTask(t,id,{requestId:randomUUID(),reason:"取消",learning:false}));
  });

  it("keeps a single reviewed clock and original query across corrections, stale reviews, pause, resume and cancellation",async()=>{
    const local:Actor={...actor,authMode:"local"};
    const bot=await bindMain();
    const send=(message:string)=>tx(async t=>(await beginRouting(t,local,{chat,bot,message,requestId:randomUUID(),
      digest:"a".repeat(64),semantic:true,primary:true,dailyLookup:true,targets:await activeTargets(t,chat,true)})).routingId);
    const decideLocal=(id:string,choice:Choice)=>tx(t=>finishRouting(t,local,origin,id,choice,true));
    const first=await send(dailyExample.quote);
    const correction="还是九点半吧";
    const second=await send(correction);
    await tx(async t=>{
      const prompt=await planningMessage(t,(await readPending(t,first))!);
      expect(JSON.parse(prompt!.split("\n").at(-1)!).新消息).toEqual([dailyExample.quote,correction]);
    });
    const plan={...dailyExample,quote:dailyExample.quote+"\n"+correction,at:"09:30",ack:"每天九点半把北京天气和来源发回这里。"};
    await decideLocal(first,plan);
    expect((await turn(first)).routing.action).toBe("joined");
    const id=(await turn(second)).routing.taskId!;
    expect(id).toBeTruthy();
    const inspect=()=>tx(async t=>{
      const {watch_state:state,revision,status,holder_seq:version}=(await t.query("SELECT watch_state,revision,status,holder_seq FROM monitor_tasks WHERE id=$1",[id])).rows[0]!;
      const jobs=(await t.query("SELECT id,payload,available_at FROM jobs WHERE kind='task.watch' AND aggregate_id=$1 AND status='QUEUED'",[id])).rows;
      const commitments=(await t.query("SELECT * FROM monitor_task_commitments WHERE task_id=$1 AND step_key='watch'",[id])).rows;
      expect(commitments).toHaveLength(1);
      expect(commitments[0]).toMatchObject(status==="DONE"
        ? {status:"waiting_evidence",schedule_verified:true,waiting_for:jobs[0]?.id,next_check_at:jobs[0]?.available_at}
        : {status:status==="PAUSED"?"paused":"stopped",schedule_verified:false,next_check_at:null});
      expect(revision).toBe(1);
      expect(state.brief.query).toBe(dailyExample.query);
      if (status==="DONE") {
        expect(jobs).toHaveLength(1);
        expect(jobs[0]!.payload.holderSeq).toBe(Number(version));
        expect(Date.parse(state.nextAt)).toBeGreaterThan(Date.now());
        expect(new Date(Date.parse(state.nextAt)+8*3600000).toISOString().slice(11,16)).toBe(state.brief.at);
      } else {
        expect(jobs).toHaveLength(0);
        expect(state.nextAt).toBeUndefined();
      }
      return {status,at:state.brief.at,version};
    });
    const created=await inspect();
    expect(created.at).toBe("09:30");
    const joined=await tx(t=>trace(t,{mode:"turn",id:first,limit:50,offset:0}));
    expect(joined.sections.batch?.map(row=>row.id)).toEqual([first,second]);
    expect(joined.sections.tasks).toMatchObject([{id,watching:true,daily_beijing:"09:30",active_slots:1}]);
    expect(JSON.stringify(joined)).not.toContain(correction);
    expect(JSON.stringify(joined)).not.toContain(dailyExample.query);
    await expect(tx(t=>trace({...t,scope:{...t.scope,userId:"other"},query:t.query.bind(t)},
      {mode:"task",id,limit:10,offset:0}))).rejects.toThrow("未找到可见任务");
    const quote="再往后半小时";
    const move=await send(quote);
    const proposal={action:"reschedule" as const,target:await number(move,id),at:"10:00",quote};
    const tr=await stage(move,proposal);
    expect(await inspect()).toEqual(created);
    // A simultaneous change in another window invalidates the reviewed schedule, even at the same task revision.
    await tx(t=>commandTask(t,id,{kind:"pause",requestId:randomUUID(),expectedRevision:1}));
    await tx(t=>submit(t,local,origin,move,undefined,true,undefined,JSON.stringify({valid:true,covered:[1]}),tr));
    expect(await inspect()).toMatchObject({status:"PAUSED",at:"09:30"});
    const change=async (text:string,at:string,state?:"pause"|"resume")=>{
      const input=await send(text);
      const action={action:"reschedule" as const,target:await number(input,id),at,quote:text,...(state && {state})};
      await decideLocal(input,action);
      expect((await turn(input)).routing).toMatchObject({action:"reschedule",taskId:id});
      const report=await tx(t=>trace(t,{mode:"turn",id:input,limit:50,offset:0}));
      expect(report.sections.audit).toContainEqual(expect.objectContaining({turn_id:input,daily_beijing:at,action:"task.reschedule"}));
      expect(report.sections.jobs).toContainEqual(expect.objectContaining({closed_unclaimed:true}));
      const result=await inspect();
      await decideLocal(input,action);
      expect(await inspect()).toEqual(result);
      return result;
    };
    expect(await change("暂停期间先改到晚上八点","20:00")).toMatchObject({status:"PAUSED",at:"20:00"});
    expect(await change("恢复，同时改到零点一刻","00:15","resume")).toMatchObject({status:"DONE",at:"00:15"});
    const input=await send("彻底取消");
    await decideLocal(input,{action:"cancel",target:await number(input,id),evidence:"彻底取消"});
    expect(await inspect()).toMatchObject({status:"CANCELLED"});
    const cancelled=await tx(t=>trace(t,{mode:"task",id,limit:1,offset:0}));
    expect(cancelled.sections.tasks).toMatchObject([{id,watching:false,active_slots:0}]);
    expect(cancelled.truncated).toContain("audit");
  });

  it("reviews a generic repository watch before recording it once, without starting a schedule",async()=>{
    const object="https://gitlab.example.org/group/project";
    const quote="每天看看 "+object+" 有哪些新提交";
    const reply={label:"每日提交汇总",blocked:"我还读不到提交记录，暂时没法每天帮你看。",draft:"草稿已经备好，检查范围等你确认。"};
    const proposal:Choice={action:"work",items:[{kind:"monitor",quote,object,reply}]};
    const id=await say(quote);
    const recorded=()=>tx(async t=>(await t.query(
      "SELECT status FROM monitor_requests WHERE object_type=$1 AND description=$2",[object,quote])).rows);
    const first=await stage(id,{action:"work",items:[{kind:"monitor",quote,object,reply:{...reply,blocked:"已开启，每天通知你。"}}]});
    expect(await recorded()).toEqual([]);
    await verdict(id,first,false);
    await verdict(id,first,true);
    expect(await recorded()).toEqual([]);
    expect((await turn(id)).answer).toBeNull();
    const second=await stage(id,proposal);
    await verdict(id,second,true);
    await verdict(id,second,true);
    expect(await recorded()).toEqual([{status:"NEEDS_CLARIFICATION"}]);
    expect((await turn(id)).answer).toBe(reply.blocked);
    const saved=await tx(t=>t.query("SELECT title,description FROM monitor_requests WHERE object_type=$1",[object]));
    expect(saved.rows).toEqual([{title:reply.label,description:quote}]);
    const report=await tx(t=>trace(t,{mode:"turn",id,limit:10,offset:0}));
    expect(report.sections.tasks).toMatchObject([{status:"DONE",active_slots:0,watching:null}]);
    expect(report.sections.jobs??[]).toEqual([]);
  });

  it("publishes the reviewed draft message only when a matching source exists at execution",async()=>{
    const object="纸箱库存",scope="西区仓库",quote="帮我盯着西区仓库的纸箱库存，少于30个就提醒我";
    const reply={label:"纸箱余量",blocked:"我还看不到库存记录，暂时没法判断余量。",draft:"库存提醒的草稿准备好了，先核对一下提醒条件吧。"};
    const id=await say(quote);
    const thread=await stage(id,{action:"work",items:[{kind:"monitor",object,scope,quote,reply}]});
    expect((await turn(id)).answer).toBeNull();
    await tx(t=>upsertCapability(t,{id:randomUUID(),name:"库存样本",objectType:object,scope:{description:scope},
      sourceType:"DATA_SOURCE",sourceRef:"fixture://inventory"}));
    await verdict(id,thread,true);
    expect((await turn(id)).answer).toBe(reply.draft);
    const result=await tx(t=>t.query("SELECT status FROM monitor_requests WHERE description=$1",[quote]));
    expect(result.rows).toEqual([{status:"READY"}]);
  });
});

it("keeps monitor display fields out of commands and dedicated GitHub proposals",()=>{
  const item={kind:"monitor",object:"库存",quote:"库存不够就提醒我"};
  const reply={label:"库存",blocked:"暂无库存记录。",draft:"草稿待确认。"};
  const raw=(fields:object)=>JSON.stringify({action:"work",items:[{...item,...fields}]});
  expect(readChoice(raw({reply}))).toEqual({action:"work",items:[{...item,reply}]});
  for (const invalid of [null,{}, {...reply,label:" "},{...reply,blocked:"https://example.org"},
    {...reply,draft:"a".repeat(121)}, {...reply,tool:"approve"}]) {
    expect(readChoice(raw({reply:invalid}))).toBeUndefined();
    expect(correctionFor(raw({reply:invalid}))).toContain("reply");
  }
  const extraAction=raw({reply:{...reply,action:"approve"}});
  expect(readChoice(extraAction)).toBeUndefined();
  expect(correctionFor(extraAction)).toContain("只允许一个 action");
  expect(readChoice(raw({reply,githubRepo:"example/project"}))).toBeUndefined();
  expect(readChoice(raw({}))).toEqual({action:"work",items:[item]});
  const mixed:Choice={action:"work",items:[{kind:"monitor",object:item.object,quote:item.quote,reply},{kind:"task",quote:"另外导出报表"}]};
  expect(reviewPrompt(mixed,[item.quote,"另外导出报表"],{})).toContain("任一说法误导都要否决");
});

it("keeps dedicated and mixed work out of the generic registration review",()=>{
  const item={kind:"monitor" as const,quote:"跟进 example/project",object:"example/project"};
  const proposal:Choice={action:"work",items:[item]};
  expect(isMonitorRegistration(proposal)).toBe(true);
  expect(isMonitorRegistration({...proposal,items:[{...item,githubRepo:item.object}]})).toBe(false);
  expect(isMonitorRegistration({...proposal,items:[item,{kind:"task",quote:"交表"}]})).toBe(false);
  expect(isMonitorRegistration({...proposal,forget:[{quote:"忘记"}]})).toBe(false);
  const prompt=reviewPrompt(proposal,[item.quote],{});
  expect(prompt).not.toContain("rowPolicy");
  const [pass,veto,redirect,daily]=examples(prompt,"valid");
  expect(reviewVerdict(pass!,1)).toEqual({independent:false});
  expect(reviewVerdict(veto!,1)).toBeUndefined();
  expect(reviewVerdict(redirect!,1)).toBeUndefined();
  expect(rejectedService(redirect!,proposal)).toBe("github_daily");
  expect(reviewVerdict(daily!,1)).toBeUndefined();
  expect(rejectedService(daily!,proposal)).toBe("daily_lookup");
});

it("accepts only the daily public lookup protocol, with no model-supplied channel, tool or authority",()=>{
  const proposal={action:"daily_lookup",at:"09:00",title:"简报",query:"检索公开新闻",quote:"每天九点看新闻",ack:"已安排。"};
  expect(readChoice(JSON.stringify(proposal))).toEqual(proposal);
  expect(readChoice(JSON.stringify(proposal)+" 另有安排")).toBeUndefined();
  for (const extra of [{at:"24:00"},{at:"09:60"},{at:"9:00"},{target:"elsewhere"},{tool:"shell"},{query:" "},{quote:""},{ack:null}])
    expect(readChoice(JSON.stringify({...proposal,...extra}))).toBeUndefined();
});

it("keeps reminder text distinct from a query or an instruction to run a tool",()=>{
  const reminder={action:"daily_reminder" as const,title:"每日提醒",at:"08:30",text:"记得喝水。",quote:"每天早上八点半提醒我喝水",ack:"每天早上八点半提醒你。"};
  expect(readChoice(JSON.stringify(reminder))).toEqual(reminder);
  for (const edit of [{questionTurn:0},{questionTurn:"1"},{at:"8:30"},{query:"查新闻"},{text:""},{tool:"api_call"},{recipient:"other"},{state:"resume"}])
    expect(readChoice(JSON.stringify({...reminder,...edit}))).toBeUndefined();
  for (const proposal of [reminder,{action:"reschedule",target:1,at:"12:30",quote:"改到中午十二点半"}] as const) {
    const guide=reviewPrompt(proposal,["第一条","随后更正"],{});
    const [accept]=examples(guide,"valid");
    expect(reviewVerdict(accept!,2)).toBeDefined();
    expect(reviewVerdict(accept!,1)).toBeUndefined();
  }
});

it("allows only a clock, an existing target and optional explicit pause or resume",()=>{
  const change={action:"reschedule",target:2,at:"00:05",quote:"改到凌晨零点五分"};
  for (const edit of [{},{state:"pause"},{state:"resume"}])
    expect(readChoice(JSON.stringify({...change,...edit}))).toEqual({...change,...edit});
  for (const edit of [{target:0},{target:"1"},{state:"cancel"},{state:null},{query:"替换"},{at:"0:05"},{quote:""},{bot:"other"}])
    expect(readChoice(JSON.stringify({...change,...edit}))).toBeUndefined();
});

it("gives safe protocol feedback without replaying model-supplied values or keys",()=>{
  for(const v of ["北京时间 09:00","9:00","12:60","24:00",900,null]) {
    const raw=JSON.stringify({...dailyExample,at:v});
    expect(readChoice(raw)).toBeUndefined();
    expect(correctionFor(raw)).toContain(clockField);
    expect(correctionFor(JSON.stringify({action:"reschedule",at:v}))).toContain(clockField);
    expect(correctionFor(JSON.stringify({action:"work",items:[{kind:"monitor",githubDailyAt:v ?? false}]}))).toContain(clockField);
  }
  const guide=correctionFor(JSON.stringify({action:"clarify",target:1,text:"private value","private key":42}));
  expect(guide).toContain("clarify");
  expect(guide).toContain("option");
  expect(correctionFor(JSON.stringify({action:"work",items:[{kind:"monitor",minutes:60}]}))).toContain("github_cadence");
  expect(guide).not.toContain("private");
  expect(reviewFailure('{"valid":false,"covered":[1]}',1)).toBe("review_rejected");
  expect(reviewFailure('{"valid":true,"covered":[]}',1)).toBe("review_invalid_coverage");
  expect(reviewFailure('{"valid":',1)).toBe("review_malformed");
});

it("round-trips the actual operation and review examples without giving the reviewer authority",()=>{
  for (const guide of [botEditGuide,localGuide,followGuide]) {
    const proposals=examples(guide,"action");
    expect(proposals.length).toBeGreaterThan(1);
    for (const raw of proposals) expect(readChoice(raw),raw).toBeDefined();
  }
  for(const inputs of [["消息"],["一","二","三"]]) {
    const answer={action:"answer" as const,text:"答复"};
    for(const prompt of [reviewPrompt(answer,inputs,{}),reviewPrompt(dailyExample,inputs,{}),
        reviewPrompt({action:"github_cadence",target:1,seconds:600,quote:"原话"},inputs,{}),
        localReview(answer,inputs,{})]) {
      const forms=examples(prompt.split("\n").slice(0,-1).join("\n"),"valid");
      expect(forms.length).toBeGreaterThanOrEqual(2);
      expect(reviewVerdict(forms[0]!,inputs.length,true)).toEqual({independent:false});
      expect(reviewVerdict(forms[0]!,inputs.length+1,true)).toBeUndefined();
      expect(reviewVerdict(forms[1]!,inputs.length,true)).toBeUndefined();
    }
  }
});
