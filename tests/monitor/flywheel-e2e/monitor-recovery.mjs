// Isolated legacy failure. Real main Bot, browser and public GitHub reads.
// The local confirmation applies to the disposable test profile only.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { withStack, until } from "./stack.mjs";
import { say, routed } from "./scenarios.mjs";
import { Pool } from "pg";
import { MonitorDatabase } from "../../../server/monitor/store/index.ts";
import { acceptTask } from "../../../server/monitor/tasks.ts";
import { conversationTasks } from "../../../server/routes/monitor/assistant-actions.ts";
import { recordSources } from "../../../server/monitor/provenance.ts";

assert(process.argv[2], "Supply a private test output directory");
const out = resolve(process.argv[2]);
await mkdir(join(out,"shots"), {recursive:true});
await withStack(out, async ctx => {
  const { page }=ctx;
  ctx.log=console.log;
  const status=await until("assistant status",async()=>{
    const r=await ctx.api("chats/assistant-status");
    return r.status===200 && r.body;
  });
  if (!status.mainBot) assert.equal((await ctx.api("chats/bots/main",
    {instanceId:"openaiCompat",model:ctx.omb.model})).status,200);
  const repo="lizhongxuan/monitorBot";
  const original=`你每天早上帮我整理 ${repo} release 分支的功能优化，给我写一个简报`;
  const [main]=await ctx.sql(`SELECT organization_id AS "organizationId",project_id AS "projectId",user_id AS "userId",id
    FROM monitor_chats WHERE kind='main' LIMIT 1`);
  const {id:chat,...scope}=main;
  const db=new MonitorDatabase(new Pool({ connectionString:ctx.db.appUrl }));
  try {
    await db.transaction(scope,async tx=>{
      const {task:{id}}=await acceptTask(tx,{requestId:crypto.randomUUID(),sessionId:chat,message:original,kind:"monitor",everyMinutes:1440},null);
      const turn=crypto.randomUUID();
      await tx.query(`UPDATE monitor_tasks SET status='FAILED',title='release 分支变更提醒',summary='用量耗尽' WHERE id=$1`,[id]);
      await tx.query(`INSERT INTO monitor_chat_turns(organization_id,project_id,user_id,id,chat_id,request_id,request_digest,message,status,answer)
        SELECT organization_id,project_id,user_id,$2,parent_chat_id,$3,'test',$4,'READY','已交办' FROM monitor_tasks WHERE id=$1`,
        [id,turn,crypto.randomUUID(),original]);
      await recordSources(tx,id,1,[{kind:"chat_turn",id:turn,speaker:"user",role:"requirement",body:original},
        {kind:"sub_bot_question",id:crypto.randomUUID(),speaker:"unknown",role:"context",body:"改为只在有变化时通知吗？"}]);
      // Force recovery from verified task sources, outside recent message history.
      await tx.query(`INSERT INTO monitor_chat_turns(organization_id,project_id,user_id,id,chat_id,request_id,request_digest,message,status,answer)
        SELECT organization_id,project_id,user_id,gen_random_uuid(),parent_chat_id,gen_random_uuid()::text,'test','测试消息 '||n,'READY','收到'
        FROM monitor_tasks CROSS JOIN generate_series(1,24) n WHERE id=$1`,[id]);
    });
    const snapshot=await db.transaction(scope,tx=>conversationTasks(tx,chat));
    assert.deepEqual(snapshot.失败监控原话?.[0]?.要求,[original]);
  } finally {await db.close();}
  await page.reload();
  await page.getByLabel(/给 .+ 发消息/).waitFor({timeout:60_000});
  const turn=await say(ctx,"之前没做成的那个简报，按我最初说的接着做吧。");
  const route=await routed(ctx,turn);
  console.log(route.answer);
  const [proposal]=await ctx.sql("SELECT refs FROM monitor_chat_turns WHERE id=$1",[turn.id]);
  if (!proposal.refs.length) console.log(JSON.stringify(await ctx.sql("select routing->'planner' from monitor_chat_turns where id=$1",[turn.id])));
  assert.deepEqual(proposal.refs.map(({kind,title,branch,at})=>[kind,title,branch,at]),[["digest",repo,"release","09:00"]]);
  const button=page.getByRole("button",{name:"开启每日简报",exact:true});
  await button.waitFor();
  const pending=await say(ctx,original);
  const pendingRoute=await routed(ctx,pending);
  console.log(pendingRoute.action,pendingRoute.answer);
  const offers=await ctx.sql(`SELECT refs FROM monitor_chat_turns WHERE refs @> '[{"kind":"digest"}]'::jsonb`);
  assert.deepEqual(offers,[proposal]);
  await page.reload();
  await button.waitFor();
  const start=page.waitForResponse(r=>r.url().includes("/github-digests/"),{timeout:90_000});
  await button.click();
  const result=await start;
  if (!result.ok()) console.log(await result.text());
  assert.equal(result.status(),200);
  const {taskId}=await result.json();
  await page.locator(".github-edition").first().waitFor({timeout:30_000});
  const repeated=await say(ctx,original);
  const duplicate=await routed(ctx,repeated);
  console.log(duplicate.action,duplicate.answer);
  if (!["same","work","answer","progress"].includes(duplicate.action))
    console.log(JSON.stringify(await ctx.sql("select routing->'planner' from monitor_chat_turns where id=$1",[repeated.id])));
  assert.ok(["same","work","answer","progress"].includes(duplicate.action));
  assert.equal((await ctx.sql("SELECT id FROM monitor_chat_turns WHERE id=$1 AND refs @> '[{\"kind\":\"digest\"}]'::jsonb",[repeated.id])).length,0);
  const [schedule]=await ctx.sql("SELECT watch_state AS state FROM monitor_tasks WHERE id=$1",[taskId]);
  assert.equal(schedule.state.digest.at,"09:00");
  assert.equal(schedule.state.digest.branch,"release");
  assert.match(schedule.state.digest.sha,/^[a-f0-9]{40}$/i);
  assert.equal(schedule.state.lastOk,true);
  assert.ok(schedule.state.nextAt);
  assert.equal((await ctx.sql("SELECT id FROM monitor_tasks")).length,2);
  assert.equal((await ctx.sql("SELECT id FROM monitor_reminders WHERE task_id=$1",[taskId])).length,1);
  assert.equal((await ctx.sql("SELECT id FROM monitor_confirmations")).length,0);
  assert.equal((await ctx.sql("SELECT id FROM monitor_task_plans")).length,0);
  assert.equal(await button.count(),0);
  // Advance only the due time in this isolated profile. Let the actual
  // worker load its saved cursor, read GitHub and schedule the next run.
  await ctx.sql(`UPDATE monitor_tasks SET watch_state=jsonb_set(watch_state,'{nextAt}',to_jsonb(now()-interval '1 minute'))
    WHERE id=$1`,[taskId]);
  await ctx.sql(`UPDATE jobs SET available_at=now()-interval '1 minute'
    WHERE aggregate_id=$1 AND kind='task.watch' AND status='QUEUED'`,[taskId]);
  await ctx.restartWorker();
  const next=await until("next edition",async()=>{
    const [run]=await ctx.sql("SELECT watch_state AS state FROM monitor_tasks WHERE id=$1",[taskId]);
    return run.state.runs===2 && run.state;
  },{timeout:60_000});
  assert.equal(next.lastOk,true);
  assert.ok(Date.parse(next.nextAt)>Date.now());
  const editions=await ctx.sql("SELECT body FROM monitor_reminders WHERE task_id=$1 ORDER BY created_at",[taskId]);
  assert.equal(editions.length,2);
  if (next.digest.sha===schedule.state.digest.sha) assert.match(editions[1].body,/没有新提交/);
  await page.reload();
  await page.locator(".github-edition").nth(1).waitFor();
  assert.equal(await button.count(),0);
  assert.equal((await ctx.sql("SELECT id FROM monitor_confirmations")).length,0);
  assert.equal((await ctx.sql("SELECT id FROM monitor_task_plans")).length,0);
  assert.deepEqual(ctx.pageErrors,[]);
  console.log("PASS: one schedule, first and scheduled editions, no executor or tool approvals");
},{routingOnly:true});
