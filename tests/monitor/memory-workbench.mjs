// PA-08 browser check on the real server and database: preferences are added,
// changed and deleted in 我的设置 · 偏好 (定法 23) and survive a server restart; a habit shows
// its streak, a delegation shows its three bases, per-use actions say they are
// always confirmed, and forgetting removes the habit.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { Pool } from "pg";
import { createMonitorApp } from "../../server/main.ts";
import { seedLocalFixture } from "../../server/monitor/seed.ts";
import { isDisposableTestDatabaseUrl } from "../../server/monitor/test-database.ts";
import { MonitorDatabase, applyMigrations } from "../../server/monitor/store/index.ts";
import { delegationFor } from "../../server/monitor/memory/decisions.ts";

const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL;
assert(isDisposableTestDatabaseUrl(databaseUrl) && /[_-]test$/i.test(new URL(databaseUrl).pathname),
  "Set MONITOR_TEST_DATABASE_URL to a loopback test database ending in _test.");
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || "playwright");
const shots = process.env.MONITOR_PA08_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
const schema = "memory_" + randomUUID().replaceAll("-", "");
const options = "-c search_path=" + schema;
let pool = new Pool({ connectionString: databaseUrl, options });
let database = new MonitorDatabase(pool);
const owner = { organizationId: "00000000-0000-4000-8000-000000000001", projectId: "00000000-0000-4000-8000-000000000101", userId: "fixture-super-admin" };
let browser, app, port = 0;

async function startServer() {
  app = await createMonitorApp({ database, config: {
    nodeEnv: "test", host: "127.0.0.1", port: 0, databaseUrl, localFixtureAuth: true,
    sessionSecret: "pa08-memory-workbench-secret-0123456789abcdef", botApiRateLimit: 10, botApiRateWindowMs: 60000,
  } });
  const url = await app.listen({ host: "127.0.0.1", port });
  port = Number(new URL(url).port);
  return url;
}

try {
  await pool.query("CREATE SCHEMA " + schema);
  await applyMigrations(pool);
  await seedLocalFixture(pool);
  const url = await startServer();
  browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || "chrome", headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(6500);
  await page.goto(url);
  await page.locator("select").first().selectOption("fixture-super-admin");
  await page.getByRole("button", { name: "进入本地演示", exact: true }).click();
  await page.getByLabel("给 moni 发消息").waitFor();

  // Three explicit answers to three independent matters (one submitted twice), then a delegation inside the scope.
  const csrf = (await (await page.request.get(url + "/api/monitor/session")).json()).csrfToken;
  const post = (path, data) => page.request.post(url + "/api/monitor/memory" + path, { headers: { "x-csrf-token": csrf }, data });
  const habit = { project: "orders", action: "question.export-format", conditions: { source: "erp" }, impact: "task-folder" };
  for (const item of ["S1", "S2", "S2", "S3"]) assert((await post("/decisions", { pattern: habit, itemRef: item, choice: "CSV" })).ok());
  const merge = { project: "orders", action: "code.merge", impact: "main" };
  for (const item of ["PR-1", "PR-2", "PR-3"]) await post("/decisions", { pattern: merge, itemRef: item, choice: "同意合并" });
  const auto = { decision: "auto", reason: "在任务文件夹内", grantIds: [] };
  const delegated = await database.transaction(owner, tx => delegationFor(tx, auto, { action: { kind: "develop" }, pattern: habit, itemRef: "S4" }));
  assert.equal(delegated.delegate, true);
  const mergeFourth = await database.transaction(owner, tx => delegationFor(tx, auto, { action: { kind: "code.merge" }, pattern: merge, itemRef: "PR-4" }));
  assert.equal(mergeFourth.delegate, false);

  // 定法 23: preferences have one home, 「我的设置 · 偏好」; Bot 设置 keeps the decision habits and links there.
  const openSettings = async () => {
    await page.evaluate(() => { location.hash = "#chat/main"; });
    await page.getByLabel("给 moni 发消息").waitFor();
    // Design round 11: no moni pill in the head; Bot 设置 is under 会话设置.
    await page.getByRole("button", { name: "会话设置" }).click();
    await page.locator("dialog[open]").getByRole("button", { name: "Bot 设置" }).click();
    const dialog = page.getByRole("dialog", { name: "Bot 设置" });
    await dialog.getByLabel("记忆与偏好").waitFor();
    return dialog;
  };
  const openPrefs = async () => {
    const memory = (await openSettings()).getByLabel("记忆与偏好");
    await memory.getByText("偏好在「我的设置」里改。").waitFor();
    assert.equal(await memory.getByLabel("偏好列表").count(), 0, "Bot 设置 no longer edits preferences");
    await memory.getByRole("button", { name: "去「我的设置 · 偏好」" }).click();
    const prefs = page.locator(".mine-prefs");
    await prefs.waitFor();
    return prefs;
  };
  let mine = await openPrefs();
  await mine.getByText(/还没有记下偏好。/).waitFor();

  // Add, then change, a preference.
  await mine.getByRole("button", { name: "新增", exact: true }).click();
  await mine.getByLabel("名称").fill("报表格式");
  await mine.getByLabel("内容").fill("CSV，带表头");
  await mine.getByRole("button", { name: "保存", exact: true }).click();
  const prefs = mine.getByLabel("偏好列表");
  await prefs.getByText("CSV，带表头").waitFor();
  assert.match(await prefs.innerText(), /报表格式[\s\S]*全部项目/);
  await prefs.getByRole("button", { name: "修改", exact: true }).click();
  await mine.getByLabel("内容").fill("Excel");
  await mine.getByLabel("适用项目").fill("orders");
  await mine.getByRole("button", { name: "保存", exact: true }).click();
  await prefs.getByText("Excel").waitFor();
  assert.match(await prefs.innerText(), /项目 orders/);
  if (shots) await page.screenshot({ path: shots + "/mine-prefs.png" });

  // The habit (in Bot 设置, in words, no internal codes): streak, delegation and its three bases; merges are always confirmed.
  let settings = await openSettings();
  const habits = settings.getByLabel("习惯决定列表");
  const exportRow = habits.locator(".memory-pattern").filter({ hasText: "S4" });
  await exportRow.getByText("已连续 3 次选「CSV」，下次在授权内照办").waitFor();
  assert.match(await exportRow.innerText(), /适用「orders」这类任务 · 只动任务自己的文件夹 · 带附加条件/);
  assert.doesNotMatch(await habits.innerText(), /question\.export-format|code\.merge/);
  await exportRow.getByText(/代办 · S4 · 选「CSV」/).waitFor();
  await exportRow.getByRole("button", { name: "依据 3 项" }).click();
  assert.deepEqual((await exportRow.getByLabel("代办依据").locator("li").allInnerTexts()).map(t => t.split(" · ")[0]), ["S3", "S2", "S1"]);
  const mergeRow = habits.locator(".memory-pattern").filter({ hasText: "PR-1" });
  await mergeRow.getByText("这类操作每次都由你确认").waitFor();
  if (shots) await settings.screenshot({ path: shots + "/bot-settings-memory.png" });
  await page.keyboard.press("Escape");

  // Restart the server on the same database and port: everything is still there.
  await app.close();
  await database.close();
  pool = new Pool({ connectionString: databaseUrl, options });
  database = new MonitorDatabase(pool);
  await startServer();
  await page.reload();
  await page.getByLabel("给 moni 发消息").waitFor();
  mine = await openPrefs();
  await mine.getByLabel("偏好列表").getByText("Excel").waitFor();

  // Delete the preference (asks once).
  await mine.getByRole("button", { name: "删除偏好 报表格式" }).click();
  await mine.getByRole("button", { name: "确认删除" }).click();
  await mine.getByText(/还没有记下偏好。/).waitFor();

  // Forget the habit (two steps); the merge habit stays.
  settings = await openSettings();
  const after = settings.getByLabel("习惯决定列表");
  await after.locator(".memory-pattern").filter({ hasText: "S4" }).waitFor();
  await after.locator(".memory-pattern").filter({ hasText: "S4" }).getByRole("button", { name: /^忘记/ }).click();
  await settings.getByText("忘记后不再沿用，也不会从旧记录恢复。").waitFor();
  await settings.getByRole("button", { name: "确认忘记" }).click();
  await after.locator(".memory-pattern").filter({ hasText: "S4" }).waitFor({ state: "detached" });
  await after.locator(".memory-pattern").filter({ hasText: "PR-1" }).waitFor();
  const again = await database.transaction(owner, tx => delegationFor(tx, auto, { action: { kind: "develop" }, pattern: habit, itemRef: "S5" }));
  assert.equal(again.delegate, false);

  // Narrow screen: the dialog fits.
  await page.setViewportSize({ width: 390, height: 844 });
  await settings.waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  if (shots) await page.screenshot({ path: shots + "/390-bot-settings-memory.png" });
  assert.deepEqual(errors, []);
  console.log("PASS: preference add/change/delete in 我的设置 across a server restart, habits in words with streak, delegation and three bases, merges always confirmed, forget");
} finally {
  await browser?.close();
  await app?.close();
  await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
  await database.close();
}
