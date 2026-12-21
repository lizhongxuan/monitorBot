// Disposable stack only. --monitors also exercises the monitor UI and a legacy chat receipt.
import assert from "node:assert/strict";
import { say, routed } from "../tests/monitor/flywheel-e2e/scenarios.mjs";
import { until } from "../tests/monitor/flywheel-e2e/stack.mjs";

const clock = ms => new Date(ms + 8*3600000).toISOString().slice(11,16);
export async function dailyControls(ctx,mode) {
  const {sql,page,api}=ctx;
  assert.ok(ctx.db.name.endsWith("_test"));
  const original=new Map();
  async function step(messages,action,target) {
    const turns=[];
    for (const message of [messages].flat()) {
      if (turns.length) {
        const first=turns[0].id;
        await until("proposal under review",async()=> (await sql(
          "SELECT id FROM monitor_chat_turns WHERE id=$1 AND routing ? 'proposal' AND routing->>'state'<>'done'",[first]))[0],
        {timeout:90000,every:100});
      }
      turns.push(await say(ctx,message));
    }
    const replies=await Promise.all(turns.map(t=>routed(ctx,t)));
    const result=replies.at(-1);
    console.log("dialogue",replies.map(r=>r.action),result.answer);
    for (const r of replies.slice(0,-1)) {
      assert.equal(r.action,"joined");
      assert.equal(r.answer,"");
    }
    assert.equal(result.action,action);
    if (action==="clarifying") return assert.ok(!result.taskId);
    assert.ok(result.taskId);
    if (target) assert.equal(result.taskId,target);
    return result.taskId;
  }
  async function verify(expected) {
    const rows=await sql(`SELECT id,status,watch_state AS state,holder_seq FROM monitor_tasks`);
    const {status,body}=await api("bot-config/routines");
    assert.equal(status,200);
    const briefs=body.briefs ?? [];
    assert.equal(rows.length,expected.length);
    assert.equal(briefs.length,expected.filter(([,s])=>s!=="CANCELLED").length);
    for(const [id,status,at] of expected) {
      const row=rows.find(r=>r.id===id);
      assert.equal(row.status,status);
      const {brief,nextAt}=row.state;
      assert.equal(brief.at,at);
      const {at:_,...content}=brief;
      if (!original.has(id)) original.set(id,content);
      assert.deepEqual(content,original.get(id));
      const entry=briefs.find(b=>b.id===id);
      if (status==="CANCELLED") assert.equal(entry,undefined);
      else {
        assert.equal(entry.at,at);
        assert.equal(entry.paused,status==="PAUSED");
      }
      const jobs=await sql(`SELECT id,available_at,payload FROM jobs WHERE aggregate_id=$1 AND kind='task.watch' AND status IN ('QUEUED','RUNNING')`,[id]);
      const [commitment]=await sql("SELECT * FROM monitor_task_commitments WHERE task_id=$1 AND step_key='watch'",[id]);
      assert.equal(commitment.status,status==="DONE"?"waiting_evidence":status==="PAUSED"?"paused":"stopped");
      assert.equal(commitment.schedule_verified,status==="DONE");
      assert.equal(commitment.waiting_for,jobs[0]?.id ?? null);
      assert.deepEqual(commitment.next_check_at,jobs[0]?.available_at ?? null);
      if (status==="DONE") {
        assert.equal(clock(Date.parse(nextAt)),at);
        assert.ok(Date.parse(nextAt)>Date.now());
        assert.equal(jobs.length,1);
        assert.equal(jobs[0].payload.holderSeq,Number(row.holder_seq));
      } else {
        assert.equal(nextAt,undefined);
        assert.equal(jobs.length,0);
      }
    }
  }
  if (mode==="--paired-reminders") {
    const due=Math.ceil((Date.now()+120000)/60000)*60000;
    const first=clock(due), later=clock(due+60000);
    const a=await step("每天北京时间 "+first+" 提醒我给阳台的花浇水。","work");
    const b=await step("再单独安排一条，每天北京时间 "+first+" 提醒我做肩颈拉伸。","work");
    assert.notEqual(a,b);
    await verify([[a,"DONE",first],[b,"DONE",first]]);
    await step("只把浇花提醒改到每天北京时间 "+later+"，拉伸的保持不变。","reschedule",a);
    await verify([[a,"DONE",later],[b,"DONE",first]]);
    console.log("moved",first,later);
    await ctx.restartWorker();
    assert.ok(Date.now()<due);
    const receipts=()=>sql("SELECT task_id,body,created_at FROM monitor_reminders WHERE dedupe_key LIKE 'digest:brief:%' ORDER BY created_at");
    for(const [id,when,count] of [[b,due,1],[a,due+60000,2]]) {
      const rows=await until("on time reminder",async()=>{
        const result=await receipts();
        return result.length>=count && result;
      },{timeout:195000,every:500});
      assert.equal(rows.length,count);
      const seen=rows.at(-1);
      assert.equal(seen.task_id,id);
      assert.equal(seen.body,original.get(id).reminder);
      assert.ok(+seen.created_at>=when && +seen.created_at<when+60000);
      await page.reload();
      await page.getByText(seen.body,{exact:true}).first().waitFor({timeout:15000});
      console.log("verified",clock(when),count);
    }
    await verify([[a,"DONE",later],[b,"DONE",first]]);
    assert.equal((await receipts()).length,2);
    console.log("PASS paired reminders, original slot quiet for the moved reminder and new slot delivered");
    return;
  }
  if (mode==="--monitors") {
    const id=await step("每天早上9点都给我看下最近personal agent相关的新闻","work");
    await verify([[id,"DONE","09:00"]]);
    const [{title}]=await sql("SELECT title FROM monitor_tasks WHERE id=$1",[id]);
    const feed=page.locator("#chat-feed");
    await feed.locator(".mb-reply").last().waitFor();
    assert.equal(await feed.getByText(/任务详情/).count(),0);
    const tasks=(await api("tasks")).body;
    assert.equal(tasks.counts.total,0);
    assert.equal(tasks.items.length,0);
    const path="scheduled-monitors/"+id;
    const [first]=(await api("scheduled-monitors")).body.items;
    assert.equal(first.id,id);
    // Simulate a previously stored bad link in the isolated database.
    const [old]=await sql(`UPDATE monitor_chat_turns SET refs=$2::jsonb WHERE routing->>'taskId'=$1
      RETURNING answer`,[id,JSON.stringify([{kind:"task",id,title}])]);
    await page.reload();
    await feed.getByText(old.answer,{exact:true}).first().waitFor();
    assert.equal(await feed.getByText(/任务详情/).count(),0);
    assert.equal(await page.locator(".task-row").filter({hasText:title}).count(),0);
    await page.goto(ctx.url+"/#monitors/rules");
    const card=page.getByRole("article",{name:title,exact:true});
    const button=name=>card.getByRole("button",{name,exact:true});
    await card.getByText("每天 09:00（北京时间）").waitFor();
    assert.equal(await card.count(),1);
    await page.goto(ctx.url+"/#tasks/t/"+id);
    await page.waitForURL("**/#monitors/rules/"+id);
    await card.getByText("每天 09:00（北京时间）").waitFor();
    await page.getByRole("button",{name:"全部监控"}).click();
    if (process.env.WATCH_SHOTS) await page.screenshot({path:process.env.WATCH_SHOTS+"/scheduled.png"});
    await button("暂停").click();
    await button("恢复").waitFor();
    await verify([[id,"PAUSED","09:00"]]);
    assert.doesNotMatch(await card.innerText(),/下次执行/);
    assert.equal((await api(path,{version:first.version,action:"cancel"})).status,409);
    assert.equal((await api(path,{version:first.version,action:"time",at:"24:30"})).status,400);
    const delta=(await api("tasks?since="+tasks.cursor)).body;
    assert.equal(delta.counts.total,0);
    assert.equal(delta.items.length,0);
    await card.locator("summary").click();
    await card.locator("input[type=time]").fill("10:15");
    await button("保存时间").click();
    await card.getByText("每天 10:15（北京时间）").waitFor();
    await verify([[id,"PAUSED","10:15"]]);
    await button("恢复").click();
    await button("暂停").waitFor();
    await verify([[id,"DONE","10:15"]]);
    await page.reload();
    await card.getByText("每天 10:15（北京时间）").waitFor();
    await page.setViewportSize({width:360,height:740});
    await page.emulateMedia({colorScheme:"dark",reducedMotion:"reduce"});
    await card.locator("summary").click();
    if (process.env.WATCH_SHOTS) await page.screenshot({path:process.env.WATCH_SHOTS+"/scheduled-small.png"});
    assert.ok(await card.evaluate(el=>el.scrollWidth<=el.clientWidth && el.getBoundingClientRect().right<=innerWidth));
    await button("删除").click();
    await button("保留").click();
    await verify([[id,"DONE","10:15"]]);
    await button("删除").click();
    await button("确认删除").click();
    await card.waitFor({state:"detached"});
    await verify([[id,"CANCELLED","10:15"]]);
    assert.equal((await api("scheduled-monitors")).body.items.length,0);
    assert.equal((await api("tasks")).body.counts.total,0);
    assert.deepEqual(ctx.pageErrors,[]);
    console.log("PASS schedule UI, historical receipt, task feed, stale command, time, pause, resume, cancellation");
    await page.goto(ctx.url+"/#settings/mine/routines");
    const routine=page.locator("#mine-panel-routines");
    const action=name=>routine.getByRole("button",{name,exact:true}).click();
    await action("新建任务");
    const title2="出一道日常英语练习题";
    await routine.getByLabel("要做什么").fill(title2);
    await action("每周");
    await routine.getByLabel("执行时间").fill("09:45");
    await action("创建定时任务");
    await routine.getByText(title2,{exact:true}).waitFor();
    const list=(await api("bot-config/routine-monitors")).body.items;
    assert.equal(list.length,1);
    assert.ok(!("prompt" in list[0]) && !("runs" in list[0]));
    const weekly=page.getByRole("article",{name:title2,exact:true});
    await page.goto(ctx.url+"/#monitors/rules");
    await weekly.getByText("周一至周五 09:45",{exact:true}).waitFor();
    await weekly.getByRole("link",{name:"管理与运行记录"}).click();
    await action("暂停");
    await routine.getByText("已暂停后续执行。").waitFor();
    await page.goto(ctx.url+"/#monitors/rules");
    await weekly.getByText("已暂停",{exact:true}).waitFor();
    const onPlan=name=>weekly.getByRole("button",{name,exact:true}).click();
    await onPlan("恢复");
    await onPlan("暂停");
    await onPlan("删除");
    await onPlan("保留");
    assert.equal((await api("bot-config/routine-monitors")).body.items[0].enabled,false);
    await onPlan("删除");
    await onPlan("确认删除");
    await weekly.waitFor({state:"detached"});
    assert.equal((await api("bot-config/routine-monitors")).body.items.length,0);
    await page.getByText("还没有监控",{exact:true}).waitFor();
    assert.deepEqual(ctx.pageErrors,[]);
    console.log("PASS weekly routine projection, deep link, pause and removal");
    return;
  }
  if (mode==="--clarify") {
    await step("每天给我一份开源数据库新闻，要有出处，时间你先问我。","clarifying");
    await verify([]);
    const first=await step("早上九点","work");
    await verify([[first,"DONE","09:00"]]);
    await step("我还想每天看最近的航天新闻，也要带来源。另订一份，你问我几点。","clarifying");
    await verify([[first,"DONE","09:00"]]);
    const second=await step("早上九点","work");
    assert.notEqual(first,second);
    await verify([[first,"DONE","09:00"],[second,"DONE","09:00"]]);
    await step("取消航天这一个","cancel",second);
    await verify([[first,"DONE","09:00"],[second,"CANCELLED","09:00"]]);
    await step("也取消数据库新闻","cancel",first);
    await verify([[first,"CANCELLED","09:00"],[second,"CANCELLED","09:00"]]);
  } else if (mode==="--reminder") {
    const due=Math.ceil((Date.now()+70000)/60000)*60000;
    const at=clock(due);
    const id=await step("每天北京时间 "+at+" 提醒我起来走走。","work");
    await verify([[id,"DONE",at]]);
    const content=original.get(id);
    assert.ok(content.reminder && !content.query);
    await page.goto(ctx.url+"/#settings/mine/routines");
    const link=page.locator('a[href="#monitors/rules/'+id+'"]');
    await link.waitFor();
    assert.ok((await link.innerText()).includes(at));
    await link.click();
    await page.locator(".daily-watch").getByText("每天 "+at+"（北京时间）").waitFor();
    await page.goto(ctx.url+"/#chat/main");
    const receipt=await until("reminder in original conversation",async()=>(await sql(
      "SELECT id,body,created_at FROM monitor_reminders WHERE task_id=$1 AND dedupe_key LIKE 'digest:brief:%'",[id]))[0],
      {timeout:160000,every:500});
    assert.ok(Date.parse(receipt.created_at)>=due);
    assert.equal(receipt.body,content.reminder);
    await page.reload();
    const item=page.locator('#chat-feed [data-reminder="'+receipt.id+'"]');
    await item.waitFor();
    assert.ok((await item.innerText()).includes(content.reminder));
    assert.equal((await sql("SELECT id FROM audit_log WHERE action='brief.model'")).length,0);
    console.log("PASS timed text",at);
    await step("往后挪一刻钟","reschedule",id);
    const moved=clock(due+15*60000);
    await verify([[id,"DONE",moved]]);
    await step("暂时不用提醒了，保留安排","pause",id);
    await verify([[id,"PAUSED",moved]]);
    await step("继续刚才那个提醒","resume",id);
    await verify([[id,"DONE",moved]]);
    await step("以后都不用了，取消这个提醒","cancel",id);
    await verify([[id,"CANCELLED",moved]]);
    assert.equal((await sql("SELECT id FROM monitor_reminders WHERE task_id=$1 AND dedupe_key LIKE 'digest:brief:%'",[id])).length,1);
  } else {
    const a=await step(["每天早上七点给我一份开源数据库新闻简报","等等，改成每天上午九点半吧，前面的七点不要了"],"work");
    await verify([[a,"DONE","09:30"]]);
    const b=await step("再加一份每天九点半的航天新闻，也要来源","work");
    await verify([[a,"DONE","09:30"],[b,"DONE","09:30"]]);
    await step(["把数据库的换到下午三点","不对，还是傍晚六点二十吧"],"reschedule",a);
    const kept=[a,"DONE","18:20"];
    await verify([kept,[b,"DONE","09:30"]]);
    await step("只停一下航天的，先别删","pause",b);
    await verify([kept,[b,"PAUSED","09:30"]]);
    await step("刚才暂停的改到上午十点，先别启动","reschedule",b);
    await verify([kept,[b,"PAUSED","10:00"]]);
    await step("恢复航天那份","resume",b);
    await verify([kept,[b,"DONE","10:00"]]);
    await step("我只想保留数据库的，把另一份取消掉","cancel",b);
    await verify([kept,[b,"CANCELLED","10:00"]]);
    await step("剩下的那份也取消","cancel",a);
    await verify([[a,"CANCELLED","18:20"],[b,"CANCELLED","10:00"]]);
  }
  assert.deepEqual(ctx.pageErrors,[]);
  console.log("PASS daily controls",mode);
}
