// Opt-in real conversation. Only synthetic text and fixtures in a disposable stack.
// Run after npm run build with OMB_SOURCE, FLYA_MODEL and DEEPSEEK_API_KEY as in flywheel-e2e.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { withStack, until } from "../tests/monitor/flywheel-e2e/stack.mjs";
import { say, routed } from "../tests/monitor/flywheel-e2e/scenarios.mjs";
import { MonitorDatabase } from "../server/monitor/store/database.ts";
import { acceptTask, enqueueWatch } from "../server/monitor/tasks.ts";
import { watchReminder } from "../server/monitor/follow-links.ts";

const dir=process.argv[2];
assert(dir,"Pass a new local evidence directory");
await withStack(dir, async ctx=>{
  ctx.log=async ()=>{};
  const status=await until("assistant",async()=> (await ctx.api("chats/assistant-status")).body);
  if (!status.mainBot) assert((await ctx.api("chats/bots/main",{instanceId:"openaiCompat",model:ctx.omb.model})).status<300);
  await ctx.page.reload();
  await ctx.page.getByLabel(/给 .+ 发消息/).waitFor({timeout:60_000});
  const chat=await until("main chat",async()=> (await ctx.sql(`SELECT id,organization_id AS "organizationId",
    project_id AS "projectId",user_id AS "userId" FROM monitor_chats WHERE kind='main'`))[0]);
  const db=new MonitorDatabase(new Pool({connectionString:ctx.db.appUrl}));
  const title="演示环境退款审批测试";
  let check;
  try {
    check=await db.transaction(chat,async tx=>{
      const {task}=await acceptTask(tx,{requestId:randomUUID(),sessionId:chat.id,title,kind:"monitor",everyMinutes:5,
        message:"每五分钟检查演示环境退款审批测试，结果变化时提醒我。"},null);
      const {rows:[row]}=await tx.query(`UPDATE monitor_tasks SET status='DONE',attempt=1,acceptance='PASSED',
        watch_state=jsonb_build_object('runs',1,'lastOk',true,'lastRunAt',clock_timestamp()) WHERE id=$1 RETURNING holder_seq`,[task.id]);
      await tx.query("UPDATE jobs SET available_at=now()+interval '1 day' WHERE aggregate_id=$1",[task.id]);
      await enqueueWatch(tx,{taskId:task.id,revision:1,holderSeq:Number(row.holder_seq),attempt:1},300000);
      return task.id;
    });
  } finally {await db.close();}
  const count=()=>ctx.records.filter(r=>r.method==="POST").length;
  const ask=async message=>{
    const start=count(), turn=await say(ctx,message);
    const r=await routed(ctx,turn);
    const done=await until("reply",async()=> (await ctx.sql("SELECT status,answer FROM monitor_chat_turns WHERE id=$1 AND status IN ('READY','FAILED') AND answer IS NOT NULL",[turn.id]))[0]);
    console.log(message,r.action,count()-start,done.answer);
    assert.equal(done.status,"READY");
    return {...done,id:turn.id,action:r.action};
  };
  // Test the new, bounded watch on a clean chat separately. The existing
  // unrelated monitor must remain independent in this case too.
  if (process.argv.includes("--new")) {
    const next=await ask("后天下午三点做发货演示。请根据本机发货自测的结果推荐一条发货流程，把建议写成一段文字存到本地。另建一项检查，演示前每 10 分钟运行一次本机发货自测，有变化提醒我。");
    const [pair]=await ctx.sql(`SELECT l.owns_watch,c.watch_every_minutes,c.watch_until=l.until_at AS same_deadline,
        (SELECT count(*)::int FROM jobs WHERE aggregate_id=c.id AND kind='task.watch' AND payload ? 'deadline') AS timers
      FROM monitor_follow_links l JOIN monitor_tasks c ON c.id=l.check_task_id WHERE l.source_turn_id=$1`,[next.id]);
    assert.deepEqual(pair,{owns_watch:true,watch_every_minutes:10,same_deadline:true,timers:1});
    assert.deepEqual(ctx.pageErrors,[]);
    console.log("calls", count());
    return;
  }
  const request=await ask("明早十点演示。帮我在退款和查单里挑一条演示流程，把建议写成一段文字保存到本地。开场前沿用已有的演示环境退款审批测试，有变化告诉我。");
  const [link]=await ctx.sql("SELECT * FROM monitor_follow_links WHERE source_turn_id=$1",[request.id]);
  assert(link && !link.owns_watch && link.check_task_id===check,"expected an existing check");
  // Inject the delivered recommendation and committed transitions, without executing any user code.
  await ctx.sql(`UPDATE monitor_tasks SET status='DONE',acceptance='PASSED',summary='建议演示退款，多展示一步审批。' WHERE id=$1`,[link.result_task_id]);
  const transition=async (runs,ok)=>{
    const event=watchReminder(check,1,runs,title,ok);
    await ctx.sql(`WITH updated AS (UPDATE monitor_tasks SET watch_state=jsonb_build_object('runs',$2::int,
      'lastOk',$3::boolean,'lastRunAt',clock_timestamp(),'lastDetail',$4::text) WHERE id=$1 RETURNING *)
      INSERT INTO monitor_reminders(id,organization_id,project_id,user_id,kind,dedupe_key,task_id,task_revision,title,body)
        SELECT $5,organization_id,project_id,user_id,'RESULT',$6,id,revision,$7,$4 FROM updated`,
      [check,runs,ok,ok?"退款审批通过":"退款审批测试失败",randomUUID(),event.dedupeKey,event.title]);
  };
  // Hold a real model response across a change. A draft made with the old
  // baseline must not be delivered, and must not cost another generation.
  let release;
  const before=count();
  ctx.hold={match:(_,text)=>text.includes("开场串词"),released:new Promise(r=>release=r)};
  const writing=ask("按这条演示建议写两句开场串词。");
  try {
    await until("request in flight",async()=>ctx.hold.taken);
    await transition(2,false);
  } finally { release(); }
  const late=await writing;
  assert.equal(late.action,"unavailable");
  assert.match(late.answer,/旧稿未交付/);
  assert.equal(count()-before,1);
  const start=count();
  const reminders=async()=> (await ctx.api("reminders")).body.items.filter(r=>r.task?.id===check && r.problem);
  const [failed]=await reminders();
  console.log("reminder",failed?.impact);
  assert(failed?.impact?.includes("退款"));
  await ctx.page.reload();
  assert.equal((await reminders()).length,1);
  assert.equal(count(),start);
  const first=await ask("写一下十点的开场白。");
  assert(["answer","chat"].includes(first.action) && first.answer, "首稿未交付");
  await ask("知道了。");
  const edits=count(), drafts=[];
  let rejected=0;
  for (const edit of ["再短一些。","开头加一句感谢大家到场。","口吻再轻松一点。"]) {
    const start=count(), draft=await ask(edit);
    drafts.push(draft);
    // Each plan needs a review. The existing one-retry path must prove a
    // reviewer veto for this exact message, never hide extra background calls.
    const [row]=await ctx.sql("SELECT routing FROM monitor_chat_turns WHERE id=$1",[draft.id]);
    const retry=row.routing.rechecked===true;
    assert.deepEqual(row.routing.planner.map(p=>p.verdict),retry ? ["review_rejected","ok"] : ["ok"]);
    assert.equal(count()-start,retry ? 4 : 2);
    if (retry) rejected++;
  }
  assert.equal(count()-edits,2*drafts.length+2*rejected);
  console.log("rewrite calls",count()-edits,"of which review retries",2*rejected);
  const changed=await ask("明早演示改演查单。");
  const [stored]=await ctx.sql("SELECT choice_turn_id FROM monitor_follow_links WHERE id=$1",[link.id]);
  assert.equal(stored.choice_turn_id,changed.id);
  assert.equal((await reminders())[0].impact,undefined);
  await transition(3,true);
  await transition(4,false);
  assert.equal((await reminders()).length,2);
  const final=await ask("按我选的流程再写一版十点的开场白。");
  assert.match(final.answer,/查单|查询订单|订单查询|查看订单/);
  assert(!final.answer.includes("退款"));
  assert.notEqual(first.answer,final.answer);
  assert(drafts.every(d=>["answer","chat"].includes(d.action) && !d.answer.includes("退款") && !d.answer.includes("审批")));
  assert.equal((await ctx.sql("SELECT id FROM monitor_tasks WHERE kind='monitor'")).length,1);
  const cancel=await ask("明早的演示取消了，结束这次跟进。原来的退款审批测试按原设置继续。");
  const [ended]=await ctx.sql(`SELECT l.detached_at,c.status,c.watch_state FROM monitor_follow_links l
    JOIN monitor_tasks c ON c.id=l.check_task_id WHERE l.id=$1`,[link.id]);
  assert(ended.detached_at && ended.status==="DONE" && !ended.watch_state.paused,cancel.answer);
  assert.deepEqual(ctx.pageErrors,[]);
  console.log("calls",count());
},{routingOnly:true});
