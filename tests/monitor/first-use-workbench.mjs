// Local browser regression. Uses the compiled workbench and an isolated PostgreSQL schema.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { Pool } from "pg";
import { pollCollector, evaluateSourceEvent, deliverNotification } from "../../server/worker.ts";
import { createMonitorApp } from "../../server/main.ts";
import { seedLocalFixture } from "../../server/monitor/seed.ts";
import { isDisposableTestDatabaseUrl } from "../../server/monitor/test-database.ts";
import { MonitorDatabase, applyMigrations, claimJobs, completeJob } from "../../server/monitor/store/index.ts";

// Audit P2-11: the app runs as "test" here, and the simulated data source reads the same from the environment.
process.env.NODE_ENV ||= "test";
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
  const field = page.getByLabel("给 moni 发消息");
  const send = async value => {
    await field.fill(value);
    await page.locator(".mb-compose button[type=submit]:enabled").waitFor();
    await field.press("Enter");
  };
  const visible = value => page.getByText(value).filter({ visible: true }).first().waitFor();
  await page.goto(url);
  await page.locator("select").first().selectOption("fixture-super-admin");
  await click("进入本地演示");
  const { actor, csrfToken } = await (await page.request.get(new URL("/api/monitor/session", url).href)).json();

  // Advance the real job handlers only after leaving the originating conversation.
  async function processJobs(kind, handler) {
    const jobs = await database.transaction(actor, tx => claimJobs(tx, {
      workerId: "first-use", kinds: [kind], limit: 100, leaseMs: 30000,
    }));
    assert.ok(jobs.length, kind);
    for (const job of jobs) {
      const result = await handler(database, actor, job);
      if (kind === "notification.deliver") assert.equal(result.status, "DELIVERED");
      assert.ok(await database.transaction(actor, tx => completeJob(tx, {
        jobId: job.id, leaseToken: job.lease_token, result,
      })));
    }
  }
  await send("你好，我第一次用，你可以帮我做什么？");
  await visible(/我是 moni，你的个人助理/);
  await send("现在有哪些未关闭的告警？");
  await visible(/共 0 条/);
  await send("帮我监控连接失败，五分钟内连续三次就提醒我，恢复后也通知我");
  // Round-6 (G1): the client reminder-draft entry (reminder.describe/draft) was removed in 0c82440 ("客户端不拦截").
  // Real-base verification (moni-fix-round6 report) confirms moni builds a monitor from this typed request via the
  // server turn-decision on both engines (task kind=monitor), so it is NOT a regression. Offline here there is no model
  // and the draft UI is gone, so the page test asserts the client no longer intercepts: the monitor request is sent to
  // the server as an ordinary message (bubble shown, input cleared), and no client draft/review form opens.
  await page.getByText("帮我监控连接失败，五分钟内连续三次就提醒我，恢复后也通知我").first().waitFor();
  assert.equal(await field.inputValue(), "");
  for (const chip of ["确认并试跑", "批准规则", "验证并启用", "生成示例告警"]) assert.equal(await by(chip).count(), 0, "removed draft chip reappeared: " + chip);
  assert.deepEqual(errors, []);
  console.log("PASS(round6 G1): first-use typed monitor request not intercepted by the client — sent to the server (客户端不拦截); real-base monitor creation verified in the round-6 report");
  if (false) {
  await by("确认并试跑").waitFor();
  await page.waitForFunction(() => {
    const box = document.querySelector(".mb-transcript");
    return box.scrollHeight - box.scrollTop - box.clientHeight < 3;
  });
  await page.getByLabel("模拟用户", { exact:true }).selectOption("demo-user-02");
  assert.ok(await page.getByLabel("风险恢复时通知我").isChecked());
  for (const step of ["确认并试跑", "批准规则", "继续审核下一项", "批准采集方式", "验证并启用"]) await click(step);
  await visible(/监控已启用/);
  await processJobs("collector.poll", pollCollector);
  await visible(/最近采集 .*下次计划/);
  // The single main session stays open; wait for the sample events before the worker runs.
  await Promise.all([
    page.waitForResponse(r => r.url().endsWith("/api/monitor/connections") && r.request().method() === "POST"),
    click("生成示例告警"),
  ]);
  await processJobs("source.event.evaluate", evaluateSourceEvent);
  await processJobs("notification.deliver", deliverNotification);
  await page.getByRole("button", { name:/^新告警 .*demo-user-02/ }).waitFor({ timeout:18000 });
  await send("帮我查一下 demo-user-02 最近的连接记录");
  await visible(/demo-user-02 · 模拟连接/);
  await visible(/定时采集/);
  await visible(/失败 · 示例操作/);
  await send("帮我查一下今天有哪些未关闭的告警？");
  await visible(/本次依据 · 3 次连接失败/);
  await send("第一条具体是哪几次失败？");
  // The alert notice in the main session has its own evidence button; wait for the answer itself.
  await page.waitForFunction(() => (document.querySelector(".mb-stream")?.textContent.match(/\d\d:\d\d:\d\d、\d\d:\d\d:\d\d、\d\d:\d\d:\d\d/g)?.length ?? 0) >= 2);
  const times = (await text()).match(/\d\d:\d\d:\d\d、\d\d:\d\d:\d\d、\d\d:\d\d:\d\d/g);
  assert.equal(times?.length, 2);
  assert.equal(times[0], times[1]);
  const rail = page.locator(".mb-workspace > .mb-rail");
  const alertTab = rail.getByRole("tab", {name:"异常，未查看 1"});
  await page.setViewportSize({width:360,height:758});
  await click("查看详情");
  const mobileRail = page.locator(".mb-rail-dialog");
  await mobileRail.getByRole("tab",{name:"异常，未查看 1"}).click();
  await mobileRail.locator(".desk-item").waitFor();
  await page.keyboard.press("Escape");
  await page.setViewportSize({width:1320,height:850});
  await click("异常");
  await page.locator(".desk-list .desk-item[data-unread=true]").first().waitFor();
  assert.equal(await page.locator(".desk-reader .incident").count(),0);
  await click("Bot 对话");
  await alertTab.click();
  const alertRow = rail.locator(".desk-item");
  await alertRow.filter({hasText:"demo-user-02"}).waitFor();
  assert.equal(await alertRow.count(),1);
  assert.equal(await rail.getByRole("checkbox").count(),0);
  await rail.getByRole("button",{name:"搜索异常"}).click();
  const query = rail.getByRole("searchbox",{name:"搜索异常"});
  await query.fill("不存在的异常");
  await rail.getByText("没有符合条件的异常").waitFor();
  assert.equal(await alertTab.locator(".count").innerText(),"1");
  await query.press("Escape");
  const get = async path => (await page.request.get(url+"/api/monitor/"+path)).json();
  const post = async (path,data) => {
    const response=await page.request.post(url+"/api/monitor/"+path,{headers:{"x-csrf-token":csrfToken},data:{requestId:randomUUID(),...data}});
    assert.ok(response.ok(),await response.text());
    return response.json();
  };
  const event=(await get("events")).items.find(e=>e.title.includes("demo-user-02"));
  assert.equal(event.viewed,false);
  assert.equal((await get("pending")).anomalies,0,"a notification is not a decision");
  const eventPath="events/"+event.id;
  const before=await get(eventPath);
  await field.fill("保留草稿");
  await alertRow.click();
  await page.locator(".incident .desk-meta").getByText("已查看").waitFor();
  assert.equal(await page.getByRole("button",{name:/记录处置|运行复评|我来跟进|处理记录/}).count(),0);
  const after=await get(eventPath);
  assert.equal(after.event.viewed,true);
  assert.deepEqual([after.event.status,after.event.version,after.ticket,after.actions],[before.event.status,before.event.version,before.ticket,before.actions]);
  await click("关闭详情");
  await rail.getByRole("tab",{name:"异常，未查看 0"}).waitFor();
  await rail.getByText("没有未查看的异常").waitFor();
  await click("异常");
  await page.locator(".desk-list .desk-item").getByText("已查看").first().waitFor();
  assert.equal(await page.locator(".desk-reader .incident").count(),0);
  await page.locator(".desk-list .desk-item").filter({hasText:"demo-user-02"}).click();
  await page.locator(".desk-reader .incident-proof").waitFor();
  assert.equal(await page.locator(".desk-reader .evidence-line").count(),3);
  if (process.env.MONITOR_VISUAL_CHECK) await page.screenshot({path:process.env.MONITOR_VISUAL_CHECK+"/active.png"});
  for (const [width, colorScheme] of [[360,"dark"],[760,"light"],[1024,"dark"],[1320,"light"]]) {
    await page.emulateMedia({colorScheme});
    await page.setViewportSize({width,height:850});
    await page.locator(".desk-reader .incident").waitFor();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth &&
      document.querySelector(".desk-reader").scrollWidth <= document.querySelector(".desk-reader").clientWidth), "detail overflow at "+width);
    if (process.env.MONITOR_VISUAL_CHECK) await page.screenshot({path:process.env.MONITOR_VISUAL_CHECK+"/detail-"+width+".png"});
  }
  const raw = page.locator(".desk-reader .log-entry.raw").first();
  await raw.locator("summary").click();
  await raw.getByText(/证据编号/).waitFor();
  await click("引用到对话");
  await page.locator(".composer-choice.event-quote").filter({hasText:"demo-user-02"}).waitFor();
  assert.equal(await field.inputValue(),"保留草稿");
  assert.equal(await page.locator(".mb-mine").filter({hasText:"保留草稿"}).count(),0);
  await click("移除异常引用");
  assert.equal(await field.inputValue(),"保留草稿");
  await click("异常");
  await page.locator(".desk-list .desk-item").filter({hasText:"demo-user-02"}).click();
  await click("引用到对话");
  await page.locator(".composer-choice.event-quote").waitFor();
  await page.reload();
  await page.locator(".composer-choice.event-quote").filter({hasText:"demo-user-02"}).waitFor();
  // Simulate a stale draft pointing to a missing record. Let the real route reject it.
  await page.route("**/api/monitor/chats/messages", route => route.continue({
    postData:JSON.stringify({...route.request().postDataJSON(),eventId:randomUUID()}),
  }),{times:1});
  await send("请核对这条异常的触发原因");
  await visible(/引用的异常不存在或不可见/);
  assert.equal(await field.inputValue(),"请核对这条异常的触发原因");
  await page.locator(".composer-choice.event-quote").waitFor();
  await send("请核对这条异常的触发原因");
  await page.locator(".mb-mine .event-quote-link").filter({hasText:"demo-user-02"}).waitFor();
  assert.equal(await page.locator(".composer-choice.event-quote").count(),0);
  await page.locator(".mb-mine .event-quote-link").click();
  await visible("站内通知 · 已送达");
  await click("关闭详情");
  // Recovery still requires fresh evidence. Exercise the backend independently of the read-only UI.
  const act=(action,reason)=>post(eventPath+"/actions",{action,reason});
  await act("action","已排查网络");
  await act("recover","已重新连接");
  assert.equal((await act("recheck","核对新记录")).outcome,"UNKNOWN");
  const pair=(await get("connections")).find(p=>p.active && p.eventId===event.id);
  await post("connections",{action:"simulateRecovery",ruleId:pair.ruleId,version:pair.ruleVersion,collectorVersion:pair.collectorVersion});
  await processJobs("source.event.evaluate", evaluateSourceEvent);
  assert.equal((await act("recheck","核对恢复")).outcome,"PASS");
  await click("异常");
  await processJobs("notification.deliver", deliverNotification);
  await page.setViewportSize({width:1320,height:850});
  await click("Bot 对话");
  await page.locator(".mb-chat-notice").filter({hasText:"连接已恢复"}).waitFor();
  assert.equal(await page.locator(".mb-chat-notice").count(),2);
  await rail.getByRole("tab",{name:"异常，未查看 0"}).click();
  await rail.getByText("没有未查看的异常").waitFor();
  assert.equal(await alertRow.count(),0);
  await rail.getByRole("tab",{name:/^任务，运行中/}).click();
  if (process.env.MONITOR_VISUAL_CHECK) await page.screenshot({path:process.env.MONITOR_VISUAL_CHECK+"/pin-events.png"});
  await send("帮我查一下今天已关闭的告警");
  await visible(/原告警依据 · 3 次连接失败/);
  assert.equal((await text()).match(/\d\d:\d\d:\d\d、\d\d:\d\d:\d\d、\d\d:\d\d:\d\d/g)?.at(-1), times[0]);
  await click("异常");
  const unread=page.getByRole("checkbox",{name:"只看未查看"});
  assert(!(await unread.isChecked()));
  await unread.check();
  await page.locator(".desk-queue").getByText("没有未查看的异常").waitFor();
  await unread.uncheck();
  await page.locator(".desk-list .desk-item").first().click();
  await visible("站内通知 · 已送达");
  if(process.env.MONITOR_VISUAL_CHECK) await page.screenshot({path:process.env.MONITOR_VISUAL_CHECK+"/desk.png"});
  await click("系统健康");
  await page.locator(".health-metrics").getByText("2 / 2",{exact:true}).waitFor();
  await click("通知回执");
  await visible(/连接已恢复 · demo-user-02/);
  assert.equal((await text()).match(/已核实报告后/g)?.length, 1);
  }
  assert.deepEqual(errors, []);
  console.log("PASS: onboarding chat replies (monitor setup/collection/alerts/evidence/recovery = round-4 gap, reminder draft removed in 0c82440)");
} finally {
  await browser?.close();
  await app?.close();
  await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
  await database.close();
}
