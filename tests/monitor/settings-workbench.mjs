// D8-D10 browser regression (roles plan, design minePage / mineCard): 「设置」 with its four tabs, who changed each
// row and the owner's words, the one tool switch (resident tools have none), 撤回 on a row opening the one revoke card in
// the main session with that row picked (定法 14), the budget.raise card answered once, the plugin card asking for its
// key, the 设置 header button and search entries (定法 21), and preferences and habits under Bot 设置 · 记忆.
// Real server, real database (its own schema). MONITOR_D810_SHOTS=<dir> also saves 360/760/1024 light and dark shots.
import { reviewTab, leaveReview, reviewDetails } from "./chat-navigation.mjs";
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
  await (await reviewTab(second)).click();
  await page.bringToFront();
  await page.waitForTimeout(750);
  const upstream = performance.now();
  await tx(t => changeSetting(t, { key: "model.daily_limit", value: 500, by: "moni", words: "模型每天最多 500 次" }));
  const committed = performance.now();
  // D8: the budget.raise card in the main session says what it costs and uses this change's verb (定法 16).
  await (await reviewTab(page)).click();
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
  assert.equal(await approvedBudget.locator("button:not([aria-haspopup=dialog])").count(), 0);
  const budgetDetails = await reviewDetails(page, approvedBudget);
  assert.match(await budgetDetails.innerText(), /同意调到 500 次/);
  await page.keyboard.press("Escape");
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
  assert.deepEqual(await mine.getByRole("tablist", { name: "设置分类" }).getByRole("tab").allTextContents(), ["通用", "来源与通知", "工具", "Bot 设置"]);
  await checkTab("通用");
  const patrol = mine.locator("#mine-row-patrol_interval_seconds");
  assert.match(await patrol.innerText(), /巡检间隔[\s\S]*每 10 分钟[\s\S]*moni 改的 · 今天 \d\d:\d\d · 你的原话「巡检改成每 10 分钟」/);
  assert.match(await mine.locator("#mine-row-model_daily_limit").innerText(), /每天 500 次[\s\S]*你同意的/);
  await tab("通用").press("ArrowDown");
  await checkTab("来源与通知");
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
  const toolPanel = mine.locator("#mine-panel-tools");
  const builtin = toolPanel.getByRole("button", {name:/^内置工具/});
  const skills = toolPanel.getByRole("button", {name:/^插件/});
  assert.equal(await toolPanel.locator(".tool-heading").count(), 2);
  assert.equal(await toolPanel.locator("[aria-expanded],details").count(), 0);
  assert.equal(await toolPanel.getByRole("button", {name:/^连接器/}).count(), 0);
  assert.equal(await toolPanel.getByRole("switch").count(), 0);
  await builtin.press("Enter");
  await page.waitForURL(/#settings\/mine\/tools\/builtin$/);
  assert.equal(await toolPanel.locator(".tool-heading:visible").count(),0);
  const backToTools = toolPanel.getByRole("button",{name:"返回工具",exact:true});
  await backToTools.waitFor();
  const searchTool = toolPanel.getByRole("searchbox", {name:"搜索工具"});
  await searchTool.waitFor();
  assert.equal(await toolPanel.getByText("子 Bot 可调的接口").count(),0);
  const nextPage = toolPanel.getByRole("button",{name:"下一页"});
  const prevPage = toolPanel.getByRole("button",{name:"上一页"});
  const directoryFits = async title => {
    const header = toolPanel.locator(".tool-header");
    await header.getByRole("heading",{name:title,exact:true}).waitFor();
    assert.ok(await header.evaluate(el=>{
      const box=child=>el.querySelector(child).getBoundingClientRect();
      const heading=box("h2"), search=box("input");
      return search.left>heading.right && Math.abs(search.top+search.height/2-heading.top-heading.height/2)<2;
    }),title+" search aligned");
    assert.ok(await mine.locator(".mine-content").evaluate(el=>el.scrollWidth<=el.clientWidth),title+" width");
  };
  await page.setViewportSize({width:814,height:758});
  await nextPage.waitFor();
  await directoryFits("内置工具");
  if (shots) await page.screenshot({path: shots+"/814-builtin.png"});
  assert.ok(await prevPage.isDisabled());
  const firstPage = await toolPanel.locator(".mine-tool").evaluateAll(rows=>rows.map(r=>r.id));
  await nextPage.press("Enter");
  assert.ok(await toolPanel.locator(".mine-tool").evaluateAll((rows,ids)=>rows.every(r=>!ids.includes(r.id)),firstPage));
  await prevPage.click();
  assert.deepEqual(await toolPanel.locator(".mine-tool").evaluateAll(rows=>rows.map(r=>r.id)),firstPage);
  await searchTool.fill("api_call");
  // Switch state follows availability. Resident tools have no switch.
  const api = mine.getByRole("switch", { name: "允许使用调外部网站的接口" });
  assert.equal(await api.getAttribute("aria-checked"), "false");
  await searchTool.fill("sandbox_exec");
  const sandbox = mine.getByRole("switch", { name: "允许使用在隔离目录里跑命令" });
  assert.equal(await sandbox.getAttribute("aria-checked"), "true");
  const viewTool = toolPanel.getByRole("button",{name:"查看在隔离目录里跑命令"});
  await viewTool.press("Enter");
  const commandDetail = toolPanel.getByRole("dialog",{name:"在隔离目录里跑命令"});
  await commandDetail.getByText("sandbox_exec").waitFor();
  assert.equal(await sandbox.getAttribute("aria-checked"),"true");
  await page.keyboard.press("Escape");
  await commandDetail.waitFor({state:"hidden"});
  assert.ok(await viewTool.evaluate(el=>el===document.activeElement));
  await sandbox.click();
  await page.waitForFunction(() => document.querySelector('[aria-label="允许使用在隔离目录里跑命令"]')?.getAttribute("aria-checked") === "false");
  await searchTool.fill("task_progress");
  assert.match(await mine.locator(".mine-resident").innerText(), /始终可用/);
  assert.equal(await mine.getByRole("switch", { name: /查任务进度|找工具/ }).count(), 0);
  assert.equal(await tx(t=>isOff(t, "sandbox_exec")), true);
  await page.route("**/api/monitor/tool-endpoints", route=>route.fulfill({json:{items:[
    {id:"demo",name:"demo-lookup",url:"https://example.invalid/read",perMinute:10,params:["q"]},
  ]}}), {times:1});
  await searchTool.clear();
  await tab("工具").press("End");
  await checkTab("Bot 设置");
  const roster = mine.locator("button.bc-row").filter({hasText:"子 Bot"});
  await roster.click();
  const interfaces = mine.getByRole("button", {name:"子 Bot 可调的接口"});
  await interfaces.press("Enter");
  await page.waitForURL(/#settings\/mine\/bot\/endpoints$/);
  const endpointRow = mine.getByRole("button",{name:/demo-lookup/});
  await endpointRow.click();
  const endpointDialog = mine.getByRole("dialog",{name:"demo-lookup"});
  await endpointDialog.getByText("每分钟 10 次").waitFor();
  await page.keyboard.press("Escape");
  await endpointDialog.waitFor({state:"hidden"});
  assert.ok(await endpointRow.evaluate(el=>el===document.activeElement));
  await mine.locator("input[name=endpointName]").fill("draft-only");
  assert.equal(await mine.locator("#mine-panel-tools .tool-endpoints").count(),0);
  if (shots) await page.screenshot({ path: shots + "/interfaces.png" });
  await page.goBack();
  await interfaces.waitFor();
  assert.ok(await interfaces.evaluate(el=>el===document.activeElement));
  await page.keyboard.press("Escape");
  await page.waitForURL(/#settings\/mine\/bot$/);
  await page.setViewportSize({width:1440,height:900});
  await checkTab("Bot 设置");
  assert.ok(page.url().endsWith("#settings/mine/bot"));
  // hashchange precedes React unmounting the roster. Still reject any other open dialog.
  await page.getByRole("dialog", {name:"子 Bot",exact:true}).waitFor({state:"hidden"});
  assert.equal(await page.getByRole("dialog").count(), 0);
  assert.equal(await mine.locator(".mine-tabs button:not([role=tab])").count(), 0);
  assert.doesNotMatch(await mine.locator("#mine-panel-bot").innerText(), /记忆与偏好|习惯决定|设置 · 偏好/);
  const botPanel = mine.locator("#mine-panel-bot");
  const profile = botPanel.locator(".bc-profile");
  const row = name => mine.locator("button.bc-row:visible").filter({hasText:name});
  const style = row("人设");
  const popup = mine.locator("dialog.edit-dialog[open]");
  const exit = async () => {
    await page.keyboard.press("Escape");
    await popup.waitFor({state:"hidden"});
  };
  const fits = async () => assert.ok(await popup.locator(".bc-dialog-body").evaluate(el =>
    el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth));
  const assistantName = popup.getByLabel("主 Bot 名称");
  await style.waitFor();
  assert.equal(await row("技能").count(), 0);
  assert.doesNotMatch(await botPanel.innerText(), /提问权限|谁可以提问或交办任务/);
  assert.equal(await botPanel.locator("details, .bc-row select").count(), 0);
  assert.equal(await botPanel.locator('button[aria-haspopup="dialog"]').count(), 4);
  assert.equal(await row("子 Bot").count(), 1);
  await profile.click();
  await assistantName.fill("草稿名");
  await exit();
  assert.equal(await botPanel.getByRole("tablist").count(), 0);
  assert.equal(await botPanel.locator('a[href^="#settings/mine/"]').count(), 0);
  await style.press("Enter");
  await popup.getByRole("button", {name:"保存风格"}).waitFor();
  await exit();
  assert.ok(await style.evaluate(el => document.activeElement === el));
  await profile.click();
  assert.equal(await assistantName.inputValue(), "草稿名");
  await popup.getByRole("button", {name:"关闭"}).click();
  await botPanel.locator(".bc-memory").click();
  await checkTab("Bot 设置");
  await mine.locator("#mine-panel-prefs").waitFor();
  await mine.locator("#mine-row-habits").waitFor();
  await mine.getByRole("list", { name: "偏好列表" }).getByText("先说结论，再附证据").waitFor();
  await page.goBack();
  await checkTab("Bot 设置");
  await profile.click();
  assert.equal(await assistantName.inputValue(), "草稿名");
  await exit();
  await roster.click();
  await interfaces.click();
  assert.equal(await mine.locator("input[name=endpointName]").inputValue(), "draft-only");
  await popup.getByRole("button",{name:"关闭"}).click();
  await popup.waitFor({state:"hidden"});
  await page.goBack();
  await checkTab("工具");
  await toolPanel.getByRole("heading",{name:"内置工具",exact:true}).waitFor();
  await page.goBack();
  await builtin.waitFor();
  await page.goBack();
  await checkTab("来源与通知");
  assert.equal(await manifest.inputValue(), '{"id":"draft"}');
  await tab("来源与通知").press("Home");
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
  // A direct edit should stay on the same row. Invalid, stale or unapproved values never take effect.
  const quiet = mine.locator("#mine-row-notice_quiet_hours");
  const quietEdit = quiet.locator(".general-value");
  await quietEdit.click();
  await quiet.getByLabel("开始时间").fill("08:00");
  await quiet.getByRole("alert").waitFor();
  assert.ok(await quiet.getByRole("button", {name:"保存"}).isDisabled());
  await quiet.getByLabel("开始时间").fill("23:15");
  await tab("工具").click();
  await tab("通用").click();
  assert.equal(await quiet.getByLabel("开始时间").inputValue(), "23:15");
  await quiet.getByRole("button", {name:"保存"}).click();
  await quietEdit.filter({hasText:"23:15"}).waitFor();
  await quietEdit.click();
  await quiet.getByRole("button", {name:"关闭安静时段"}).click();
  await quietEdit.filter({hasText:"没有"}).waitFor();
  await patrol.locator(".general-value").click();
  await patrol.getByRole("spinbutton").fill("9");
  await tx(t => changeSetting(t, {key:"patrol.interval_seconds",value:480,by:"moni"}));
  await patrol.getByRole("button", {name:"保存"}).click();
  await patrol.getByText(/已在别处修改/).waitFor();
  assert.equal(await patrol.getByRole("spinbutton").inputValue(),"9");
  await patrol.getByRole("spinbutton").press("Escape");
  await patrol.locator(".general-value").filter({hasText:"每 8 分钟"}).waitFor();
  const limit = mine.locator("#mine-row-triage_per_rule_day");
  const changeLimit = async (n, button) => {
    await limit.locator(".general-value").click();
    await limit.getByRole("spinbutton").fill(String(n));
    await limit.getByRole("button", {name:button,exact:true}).click();
  };
  await changeLimit(0,"保存");
  await limit.locator(".general-value").filter({hasText:"0 次"}).waitFor();
  for (const answer of ["先不改","同意调到 3 次"]) {
    await changeLimit(3,"核对更改");
    await limit.locator(".mine-card").waitFor();
    assert.equal(await limit.locator(".mine-value").textContent(),"0 次");
    await limit.getByRole("button",{name:answer}).click();
    await limit.locator(".mine-card").waitFor({state:"detached"});
  }
  await limit.locator(".general-value").filter({hasText:"3 次"}).waitFor();
  await checkTab("通用");
  await tab("工具").click();
  await builtin.click();
  await searchTool.fill("task_progress");
  const fixedTool = mine.locator(".mine-resident li button").first();
  await fixedTool.click();
  await popup.getByText("始终可用",{exact:true}).waitFor();
  await exit();
  assert.equal(await mine.getByRole("switch").count(),0);
  await searchTool.fill("sandbox_exec");
  await sandbox.waitFor();
  assert.equal(await mine.getByRole("button", {name:"撤回"}).count(),0);
  await searchTool.press("Escape");

  // Search opens the same memory view, including bookmarked preferences.
  await page.getByRole("button", { name: "搜索" }).click();
  await page.getByLabel("搜索工作台").fill("习惯决定");
  await page.locator(".finder-results").getByText("Bot 设置 · 记忆", {exact:true}).click();
  await checkTab("Bot 设置");
  await mine.locator("#mine-panel-prefs").waitFor();
  await mine.locator("#mine-row-habits").waitFor();
  await mine.locator('#mine-row-habits[aria-pressed=true]').waitFor();
  await page.getByRole("button", { name: "搜索" }).click();
  await page.getByLabel("搜索工作台").fill("登记接口");
  await page.locator(".finder-results").getByText("子 Bot 可调的接口", {exact:true}).click();
  await checkTab("Bot 设置");
  await mine.locator('input[name="endpointName"]').waitFor();
  await popup.getByRole("button",{name:"关闭"}).click();
  await popup.waitFor({state:"hidden"});
  // 定法 21: search finds 飞书 and opens that block.
  await page.getByRole("button", { name: "搜索" }).click();
  await page.getByLabel("搜索工作台").fill("飞书");
  await page.getByText("设置 · 来源与通知").first().click();
  await page.waitForURL(/#settings\/mine\/sources$/);
  await checkTab("来源与通知");
  await page.goto(url + "#settings/mine/tools/endpoints");
  await mine.locator('input[name="endpointName"]').waitFor();
  await checkTab("Bot 设置");
  await page.setViewportSize({width:814,height:758});
  await page.goto(url + "#settings/mine/tools/tool-api_call");
  await page.reload();
  await checkTab("工具");
  await page.waitForFunction(() => document.activeElement?.id === "mine-row-api_call");

  await tab("Bot 设置").click();
  await page.reload();
  await checkTab("Bot 设置");
  await profile.waitFor();
  for (const scheme of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme: scheme });
    for (const width of [360, 760, 1024]) {
      await page.setViewportSize({ width, height: 860 });
      await tab("Bot 设置").click();
      await checkTab("Bot 设置");
      await style.click();
      await popup.getByRole("button", {name:"保存风格"}).waitFor();
      assert.ok(await mine.locator(".mine-content").evaluate(el => el.scrollWidth <= el.clientWidth), `协作风格 ${width}`);
      if (shots) await page.screenshot({ path: `${shots}/${width}-${scheme}-style.png`, fullPage: true });
      await fits();
      await exit();
      assert.ok(await mine.locator(".mine-content").evaluate(el => el.scrollWidth <= el.clientWidth), `Bot 设置 ${width}`);
      if (shots) await page.screenshot({ path: `${shots}/${width}-${scheme}-bot.png`, fullPage: true });
      await botPanel.locator(".bc-memory").click();
      await mine.locator("#mine-panel-prefs").waitFor();
      assert.ok(await mine.locator(".mine-content").evaluate(e => e.scrollWidth <= e.clientWidth), "记忆 " + width);
      await mine.getByRole("button",{name:"返回 Bot 设置"}).click();
      for (const label of ["通用","来源与通知","工具"]) {
        await tab(label).click();
        await checkTab(label);
        assert.ok(await mine.locator(".mine-content").evaluate(e => e.scrollWidth <= e.clientWidth), label + " " + width);
      }
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width, `${scheme} ${width}`);
      const bar = mine.getByRole("tablist");
      assert.equal(await bar.evaluate(el => el.scrollWidth <= el.clientWidth), true, `tabs ${width}`);
      await mine.locator(".mine-content").evaluate(el => { el.scrollTop = el.scrollHeight; });
      assert.equal(await bar.evaluate(el => el.getBoundingClientRect().top >= document.querySelector(".work-header").getBoundingClientRect().bottom), true);
      await builtin.click();
      await directoryFits("内置工具");
      await searchTool.fill("api_call");
      await api.scrollIntoViewIfNeeded();
      if (scheme === "dark") assert.notEqual(await mine.getByRole("tabpanel").locator(".mine-rows").first().evaluate(el => getComputedStyle(el).backgroundColor), "rgb(255, 255, 255)", "dark rows");
      if (shots) await page.screenshot({ path: `${shots}/${width}-${scheme}-mine.png`, fullPage: true });
    }
  }
  // On a narrow screen the header keeps only the gear, still named 设置.
  await page.getByRole("button", { name: "设置", exact: true }).waitFor();
  // The main conversation asks once. Changing views, repeating the request and declining never grant access.
  await page.locator(".work-header nav").getByRole("button", { name: "Bot 对话" }).click();
  await leaveReview(page);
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
  await (await reviewTab(page)).click();
  assert.equal(await page.locator(`[data-ask="${first}"]`).count(), 1);
  await leaveReview(page);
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
  const receipt = "已允许使用「调外部网站的接口」。";
  const decisionDetails = page.locator("#chat-feed details").filter({ hasText: receipt });
  await decisionDetails.locator("summary").getByText("已同意", { exact: true }).click();
  await decisionDetails.getByText(receipt).waitFor();
  await page.reload();
  await (await reviewTab(page)).click();
  await approvedBudget.waitFor();
  await page.locator('#chat-reviews [data-reviewed="' + first + '"]').getByText("已拒绝").waitFor();
  await page.locator("#chat-reviews .review-record").getByText("已允许使用「调外部网站的接口」。").waitFor();
  await leaveReview(page);
  // Search opens the same inline panel. A save stays there and survives reloading the direct link.
  await page.getByRole("button", { name: "搜索", exact: true }).click();
  await page.getByLabel("搜索工作台").fill("Bot 设置");
  const botResult = page.locator(".finder-results").getByText("Bot 设置", {exact:true});
  await botResult.waitFor();
  assert.doesNotMatch(await page.locator(".finder-results").innerText(), /提问权限/);
  await botResult.click();
  await checkTab("Bot 设置");
  await profile.click();
  await assistantName.fill("小助");
  await mine.getByRole("button", { name: "保存名字" }).click();
  await mine.getByText("已保存", {exact: true}).waitFor();
  await exit();
  await checkTab("Bot 设置");
  await page.reload();
  await checkTab("Bot 设置");
  await profile.getByText("小助", {exact:true}).waitFor();
  // Reload without opening chat. In a simulated multi-Bot directory the main Bot is the second entry.
  const main = {id: randomUUID(), title: "主会话", status: "READY", updatedAt: new Date().toISOString()};
  await page.route("**/api/monitor/sessions", r => r.fulfill({json: {main, items: []}}));
  await page.route("**/api/monitor/chats", r => r.fulfill({json: {items: [{...main, nativeBot: "primary"}]}}));
  const ids = ["other", "primary"];
  let savedModel = {instanceId:"local",model:"primary",intensity:""};
  await page.route("**/api/monitor/chats/bots/main/model", route => {
    savedModel = route.request().postDataJSON();
    return route.fulfill({json:{id:"primary",name:"primary",...savedModel}});
  });
  await page.route("**/api/monitor/chats/bots", r => r.fulfill({json: {
    items: ids.map(id => ({id, name:id, instanceId:"local", model:id, intensity:"", ...(id === "primary" ? savedModel : {})})),
    engines: [{id:"local", name:"本地服务", models:ids.map(id => ({id, label:id === "primary" ? "示例模型" : "备用模型", levels:["high"]}))}],
    candidates: [], settings: url + "/connections",
  }}));
  const reads = [];
  page.on("request", req => {
    const path = new URL(req.url()).pathname;
    if (path.startsWith("/api/monitor/bot-config") && req.method() === "GET") reads.push(path.split("/").pop());
  });
  await page.route("**/api/monitor/bot-config", route => route.fulfill({
    status: 404, json: { error: { message: "未找到资源" } },
  }), {times: 1});
  await page.setViewportSize({width: 1440, height: 900});
  await page.emulateMedia({colorScheme: "light"});
  await page.reload();
  await checkTab("Bot 设置");
  await botPanel.getByText(/重启 MonitorBot/).waitFor();
  assert.equal(await botPanel.getByRole("alert").count(), 1);
  assert.doesNotMatch(await botPanel.innerText(), /暂时读不到|未找到资源|部分未知/);
  assert.equal(await botPanel.getByRole("switch").count(), 0);

  await profile.getByText(/示例模型/).waitFor();
  assert.equal(await mine.getByRole("link", {name:/连接设置/}).count(), 0);
  if (shots) await page.screenshot({path:shots + "/old-server.png"});
  await botPanel.getByRole("button", {name:"重试"}).click();
  const schedule = mine.getByRole("switch", {name:"记忆维护"});
  await row("人设").waitFor();
  assert.equal(await botPanel.getByRole("alert").count(), 0);
  assert.deepEqual(reads.filter(x => x !== "idle"), ["bot-config", "bot-config"]);
  for (const [width, scheme] of [[1440, "light"], [960, "dark"], [390, "light"], [320, "dark"]]) {
    await page.setViewportSize({width, height: 900});
    await page.emulateMedia({colorScheme:scheme});
    assert.ok(await botPanel.evaluate(el => el.scrollWidth <= el.clientWidth));
    assert.ok(await mine.locator(".mine-tabs [role=tablist]").evaluate(el => el.scrollWidth <= el.clientWidth));
    if (shots) await page.screenshot({path:shots + "/" + width + "-overview-" + scheme + ".png"});
  }
  await page.setViewportSize({width: 1440, height: 900});
  await page.emulateMedia({colorScheme: "light"});
  await row("记忆").click();
  await schedule.waitFor();
  const before = await schedule.getAttribute("aria-checked");
  await schedule.click();
  const undo = mine.locator(".bc-option:visible").getByRole("button", { name:"撤回", exact:true });
  await undo.waitFor();
  assert.notEqual(await schedule.getAttribute("aria-checked"), before);
  await undo.click();
  await mine.locator(".bc-option:visible").getByText(/已撤回/).waitFor();
  assert.equal(await schedule.getAttribute("aria-checked"), before);
  await tab("Bot 设置").click();
  await page.route("**/api/monitor/bot-config/daily", route => route.fulfill({status:503, json:{}}), {times:1});
  await row("人设").click();
  await popup.getByRole("textbox").fill("先说结论");
  assert.equal(await popup.getByRole("textbox").count(),1);
  assert.doesNotMatch(await popup.innerText(), /IDENTITY|角色|签名/);
  await page.mouse.click(4, 4);
  await popup.waitFor({state:"hidden"});
  await row("身份").click();
  await popup.getByText(/IDENTITY.md/).waitFor();
  assert.equal(await popup.getByRole("textbox").count(),1);
  const identityDoc = "我是编辑搭档。\n负责核对事实。";
  await popup.getByRole("textbox").fill(identityDoc);
  await exit();
  await row("身份").press("Space");
  assert.equal(await popup.locator("textarea").inputValue(),identityDoc);
  await popup.getByRole("button",{name:"保存身份"}).click();
  await popup.getByText(/已保存身份/).waitFor();
  await exit();
  await row("人设").press("Space");
  assert.equal(await popup.locator("textarea").inputValue(), "先说结论");
  await exit();
  for (const [title, choice, original] of [["长期无活动", "7 天", "5 天"], ["记忆维护", "每周一", "每晚"]]) {
    if(title==="长期无活动") await tab("通用").click();
    else await row("记忆").click();
    await row(title).click();
    const selected = name => popup.getByRole("button", {name, exact:true, pressed:true});
    await selected(original).waitFor();
    await popup.getByRole("button", {name:choice, exact:true}).click();
    await selected(choice).waitFor();
    await popup.getByRole("button", {name:"撤回", exact:true}).click();
    await selected(original).waitFor();
    await popup.getByText(/已撤回/).waitFor();
    await exit();
    assert.match(await row(title).innerText(), new RegExp(original));
    await tab("Bot 设置").click();
  }
  await tab("工具").click();
  await builtin.click();
  await searchTool.fill("api_call");
  await backToTools.click();
  await skills.click();
  assert.equal(await builtin.count(), 0);
  await toolPanel.getByRole("heading",{name:"插件",exact:true}).waitFor();
  await toolPanel.getByText(/未能读取日常协助技能/).waitFor();
  await toolPanel.getByText("监控核验", {exact:true}).waitFor();
  await toolPanel.getByRole("button", {name:"重试"}).click();
  await toolPanel.getByText(/当前没有可读取的本机助手服务/).waitFor();
  assert.equal(reads.filter(x => x === "daily").length, 2);
  assert.equal(reads.filter(x => x === "skills").length, 1);
  await backToTools.press("Space");
  await skills.waitFor();
  await page.route("**/api/monitor/bot-config/daily",route=>route.fulfill({json:{items:[
    {id:"demo",name:"合并表格",origin:"本机执行器",description:"合并并去重，保留来源。".repeat(25),reason:"已关闭工具 · 写代码和文件",state:"blocked",requirements:["code_write"]},
    {id:"second",name:"整理资料",origin:"本机执行器",description:">",reason:"已启用，工具依赖未确认",state:"unknown",requirements:[]},
    {id:"third",name:"检索资料",origin:"本机执行器",description:"查找相关文章",reason:"已启用，工具依赖未确认",state:"unknown",requirements:[]},
    ...Array.from({length:9},(_,i)=>({id:"example-"+i,name:"示例插件"+i,origin:"本机执行器",description:"演示",reason:"可用",state:"ready",requirements:[]})),
  ]}}));
  await page.getByRole("button", { name: "搜索" }).click();
  await page.getByLabel("搜索工作台").fill("Skills");
  await page.locator(".finder-results").getByText("工具 · 插件", {exact:true}).click();
  await toolPanel.getByRole("searchbox", {name:"搜索插件"}).waitFor();
  const findSkill = toolPanel.getByRole("searchbox", {name:"搜索插件"});
  await page.setViewportSize({width:814,height:758});
  await nextPage.waitFor();
  await directoryFits("插件");
  if (shots) await page.screenshot({path: shots+"/814-plugins.png"});
  await nextPage.click();
  await toolPanel.getByText("示例插件5",{exact:true}).waitFor();
  await findSkill.fill("示例插件8");
  await toolPanel.getByText("示例插件8",{exact:true}).waitFor();
  assert.equal(await nextPage.count(),0);
  await findSkill.clear();
  assert.ok(await prevPage.isDisabled());
  await findSkill.fill("资料");
  await toolPanel.getByRole("heading",{name:/日常协助.*2 项 · 依赖待确认/}).waitFor();
  assert.equal(await toolPanel.getByText("依赖待确认",{exact:true}).count(),0);
  await findSkill.fill("code_write");
  const skillRow = toolPanel.getByRole("button",{name:/合并表格/});
  await skillRow.waitFor();
  assert.equal(await toolPanel.getByText("整理资料").count(),0);
  assert.equal(await toolPanel.getByText(/已关闭工具/).count(),0);
  for (const [width, colorScheme] of [[1144,"light"],[320,"dark"]]) {
    await page.setViewportSize({width,height:800});
    await page.emulateMedia({colorScheme,reducedMotion:"reduce"});
    await directoryFits("插件");
    await skillRow.click();
    await popup.getByText("已关闭工具 · 写代码和文件").waitFor();
    await fits();
    if(shots)await page.screenshot({path:shots+"/"+width+"-skill.png"});
    await popup.getByRole("button",{name:"关闭"}).click();
    assert.equal(await findSkill.inputValue(),"code_write");
    assert.ok(await skillRow.evaluate(el=>el===document.activeElement));
  }
  await page.setViewportSize({width:1144,height:859});
  await page.emulateMedia({colorScheme:"light"});
  await tab("Bot 设置").click();
  await profile.click();
  assert.equal(await popup.locator('select[name="botModel"]').inputValue(), "primary");
  await mine.getByRole("link", {name:/连接设置/}).waitFor();
  for (const [width, scheme] of [[1440, "light"], [760, "dark"], [360, "light"], [320, "dark"]]) {
    await page.setViewportSize({width, height:860});
    await page.emulateMedia({colorScheme:scheme});
    assert.ok(await mine.locator("#mine-panel-bot").evaluate(e => e.scrollWidth <= e.clientWidth));
    await fits();
    if (shots) await page.screenshot({path:shots + "/" + width + "-model-" + scheme + ".png"});
  }
  await popup.locator('select[name="botModel"]').selectOption("other");
  await popup.locator('select[name="botEffort"]').selectOption("high");
  await popup.getByRole("button", {name:"保存模型"}).click();
  await popup.getByText("已保存，下一轮生效").waitFor();
  assert.deepEqual(savedModel, {instanceId:"local",model:"other",intensity:"high"});
  await page.route("**/api/monitor/chats/bots?refresh=1", route => route.fulfill({status:503,json:{}}), {times:1});
  await popup.getByRole("button", {name:"刷新模型"}).click();
  const reconnect = popup.getByRole("button", {name:"重新连接"});
  await reconnect.waitFor();
  await page.route("**/api/monitor/chats/bots?refresh=1", route => route.fulfill({json:{
    items:[{id:"primary",name:"primary",...savedModel}], engines:["local","other"].map(id=>({
      id,name:id,models:[{id:"other",label:"备用模型",levels:["high"]}]})), candidates:[], settings:url+"/connections",
  }}));
  await reconnect.click();
  await popup.locator('[name="botEngine"]').selectOption("other");
  assert.equal(await popup.locator('[name="botModel"]').count(), 0);
  await popup.locator(".bot-fixed-model").getByText(/备用模型/).waitFor();
  await page.route(url+"/connections", route => route.fulfill({contentType:"text/html",body:"<title>本机模型连接</title>"}));
  const [connections] = await Promise.all([page.waitForEvent("popup"),popup.getByRole("link",{name:/连接设置/}).click()]);
  await connections.waitForURL(url+"/connections");
  await connections.close();
  await exit();
  await row("人设").click();
  await popup.getByRole("button", {name:"保存风格"}).click();
  await popup.getByText("已保存风格，下一轮生效。").waitFor();
  await popup.getByRole("button", {name:"恢复默认"}).click();
  await popup.getByText("已恢复默认风格。").waitFor();
  await exit();
  await row("身份").click();
  assert.equal(await popup.locator("textarea").inputValue(),identityDoc);
  await popup.getByRole("button",{name:"恢复默认"}).click();
  await popup.getByText("已恢复默认身份。").waitFor();
  await popup.getByRole("button",{name:"撤回"}).click();
  await popup.getByText(/已撤回/).waitFor();
  assert.equal(await popup.locator("textarea").inputValue(),identityDoc);
  await exit();
  await tab("通用").click();
  await row("长期无活动").click();
  for (const choice of ["3 天","14 天","不标记","5 天"]) {
    await popup.getByRole("button", {name:choice, exact:true}).click();
    await popup.getByRole("button", {name:choice, exact:true,pressed:true}).waitFor();
  }
  await exit();
  assert.deepEqual(errors, []);
  console.log("PASS: 设置 four tabs and memory with who/when/words, one tool switch (resident none), row 撤回 = the one revoke card with the row picked, budget card once, plugin key on the same card, 设置 button + search, 360/760/1024 light and dark");
} finally {
  await browser?.close();
  await app?.close();
  await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
  await database.close();
}
