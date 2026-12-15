// Browser, local mock Bot, and server share an isolated database schema.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { once } from "node:events";
import { Pool } from "pg";
import { createMonitorApp } from "../../server/main.ts";
import { seedLocalFixture } from "../../server/monitor/seed.ts";
import { isDisposableTestDatabaseUrl } from "../../server/monitor/test-database.ts";
import { MonitorDatabase, applyMigrations } from "../../server/monitor/store/index.ts";

const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL;
assert(isDisposableTestDatabaseUrl(databaseUrl) && /[_-]test$/i.test(new URL(databaseUrl).pathname));
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || "playwright");
const schema = "reuse_goal_" + randomUUID().replaceAll("-", "");
const pool = new Pool({connectionString:databaseUrl, options:"-c search_path=" + schema});
const database = new MonitorDatabase(pool);
const thread = "fixture-" + randomUUID();
const calls = [];
const nativeReads = [];
let down=false;
const baseTime=Date.parse("2026-12-14T01:20:00.000Z");
const nativeTasks=Array.from({length:31},(_,i)=>({threadId:"task-"+i,title:"执行记录 "+i,activity:"idle",createdAt:10,updatedAt:20+i}));
nativeTasks[30]={threadId:"task-30",title:"销售报表权限复核",activity:"idle",createdAt:baseTime,updatedAt:baseTime+65000};
const main={id:"root-b",rootId:"root-b",threadId:"task-30",botId:"fixture-review",botName:"监控助手",startedAt:baseTime+30000,
  status:"completed",result:"已读取访问日志，交由权限助手复核。",finishedAt:baseTime+62000};
const oldRun={...main,id:"root-a",rootId:"root-a",startedAt:baseTime+1,finishedAt:baseTime+10000,result:"上次核对通过"};
const child={...main,id:"child",parentId:"root-b",threadId:"task-29",threadTitle:"检查成员授权范围",botName:"权限助手",
  startedAt:baseTime+41000,finishedAt:baseTime+57000,status:"failed",result:"缺少成员目录读取权限",awaited:true};
const lines=[
  {id:"old",kind:"activity",turnId:"root-a",at:baseTime+4000,tool:{name:"earlier.read",ok:true}},
  {id:"request",kind:"text",role:"user",at:baseTime+30000,text:"不可公开的请求"},
  {id:"first",kind:"activity",at:baseTime+39000,turnId:"root-b",requestMessageId:"request",tool:{name:"browser.search",summary:"找到 3 条报表访问记录",ok:true,input:"https://example.org/report?limit=3",output:"<b>结果</b>\n三项",clipped:true}},
  {id:"done",kind:"text",at:baseTime+61000,role:"bot",turnId:"root-b",requestMessageId:"request",turnTerminal:true,text:"不可公开的回复"},
];
let sent;
function native(req,res) {
  nativeReads.push({method:req.method, auth:req.headers.authorization, cookie:req.headers.cookie,url:req.url});
  const send=value=>{res.setHeader("Content-Type","application/json");res.end(JSON.stringify(value));};
  if (down) return res.writeHead(503).end("不可公开的错误");
  if (req.url.startsWith("/api/bots/")) return send({bot:{id:"fixture-review",tasks:nativeTasks}});
  if (req.url==="/api/routines") return send({routines:[{id:"daily",botId:"fixture-review",enabled:true,name:"巡检日报",createdAt:10,updatedAt:20,nextRunAt:baseTime+86400000}],
    runs:[{id:"receipt",routineId:"daily",botId:"fixture-review",status:"completed",scheduledFor:baseTime,startedAt:baseTime+8000,finishedAt:baseTime+15000,output:"日报已生成"}]});
  const threadId=req.url.split("/")[3];
  if (req.url.includes("/goals")) {
    if (threadId!=="task-28") return send({messages:[]});
    const prev=req.url.includes("before=prior");
    return send({messages:[{at:45,goalRun:{runId:prev?"g1":"g2",goal:prev?"核对归档":"确认发布范围",
      status:prev?"completed":"needs-input",startedAt:42,detail:prev?"已归档":"请确认版本号"}}],nextBefore:prev?null:"prior"});
  }
  if (req.url.includes("/job")) {
    let nodes=[],state="idle";
    if(threadId==="task-30"){
      assert(req.url.endsWith("?since="+baseTime));
      state="completed";nodes=[oldRun,main,child,
        {...child,id:"not-visible",threadId:"forbidden",result:"不可公开的子任务"},
        {...child,id:"other-bot",threadId:"task-28",botId:"outside",result:"不可公开的节点"}];
    }
    if(threadId==="task-26" || threadId==="task-27"){
      state=threadId==="task-26"?"queued":"running";
      nodes=[{id:"r",rootId:"r",threadId,status:state,startedAt:10}];
    }
    if(threadId==="task-25") {
      state="failed";
      nodes=[10,40].map(at=>({id:"direct"+at,rootId:"direct"+at,threadId,status:"failed",outcome:"provider_error",
        executions:1,result:"The coordinated turn was interrupted",startedAt:at,finishedAt:at+10}));
    }
    if(threadId==="normal_chat") {
      state="completed";nodes=[{id:"chat",rootId:"chat",threadId,status:state,startedAt:sent,finishedAt:sent+100,result:"自动回复已送达"}];
    }
    return send({threadId,nodes,state,roots:nodes.filter(n=>!n.parentId).map(n=>n.id)});
  }
  if(threadId==="task-25") {
    const answer={id:"success",at:49,role:"bot",kind:"text",text:"不可公开的回复",turnId:"t2",
      requestMessageId:"second",turnTerminal:true,turnSucceeded:true};
    return req.url.includes("before=success") ? send({messages:[
      {id:"first",at:9,role:"user",via:"api",kind:"text"},
      {...answer,id:"error",at:18,turnId:"t1",requestMessageId:"first",turnSucceeded:false},
      {id:"second",at:39,role:"user",via:"api",kind:"text"},answer,
    ]}) : send({messages:[answer],hasMore:true});
  }
  if(threadId==="normal_chat")return send({messages:[{id:"seed",at:sent,role:"user",kind:"text",text:"测试自动回复"}]});
  if(threadId==="task-30") return req.url.includes("before=first")
    ?send({messages:lines.slice(0,3)}):send({hasMore:true,messages:[lines[2],lines[2],lines[3]]});
  if(threadId==="task-29") return send({messages:[
    {id:"tool-child",at:baseTime+46000,kind:"activity",tool:{name:"members.read",summary:"读取成员目录",ok:false}},
    {id:"tool-empty",at:baseTime+49000,kind:"activity",tool:{name:"access.check",summary:"读取 /tmp/example/report.md"}},
  ]});
  return send({messages:[{id:"only",kind:"text",at:15,role:"bot",turnTerminal:true}]});
}
const bot = createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  if (req.url.startsWith("/api/")) return native(req,res);
  calls.push({method:req.method, url:req.url, body});
  res.setHeader("Content-Type", "application/json");
  if (body.includes("测试自动回复")) {
    sent=Date.now();
    nativeTasks.push({threadId:"normal_chat",title:"测试自动回复",activity:"idle",createdAt:sent,updatedAt:sent+100});
    return res.writeHead(202).end(JSON.stringify({thread:"normal_chat",status:"working"}));
  }
  if (req.method === "GET" && req.url.includes("normal_chat")) {
    return res.end(JSON.stringify({thread:"normal_chat",reply:"**自动回复**已送达。来源 https://example.org/report。javascript:bad()"}));
  }
  if (req.method === "POST") return res.writeHead(202).end(JSON.stringify({thread,status:"needs_approval"}));
  res.end(JSON.stringify({thread, reply:"合成回执 · 三次失败在五分钟内"}));
});

let app, browser;
try {
  bot.listen(0, "127.0.0.1");
  await once(bot, "listening");
  await pool.query("CREATE SCHEMA " + schema);
  await applyMigrations(pool);
  await seedLocalFixture(pool);
  app = await createMonitorApp({database, config: {
    nodeEnv:"test", host:"127.0.0.1", port:0, databaseUrl, localFixtureAuth:true,
    sessionSecret:randomUUID(), botApiRateLimit:10, botApiRateWindowMs:60000,
    localTaskOrigin:"http://127.0.0.1:" + bot.address().port,
    openMausBotBaseUrl:"http://127.0.0.1:" + bot.address().port, openMausBotBotId:"fixture-review", openMausBotApiKey:randomUUID(),
  }});
  const url = await app.listen({host:"127.0.0.1",port:0});
  const login = await app.inject({method:"POST",url:"/api/monitor/fixture-login",payload:{identityId:"fixture-super-admin"}});
  const headers = {cookie:String(login.headers["set-cookie"]).split(";")[0],"x-csrf-token":login.json().csrfToken};
  async function post(path, payload) {
    const response = await app.inject({method:"POST",url:"/api/monitor/"+path,headers,payload:{requestId:randomUUID(), ...payload}});
    assert(response.statusCode < 300, path+ " failed " + response.statusCode);
    return response.json();
  }
  const {collector, capability} = await post("simulated-user-collectors", {userId:"demo-user-09",cadenceSeconds:60});
  await post("collectors/"+collector.id+"/versions/1/reviews", {expectedVersion:1,decision:"approve"});
  const collectorAction = (action, expectedVersion) => post("collectors/"+collector.id+"/actions",{expectedVersion,action});
  await collectorAction("activate",1);
  const rule = await post("rules", {name:"用户活动巡检", definition:{
    capabilityId:capability.id,objectType:"user_activity",
    checks:[{id:"activity",field:"riskScore",operator:"greater_or_equal",value:0,outcome:"RISK"}],
  }});
  browser = await chromium.launch({channel:process.env.BROWSER_CHANNEL || "chrome", headless:true});
  const page = await browser.newPage({viewport:{width:1280,height:840}});
  const errors = [];
  page.on("pageerror", err => errors.push(err.message));
  page.setDefaultTimeout(6000);
  const by = name => page.getByRole("button",{name,exact:true}).first();
  const click = name => by(name).click();
  const card = page.locator(".review-card").filter({hasText:"用户活动巡检"});
  const action = async (button, expected) => {
    const response = page.waitForResponse(r => r.url().includes("/rules/"+rule.id+"/") && r.request().method()==="POST");
    await card.getByRole("button",{name:button,exact:true}).click();
    assert.equal((await response).status(), expected);
  };
  await page.goto(url);
  await page.locator("select").first().selectOption("fixture-super-admin");
  await click("进入本地演示");
  await click("监控");
  await page.locator(".config-record > summary").filter({hasText:"用户活动巡检"}).click();
  const reuse = card.getByLabel("复用已核验采集器（可选）");
  await reuse.selectOption({index:1});
  await card.getByRole("button",{name:"批准版本"}).click();
  await card.getByText(/选择复用采集器时请填写/).waitFor();
  const reason = card.getByLabel(/复用原因/);
  await reason.fill("已核对账号范围和采集周期");
  await page.reload();
  await click("监控");
  await page.locator(".config-record > summary").filter({hasText:"用户活动巡检"}).click();
  await reason.waitFor();
  assert.equal(await reason.inputValue(), "已核对账号范围和采集周期");
  // Another administrator upgrades the collector after the reviewer chose v1.
  await post("collectors/"+collector.id+"/versions", {
    name:"模拟用户 demo-user-09 采集器",expectedVersion:1, cadenceSeconds:90,
    definition:{capabilityId:capability.id,objectType:"user_activity",sampleEvents:[],parameters:{}},
  });
  await post("collectors/"+collector.id+"/versions/2/reviews", {expectedVersion:2,decision:"approve"});
  await collectorAction("activate",2);
  await action("批准版本",409);
  await card.getByText(/原采集器版本或授权已变化/).waitFor();
  assert(await card.getByRole("button",{name:"批准版本"}).isDisabled());
  await reuse.selectOption({index:2});
  await card.getByText(/每 90 秒采集/).first().waitFor();
  assert.equal(await reason.inputValue(),"");
  await reason.fill("已核对新版 90 秒采集周期");
  await action("批准版本",200);
  await card.getByText(/复用原因.*已核对/).waitFor();
  await collectorAction("pause",2);
  await action("验证并启用",409);
  await card.getByText(/验证失败/).first().waitFor();
  assert.equal((await pool.query("SELECT running_version FROM rules WHERE id=$1",[rule.id])).rows[0].running_version,null);
  await collectorAction("activate",2);
  await action("重新验证并启用",200);
  await card.getByText(/首批验证通过/).waitFor();
  assert.equal((await pool.query("SELECT running_version FROM rules WHERE id=$1",[rule.id])).rows[0].running_version,1);
  assert.equal((await pool.query("SELECT count(*) FROM collectors")).rows[0].count,"1");
  await page.setViewportSize({width:375,height:812});
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth),375);
  console.log("PASS: reason required, restored binding, stale selection rejected, disabled collector rejected, rechecked batch, one collector");

  await click("Bot 对话");
  const input = page.getByLabel("给 Bot 发消息");
  const border = () => input.evaluate(el => getComputedStyle(el.closest("form")).borderColor);
  const rest = await border();
  await input.click();
  assert.equal(await border(),rest);
  assert.equal(await input.evaluate(el => getComputedStyle(el).outlineStyle),"none");
  await click("对话工具");
  const tools = page.getByRole("dialog",{name:"对话工具"});
  assert.deepEqual(await tools.locator(".mb-list button").allTextContents(),["附加文件","做到完成","Show and tell"]);
  assert.equal(await input.inputValue(),"");
  assert.equal(calls.length,0);
  await page.keyboard.press("Escape");
  await input.fill("不要把这条未发草稿传到目标线程");
  await click("对话工具");
  assert.equal(await tools.getByText("网页搜索").count(),0);
  await page.keyboard.press("Escape");
  await click("历史对话");
  const history = page.getByRole("dialog",{name:"历史对话"});
  await history.getByRole("searchbox").fill("不存在的会话标题");
  await history.getByText("未找到匹配的对话").waitFor();
  await history.getByRole("button",{name:"关闭",exact:true}).click();
  assert.equal(await input.inputValue(),"不要把这条未发草稿传到目标线程");
  await by("查看任务记录").locator("svg").waitFor();
  await click("查看任务记录");
  const dialog = page.locator(".mb-task-panel[open]");
  await dialog.locator("[data-task]").first().waitFor();
  const rows=dialog.locator("[data-task]");
  assert.equal(await rows.count(),10);
  const more=dialog.getByRole("button",{name:"更多",exact:true});
  for(const expected of [20,30,35]){
    await more.click();
    assert.equal(await rows.count(),expected);
    assert.equal(new Set(await rows.evaluateAll(els=>els.map(el=>el.dataset.task))).size,expected);
  }
  assert.equal(await more.count(),0);
  const latest=dialog.locator("[data-task]").filter({hasText:"销售报表权限复核"}).filter({hasText:"子任务失败"});
  await latest.click();
  await dialog.getByText("已返回结果").waitFor();
  assert.equal(await dialog.locator(".task-timeline li").count(),2);
  assert(!/不可公开|工具执行|上次核对通过/.test(await dialog.innerText()));
  await dialog.locator(".task-io summary").click();
  assert.deepEqual(await dialog.locator(".task-io pre").allTextContents(),["https://example.org/report?limit=3","<b>结果</b>\n三项"]);
  assert.equal(await dialog.locator(".task-io pre b").count(),0);
  await dialog.getByText(/已截断输出/).waitFor();
  await click("加载更早记录");
  await dialog.getByText("收到请求").waitFor();
  assert.equal(await dialog.locator(".task-timeline li").count(),3);
  assert(!/earlier.read/.test(await dialog.innerText()));
  assert(!nativeReads.some(r=>r.url.includes("task-29/messages")||r.url.includes("forbidden")));
  await dialog.getByRole("button",{name:/子任务 · 权限助手/}).click();
  await dialog.getByText("未记录结果",{exact:true}).waitFor();
  assert(!/不可公开|browser.search/.test(await dialog.innerText()));
  await dialog.getByText("读取 /tmp/example/report.md").waitFor();
  await click("刷新记录");
  await by("刷新记录").waitFor();
  await dialog.getByText("members.read").waitFor();
  assert.equal(await dialog.locator(".task-timeline li").count(),2);
  if(process.env.MONITOR_VISUAL_CHECK) await page.screenshot({path:process.env.MONITOR_VISUAL_CHECK+"/tasks-narrow.png"});
  await click("‹ 返回任务列表");
  assert.equal(await dialog.locator("[data-task]").count(),35); // Two distinct runs for the same direct API thread.
  await dialog.locator("[data-task]").filter({hasText:"上次核对通过"}).click();
  await dialog.getByText("earlier.read").waitFor();
  assert(!/browser.search|子任务失败/.test(await dialog.innerText()));
  await click("‹ 返回任务列表");
  await dialog.locator("[data-task]").filter({hasText:"巡检日报"}).click();
  await dialog.getByText(/计划执行 /).waitFor();
  await dialog.getByText(/实际开始 /).waitFor();
  await dialog.getByText(/下次执行 /).waitFor();
  await click("‹ 返回任务列表");
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth),375);
  await click("关闭");
  assert.equal(await input.inputValue(),"不要把这条未发草稿传到目标线程");
  await page.setViewportSize({width:1280,height:800});
  const rail = page.locator(".mb-task-rail");
  await rail.waitFor();
  const box = await rail.boundingBox();
  assert(box.x > 900 && box.height > 600, "task rail should occupy the right column");
  await click("搜索任务");
  await rail.getByLabel("搜索任务").fill("执行记录 25");
  assert.equal(await rail.getByRole("button",{name:"更多",exact:true}).count(),0);
  await rail.getByLabel("搜索任务").fill("");
  assert.equal(await rail.locator("[data-task]").count(),10);
  await rail.getByRole("button",{name:"更多",exact:true}).click();
  assert.equal(await rail.locator("[data-task]").count(),20);
  await rail.getByLabel("搜索任务").fill("执行记录 25");
  const direct=rail.locator("[data-task]").filter({hasText:"已回复"});
  await direct.click();
  await dialog.getByText("任务协调记录显示中断，仅确认本轮回复成功。").waitFor();
  assert.equal(await dialog.getByText("已返回结果").count(),1);
  assert(!/模型服务返回错误|不可公开|已完成/.test(await dialog.innerText()));
  await click("关闭");
  await rail.locator("[data-task]").filter({hasText:"失败"}).click();
  await dialog.getByText("回复未成功").waitFor();
  assert.equal(await dialog.getByText("已返回结果").count(),0);
  await click("关闭");
  await rail.getByLabel("搜索任务").fill("执行记录 0");
  await rail.locator("[data-task]").click();
  await dialog.getByText("线程活动",{exact:true}).waitFor();
  await dialog.getByText("已返回结果").waitFor();
  await page.keyboard.press("Escape");
  assert(!/待处理|持续监控|发起长任务|目标任务/.test(await page.locator(".mb-workspace").innerText()));
  await input.fill("发起长任务");
  await input.press("Enter");
  await dialog.locator("[data-task]").first().waitFor();
  await click("关闭");
  assert.equal((await app.inject({method:"POST",url:"/api/monitor/chats/goals",headers,
    payload:{requestId:randomUUID(),goal:"禁止提交"}})).statusCode,404);
  const path = "/api/monitor/chats/bot-tasks";
  assert.equal((await app.inject({method:"GET",url:path+"/forged",headers})).statusCode,404);
  const viewer = await app.inject({method:"POST",url:"/api/monitor/fixture-login",payload:{identityId:"fixture-admin"}});
  const other = {cookie:String(viewer.headers["set-cookie"]).split(";")[0]};
  const id = await rail.locator("[data-task]").getAttribute("data-task");
  assert.deepEqual((await app.inject({method:"GET",url:path,headers:other})).json().items,[]);
  assert.equal((await app.inject({method:"GET",url:path+"/"+id,headers:other})).statusCode,404);
  assert(nativeReads.length && nativeReads.every(r=>r.method==="GET" && !r.auth && !r.cookie));
  assert.equal(calls.length,0);
  assert.equal((await pool.query("SELECT count(*) FROM monitor_requests")).rows[0].count,"0");
  await input.fill("测试自动回复");
  await input.press("Enter");
  await page.getByText(/收到后会自动显示/).waitFor();
  assert(!await page.getByText("回查原线程").count());
  await input.fill("等待期间继续输入");
  await page.locator(".mb-reply strong").getByText("自动回复").waitFor({timeout:10000});
  assert.equal(await input.inputValue(),"等待期间继续输入");
  const sources = page.locator(".mb-reply a");
  assert.equal(await sources.count(),1);
  assert.equal(await sources.first().getAttribute("href"),"https://example.org/report");
  await input.fill("你是谁？");
  await input.press("Enter");
  await page.locator(".mb-reply").getByText(/我是对话助手Bot/).waitFor();
  assert(!/OpenMausBot/i.test(await page.locator(".mb-reply").last().innerText()));
  assert.deepEqual(calls.map(call=>call.method),["POST","GET"]);
  assert(!await page.locator(".mb-progress").count());
  await click("新对话");
  await page.setViewportSize({width:895,height:780});
  await click("收起任务栏");
  await click("历史对话");
  await history.getByRole("searchbox").fill("自动回复");
  const found = history.locator(".mb-thread").filter({hasText:"测试自动回复"});
  await found.waitFor();
  if (process.env.MONITOR_VISUAL_CHECK)
    await page.screenshot({path:process.env.MONITOR_VISUAL_CHECK+"/895-history.png"});
  await found.click();
  await page.locator(".mb-reply").getByText(/我是对话助手Bot/).waitFor();
  assert(!await history.isVisible());
  assert((await by("展开任务栏").boundingBox()).x > 805);
  if (process.env.MONITOR_VISUAL_CHECK)
    await page.screenshot({path:process.env.MONITOR_VISUAL_CHECK+"/895-folded.png"});
  await click("展开任务栏");
  // The originating turn must still be located outside the newest 25 turns.
  const chatId=(await pool.query("SELECT id FROM monitor_chats WHERE thread_id='normal_chat'")).rows[0].id;
  for(let i=0;i<26;i++) await post("chats/messages",{chatId,message:"你是谁？"});
  await click("新对话");
  await page.setViewportSize({width:1360,height:960});
  await rail.getByLabel("搜索任务").fill("销售报表");
  await rail.locator("[data-task]").filter({hasText:"子任务失败"}).click();
  await dialog.getByText("已返回结果").waitFor();
  await click("加载更早记录");
  await dialog.getByText("收到请求").waitFor();
  if(process.env.MONITOR_VISUAL_CHECK) await page.screenshot({path:process.env.MONITOR_VISUAL_CHECK+"/tasks-desktop.png"});
  await click("关闭");
  await rail.getByLabel("搜索任务").fill("测试自动回复");
  await click("刷新任务");
  await rail.locator("[data-task]").click();
  await dialog.getByRole("button",{name:/回到原对话/}).click();
  await page.locator(".task-anchor").getByText("测试自动回复").waitFor();
  const getTask=async suffix=>app.inject({method:"GET",url:path+suffix,headers});
  const list=(await getTask("")).json().items;
  for (const status of ["已派发","执行中","需要用户处理","已完成","子任务失败"]) assert(list.some(t=>t.state===status));
  assert(list.some(t=>t.title==="核对归档"));
  const bad=list.find(t=>t.state==="子任务失败");
  const detail=(await getTask("/"+bad.id)).json();
  assert(detail.before && detail.before!=="first");
  assert.equal((await getTask("/"+bad.id+"?node="+detail.nodes[1].id+"&before="+detail.before)).statusCode,400);
  assert(!JSON.stringify(detail).includes("不可公开"));
  assert.equal(detail.nodes.length,2);
  assert.equal((await getTask("/"+bad.id+"?node=not-visible")).statusCode,404);
  assert(!nativeReads.some(r=>r.url.includes("forbidden")));
  down=true;
  assert.equal((await getTask("/"+bad.id)).statusCode,502);
  assert((await getTask("")).json().warning);
  down=false;
  for (let n=0;n<20;n++) await post("chats/messages",{message:"你是谁？"});
  await post("chats/messages",{message:"我要监控每次发版的时候检查所有用户故事是否都完成了,没有的话通知我有哪些没完成."});
  await page.setViewportSize({width:895,height:780});
  await page.reload();
  await click("历史对话");
  const chatRows = history.locator(".mb-history-row");
  await history.locator(".mb-history-more").waitFor();
  assert.equal(await chatRows.count(),10);
  await history.locator(".mb-history-more").click();
  await chatRows.nth(19).waitFor();
  assert.equal(await chatRows.count(),20);
  await chatRows.filter({hasText:"我要监控每次发版"}).locator(".mb-pin").click();
  await page.locator(".mb-reply").getByText(/已记录到 AI 述求箱/).waitFor();
  await click("新对话");
  await page.reload();
  await click("查看 AI 述求");
  await page.locator(".gap-row").getByText("缺少 用户故事 数据能力").waitFor();
  await click("Bot 对话");
  await page.locator(".mb-reply").getByText(/已记录到 AI 述求箱/).waitFor();
  if (process.env.MONITOR_VISUAL_CHECK) {
    await page.setViewportSize({width:1536,height:840});
    await page.reload();
    await page.locator(".mb-side .mb-history-more").waitFor();
    await page.locator(".mb-reply").getByText(/已记录到 AI 述求箱/).waitFor();
    await page.evaluate(()=>document.fonts.ready);
    assert.equal(await page.locator(".mb-chat").evaluate(el=>el.getBoundingClientRect().bottom<=innerHeight+1),true);
    await page.screenshot({path:process.env.MONITOR_VISUAL_CHECK+"/pin-notice.png",animations:"disabled"});
  }
  // A workspace with no pinned chat can still resume by preferred assistant.
  await page.route("**/api/monitor/chats/pin",route=>route.fulfill({json:{chatId:null}}));
  // Two bound assistants, both with prior messages. Do not contact a model.
  const assistants=["writing","research"].map(id=>({id,name:id,model:"demo",instanceId:"demo",intensity:""}));
  const resumes=[];
  await page.route("**/api/monitor/chats/bots",route=>route.fulfill({json:{
    items:assistants,candidates:[],engines:[],settings:"http://127.0.0.1/",
  }}));
  await page.route("**/api/monitor/chats/resume?*",route=>{
    const params=new URL(route.request().url()).searchParams;
    const bot=params.get("bot");
    if(!bot)return route.continue();
    const id=bot==="writing"?"00000000-0000-4000-8000-000000000001":"00000000-0000-4000-8000-000000000002";
    resumes.push({bot,preferred:params.get("preferred"),id});
    const now=new Date().toISOString();
    return route.fulfill({json:{chat:{id,title:bot+" 历史",nativeBot:bot,status:"READY",updatedAt:now,
      messages:[{id,role:"USER",content:bot+" 上次的问题",createdAt:now}]}}});
  });
  await page.reload();
  await page.setViewportSize({width:813,height:681});
  const pick=async name=>{
    await click("切换助手与 Bot 设置");
    await page.locator("dialog[open] .native-item button").filter({hasText:name}).click();
    await page.locator(".mb-transcript").getByText(name+" 上次的问题").waitFor();
  };
  await pick("research");
  await click("切换助手与 Bot 设置");
  for(const width of [813,390,320]){
    await page.setViewportSize({width,height:681});
    const rows=await page.locator(".native-item").evaluateAll(items=>items.map(item=>
      [".native-name strong",".native-meta span:first-child",".native-meta span:last-child",".native-action"]
        .map(selector=>item.querySelector(selector).getBoundingClientRect().left)));
    assert.equal(rows.length,2);
    assert.deepEqual(rows[0],rows[1]);
    assert.equal(await page.locator("dialog[open]").evaluate(el=>el.scrollWidth-el.clientWidth),0);
  }
  await page.setViewportSize({width:813,height:681});
  await click("编辑writing");
  await page.getByLabel("助手名称").waitFor();
  await click("返回列表");
  await click("关闭");
  await input.fill("资料草稿");
  await click("对话工具");
  await click("做到完成");
  await pick("writing");
  assert.equal(await input.inputValue(),"");
  assert.equal(await page.locator(".composer-choice").count(),0);
  await input.fill("写作草稿");
  await pick("research");
  assert.equal(await input.inputValue(),"资料草稿");
  await click("移除对话工具");
  await click("新对话");
  await page.getByRole("region",{name:"新对话",exact:true}).waitFor();
  await input.fill("新草稿");
  await pick("writing");
  assert.equal(await input.inputValue(),"写作草稿");
  await pick("research");
  await page.reload();
  await page.locator(".mb-transcript").getByText("research 上次的问题").waitFor();
  assert.equal(await input.inputValue(),"资料草稿");
  assert.equal(resumes.at(-1).preferred,resumes.at(-1).id);
  await click("新对话");
  assert.equal(await input.inputValue(),"新草稿");
  await click("对话工具");
  const chooser=page.waitForEvent("filechooser");
  await click("附加文件");
  await (await chooser).setFiles({name:"示例.txt",mimeType:"text/plain",buffer:Buffer.from("example")});
  await page.locator(".composer-choice").getByText("示例.txt").waitFor();
  await click("移除对话工具");

  // Simulate a previous release's paused session. Only the local stub receives decisions.
  {
  const pausedId=resumes.at(-1).id, now=new Date().toISOString();
  const pendingChat={id:pausedId,title:"资料查询",nativeBot:"research",status:"WAITING_APPROVAL",updatedAt:now,
    messages:[{id:"q",role:"USER",content:"帮我看下今天有什么AI新闻",createdAt:now}]};
  const decisions=[];
  const responses=[
    {kind:"permission",id:"a".repeat(64),turnId:"q",tool:"Fetch URL",input:'{"url":"https://example.org/news","searchPhrase":"AI 新闻"}',canAllow:true},
    {kind:"question",id:"b".repeat(64),turnId:"q",title:"需要哪些内容？",detail:"选择范围或补充说明",options:["全部","仅标题"]},
    {kind:"permission",id:"c".repeat(64),turnId:"q",tool:"保存文件",input:"示例.txt",canAllow:true}
  ];
  await page.route("**/api/monitor/chats/pin",route=>route.fulfill({json:{chatId:pausedId}}));
  const path="**/api/monitor/chats/"+pausedId;
  await page.route(path,route=>route.fulfill({json:pendingChat}));
  await page.route(path+"/refresh",route=>{
    const pending=responses[decisions.length];
    if(pending)return route.fulfill({json:{...pendingChat,pending}});
    return route.fulfill({json:{...pendingChat,status:"READY",messages:[...pendingChat.messages,
      {id:"q-reply",role:"ASSISTANT",content:"查询完成，未保存文件。",createdAt:now}]}});
  });
  await page.route(path+"/respond",route=>{
    decisions.push(route.request().postDataJSON());
    return route.fulfill({json:{...pendingChat,status:"WORKING"}});
  });
  await page.reload();
  await page.locator(".mb-action").getByText("AI 新闻").waitFor();
  for(const width of [706,375,320]){
    await page.setViewportSize({width,height:681});
    assert.equal(await page.locator(".mb-action").evaluate(el=>el.scrollWidth-el.clientWidth),0);
    if(process.env.MONITOR_VISUAL_CHECK)await page.screenshot({path:process.env.MONITOR_VISUAL_CHECK+"/action-"+width+".png"});
  }
  await click("仅允许本次");
  await click("仅标题");
  await click("提交回答");
  await click("拒绝");
  await page.locator(".mb-reply").getByText("查询完成，未保存文件。").waitFor();
  assert.deepEqual(decisions,[{actionId:responses[0].id,behavior:"allow"},
    {actionId:responses[1].id,behavior:"answer",message:"仅标题"},{actionId:responses[2].id,behavior:"deny"}]);
  assert.equal(await page.locator(".mb-action").count(),0);
  console.log("PASS: legacy pause, allow once, answer, deny and automatic continuation in one thread");
  }
  assert.deepEqual(errors,[]);
  console.log("PASS: per-bot history and drafts, explicit new chat, reload, goal and file preview");
  console.log("PASS: composer focus, chat-only tools, automatic reply without resubmission, pending draft");
  console.log("PASS: read-only task history, pagination, tools, privacy, access control and draft preservation");
} finally {
  await browser?.close();
  await app?.close();
  bot.close();
  await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
  await database.close();
}
