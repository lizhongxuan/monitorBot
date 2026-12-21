// A clean personal install, production build, real local DB and stub model runtime.
import { processTaskJob } from "../../server/monitor/task-runner.ts";
import { TASK_JOB_KINDS } from "../../server/monitor/tasks.ts";
import { claimJobs } from "../../server/monitor/store/repositories.ts";
import { openBotSettings } from "./chat-navigation.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { once } from "node:events";
import { Pool } from "pg";
import { createMonitorApp } from "../../server/main.ts";
import { loadConfig } from "../../server/config.ts";
import { issueLaunchToken } from "../../server/monitor/auth.ts";
import { isDisposableTestDatabaseUrl } from "../../server/monitor/test-database.ts";
import { MonitorDatabase, applyMigrations } from "../../server/monitor/store/index.ts";

// Audit P2-11: the app runs as "test" here, and the simulated data source reads the same from the environment.
process.env.NODE_ENV ||= "test";
const databaseUrl=process.env.MONITOR_TEST_DATABASE_URL;
assert(isDisposableTestDatabaseUrl(databaseUrl) && /[_-]test$/i.test(new URL(databaseUrl).pathname));
const {chromium}=createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || "playwright");
const schema="personal_"+randomUUID().replaceAll("-","");
const pool=new Pool({connectionString:databaseUrl,options:"-c search_path="+schema});
const database=new MonitorDatabase(pool);
const bots=new Map(),decisions=[];
const threadId="personal-query";
let messages=[];
const model=createServer(async(req,res)=>{
  const path=req.url.split("?")[0];
  let raw="";
  for await(const block of req)raw+=block;
  const body=JSON.parse(raw||"{}");
  const send=data=>res.end(JSON.stringify(data));
  if(path==="/api/instances")return send({instances:[{instanceId:"kiro",displayName:"Kiro",snapshot:{state:"available",authenticated:true},models:{options:[{id:"default"}]}}]});
  if(path==="/api/bots"){
    const bot={...body.settings,id:body.id,modelSelection:body.modelSelection,tasks:[]};
    bots.set(bot.id,bot);
    return send({bot});
  }
  const bot=bots.get(path.split("/")[3]);
  if(path.endsWith("/tasks")){
    bot.tasks.push({threadId});
    return send({task:{threadId}});
  }
  if(bot && path.endsWith("/messages")){
    const user={role:"user",kind:"text",id:"user",at:10,sendId:body.sendId,text:body.text};
    // turn-decision (31e42a0): the first call is the planner classifying the turn; it returns one JSON Choice, no tools.
    if(/你是主助手|只输出一个 JSON/.test(body.text??"")){
      messages=[user,{role:"bot",kind:"text",id:"choice",requestMessageId:user.id,at:11,turnTerminal:true,turnSucceeded:true,text:'{"action":"lookup"}'}];
      return send({threadId,message:user});
    }
    // Execution: the public lookup reads a page (one permission), then answers.
    const step={role:"bot",kind:"activity",id:"read",at:11,requestMessageId:user.id,
      tool:{name:"Fetch URL",input:JSON.stringify({url:"https://example.org/",mode:"selective",searchPhrase:"AI"})}};
    messages=[user,step,{role:"bot",kind:"options",id:"ask",requestMessageId:user.id,parentId:step.id,at:12,
      card:{requestType:"permission",requestId:"only-once",tool:"tool",subtitle:"Fetch URL"}}];
    return send({threadId,message:user});
  }
  // Tool registry L4: the main Bot's tool scope is narrowed with a PATCH, which the executor keeps.
  if(bot && req.method==="PATCH")Object.assign(bot,body);
  if(bot)return send({bot});
  if(path.endsWith("/job")){
    const open=messages.some(m=>m.kind==="options" && !m.card?.answered);
    return send({threadId,now:1,state:open?"needs-input":"completed",nodes:[]});
  }
  if(path.endsWith("/messages"))return send({messages});
  if(path.endsWith("/respond")){
    decisions.push(body);
    messages[1].tool.ok=true;
    messages[2].card.answered="allow";
    messages.push({role:"bot",kind:"text",id:"result",requestMessageId:"user",at:13,turnTerminal:true,turnSucceeded:true,text:"已查到示例内容"});
    return send({ok:true,outcome:"allowed-once"});
  }
  send({routines:[],runs:[]});
});
let app,browser;
try{
  await pool.query("CREATE SCHEMA "+schema);
  await applyMigrations(pool);
  model.listen(0,"127.0.0.1");
  await once(model,"listening");
  const config=loadConfig({NODE_ENV:"production",DATABASE_URL:databaseUrl,MONITOR_TASKS_BASE_URL:"http://127.0.0.1:"+model.address().port});
  const start=async()=>{
    app=await createMonitorApp({config,database});
    return app.listen({host:"127.0.0.1",port:0});
  };
  let url=await start();
  // P0-1: a script without sec-fetch-site gets no CSRF token; the page's fetch() always sends it.
  assert.equal((await fetch(url+"/api/monitor/session")).status,403);
  const session=await fetch(url+"/api/monitor/session",{headers:{"sec-fetch-site":"same-origin"}});
  assert.equal(session.headers.get("set-cookie"),null);
  const {actor,csrfToken}=await session.json();
  assert.equal(actor.authMode,"local");
  assert.deepEqual(actor.roles,[]);
  assert.equal(actor.displayName,"我");
  const path="/api/monitor/chats";
  // R5 line S: every write needs the cookie of a page that opened a one-time launch link; this script acts as such a page.
  const claim=await fetch(url+"/api/monitor/session/claim",{method:"POST",headers:{"Content-Type":"application/json","x-csrf-token":csrfToken,"sec-fetch-site":"same-origin"},
    body:JSON.stringify({token:issueLaunchToken(app)})});
  assert.equal(claim.status,200);
  const writeHeaders={"Content-Type":"application/json","x-csrf-token":csrfToken,"sec-fetch-site":"same-origin",cookie:claim.headers.get("set-cookie").split(";")[0]};
  // Without that cookie a write is refused even with the CSRF token.
  assert.equal((await fetch(url+path+"/bots",{method:"POST",headers:{...writeHeaders,cookie:""},body:"{}"})).status,403);
  const post=async(route,data)=>{
    const res=await fetch(url+path+route,{method:"POST",headers:writeHeaders,body:JSON.stringify(data)});
    assert.equal(res.status,200,route+" "+(res.ok?"":await res.text()));
    return res.json();
  };
  assert.equal((await fetch(url+path,{headers:{Origin:"https://example.org"}})).status,403);
  assert.equal((await fetch(url+path+"/messages",{method:"POST"})).status,403);
  browser=await chromium.launch({channel:process.env.BROWSER_CHANNEL||"chrome",headless:true});
  const page=await browser.newPage({viewport:{width:1280,height:760}});
  page.setDefaultTimeout(7500);
  const errors=[];
  page.on("pageerror",e=>errors.push(e.message));
  await page.goto(url+"/?launch="+issueLaunchToken(app)+"#chat/main");
  await page.locator(".mb-compose textarea").waitFor();
  assert.doesNotMatch(await page.locator("body").innerText(),/演示角色|登录|超级管理|企业账号|提醒管理员/);
  await page.getByLabel("这台电脑",{exact:true}).click();
  await page.getByText("对话和监控记录保存在本机",{exact:true}).waitFor();
  assert.doesNotMatch(await page.locator(".account-sheet").innerText(),/退出|切换身份|管理员/);
  if(process.env.MONITOR_VISUAL_CHECK)await page.screenshot({path:process.env.MONITOR_VISUAL_CHECK+"/pc-local.png"});
  await page.getByLabel("这台电脑",{exact:true}).click();
  for(const name of ["资料助手","写作助手"])await post("/bots",{name,instanceId:"kiro",model:"default"});
  // The server picks the main Bot (the first one bound); the request cannot name one.
  // The workbench sends to the one main session (POST /sessions/main creates it once).
  const mainSession=await fetch(url+"/api/monitor/sessions/main",{method:"POST",headers:writeHeaders,body:"{}"});
  assert.equal(mainSession.status,200,await mainSession.clone().text());
  const started=await post("/messages",{requestId:randomUUID(),chatId:(await mainSession.json()).id,message:"查一下今天的 AI 新闻"});
  const poll=()=>post("/"+started.id+"/refresh",{});
  // A lookup now runs on the research sub-Bot. This fixture starts only the app, so drive its worker too.
  const worker={organizationId:actor.organizationId,projectId:actor.projectId,userId:"system:monitor-worker"};
  let settled, sawWorking=false;
  for(let i=0;i<120;i++){
    settled=await poll();
    if(settled.lookingUp || settled.status==="WORKING") sawWorking=true;
    if(!settled.lookingUp && settled.status==="READY" && decisions.length) break;
    const [job]=await database.transaction(worker,t=>claimJobs(t,{workerId:"personal-test",limit:1,leaseMs:30_000,kinds:[...TASK_JOB_KINDS]}));
    if(job) await processTaskJob({database,config},worker,job);
    else await new Promise(r=>setTimeout(r,200));
  }
  assert.ok(sawWorking,"the lookup must be in progress before the result appears");
  assert.ok(!settled.lookingUp);
  assert.equal(settled.status,"READY");
  assert.deepEqual(decisions,[{behavior:"allow",requestId:"only-once"}]);
  await app.close();
  url=await start();
  await page.goto(url+"/?launch="+issueLaunchToken(app)+"#chat/main");
  await page.getByText("已查到示例内容",{exact:true}).first().waitFor();
  // The member talks to one main Bot (moni); there is no Bot picker or direct chat.
  assert.equal(await page.locator(".native-picker,.new-thread").count(),0);
  const settings = await openBotSettings(page);
  await settings.locator(".bc-profile").click();
  const editor=page.getByRole("dialog", {name:"编辑主 Bot"});
  await editor.waitFor();
  assert.equal(await settings.getByLabel("主 Bot 名称").inputValue(),"moni");
  await editor.locator(".bot-model-fields").waitFor();
  assert.equal(await editor.getByRole("button",{name:"保存模型"}).count(),0);
  for (const control of await editor.locator(".bot-model-fields select").all())
    assert.ok(await control.locator("option").count()>1);
  assert.doesNotMatch(await settings.innerText(),/新建助手|切换|绑定并使用/);
  await page.keyboard.press("Escape");
  await editor.waitFor({state:"hidden"});
  // One owner-only connector directory. Opening other tool groups never fetches app accounts.
  let connectorReads=0;
  const directory="**/api/monitor/bot-config/connectors";
  await page.route(directory, route=>{
    assert.equal(route.request().method(),"GET");
    connectorReads++;
    return route.fulfill({json:{apps:[
      {slug:"notion",label:"Notion",status:"available",blurb:"查看页面和数据库"},
      {slug:"linear",label:"Linear",status:"available",blurb:"跟进项目进度"},
      ...Array.from({length:9},(_,i)=>({slug:"service-"+i,label:"示例应用"+i,status:"available",blurb:"查看示例内容"})),
      {slug:"sentry",label:"Sentry",status:"connected",accountRef:"fixture-sentry",blurb:"查看错误和告警"},
    ],configured:true,incomplete:false}});
  });
  const mine=page.locator(".mine-page");
  assert.deepEqual(await mine.getByRole("tab").allTextContents(),["通用","Bot 设置","工具","定时任务","来源与通知"]);
  assert.doesNotMatch(await mine.innerText(),/连接器|日常协助和监控核验/);
  await mine.getByRole("tab",{name:"工具"}).click();
  const apps=mine.getByRole("button",{name:/^连接器/});
  const tools=mine.getByRole("button",{name:/^内置工具/});
  const searchApps=mine.getByRole("searchbox",{name:"搜索连接器"});
  assert.equal(await mine.locator(".tool-heading").count(),3);
  assert.equal(await mine.locator(".tool-heading[aria-expanded]").count(),0);
  await tools.click();
  await mine.getByRole("searchbox",{name:"搜索工具"}).waitFor();
  assert.equal(connectorReads,0);
  assert.equal(await apps.count(),0);
  await mine.getByRole("button",{name:"返回工具"}).click();
  await apps.click();
  await mine.getByText("Notion",{exact:true}).waitFor();
  assert.equal(await tools.count(),0);
  await page.setViewportSize({width:814,height:758});
  assert.equal(await mine.locator(".tool-header input[aria-label=搜索连接器]").count(),1);
  assert.doesNotMatch(await mine.innerText(),/断开后停止使用|显示更多/);
  const next=mine.getByRole("button",{name:"下一页"});
  const prev=mine.getByRole("button",{name:"上一页"});
  await next.waitFor();
  const shots=process.env.MONITOR_D810_SHOTS;
  if(shots) {
    mkdirSync(shots,{recursive:true});
    await page.screenshot({path:shots+"/814-apps.png"});
  }
  const pagerVisible=()=>mine.locator(".mine-content").evaluate(el=>
    el.querySelector(".records-foot").getBoundingClientRect().bottom<=el.getBoundingClientRect().bottom);
  assert.ok(await pagerVisible());
  await next.click();
  await mine.getByText("示例应用5",{exact:true}).waitFor();
  await mine.getByRole("button",{name:"安全凭证",exact:true}).click();
  await mine.getByRole("button",{name:"‹ 连接器"}).click();
  await mine.getByText("示例应用5",{exact:true}).waitFor();
  await mine.getByRole("button",{name:"已连接 1"}).click();
  await mine.getByText("Sentry",{exact:true}).waitFor();
  assert.equal(await next.count(),0);
  await mine.getByRole("button",{name:"可连接",exact:true}).click();
  assert.ok(await prev.isDisabled());
  await next.click();
  await searchApps.fill("示例应用8");
  await mine.getByText("示例应用8",{exact:true}).waitFor();
  assert.equal(await next.count(),0);
  await searchApps.press("Escape");
  assert.ok(await prev.isDisabled());
  await page.setViewportSize({width:600,height:730});
  await page.waitForFunction(()=>document.querySelectorAll(".connector-row").length===4);
  assert.ok(await pagerVisible());
  await page.setViewportSize({width:320,height:680});
  await page.emulateMedia({colorScheme:"dark",reducedMotion:"reduce"});
  assert.ok(await mine.locator(".mine-content").evaluate(el=>el.scrollWidth<=el.clientWidth));
  if(shots)await page.screenshot({path:shots+"/320-apps.png"});
  await page.setViewportSize({width:1280,height:760});
  await page.emulateMedia({colorScheme:"light"});
  const notion = mine.getByRole("button",{name:"查看 Notion",exact:true});
  await notion.click();
  const connectorDialog = mine.getByRole("dialog",{name:"Notion"});
  await connectorDialog.getByRole("button",{name:/连接 Notion/}).waitFor();
  assert.equal(connectorReads,1);
  await page.keyboard.press("Escape");
  await connectorDialog.waitFor({state:"hidden"});
  assert.ok(await notion.evaluate(el=>el===document.activeElement));
  await searchApps.fill("数据库");
  assert.equal(await mine.getByText("Linear",{exact:true}).count(),0);
  await searchApps.clear();
  await mine.getByRole("button",{name:"已连接 1"}).click();
  await searchApps.fill("Sentry");
  await mine.getByText("Sentry",{exact:true}).waitFor();
  await mine.getByRole("button",{name:"查看 Sentry"}).click();
  const sentryDialog=mine.getByRole("dialog",{name:"Sentry"});
  await sentryDialog.getByRole("button",{name:"断开连接"}).click();
  await sentryDialog.getByRole("button",{name:"确认断开"}).waitFor();
  await sentryDialog.getByRole("button",{name:"保留"}).click();
  await sentryDialog.getByRole("button",{name:"断开连接"}).waitFor();
  await sentryDialog.getByRole("button",{name:"关闭"}).click();
  await mine.getByRole("button",{name:"安全凭证",exact:true}).click();
  await mine.getByRole("button",{name:"‹ 连接器"}).click();
  await mine.getByRole("tab",{name:"工具",selected:true}).waitFor();
  await searchApps.waitFor();
  assert.equal(await searchApps.inputValue(),"Sentry");
  await mine.getByRole("button",{name:"已连接 1",pressed:true}).waitFor();
  await mine.getByRole("button",{name:"返回工具"}).press("Space");
  await apps.waitFor();
  assert.equal(await mine.locator(".tool-heading").count(),3);
  await page.goto(url+"/#settings/mine/apps");
  await searchApps.waitFor();
  await mine.getByRole("tab",{name:"工具",selected:true}).waitFor();
  await page.unroute(directory);
  await page.locator(".work-header nav").getByRole("button", { name:"Bot 对话" }).click();
  // A local model runtime can be added later. A clean PC can still use monitoring.
  await app.close();
  app=await createMonitorApp({config:loadConfig({NODE_ENV:"production",DATABASE_URL:databaseUrl}),database});
  url=await app.listen({host:"127.0.0.1",port:0});
  await page.goto(url+"/?launch="+issueLaunchToken(app)+"#chat/main");
  const composer=page.locator(".mb-compose textarea");
  await page.getByText("已查到示例内容",{exact:true}).first().waitFor();
  // Leave a loaded chat open during an outage. One retry refreshes both lists and reminders,
  // and a subsequent partial failure must name only the affected sources.
  await composer.fill("未发送的草稿");
  await page.context().setOffline(true);
  await page.evaluate(()=>window.dispatchEvent(new Event("focus")));
  const retry=page.getByRole("button",{name:"立即重试",exact:true});
  await page.getByText(/连不上这台电脑上的 MonitorBot。请确认应用已启动，页面会自动重连/).waitFor({timeout:12000});
  assert.equal(await retry.count(),1);
  assert.equal(await page.locator(".sub-warning,.mb-reminder-failed").count(),0);
  assert.ok(await page.getByText("已查到示例内容",{exact:true}).first().isVisible());
  await page.context().setOffline(false);
  const broken=/\/api\/monitor\/(tasks|reminders)(\?|$)/;
  await page.route(broken,route=>route.fulfill({status:500,json:{error:"unavailable"}}));
  await retry.click();
  await page.getByText("任务、提醒暂时无法更新，稍后会自动重试。",{exact:true}).waitFor();
  await page.unroute(broken);
  await retry.waitFor({state:"detached",timeout:20000});
  assert.equal(await composer.inputValue(),"未发送的草稿");
  await composer.fill("现在有哪些未关闭的告警？");
  await composer.press("Enter");
  // There is no semantic router on this second server. A rejected turn stays editable.
  await page.getByRole("alert").filter({hasText:"本机助手服务未连接"}).waitFor();
  assert.equal(await composer.inputValue(),"现在有哪些未关闭的告警？");
  await page.getByRole("link",{name:"检查 Bot 设置"}).click();
  await page.locator("#mine-panel-bot .bc-profile").click();
  await page.getByLabel("主 Bot 名称").waitFor();
  await page.keyboard.press("Escape");
  await page.getByRole("navigation",{name:"主导航"}).getByRole("button",{name:"异常"}).click();
  await page.getByText("还没有异常",{exact:true}).first().waitFor();
  await page.getByRole("navigation",{name:"主导航"}).getByRole("button",{name:"Bot 对话"}).click();
  assert.equal(await composer.inputValue(),"现在有哪些未关闭的告警？");
  assert.equal(await page.locator(".mb-mine").filter({hasText:"现在有哪些未关闭的告警？"}).count(),0);
  assert.doesNotMatch(await page.locator("body").innerText(),/演示角色|登录|超级管理|企业账号|提醒管理员/);
  assert.deepEqual(errors,[]);
  console.log("PASS: fresh personal PC, no login or roles, two bots, automatic web read, restart and pinned chat");
}finally{
  await browser?.close();
  await app?.close();
  model.close();
  await pool.query("DROP SCHEMA IF EXISTS "+schema+" CASCADE");
  await database.close();
}
