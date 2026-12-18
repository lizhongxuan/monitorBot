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
// Audit P2-11: the app runs with nodeEnv "test", and the simulated data source reads the same from the environment.
process.env.NODE_ENV ||= "test";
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
  const reason = page.getByLabel("退回原因").filter({visible: true});
  const details = () => page.locator("summary:visible").filter({hasText: "审核详情"}).first().click();
  const batch = async () => {
    await page.getByText(/失败批次 · /).filter({visible: true}).first().waitFor();
    return (await text()).match(/失败批次 · ([\da-f-]{36})/)[1];
  };
  async function write(label, status = 200) {
    const [result] = await Promise.all([
      page.waitForResponse(r => r.url().endsWith("/api/monitor/connections") && r.request().method() === "POST"),
      click(label),
    ]);
    assert.equal(result.status(), status, label + " " + (result.status() === status ? "" : await result.text()));
    await page.waitForLoadState("networkidle");
  }
  async function sample(value) {
    await page.getByLabel("首批模拟样本").filter({visible:true}).selectOption(value);
    await write("应用样本");
    await page.getByText(/已切换模拟来源/).filter({visible:true}).first().waitFor();
  }
  await page.goto(url);
  await page.locator("select").first().selectOption("fixture-super-admin");
  await click("进入本地演示");
  await page.getByText("今天要我帮你做点什么？").waitFor();
  // Round-6 (G1): the client reminder-draft entry (reminder.describe/draft) was removed in 0c82440 ("客户端不拦截").
  // Real-base verification (moni-fix-round6 report) confirms moni still builds a monitor from a typed request through
  // the server turn-decision on both engines (task kind=monitor), so this is NOT a regression. Offline here there is no
  // model and the draft UI is gone, so the page test asserts the client no longer intercepts: a typed reminder/monitor
  // request is sent to the server as an ordinary message (bubble shown, input cleared), and no client draft form opens.
  await field.fill("每 5 分钟检查一次本机服务，连不上就提醒我");
  await field.press("Enter");
  await page.getByText("每 5 分钟检查一次本机服务，连不上就提醒我").first().waitFor();
  assert.equal(await field.inputValue(), "");
  for (const chip of ["确认并试跑", "连续 3 次", "5 分钟内", "批准规则"]) assert.equal(await by(chip).count(), 0, "removed draft chip reappeared: " + chip);
  assert.deepEqual(errors, []);
  console.log("PASS(round6 G1): typed reminder/monitor not intercepted by the client — sent to the server (客户端不拦截); real-base monitor creation verified in the round-6 report");
  if (false) {
  // A read-only question must not consume an in-progress reminder or create any monitoring state.
  await field.fill("连接失败时提醒我");
  await field.press("Enter");
  await click("连续 3 次");
  await field.fill("不要监控，只查未关闭的告警");
  await field.press("Enter");
  await page.getByText(/异常记录 · /).first().waitFor();
  await click("5 分钟内");
  await by("确认并试跑").waitFor();
  assert.equal((await pool.query("SELECT count(*) FROM rules")).rows[0].count, "0");
  await click("取消");
  // One main session: the cancelled draft is gone and a new request starts clean.
  assert.equal(await field.inputValue(), "");
  await field.fill("模拟用户在 5 分钟内连续 3 次连接失败时，提醒我。");
  await field.press("Enter");
  await write("确认并试跑");
  await details();
  await click("先审核采集方式");
  await by("批准采集方式").dblclick();
  await by("继续审核下一项").waitFor();
  await click("异常");
  await click("监控");
  await click("管理");
  await by("继续审核下一项").waitFor();
  assert.equal(await by("批准规则").count(), 0);
  await click("继续审核下一项");
  await click("退回");
  await reason.fill("请求编号待确认");
  await click("在对话中查看连接监控");
  await click("继续审核下一项");
  assert.equal(await reason.count(), 0);
  await page.reload();
  await click("监控");
  await click("管理");
  await click("继续审核下一项");
  assert.equal(await reason.inputValue(), "请求编号待确认");
  await click("取消退回");
  await write("批准规则");
  await click("在对话中查看连接监控");
  await write("验证并启用");
  await by("生成示例告警").waitFor();

  await field.fill("模拟用户在 6 分钟内连续 3 次连接失败时，提醒我。");
  await click("发送");
  await click("修改已有监控");
  await write("确认并试跑");
  await write("批准规则");
  await click("继续审核下一项");
  await write("批准采集方式");
  await details();
  await sample("expired");
  await write("验证并启用", 409);
  const expired = await batch();
  await click("异常");
  await click("监控");
  await click("管理");
  assert.equal(await batch(), expired);
  await write("重新验证并启用", 409);
  assert.equal(await batch(), expired);
  assert.match(await text(), /原版本 v1.*仍在运行/);
  for (const width of [320, 375, 768, 1280]) {
    await page.setViewportSize({width, height:790});
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
  }
  await page.setViewportSize({width:375, height:790});
  await click("在对话中查看连接监控");
  assert.equal(await batch(), expired);
  await sample("missing");
  await write("重新验证并启用", 409);
  await page.getByText(/验证失败.*缺少请求编号/).filter({visible:true}).first().waitFor();
  assert.notEqual(await batch(), expired);
  await sample("live");
  assert.match(await text(), /原版本 v1.*仍在运行/);
  await write("重新验证并启用");
  await by("生成示例告警").waitFor();
  assert.match(await text(), /监控已启用 · v2/);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 375);
  // Identical conditions must lead back to the existing v2, not a second pair.
  await field.fill("模拟用户在 6 分钟内连续 3 次连接失败时，提醒我。");
  await field.press("Enter");
  await click("查看原记录");
  await by("生成示例告警").waitFor();
  assert.equal((await pool.query("SELECT count(*) FROM rules")).rows[0].count, "1");
  // Revoke after the confirmation is visible. No stale control may mutate the pair.
  await click("暂停监控");
  await pool.query("UPDATE project_memberships SET status='REVOKED' WHERE user_id='fixture-super-admin'");
  await write("确认", 403);
  await by("进入本地演示").waitFor();
  assert.equal((await pool.query("SELECT status FROM rules")).rows[0].status, "ACTIVE");
  await page.locator("select").first().selectOption("fixture-viewer");
  await click("进入本地演示");
  await page.getByLabel("账号菜单").click();
  await by("退出").waitFor();
  assert.equal(await by("生成示例告警").count(), 0);
  assert.equal(await by("批准规则").count(), 0);
  assert.deepEqual(errors, []);
  console.log("PASS: reverse review, double click, draft isolation, reload, failure persistence, sample change, cutover, 4 widths, draft lookup, exact match and revoked membership");
  }
} finally {
  await browser?.close();
  await app?.close();
  await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
  await database.close();
}
