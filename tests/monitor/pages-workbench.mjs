// Local browser regression. Uses the compiled workbench and an isolated PostgreSQL schema.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { Pool } from "pg";
import { createMonitorApp } from "../../server/main.ts";
import { seedLocalFixture } from "../../server/monitor/seed.ts";
import { isDisposableTestDatabaseUrl } from "../../server/monitor/test-database.ts";
import { MonitorDatabase, applyMigrations } from "../../server/monitor/store/index.ts";

const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL;
assert(isDisposableTestDatabaseUrl(databaseUrl) && /[_-]test$/i.test(new URL(databaseUrl).pathname),
  "Set MONITOR_TEST_DATABASE_URL to a loopback test database ending in _test.");
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || "playwright");
const schema = "workbench_" + randomUUID().replaceAll("-", "");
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
  const by = name => page.getByRole("button", { name, exact: true }).first();
  const click = name => by(name).click();
  const text = () => page.locator("body").innerText();
  const login = async role => {
    await page.locator("select").first().selectOption(role);
    await click("进入本地演示");
    await page.getByLabel("账号菜单").waitFor();
  };
  const settled = async () => {
    await page.locator('main button[aria-label="刷新数据"]:enabled, .mb-workspace:visible').first().waitFor();
  };
  const visit = async name => {
    await click(name);
    await settled();
  };
  const modal = page.getByRole("dialog");
  const fill = (name,value) => modal.locator('[name="'+name+'"]').fill(value);
  const fits = async width => {
    const size = await page.evaluate(()=>document.documentElement.scrollWidth);
    assert.equal(size,width,page.url());
    assert.doesNotMatch(await text(),/fixture|unknown|sourceEvents|latestSourceEventAt|DATA_SOURCE|隔离验证环境|监控工作台/);
  };
  const deepLink = await page.request.get(url+"/workspace");
  assert.equal(deepLink.status(),200);
  assert.match(deepLink.headers()["content-type"],/text\/html/);
  assert.equal((await page.request.get(url+"/assets/missing.js")).status(),404);
  page.on("response",response=>{
    if (response.status()>=500 && response.status()!==503) errors.push(new URL(response.url()).pathname);
  });
  await page.goto(url);
  await login("fixture-super-admin");
  const session = await (await page.request.get(url+"/api/monitor/session")).json();
  const invalid = async (endpoint,data) => {
    const result = await page.request.post(url+"/api/monitor/"+endpoint,{
      headers:{"x-csrf-token":session.csrfToken},data:{requestId:randomUUID(),...data}
    });
    assert.equal(result.status(),400);
  };
  const requestData = {title:"检查版本",description:"检查测试",objectType:"版本",scope:"本周"};
  await invalid("requests",{...requestData,title:" ",timeWindow:{from:"2026-12-01",to:"2026-12-10"}});
  await invalid("requests",{...requestData,timeWindow:{from:"2026-12-10",to:"2026-12-01"}});
  await invalid("capabilities",{name:" ",sourceType:"api"});
  for(const width of [1320,768,375,320]) {
    await page.setViewportSize({width,height:720});
    for(const tab of ["对话","监控","运行总览","监控需求","能力目录","系统健康","告警","通知记录"]) {
      await visit(tab);
      assert.equal(await page.locator('nav[aria-label="主导航"] [aria-current]').count(),1);
      assert.equal(await page.locator(".section-nav [aria-current]").count(),tab==="对话"?0:1);
      await fits(width);
      if(tab==="能力目录"){
        await click("筛选条件");
        await fits(width);
        await click("收起筛选");
      }
    }
  }
  await page.goBack();
  await page.getByRole("heading",{name:"事件与工单"}).waitFor();
  await page.reload();
  await page.getByRole("heading",{name:"事件与工单"}).waitFor();
  await visit("监控");
  await page.route("**/api/monitor/session",route=>route.fulfill({status:503,body:""}),{times:1});
  await visit("刷新数据");
  await page.getByText(/仍显示上次结果/).waitFor();
  await visit("刷新数据");
  await click("新建需求");
  await page.keyboard.press("Escape");
  assert.equal(await modal.count(),0);
  await page.locator("button:focus").filter({hasText:"新建需求"}).waitFor();
  await click("新建需求");
  await fill("title","  ");
  await fill("description","检查候选版本是否缺少测试");
  await fill("objectType","候选版本");
  await fill("scope","本周发版");
  await fill("from","2026-12-12T08:00");
  await fill("to","2026-12-11T08:00");
  await click("登记需求");
  assert.match(await text(),/空格/);
  await fill("title","发版检查");
  await click("登记需求");
  assert.match(await text(),/结束时间必须晚于/);
  await fill("to","2026-12-14T08:00");
  const ids = [];
  await page.route("**/api/monitor/requests",route=>{
    if(route.request().method()==="POST"){
      ids.push(route.request().postDataJSON().requestId);
      if(ids.length===1) return route.fulfill({status:503,body:""});
    }
    return route.continue();
  });
  await click("登记需求");
  await modal.getByRole("alert").waitFor();
  assert.equal(await modal.locator('[name="title"]').inputValue(),"发版检查");
  await click("登记需求");
  await modal.waitFor({state:"hidden"});
  await page.getByRole("heading",{name:"发版检查"}).waitFor();
  assert.equal(ids.length,2);
  assert.equal(ids[0],ids[1]);
  assert.equal(await page.locator(".request-row").count(),1);
  await click("发起试跑");
  await page.getByText("试跑中",{exact:true}).waitFor();
  assert.equal(await by("发起试跑").count(),0);
  const trial = (await pool.query("SELECT id,aggregate_id,operation_id FROM jobs WHERE kind='request.trial'")).rows[0];
  const concurrent = await page.request.post(url+"/api/monitor/requests/"+trial.aggregate_id+"/trials",{
    headers:{"x-csrf-token":session.csrfToken},data:{requestId:randomUUID()}
  });
  assert.equal(concurrent.status(),409);
  await pool.query("UPDATE jobs SET status='FAILED' WHERE id=$1",[trial.id]);
  await pool.query("UPDATE operations SET status='FAILED' WHERE id=$1",[trial.operation_id]);
  await page.reload();
  await click("重新试跑");
  await page.getByText("试跑中",{exact:true}).waitFor();
  assert.equal((await pool.query("SELECT count(*) FROM jobs WHERE kind='request.trial'")).rows[0].count,"2");
  await visit("能力目录");
  await click("登记能力");
  for (const [name,value] of Object.entries({name:"读取测试记录",objectType:"候选版本",domain:"测试",scope:"本周",tags:"新登记"})) await fill(name,value);
  await click("保存能力");
  await modal.waitFor({state:"hidden"});
  await page.getByText("读取测试记录",{exact:true}).waitFor();
  await click("筛选条件");
  await page.locator(".capability-filters").getByLabel("标签").fill("不存在的标签");
  await visit("筛选");
  await page.getByText("没有匹配的能力").waitFor();
  await visit("清除");
  await page.getByText("读取测试记录",{exact:true}).waitFor();
  await click("模拟采集");
  await modal.waitFor();
  await page.keyboard.press("Escape");
  await page.getByLabel("账号菜单").click();
  await click("退出");
  await login("fixture-viewer");
  await settled();
  assert.equal(await by("对话").count(),0);
  await visit("监控需求");
  assert.equal(await by("新建需求").count(),0);
  await visit("能力目录");
  assert.equal(await by("登记能力").count(),0);
  assert.equal(await by("模拟采集").count(),0);
  assert.deepEqual(errors,[]);
  console.log("PASS: eight views at four widths, history, validation, retry identity, trial, filtering and viewer access");
} finally {
  await browser?.close();
  await app?.close();
  await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
  await database.close();
}
