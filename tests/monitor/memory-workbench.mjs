// PA-08 browser check on the real server and database: preferences are added,
// changed and deleted in 设置 · 偏好 (定法 23) and survive a server restart; a habit shows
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
import { briefPreferences, remember } from "../../server/monitor/memory/owner-memory.ts";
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

  const kept = await database.transaction(owner, tx => remember(tx, {
    items:[{kind:"name", topic:"称呼", value:"小岚", quote:"叫我小岚"},
      {kind:"focus", topic:"关注", value:"星河测试版", quote:"我在关注星河测试版"}],
    by:"chat", message:"叫我小岚，我在关注星河测试版"
  }));
  assert.equal(kept.saved.length, 2);
  // A direct Bot settings link does not render the lists or load their contents.
  const reads = [];
  page.on("request", r => {
    if (r.method() === "GET" && /\/memory\/(preferences|items|decisions)$/.test(r.url())) reads.push(r.url());
  });
  const bot = page.locator("#mine-panel-bot");
  const tab = name => page.getByRole("tab", { name, exact: true });
  await page.goto(url + "/#settings/mine/bot");
  await bot.locator(".bc-profile").waitFor();
  assert.equal(await bot.locator(".memory-settings").count(), 0);
  assert.doesNotMatch(await bot.innerText(), /记忆与偏好|习惯决定|设置 · 偏好/);
  assert.equal(reads.length, 0);
  const locationIsMemory = () => page.url().includes("#settings/mine/prefs");
  const openPrefs = async () => {
    if (!locationIsMemory()) await bot.locator(".bc-memory").click();
    const prefs = page.locator("#mine-panel-prefs");
    await prefs.waitFor();
    return prefs;
  };
  await page.route("**/memory/decisions", r => r.fulfill({status:503, json:{message:"暂时无法读取"}}), { times:1 });
  let mine = await openPrefs();
  await mine.getByLabel("称呼与关注").waitFor();

  const profile = mine.getByLabel("称呼与关注");
  assert.match(await profile.innerText(), /小岚/);
  assert.match(await profile.innerText(), /星河测试版/);
  assert.equal(await mine.getByLabel("偏好列表").locator("li").count(),0);
  const habitToggle = mine.locator("#mine-row-habits");
  await habitToggle.click();
  await mine.getByRole("button", { name: "重试读取" }).waitFor();
  const savedTab=mine.locator("#mine-row-saved");
  await savedTab.click();
  const nameRow = profile.locator("li").filter({hasText:"小岚"});
  await nameRow.getByText("修改").click();
  assert.equal(await mine.getByLabel("适用项目").count(),0);
  await mine.getByLabel("我的称呼").fill("小澜");
  await mine.getByText("保存",{exact:true}).click();
  await profile.getByText("小澜",{exact:true}).waitFor();
  // A failed history request leaves the preference editor usable.
  await habitToggle.click();
  await mine.getByRole("button", { name: "重试读取" }).click();
  await mine.getByLabel("习惯决定列表").getByText(/已连续 3 次/).waitFor();
  await savedTab.click();
  // Add, then change, a preference.
  await mine.getByRole("button", { name: "新增记忆", exact: true }).click();
  await mine.getByLabel("名称").fill("报表格式");
  await mine.getByLabel("内容").fill("CSV，带表头");
  await mine.getByRole("button",{name:"交办任务时也可用"}).click();
  await tab("Bot 设置").click();
  assert.equal(await bot.locator(".memory-settings").count(), 0);
  await openPrefs();
  assert.equal(await mine.getByLabel("内容").inputValue(), "CSV，带表头");
  await mine.getByRole("button", { name: "保存", exact: true }).click();
  const prefs = mine.getByLabel("偏好列表");
  await prefs.getByText("CSV，带表头").waitFor();
  assert.match(await prefs.innerText(), /报表格式[\s\S]*全部项目/);
  assert.equal(await prefs.getByText(/撤回/).count(), 0);
  assert.match(await prefs.innerText(),/交办任务时可用/);
  const search=mine.getByRole("searchbox",{name:"搜索记忆"});
  await search.fill("星河");
  assert.equal(await prefs.locator("li").count(),0);
  await profile.getByText("星河测试版",{exact:true}).waitFor();
  await search.fill("无此条目");
  await mine.getByRole("button",{name:"清除搜索"}).click();
  await prefs.getByRole("button", { name: "修改", exact: true }).click();
  await mine.getByLabel("内容").fill("Excel");
  assert.equal(await mine.getByLabel("适用项目").isVisible(), false);
  await mine.locator(".memory-scope summary").click();
  await mine.getByLabel("适用项目").fill("orders");
  await mine.getByRole("button", { name: "保存", exact: true }).click();
  await prefs.getByText("Excel").waitFor();
  assert.match(await prefs.innerText(), /项目 orders/);
  await prefs.getByText("撤回上次修改").waitFor();
  if (shots) {
    await page.setViewportSize({width:814,height:758});
    await page.screenshot({ path: shots + "/mine-prefs.png" });
  }
  await habitToggle.click();

  // The habit (in 偏好, in words, no internal codes): streak, delegation and its three bases; merges are always confirmed.
  const habits = mine.getByLabel("习惯决定列表");
  const exportRow = habits.locator(".memory-pattern").filter({ hasText: "S4" });
  await exportRow.getByText("导出格式", {exact:true}).waitFor();
  await exportRow.getByText("已连续 3 次选「CSV」，下次在授权内照办").waitFor();
  assert.match(await exportRow.innerText(), /适用「orders」这类任务 · 只动任务自己的文件夹 · 带附加条件/);
  assert.doesNotMatch(await habits.innerText(), /question\.export-format|code\.merge/);
  await exportRow.locator("summary").click();
  await exportRow.getByText(/代办 · S4 · 选「CSV」/).waitFor();
  await exportRow.getByRole("button", { name: "依据 3 项" }).click();
  assert.deepEqual((await exportRow.getByLabel("代办依据").locator("li").allInnerTexts()).map(t => t.split(" · ")[0]), ["S3", "S2", "S1"]);
  const mergeRow = habits.locator(".memory-pattern").filter({ hasText: "PR-1" });
  await mergeRow.getByText("合并代码", {exact:true}).waitFor();
  await mergeRow.getByText("这类操作每次都由你确认").waitFor();
  if (shots) await mine.screenshot({ path: shots + "/prefs-decisions.png" });


  // Restart the server on the same database and port: everything is still there.
  await app.close();
  await database.close();
  pool = new Pool({ connectionString: databaseUrl, options });
  database = new MonitorDatabase(pool);
  await startServer();
  await page.reload();
  mine = await openPrefs();
  await mine.locator("#mine-row-habits[aria-pressed=true]").waitFor();
  await savedTab.click();
  await mine.getByLabel("偏好列表").getByText("Excel").waitFor();

  // Delete the preference (asks once).
  await mine.getByRole("button", { name: "删除偏好 报表格式" }).click();
  await mine.getByRole("button", { name: "确认删除" }).click();
  await mine.getByLabel("称呼与关注").waitFor();

  await mine.locator("#mine-row-deleted").click();
  await mine.getByRole("button",{name:"恢复",exact:true}).click();
  await prefs.getByText("Excel").waitFor();
  assert.equal(await mine.locator("#mine-row-deleted span").count(),0);
  await habitToggle.click();
  // Forget the habit (two steps); the merge habit stays.
  const after = mine.getByLabel("习惯决定列表");
  await after.locator(".memory-pattern").filter({ hasText: "S4" }).waitFor();
  await after.locator(".memory-pattern").filter({ hasText: "S4" }).getByRole("button", { name: /^忘记/ }).click();
  await mine.getByText("忘记后不再沿用，也不会从旧记录恢复。").waitFor();
  await mine.getByRole("button", { name: "确认忘记" }).click();
  await after.locator(".memory-pattern").filter({ hasText: "S4" }).waitFor({ state: "detached" });
  await after.locator(".memory-pattern").filter({ hasText: "PR-1" }).waitFor();
  const again = await database.transaction(owner, tx => delegationFor(tx, auto, { action: { kind: "develop" }, pattern: habit, itemRef: "S5" }));
  assert.equal(again.delegate, false);

  // Narrow screen: no horizontal scrolling.
  await page.setViewportSize({ width: 390, height: 844 });
  await mine.waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  assert.equal(await mine.evaluate(el => el.scrollWidth <= el.clientWidth), true);
  if (shots) await page.screenshot({ path: shots + "/390-prefs-decisions.png" });
  await page.emulateMedia({ colorScheme: "dark", reducedMotion:"reduce" });
  await savedTab.click();
  if (shots) await page.screenshot({ path: shots + "/390-prefs-dark.png" });
  await page.setViewportSize({width:814,height:758});
  await prefs.getByText("撤回上次修改").click();
  await page.waitForURL(/#chat\/main/);
  await page.locator(".revoke-card").last().getByRole("radio",{checked:true}).filter({hasText:"报表格式"}).waitFor();
  // Cross-page filtering and suggestions are independent of the saved list.
  for (let i=0;i<7;i++) assert.ok((await post("/preferences",{topic:"文档规范"+i,value:"页面格式"+i,use:"说话"})).ok());
  await database.transaction(owner,tx=>tx.query(`INSERT INTO monitor_preferences
    (organization_id,project_id,user_id,id,topic,value,source,status,kind)
    SELECT $1,$2,$3,gen_random_uuid(),v,v,'records','candidate','focus' FROM (VALUES ('版本跟进'),('发布日程')) new(v)`,
    [owner.organizationId,owner.projectId,owner.userId]));
  await page.goto(url+"/#settings/mine/prefs");
  await mine.locator("#mine-row-suggestions").waitFor();
  for(const [width,height] of [[320,650],[390,844],[814,758],[1152,900]]){
    await page.setViewportSize({width,height});
    await mine.getByRole("button",{name:"下一页"}).waitFor();
    assert.ok(await mine.evaluate(el=>el.scrollWidth<=el.clientWidth), "memory at " + width);
  }
  await page.setViewportSize({width:814,height:758});
  await mine.getByRole("button",{name:"下一页"}).click();
  await mine.getByRole("button",{name:"上一页"}).click();
  await search.fill("页面格式6");
  await prefs.getByText("页面格式6",{exact:true}).waitFor();
  await prefs.getByText("修改",{exact:true}).click();
  await mine.getByLabel("内容").fill("对花生过敏");
  await mine.getByRole("button",{name:"交办任务时也可用"}).click();
  await mine.getByRole("button",{name:"保存",exact:true}).click();
  await prefs.getByText(/仅主 Bot 可用/).waitFor();
  assert.ok(!(await database.transaction(owner,tx=>briefPreferences(tx,""))).join(" ").includes("过敏"));
  await mine.locator("#mine-row-suggestions").click();
  await mine.getByRole("button",{name:"不用记",exact:true}).first().click();
  await mine.locator("#mine-row-suggestions").getByText("1",{exact:true}).waitFor();
  await mine.getByRole("button",{name:"记下",exact:true}).click();
  await mine.getByText("已记下这项关注。").waitFor();
  await mine.locator("#mine-row-suggestions").waitFor({state:"hidden"});
  await mine.locator("#mine-row-saved[aria-pressed=true]").waitFor();
  assert.deepEqual(errors, []);
  console.log("PASS: preference add/change/delete in 设置 across a server restart, habits in words with streak, delegation and three bases, merges always confirmed, forget");
} finally {
  await browser?.close();
  await app?.close();
  await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
  await database.close();
}
