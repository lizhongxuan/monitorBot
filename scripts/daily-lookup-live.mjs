// OMB_SOURCE=/path/to/OpenMausBot node --env-file=.env scripts/daily-lookup-live.mjs
// Add --on-clock to verify a real upcoming minute across a worker restart.
// Add --paired-reminders to cross both schedule slots with two local reminders and a worker restart.
// Add --move to move the dispatch via chat and verify that the original minute stays quiet.
// Add --reminder for a real, timed text reminder and the subsequent controls.
// Add --clarify to give identical answers to two different scheduling questions.
// Add --monitors for the schedule card, chat history, and stale actions.
// Add --controls for corrections during review, state changes and target isolation.
// Add --retry to replay a pair of synthetic failures before using the normal retry button.
// A disposable local stack. No real user's message, database or schedule is reused.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { withStack, until } from "../tests/monitor/flywheel-e2e/stack.mjs";
import { say, routed } from "../tests/monitor/flywheel-e2e/scenarios.mjs";

const out=resolve("tmp/daily-lookup-"+Date.now());
console.log(out);
await withStack(out,async ctx=>{
  const {sql,api,page}=ctx;
  ctx.log=()=>{};
  await until("assistant",async ()=>(await api("chats/assistant-status")).status===200);
  assert.equal((await api("chats/bots/main",{instanceId:"openaiCompat",model:ctx.omb.model})).status,200);
  await page.reload();
  await page.getByLabel(/给 .+ 发消息/).waitFor({timeout:60000});
  const mode=["--paired-reminders","--controls","--reminder","--clarify","--monitors"].find(flag=>process.argv.includes(flag));
  if (mode) {
    const {dailyControls}=await import("./daily-controls.mjs");
    return dailyControls(ctx,mode);
  }
  const move=process.argv.includes("--move");
  const onClock=move || process.argv.includes("--on-clock");
  assert.ok(!move || !process.argv.includes("--retry"));
  const originalMinute=Math.ceil((Date.now()+(move ? 115000 : 85000))/60000)*60000;
  const dueMinute=originalMinute+(move ? 60000 : 0);
  const originalAt=new Date(originalMinute+8*3600000).toISOString().slice(11,16);
  const at=onClock ? new Date(dueMinute+8*3600000).toISOString().slice(11,16) : "09:00";
  const message=onClock ? `每天北京时间 ${originalAt} 帮我查最近的开源数据库新闻，挑一条附上来源发到这里。` :
    "每天早上9点都给我看下最近personal agent相关的新闻";
  console.log("requested",onClock ? originalAt : at);
  let turn;
  if(process.argv.includes("--retry")) {
    // Recreate only the pre-execution notices. Recovery runs through the browser and the live planner.
    assert.ok(ctx.db.name.endsWith('_test'));
    const [chat]=await sql("select id from monitor_chats where kind='main' and legacy_at is null");
    const [binding]=await sql("select origin,bot_id from monitor_native_bots");
    await sql("update monitor_chats set bot_id=$2 where id=$1",[chat.id,"native:"+binding.origin+"/bots/"+binding.bot_id]);
    const insert=async (msg,answer,routing)=> (await sql(`INSERT INTO monitor_chat_turns(organization_id,project_id,user_id,chat_id,id,request_id,request_digest,message,status,answer,routing)
      SELECT organization_id,project_id,user_id,id,gen_random_uuid(),gen_random_uuid()::text,repeat('a',64),$2,'READY',$3,$4 FROM monitor_chats WHERE id=$1 RETURNING id,chat_id,seq,version`,[chat.id,msg,answer,routing]))[0];
    await insert("帮我去看最近有什么personal agent新闻?", "这里是最近的公开新闻摘要。",{state:"done",action:"answer"});
    await insert(message, "本次复核未通过，答复未交付，也没有执行操作。原消息已保留，请重试。",{state:"done",action:"unavailable",rechecked:true,planner:[{verdict:"review_rejected"},{verdict:"review_rejected"}]});
    turn=await insert(message, "模型返回的操作格式有误，未创建任务，也未更改设置。原消息已保留。",{state:"done",action:"unavailable",invalidPlan:true,rechecked:true,inspections:3});
    await page.reload();
    const retry=page.getByRole('button',{name:"重新处理",exact:true});
    await retry.waitFor({timeout:15000});
    await page.getByLabel(/给 .+ 发消息/).fill("测试草稿");
    assert.equal(await page.getByRole("button",{name:"放回输入框"}).count(),0);
    assert.equal(await page.getByText("检查 Bot 设置").count(),0);
    await retry.click();
    await until("version",async()=>(await sql("SELECT id FROM monitor_chat_turns WHERE id=$1 and version>$2",[turn.id,turn.version])).length);
    assert.equal(await page.getByLabel(/给 .+ 发消息/).inputValue(),"测试草稿");
    assert.equal((await api("chats/"+turn.chat_id+"/retry-plan",{turnId:turn.id,version:turn.version})).status,409);
    assert.equal((await sql("SELECT id FROM monitor_chat_turns WHERE message=$1",[message])).length,2);
    console.log("PASS in-place retry, draft, stale replay");
  } else turn=await say(ctx,message);
  const route=await routed(ctx,turn);
  console.log("routing",route);
  if (route.action!=="work") console.log((await sql("SELECT routing->'planner' as plans FROM monitor_chat_turns WHERE id=$1",[turn.id]))[0]);
  assert.equal(route.action,"work");
  if (move) {
    assert.equal((await api("bot-config/routines")).body.briefs[0].at,originalAt);
    const moved=await routed(ctx,await say(ctx,"这份每天往后推一分钟，内容照旧。"));
    console.log("changed",moved.action,moved.answer);
    assert.equal(moved.taskId,route.taskId);
    assert.equal(moved.action,"reschedule");
    assert.ok(moved.answer.includes(at));
    assert.equal((await api("bot-config/routines")).body.briefs[0].at,at);
  }
  const tasks=await sql("SELECT id,watch_state AS state FROM monitor_tasks WHERE parent_chat_id=$1",[turn.chat_id]);
  assert.equal(tasks.length,1);
  const [{id,state}]=tasks;
  assert.equal(state.brief.at,at);
  if (onClock) assert.equal(Date.parse(state.nextAt),dueMinute);
  else assert.equal(state.nextAt.slice(11),"01:00:00.000Z");
  const view=await api("bot-config/routines");
  assert.equal(view.body.briefs[0].id,id);
  await page.goto(ctx.url+"/#settings/mine/routines");
  const link=page.locator('a[href="#monitors/rules/'+id+'"]');
  await link.waitFor({timeout:10000});
  await link.click();
  await page.locator(".daily-watch").getByText("每天 "+at+"（北京时间）").waitFor();
  if (onClock) {
    await ctx.restartWorker();
    assert.ok(Date.now()<originalMinute,"worker must return before original dispatch");
    if (move) {
      const wakeups=await sql("SELECT available_at FROM jobs WHERE kind='task.watch' AND aggregate_id=$1 AND status='QUEUED'",[id]);
      assert.equal(wakeups.length,1);
      assert.ok(Math.abs(Date.parse(wakeups[0].available_at)-dueMinute)<2000);
      await until("original time passed",()=>Date.now()>originalMinute+6000,{timeout:190000,every:1000});
      assert.equal((await sql("SELECT 1 FROM audit_log WHERE action='brief.model'")).length,0);
      assert.equal((await sql("SELECT id FROM monitor_reminders WHERE task_id=$1",[id])).length,0);
      console.log("PASS old time quiet",originalAt);
    }
    console.log("worker restarted; waiting for",at);
  } else {
    // Only in this private database. The worker, policy and model are real.
    const due=new Date(Date.now()-1000).toISOString();
    await sql("UPDATE monitor_tasks SET watch_state=jsonb_set(watch_state,'{nextAt}',to_jsonb($2::text)) WHERE id=$1",[id,due]);
    await sql("UPDATE jobs SET available_at=now() WHERE kind='task.watch' AND aggregate_id=$1",[id]);
  }
  const result=await until("edition",async ()=>(await sql(`SELECT watch_state AS state FROM monitor_tasks WHERE id=$1 AND watch_state->>'runs'='1'`,[id]))[0],{timeout:onClock ? 370000 : 210000,every:1000});
  const receipts=await sql("SELECT id,title,body FROM monitor_reminders WHERE task_id=$1 AND dedupe_key LIKE 'digest:brief:%'",[id]);
  assert.equal(receipts.length,1);
  const [receipt]=receipts;
  console.log("delivery",result.state.lastOk,result.state.nextAt);
  assert.ok(receipt?.body);
  if (onClock) {
    const [{started}]=await sql("SELECT occurred_at AS started FROM audit_log WHERE action='brief.model'");
    assert.ok(Date.parse(started)>=dueMinute,"must not run before the requested minute");
    assert.equal(Date.parse(result.state.nextAt),dueMinute+86400000);
  } else assert.equal(result.state.nextAt.slice(11),"01:00:00.000Z");
  assert.equal((await sql("SELECT 1 FROM audit_log WHERE action='brief.model'")).length,1);
  await page.goto(ctx.url+"/#chat/main");
  await page.reload();
  const edition=page.locator('#chat-feed .public-edition[data-reminder="'+receipt.id+'"]');
  await edition.waitFor();
  assert.equal(await edition.count(),1);
  assert.ok((await edition.innerText()).includes(receipt.title));
  assert.equal(await edition.getByText("查看提交").count(),0);
  if (result.state.lastOk) assert.ok(await edition.locator('a[href^="https://"]').count(),"expected public sources");
  const manage=edition.getByRole("link",{name:"查看监控"});
  await manage.click();
  await page.waitForURL("**/#monitors/rules/"+id);
  const card=page.locator(".daily-watch");
  await card.getByRole("button",{name:"删除",exact:true}).click();
  await card.getByRole("button",{name:"确认删除"}).click();
  await card.waitFor({state:"detached"});
  await page.goto(ctx.url+"/#chat/main");
  await page.reload();
  await edition.waitFor();
  assert.equal(await edition.count(),1);
  assert.equal(await manage.count(),0,"a cancelled schedule must not leave a dead link");
  assert.ok((await edition.innerText()).includes(receipt.title));
  if (result.state.lastOk) assert.ok(await edition.locator('a[href^="https://"]').count());
  console.log("PASS cancelled schedule retains edition and sources without a dangling link");
  assert.deepEqual(ctx.pageErrors,[]);
  assert.equal(result.state.lastOk,true,"the model must actually retrieve a public source");
  console.log("PASS",ctx.omb.model);
},{model:"deepseek-flash",ombResources:process.env.OMB_RESOURCES_PATH || "/Applications/OpenMausBot.app/Contents/Resources"});
