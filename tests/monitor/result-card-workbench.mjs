// 2026-12-17 browser regression (user screenshot: "结果 · 可以 · 未完成" stuck above the input after every message):
// a task's result card is a message of the main session at the time it was made. Two messages sent after it go
// below it, and the card never comes back under the newest message. The server, login and chat are real; only the
// reminder list is mocked with the contract shape (its task already renamed by moni).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { Pool } from "pg";
import { createMonitorApp } from "../../server/main.ts";
import { seedLocalFixture } from "../../server/monitor/seed.ts";
import { isDisposableTestDatabaseUrl } from "../../server/monitor/test-database.ts";
import { MonitorDatabase, applyMigrations } from "../../server/monitor/store/index.ts";

process.env.NODE_ENV ||= "test";
const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL;
assert(isDisposableTestDatabaseUrl(databaseUrl) && /[_-]test$/i.test(new URL(databaseUrl).pathname),
  "Set MONITOR_TEST_DATABASE_URL to a loopback test database ending in _test.");
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || "playwright");
const shots = process.env.MONITOR_RESULT_CARD_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
const schema = "card_" + randomUUID().replaceAll("-", "");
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
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.setDefaultTimeout(8000);
  const reminder = { id: "00000000-0000-4000-8000-000000000950", kind: "RESULT", state: "SHOWN", title: "处理监控审批卡住 · 未完成",
    body: "按你的决定结束，验收未通过", eventId: null, notificationId: null,
    task: { id: "00000000-0000-4000-8000-000000000001", receipt: "T-000001", revision: 1, title: "处理监控审批卡住" },
    createdAt: new Date(Date.now() - 60_000).toISOString(), shownAt: null, readAt: null, showAttempts: 1, lastShowError: null };
  // R3 P2-3: later in this run a second result, whose file changed after the pass, asks which one to use.
  const changed = { ...reminder, id: "00000000-0000-4000-8000-000000000951", title: "按客户取最新行 · 验收后被改过",
    body: "result.json 在验收后被改过，现在这份没核对过，没按完成交给你。下面「打开」的是通过验收的那份。要用哪份跟我说一声。",
    task: { id: "00000000-0000-4000-8000-000000000002", receipt: "T-000002", revision: 1, title: "按客户取最新行" },
    files: [{ name: "result.json", href: "/api/monitor/tasks/00000000-0000-4000-8000-000000000002/result-file?revision=1&path=result.json" }],
    choice: { revision: 1, options: ["用通过验收的那份", "用现在这份"] } };
  let withChoice = false;
  const picks = [];
  await page.route(/\/api\/monitor\/tasks\/[^/]+\/result-choice$/, route => {
    picks.push(route.request().postDataJSON());
    return route.fulfill({ json: { task: null } });
  });
  await page.route(/\/api\/monitor\/reminders(\/.*)?(\?.*)?$/, route => /\/(shown|read)$/.test(new URL(route.request().url()).pathname)
    ? route.fulfill({ json: reminder }) : route.fulfill({ json: { items: withChoice ? [changed] : [reminder], unread: 1 } }));
  await page.goto(url);
  await page.locator("select").first().selectOption("fixture-super-admin");
  await page.getByRole("button", { name: "进入本地演示", exact: true }).click();
  const field = page.getByLabel("给 moni 发消息");
  await field.waitFor();
  const card = page.locator(".mb-reminder.is-result");
  await card.waitFor();
  assert.match(await card.innerText(), /处理监控审批卡住 · 未完成/);
  assert.deepEqual(await card.getByRole("button").evaluateAll(nodes => nodes.map(n => n.getAttribute("aria-label"))), ["复制消息", "引用消息"]);
  assert.doesNotMatch(await card.innerText(), /可以 · 未完成/);

  // What follows the card in the transcript, in DOM (= reading) order.
  const after = () => page.evaluate(() => {
    const all = [...document.querySelectorAll(".mb-transcript .mb-reminder.is-result, .mb-transcript .mb-mine, .mb-transcript .mb-reply")];
    const i = all.findIndex(e => e.classList.contains("mb-reminder"));
    return { index: i, last: all.length - 1, later: all.slice(i + 1).filter(e => e.classList.contains("mb-mine")).map(e => e.textContent.trim()) };
  });
  for (const [n, text] of [[1, "你能帮我做什么?"], [2, "你都记得什么"]]) {
    await field.fill(text);
    await field.press("Enter");
    await page.locator(".mb-mine").filter({ hasText: text }).waitFor();
    await page.waitForFunction(n => document.querySelectorAll(".mb-transcript .mb-reply").length >= n, n, { timeout: 15000 });
    const at = await after();
    assert.equal(at.later.length, n, `after message ${n} the card stays above the ${n} new message(s): ${JSON.stringify(at)}`);
    assert.ok(at.index < at.last, "the card is not the last thing in the chat");
    if (shots) await page.screenshot({ path: `${shots}/1440-after-${n}.png` });
  }
  assert.equal(await card.count(), 1, "one card, never repeated at the bottom");
  // The 回到最新 / 等你决定 row above the input holds no result card.
  assert.equal(await page.locator(".mb-compose .mb-reminder").count(), 0);
  // Scrolled up to the card, then back to the newest: the card scrolls with the chat.
  await card.scrollIntoViewIfNeeded();
  await page.locator(".mb-latest").click().catch(() => undefined);
  if (shots) await page.screenshot({ path: `${shots}/1440-latest.png` });
  for (const width of [760, 360]) {
    await page.setViewportSize({ width, height: 800 });
    await card.scrollIntoViewIfNeeded();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    if (shots) await page.screenshot({ path: `${shots}/${width}-card.png` });
  }
  // R3 P2-3: changed after the pass, the card asks which one to use; a click picks it and the card says so.
  withChoice = true;
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.reload();
  const asking = page.locator(".mb-reminder.is-result").filter({ hasText: "验收后被改过" });
  await asking.waitFor();
  assert.match(await asking.innerText(), /打开 result\.json/);
  await asking.getByRole("button", { name: "用通过验收的那份", exact: true }).click();
  await asking.getByText("你选了：用通过验收的那份").waitFor();
  assert.deepEqual(picks, [{ revision: 1, use: "passed" }]);
  assert.equal(await asking.getByRole("button", { name: "用现在这份", exact: true }).count(), 0);
  if (shots) await page.screenshot({ path: `${shots}/1440-changed-picked.png` });
  assert.deepEqual(errors, []);
  console.log("PASS: result card stays in the time line after two messages, never pinned under the newest message, renamed task title, 1440/760/360; a result changed after its pass asks which one to use");
} finally {
  await browser?.close();
  await app?.close();
  await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
  await database.close();
}
