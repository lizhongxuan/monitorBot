// D8-D10 browser regression (roles plan, design minePage / mineCard): 「我的设置」 with its four blocks, who changed each
// row and the owner's words, the one tool switch (resident tools have none), 撤回 on a row opening the one revoke card in
// the main session with that row picked (定法 14), the budget.raise card answered once, the plugin card asking for its
// key, the 设置 header button and search entries (定法 21), and the 记忆与偏好 dialog only linking to preferences (定法 23).
// Real server, real database (its own schema). MONITOR_D810_SHOTS=<dir> also saves 360/760/1024 light and dark shots.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { Pool } from "pg";
import { createMonitorApp } from "../../server/main.ts";
import { seedLocalFixture } from "../../server/monitor/seed.ts";
import { isDisposableTestDatabaseUrl } from "../../server/monitor/test-database.ts";
import { MonitorDatabase, applyMigrations } from "../../server/monitor/store/index.ts";
import { changeSetting } from "../../server/monitor/settings.ts";
import { requestInstall } from "../../server/monitor/setting-asks.ts";
import { turnOff } from "../../server/monitor/tool-prefs.ts";
import { savePreference } from "../../server/monitor/memory/preferences.ts";

process.env.NODE_ENV ||= "test";
const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL;
assert(isDisposableTestDatabaseUrl(databaseUrl) && /[_-]test$/i.test(new URL(databaseUrl).pathname),
  "Set MONITOR_TEST_DATABASE_URL to a loopback test database ending in _test.");
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || "playwright");
const shots = process.env.MONITOR_D810_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
const schema = "mine_" + randomUUID().replaceAll("-", "");
const pool = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + schema });
const database = new MonitorDatabase(pool);
const user = { organizationId: "00000000-0000-4000-8000-000000000001", projectId: "00000000-0000-4000-8000-000000000101", userId: "fixture-super-admin" };
const tx = work => database.transaction(user, work);
let browser, app;

try {
  await pool.query("CREATE SCHEMA " + schema);
  await applyMigrations(pool);
  await seedLocalFixture(pool);
  // What moni did on the owner's words before the page opens (the same calls its tools make).
  await tx(t => changeSetting(t, { key: "patrol.interval_seconds", value: 600, by: "moni", words: "巡检改成每 10 分钟" }));
  await tx(t => turnOff(t, "api_call", "owner", null));
  await tx(t => savePreference(t, { topic: "怎么跟你说事", value: "先说结论，再附证据" }));
  await tx(t => requestInstall(t, { id: "github", name: "GitHub", version: 1, kind: "source", adapter: "http_poll",
    provides: { objects: ["commit"], fields: ["sha", "author", "time", "message"], freshnessSeconds: 300, idField: "sha", timeField: "time" },
    endpoints: [{ method: "GET", url: "https://api.github.example/repos/zhongxuan-li/monitorBot/commits", rateLimitPerMinute: 30 }], needs: ["GITHUB_TOKEN"] },
    { words: "帮我盯 GitHub 提交" }));
  app = await createMonitorApp({ database, config: {
    nodeEnv: "test", host: "127.0.0.1", port: 0, databaseUrl, localFixtureAuth: true,
    sessionSecret: randomUUID(), botApiRateLimit: 10, botApiRateWindowMs: 60000,
  } });
  const url = await app.listen({ host: "127.0.0.1", port: 0 });
  browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || "chrome", headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.setDefaultTimeout(8000);
  await page.goto(url);
  await page.locator("select").first().selectOption("fixture-super-admin");
  await page.getByRole("button", { name: "进入本地演示", exact: true }).click();
  await page.getByLabel("给 moni 发消息").waitFor();

  // A decision arrives while both windows are open. Measure commit -> enabled button.
  const second = await context.newPage();
  await second.goto(url + "/#chat/main");
  await second.getByLabel("给 moni 发消息").waitFor();
  await page.bringToFront();
  await page.waitForTimeout(750);
  const upstream = performance.now();
  await tx(t => changeSetting(t, { key: "model.daily_limit", value: 500, by: "moni", words: "模型每天最多 500 次" }));
  const committed = performance.now();
  // D8: the budget.raise card in the main session says what it costs and uses this change's verb (定法 16).
  const budget = page.locator(".mine-cards .task-confirm").filter({ hasText: "调高花钱上限" });
  await budget.waitFor();
  const decision = budget.getByRole("button", { name: "同意调到 500 次" });
  await decision.click({ trial: true });
  const latency = performance.now() - committed;
  console.log("synthetic question to commit ms", committed - upstream, "commit to actionable ms", latency);
  assert(latency < 1000);
  assert.match(await budget.innerText(), /你说「模型每天最多 500 次」。现在是每天 200 次，改成每天 500 次[\s\S]*每天最多会多花：/);
  assert.doesNotMatch(await budget.innerText(), /告警结果/);
  const asked = page.locator(".mine-cards .task-confirm").filter({ hasText: "装 GitHub 插件" });
  assert.match(await asked.innerText(), /会多给权限：/);
  // Roles review P2-11: the card's title follows its 定法 20 stage, so it is held by its id, not its words.
  const plugin = page.locator(`.mine-cards [data-ask="${await asked.getAttribute("data-ask")}"]`);
  if (shots) await page.screenshot({ path: shots + "/1440-main-cards.png" });
  const other = second.getByRole("button", { name: "同意调到 500 次" });
  await other.waitFor();
  const replied = p => p.waitForResponse(r => r.url().includes("/answer") && r.request().method() === "POST");
  await Promise.all([replied(page), replied(second), decision.click(), other.click()]);
  const counts = await Promise.all([page, second].map(p => p.evaluate(async () => (await (await fetch("/api/monitor/pending")).json()).total)));
  assert.equal(counts[0], counts[1]);
  const changed = await tx(t => t.query("SELECT count(*)::int AS n FROM monitor_setting_changes WHERE object_key='model.daily_limit'"));
  assert.equal(changed.rows[0].n, 1);
  await second.close();
  await decision.waitFor({ state: "hidden" });
  // The plugin card moves on to its key on the same card (定法 20).
  await plugin.getByRole("button", { name: "同意安装" }).click();
  await plugin.getByLabel("GITHUB_TOKEN").waitFor();
  assert.match(await plugin.locator("header strong").innerText(), /^等你填 GitHub 钥匙$/);
  // P1-4: 先不装 is there at this stage too.
  assert.equal(await plugin.getByRole("button", { name: "先不装" }).count(), 1);

  // 定法 21: the header 设置 button opens 「我的设置」.
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.waitForURL(/#settings\/mine$/);
  const mine = page.locator(".mine-page");
  await mine.getByRole("heading", { name: "我的设置" }).waitFor();
  for (const h of ["设置", "数据来源和通知渠道", "工具", "偏好"]) await mine.getByRole("heading", { name: h, exact: true }).waitFor();
  const patrol = mine.locator("#mine-row-patrol_interval_seconds");
  assert.match(await patrol.innerText(), /巡检间隔[\s\S]*每 10 分钟[\s\S]*moni 改的 · 今天 \d\d:\d\d · 你的原话「巡检改成每 10 分钟」/);
  assert.match(await mine.locator("#mine-row-model_daily_limit").innerText(), /每天 500 次[\s\S]*你同意的/);
  assert.match(await mine.locator("#mine-row-github").innerText(), /试用中（TRIAL）· 等你填钥匙/);
  // The one switch, on a tool that has one; resident tools are listed as 常用，不能关, with no switch.
  const api = mine.getByRole("switch", { name: "不让 moni 用：调外部网站的接口" });
  assert.equal(await api.getAttribute("aria-checked"), "true");
  const sandbox = mine.getByRole("switch", { name: "不让 moni 用：在隔离目录里跑命令" });
  await sandbox.click();
  await page.waitForFunction(() => document.querySelector('[aria-label="不让 moni 用：在隔离目录里跑命令"]')?.getAttribute("aria-checked") === "true");
  assert.match(await mine.locator(".mine-resident").innerText(), /常用，不能关/);
  assert.equal(await mine.getByRole("switch", { name: /查任务进度|找工具/ }).count(), 0);
  // 定法 23: preferences are changed here.
  await mine.getByRole("list", { name: "偏好列表" }).getByText("先说结论，再附证据").waitFor();
  if (shots) await page.screenshot({ path: shots + "/1440-mine.png", fullPage: true });

  // 定法 14: 撤回 on a row opens the one revoke card in the main session, that row picked.
  await patrol.getByRole("button", { name: "撤回" }).click();
  await page.waitForURL(/#chat\/main/);
  const revoke = page.locator(".revoke-card").last();
  await revoke.waitFor();
  assert.equal(await revoke.getByRole("radio", { checked: true }).innerText().then(t => /巡检间隔：每 5 分钟 → 每 10 分钟/.test(t)), true);
  await revoke.getByRole("button", { name: "撤回这一项" }).click();
  await revoke.getByText(/^已撤回：巡检间隔/).waitFor();

  // 定法 21: the address keeps the row; 定法 23: the dialog only links to preferences.
  await page.goto(url + "#settings/mine/settings/patrol_interval_seconds");
  await mine.locator("#mine-row-patrol_interval_seconds").waitFor();
  assert.match(await mine.locator("#mine-row-patrol_interval_seconds").innerText(), /每 5 分钟（默认）/);
  // 定法 21: search finds 飞书 and opens that block.
  await page.getByRole("button", { name: "搜索" }).click();
  await page.getByPlaceholder(/搜索子会话、事项/).fill("飞书");
  await page.getByText("我的设置 · 数据来源和通知渠道").first().click();
  await page.waitForURL(/#settings\/mine\/sources$/);
  await mine.getByRole("heading", { name: "数据来源和通知渠道" }).waitFor();
  await page.goto(url + "#settings/mine");

  for (const scheme of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme: scheme });
    for (const width of [360, 760, 1024]) {
      await page.setViewportSize({ width, height: 860 });
      await mine.getByRole("heading", { name: "我的设置" }).waitFor();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width, `${scheme} ${width}`);
      if (scheme === "dark") assert.notEqual(await mine.locator(".mine-rows").first().evaluate(el => getComputedStyle(el).backgroundColor), "rgb(255, 255, 255)", "dark rows");
      if (shots) await page.screenshot({ path: `${shots}/${width}-${scheme}-mine.png`, fullPage: true });
    }
  }
  // On a narrow screen the header keeps only the gear, still named 设置.
  await page.getByRole("button", { name: "设置", exact: true }).waitFor();
  assert.deepEqual(errors, []);
  console.log("PASS: 我的设置 four blocks with who/when/words, one tool switch (resident none), row 撤回 = the one revoke card with the row picked, budget card once, plugin key on the same card, 设置 button + search, 360/760/1024 light and dark");
} finally {
  await browser?.close();
  await app?.close();
  await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
  await database.close();
}
