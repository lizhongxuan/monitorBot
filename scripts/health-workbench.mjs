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
  await page.goto(url);
  await page.locator("select").first().selectOption("fixture-super-admin");
  const click = name => page.getByRole("button",{name,exact:true}).first().click();
  await click("进入本地演示");
  await page.getByLabel("账号菜单").waitFor();
  const { buildHealthResponse } = await import("../server/routes/monitor/health.ts");
  const date = "2026-12-20T09:05:00.000Z", observedAt="2026-12-20T09:06:10.000Z";
  const id=randomUUID();
  const fixture=(overrides={},local={failedTasks24h:1})=>({
    ...buildHealthResponse({observedAt,collectorSuccessRate24h:96.1,collectorPollJobs24h:77,successfulCollectorPollJobs24h:74,
      failedCollectorPollJobs24h:3,currentCollectorPollFailures:1,latestSourceEventAt:date,activeDataSources:4,staleDataSources:2,freshDataSources:2,
      openTickets:4,notifications24h:3,deliveredNotifications24h:3,scheduledJobs:2,...overrides},[],local),
    sourceChecks:[{name:"项目发布记录",state:"late",poll:true,failed:true,lastAt:date,collectorId:id},
      {name:"产品更新日志",state:"late",poll:false,failed:false,lastAt:date,collectorId:null}],
    reliability:{actions:[],sends:[],sources:[{name:"项目发布记录",completeAt:date,observedAt:date,error:"SOURCE_UNAVAILABLE"}]},
    latency:[{eventId:"e",title:"日常数据更新失败",mode:"定时 5 分钟",happenedAt:null,receivedAt:date,triggeredAt:date,judgedAt:date,deliveredAt:date,shownAt:null,occurToFindMs:null,findToNotifyMs:630000,missing:["来源没给发生时间"]}],
  });
  let health=fixture(),groups=[],fail=false,calls=[];
  const group=(category,total,offset=0)=>({category,total,offset,items:Array.from({length:Math.min(total-offset,10)},(_,i)=>({
    id:category+(i+offset),operationId:category==="failed"?id:null,kind:"collector.poll",subject:category==="source"?"项目发布记录":"每日自动核对 "+(i+offset+1),updatedAt:date,scheduledAt:observedAt,expectedVersion:category==="failed"?8:null,ruleVersions:[1]}))});
  groups=[group("source",1),group("future",2)];
  let healthReads = 0;
  await page.route("**/api/monitor/health",r=>{healthReads++;return r.fulfill({json:health});});
  await page.route("**/api/monitor/health/issues*",r=>{
    if(fail) return r.abort();
    const offset=Number(new URL(r.request().url()).searchParams.get("offset"));
    return r.fulfill({json:{groups:groups.map(g=>offset&&g.category==="failed"?group(g.category,g.total,offset):g)}})
  });
  await page.route("**/api/monitor/chats/tasks/"+id,r=>r.fulfill({json:{title:"隔离数据",summary:"需要重新核对",updatedAt:date}}));
  await page.route("**/api/monitor/operations/"+id+"/retries",r=>{calls.push(r.request().postDataJSON());return r.fulfill({json:{}})});
  const screen=async(name,width=1144,height=859,scheme="light")=>{
    await page.setViewportSize({width,height});
    await page.emulateMedia({colorScheme:scheme,reducedMotion:"reduce"});
    await page.evaluate(()=>document.fonts.ready);
    if (shots) await page.screenshot({path:shots+"/"+name+".png",animations:"disabled"});
    console.log(name,await page.evaluate(()=>Array.from(document.querySelectorAll('.sheet-content,.hp-page')).map(e=>[e.scrollWidth-e.clientWidth,e.scrollHeight-e.clientHeight])));
    assert.equal(await page.evaluate(()=> Array.from(document.querySelectorAll('.sheet-content,.hp-page')).some(e=>e.scrollWidth>e.clientWidth+1)),false);
  };
  await page.goto(url+"/#health/overview");
  const refresh=async()=>{
    await page.reload();await page.locator(".hp-summary").waitFor();
    await page.getByText("正在读取运行明细…").waitFor({state:"hidden"});
  };
  await refresh();
  await page.locator('[data-record=source]').waitFor({state:"attached"});
  assert.doesNotMatch(await page.locator(".hp-summary").innerText(),/项需要关注|采集器/);
  assert.match(await page.locator(".hp-summary").innerText(),/项目发布记录、产品更新日志/);
  await screen('desktop');
  await screen('tablet',814,758);
  await screen('phone',390,844);
  await screen('mini',320,740,"dark");
  await page.setViewportSize({width:390,height:844});
  await click("查看失败记录");
  await page.getByText("项目发布记录",{exact:true}).first().waitFor();
  await screen("source",390,844);
  await page.setViewportSize({width:1144,height:859});
  await click("查看失败记录");
  await screen("sourcedesk");
  await page.locator('[data-section=sources] .hp-metrics>summary').click();
  await page.locator('[data-record=coverage]>summary').click();
  await page.locator('[data-section=sources]>summary').click();
  await page.locator('[data-section=jobs]>summary').focus();await page.keyboard.press('Enter');
  await page.locator('[data-record=future]>summary').click();
  await page.getByText("每日自动核对 2",{exact:true}).waitFor();
  await page.locator('[data-section=jobs]>summary').click();
  await page.locator('[data-section=notifications]>summary').click();
  await page.locator('summary').filter({hasText:"从发现到通知"}).click();
  await screen('timing',390,780,"dark");
  health=fixture({currentCollectorPollFailures:0,staleDataSources:0,collectorPollJobs24h:0,successfulCollectorPollJobs24h:0,collectorSuccessRate24h:null,unknownFreshnessDataSources:2,notifications24h:0,deliveredNotifications24h:0},{});
  health.sourceChecks=[]; groups=[];await refresh();await screen("unknown");
  health=fixture({currentCollectorPollFailures:0,staleDataSources:0},{assistant:"online"});
  health.sourceChecks=[{name:"GitHub · example/project · release",state:"paused",poll:true,collectorId:id,lastAt:date}];
  await refresh();await screen("paused",814,758);await screen("paused-small",320,740,"dark");
  assert.equal(await page.getByRole("link",{name:"查看监控"}).getAttribute("href"),"#monitors/rules/"+id);
  health.sourceChecks[0].state="fresh";
  await refresh();await screen("clear");
  assert.equal(await page.locator('.hp-page details[open]').count(),0);
  health=fixture({failedOperations:11,failedOperations24h:6,currentCollectorPollFailures:0,staleDataSources:0},{});
  groups=[group("failed",11),group("future",2)];
  await refresh();
  await click("查看失败记录");
  await click("查看结果");
  await page.getByText(/隔离数据/).waitFor();
  await click("下一页");
  await page.getByText("每日自动核对 11").waitFor();
  await click("上一页");
  await click("重新提交");
  await screen('retry',390,800);
  await click("取消");
  await click("重新提交");
  await page.locator('[data-section=jobs]>summary').click();
  await page.locator('[data-section=jobs]>summary').click();
  assert.equal(await page.getByText('确认重提').count(),0);
  await click("重新提交");
  await click("确认重提");
  await page.getByText("已重新排队",{exact:false}).waitFor();
  assert.equal(calls.length,1);assert.equal(calls[0].expectedVersion,8);assert.equal(calls[0].confirmResubmission,true);
  fail=true;await refresh();await page.getByRole("button",{name:"重新读取"}).waitFor();
  fail=false;await click("重新读取");await page.locator('[data-record=failed]').waitFor({state:"attached"});
  health=fixture({failedNotifications:2,unknownNotifications:2,unknownSubmissions:1,failedOperations:2,failedJobs:12,queuedJobs:3,currentUnavailableBots:1,openGaps:2,expiredLeases:3,botRateLimitedJobs:1,currentInvalidSourceCredentials:1});
  await refresh();await screen("many");
  await page.locator(".hp-more summary").click();
  await click("查看发送记录");
  await page.locator('button[aria-pressed=true]').filter({hasText:"送达异常"}).waitFor();
  // A background check must not move the reader or discard an open confirmation.
  await page.clock.install();
  health=fixture({currentCollectorPollFailures:0,staleDataSources:0},{assistant:"online"});
  health.sourceChecks=[{name:"文档更新",state:"paused",poll:true,collectorId:id,lastAt:date}];
  await page.goto(url+"/#health/overview");
  await refresh();
  await page.locator(".hp-summary h2").filter({hasText:"已暂停"}).waitFor();
  await page.locator('[data-section=sources]>summary').click();
  assert.equal(await page.getByRole("link",{name:"查看监控"}).count(),1);
  const before=healthReads;
  health.sourceChecks[0].state="fresh";
  const events=page.waitForResponse(r=>r.url().includes("/api/monitor/events"));
  await page.clock.fastForward(40_000);
  await events;
  assert.equal(healthReads,before);
  assert.equal(await page.locator('[data-section=sources][open]').count(),1);
  await page.locator('[data-section=sources]>summary').click();
  await page.clock.fastForward(40_000);
  await page.locator(".hp-summary p").filter({hasText:"监控按时更新"}).waitFor();
  assert.ok(healthReads>before);
  assert.deepEqual(errors,[]);
  console.log("PASS");
} finally {
  await browser?.close();
  await app?.close();
  await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
  await database.close();
}
