// Built personal workbench, disposable PostgreSQL, no model calls. Pass two
// local receipt directories to exercise the real comparison after a trial.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool } from "pg";
import { chromium } from "playwright";
import { loadConfig } from "../../server/config.ts";
import { createMonitorApp } from "../../server/main.ts";
import { issueLaunchToken } from "../../server/monitor/auth.ts";
import { growthDirectory } from "../../server/monitor/growth.ts";
import { growthView } from "../../server/monitor/growth-result.ts";
import { isDisposableTestDatabaseUrl } from "../../server/monitor/test-database.ts";
import { MonitorDatabase, applyMigrations } from "../../server/monitor/store/index.ts";
import { modelBudgetLeft } from "../../server/monitor/model-budget.ts";
import { localScope } from "../../server/monitor/personal.ts";
import { appendAudit, listAudit } from "../../server/monitor/store/repositories.ts";
import { sample } from "./sample.mjs";

const dbUrl = process.env.MONITOR_TEST_DATABASE_URL;
assert(isDisposableTestDatabaseUrl(dbUrl) && /[_-]test$/i.test(new URL(dbUrl).pathname));
const schema = "growth_" + randomUUID().replaceAll("-", "");
const pool = new Pool({ connectionString: dbUrl, options: "-c search_path=" + schema });
const database = new MonitorDatabase(pool);
const home = mkdtempSync(join(tmpdir(), "growth-check-"));
process.env.MONITOR_HOME = home;
process.env.NODE_ENV = "test";
process.env.DEEPSEEK_API_KEY = "unused-test-only";
let app, browser;
try {
  const runs = process.argv.slice(2);
  const at = Date.now() - 60000;
  const records = runs.length
    ? runs.map(sample)
    : [0, 1].map((i) => ({
        at: at + i * 30000,
        protocol: "a".repeat(64),
        digest: String(i).repeat(64),
        writing: 10 + i,
        undecided: 0,
        first: 21,
        delivered: 24,
      }));
  assert.equal(records.length, 2);
  for (const [i, r] of records.entries()) {
    const dir = join(growthDirectory("local"), String(i + 1).padStart(8, "0"));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "result.json"), JSON.stringify(r));
    writeFileSync(join(dir, "start"), String(r.at));
  }
  const expected = growthView("ready", null, records[1], records[0]);
  await pool.query("CREATE SCHEMA " + schema);
  await applyMigrations(pool);
  app = await createMonitorApp({
    config: loadConfig({ NODE_ENV: "test", DATABASE_URL: dbUrl, MONITOR_HOME: home }),
    database,
  });
  const url = await app.listen({ host: "127.0.0.1", port: 0 });
  const endpoint = url + "/api/monitor/growth";
  assert.equal((await fetch(endpoint)).status, 403);
  browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || "chrome", headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 780 } });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(url + "/?launch=" + issueLaunchToken(app) + "#chat/main");
  const open = page.locator(".growth-open");
  await open.waitFor();
  assert.equal((await open.innerText()).trim(), expected.title);
  const checks = await page.evaluate(async (path) => {
    const csrf = (await (await fetch("/api/monitor/session")).json()).csrfToken;
    const post = async (data, token) =>
      (
        await fetch(path, {
          method: "POST",
          headers: { "x-csrf-token": token, "content-type": "application/json" },
          body: JSON.stringify(data),
        })
      ).status;
    const response = await fetch(path);
    return [
      await post({ enabled: false }, ""),
      await post({ enabled: "false" }, csrf),
      await post({ enabled: true, run: true }, csrf),
      response.headers.get("cache-control"),
      await response.json(),
    ];
  }, endpoint);
  assert.deepEqual(checks.slice(0, 4), [403, 400, 400, "no-store"]);
  assert.deepEqual(checks[4].rows, expected.rows);
  assert.doesNotMatch(JSON.stringify(checks[4]), /digest|protocol|events.jsonl|prompt/);
  for (const [width, colorScheme] of [
    [1280, "light"],
    [390, "dark"],
    [320, "light"],
  ]) {
    await page.setViewportSize({ width, height: 740 });
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    const capture = process.env.GROWTH_SCREENSHOTS;
    if (capture) await page.locator(".mb-chat-head").screenshot({ path: join(capture, width + "-head.png") });
    await open.press("Enter");
    const dialog = page.getByRole("dialog", { name: expected.title });
    await dialog.waitFor();
    assert.equal(await dialog.locator("dt").count(), expected.rows.length);
    if (capture) await page.screenshot({ path: join(capture, width + ".png") });
    assert(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    assert(await open.evaluate((el) => el === document.activeElement));
    const gap = await page.evaluate(() => {
      const rect = (s) => document.querySelector(s).getBoundingClientRect();
      return rect(".growth-open").x - rect(".mb-chat-head > .grow > :last-child").right;
    });
    console.log(width, colorScheme, "gap", gap);
    assert(gap >= 0);
  }
  await open.click();
  await page.getByRole("button", { name: "暂停评测" }).click();
  await page.getByRole("button", { name: "恢复评测" }).waitFor();
  await page.reload();
  await open.click();
  await page.getByRole("button", { name: "恢复评测" }).click();
  await page.getByRole("button", { name: "暂停评测" }).waitFor();
  assert.deepEqual(errors, []);
  assert.equal(
    (await pool.query("SELECT count(*) FROM audit_log WHERE action='growth.model.request'")).rows[0].count,
    "0",
  );
  const scope = localScope("local");
  await database.transaction(scope, async (tx) => {
    for (const id of ["one", "one", "two"])
      await appendAudit(tx, { action: "growth.model.request", objectType: "growth", objectId: id, outcome: "ALLOWED" });
    assert.equal((await listAudit(tx, { action: "growth.model.request" })).length, 3);
    assert.equal((await listAudit(tx, { action: "growth.model.request", groupGrowth: true })).length, 2);
    assert.deepEqual(await modelBudgetLeft(tx, 4), { used: 3, left: 1, limit: 4 });
  });
  const recent = await page.evaluate(async () => (await (await fetch("/api/monitor/health/audit")).json()).items);
  assert.deepEqual(
    recent.filter((x) => x.action === "growth.model.request").map((x) => x.actor),
    ["系统", "系统"],
  );
  console.log("个人工作台成长评测通过", expected.title, expected.rows);
  if (runs.length) {
    // A desktop with no available allowance must check the schedule even
    // before any page has opened, and must never launch a paid trial.
    await page.close();
    await app.close();
    process.env.MONITOR_HOME = join(home, "empty");
    process.env.MONITOR_MODEL_DAILY_LIMIT = "0";
    assert.equal(await database.transaction(scope, async (tx) => (await modelBudgetLeft(tx)).left), 0);
    app = await createMonitorApp({
      config: loadConfig({ NODE_ENV: "development", DATABASE_URL: dbUrl, MONITOR_HOME: process.env.MONITOR_HOME }),
      database,
      automaticGrowth: true,
    });
    const origin = await app.listen({ host: "127.0.0.1", port: 0 });
    await new Promise((resolve) => setTimeout(resolve, 5500));
    const empty = await browser.newPage();
    await empty.goto(origin + "/?launch=" + issueLaunchToken(app) + "#chat/main");
    await empty.locator(".growth-open").waitFor({ timeout: 8000 });
    assert.equal((await empty.locator(".growth-open").innerText()).trim(), "等待评测额度");
    assert.equal(await database.transaction(scope, async (tx) => (await modelBudgetLeft(tx)).used), 3);
    console.log("未打开页面时按期检查，额度不足未调用模型。");
  }
} finally {
  await browser?.close();
  await app?.close();
  await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
  await pool.end();
  rmSync(home, { recursive: true, force: true });
}
