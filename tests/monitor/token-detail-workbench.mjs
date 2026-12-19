// Retest3/4 P2-1: the task list carries no token meter, so the task detail must fetch GET /tasks/:id to show it.
// Everything here is REAL — the server, login, the task rows and their metered tool calls — and nothing is injected
// into a browser route, so this catches the bug the mocked task-control workbench missed. Covers a measured value
// (no 估算) and an estimated one, the 5s poll refresh (without the block vanishing), dark mode, and 360/760 widths.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { Pool } from "pg";
import { createMonitorApp } from "../../server/main.ts";
import { seedLocalFixture } from "../../server/monitor/seed.ts";
import { isDisposableTestDatabaseUrl } from "../../server/monitor/test-database.ts";
import { MonitorDatabase, applyMigrations } from "../../server/monitor/store/index.ts";

process.env.NODE_ENV ||= "test";
const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL;
assert(isDisposableTestDatabaseUrl(databaseUrl) && /[_-]test$/i.test(new URL(databaseUrl).pathname),
  "token detail workbench needs a disposable *_test database");
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || "playwright");
const schema = "tokendetail_" + randomUUID().replaceAll("-", "");
const pool = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + schema });
const database = new MonitorDatabase(pool);
// seedLocalFixture's own organisation, project and owner.
const scope = { organizationId: "00000000-0000-4000-8000-000000000001", projectId: "00000000-0000-4000-8000-000000000101", userId: "fixture-super-admin" };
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
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.setDefaultTimeout(12000);
  await page.goto(url);
  await page.locator("select").first().selectOption("fixture-super-admin");
  await page.getByRole("button", { name: "进入本地演示", exact: true }).click();
  await page.getByLabel("给 moni 发消息").waitFor();
  const csrf = (await (await page.request.get(url + "/api/monitor/session")).json()).csrfToken;

  // Append a metered tool call so GET /tasks/:id reports it (the same ledger table the gateway writes).
  const addCall = (taskId, used, estimated) => database.transaction(scope, async tx => {
    const tokenId = randomUUID();
    const botId = "up-" + tokenId.slice(0, 8); // the live-token unique index is per (origin, bot_id, task_id)
    await tx.query(`INSERT INTO monitor_tool_tokens (id,organization_id,project_id,user_id,origin,bot_id,server,role,token_sha256)
      VALUES ($1,$2,$3,$4,'http://127.0.0.1:9',$6,'moni000000f1','sub',$5)`,
      [tokenId, scope.organizationId, scope.projectId, scope.userId, "sha-" + tokenId, botId]);
    await tx.query(`INSERT INTO monitor_tool_calls
        (id,organization_id,project_id,user_id,token_id,bot_id,role,task_id,tool,args,outcome,result_bytes,ms,thread_tokens,token_budget,tokens_estimated)
      VALUES ($1,$2,$3,$4,$5,$9,'sub',$6,'data_query','{}'::jsonb,'OK',0,1,$7,6000,$8)`,
      [randomUUID(), scope.organizationId, scope.projectId, scope.userId, tokenId, taskId, used, estimated, botId]);
  });
  // A real sub-Bot task with no session, so it is its own "task:<id>" sub-row.
  const mkTask = async (message, used, estimated) => {
    const task = (await (await page.request.post(url + "/api/monitor/tasks",
      { headers: { "x-csrf-token": csrf }, data: { requestId: randomUUID(), message } })).json()).task;
    await database.transaction(scope, tx => tx.query("UPDATE monitor_tasks SET status='RUNNING',owner_kind='sub',attempt=1 WHERE id=$1", [task.id]));
    await addCall(task.id, used, estimated);
    return task;
  };
  const measured = await mkTask("导出本月订单给财务对账", 4500, false);
  const estimate = await mkTask("生成季度风险简报", 4096, true);

  // Design round 11: a task's detail (with its token meter) is on the 任务 page; the chat's right column is the task list.
  const rail = page.locator(".task-reader");
  const block = page.locator(".task-tokens");
  const open = async t => {
    await page.evaluate(id => { location.hash = "#tasks/t/" + id; }, t.id);
    await rail.locator("h1").getByText(t.title, { exact: true }).waitFor();
    // 2026-12-17: token use sits under 更多 on the task's head card.
    const more = rail.locator(".task-card").getByRole("button", { name: "更多", exact: true });
    if (await more.getAttribute("aria-expanded") !== "true") await more.click();
  };
  const openWide = title => open([measured, estimate].find(t => t.title === title));
  await page.reload();
  await page.getByLabel("给 moni 发消息").waitFor();
  await page.getByRole("button", { name: "展开详情栏" }).click();
  // The right column's row opens the same detail.
  await page.locator(".mb-workspace > .mb-rail .task-row").filter({ hasText: measured.title }).click();
  await rail.locator("h1").getByText(measured.title, { exact: true }).waitFor();

  // Wide (更多 opened by open()): the measured task shows usage without 估算; the heading is a real heading.
  await openWide(measured.title);
  await rail.getByRole("heading", { name: "Token 用量" }).waitFor();
  const measuredText = await rail.locator(".task-tokens").innerText();
  assert.match(measuredText, /已用 4[,，]?500 \/ 预算 6[,，]?000（剩 1[,，]?500）/, measuredText);
  assert.doesNotMatch(measuredText, /估算/, "a measured figure carries no 估算 label");

  // The 5s poll refreshes the number without the block ever vanishing, and stops implicitly when nothing changes.
  assert.equal(await block.count(), 1);
  await addCall(measured.id, 5100, false);
  await page.waitForFunction(() => /剩 900/.test(document.querySelector(".task-tokens")?.textContent ?? ""), null, { timeout: 12000 });
  assert.equal(await block.count(), 1, "the token block stays present across polls");

  // The estimated task is labelled 估算.
  await openWide(estimate.title);
  await rail.getByRole("heading", { name: "Token 用量" }).waitFor();
  const estimateText = await rail.locator(".task-tokens").innerText();
  assert.match(estimateText, /估算/, "an estimated figure is labelled 估算");
  assert.match(estimateText, /已用 4[,，]?096 \/ 预算 6[,，]?000（剩 1[,，]?904）/, estimateText);
  // P3: the 估算 badge no longer uses the fixed light-yellow pill background (unreadable on a dark page).
  const estimateBg = await rail.locator(".task-estimate").evaluate(el => getComputedStyle(el).backgroundColor);
  assert.notEqual(estimateBg, "rgb(255, 200, 102)", "the 估算 badge is not the old light-yellow block");

  // Dark mode: the block and its 估算 badge still render; the badge background is a translucent tint, not a light block.
  await page.emulateMedia({ colorScheme: "dark" });
  await rail.getByRole("heading", { name: "Token 用量" }).waitFor();
  const darkBadge = await rail.locator(".task-estimate").evaluate(el => getComputedStyle(el).backgroundColor);
  // A translucent amber tint over the dark page (color-mix 16%), not a fixed light block: alpha < 1 in rgba()/color().
  assert.match(darkBadge, /(rgba\([^)]*,\s*0?\.\d+\)|\/\s*0?\.\d+\s*\))/, "the 估算 badge tint is translucent in dark mode: " + darkBadge);
  await page.emulateMedia({ colorScheme: "light" });

  // 760 and 360: the task page shows one task with its token meter; the heading is reachable to a screen reader.
  for (const width of [760, 360]) {
    await page.setViewportSize({ width, height: 820 });
    await page.evaluate(() => { location.hash = "#chat/main"; });
    await page.getByLabel("给 moni 发消息").waitFor();
    await open(estimate);
    const narrowBlock = rail.locator(".task-tokens");
    await narrowBlock.getByRole("heading", { name: "Token 用量" }).waitFor();
    assert.match(await narrowBlock.innerText(), /估算[\s\S]*已用 4[,，]?096/, "width " + width + " shows the token meter");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, "no horizontal overflow at " + width);
  }

  assert.equal(errors.length, 0, "no page errors: " + errors.join("; "));
  console.log("PASS: real /tasks/:id token meter — measured and 估算, poll refresh, dark mode, 760/360 widths on the 任务 page");
} finally {
  if (browser) await browser.close();
  if (app) await app.close();
  try { await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE"); } finally { await pool.end(); }
}
