// D8-D10 browser regression (roles plan, design minePage / mineCard): 「设置」 with its five tabs, who changed each
// row and the owner's words, the one tool switch (resident tools have none), 撤回 on a row opening the one revoke card in
// the main session with that row picked (定法 14), the budget.raise card answered once, the plugin card asking for its
// key, the 设置 header button and search entries (定法 21), and preferences and habits under 设置 · 偏好.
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
import { isOff, turnOff } from "../../server/monitor/tool-prefs.ts";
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
  await second.getByRole("button", {name:/^审核与提问/}).click();
  await page.bringToFront();
  await page.waitForTimeout(750);
  const upstream = performance.now();
  await tx(t => changeSetting(t, { key: "model.daily_limit", value: 500, by: "moni", words: "模型每天最多 500 次" }));
  const committed = performance.now();
  // D8: the budget.raise card in the main session says what it costs and uses this change's verb (定法 16).
  await page.getByRole("button", {name:/^审核与提问/}).click();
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
  // Let both windows submit before the first real response can remove the other window's card.
  const answerUrl = "**/api/monitor/setting-asks/*/answer";
  const bothSubmitted = Promise.withResolvers();
  const submissions = new Set();
  await context.route(answerUrl, async route => {
    submissions.add(route.request().frame().page());
    if (submissions.size === 2) bothSubmitted.resolve();
    await bothSubmitted.promise;
    await route.continue();
  }, { times: 2 });
  const replied = p => p.waitForResponse(answerUrl);
  await Promise.all([replied(page), replied(second), decision.click(), other.click()]);
  const counts = await Promise.all([page, second].map(p => p.evaluate(async () => (await (await fetch("/api/monitor/pending")).json()).total)));
  assert.equal(counts[0], counts[1]);
  const changed = await tx(t => t.query("SELECT count(*)::int AS n FROM monitor_setting_changes WHERE object_key='model.daily_limit'"));
  assert.equal(changed.rows[0].n, 1);
  await second.close();
  await decision.waitFor({ state: "hidden" });
  const approvedBudget = page.locator("#chat-reviews .review-record").filter({ hasText: "同意调到 500 次" });
  await approvedBudget.waitFor();
  assert.equal(await approvedBudget.locator("button").count(), 0);
  // The plugin card moves on to its key on the same card (定法 20).
  await plugin.getByRole("button", { name: "同意安装" }).click();
  await plugin.getByLabel("GITHUB_TOKEN").waitFor();
  assert.match(await plugin.locator("header strong").innerText(), /^等你填 GitHub 钥匙$/);
  // P1-4: 先不装 is there at this stage too.
  assert.equal(await plugin.getByRole("button", { name: "先不装" }).count(), 1);

  // 定法 21: the header 设置 button opens 「设置」.
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.waitForURL(/#settings\/mine$/);
  const mine = page.locator(".mine-page");
  await mine.getByRole("tablist", { name: "设置分类" }).waitFor();
  assert.equal(await mine.locator(".intro, .mine-here, .mine-title").count(), 0);
  assert.doesNotMatch(await mine.innerText(), /我的设置|能替你改的东西|这一页有关的/);
  const tab = name => mine.getByRole("tab", { name, exact: true });
  const checkTab = async name => {
    await mine.getByRole("tab", { name, exact: true, selected: true }).waitFor();
    await mine.getByRole("tabpanel", { name, exact: true }).waitFor();
    assert.equal(await mine.locator(".mine-block:visible").count(), 1);
  };
  assert.deepEqual(await mine.getByRole("tablist", { name: "设置分类" }).getByRole("tab").allTextContents(), ["通用", "数据来源和通知渠道", "工具", "偏好", "Bot 设置"]);
  await checkTab("通用");
  const patrol = mine.locator("#mine-row-patrol_interval_seconds");
  assert.match(await patrol.innerText(), /巡检间隔[\s\S]*每 10 分钟[\s\S]*moni 改的 · 今天 \d\d:\d\d · 你的原话「巡检改成每 10 分钟」/);
  assert.match(await mine.locator("#mine-row-model_daily_limit").innerText(), /每天 500 次[\s\S]*你同意的/);
  await tab("通用").press("ArrowRight");
  await checkTab("数据来源和通知渠道");
  assert.match(await mine.locator("#mine-row-github").innerText(), /待填写密钥/);
  await mine.locator(".mine-install summary").first().click();
  const manifest = mine.getByRole("textbox", { name: /插件配置/ });
  await manifest.fill('{"id":"draft"');
  await mine.getByRole("button",{name:"提交审核"}).click();
  await mine.getByText("这不是一份 JSON 配置。").waitFor();
  await manifest.fill('{"id":"draft"}');
  assert.equal(await mine.getByText("这不是一份 JSON 配置。").count(),0);
  if (shots) await page.screenshot({ path: shots + "/sources.png" });
  await tab("工具").click();
  await checkTab("工具");
  assert.doesNotMatch(await mine.innerText(), /这不是一份 JSON 配置/);
  // Switch state follows availability. Resident tools have no switch.
  const api = mine.getByRole("switch", { name: "允许使用调外部网站的接口" });
  assert.equal(await api.getAttribute("aria-checked"), "false");
  const sandbox = mine.getByRole("switch", { name: "允许使用在隔离目录里跑命令" });
  assert.equal(await sandbox.getAttribute("aria-checked"), "true");
  await sandbox.click();
  await page.waitForFunction(() => document.querySelector('[aria-label="允许使用在隔离目录里跑命令"]')?.getAttribute("aria-checked") === "false");
  assert.match(await mine.locator(".mine-resident").innerText(), /始终可用/);
  assert.equal(await mine.getByRole("switch", { name: /查任务进度|找工具/ }).count(), 0);
  assert.equal(await tx(t=>isOff(t, "sandbox_exec")), true);
  await mine.getByText("子 Bot 可调的接口", { exact:true }).click();
  await mine.locator("input[name=endpointName]").fill("draft-only");
  assert.equal(await mine.locator("#mine-panel-bot .tool-endpoints").count(),0);
  if (shots) await page.screenshot({ path: shots + "/interfaces.png" });
  await tab("工具").press("End");
  await checkTab("Bot 设置");
  assert.ok(page.url().endsWith("#settings/mine/bot"));
  assert.equal(await page.getByRole("dialog").count(), 0);
  assert.equal(await mine.locator(".mine-tabs button:not([role=tab])").count(), 0);
  assert.doesNotMatch(await mine.locator("#mine-panel-bot").innerText(), /记忆与偏好|习惯决定|设置 · 偏好/);
  const assistantName = mine.getByLabel("主 Bot 名称");
  await assistantName.fill("草稿名");
  await tab("主 Bot").press("ArrowRight");
  await mine.getByRole("tabpanel", {name:"子 Bot", exact:true}).getByText("暂无子 Bot。").waitFor();
  assert.equal(await assistantName.isVisible(), false);
  await tab("子 Bot").press("Home");
  assert.equal(await assistantName.inputValue(), "草稿名");
  await tab("Bot 设置").press("ArrowLeft");
  await checkTab("偏好");
  await mine.locator("summary").filter({hasText:"习惯决定"}).waitFor();
  await mine.getByRole("list", { name: "偏好列表" }).getByText("先说结论，再附证据").waitFor();
  await page.goBack();
  await checkTab("Bot 设置");
  assert.equal(await assistantName.inputValue(), "草稿名");
  await page.goBack();
  await checkTab("工具");
  assert.equal(await mine.locator("input[name=endpointName]").inputValue(), "draft-only");
  await page.goBack();
  await checkTab("数据来源和通知渠道");
  assert.equal(await manifest.inputValue(), '{"id":"draft"}');
  await tab("数据来源和通知渠道").press("Home");
  await checkTab("通用");
  if (shots) await page.screenshot({ path: shots + "/1440-mine.png", fullPage: true });

  // 定法 14: 撤回 on a row opens the one revoke card in the main session, that row picked.
  await patrol.getByRole("button", { name: "撤回" }).click();
  await page.waitForURL(/#chat\/main/);
  const revoke = page.locator(".revoke-card").last();
  await revoke.waitFor();
  assert.equal(await revoke.getByRole("radio", { checked: true }).innerText().then(t => /巡检间隔：每 5 分钟 → 每 10 分钟/.test(t)), true);
  await revoke.getByRole("button", { name: "撤回这一项" }).click();
  await revoke.getByText(/^已撤回：巡检间隔/).waitFor();

  // 定法 21: the address keeps the row.
  await page.goto(url + "#settings/mine/settings/patrol_interval_seconds");
  await mine.locator("#mine-row-patrol_interval_seconds").waitFor();
  assert.match(await mine.locator("#mine-row-patrol_interval_seconds").innerText(), /每 5 分钟（默认）/);
  // Searching for a habit opens its one home, outside Bot settings.
  await page.getByRole("button", { name: "搜索" }).click();
  await page.getByLabel("搜索工作台").fill("习惯决定");
  await page.locator(".finder-results").getByText("设置 · 偏好", {exact:true}).click();
  await checkTab("偏好");
  await mine.locator("summary").filter({hasText:"习惯决定"}).waitFor();
  await mine.locator("details[open] > #mine-row-habits").waitFor();
  await page.getByRole("button", { name: "搜索" }).click();
  await page.getByLabel("搜索工作台").fill("登记接口");
  await page.locator(".finder-results").getByText("设置 · 工具", {exact:true}).click();
  await checkTab("工具");
  await mine.locator('input[name="endpointName"]').waitFor();
  // 定法 21: search finds 飞书 and opens that block.
  await page.getByRole("button", { name: "搜索" }).click();
  await page.getByLabel("搜索工作台").fill("飞书");
  await page.getByText("设置 · 数据来源和通知渠道").first().click();
  await page.waitForURL(/#settings\/mine\/sources$/);
  await checkTab("数据来源和通知渠道");
  await page.goto(url + "#settings/mine/tools/tool-api_call");
  await page.reload();
  await checkTab("工具");
  await page.waitForFunction(() => document.activeElement?.id === "mine-row-api_call");

  await tab("Bot 设置").click();
  await page.reload();
  await checkTab("Bot 设置");
  await assistantName.waitFor();
  for (const scheme of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme: scheme });
    for (const width of [360, 760, 1024]) {
      await page.setViewportSize({ width, height: 860 });
      await tab("Bot 设置").click();
      await checkTab("Bot 设置");
      await tab("子 Bot").click();
      await mine.getByRole("tabpanel", {name:"子 Bot", exact:true}).waitFor();
      assert.ok(await mine.locator(".mine-content").evaluate(el => el.scrollWidth <= el.clientWidth), `子 Bot ${width}`);
      if (shots) await page.screenshot({ path: `${shots}/${width}-${scheme}-sub.png`, fullPage: true });
      await tab("主 Bot").click();
      await assistantName.waitFor();
      assert.ok(await mine.locator(".mine-content").evaluate(el => el.scrollWidth <= el.clientWidth), `Bot 设置 ${width}`);
      if (shots) await page.screenshot({ path: `${shots}/${width}-${scheme}-bot.png`, fullPage: true });
      for (const label of ["通用","数据来源和通知渠道","偏好","工具"]) {
        await tab(label).click();
        await checkTab(label);
        assert.ok(await mine.locator(".mine-content").evaluate(e => e.scrollWidth <= e.clientWidth), label + " " + width);
      }
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width, `${scheme} ${width}`);
      const bar = mine.getByRole("tablist");
      assert.equal(await bar.evaluate(el => el.scrollWidth <= el.clientWidth), true, `tabs ${width}`);
      await mine.locator(".mine-content").evaluate(el => { el.scrollTop = el.scrollHeight; });
      assert.equal(await bar.evaluate(el => el.getBoundingClientRect().top >= document.querySelector(".work-header").getBoundingClientRect().bottom), true);
      await api.scrollIntoViewIfNeeded();
      if (scheme === "dark") assert.notEqual(await mine.getByRole("tabpanel").locator(".mine-rows").first().evaluate(el => getComputedStyle(el).backgroundColor), "rgb(255, 255, 255)", "dark rows");
      if (shots) await page.screenshot({ path: `${shots}/${width}-${scheme}-mine.png`, fullPage: true });
    }
  }
  // On a narrow screen the header keeps only the gear, still named 设置.
  await page.getByRole("button", { name: "设置", exact: true }).waitFor();
  // The main conversation asks once. Changing views, repeating the request and declining never grant access.
  await page.locator(".work-header nav").getByRole("button", { name: "Bot 对话" }).click();
  await page.getByRole("button", { name: "对话", exact: true }).click();
  const field = page.getByLabel("给 moni 发消息");
  const access = page.locator("#chat-feed .mine-card").filter({hasText:"允许调用外部网站的接口？"});
  const request = async () => {
    await field.fill("把调外部网站的接口打开");
    await page.locator(".mb-compose button[type=submit]:enabled").waitFor();
    await field.press("Enter");
    await page.waitForFunction(() => document.querySelector(".mb-compose textarea")?.value === "");
    await access.waitFor();
    assert.equal(await tx(t => isOff(t, "api_call")), true);
    assert.equal(await access.locator("a").count(), 0);
    return access.getAttribute("data-ask");
  };
  const first = await request();
  assert.equal(await request(), first);
  await page.getByRole("button", {name:/^审核与提问/}).click();
  assert.equal(await page.locator(`[data-ask="${first}"]`).count(), 1);
  await page.getByRole("button", { name: "对话", exact: true }).click();
  for (const width of [360,931]) {
    await page.setViewportSize({width,height:758});
    await page.emulateMedia({colorScheme: width === 360 ? "dark" : "light"});
    await access.scrollIntoViewIfNeeded();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    if (shots) await page.screenshot({path:shots + "/" + width + "-tool-access.png"});
  }
  await access.getByRole("button", {name:"保持关闭"}).click();
  await access.waitFor({state:"detached"});
  assert.equal(await tx(t => isOff(t, "api_call")), true);
  assert.notEqual(await request(), first);
  await access.getByRole("button", {name:"允许开启"}).click();
  await access.waitFor({state:"detached"});
  assert.equal(await tx(t => isOff(t, "api_call")), false);
  await page.locator("#chat-feed").getByText("已允许使用「调外部网站的接口」。").waitFor();
  await page.reload();
  await page.getByRole("button", {name:/^审核与提问/}).click();
  await approvedBudget.waitFor();
  await page.locator('#chat-reviews [data-reviewed="' + first + '"]').getByText("已拒绝").waitFor();
  await page.locator("#chat-reviews .review-record").getByText("已允许使用「调外部网站的接口」。").waitFor();
  await page.getByRole("button", {name:"对话", exact:true}).click();
  // Search opens the same inline panel. A save stays there and survives reloading the direct link.
  await page.getByRole("button", { name: "搜索", exact: true }).click();
  await page.getByLabel("搜索工作台").fill("Bot 设置");
  await page.locator(".finder-results").getByText("Bot 设置", {exact:true}).click();
  await checkTab("Bot 设置");
  await assistantName.fill("小助");
  await mine.getByRole("button", { name: "保存名字" }).click();
  await mine.getByText("已保存", {exact: true}).waitFor();
  await checkTab("Bot 设置");
  await page.reload();
  await checkTab("Bot 设置");
  await page.waitForFunction(() => document.querySelector("#mine-panel-bot input[name=assistantName]")?.value === "小助");
  // Reload without opening chat. In a simulated multi-Bot directory the main Bot is the second entry.
  const main = {id: randomUUID(), title: "主会话", status: "READY", updatedAt: new Date().toISOString()};
  await page.route("**/api/monitor/sessions", r => r.fulfill({json: {main, items: []}}));
  await page.route("**/api/monitor/chats", r => r.fulfill({json: {items: [{...main, nativeBot: "primary"}]}}));
  const ids = ["other", "primary"];
  await page.route("**/api/monitor/chats/bots", r => r.fulfill({json: {
    items: ids.map(id => ({id, name:id, instanceId:"local", model:id, intensity:""})),
    engines: [{id:"local", name:"本地服务", models:ids.map(id => ({id, label:id === "primary" ? "示例模型" : "备用模型", levels:["high"]}))}],
    candidates: [], settings: url + "/connections",
  }}));
  await page.reload();
  await checkTab("Bot 设置");
  assert.equal(await mine.locator('select[name="botModel"]').inputValue(), "primary");
  await mine.getByRole("link", {name:/连接设置/}).waitFor();
  for (const [width, scheme] of [[1440, "light"], [760, "dark"], [360, "light"]]) {
    await page.setViewportSize({width, height:860});
    await page.emulateMedia({colorScheme:scheme});
    assert.ok(await mine.locator("#mine-panel-bot").evaluate(e => e.scrollWidth <= e.clientWidth));
    if (shots) await page.screenshot({path:shots + "/" + width + "-model-" + scheme + ".png"});
  }
  assert.deepEqual(errors, []);
  console.log("PASS: 设置 five tabs with who/when/words, one tool switch (resident none), row 撤回 = the one revoke card with the row picked, budget card once, plugin key on the same card, 设置 button + search, 360/760/1024 light and dark");
} finally {
  await browser?.close();
  await app?.close();
  await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
  await database.close();
}
