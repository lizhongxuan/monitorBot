// Opt-in real conversation. Only synthetic text and fixtures in a disposable stack.
// Run after npm run build with OMB_SOURCE, FLYA_MODEL and DEEPSEEK_API_KEY as in flywheel-e2e.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { withStack, until } from "../tests/monitor/flywheel-e2e/stack.mjs";
import { say, routed } from "../tests/monitor/flywheel-e2e/scenarios.mjs";
import { runPatrol, notifyFault } from "../server/monitor/patrol.ts";
import { MonitorDatabase } from "../server/monitor/store/database.ts";
import { seedWatch, watchFixture } from "./incident-fixture.mjs";

const dir=process.argv[2];
assert(dir,"Pass a new local evidence directory");
await withStack(dir, async ctx=>{
  ctx.log=async ()=>{};
  const status=await until("assistant",async()=> (await ctx.api("chats/assistant-status")).body);
  if (!status.mainBot) assert((await ctx.api("chats/bots/main",{instanceId:"openaiCompat",model:ctx.omb.model})).status<300);
  await ctx.page.reload();
  await ctx.page.getByLabel(/给 .+ 发消息/).waitFor({timeout:60_000});
  await ctx.page.getByRole("button",{name:"展开详情栏"}).click();
  await ctx.page.reload();
  await ctx.page.getByRole("button",{name:"收起详情栏"}).click();
  const chat=await until("main chat",async()=> (await ctx.sql(`SELECT id,organization_id AS "organizationId",
    project_id AS "projectId",user_id AS "userId" FROM monitor_chats WHERE kind='main'`))[0]);
  const database=new MonitorDatabase(new Pool({connectionString:ctx.db.appUrl}));

  const scope=chat, repo="example/project", page=ctx.page, url=ctx.url, config={sessionSecret:randomUUID()};
  page.setDefaultTimeout(20000);
  try{
    await seedWatch(database,scope,repo);
    // Use the scheduled GitHub watch if present, or review both independent
    // configurations on versions with separate rule and collector controls.
    const rules=(await ctx.api("rules")).body.items;
    const watch=rules.find(r=>r.watch?.repo===repo);
    let collector;
    if (watch) {
      for (const action of ["confirmRule","start"]) {
        const rule=(await ctx.api("rules")).body.items.find(i=>i.id===watch.id);
        const result=await ctx.api("rules/"+rule.id+"/watch",{requestId:randomUUID(),action,revision:rule.watch.revision});
        assert(result.status<300,result.status+" "+result.body?.message);
      }
    } else {
      for(const kind of ["collectors","rules"]) {
        const items=(await ctx.api(kind)).body.items;
        const item=items.find(i=>i.versions.some(v=>v.definition?.origin==="github-head"));
        assert(item,kind);
        if (kind==="collectors") collector=item.id;
        const path=kind+"/"+item.id;
        assert.equal((await ctx.api(path+"/versions/1/reviews",{requestId:randomUUID(),expectedVersion:1,decision:"approve"})).status,200);
        assert.equal((await ctx.api(path+"/actions",{requestId:randomUUID(),expectedVersion:1,action:"activate"})).status,200);
      }
    }
    const {api,poll,evaluate,deliver}=await watchFixture({database,scope,repo,config,page,url,collector});
    assert.equal((await poll("a".repeat(40),true)).status,"DONE");
    const baseline=await evaluate();
    assert(!(await api("events")).items.some(item=>item.id===baseline));
    const first=await api("events/"+baseline);
    assert.deepEqual(first.event.github,{repo,sha:"a".repeat(40),previous:null,baseline:true});
    assert.equal(first.ticket,null);

    await poll("b".repeat(40));
    const change=await evaluate();
    await deliver();
    // A poll failure is a monitor fault, independent of the commit change.
    assert.equal((await poll(null,false,429)).status,"UNKNOWN");
    const patrol=await runPatrol(database,scope);
    assert.equal(patrol.opened.length,1);
    assert.deepEqual(patrol.fixTasks,[]);
    await deliver(0);
    const gaps=async()=> (await api("rules")).items.find(r=>r.watch?.repo===repo).gaps;
    const [gap]=await gaps();
    assert.equal(gap.recoveredAt,null);
    const fault={id:gap.eventId};
    assert(!(await api("events")).items.some(item=>item.id===fault.id));
    const open=(await api("events/"+fault.id)).event;
    assert.match(open.fault.reason,/GitHub 限制/);
    assert(open.fault.failedAt && open.fault.trustedAt && !open.fault.recoveredAt && !open.github);
    assert.equal((await poll("b".repeat(40))).status,"DONE");
    assert.deepEqual((await runPatrol(database,scope)).recovered,patrol.opened);
    await deliver(0);
    // Older installations already have notification records for these transitions.
    for (const kind of ["ALERT","RECOVERY"]) {
      await database.transaction(scope,tx=>notifyFault(tx,patrol.opened[0],kind,{
        summary:"旧版读取状态",notificationKind:kind,reason:"检查记录"}));
      await deliver();
    }
    const reminders=(await api("reminders")).items.filter(item=>item.eventId===fault.id);
    assert.deepEqual(reminders,[]);
    assert.equal((await gaps()).length,1);
    assert((await gaps())[0].recoveredAt);
    const recovered=(await api("events/"+fault.id)).event;
    assert(recovered.fault.recoveredAt && recovered.fault.missing);
    assert.equal(recovered.fault.reason,open.fault.reason);
    const tasks=async()=> (await ctx.sql("select count(*)::int as n from monitor_tasks"))[0].n;
    assert.equal(await tasks(),0);
    await page.reload();
    for (const [id,question] of [[baseline,"这异常是什么意思？"],[change,"这次发生了什么，需要我做什么？"],[fault.id,"为什么读取失败？现在恢复了吗？"]]) {
      if (id===baseline) await page.goto(url+"/#desk/events/"+id);
      else if (id===fault.id) {
        assert.equal(await page.locator('.mb-chat-notice a[href="#desk/events/'+id+'"]').count(),0);
        await page.goto(url+"/#monitors/rules");
        const card=page.getByRole("article",{name:repo,exact:true});
        await card.getByText("检查记录",{exact:true}).click();
        const history=card.locator(".watch-gaps");
        assert.match(await history.innerText(),/已恢复，期间的变化无法确认/);
        await history.locator('a[href="#desk/events/'+id+'"]').click();
      }
      else {
        const alert=page.locator('.mb-chat-notice a[href="#desk/events/'+id+'"]');
        await alert.waitFor();
        assert.equal(await alert.count(),1);
        assert.doesNotMatch(await alert.innerText(),/确认风险|github_default_head|snap-/);
        await alert.click();
      }
      const incident=page.locator(".incident");
      const proof=id===fault.id ? incident.getByLabel("监控中断记录") : incident.getByRole("link").first();
      await proof.waitFor();
      if (id===fault.id) {
        assert.match(await proof.innerText(),/GitHub 限制.*监控已恢复.*无法确认/);
        assert.doesNotMatch(await incident.innerText(),/暂无可见证据|判不了|SOURCE_NOT_READY/);
        await incident.getByText("查看处理过程").click();
        assert.doesNotMatch(await incident.innerText(),/原始证据/);
      }
      if (id===change) {
        assert.equal(await incident.getByRole("link",{name:/对比变化/}).getAttribute("href"),
          "https://github.com/"+repo+"/compare/"+"a".repeat(40)+"..."+"b".repeat(40));
      }
      await incident.getByRole("button",{name:"引用到对话"}).click();
      await page.locator(".composer-choice.event-quote").waitFor();
      const turn=await say(ctx,question);
      const result=await routed(ctx,turn);
      console.log(result);
      const [record]=await ctx.sql("select quoted_event_id,answer,native_run is null as isolated from monitor_chat_turns where id=$1",[turn.id]);
      assert.equal(record.quoted_event_id,id);
      assert.equal(result.action,"answer");
      assert(record.isolated);
      assert(record.answer && !/task_progress|snap-|github_default_head|已自动拒绝|RISK|PASS/.test(record.answer));
      await page.locator(".mb-mine .event-quote-link").last().waitFor();
      await page.locator(".mb-reply").filter({hasText:record.answer.slice(0,4)}).last().waitFor();
      await page.reload();
      await page.locator(".mb-mine .event-quote-link").last().click();
      await proof.waitFor();
      await page.getByRole("button",{name:"关闭详情"}).click();
    }
    assert.equal(await tasks(),0);
    // A branch request registers the actual condition and leaves the live watch intact.
    const request=await say(ctx,"请把 example/project 的提交监控改为只盯 release 分支。");
    const route=await routed(ctx,request);
    const [registered]=await ctx.sql("SELECT description FROM monitor_requests WHERE description LIKE '%release%'");
    assert(registered?.description.includes("example/project"),JSON.stringify(route));
    const tasksCreated=await ctx.sql(`SELECT status,native_run->>'mainTurn' AS origin,native_run->'steps'->0->>'label' AS step
      FROM monitor_tasks`);
    assert.deepEqual(tasksCreated,[{status:"DONE",origin:request.id,step:"登记监控需求"}]);
    assert.equal((await api("rules")).items.filter(r=>r.watch?.repo===repo && r.watch.active).length,1);
    assert.deepEqual(ctx.pageErrors,[]);
    console.log("PASS: baseline, commit change, recovered read failure and branch request in real MonitorBot, OpenMausBot and model");
  } finally {await database.close();}
},{routingOnly:true});
