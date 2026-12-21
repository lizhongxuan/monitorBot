// OMB_SOURCE=/path/to/OpenMausBot node --env-file=.env scripts/assistant-digest-live.mjs
// Disposable local service + browser + real OpenMausBot and model. Intercept ONLY
// public GitHub reads in this test server and worker. No production DB or remote polls.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { withStack, until } from "../tests/monitor/flywheel-e2e/stack.mjs";
import { say, routed } from "../tests/monitor/flywheel-e2e/scenarios.mjs";

const out=resolve("tmp/assistant-digest-"+Date.now());
console.log(out);
await mkdir(out,{recursive:true});
const fixture=resolve(out,"restricted.mjs");
const sha="a".repeat(40);
const line=sha+" refs/heads/release\n";
const refs="001e# service=git-upload-pack\n0000"+(line.length+4).toString(16).padStart(4,"0")+line+"0000";
await writeFile(fixture,`
  import { usePluginFetch } from "${new URL("../server/monitor/my-settings.ts",import.meta.url).href}";
  usePluginFetch(async (url,init)=>{
    if (init.headers.authorization || init.redirect!=="error") throw new Error("unexpected request");
    if (url==="https://github.com/demo/clock.git/info/refs?service=git-upload-pack")
      return {status:200,text:async()=>${JSON.stringify(refs)}};
    if (url==="https://api.github.com/repos/demo/clock/commits?sha=${sha}&per_page=100")
      return {status:429,text:async()=>""};
    throw new Error("unexpected source");
  });
  // The next scheduled read succeeds, on the *same* head. Only test data
  // is sent to the isolated summary model.
  const realFetch=globalThis.fetch;
  globalThis.fetch=async(input,init)=>{
    const url=String(input?.url ?? input);
    if (url==="https://github.com/demo/clock.git/info/refs?service=git-upload-pack")
      return new Response(${JSON.stringify(refs)});
    if (url==="https://api.github.com/repos/demo/clock/commits?sha=${sha}&per_page=100")
      return Response.json([{sha:"${sha}",commit:{message:"手机端支持导出提醒清单",committer:{date:new Date(Date.now()-3600000).toISOString()}}}]);
    if (url.startsWith("https://")) throw new Error("unexpected external request");
    return realFetch(input,init);
  };
`);
await withStack(out,async ctx=>{
  const {page,api,sql}=ctx;
  ctx.log=()=>{};
  await until("assistant",async()=>(await api("chats/assistant-status")).status===200);
  const bot=await api("chats/bots/main",{instanceId:"openaiCompat",model:ctx.omb.model});
  assert.ok(bot.status>=200 && bot.status<300);
  await page.reload();
  await page.getByLabel(/给 .+ 发消息/).waitFor({timeout:60000});
  const turn=await say(ctx,"请每天早上9点把 GitHub 仓库 demo/clock 的 release 分支提交简报发到这里。");
  const plan=await routed(ctx,turn);
  assert.equal(plan.action,"work",plan.answer);
  const [proposal]=await sql("SELECT refs FROM monitor_chat_turns WHERE id=$1",[turn.id]);
  const ref=proposal.refs[0];
  assert.equal(ref.kind,"digest");
  assert.equal(ref.at,"09:00");
  const tasks=async()=>sql("SELECT id,watch_state AS state FROM monitor_tasks");
  const card=page.locator(".digest-proposal");
  const button=name=>card.getByRole("button",{name,exact:true});
  const start=button("开启每日简报");
  const accept=button("用分支记录开启");
  await start.waitFor();
  const style=await start.evaluate(el=>{
    const s=getComputedStyle(el);
    return {height:el.clientHeight,pad:parseFloat(s.paddingLeft),fg:s.color,bg:s.backgroundColor};
  });
  assert.ok(style.height>=36 && style.pad>=12 && style.fg!==style.bg && style.bg!=="rgba(0, 0, 0, 0)",JSON.stringify(style));
  await start.screenshot({path:out+"/button.png"});
  await start.click();
  await accept.waitFor();
  assert.equal((await tasks()).length,0);
  assert.match(await card.innerText(),/简报任务还没创建/);
  await card.screenshot({path:out+"/choice.png"});
  await page.reload();
  await accept.waitFor();
  const why=await routed(ctx,await say(ctx,"为什么没建任务？现在还能怎么做？"));
  console.log("reason",why.action,why.answer);
  assert.equal(why.action,"answer");
  assert.match(why.answer,/限制|受限|限流/);
  assert.match(why.answer,/分支记录|提交编号|提交号|提交 ID|提交哈希/);
  assert.equal((await tasks()).length,0);
  await page.setViewportSize({width:375,height:780});
  await page.emulateMedia({colorScheme:"dark",reducedMotion:"reduce"});
  await accept.scrollIntoViewIfNeeded();
  assert.ok(await card.evaluate(el=>el.scrollWidth<=el.clientWidth+1 && el.getBoundingClientRect().right<=innerWidth));
  await card.screenshot({path:out+"/narrow.png"});
  await button("暂不开启").click();
  await button("重新读取并开启").waitFor();
  await page.reload();
  await button("重新读取并开启").waitFor();
  assert.equal((await tasks()).length,0);
  await button("重新读取并开启").click();
  await accept.click();
  await page.locator(".github-edition").waitFor();
  const all=await tasks();
  assert.equal(all.length,1);
  assert.equal(all[0].state.digest.sha,undefined);
  assert.equal(all[0].state.digest.at,"09:00");
  assert.equal((await api("github-digests/"+ref.id,{first:"snapshot"})).body.taskId,all[0].id);
  await page.reload();
  await page.locator(".github-edition").waitFor();
  assert.equal(await page.locator(".github-edition").count(),1);
  assert.match(await page.locator(".github-edition").innerText(),/aaaaaaaaaa/);
  assert.equal((await tasks()).length,1);
  assert.equal((await sql("SELECT id FROM jobs WHERE aggregate_id=$1 AND kind='task.watch' AND status='QUEUED'",[all[0].id])).length,1);
  await page.locator(".github-edition").getByRole("link",{name:"查看监控",exact:true}).click();
  await page.waitForURL("**/#monitors/rules/"+all[0].id);
  await page.locator(".daily-watch").getByText("每天 09:00（北京时间）").waitFor();
  // Advance only the disposable database's due times, then run the actual worker.
  await sql(`UPDATE monitor_tasks SET watch_state=jsonb_set(watch_state,'{nextAt}',to_jsonb(now()-interval '1 minute')) WHERE id=$1`,[all[0].id]);
  await sql("UPDATE jobs SET available_at=now() WHERE aggregate_id=$1 AND kind='task.watch' AND status='QUEUED'",[all[0].id]);
  await ctx.restartWorker();
  const editions=await until("scheduled delivery",async()=>{
    const rows=await sql("SELECT body FROM monitor_reminders WHERE task_id=$1 ORDER BY created_at",[all[0].id]);
    return rows.length===2 && rows;
  },{timeout:90000});
  assert.match(editions[1].body,/手机端支持导出提醒清单/);
  assert.doesNotMatch(editions[1].body,/未生成摘要/);
  assert.equal((await tasks())[0].state.digest.sha,sha);
  assert.equal((await sql("SELECT id FROM jobs WHERE aggregate_id=$1 AND kind='task.watch' AND status='QUEUED'",[all[0].id])).length,1);
  await page.goto(ctx.url+"/#chat/main");
  await page.locator(".github-edition").nth(1).waitFor();
  assert.equal(await page.locator(".github-edition").count(),2);
  assert.deepEqual(ctx.pageErrors,[]);
  console.log("PASS",ctx.omb.model,style,all[0].state.nextAt);
},{routingOnly:true,model:"deepseek-flash",env:{NODE_OPTIONS:"--import="+pathToFileURL(fixture).href}});
