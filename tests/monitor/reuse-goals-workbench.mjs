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
const bot = createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  calls.push({method:req.method, url:req.url, body});
  res.setHeader("Content-Type", "application/json");
  if (body.includes("测试自动回复")) return res.writeHead(202).end(JSON.stringify({thread:"normal_chat",status:"working"}));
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
  const reuse = card.getByLabel("复用已核验采集器（可选）");
  await reuse.selectOption({index:1});
  await card.getByRole("button",{name:"批准版本"}).click();
  await card.getByText(/选择复用采集器时请填写/).waitFor();
  const reason = card.getByLabel(/复用原因/);
  await reason.fill("已核对账号范围和采集周期");
  await page.reload();
  await click("监控");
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
  assert.deepEqual(await tools.locator(".mb-list button").allTextContents(),["目标任务","网页搜索","查当前告警"]);
  await click("网页搜索");
  assert.equal(await input.inputValue(),"请联网搜索并附上来源链接：");
  assert.equal(calls.length,0);
  await input.fill("不要把这条未发草稿传到目标线程");
  await click("对话工具");
  assert(await by("网页搜索").isDisabled());
  await click("目标任务");
  const target = "核验模拟请求是否符合五分钟内三次失败";
  await page.getByLabel("任务目标").fill(target);
  await click("开始目标任务");
  await by("停止本地任务").waitFor();
  assert.equal(calls.length,1);
  assert(calls[0].body.includes(target));
  assert(!calls[0].body.includes("未发草稿"));
  await page.reload();
  await input.waitFor();
  assert.equal(await input.inputValue(),"不要把这条未发草稿传到目标线程");
  const dialog = page.getByRole("dialog");
  await page.getByRole("button",{name:/^待处理.*1$/}).first().click();
  await dialog.locator(".mb-list button").filter({hasText:target}).first().waitFor();
  await dialog.getByRole("button",{name:"长任务",exact:true}).click();
  await dialog.getByRole("button",{name:"目标任务",exact:true}).click();
  await dialog.locator(".mb-list button").filter({hasText:target}).first().click();
  await click("停止本地任务");
  await click("确认停止本地任务");
  await dialog.getByText(/目标核验 · 本地已停止/).waitFor();
  assert.equal(calls.length,1);
  await click("刷新结果");
  await dialog.getByText(/合成回执/).first().waitFor();
  await dialog.getByText(/实际告警以监控规则和采集证据为准/).waitFor();
  assert.deepEqual(calls.map(c=>c.method),["POST","GET"]);
  assert(calls[1].url.includes(thread));
  assert.match(await dialog.innerText(),/目标核验 · 本地已停止/);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth),375);
  await click("返回发起对话");
  await page.locator(".mb-transcript").getByText(target,{exact:false}).first().waitFor();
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
  await page.locator(".mb-reply").getByText(/我是 MonitorBot/).waitFor();
  assert(!/OpenMausBot/i.test(await page.locator(".mb-reply").last().innerText()));
  assert.deepEqual(calls.slice(2).map(call=>call.method),["POST","GET"]);
  assert(!await page.locator(".mb-progress").count());
  assert.deepEqual(errors,[]);
  console.log("PASS: composer focus, chat-only tools, automatic reply without resubmission, pending draft");
  console.log("PASS: draft separation, pending approval, reload, local stop, original thread receipt, source chat");
} finally {
  await browser?.close();
  await app?.close();
  bot.close();
  await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
  await database.close();
}
