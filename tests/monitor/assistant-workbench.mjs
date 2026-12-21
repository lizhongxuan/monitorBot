// PA-03 browser regression: one main session with moni, editable task conversations,
// rename, persisted drafts and request IDs, IME, keyboard, narrow screens and old links.
// The task/session/assistant routes are mocked in the browser with the contract shapes.
import { findAction, openBotSettings } from "./chat-navigation.mjs";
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
const shots = process.env.MONITOR_PA03_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
const schema = "assistant_" + randomUUID().replaceAll("-", "");
const pool = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + schema });
const database = new MonitorDatabase(pool);
let browser, app;

const fixtureTime = Date.now();
const at = minutes => new Date(fixtureTime - minutes * 60000).toISOString();
let legacyId = null;
const statuses = ["RUNNING", "QUEUED", "NEEDS_CONFIRM", "PAUSED", "UNKNOWN", "DONE", "FAILED", "CHECKING"];
const bots = ["代码助手", "测试看护"];
function tasks() {
  const items = Array.from({ length: 22 }, (_, i) => ({
    id: "00000000-0000-4000-8000-" + String(i + 1).padStart(12, "0"), receipt: "T-" + String(i + 1).padStart(6, "0"),
    title: i === 3 ? "依赖升级检查（vite、typescript、playwright、react、fastify 与其余全部开发依赖的版本核对）" : "示例任务 " + (i + 1),
    status: statuses[i % statuses.length], acceptance: "NONE", revision: 1, attempt: i % 3,
    owner: i === 5 ? { kind: "main", botId: null, name: "moni" } : { kind: "sub", botId: "b" + (i % 2), name: bots[i % 2] },
    sessionId: i === 5 ? null : "00000000-0000-4000-9000-" + String(i + 1).padStart(12, "0"), parentSessionId: null, dependsOn: [], summary: "第 " + (i + 1) + " 项的进度", createdAt: at(90), updatedAt: at(60 - i),
  }));
  items[0].title = "订单导出加客户名称列";
  items[0].sessionId = legacyId;
  return items;
}
const counts = items => {
  const c = { total: items.length, running: 0, queued: 0, needsConfirm: 0, checking: 0, unknown: 0, paused: 0, done: 0, failed: 0 };
  const key = { RUNNING: "running", PAUSING: "running", QUEUED: "queued", NEEDS_CONFIRM: "needsConfirm", CHECKING: "checking", UNKNOWN: "unknown", PAUSED: "paused", DONE: "done", FAILED: "failed" };
  for (const t of items) c[key[t.status]]++;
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
  let assistantName = "moni";
  const patches = [], accepted = [], sent = [];
  const errors = [];
  async function open(context) {
    const page = await context.newPage();
    page.on("pageerror", error => errors.push(error.message));
    page.setDefaultTimeout(6500);
    await page.route("**/api/monitor/assistant", async route => {
      if (route.request().method() === "PATCH") {
        assistantName = route.request().postDataJSON().name;
        patches.push(assistantName);
      }
      return route.fulfill({ json: { name: assistantName } });
    });
    await page.route(/\/api\/monitor\/tasks(\?.*)?$/, route => {
      if (route.request().method() === "POST") {
        const body = route.request().postDataJSON();
        accepted.push(body);
        // UI P2-1: the server makes the title (taskTitle); the client sends only the message.
        const task = { ...tasks()[1], id: randomUUID(), title: body.title ?? body.message, status: "QUEUED", owner: { kind: "main", botId: null, name: assistantName } };
        return route.fulfill({ json: { task, replayed: accepted.filter(a => a.requestId === body.requestId).length > 1 } });
      }
      const items = tasks();
      return route.fulfill({ json: { items, counts: counts(items), cursor: "1" } });
    });
    await page.route(/\/api\/monitor\/sessions(\?.*)?$/, route => route.fulfill({ json: { main: null, items: [] } }));
    // The one 待回复 source, with the rows it is counted from (here: only the mocked tasks waiting on you).
    await page.route(/\/api\/monitor\/pending$/, route => {
      const items = tasks().filter(t => t.status === "NEEDS_CONFIRM").map(t => ({ part: "tasks", kind: "task", id: t.id, title: t.title, taskId: t.id, updatedAt: t.updatedAt }));
      const n = p => items.filter(i => i.part === p).length;
      return route.fulfill({ json: { main: n("main"), tasks: n("tasks"), anomalies: n("anomalies"), monitors: n("monitors"), total: items.length, items } });
    });
    page.on("request", r => { if (r.url().endsWith("/api/monitor/chats/messages") && r.method() === "POST") sent.push(r.postDataJSON()); });
    return page;
  }
  let context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  let page = await open(context);
  const by = name => page.getByRole("button", { name, exact: true }).first();
  const click = name => by(name).click();
  const field = () => page.locator(".mb-compose textarea");
  // Wait until the composer settles on a value (controlled React input; fill can race a re-render).
  const expectValue = v => page.waitForFunction(want => document.querySelector(".mb-compose textarea")?.value === want, v, { timeout: 5000 });
  // Sending is locked while a session loads; wait for the transcript first.
  const ready = () => page.waitForFunction(() => document.querySelector(".mb-stream .mb-reply") && !/读取对话/.test(document.querySelector(".mb-stream")?.textContent ?? ""));
  await page.goto(url);
  await page.locator("select").first().selectOption("fixture-super-admin");
  let releaseMain;
  const mainReady = new Promise(resolve => { releaseMain = resolve; });
  await page.route("**/api/monitor/sessions/main", async route => {
    await mainReady;
    await route.continue();
  }, { times: 1 });
  await click("进入本地演示");
  await page.getByLabel("给 moni 发消息").waitFor();
  await field().fill("你是谁");
  assert.equal(await page.locator(".mb-compose button[type=submit]").isDisabled(), true);
  const sideButton = page.getByRole("button", { name: "展开会话栏" });
  await sideButton.focus();
  releaseMain();

  // Personal-assistant home, no guide, no assistant picker or direct chat.
  // The composer appears before the main transcript finishes loading; wait for the welcome.
  await page.getByText("今天要我帮你做点什么？").waitFor();
  await expectValue("你是谁");
  assert(await sideButton.evaluate(el => document.activeElement === el), "late history must not steal keyboard focus");
  const body = await page.locator("body").innerText();
  assert.match(body, /今天要我帮你做点什么？/);
  assert.match(body, /moni · 你的个人助理/);
  assert.doesNotMatch(body, /使用指南|今天想聊点什么|查告警|设置提醒|新对话|历史对话|置顶/);
  assert.equal(await page.locator(".mb-starters button").count(), 0);
  // The review tab remains available without an actionable card or a second chat view.
  await page.locator(".mb-rail .review-tab").waitFor({ state: "attached" });
  assert.equal(await page.locator(".mb-chat-head .conversation-tabs, .mb-chat-head [aria-label=会话设置]").count(), 0);
  assert.equal(await page.locator(".mb-side:visible,.mb-rail:visible").count(), 0);
  assert.equal(await page.locator(".mb-compose button:visible").count(), 2);
  assert.equal(await field().getAttribute("placeholder"), "交代任务或提问…");
  assert.equal(await page.locator(".native-picker,.native-select,.new-thread,.nav-guide").count(), 0);
  await page.getByLabel("这台电脑").or(page.getByLabel("账号菜单")).first().click();
  assert.doesNotMatch(await page.locator(".account-sheet").innerText(), /使用指南/);
  await page.keyboard.press("Escape");
  await page.locator("body").click({ position: { x: 700, y: 400 } });

  // Even the first send must use the resolved main session.
  const firstSend = page.waitForResponse(res => res.url().endsWith("/chats/messages") && res.request().method() === "POST");
  await field().fill("你是谁");
  await field().press("Enter");
  await page.locator(".mb-reply").getByText(/^我是 moni，你的个人助理。你交代的事我会安排好、跟到底/).waitFor();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].nativeBot, undefined);

  // The clipboard stays inside this test page. Quoting and cancelling keep the typed draft.
  const firstChat = await (await firstSend).json();
  assert.equal(sent[0].chatId, firstChat.id);
  const intro = page.locator(".mb-stream .mb-reply").first();
  await page.mouse.move(1, 1);
  assert.equal(await intro.locator(".message-tools").evaluate(el => getComputedStyle(el).opacity), "0");
  await intro.hover();
  assert.match(await intro.locator(".message-tools time").innerText(), /\d\d:\d\d/);
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { value: { writeText: async text => { window.copied = text; } } }));
  await intro.getByLabel("复制消息").click();
  assert.equal(await page.evaluate(() => window.copied), firstChat.messages.at(-1).content);
  await field().fill("再具体点");
  await intro.hover();
  await intro.getByLabel("引用消息").click();
  const strip = page.locator(".mb-compose form .reply-strip");
  assert.match(await strip.innerText(), /正在回复 moni/);
  assert.equal(await field().inputValue(), "再具体点");
  await page.waitForFunction(() => document.activeElement === document.querySelector(".mb-compose textarea"));
  for (const width of [931, 390]) {
    await page.setViewportSize({width,height:758});
    await intro.hover();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    assert(await strip.evaluate(el => el.scrollWidth <= el.clientWidth && el.offsetHeight < 75));
    if (shots) await page.screenshot({ path: shots + "/" + width + "-reply.png" });
  }
  await page.setViewportSize({width:1440,height:900});
  await click("取消引用");
  assert.equal(await strip.count(), 0);
  assert.equal(await field().inputValue(), "再具体点");
  const mine = page.locator(".mb-mine").first();
  await mine.hover();
  await mine.getByLabel("引用消息").click();
  assert.match(await strip.innerText(), /正在回复\s*我/);
  await intro.hover();
  await intro.getByLabel("引用消息").click();
  await page.reload();
  await ready();
  await expectValue("再具体点");
  assert.match(await strip.innerText(), /正在回复 moni/);
  await page.route("**/api/monitor/chats/messages", route => route.fulfill({status:503, body:""}), {times:1});
  await field().press("Enter");
  await page.locator("#chat-feed .chat-feedback [role=alert]").waitFor();
  await expectValue("");
  assert.match(await strip.innerText(), /正在回复 moni/);
  const retryId = sent.at(-1).requestId;
  // Simulate the assistant response here. chat.test.ts exercises the real routes and thread adapter.
  await page.route("**/api/monitor/chats/messages", route => {
    const { message, replyTo } = route.request().postDataJSON();
    return route.fulfill({json:{...firstChat,messages:[...firstChat.messages,
      {id:randomUUID(),role:"USER",content:message,replyTo,createdAt:new Date().toISOString()}]}});
  }, {times:1});
  await page.getByRole("button", { name: "重试原消息" }).click();
  await page.locator(".mb-mine .sent-quote").waitFor();
  assert.equal(sent.at(-1).requestId, retryId);
  assert.equal(sent.at(-1).message, "再具体点");
  assert.deepEqual(sent.at(-1).replyTo, {author:"moni",text:firstChat.messages.at(-1).content});
  assert.equal(await strip.count(),0);
  await expectValue("");

  const download = page.waitForEvent("download");
  await findAction(page, "导出会话");
  assert.equal((await download).suggestedFilename(), "monitorbot-" + firstChat.id + ".txt");

  // Final verify P2-1/P2-2/P2-3: 上游会话 is the design draft's centred dialog; every row is titled by the task,
  // starts at the same left edge, and says the model as Bot 设置 does.
  const upItems = [["第 1 版安排", "moni·规划", "Kiro · claude-sonnet-5.5 · 高"], ["第 2 版安排", "moni·规划", "Kiro · claude-sonnet-5.5 · 高"],
    ["执行", "订单导出", "OpenAI 兼容 · deepseek-chat"]].map(([role, bot, model], i) =>
    ({ id: String(i + 1).repeat(32), bot, role, title: "F2 订单导出", model, live: false, updatedAt: Date.now() - (3 - i) * 60000 }));
  await page.route(/\/api\/monitor\/chats\/upstream\?/, route => route.fulfill({ json: { items: upItems, missing: 1 } }));
  await page.route(/\/api\/monitor\/chats\/upstream\/[a-f0-9]{32}$/, route => route.fulfill({ json: { session: { ...upItems[0], role: "上游会话" }, entries: [
    { id: "a".repeat(32), at: Date.now() - 90000, kind: "sent", text: "订单导出：导出格式（CSV 还是 JSON）必须先问我" },
    { id: "b".repeat(32), at: Date.now() - 80000, kind: "note", text: "本机助手服务自动重试了一次，已开始。第一次是因为没设上思考强度（Kiro 刚启动时还没列出这个模型的强度）" },
    { id: "d".repeat(32), at: Date.now() - 75000, kind: "card", title: "导出格式？", permission: false, question: true,
      answer: "answer", answerText: "用 CSV 格式", by: "monitorbot" },
    { id: "c".repeat(32), at: Date.now() - 70000, kind: "reply", text: "已安排订单导出。", final: true }] } }));
  await findAction(page, "上游会话");
  const upDialog = page.getByRole("dialog", { name: "上游会话" });
  await upDialog.locator(".up-list button").first().waitFor();
  const box = await upDialog.boundingBox();
  assert(Math.abs(box.x + box.width / 2 - 720) < 2 && box.width <= 576 && box.y > 0, "upstream sessions is a centred dialog: " + JSON.stringify(box));
  assert.deepEqual(await upDialog.locator(".up-list button small").allInnerTexts().then(t => t.map(s => s.split(" · 现在用 ")[0])), ["F2 订单导出", "F2 订单导出", "F2 订单导出"]);
  assert.match(await upDialog.locator(".up-list").innerText(), /现在用 Kiro · claude-sonnet-5\.5 · 高[\s\S]*现在用 OpenAI 兼容 · deepseek-chat/);
  const lefts = await upDialog.locator(".up-list button b").evaluateAll(els => els.map(e => Math.round(e.getBoundingClientRect().left)));
  assert.equal(new Set(lefts).size, 1, "rows start at the same left edge: " + lefts);
  assert.deepEqual(await upDialog.locator(".up-actions button").allInnerTexts(), ["返回对话"]);
  if (shots) await page.screenshot({ path: shots + "/upstream-list.png" });
  await upDialog.locator(".up-list button").first().click();
  await upDialog.getByRole("heading", { name: "上游会话 · 第 1 版安排" }).waitFor();
  await upDialog.getByText("已安排订单导出。").waitFor();
  await upDialog.getByText("提问 · 导出格式？ · 已回答（MonitorBot 回复）").waitFor();
  await upDialog.getByText("查看回答", { exact: true }).click();
  await upDialog.getByText("用 CSV 格式", { exact: true }).waitFor();
  assert.equal(await upDialog.locator(".up-card button, .up-card textarea").count(), 0);
  assert.match(await upDialog.locator(".up-note").innerText(), /自动重试了一次，已开始/);
  assert.match(await upDialog.locator(".up-facts").innerText(), /moni·规划 · 现在用 Kiro · claude-sonnet-5\.5 · 高/);
  assert.doesNotMatch(await upDialog.innerText(), /没能开始/);
  assert.deepEqual(await upDialog.locator(".up-actions button").allInnerTexts(), ["返回列表", "返回对话"]);
  if (shots) await page.screenshot({ path: shots + "/upstream-transcript.png" });
  await upDialog.getByRole("button", { name: "返回列表" }).click();
  await upDialog.locator(".up-list button").first().waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  assert(await upDialog.evaluate(el => el.scrollWidth <= el.clientWidth), "no sideways scroll at 390");
  if (shots) await page.screenshot({ path: shots + "/upstream-390.png" });
  await page.setViewportSize({ width: 1440, height: 900 });
  await upDialog.getByRole("button", { name: "返回对话" }).click();
  await upDialog.waitFor({ state: "hidden" });
  await page.unroute(/\/api\/monitor\/chats\/upstream\?/);
  await page.unroute(/\/api\/monitor\/chats\/upstream\/[a-f0-9]{32}$/);
  // Another chat made outside the main session becomes a task conversation (an old link target).
  const login = await page.request.get(url + "/api/monitor/session");
  const csrf = (await login.json()).csrfToken;
  const legacy = await page.request.post(url + "/api/monitor/chats/messages", { headers: { "x-csrf-token": csrf },
    data: { requestId: randomUUID(), message: "现在有哪些未关闭的告警？" } });
  legacyId = (await legacy.json()).id;
  await page.reload();
  await page.locator(".mb-reply").getByText(/^我是 moni/).first().waitFor();

  // 20+ sub-sessions. Design round 11: the left column is moni (with the one 待回复 number) and every sub-session
  // in one list, newest first; the right column is the same recent task list as the task page.
  if (await sideButton.isVisible()) await sideButton.click();
  await page.getByRole("button", { name: "展开详情栏" }).click();
  const side = page.locator(".mb-workspace > .mb-side");
  const rail = page.locator(".mb-workspace > .mb-rail");
  await side.locator(".mb-sub-row").first().waitFor();
  await side.locator(".mb-main-entry .entry-count").getByText("3", { exact: true }).waitFor();
  assert.equal(await side.locator(".sub-group").count(), 0);
  // 2026-12-17: the list head is 「子会话」 and one 「+」 (新建 moni 会话).
  assert.equal(await side.locator(".sub-head h3").innerText(), "子会话");
  await side.getByRole("button", { name: "新建 moni 会话" }).waitFor();
  assert.equal(await side.locator(".mb-sub-row").count(), 21);
  await page.setViewportSize({ width: 1144, height: 859 });
  await click("查看会话");
  const sessionDrawer = page.getByRole("dialog", { name:"会话", exact:true });
  await sessionDrawer.locator(".mb-sub-row").first().waitFor();
  assert.equal(await sessionDrawer.getByText(/^(会话记录|Bot 设置)$/).count(), 0);
  if (shots) await page.screenshot({ path: shots + "/sessions-1144.png" });
  const lastSession = sessionDrawer.locator(".mb-sub-row").last();
  await lastSession.scrollIntoViewIfNeeded();
  assert.ok(await lastSession.evaluate(el => el.getBoundingClientRect().bottom <= innerHeight));
  await page.keyboard.press("Escape");
  await sessionDrawer.waitFor({ state:"hidden" });
  await page.setViewportSize({ width: 1440, height: 900 });
  await side.locator(".mb-sub-row").first().waitFor();
  assert.deepEqual(await side.locator(".mb-sub-row strong").evaluateAll(els => els.slice(0, 2).map(e => e.textContent)), ["示例任务 22", "示例任务 21"]);
  // Each row shows its name, its time and its Bot, and no state words.
  const first = side.locator(".mb-sub-row").first();
  assert.equal(await first.locator(".sub-meta").innerText(), "测试看护");
  assert.match(await first.locator(".sub-row-head time").innerText(), /^(\d\d\/\d\d )?\d\d:\d\d$/);
  assert.doesNotMatch(await side.locator(".mb-sub-row").allInnerTexts().then(t => t.join("\n")), /运行中|排队|待回复|已暂停|失败|已完成|待核对|验收中|安排/);
  const long = side.locator(".mb-sub-row").filter({ hasText: "依赖升级检查" });
  assert.equal(await long.getAttribute("title"), tasks()[3].title);
  assert(await long.locator("strong").evaluate(el => el.scrollWidth > el.clientWidth), "long titles are truncated");
  const readList = panel => panel.locator(".task-row").evaluateAll(rows => rows.map(row => ({
    title: row.querySelector("strong").textContent, status: row.querySelector(".pill").textContent,
    line: row.querySelector(".sub-meta").textContent, time: row.querySelector("time").textContent,
    at: Date.parse(row.querySelector("time").dateTime),
  })));
  await rail.locator(".task-row").first().waitFor();
  const mainList = await readList(rail);
  assert.equal(await rail.locator(".sub-group, details").count(), 0);
  assert.equal(await side.getByRole("button", { name: "工具", exact: true }).count(), 0);
  assert.equal(await side.getByText(/^(会话记录|Bot 设置)$/).count(), 0);
  assert.equal(mainList.length, 22);
  const taskTab = rail.getByRole("tab", { name: "任务，运行中 3" });
  assert.equal(await taskTab.getAttribute("aria-selected"), "true");
  await taskTab.press("ArrowRight");
  const alerts = rail.getByRole("tab", { name: /^异常，未查看/ });
  assert.equal(await alerts.getAttribute("aria-selected"), "true");
  assert.equal(await rail.locator(".task-row, input[type=checkbox]").count(), 0);
  await alerts.press("ArrowLeft");
  assert.deepEqual(await readList(rail), mainList);
  assert.equal(mainList.filter(r => r.status === "待回复").length, 3);
  assert.equal(mainList.filter(r => r.status === "已暂停").length, 3);
  assert.equal(mainList.filter(r => r.status === "已完成").length, 3);
  assert.equal(mainList.filter(r => r.status === "没做成").length, 2);
  assert.ok(!mainList.some(r => r.title === "候选版本遗漏修复"));
  assert.ok(mainList.every((r, i) => Number.isFinite(r.at) && r.time && (!i || r.at <= mainList[i - 1].at)));
  // The magnifier opens the search box with the cursor in it; Esc closes it and clears the words.
  assert.equal(await rail.locator('input[aria-label="搜索任务"]').count(), 0);
  await rail.getByRole("button", { name: "搜索任务" }).click();
  assert.equal(await rail.locator('input[aria-label="搜索任务"]').evaluate(el => el === document.activeElement), true);
  await rail.locator('input[aria-label="搜索任务"]').fill("代码助手");
  assert.equal(await rail.locator(".task-row:visible").count(), 11);
  await rail.locator('input[aria-label="搜索任务"]').press("Escape");
  assert.equal(await rail.locator('input[aria-label="搜索任务"]').count(), 0);
  await page.waitForFunction(() => document.activeElement?.matches(".mb-rail .task-search-toggle"), null, { timeout: 2000 });
  await rail.getByRole("button", { name: "搜索任务" }).click();
  await rail.locator('input[aria-label="搜索任务"]').fill("候选版本遗漏修复");
  await rail.getByText("没有符合条件的任务").waitFor();
  assert.equal(await taskTab.locator(".count").innerText(), "3");
  assert.equal(await rail.locator(".task-row").count(), 0);
  await rail.locator('input[aria-label="搜索任务"]').press("Escape");
  if (shots) await page.screenshot({ path: shots + "/1440-main.png" });
  // An old #tasks/<filter> address still reaches the first matching row; a task row opens its detail there.
  await page.evaluate(() => { location.hash = "#tasks/done"; });
  await page.locator(".task-list-panel .task-row[data-group=done]").first().waitFor();
  assert.equal(await page.locator(".task-list-panel .sub-group").count(), 0);
  assert.deepEqual(await readList(page.locator(".task-list-panel")), mainList);
  await page.locator(".work-header nav").getByRole("button", { name: "Bot 对话" }).click();
  await rail.locator('.task-row[data-row="task:00000000-0000-4000-8000-000000000006"]').click();
  await page.locator(".task-reader h1").getByText("示例任务 6").waitFor();
  assert.equal(new URL(page.url()).hash, "#tasks/t/00000000-0000-4000-8000-000000000006");
  // A task in the address that is not in the list is never swapped for another one (its controls would act on that one).
  await page.evaluate(() => { location.hash = "#tasks/t/00000000-0000-4000-8000-000000000999"; });
  await page.locator(".task-reader").getByText("列表中找不到这件任务").waitFor();
  assert.equal(await page.locator(".task-reader .task-command, .task-reader h1").count(),0);
  assert.equal(await page.locator(".task-dock").count(), 0);
  await page.locator(".task-reader").getByRole("button",{name:"返回任务列表"}).click();
  assert.equal(new URL(page.url()).hash, "#tasks");
  await page.locator(".task-reader h1").waitFor();
  await page.locator(".work-header nav").getByRole("button", { name: "Bot 对话" }).click();

  // Keyboard: arrows move through the list, focus is visible; completed tasks stay visible after reload.
  await side.getByRole("button", { name: "主会话 · moni" }).focus();
  await page.keyboard.press("ArrowDown");
  assert(await page.evaluate(() => document.activeElement?.classList.contains("mb-sub-row")));
  assert.notEqual(await page.evaluate(() => getComputedStyle(document.activeElement).outlineStyle), "none");
  await page.reload();
  await rail.locator(".task-row").first().waitFor();
  await rail.locator(".task-row[data-group=done]").first().waitFor();
  assert.deepEqual(await readList(rail), mainList);

  // Task conversations use the same composer, with independent drafts.
  await field().fill("主会话里的草稿");
  await side.locator(".mb-sub-row").filter({ hasText: "订单导出加客户名称列" }).click();
  await page.getByRole("group", { name: "子会话视图" }).waitFor();
  await page.locator(".mb-stream").getByText(/异常记录/).first().waitFor();
  assert.equal(await page.locator(".sub-readonly").count(), 0);
  await field().fill("子会话草稿");
  // Design round 11: the sub-session's right column is the same task list, with this task marked.
  await alerts.click();
  await rail.getByRole("tabpanel", { name: "未查看的异常" }).waitFor();
  await taskTab.click();
  await rail.locator(".rail-tasks .task-row[aria-current]").filter({ hasText: "订单导出加客户名称列" }).waitFor();
  assert.deepEqual(await readList(rail), mainList);
  assert.equal(new URL(page.url()).hash, "#chat/" + legacyId);
  if (shots) await page.screenshot({ path: shots + "/1440-sub.png" });
  // In a sub-session the main feed must still poll, but cannot mark an alert as displayed.
  const noticeId = randomUUID();
  const mockAlert = { id:noticeId, kind:"ALERT", state:"GENERATED", title:"异步检查出现异常",
    body:"仅用于测试", createdAt:new Date().toISOString(), eventId:null, notificationId:null, task:null };
  const reminders = "**/api/monitor/reminders";
  await page.route(reminders, route => route.fulfill({ json:{items:[mockAlert]} }));
  const refreshAlerts = async (leave = false) => {
    const response = page.waitForResponse(r => r.url().endsWith("/api/monitor/reminders"));
    await page.evaluate(leave => {
      // A visible window wakes the poller. Hide it before the response gets back.
      delete document.visibilityState;
      window.dispatchEvent(new Event("focus"));
      if (leave) Object.defineProperty(document, "visibilityState", {configurable:true,value:"hidden"});
    }, leave);
    await (await response).finished();
  };
  await refreshAlerts(true);
  await page.waitForFunction(() => document.title.startsWith("(1) "));
  await refreshAlerts(true);
  assert.equal(await page.locator('[data-reminder="' + noticeId + '"]').count(),0);
  assert.match(await page.title(), /^\(1\) /);
  await page.unroute(reminders);
  await refreshAlerts();
  await page.evaluate(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expectValue("子会话草稿");
  await side.locator(".mb-main-entry").click();
  await page.getByRole("group", { name: "主会话视图" }).waitFor();
  await page.getByLabel("给 moni 发消息").waitFor();
  assert.equal(await field().inputValue(), "主会话里的草稿");
  assert.equal(new URL(page.url()).hash, "#chat/main");

  // IME: Enter while composing (and right after compositionend, as Safari fires it) never sends.
  const before = sent.length;
  // The main session's transcript finished loading (the box is locked while it loads) before the box is edited.
  await ready();
  await page.waitForFunction(() => !document.querySelector(".mb-compose textarea")?.readOnly);
  await field().fill("");
  await expectValue("");
  await field().fill("选字中");
  await expectValue("选字中");
  await field().evaluate(el => {
    el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", isComposing: true, bubbles: true, cancelable: true }));
    el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "选字中" }));
    el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true }));
  });
  await page.waitForTimeout(300);
  assert.equal(sent.length, before);
  assert.equal(await field().inputValue(), "选字中");
  await field().press("Shift+Enter");
  assert.equal(await field().inputValue(), "选字中\n");
  await field().fill("");

  // The composer cannot create a task masquerading as a conversation.
  await field().fill("把今天的消息里需要我回复的筛出来");
  await click("对话工具");
  assert.equal(await page.getByRole("button", { name: "另开子会话" }).count(), 0);
  await page.keyboard.press("Escape");
  assert.equal(accepted.length, 0);
  assert.equal(await field().inputValue(), "把今天的消息里需要我回复的筛出来");
  await field().fill("");

  // Rename: the header, main entry, composer, settings and main-owned tasks follow at once.
  const settings = await openBotSettings(page);
  const botId = randomUUID();
  await page.route("**/api/monitor/managed-bots", route => route.fulfill({json:{
    items:[{id:botId, name:"代码助手", duty:"编写代码", model:{instanceId:"kiro",model:"demo-model",intensity:""}}],
  }}), {times:1});
  await page.route("**/api/monitor/managed-bots/" + botId + "/record", route => route.fulfill({json:{
    capability:"代码助手", lessons:[], total:0, invalidated:0, retired:0,
  }}), {times:2});
  await settings.locator("button.bc-row").filter({hasText:"子 Bot"}).click();
  const subPanel = page.getByRole("dialog", {name:"子 Bot", exact:true});
  await subPanel.getByText("代码助手", {exact:true}).waitFor();
  assert.match(await subPanel.innerText(), /只读/);
  const profileButton = subPanel.getByRole("button", {name:"代码助手 · 改进档案"});
  await profileButton.waitFor();
  assert.doesNotMatch(await subPanel.innerText(), /demo-model/);
  assert.equal(await subPanel.locator('.sb-chat,[aria-label*="打开最近一次"]').count(),0);
  await profileButton.click();
  const archive = page.getByRole("dialog", {name:"子 Bot · 代码助手"});
  await archive.getByRole("heading", {name:/改进档案/}).waitFor();
  assert.equal(await settings.locator("dialog[open]").count(), 1);
  assert.match(await archive.innerText(), /demo-model/);
  await archive.getByRole("button",{name:"返回子 Bot 列表"}).click();
  assert.equal(await profileButton.evaluate(button => button === document.activeElement), true);
  await profileButton.click();
  await archive.waitFor();
  await page.keyboard.press("Escape");
  await archive.waitFor({state:"hidden"});
  await subPanel.getByRole("button", {name:"改进档案"}).waitFor();
  await page.keyboard.press("Escape");
  await subPanel.waitFor({state:"hidden"});
  assert.doesNotMatch(await settings.innerText(), /新建助手|切换|绑定并使用/);
  await settings.locator(".bc-profile").click();
  await settings.getByLabel("主 Bot 名称").fill("代码助手");
  await settings.getByRole("button", { name: "保存名字" }).click();
  await settings.getByText("不能与子 Bot 重名。").waitFor();
  await settings.getByLabel("主 Bot 名称").fill("小助");
  await settings.getByRole("button", { name: "保存名字" }).click();
  await settings.getByText("已保存").waitFor();
  assert.deepEqual(patches, ["小助"]);
  await page.keyboard.press("Escape");
  await settings.locator(".bc-profile").getByText("小助").waitFor();
  await page.locator(".work-header nav").getByRole("button", { name:"Bot 对话" }).click();
  await page.getByLabel("给 小助 发消息").waitFor();
  assert.equal((await side.locator(".mb-main-entry b").innerText()).trim(), "小助");
  await side.getByRole("button", { name: "主会话 · 小助" }).waitFor();
  assert.equal(await side.locator(".mb-sub-row").filter({ hasText: "示例任务 6" }).count(), 0);
  await rail.locator(".task-row").filter({ hasText: "示例任务 6" }).waitFor();
  await page.reload();
  await page.getByLabel("给 小助 发消息").waitFor();
  await ready();

  // A single provider request collects all choices and can be reopened from the review tab.
  const multi={id:randomUUID(),turnId:randomUUID(),kind:"question",title:"请补充 2 项信息",detail:"",options:[],questions:[
    {question:"格式",options:[{label:"CSV"},{label:"JSON"}],multiSelect:false,optional:false,custom:false},
    {question:"列名",options:[{label:"日期"},{label:"城市"}],multiSelect:true,optional:false,custom:true}
  ]};
  await page.route("**/api/monitor/chats/messages",route=>route.fulfill({json:{...firstChat,
    nativeBot:"moni",status:"WAITING_APPROVAL",pending:multi}}),{times:1});
  await page.route("**/api/monitor/chats/"+firstChat.id+"/respond",route=>{
    const choice=route.request().postDataJSON();
    assert.deepEqual(choice,{actionId:multi.id,behavior:"answer",message:JSON.stringify([["CSV"],["日期","城市"]])});
    return route.fulfill({json:firstChat});
  },{times:1});
  await field().fill("选择导出格式和列名");
  await field().press("Enter");
  const form=page.locator(".mb-questions");
  const pick=label=>form.getByRole("button",{name:label,exact:true});
  await pick("CSV").click();
  assert(await pick("提交回答").isDisabled());
  await pick("日期").click();
  await pick("城市").click();
  await pick("提交回答").click();
  await form.waitFor({state:"hidden"});

  // The event stream can end before history settles. Keep the preview and the next draft until then.
  const liveTurn = randomUUID();
  const liveMessage = {id:liveTurn,role:"USER",content:"讲个故事",createdAt:new Date().toISOString()};
  const earlier = Array.from({length:16}, (_,i) => ({
    id:randomUUID(), role:i%2 ? "ASSISTANT" : "USER", content:"先前的消息 " + i, createdAt:at(20-i),
  }));
  const working = {...firstChat, nativeBot:"moni", status:"WORKING", liveTurn, messages:[...earlier,liveMessage]};
  const historyUrl = "**/api/monitor/chats/" + firstChat.id;
  const afterInput = ms => new Date(Date.parse(liveMessage.createdAt) + ms).toISOString();
  const another = {...liveMessage,id:randomUUID(),content:"另外整理五月订单",createdAt:afterInput(1)};
  const orderReply = {id:another.id+"-reply",role:"ASSISTANT",content:"已单独接下五月订单。",createdAt:afterInput(2)};
  let pending = working, settled = false;
  await page.route(historyUrl, route => route.fulfill({json:settled ? {...firstChat, messages:[
    liveMessage, another, orderReply, {id:liveTurn+"-reply",role:"ASSISTANT",content:"风停了。\n\n小船靠岸了。",createdAt:afterInput(3)},
  ]} : pending}));
  await page.route(historyUrl+"/stream/"+liveTurn, route => route.fulfill({
    contentType:"text/event-stream",body:'data: "风停了。"\n\ndata: "风停了。\\n\\n小船靠岸"\n\n',
  }));
  await page.route("**/api/monitor/chats/messages",route=>route.fulfill({json:working}),{times:1});
  await field().fill(liveMessage.content);
  await field().press("Enter");
  const preview = page.locator(".mb-streaming");
  await preview.getByText("小船靠岸",{exact:true}).waitFor();
  assert.equal(await preview.getByText("风停了。",{exact:true}).count(),1);
  assert.equal(await preview.locator(".message-tools").count(),0);
  // A long history followed by a live reply must scroll only within the feed.
  // Trying to scroll past the last message used to push the whole workspace off screen.
  for (const size of [{width:1083,height:859},{width:390,height:844},{width:1440,height:900}]) {
    await page.setViewportSize(size);
    const frame = await page.locator("#chat-feed").evaluate(feed => {
      feed.scrollTop = feed.scrollHeight;
      window.scrollTo(0, document.documentElement.scrollHeight);
      const rect = selector => document.querySelector(selector).getBoundingClientRect();
      const bar = rect(".work-header"), head = rect(".mb-chat-head"), rail = rect(".mb-rail");
      return {
        longHistory: feed.scrollTop > 0,
        pageOverflow: document.documentElement.scrollHeight - innerHeight,
        pageOffset: window.scrollY,
        headerVisible: head.top >= bar.bottom - 1,
        inputAtBottom: Math.abs(rect(".mb-compose").bottom - innerHeight) <= 1,
        railAligned: !rail.width || (Math.abs(rail.top - head.top) <= 1 && Math.abs(rail.bottom - innerHeight) <= 1),
      };
    });
    if (shots) await page.screenshot({path:shots + "/" + size.width + "-stream.png"});
    assert.deepEqual(frame,{longHistory:true,pageOverflow:0,pageOffset:0,headerVisible:true,inputAtBottom:true,railAligned:true},
      "streaming with a long history at " + size.width);
  }
  assert.equal(await field().getAttribute("placeholder"),"输入消息…");
  assert.equal(await page.locator(".mb-compose button[type=submit]").innerText(),"发送");
  await page.route("**/api/monitor/chats/messages", route => {
    assert.equal(route.request().postDataJSON().localOnly,undefined);
    pending = {...working, routing:[another.id], messages:[...earlier,liveMessage,another]};
    return route.fulfill({json:pending});
  },{times:1});
  await field().fill(another.content);
  await field().press("Enter");
  // A shared progress line follows the transcript, including any live previews.
  const waitingAfter = text => page.locator(`.mb-mine:has-text(${JSON.stringify(text)}) ~ .mb-progress`).filter({hasText:"正在回复…"});
  await waitingAfter(another.content).waitFor();
  const history = await page.locator(".mb-transcript").innerText();
  assert.match(history, /讲个故事[\s\S]*另外整理五月订单[\s\S]*小船靠岸[\s\S]*正在回复…/);
  const both=[{id:liveTurn,queued:false},{id:another.id,queued:true}];
  // The query is still running throughout. Collapsing the rail must reclaim
  // the space immediately, without a reload or waiting for the result.
  const ack = {id:randomUUID(),role:"ASSISTANT",lookupFor:another.id,createdAt:afterInput(2),
    content:"我去核对截至今天的近期新闻，带回几条有来源的要点，并附上原文链接。"};
  pending={...working,lookingUp:true,streams:[both[0],{id:another.id,research:true,announced:true}],
    messages:[...earlier,liveMessage,another,ack]};
  const running = page.locator(`[data-message-id="${ack.id}"]`);
  await running.locator(".lookup-running").waitFor();
  await page.setViewportSize({width:814,height:758});
  const lineCount = () => running.locator(".mb-markdown p").evaluate(p =>
    Math.round(p.getBoundingClientRect().height / parseFloat(getComputedStyle(p).lineHeight)));
  await by("收起详情栏").waitFor();
  assert.ok(await lineCount() > 1);
  await click("收起详情栏");
  assert.equal(await lineCount(), 1, "the query indicator must not force an extra line");
  await click("展开详情栏");
  assert.ok(await lineCount() > 1);
  await page.setViewportSize({width:1440,height:900});
  assert.equal(await lineCount(), 1);
  await running.getByRole("status", {name:"正在查询"}).waitFor();
  pending={...working,lookingUp:true,streams:both,messages:[...earlier,liveMessage,another]};
  await page.getByText("已接收，等待执行…",{exact:true}).waitFor();
  await page.route(historyUrl+"/stream/"+another.id, route=>route.fulfill({
    contentType:"text/event-stream",body:'data: "订单共十条"\n\n'
  }));
  pending={...pending,streams:both.map(s=>({...s,queued:false}))};
  await preview.getByText("订单共十条",{exact:true}).waitFor();
  assert.equal(await preview.count(),2);
  await field().fill("下一句");
  const feed = page.locator("#chat-feed");
  await feed.evaluate(el => { el.scrollTop = 50; });
  await page.locator(".mb-latest").waitFor();
  pending={...working,messages:[...earlier,liveMessage,another,orderReply]};
  await page.getByText("已单独接下五月订单。",{exact:true}).waitFor();
  assert.equal(await preview.count(),1);
  assert.equal(await preview.getByText("小船靠岸",{exact:true}).count(),1);
  assert.equal(await feed.evaluate(el => el.scrollTop),50, "a second reply must respect the reading position");
  await click("↓ 回到最新");
  await page.locator(".mb-latest").waitFor({state:"hidden"});
  settled = true;
  await waitingAfter(another.content).waitFor({state:"hidden"});
  await page.getByText("已单独接下五月订单。",{exact:true}).waitFor();
  await page.getByText("小船靠岸了。",{exact:true}).waitFor();
  // The second request finished first. Settling the first must not reorder the conversation into pairs.
  assert.match(await page.locator(".mb-transcript").innerText(), /讲个故事[\s\S]*另外整理五月订单[\s\S]*已单独接下五月订单。[\s\S]*小船靠岸了。/);
  assert.equal(await page.getByText("风停了。",{exact:true}).count(),1);
  assert.equal(await preview.count(),0);
  assert.equal(await page.locator(".mb-reply").filter({hasText:"小船"}).count(),1);
  assert.equal(await field().inputValue(),"下一句");
  await page.unroute(historyUrl);

  // Hold the first HTTP response itself. A second send must reach the server before it is released.
  const firstNews = {...liveMessage, id:randomUUID(), content:"看看最近有什么 AI 新闻"};
  const secondNews = {...liveMessage, id:randomUUID(), content:"再看看最近有什么小孩相关的新闻"};
  const slowChat = {...working, liveTurn:firstNews.id, messages:[firstNews]};
  let releaseFirst, delayedId, received;
  const held = new Promise(resolve => { releaseFirst = resolve; });
  await page.route(historyUrl, route => route.fulfill({json:received ?? slowChat}));
  await page.route(historyUrl+"/stream/"+firstNews.id, route => route.fulfill({
    contentType:"text/event-stream",body:'data: "正在整理新闻"\\n\\n'
  }));
  await page.route("**/api/monitor/chats/messages", async route => {
    const body = route.request().postDataJSON();
    assert.equal(body.localOnly,undefined);
    if (body.message === firstNews.content) {
      delayedId=body.requestId;
      await held;
      return route.fulfill({json:{...slowChat,acceptedRequestId:delayedId}});
    }
    assert.equal(body.message,secondNews.content);
    assert.notEqual(body.requestId,delayedId);
    received={...slowChat, messages:[firstNews,secondNews], routing:[secondNews.id],
      acceptedRequestId:body.requestId, acceptedRequestIds:[delayedId,body.requestId]};
    return route.fulfill({json:received});
  },{times:2});
  await field().fill(firstNews.content);
  await field().press("Enter");
  await page.locator(".mb-receipt").filter({hasText:"发送中"}).waitFor();
  await field().fill(secondNews.content);
  assert.equal(await field().isEditable(),true);
  assert.equal(await page.locator(".mb-compose button[type=submit]").isEnabled(),true);
  await page.locator(".mb-compose button[type=submit]").click();
  const checking = waitingAfter(secondNews.content);
  await checking.waitFor({timeout:4000});
  assert.equal(await field().evaluate(el => el === document.activeElement),true);
  assert.equal(await page.locator(".mb-mine").filter({hasText:firstNews.content}).count(),1);
  assert.equal(await page.locator(".mb-mine").filter({hasText:secondNews.content}).count(),1);
  await field().fill("留着的第三句");
  const delayedDone=page.waitForResponse(r=>r.url().endsWith("/chats/messages") && r.request().postDataJSON().requestId===delayedId);
  releaseFirst();
  await delayedDone;
  await page.locator(".mb-receipt").waitFor({state:"hidden"});
  assert.equal(await field().inputValue(),"留着的第三句");
  assert.equal(await page.locator("#chat-feed .chat-feedback [role=alert]").count(),0);
  await checking.waitFor();
  // Even an older server's rejection must leave the text editable and avoid monitoring-only advice.
  await page.route("**/api/monitor/chats/messages", route => route.fulfill({
    status: 409, json: { message: "当前只能查询本项目的告警、任务或运行中的监控。普通消息请等待原任务完成或新建对话。" },
  }), { times: 1 });
  await field().press("Enter");
  const rejected = page.locator("#chat-feed .chat-feedback [role=alert]");
  await rejected.waitFor();
  assert.equal(await rejected.innerText(), "这条消息没发出。请刷新页面后重新发送。");
  await expectValue("留着的第三句");
  await field().fill("改写第三句");
  await rejected.waitFor({ state: "hidden" });
  assert.equal(await page.locator(".mb-compose button[type=submit]").isEnabled(), true);
  // A failed send cannot stop the previous stream or block another send.
  await page.route("**/api/monitor/chats/messages",route=>route.fulfill({status:503,body:""}),{times:1});
  await field().press("Enter");
  await page.getByRole("button",{name:"重试原消息"}).waitFor();
  const later = {...liveMessage,id:randomUUID(),content:"继续发第四句"};
  await page.route("**/api/monitor/chats/messages",route=>{
    assert.equal(route.request().postDataJSON().localOnly,undefined);
    received={...firstChat,messages:[firstNews,secondNews,later],acceptedRequestId:route.request().postDataJSON().requestId};
    return route.fulfill({json:received});
  },{times:1});
  await field().fill(later.content);
  await field().press("Enter");
  await checking.waitFor({state:"hidden",timeout:4000});
  await page.getByText(later.content,{exact:true}).waitFor();
  await page.getByRole("button",{name:"不再重试"}).click();
  await page.unroute(historyUrl);

  // Startup troubleshooting is optional. A quoted retry sends just the original, through the normal message route.
  const failedId = randomUUID(), createdAt = new Date().toISOString();
  const question = "看看今天的模型更新";
  const explanation = "Kiro 登录已过期。请在终端运行 kiro-cli login，登录后回复「重试」。";
  await page.route("**/api/monitor/chats/messages", route => route.fulfill({json: {...firstChat, status: "FAILED", messages: [
    {id:failedId, role:"USER", content:question, createdAt},
    {id:failedId+"-reply", role:"ASSISTANT", content:explanation, createdAt,
      startIssue:{detail:"Kiro · HTTP 401 · 登录已过期", retryable:true}}
  ]}}), {times:1});
  await field().fill(question);
  await field().press("Enter");
  const failure = page.locator(".mb-reply").filter({has:page.locator(".model-err")});
  await failure.locator(".model-cmd").waitFor();
  await failure.locator("summary").press("Enter");
  await failure.getByText(/HTTP 401/).waitFor();
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { value: { writeText: async text => { window.copied = text; } } }));
  await failure.hover();
  await failure.getByLabel("复制消息").click();
  assert.equal(await page.evaluate(() => window.copied), explanation);
  if (shots) await page.screenshot({path:shots+"/error-details.png"});
  await failure.getByLabel("引用消息").click();
  assert.doesNotMatch(await strip.innerText(), /401|错误详情/);
  await page.route("**/api/monitor/chats/messages", route => route.fulfill({json:firstChat}), {times:1});
  await field().fill("重试");
  await field().press("Enter");
  await failure.waitFor({state:"detached"});
  assert.equal(sent.at(-1).message, "重试");
  assert.deepEqual(sent.at(-1).replyTo, {author:"小助",text:explanation});
  assert.notEqual(sent.at(-1).requestId, sent.at(-2).requestId);
  await expectValue("");
  assert.equal(await strip.count(), 0);

  // A model that already explained the outage needs just one actionable link.
  const interrupted = /\/api\/monitor\/chats\/[a-f0-9-]{36}(\?|$)/;
  await page.route(interrupted, async route => {
    const response = await route.fetch();
    const view = await response.json();
    const answer = view.messages.findLast(m => m.role === "ASSISTANT");
    answer.content = "现在查不到（工具没连上），点任务列表里那一件看每一步。";
    view.toolsUnavailable = answer.id;
    return route.fulfill({ response, json: view });
  });
  await page.reload();
  await ready();
  const unavailable = page.locator(".mb-reply").filter({ hasText: "工具没连上" });
  await unavailable.getByRole("button", { name: "打开任务列表" }).waitFor();
  assert.equal(((await unavailable.innerText()).match(/查不到/g) ?? []).length, 1);
  await page.unroute(interrupted);

  // Full quit and relaunch: drafts and the pending request ID survive (storage state only).
  await field().fill("现在有哪些未关闭的告警？");
  let lost = 0;
  await page.route("**/api/monitor/chats/messages", async route => {
    if (lost++ === 0) return route.fulfill({ status: 503, body: "" });
    return route.continue();
  });
  await page.evaluate(() => {
    window.startedSend = 0;
    document.addEventListener("keydown", e => { if (e.key === "Enter") window.startedSend = performance.now(); }, { once: true, capture: true });
    const observer = new MutationObserver(() => {
      if (document.querySelector(".mb-mine .mb-receipt")?.textContent.includes("发送中")) {
        window.echoMs = performance.now() - window.startedSend;
        observer.disconnect();
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
  });
  await field().press("Enter");
  await field().fill("下一句草稿");
  await page.locator("#chat-feed .chat-feedback [role=alert]").waitFor();
  const ms = await page.evaluate(() => window.echoMs);
  console.log("optimistic echo ms", ms);
  assert(ms >= 0 && ms < 100);
  const state = await context.storageState();
  await context.close();
  context = await browser.newContext({ viewport: { width: 1440, height: 900 }, storageState: state });
  page = await open(context);
  await page.goto(url + "/#chat/main");
  await page.getByLabel("给 小助 发消息").waitFor();
  await ready();
  assert.equal(await field().inputValue(), "下一句草稿");
  const retry = page.getByRole("button", { name: "重试原消息" });
  await retry.click();
  await page.locator(".mb-mine .mb-receipt").filter({ hasText: /发送中|还没确认发出/ }).waitFor({ state: "hidden" });
  const retries = sent.filter(s => s.message === "现在有哪些未关闭的告警？");
  assert.equal(retries.length, 2);
  assert.equal(retries[0].requestId, retries[1].requestId);
  assert.equal(await page.locator(".mb-mine").filter({ hasText: "现在有哪些未关闭的告警？" }).count(), 1);
  assert.equal(await field().inputValue(), "下一句草稿");
  // A lost reply after commit is reconciled from history without sending again.
  await page.route("**/api/monitor/chats/messages", async route => {
    const receipt = await route.fetch();
    assert.equal(receipt.ok(), true, "expected accepted message, status " + receipt.status());
    const committed = await receipt.json();
    assert.equal(committed.acceptedRequestId, route.request().postDataJSON().requestId);
    // Another window can finish a later turn before the sender reopens this page.
    const other = await page.request.post(url + "/api/monitor/chats/messages", {
      headers: { "x-csrf-token": (await (await page.request.get(url + "/api/monitor/session")).json()).csrfToken },
      data: { chatId: committed.id, requestId: randomUUID(), message: "你是谁" },
    });
    assert.equal(other.ok(), true);
    assert.notEqual((await other.json()).acceptedRequestId, committed.acceptedRequestId);
    return route.fulfill({ status: 503, body: "" });
  }, { times: 1 });
  await field().fill("你是谁？");
  await field().press("Enter");
  await page.locator("#chat-feed .chat-feedback [role=alert]").waitFor();
  await page.reload();
  await ready();
  await page.locator(".mb-mine").filter({ hasText: "你是谁？" }).first().waitFor();
  await page.getByRole("button", { name: "重试原消息" }).waitFor({ state: "hidden" });
  assert.equal(await page.locator(".mb-mine").filter({ hasText: "你是谁？" }).count(), 1);
  await field().fill("");

  // Old links: #chat/<id> opens that chat as a task conversation, #chat/main the main session.
  await page.goto(url + "/#chat/" + legacyId);
  await page.getByRole("group", { name: "子会话视图" }).waitFor();
  await page.goto(url + "/#chat/main");
  await page.getByLabel("给 小助 发消息").waitFor();

  // 390 px: sessions dialog, open a sub-session, back keeps the main draft.
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  await field().fill("窄屏草稿");
  if (shots) await page.screenshot({ path: shots + "/390-main.png" });
  await click("查看会话");
  const sessions = page.getByRole("dialog", { name: "会话" });
  await sessions.locator(".mb-sub-row").first().waitFor();
  if (shots) await page.screenshot({ path: shots + "/390-sessions.png" });
  await sessions.locator(".mb-sub-row").filter({ hasText: "订单导出加客户名称列" }).click();
  await page.getByRole("group", { name: "子会话视图" }).waitFor();
  await page.locator(".mb-stream .mb-reply").first().waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  if (shots) await page.screenshot({ path: shots + "/390-sub.png" });
  const subReply = page.locator(".mb-stream .mb-reply").first();
  await subReply.hover();
  await subReply.getByLabel("引用消息").click();
  await page.getByLabel("给 小助 发消息").waitFor();
  assert.equal(new URL(page.url()).hash, "#chat/" + legacyId);
  assert.notEqual(await field().inputValue(), "窄屏草稿");
  await page.locator(".reply-strip").getByText(/正在回复/).waitFor();
  await click("取消引用");
  await click("主会话");
  await page.getByRole("group", { name: "主会话视图" }).waitFor();
  await expectValue("窄屏草稿");
  await click("查看详情");
  await page.getByRole("dialog", { name: "详情" }).getByRole("tab", { name: /^任务，运行中/ }).waitFor();
  await page.keyboard.press("Escape");
  if (shots) {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.screenshot({ path: shots + "/1440-many.png", fullPage: false });
  }
  await field().fill("");
  assert.deepEqual(errors, []);
  console.log("PASS: moni home, no guide or picker, 20+ sub-sessions, task conversation, local quote, separate drafts, IME, parallel, rename, relaunch retry, old links, 390 back");
} finally {
  await browser?.close();
  await app?.close();
  await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
  await database.close();
}
