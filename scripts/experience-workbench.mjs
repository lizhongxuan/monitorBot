// Local browser regression. Uses the compiled workbench and an isolated PostgreSQL schema.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { Pool } from "pg";
import { createMonitorApp } from "../server/main.ts";
import { seedLocalFixture } from "../server/monitor/seed.ts";
import { isDisposableTestDatabaseUrl } from "../server/monitor/test-database.ts";
import { MonitorDatabase, applyMigrations } from "../server/monitor/store/index.ts";

process.env.NODE_ENV = "test";
const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL;
assert(isDisposableTestDatabaseUrl(databaseUrl) && /[_-]test$/i.test(new URL(databaseUrl).pathname),
  "Set MONITOR_TEST_DATABASE_URL to a loopback test database ending in _test.");
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || "playwright");
const schema = "experience_" + randomUUID().replaceAll("-", "");
const pool = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + schema });
const database = new MonitorDatabase(pool);
let browser, app;

try {
  await pool.query("CREATE SCHEMA " + schema);
  await applyMigrations(pool);
  await seedLocalFixture(pool);
  app = await createMonitorApp({ database, config: {
    nodeEnv: "test", host: "127.0.0.1", port: 0, databaseUrl, localFixtureAuth: true,
    sessionSecret: randomUUID(), botApiRateLimit: 10, botApiRateWindowMs: 60000,
  } });
  const url = await app.listen({ host: "127.0.0.1", port: 0 });
  browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || "chrome", headless: true });
  const page = await browser.newPage({ viewport: { width: 1320, height: 850 } });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(6500);
  const shots = process.env.UX_SHOTS;
  const routes = {
    "chat/main": ".mb-welcome",
    tasks: ".task-main .ux-start",
    "desk/events": ".desk-list .ux-start",
    "desk/todo": ".desk-list .ux-start",
    "monitors/rules": ".sheet-content .ux-start",
    "monitors/requests": ".sheet-content .ux-start",
    "monitors/gaps": ".sheet-content .ux-start",
    "monitors/catalog": ".capability-row",
    "health/overview": ".hp-summary",
    "health/notifications": ".sheet-content .ux-start",
    "health/audit": ".audit-list",
    overview: ".hp-brief",
    "settings/mine/settings": "#mine-panel-settings .mine-row",
    "settings/mine/sources": "#mine-panel-sources h2",
    "settings/mine/tools": "#mine-panel-tools .tool-heading",
    "settings/mine/prefs": "#mine-panel-prefs h2",
    "settings/mine/bot": "#mine-panel-bot .bc-profile",
  };
  await page.goto(url);
  await page.locator("select").first().selectOption("fixture-super-admin");
  const click = name => page.getByRole("button",{name,exact:true}).first().click();
  await click("进入本地演示");
  await page.getByLabel("账号菜单").waitFor();
  for(const width of [1320,816,360,320]) {
    await page.setViewportSize({width,height:width>400 ? 859 : 740});
    await page.emulateMedia({colorScheme:width===360?"dark":"light",reducedMotion:"reduce"});
    for(const [route, ready] of Object.entries(routes)){
      await page.goto(url+"/#"+route);
      await page.waitForFunction(()=>!document.querySelector("main button[aria-label='刷新数据']:disabled"));
      await page.locator(ready).first().waitFor();
      if(route==="monitors/catalog"){
        const source=page.locator(".capability-row").filter({has:page.locator(".source-reason")}).first();
        await source.locator("summary").click();
        await source.locator(".source-reason").waitFor();
      }
      await page.evaluate(() => document.fonts.ready);
      const report=await page.evaluate(()=>{
        const nodes = [...document.querySelectorAll('button, a[href], input:not([type="hidden"]), select, textarea, summary, [role=button]')].filter(e=>e.checkVisibility() && e.getBoundingClientRect().width);
        const label=e=>(e.ariaLabel||e.innerText||e.title||e.labels?.[0]?.innerText||e.placeholder||e.outerHTML.slice(0,58)).trim().slice(0,24);
        return {
          width:document.documentElement.scrollWidth,
          clipped:[...document.querySelectorAll(".section-nav")].some(el=>el.scrollWidth>el.clientWidth+1),
          text:document.body.innerText.replaceAll("\n"," ").slice(0,470),
          noLabel:nodes.filter(e=>!e.ariaLabel&&!e.getAttribute("aria-labelledby")&&!e.innerText&&!e.title&&!e.labels?.length).map(label),
          hidden:nodes.filter(e=>e.getBoundingClientRect().left>=innerWidth).map(label),
          tiny:nodes.filter(e=>e.getBoundingClientRect().height<24 && !e.labels?.length).map(label).slice(0,5)
        };
      });
      if(shots) console.log(JSON.stringify({route,viewport:width,...report}));
      if(shots) await page.screenshot({path:shots+"/"+width+"-"+route.replaceAll("/","-")+".png",animations:"disabled"});
      const context = route + " at " + width;
      assert.equal(report.width,width,context);
      assert.deepEqual(report.noLabel,[],context);
      assert.deepEqual(report.hidden,[],context);
      assert.equal(report.clipped,false,context);
      assert.deepEqual(report.tiny,[],context);
    }
  }
  console.log("PASS: 17 routes at four widths, including dark mode and reduced motion");
  const writes = [];
  page.on("request", req => {
    if (req.method()==="POST" && /\/(messages|requests|rules|collectors)$/.test(new URL(req.url()).pathname)) writes.push(req.url());
  });
  const nav = name => page.getByRole("navigation",{name:"主导航"}).getByRole("button",{name,exact:true}).click();
  const draft = page.getByLabel("给 moni 发消息");
  const expectDraft = text => page.waitForFunction(value => document.querySelector(".mb-compose textarea")?.value===value,text);
  await nav("Bot 对话");
  assert.equal(await page.locator(".mb-side:visible, .mb-rail:visible, .mb-starters button, .mb-chat-head .conversation-tabs").count(), 0);
  await nav("任务");
  await page.waitForURL("**/#tasks");
  await click("去对话交代任务");
  await page.waitForURL("**/#chat/main");
  await expectDraft("帮我安排一件事：");
  await draft.fill("保留这条原话");
  await nav("监控");
  await page.keyboard.press("Control+k");
  await page.getByLabel("搜索工作台").fill("子会话");
  await page.getByText("查看全部子会话", {exact:true}).click();
  await page.waitForURL("**/#chat/main");
  const sessions = page.getByRole("dialog",{name:"会话"});
  await sessions.getByRole("button",{name:"主会话 · moni"}).waitFor();
  await page.keyboard.press("Escape");
  await expectDraft("保留这条原话");
  await nav("监控");
  await click("添加监控");
  await page.getByText(/已保留原草稿/).waitFor();
  await expectDraft("保留这条原话");
  await draft.fill("");
  await nav("监控");
  await click("添加监控");
  await expectDraft("帮我关注");
  await page.goto(url+"/#settings/mine/tools");
  await page.getByRole("button", { name:/^内置工具/ }).click();
  const lookup=page.getByRole("searchbox", { name:"搜索工具" });
  await lookup.fill("api_call");
  await page.locator("#mine-row-api_call").waitFor();
  await lookup.fill("没有这样的工具");
  await page.getByText("没有匹配的工具。").waitFor();
  await click("清除筛选");
  assert.equal(await lookup.inputValue(),"");
  await page.goto(url+"/#tasks/t/00000000-0000-4000-8000-000000000999");
  await page.getByText("列表中找不到这件任务").waitFor();
  await click("返回任务列表");
  await page.getByText("还没有任务",{exact:true}).first().waitFor();
  await page.goto(url+"/#desk/events/missing");
  await page.getByText(/列表中找不到这条异常/).waitFor();
  await click("返回列表");
  await click("查看监控");
  await page.waitForURL("**/#monitors/rules");
  await page.keyboard.press("Control+k");
  await page.getByLabel("搜索工作台").fill("服务状态");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await page.locator(".hp-summary").waitFor();
  // A slow first read must never submit to an unrelated session.
  await page.goto(url+"/#chat/main");
  await expectDraft("帮我关注");
  const historyUrl = /\/api\/monitor\/chats\/[0-9a-f-]{36}$/;
  const release = Promise.withResolvers();
  await page.route(historyUrl, async route => {
    await release.promise;
    await route.continue();
  },{times:1});
  try {
    await Promise.all([page.waitForRequest(historyUrl),page.reload()]);
    await draft.fill("等主会话加载");
    await draft.press("Enter");
    await page.getByText(/消息还没发出/).waitFor();
    await expectDraft("等主会话加载");
  } finally {
    release.resolve();
  }
  await page.locator(".mb-compose button[type=submit]:enabled").waitFor();
  await expectDraft("等主会话加载");
  await draft.fill("");
  // A failed read cannot establish that the list is empty.
  const requestsUrl="**/api/monitor/requests";
  const gapsUrl="**/api/monitor/gaps";
  await page.route(requestsUrl,route=>route.fulfill({status:503,body:""}));
  await nav("监控");
  await page.getByText(/监控需求暂时无法读取/).waitFor();
  assert.equal(await page.getByText("还没有监控",{exact:true}).count(),0);
  await page.unroute(requestsUrl);
  await click("重试");
  await page.getByText("还没有监控",{exact:true}).waitFor();
  // Two requests share one missing source. Only the selected request should open.
  const requests=["核对订单","核对发货"].map(title=>({id:randomUUID(),title,description:title,
    objectType:"订单",scope:"本周",timeWindow:{},status:"GAPS",createdAt:new Date().toISOString()}));
  await page.route(requestsUrl,route=>route.fulfill({json:{items:requests}}));
  const sharedGap={
    id:randomUUID(),title:"缺少订单来源",reason:"尚未连接",impact:"",recommendation:"",
    requestIds:requests.map(r=>r.id),status:"OPEN",version:1
  };
  await page.route(gapsUrl,route=>route.fulfill({json:{items:[sharedGap]}}));
  await click("监控需求");
  await page.getByRole("button",{name:/^按问题查看/}).click();
  const detailUrl=requestsUrl+"/"+requests[1].id;
  await page.route(detailUrl,route=>route.fulfill({json:{request:requests[1],messages:[],gaps:[sharedGap]}}));
  await page.locator(".gap-requests summary").click();
  await click(requests[1].title);
  await page.locator(".request-row h3").getByText(requests[1].title,{exact:true}).waitFor();
  assert.equal(await page.locator(".request-row").count(),1);
  await page.locator(".request-condition").getByText(sharedGap.reason,{exact:true}).waitFor();
  await page.unroute(detailUrl);
  await page.unroute(requestsUrl);
  await page.unroute(gapsUrl);
  // Form data stays local. The pairs of ids and field names would collide if concatenated.
  const settingsUrl="**/api/monitor/my-settings";
  const source=(id,needs)=>({id,kind:"source",name:id,status:"TRIAL",needs,hasKeys:false,monitors:[],last:null});
  await page.route(settingsUrl,async route=>{
    const response=await route.fetch();
    await route.fulfill({response,json:{...await response.json(),plugins:[
      source("data",["API_KEY"]),source("dataA",["PI_KEY"]),source("public",[])
    ]}});
  });
  await page.goto(url+"/#settings/mine/sources");
  await page.locator("#mine-row-data input").fill("test-only");
  assert.equal(await page.locator("#mine-row-dataA input").inputValue(),"");
  assert.doesNotMatch(await page.locator("#mine-row-public").innerText(),/待填写密钥/);
  await page.unroute(settingsUrl);
  console.log("PASS: failed read vs empty list, linked requests and separate source forms");
  assert.deepEqual(writes,[]);
  assert.deepEqual(errors,[]);
  console.log("PASS: progress, drafts without sending, tool search, expired links and keyboard navigation");

  // A notification is present in both history and this member's delivery receipts.
  // The receipt arrives first. Preserve the later recovery for the same incident.
  const eventId = randomUUID(), repo = "example/project";
  const collector = "GitHub · " + repo + " 默认分支 · 123456abc123";
  const start = Date.now() - 15000;
  const at = n => new Date(start + n*1000).toISOString();
  const alerts = ["ALERT","RECOVERY"].map((kind,i) => ({
    id:randomUUID(), notificationId:randomUUID(), eventId, task:null, createdAt:at(i+1), kind,
    state:i ? "SHOWN" : "GENERATED", title:(i ? "已恢复：" : "采集中断：") + collector,
    body:i ? "未补齐的时间段见检查记录。" : "采集器每 300 秒读取一次。最后可信时间为 10:05。",
  }));
  const toolFailure = "参数无法核对，已自动拒绝 · task_progress";
  const messages = [{id:randomUUID(),role:"USER",content:"这条异常是什么意思？",createdAt:at(0),
    quotedEvent:{id:eventId,title:"github_default_head · " + repo},receipts:[toolFailure]},
    ...alerts.map(r=>({id:r.notificationId,role:"NOTICE",noticeKind:r.kind,
      references:[{kind:"event",id:eventId,title:"采集中断 · " + collector}],
      content:r.title + " · " + r.body,createdAt:r.createdAt}))];
  const historyReady = Promise.withResolvers(), reported = [], opened = [];
  let history;
  await page.route(historyUrl, async route=>{
    const response=await route.fetch();
    await historyReady.promise;
    history = {...await response.json(),messages};
    await route.fulfill({response,json:history});
  });
  await page.route("**/api/monitor/reminders",route=>route.fulfill({json:{items:alerts.slice().reverse(),unread:2}}));
  await page.route(/\/api\/monitor\/reminders\/[^/]+\/(shown|read)$/, route=>{
    const [,id,op] = route.request().url().match(/reminders\/([^/]+)\/(shown|read)$/);
    const item = alerts.find(i=>i.id===id);
    (op==="read"?opened:reported).push(id);
    item.state = op==="read"?"READ":"SHOWN";
    return route.fulfill({json:item});
  });
  const dialogs=[];
  page.on("dialog",async d=>{dialogs.push(d.type());await d.dismiss();});
  await page.setViewportSize({width:1083,height:859});
  await page.goto(url+"/#chat/main");
  await page.reload();
  const feed = page.locator("#chat-feed");
  const alert = feed.locator('.mb-chat-notice[data-kind=alert]');
  try {
    await alert.waitFor();
    assert.match(await alert.innerText(),/暂时读不到 example\/project/);
  } finally { historyReady.resolve(); }
  await feed.getByText("这条异常是什么意思？",{exact:false}).first().waitFor();
  await feed.locator('.mb-chat-notice[data-kind=alert][data-state=SHOWN]').waitFor();
  assert.equal(await feed.locator(".activity-line").count(),2);
  assert.equal(await alert.count(),1);
  assert.match(await feed.innerText(),/提交监控已恢复/);
  assert.doesNotMatch(await feed.innerText(),/123456abc123|task_progress|github_default_head|300 秒|最后可信时间/);
  assert.deepEqual(reported,[alerts[0].id]);
  assert.equal(await page.locator(".toast,.incoming-alert,dialog[open]").count(),0);
  if(shots) await page.screenshot({path:shots+"/chat-alert.png"});
  await alert.locator("summary").press("Enter");
  await feed.locator('.mb-chat-notice[data-state=READ]').waitFor();
  assert.match(await alert.innerText(),/300 秒/);
  assert.equal(await alert.getByTitle("打开异常记录").getAttribute("href"),"#desk/events/"+eventId);
  assert.deepEqual(opened,[alerts[0].id]);
  await feed.locator(".mb-receipt summary").click();
  assert.match(await feed.innerText(),/task_progress/);
  await page.setViewportSize({width:360,height:740});
  await page.locator('.mb-chat-head .rail-toggle[aria-label="查看详情"]').waitFor();
  if(shots) await page.screenshot({path:shots+"/chat-alert-mobile.png"});
  const overflow=await feed.evaluate(el=>({
    page:document.documentElement.scrollHeight-innerHeight, feed:el.scrollWidth-el.clientWidth,
    beyond:[...el.querySelectorAll("*")].filter(e=>e.getBoundingClientRect().right>innerWidth+1)
      .slice(0,6).map(e=>e.tagName+"."+e.getAttribute("class")),
  }));
  assert.deepEqual(overflow,{page:0,feed:0,beyond:[]});
  // A rejected send keeps its draft and reports the error inside the conversation.
  const diagnostic="TEST_ONLY_INVALID_FIELD";
  await page.route("**/api/monitor/chats/messages",route=>route.fulfill({status:400,json:{message:diagnostic}}),{times:1});
  await draft.fill("请帮我检查");
  await draft.press("Enter");
  const failure=feed.locator(".chat-feedback [role=alert]");
  await failure.waitFor();
  assert.match(await failure.innerText(),/没发出/);
  assert(!((await feed.innerText()).includes(diagnostic)));
  await expectDraft("请帮我检查");
  await failure.locator("summary").click();
  assert.match(await failure.innerText(),/TEST_ONLY_INVALID_FIELD/);
  const edited = "请帮我检查这次中断";
  const accepted = [];
  await page.route("**/api/monitor/chats/messages",route=>{
    const {message,requestId} = route.request().postDataJSON();
    accepted.push(message);
    messages.push({role:"USER",id:randomUUID(),createdAt:new Date().toISOString(),content:message,requestId});
    return route.fulfill({json:{...history,messages,acceptedRequestIds:[requestId]}});
  });
  await draft.fill(edited);
  await failure.waitFor({state:"detached"});
  await draft.press("Enter");
  await expectDraft("");
  await feed.getByText(edited,{exact:true}).waitFor();
  assert.deepEqual(accepted,[edited]);
  await page.reload();
  await feed.getByText(edited,{exact:true}).waitFor();
  await feed.locator('.mb-chat-notice[data-kind=alert][data-state=READ]').waitFor();
  assert.equal(await alert.count(),1);
  assert.equal(await feed.locator(".activity-line").count(),2);
  assert.doesNotMatch(await feed.innerText(),/task_progress|最后可信时间|TEST_ONLY_INVALID_FIELD/);
  assert.deepEqual(accepted,[edited]);
  assert.deepEqual(dialogs,[]);
  assert.equal(await page.locator(".toast,.incoming-alert,dialog[open]").count(),0);
  assert.deepEqual(errors,[]);
  console.log("PASS: one inline notice per delivery, distinct recovery, details on demand, rejected draft retained, edited once and restored on reload");
} finally {
  await browser?.close();
  await app?.close();
  await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
  await database.close();
}
