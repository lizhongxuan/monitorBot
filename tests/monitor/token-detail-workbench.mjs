// Retest3 P2-1: the task list carries no token meter, so the task detail must fetch GET /tasks/:id to show it.
// Everything here is REAL — the server, login, the task row and its metered tool call — and nothing is injected
// into a browser route, so this catches the bug the mocked task-control workbench missed.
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
  page.setDefaultTimeout(8000);
  await page.goto(url);
  await page.locator("select").first().selectOption("fixture-super-admin");
  await page.getByRole("button", { name: "进入本地演示", exact: true }).click();
  await page.getByLabel("给 moni 发消息").waitFor();
  const csrf = (await (await page.request.get(url + "/api/monitor/session")).json()).csrfToken;

  // A real sub-Bot task with a metered tool call, so GET /tasks/:id reports usage. No session, so it is its own
  // "task:<id>" sub-row (a session equal to the main chat would be filtered out of the sub list).
  const task = (await (await page.request.post(url + "/api/monitor/tasks",
    { headers: { "x-csrf-token": csrf }, data: { requestId: randomUUID(), message: "导出本月订单给财务对账" } })).json()).task;
  await database.transaction(scope, async tx => {
    await tx.query("UPDATE monitor_tasks SET status='RUNNING',owner_kind='sub',attempt=1 WHERE id=$1", [task.id]);
    const tokenId = randomUUID();
    await tx.query(`INSERT INTO monitor_tool_tokens (id,organization_id,project_id,user_id,origin,bot_id,server,role,token_sha256)
      VALUES ($1,$2,$3,$4,'http://127.0.0.1:9','up-token','moni000000f1','sub',$5)`,
      [tokenId, scope.organizationId, scope.projectId, scope.userId, "sha-" + tokenId]);
    await tx.query(`INSERT INTO monitor_tool_calls
        (id,organization_id,project_id,user_id,token_id,bot_id,role,task_id,tool,args,outcome,result_bytes,ms,thread_tokens,token_budget,tokens_estimated)
      VALUES ($1,$2,$3,$4,$5,'up-token','sub',$6,'data_query','{}'::jsonb,'OK',0,1,4096,6000,true)`,
      [randomUUID(), scope.organizationId, scope.projectId, scope.userId, tokenId, task.id]);
  });

  const side = page.locator(".mb-workspace > .mb-side");
  const rail = page.locator(".mb-workspace > .mb-rail");
  await page.reload();
  await page.getByLabel("给 moni 发消息").waitFor();
  // The list (GET /tasks) has no token meter; opening the sub-session fetches GET /tasks/:id, which does.
  await side.locator(".mb-sub-row").filter({ hasText: task.title }).first().click();
  await rail.getByRole("heading", { name: "Token 用量" }).waitFor();
  const tokens = await rail.locator(".task-tokens").innerText();
  assert.match(tokens, /估算/, "an estimated figure is labelled 估算");
  assert.match(tokens, /已用 4[,，]?096 \/ 预算 6[,，]?000（剩 1[,，]?904）/, tokens);
  assert.equal(errors.length, 0, "no page errors: " + errors.join("; "));
  console.log("PASS: real /tasks/:id token meter shows usage and 估算 in the task detail (list has none)");
} finally {
  if (browser) await browser.close();
  if (app) await app.close();
  try { await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE"); } finally { await pool.end(); }
}
