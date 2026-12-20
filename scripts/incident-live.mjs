// Disposable stack. Defaults to a fixture. LIVE_GITHUB_REPOSITORY=owner/name
// tests a real public branch (LIVE_GITHUB_BRANCH, default release). Its HEAD
// and first parent must be available locally. No pushes or external alerts.
// LIVE_GITHUB_ADD_BRANCH also creates an independent second named watch.
// Run after npm run build with OMB_SOURCE, FLYA_MODEL and DEEPSEEK_API_KEY as in flywheel-e2e.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { probeBranch } from "../server/monitor/github-watch.ts";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { withStack, until } from "../tests/monitor/flywheel-e2e/stack.mjs";
import { say, routed } from "../tests/monitor/flywheel-e2e/scenarios.mjs";
import { runPatrol, notifyFault } from "../server/monitor/patrol.ts";
import { MonitorDatabase } from "../server/monitor/store/database.ts";
import { seedWatch, watchFixture } from "./incident-fixture.mjs";

// LIVE_GITHUB_DAILY=1 exercises a near-future wall-clock delivery with the worker running.
const scheduled=process.env.LIVE_GITHUB_DAILY==="1";
async function verifyDigest(ctx,repo,branch,head) {
  const {page}=ctx;
  const tasks=async()=> (await ctx.sql("SELECT count(*)::int n FROM monitor_tasks"))[0].n;
  const at=scheduled ? new Date(Date.now()+8*3600_000+140_000).toISOString().slice(11,16) : "09:00";
  const beforeDigest=await tasks();
  const brief=await say(ctx,"你每天"+(scheduled ? at : "早上")+"帮我整理 "+repo+" "+branch+"分支的功能优化，给我写一个简报");
  console.log("digest",await routed(ctx,brief));
  const [proposal]=await ctx.sql("SELECT refs FROM monitor_chat_turns WHERE id=$1",[brief.id]);
  const ref=proposal.refs[0];
  assert.equal(ref?.kind,"digest");
  assert.equal(ref.branch,branch);
  assert.equal(ref.at,at);
  assert.equal(await tasks(),beforeDigest);
  const start=page.getByRole("button",{name:"开启每日简报"});
  const response=page.waitForResponse(r=>r.url().endsWith("/github-digests/"+ref.id),{timeout:65_000});
  await start.click();
  const firstRead=await response;
  assert.equal(firstRead.status(),200,await firstRead.text());
  const {taskId}=await firstRead.json();
  await page.locator(".github-edition").waitFor();
  const replay=await ctx.api("github-digests/"+ref.id,{});
  assert.equal(replay.body.taskId,taskId);
  await page.reload();
  await page.locator(".github-edition").waitFor();
  assert.equal(await start.count(),0);
  assert.equal(await page.locator(".github-edition").count(),1);
  const [job]=await ctx.sql(`SELECT watch_state AS state,(SELECT count(*)::int FROM monitor_reminders WHERE task_id=$1) AS sent
    FROM monitor_tasks WHERE id=$1`,[taskId]);
  assert.equal(job.state.digest.sha,head);
  assert.equal(job.sent,1);
  assert.equal(await tasks(),beforeDigest+1);
  assert.equal((await ctx.sql("SELECT id FROM monitor_tool_calls WHERE tool='data_query'")).length,0);
  console.log("digest: one edition, next",job.state.nextAt,job.state.digest.sha);
  await page.screenshot({path:dir+"/digest.png"});
  const edition=page.locator(".github-edition").first();
  const detail=edition.locator("summary");
  if(await detail.count()) {
    console.log("brief",await edition.innerText());
    assert(!(await edition.innerText()).includes("未生成摘要"));
    await detail.click();
    assert((await edition.locator("ol li").count())>0);
    assert((await edition.locator("ul li").count())>0);
    await detail.click();
  }
  if(scheduled) {
    assert.equal(new Date(Date.parse(job.state.nextAt)+8*3600_000).toISOString().slice(11,16),at);
    await page.locator(".github-edition").nth(1).waitFor({timeout:170_000});
    const editions=await ctx.sql("SELECT title,body FROM monitor_reminders WHERE task_id=$1 ORDER BY created_at",[taskId]);
    assert.equal(editions.length,2);
    assert(editions[1].body.includes("没有新提交") || editions[1].body.includes("条提交"));
    assert.equal(await page.locator(".github-edition").count(),2);
    console.log("PASS: clock delivery",at,editions[1].body.slice(0,50));
  }
}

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

  const live=process.env.LIVE_GITHUB_REPOSITORY, branch=process.env.LIVE_GITHUB_BRANCH || "release";
  const scope=chat, repo=live || "example/project", page=ctx.page, url=ctx.url, config={sessionSecret:randomUUID()};
  page.setDefaultTimeout(20000);
  try{
    if(scheduled) {
      assert(live);
      const {trial}=await probeBranch(repo,branch);
      assert(trial.ok,trial.reason);
      await verifyDigest(ctx,repo,branch,trial.sample[0].sha);
      assert.deepEqual(ctx.pageErrors,[]);
      return;
    }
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
    const request=await say(ctx,"请把 "+repo+" 的提交监控改为只盯 "+branch+" 分支。");
    const route=await routed(ctx,request);
    const [record]=await ctx.sql("SELECT answer,refs FROM monitor_chat_turns WHERE id=$1",[request.id]);
    console.log("branch plan",route,record);
    assert.equal(record.refs[0]?.kind,"branch");
    assert.equal(record.refs[0].branch,branch);
    assert.equal(await tasks(),0);
    const current=async()=> (await api("rules")).items.find(r=>r.id===watch.id).watch;
    assert.equal((await current()).branch,null);
    const confirm=page.getByRole("button",{name:"确认切换到 "+branch});
    await confirm.waitFor();
    if (live) {
      const {trial}=await probeBranch(repo,branch);
      assert(trial.ok,trial.reason);
      const head=trial.sample[0].sha;
      // Replay a real parent in this isolated database only. The next poll
      // and verification poll read GitHub through the unmodified worker.
      const parent=execFileSync("git",["rev-parse","--verify",head+"^1"],{encoding:"utf8"}).trim();
      const post=page.waitForResponse(res=>res.url().endsWith("/watch") && res.request().method()==="POST");
      await confirm.click();
      const response=await post;
      console.log("switch",response.status(),await response.text());
      assert.equal(response.status(),200);
      await page.reload();
      await page.getByText("已切换到 "+branch+" 分支",{exact:false}).first().waitFor();
      const switched=await current();
      assert(switched.active && switched.branch===branch && switched.sha===null && switched.collectorId===watch.watch.collectorId);
      assert.equal((await poll(parent,true,200,branch)).status,"DONE");
      const initial=await evaluate();
      assert.deepEqual((await api("events/"+initial)).event.github,{repo,branch,sha:parent,previous:null,baseline:true});
      await deliver(0);
      const actual=await poll();
      console.log("real poll",actual);
      assert.equal(actual.status,"DONE");
      const changed=await evaluate();
      await deliver();
      const receipt=await api("events/"+changed);
      assert.equal(receipt.notifications[0].status,"DELIVERED");
      assert.deepEqual(receipt.event.github,{repo,branch,sha:head,previous:parent,baseline:false});
      assert(receipt.event.title.includes(branch),receipt.event.title);
      assert.equal((await poll()).status,"DONE");
      await deliver(0);
      assert.equal((await current()).sha,head);
      await page.reload();
      const alert=page.locator('.mb-chat-notice a[href="#desk/events/'+changed+'"]');
      await alert.waitFor();
      assert.equal(await alert.count(),1);
      console.log("alert",await alert.innerText(),parent,head);
      assert((await alert.innerText()).includes(branch));
      await alert.click();
      const link=page.locator(".incident").getByRole("link",{name:/对比变化/});
      assert.equal(await link.getAttribute("href"),"https://github.com/"+repo+"/compare/"+parent+"..."+head);
      assert.equal((await api("events/"+change)).event.github.branch,undefined);
      assert.equal((await api("rules")).items.filter(r=>r.watch?.repo===repo).length,1);
      const add=process.env.LIVE_GITHUB_ADD_BRANCH;
      if (add) {
        const close=page.getByRole("button",{name:"关闭详情"});
        if (await close.isVisible()) await close.click();
        else await page.goto(url+"/#chat/main");
        await alert.waitFor();
        await page.getByLabel(/给 .+ 发消息/).waitFor();
        const create=await say(ctx,"保留原来的监控，另外新建一条 GitHub "+repo+" 的 "+add+" 分支提交监控，最新提交变化时在应用内提醒我。");
        const creation=await routed(ctx,create);
        console.log("second branch",creation);
        const install=(await api("setting-asks")).items.find(a=>a.kind==="plugin.install" && a.status==="OPEN");
        assert(install,JSON.stringify(creation));
        const consent=await ctx.api("setting-asks/"+install.id+"/answer",{yes:true});
        assert.equal(consent.status,200,JSON.stringify(consent.body));
        const second=async()=> (await api("rules")).items.find(r=>r.watch?.repo===repo && r.watch.branch===add);
        for (const action of ["confirmRule","start"]) {
          const item=await second();
          assert(item && item.id!==watch.id);
          const result=await ctx.api("rules/"+item.id+"/watch",{requestId:randomUUID(),action,revision:item.watch.revision});
          assert.equal(result.status,200);
        }
        const secondWatch=await second();
        const other=await watchFixture({database,scope,repo,config,page,url,collector:secondWatch.watch.collectorId});
        assert.equal((await other.poll(undefined,true)).status,"DONE");
        const secondBaseline=await other.evaluate();
        await other.deliver(0);
        const otherHead=(await probeBranch(repo,add)).trial.sample[0].sha;
        assert.deepEqual((await api("events/"+secondBaseline)).event.github,{repo,branch:add,sha:otherHead,previous:null,baseline:true});
        assert.equal((await second()).watch.sha,otherHead);
        const duplicate=await ctx.api("rules/"+watch.id+"/watch",{requestId:randomUUID(),action:"switchBranch",revision:(await current()).revision,branch:add});
        assert.equal(duplicate.status,409);
        assert.equal((await current()).sha,head);
        assert.equal((await current()).branch,branch);
        assert.deepEqual((await api("events/"+changed)).event.github,receipt.event.github);
        console.log("other branch first check",otherHead,"duplicate switch",duplicate.status);
        await verifyDigest(ctx,repo,branch,head);
        assert.equal((await current()).branch,branch);
      }
    }
    assert.deepEqual(ctx.pageErrors,[]);
    console.log("PASS: baseline, commit change, recovered read failure and branch request in real MonitorBot, OpenMausBot and model");
  } finally {await database.close();}
},{routingOnly:!scheduled});
