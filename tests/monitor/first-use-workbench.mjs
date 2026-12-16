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
  const { actor } = await (await page.request.get(new URL("/api/monitor/session", url).href)).json();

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
  await click("异常");
  await page.locator(".desk-reader .desk-suggestion").waitFor();
  assert.equal(await page.locator(".desk-reader .evidence-line").count(),3);
  if (process.env.MONITOR_VISUAL_CHECK) await page.screenshot({path:process.env.MONITOR_VISUAL_CHECK+"/active.png"});
  await click("记录处置");
  await page.getByLabel("处置说明").waitFor();
  await click("取消");
  assert.equal(await page.locator(".incident textarea").count(),0);
  await page.getByRole("button",{name:/^原始证据/}).click();
  const raw = page.locator(".log-entry.raw").first();
  await raw.locator("summary").click();
  await raw.getByText(/证据编号/).waitFor();
  await click("监控");
  await by("管理").waitFor();
  assert.equal(await page.getByRole("button",{name:/^新告警 /}).count(),0);
  if (process.env.MONITOR_VISUAL_CHECK) await page.screenshot({path:process.env.MONITOR_VISUAL_CHECK+"/rules.png"});
  await click("Bot 对话");
  await click("查看证据");
  await visible("站内通知 · 已送达");
  const reason = page.getByLabel("处置说明");
  for (const [mode, note, expected] of [["action","已排查网络","处置记录已保存。"],["recover","已重新连接","已报告恢复，等待复评。"]]) {
    await click("记录处置");
    await page.getByLabel("处置操作").selectOption(mode);
    await reason.fill(note);
    await click("保存记录");
    await visible(expected);
  }
  assert.equal(await reason.count(),0);
  await click("运行复评");
  await visible(/尚未确认恢复/);
  await visible(/本次复评没有新证据/);
  await click("异常信息");
  await click("模拟成功连接");
  await visible(/已提交模拟连接/);
  await processJobs("source.event.evaluate", evaluateSourceEvent);
  await click("关闭详情");
  await click("异常");
  const pending = page.locator(".desk-item").filter({hasText:"待复评"});
  await pending.waitFor();
  await page.setViewportSize({width:375,height:760});
  await pending.click();
  await by("运行复评").waitFor();
  assert.equal(await page.locator(".incident textarea").count(),0);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),375);
  await click("运行复评");
  await visible(/复评通过，告警已关闭/);
  await visible("没有要处理的异常");
  await processJobs("notification.deliver", deliverNotification);
  await page.setViewportSize({width:1320,height:850});
  await click("Bot 对话");
  await page.locator(".mb-chat-notice").filter({hasText:"连接已恢复"}).waitFor();
  assert.equal(await page.locator(".mb-chat-notice").count(),2);
  if (process.env.MONITOR_VISUAL_CHECK) await page.screenshot({path:process.env.MONITOR_VISUAL_CHECK+"/pin-events.png"});
  await send("帮我查一下今天已关闭的告警");
  await visible(/原告警依据 · 3 次连接失败/);
  assert.equal((await text()).match(/\d\d:\d\d:\d\d、\d\d:\d\d:\d\d、\d\d:\d\d:\d\d/g)?.at(-1), times[0]);
  await click("异常");
  await visible("没有要处理的异常");
  await click("全部异常");
  await page.locator(".desk-item").first().click();
  await visible("站内通知 · 已送达");
  if(process.env.MONITOR_VISUAL_CHECK) await page.screenshot({path:process.env.MONITOR_VISUAL_CHECK+"/desk.png"});
  await click("问 Bot");
  await page.locator(".mb-mine").filter({hasText:"请解释告警"}).first().waitFor();
  await page.locator(".mb-stream").getByText(/原告警依据/).first().waitFor();
  await click("系统健康");
  await page.locator(".health-metrics").getByText("2 / 2",{exact:true}).waitFor();
  await click("通知回执");
  await visible(/连接已恢复 · demo-user-02/);
  assert.equal((await text()).match(/已核实报告后/g)?.length, 1);
  assert.deepEqual(errors, []);
  console.log("PASS: onboarding, scheduled collection, cross-chat alert, evidence, recovery gate and separate receipts");
} finally {
  await browser?.close();
  await app?.close();
  await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
  await database.close();
}
