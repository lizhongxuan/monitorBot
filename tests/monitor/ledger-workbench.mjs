// PA-21 browser regression: 这次交办 · N/M 完成 under 进度 only for hand-overs of
// two or more things, the left list filtered to one hand-over with 全部暂停 and
// 看全部, and one merged result in the main session. The task, reminder and
// goal routes are mocked with the contract shapes; the server and login are real.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { Pool } from "pg";
import { createMonitorApp } from "../../server/main.ts";
import { seedLocalFixture } from "../../server/monitor/seed.ts";
import { isDisposableTestDatabaseUrl } from "../../server/monitor/test-database.ts";
import { MonitorDatabase, applyMigrations } from "../../server/monitor/store/index.ts";

// Audit P2-11: the app runs as "test" here, and the simulated data source reads the same from the environment.
process.env.NODE_ENV ||= "test";
const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL;
assert(isDisposableTestDatabaseUrl(databaseUrl) && /[_-]test$/i.test(new URL(databaseUrl).pathname),
  "Set MONITOR_TEST_DATABASE_URL to a loopback test database ending in _test.");
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || "playwright");
const shots = process.env.MONITOR_PA21_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
const schema = "ledger_" + randomUUID().replaceAll("-", "");
const pool = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + schema });
const database = new MonitorDatabase(pool);
let browser, app;

const iso = (ms = 0) => new Date(Date.now() + ms).toISOString();
const uid = i => "00000000-0000-4000-8000-" + String(i).padStart(12, "0");
const KEY = { RUNNING: "running", PAUSING: "running", QUEUED: "queued", NEEDS_CONFIRM: "needsConfirm", CHECKING: "checking", UNKNOWN: "unknown", PAUSED: "paused", DONE: "done", FAILED: "failed" };
const counts = items => {
  const c = { total: items.length, running: 0, queued: 0, needsConfirm: 0, checking: 0, unknown: 0, paused: 0, done: 0, failed: 0 };
  for (const t of items) c[KEY[t.status]]++;
  return c;
};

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
  await page.goto(url);
  await page.locator("select").first().selectOption("fixture-super-admin");
  await page.getByRole("button", { name: "进入本地演示", exact: true }).click();
  await page.getByLabel("给 moni 发消息").waitFor();

  const GOAL = uid(900), DONE_GOAL = uid(901);
  const goal = (id, title, total) => ({ goal: { id, title, total } });
  const base = (i, title, status, extra = {}) => ({ id: uid(i), receipt: "T-" + String(i).padStart(6, "0"), title, status, acceptance: "NONE",
    revision: 1, attempt: 1, owner: { kind: "sub", botId: "b1", name: "代码助手" }, sessionId: uid(100 + i), parentSessionId: null, dependsOn: [],
    summary: "进行中", request: "", createdAt: iso(-3600e3), updatedAt: iso(-60e3 * i), ...extra });
  const tasks = new Map([
    base(1, "订单导出加列", "RUNNING", goal(GOAL, "订单导出加列，顺便查依赖", 3)),
    base(2, "依赖升级检查", "QUEUED", goal(GOAL, "订单导出加列，顺便查依赖", 3)),
    base(3, "整理变更说明", "DONE", { ...goal(GOAL, "订单导出加列，顺便查依赖", 3), acceptance: "PASSED" }),
    base(4, "同步日历", "FAILED", goal(DONE_GOAL, "同步日历，整理周报", 2)),
    base(5, "周报素材", "DONE", goal(DONE_GOAL, "同步日历，整理周报", 2)),
    base(6, "单独一件事", "RUNNING", { report: { attempt: 1, status: "done", source: "block", why: "", whyClipped: 0, summary: "导出 12 行，见 out.csv",
      clipped: 30, artifacts: { 表格: "out/orders.csv" }, at: iso(-30e3) } }),
    base(7, "同步日历", "NEEDS_CONFIRM", { acceptance: "FAILED", summary: "子 Bot 说做不下去，需要你决定", confirmation: { id: uid(707), revision: 1,
      expiresAt: iso(3600e3), category: "question", action: { kind: "question", id: "moni-rework:" + uid(7) + ":1:0:blocked", turnId: "t7",
        title: "子 Bot 说做不下去", detail: "子 Bot 说：没有日历权限…（已截去 12 字，原文见子会话）\n验收没通过：待办文件不存在", options: ["再返工一次", "按现状结束"] } } }),
  ].map(t => [t.id, t]));
  const answers = [];
  const stops = [], reads = [];
  await page.route(/\/api\/monitor\/tasks(\/[^?]*)?(\?.*)?$/, async route => {
    const path = new URL(route.request().url()).pathname.replace(/^\/api\/monitor\/tasks\/?/, "");
    const [id, sub2] = path.split("/");
    if (id && sub2 === "confirmations") {
      const t = tasks.get(id);
      answers.push(route.request().postDataJSON());
      delete t.confirmation;
      Object.assign(t, { status: "QUEUED", summary: "按你的决定再返工一次", updatedAt: iso() });
      return route.fulfill({ json: t });
    }
    // 2026-12-17: the task page lists work items (GET /tasks/:id/work, the server's shape); the report is the sub-Bot's item.
    if (id && sub2 === "work") {
      const t = tasks.get(id);
      const report = t?.report && { id: "report:1:1", kind: "report", at: t.report.at, attempt: 1, status: "done", title: "汇报：做完了", line: t.report.summary,
        detail: { text: t.report.summary + `…（已截去 ${t.report.clipped} 字，原文见子会话）`, files: Object.entries(t.report.artifacts).map(([label, path]) => ({ label, path })), selfReported: true } };
      const groups = [{ actor: { kind: "main", name: "moni", botId: null }, items: [{ id: "accept", kind: "accept", at: t.createdAt, title: "接下这件事", line: t.title, status: "done" }] },
        ...(report ? [{ actor: { kind: "sub", name: "导出助手", botId: null }, items: [report], attempts: [{ attempt: 1, steps: 0, hidden: 0 }] }] : [])];
      return route.fulfill({ json: { taskId: id, revision: 1, groups, total: groups.reduce((n, g) => n + g.items.length, 0) } });
    }
    if (path) return route.fallback();
    const items = [...tasks.values()];
    return route.fulfill({ json: { items, counts: counts(items), cursor: String(Date.now()) } });
  });
  await page.route(/\/api\/monitor\/work-goals\/[^/]+\/stop$/, async route => {
    const id = route.request().url().split("/").at(-2);
    stops.push({ id, ...route.request().postDataJSON() });
    const paused = [], skipped = [];
    for (const t of tasks.values()) {
      if (t.goal?.id !== id) continue;
      if (["RUNNING", "QUEUED"].includes(t.status)) { Object.assign(t, { status: "PAUSED", summary: "已暂停", updatedAt: iso() }); paused.push(t.id); }
      else skipped.push(t.id);
    }
    return route.fulfill({ json: { goalId: id, paused, skipped } });
  });
  const reminder = { id: uid(950), kind: "RESULT", state: "GENERATED", title: "「同步日历，整理周报」2 件都有结果：1 件完成，1 件没完成",
    body: "1. T-000004「同步日历」 · 没完成：没有日历访问权限\n2. T-000005「周报素材」 · 已完成", eventId: null, notificationId: null, task: null,
    goal: { id: DONE_GOAL, title: "同步日历，整理周报" }, createdAt: iso(-5e3), shownAt: null, readAt: null, showAttempts: 0, lastShowError: null };
  // Both samples need the same clock. A scheduling delay must not reverse the pair.
  const sampleTime = Date.now();
  const change = (n, sha) => ({ id:uid(n), kind:"ALERT", state:"GENERATED", title:"最新提交发生变化。",
    body:"最新提交发生变化。", eventId:uid(n+10), notificationId:uid(n+20), task:null, createdAt:new Date(sampleTime - 3000 + n).toISOString(),
    update:{repository:"demo/app",branch:"team/release",sha:sha.repeat(40)} });
  const changes = [change(952,"a"), change(951,"b"), {...change(949,"c"), state:"SHOWN"}];
  // A later task report must follow these changes even when all three
  // insertions are after the latest regular message.
  tasks.get(uid(7)).confirmation.createdAt = new Date(sampleTime).toISOString();
  const displays = [];
  await page.route(/\/api\/monitor\/reminders(\/.*)?(\?.*)?$/, async route => {
    const req = route.request();
    const m = /\/reminders\/([^/]+)\/(shown|read)$/.exec(new URL(req.url()).pathname);
    if (m) {
      const item = [reminder, ...changes].find(r => r.id === m[1]);
      assert.ok(item);
      if (m[2] === "read") { reads.push(m[1]); item.state = "READ"; }
      else if (item.state === "GENERATED") { displays.push(item.id); item.state = "SHOWN"; }
      return route.fulfill({ json: item });
    }
    return route.fulfill({ json: { items: [...changes, reminder], unread: changes.length + Number(reminder.state !== "READ") } });
  });
  await page.route(/\/api\/monitor\/sessions(\?.*)?$/, route => route.fulfill({ json: { main: null, items: [] } }));
  await page.reload();
  await page.getByLabel("给 moni 发消息").waitFor();

  await page.getByRole("button", { name: "展开详情栏" }).click();
  const side = page.locator(".mb-workspace > .mb-side");
  const rail = page.locator(".mb-workspace > .mb-rail");
  // Design round 11: the right column is the task list (no 这次交办 rows there); a hand-over is opened from its result line.
  await rail.locator(".rail-tasks .task-row").first().waitFor();
  assert.equal(await rail.locator(".rail-batch").count(), 0);
  // Merged result: one notice in the main session, plain text.
  const notice = page.locator(".mb-goal-result");
  await notice.waitFor();
  assert.match(await notice.innerText(), /这次交办的结果[\s\S]*2 件都有结果：1 件完成，1 件没完成[\s\S]*T-000004「同步日历」 · 没完成/);
  const update = page.locator("#chat-feed .activity-line[data-kind=update]").first();
  const older = update.locator(".commit-history code");
  await older.waitFor({ state: "attached" });
  await page.locator("#chat-feed [data-stopped]").waitFor();
  assert.deepEqual(await page.locator("#chat-feed [data-reminder], #chat-feed [data-stopped]").evaluateAll(rows =>
    rows.map(row => row.dataset.reminder ?? row.dataset.stopped)), [reminder.id, changes[0].id, uid(7)]);
  assert.equal(await update.getAttribute("aria-label"), "GitHub 更新");
  assert.equal(await update.evaluate(e => e.matches("article.mb-reply")), true);
  assert.equal(await page.locator("#chat-feed .activity-log").count(), 0);
  assert.match(await update.innerText(), /demo\/app · team\/release 分支有新提交\s*aaaaaaa/);
  assert.equal(await update.getByRole("link").getAttribute("href"), "#desk/events/" + uid(962));
  assert.equal(await update.locator(":scope > time, .message-tools time").count(), 1, "one timestamp, including message tools");
  assert.equal(await older.isVisible(), false);
  assert.deepEqual(displays.filter(id => id !== reminder.id).sort(), [uid(951),uid(952)]);
  assert.equal(await page.locator("#chat-feed .activity-line[data-kind=update]").count(), 1);
  const disclosure = update.locator("summary");
  await disclosure.focus();
  await page.keyboard.press("Enter");
  await older.waitFor();
  assert.equal(await update.getByRole("link").last().getAttribute("href"), "#desk/events/" + uid(961));
  if (shots) await page.screenshot({ path: shots + "/1440-updates.png" });
  await page.setViewportSize({ width:390, height:844 });
  assert.equal(await update.evaluate(e => e.scrollWidth <= e.clientWidth), true);
  if (shots) await page.screenshot({ path: shots + "/390-updates.png" });
  await disclosure.click();
  await page.setViewportSize({ width:1440, height:900 });
  if (shots) await page.screenshot({ path: shots + "/1440-main.png" });

  // History may arrive without its original delivery in the latest reminders.
  // A read commit stays in place without a separate delivery above the composer.
  const past = change(948,"d");
  await page.route(/\/api\/monitor\/chats\/[0-9a-f-]{36}(\?.*)?$/, async route => {
    const response = await route.fetch();
    const chat = await response.json();
    chat.messages.push({id:past.notificationId, createdAt:past.createdAt, role:"NOTICE", noticeKind:"ALERT",
      content:past.title, update:past.update, updateState:"READ"});
    chat.messages.push({id:uid(947), createdAt:new Date(sampleTime).toISOString(), role:"NOTICE", noticeKind:"ALERT",
      content:"订单同步失败"});
    return route.fulfill({response,json:chat});
  });
  // Returning keeps the history without reading new alerts or hiding the hand-over.
  await page.reload();
  await notice.waitFor();
  await page.locator('#chat-feed .activity-line[data-kind=alert]').getByText("订单同步失败").first().waitFor();
  assert.equal(await page.locator("#chat-feed .activity-line[data-kind=update]").count(), 1);
  assert.match(await update.innerText(), /ddddddd/);
  assert.deepEqual(reads, []);
  // The notice opens its hand-over in the left list and marks itself read.
  assert.deepEqual(await notice.getByRole("button").evaluateAll(nodes => nodes.map(n => n.getAttribute("aria-label"))), ["复制消息", "引用消息"]);
  await notice.getByRole("link").click();
  const bar = side.locator(".batch-bar");
  await bar.getByText(/1\/2 完成 · 1 件没完成/).waitFor();
  assert.equal(await side.locator(".mb-sub-row").count(), 2);
  assert.deepEqual(reads, [uid(950)]);
  await bar.getByRole("button", { name: "看全部" }).click();
  await bar.waitFor({ state: "detached" });
  assert.equal(await side.locator(".mb-sub-row").count() >= 6, true);

  // The unfinished hand-over: only its items, with 全部暂停 (one stop for a double click) and 看全部.
  // It is reached from any of its tasks on the 任务 page.
  await rail.locator(".task-row").filter({ hasText: "订单导出加列" }).click();
  await page.locator(".task-reader h1").getByText("订单导出加列", { exact: true }).waitFor();
  // 2026-12-17: which hand-over it belongs to is under 目标 on the task's head card.
  await page.locator(".task-reader .task-card").getByRole("button", { name: "目标", exact: true }).click();
  await page.locator(".task-reader .task-goal").getByText(/这次交办 · 1\/3 完成 · 订单导出加列，顺便查依赖 · 在左侧看这组/).click();
  await bar.waitFor();
  assert.match(await bar.innerText(), /这次交办 · 1\/3 完成/);
  assert.equal(await side.locator(".mb-sub-row").count(), 3);
  await bar.getByRole("button", { name: "全部暂停" }).dblclick();
  await bar.getByText(/已暂停 2 件，1 件已结束或正在确认，没动/).waitFor();
  assert.equal(stops.length, 1, "a double click sends one stop");
  assert.equal(stops[0].id, GOAL);
  assert.match(stops[0].requestId, /^goal-stop-/);
  await page.waitForFunction(() => [...document.querySelectorAll(".mb-sub-row")].filter(r => r.dataset.state === "已暂停").length === 2, null, { timeout: 15000 });
  if (shots) await page.screenshot({ path: shots + "/1440-batch.png" });
  await bar.getByRole("button", { name: "看全部" }).click();
  await bar.waitFor({ state: "detached" });

  // A blocked task reports the reason in plain text. The follow-up is spoken in the main session.
  const report = page.locator('[data-stopped="' + uid(7) + '"]');
  await report.waitFor();
  assert.match(await report.innerText(), /同步日历」没完成。没有日历权限/);
  assert.equal(await report.locator("button:not(.message-tools button),details,textarea,[data-confirm]").count(),0);
  assert.equal(await page.locator(".mb-stream").getByText(/等你决定/).count(),0);
  if (shots) await page.screenshot({ path: shots + "/1440-stopped.png" });
  // Round-4 gap (0c82440 「客户端不拦截」): the stopped-task report is plain text with no answer card, and the typed
  // follow-up to retry it ("再试一次") was a client interception the refactor removed — stopped cards are not shown as
  // live cards and typed text now goes to the main Bot, so retrying a stopped task has no client path here. The
  // report's display is still checked above. See round-4 report, case 「停住任务打字重试」.
  void answers;

  // P1-5 (2026-12-17: as a work item): the task's detail shows what the sub-Bot said under its own group, with the cut and its files.
  await rail.locator(".task-row").filter({ hasText: "单独一件事" }).click();
  const group = page.locator(".task-reader").getByLabel("子 Bot · 导出助手 做的");
  await group.getByRole("button", { name: /汇报：做完了/ }).click();
  // 2026-12-17: the item opens its own layer with the report and files.
  const said = page.locator(".task-reader .work-page");
  await said.locator(".work-title").getByText(/汇报：做完了/).waitFor();
  assert.equal(await said.getByText(/^(谁|何时)$/).count(), 0);
  assert.match(await said.innerText(), /导出 12 行，见 out\.csv…（已截去 30 字，原文见子会话）[\s\S]*表格[\s\S]*out\/orders\.csv[\s\S]*以验收为准/);
  if (shots) await page.screenshot({ path: shots + "/1440-report.png" });
  await page.locator(".work-header nav").getByRole("button", { name: "Bot 对话" }).click();
  await side.getByRole("button", { name: "主会话 · moni" }).click();

  // 390 px: nothing overflows.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByLabel("给 moni 发消息").waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  assert.deepEqual(errors, []);
  console.log("PASS: 这次交办 rows (2+ items only), list filter + 全部暂停 once + 看全部, merged result notice opens its group, plain failure report (typed retry = round-4 gap), sub-Bot report in the rail, 390");
} finally {
  await browser?.close();
  await app?.close();
  await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
  await database.close();
}
