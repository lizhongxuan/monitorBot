// PA-03 browser regression: one main session with moni, read-only sub-sessions,
// rename, persisted drafts and request IDs, IME, keyboard, narrow screens and old links.
// The task/session/assistant routes are mocked in the browser with the contract shapes.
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

const at = minutes => new Date(Date.now() - minutes * 60000).toISOString();
let legacyId = null;
const statuses = ["RUNNING", "QUEUED", "NEEDS_CONFIRM", "PAUSED", "UNKNOWN", "DONE", "FAILED", "CHECKING"];
const bots = ["代码助手", "测试看护"];
function tasks() {
  const items = Array.from({ length: 22 }, (_, i) => ({
    id: "00000000-0000-4000-8000-" + String(i + 1).padStart(12, "0"), receipt: "T-" + String(i + 1).padStart(6, "0"),
    title: i === 3 ? "依赖升级检查（vite、typescript、playwright、react、fastify 与其余全部开发依赖的版本核对）" : "示例任务 " + (i + 1),
    status: statuses[i % statuses.length], acceptance: "NONE", revision: 1, attempt: i % 3,
    owner: i === 5 ? { kind: "main", botId: null, name: "moni" } : { kind: "sub", botId: "b" + (i % 2), name: bots[i % 2] },
    sessionId: null, parentSessionId: null, dependsOn: [], summary: "第 " + (i + 1) + " 项的进度", createdAt: at(90), updatedAt: at(60 - i),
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
    // The one 等你决定 source, with the rows it is counted from (here: the mocked tasks waiting on you, and one 异常).
    await page.route(/\/api\/monitor\/pending$/, route => {
      const items = [...tasks().filter(t => t.status === "NEEDS_CONFIRM").map(t => ({ part: "tasks", kind: "task", id: t.id, title: t.title, taskId: t.id })),
        { part: "anomalies", kind: "event", id: "00000000-0000-4000-8000-000000000901", title: "候选版本遗漏修复", taskId: null }];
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
  await click("进入本地演示");
  await page.getByLabel("给 moni 发消息").waitFor();

  // Personal-assistant home, no guide, no assistant picker or direct chat.
  // The composer appears before the main transcript finishes loading; wait for the welcome.
  await page.getByText("今天要我帮你做点什么？").waitFor();
  const body = await page.locator("body").innerText();
  assert.match(body, /今天要我帮你做点什么？/);
  assert.match(body, /moni · 你的个人助理/);
  assert.doesNotMatch(body, /使用指南|今天想聊点什么|查告警|设置提醒|新对话|历史对话|置顶/);
  assert.deepEqual(await page.locator(".mb-starters button").allTextContents(), ["交代一件事", "看看进度", "设个提醒"]);
  assert.equal(await field().getAttribute("placeholder"), "交代一件事，或问我任何问题…");
  assert.equal(await page.locator(".native-picker,.native-select,.new-thread,.nav-guide").count(), 0);
  await page.getByLabel("这台电脑").or(page.getByLabel("账号菜单")).first().click();
  assert.doesNotMatch(await page.locator(".account-sheet").innerText(), /使用指南/);
  await page.keyboard.press("Escape");
  await page.locator("body").click({ position: { x: 700, y: 400 } });

  // The first message creates the main session; the reply is the personal-assistant introduction.
  await field().fill("你是谁");
  await field().press("Enter");
  await page.locator(".mb-reply").getByText(/^我是 moni，你的个人助理。你交代的事我会安排好、跟到底/).waitFor();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].nativeBot, undefined);

  // Final verify P2-1/P2-2/P2-3: 上游会话 is the design draft's centred dialog; every row is titled by the task,
  // starts at the same left edge, and says the model as Bot 设置 does.
  const upItems = [["第 1 版安排", "moni·规划", "Kiro · claude-sonnet-5.5 · 高"], ["第 2 版安排", "moni·规划", "Kiro · claude-sonnet-5.5 · 高"],
    ["执行", "订单导出", "OpenAI 兼容 · deepseek-chat"]].map(([role, bot, model], i) =>
    ({ id: String(i + 1).repeat(32), bot, role, title: "F2 订单导出", model, live: false, updatedAt: Date.now() - (3 - i) * 60000 }));
  await page.route(/\/api\/monitor\/chats\/upstream\?/, route => route.fulfill({ json: { items: upItems, missing: 1 } }));
  await page.route(/\/api\/monitor\/chats\/upstream\/[a-f0-9]{32}$/, route => route.fulfill({ json: { session: { ...upItems[0], role: "上游会话" }, entries: [
    { id: "a".repeat(32), at: Date.now() - 90000, kind: "sent", text: "订单导出：导出格式（CSV 还是 JSON）必须先问我" },
    { id: "b".repeat(32), at: Date.now() - 80000, kind: "note", text: "本机助手服务自动重试了一次，已开始。第一次是因为没设上思考强度（Kiro 刚启动时还没列出这个模型的强度）" },
    { id: "c".repeat(32), at: Date.now() - 70000, kind: "reply", text: "已安排订单导出。", final: true }] } }));
  // Design: 上游会话 lives in the head's ⋯ (会话设置), not as its own icon.
  await page.getByRole("button", { name: "会话设置", exact: true }).click();
  await page.getByRole("button", { name: "上游会话", exact: true }).click();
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
  // Another chat made outside the main session becomes a read-only sub-session (an old link target).
  const login = await page.request.get(url + "/api/monitor/session");
  const csrf = (await login.json()).csrfToken;
  const legacy = await page.request.post(url + "/api/monitor/chats/messages", { headers: { "x-csrf-token": csrf },
    data: { requestId: randomUUID(), message: "现在有哪些未关闭的告警？" } });
  legacyId = (await legacy.json()).id;
  await page.reload();
  await page.locator(".mb-reply").getByText(/^我是 moni/).first().waitFor();

  // 20+ sub-sessions. Design round 11: the left column is moni (with the one 等你决定 number) and every sub-session
  // in one list, newest first; the right column is the task list (等你决定 / 进行中 / 已暂停 / 已完成) with a magnifier.
  const side = page.locator(".mb-workspace > .mb-side");
  const rail = page.locator(".mb-workspace > .mb-rail");
  await side.locator(".mb-sub-row").first().waitFor();
  await side.locator(".mb-main-entry .entry-count").getByText("4", { exact: true }).waitFor();
  assert.equal(await side.locator(".sub-group").count(), 0);
  // 2026-12-17: the list head is 「子会话」 and one 「+」 (新建 moni 会话).
  assert.equal(await side.locator(".sub-head h3").innerText(), "子会话");
  await side.getByRole("button", { name: "新建 moni 会话" }).waitFor();
  assert.equal(await side.locator(".mb-sub-row").count(), 22);
  assert.deepEqual(await side.locator(".mb-sub-row strong").evaluateAll(els => els.slice(0, 2).map(e => e.textContent)), ["示例任务 22", "示例任务 21"]);
  // Each row shows its name, its time and its Bot, and no state words.
  const first = side.locator(".mb-sub-row").first();
  assert.equal(await first.locator(".sub-meta").innerText(), "测试看护");
  assert.match(await first.locator(".sub-row-head time").innerText(), /^(\d\d\/\d\d )?\d\d:\d\d$/);
  assert.doesNotMatch(await side.locator(".mb-sub-row").allInnerTexts().then(t => t.join("\n")), /运行中|排队|等你决定|已暂停|失败|已完成|待核对|验收中|安排/);
  const long = side.locator(".mb-sub-row").filter({ hasText: "依赖升级检查" });
  assert.equal(await long.getAttribute("title"), tasks()[3].title);
  assert(await long.locator("strong").evaluate(el => el.scrollWidth > el.clientWidth), "long titles are truncated");
  await rail.locator(".sub-group").first().waitFor();
  const heads = async () => (await rail.locator(".sub-group > h4, .sub-group > summary").allInnerTexts()).map(t => t.replace(/\s+/g, " ").trim());
  // 等你决定 is the one number (3 tasks + 1 异常 = 4); a paused task is not 进行中; 已完成 says its failures apart.
  assert.deepEqual(await heads(), ["等你决定 4", "进行中 11", "已暂停 3", "已完成 3 · 2 件没完成"]);
  assert.deepEqual(await rail.locator(".decision-row .sub-meta").allInnerTexts(), ["任务", "任务", "任务", "异常 · 在「异常」页"]);
  assert.equal(await rail.locator("details.sub-group").evaluate(el => el.open), false);
  // The magnifier opens the search box with the cursor in it; Esc closes it and clears the words.
  assert.equal(await rail.locator('input[aria-label="搜索任务"]').count(), 0);
  await rail.getByRole("button", { name: "搜索任务" }).click();
  assert.equal(await rail.locator('input[aria-label="搜索任务"]').evaluate(el => el === document.activeElement), true);
  await rail.locator('input[aria-label="搜索任务"]').fill("代码助手");
  assert.equal(await rail.locator(".task-row:not(.decision-row):visible").count(), 8);
  await rail.locator('input[aria-label="搜索任务"]').press("Escape");
  assert.equal(await rail.locator('input[aria-label="搜索任务"]').count(), 0);
  await page.waitForFunction(() => document.activeElement?.matches(".mb-rail .task-search-toggle"), null, { timeout: 2000 });
  await rail.getByRole("button", { name: "搜索任务" }).click();
  await rail.locator('input[aria-label="搜索任务"]').fill("没有这个");
  // As the design: 等你决定 keeps its head (the number still waits) and says nothing matched; no task row is left.
  await rail.locator(".sub-group[data-group=ask]").getByText("没有符合的").waitFor();
  assert.equal(await rail.locator(".task-row").count(), 0);
  await rail.locator('input[aria-label="搜索任务"]').press("Escape");
  if (shots) await page.screenshot({ path: shots + "/1440-main.png" });
  // An old #tasks/<filter> address opens the 任务 page at that group (已完成 unfolds); a task row opens its detail there.
  await page.evaluate(() => { location.hash = "#tasks/done"; });
  await page.waitForFunction(() => document.querySelector(".task-list-panel details.sub-group[data-group=done]")?.hasAttribute("open"));
  await page.locator(".work-header nav").getByRole("button", { name: "Bot 对话" }).click();
  await rail.locator('.task-row[data-row="task:00000000-0000-4000-8000-000000000002"]').click();
  await page.locator(".task-reader h1").getByText("示例任务 2").waitFor();
  assert.equal(new URL(page.url()).hash, "#tasks/t/00000000-0000-4000-8000-000000000002");
  // A task in the address that is not in the list is never swapped for another one (its controls would act on that one).
  await page.evaluate(() => { location.hash = "#tasks/t/00000000-0000-4000-8000-000000000999"; });
  await page.locator(".task-reader").getByText(/正在读取这件任务/).waitFor();
  assert.equal(await page.locator(".task-dock").count(), 0);
  await page.locator(".work-header nav").getByRole("button", { name: "Bot 对话" }).click();

  // Keyboard: arrows move through the list, focus is visible; 已完成 stays open after a reload once opened.
  await side.getByRole("button", { name: "主会话 · moni" }).focus();
  await page.keyboard.press("ArrowDown");
  assert(await page.evaluate(() => document.activeElement?.classList.contains("mb-sub-row")));
  assert.notEqual(await page.evaluate(() => getComputedStyle(document.activeElement).outlineStyle), "none");
  await rail.locator("details.sub-group > summary").click();
  await page.reload();
  await rail.locator("details.sub-group").waitFor();
  assert.equal(await rail.locator("details.sub-group").evaluate(el => el.open), true);

  // A sub-Bot's sub-session is read-only; "在主会话里说" returns with a prefilled draft.
  await field().fill("主会话里的草稿");
  await side.locator(".mb-sub-row").filter({ hasText: "订单导出加客户名称列" }).click();
  await page.locator(".mb-chat-head .sub-heading").getByText("订单导出加客户名称列").waitFor();
  await page.locator(".mb-stream").getByText(/异常记录/).first().waitFor();
  assert.equal(await page.locator(".mb-compose textarea").count(), 0);
  await page.locator(".sub-readonly").getByText("子会话只读。要补充或改方向，在主会话告诉 moni。").waitFor();
  // Design round 11: the sub-session's right column is the same task list, with this task marked.
  await rail.locator(".rail-tasks .task-row[aria-current]").filter({ hasText: "订单导出加客户名称列" }).waitFor();
  // R9: one way back (the header's ‹ 主会话) and one way to say something (the read-only bar); the rail has neither.
  assert.equal(await rail.getByRole("button", { name: /回主会话|在主会话里说/ }).count(), 0);
  assert.equal(await page.getByRole("button", { name: /回主会话|在主会话里说|主会话$/ }).count(), 2);
  assert.equal(new URL(page.url()).hash, "#chat/" + legacyId);
  if (shots) await page.screenshot({ path: shots + "/1440-sub.png" });
  await page.locator(".sub-readonly").getByRole("button", { name: "在主会话里说" }).click();
  await page.getByLabel("给 moni 发消息").waitFor();
  assert.equal(await field().inputValue(), "主会话里的草稿\n关于子会话「订单导出加客户名称列」：");
  assert.equal(new URL(page.url()).hash, "#chat/main");

  // IME: Enter while composing (and right after compositionend, as Safari fires it) never sends.
  const before = sent.length;
  // Retest P2-F1: clear the "在主会话里说" prefill first and let the controlled input settle, so filling the IME
  // text replaces it instead of racing a re-render and ending up with "prefill + text".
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

  // Concurrent sub-session from the "+" menu; the draft comes along and the request ID is reused on retry.
  await field().fill("把今天的消息里需要我回复的筛出来");
  await click("对话工具");
  await click("另开子会话");
  const parallel = page.getByRole("dialog", { name: "另开子会话" });
  assert.equal(await parallel.locator("textarea").inputValue(), "把今天的消息里需要我回复的筛出来");
  await parallel.getByRole("button", { name: "开始" }).click();
  await page.locator(".mb-notice").getByText(/已另开子会话「把今天的消息里需要我回复的筛出来」/).waitFor();
  assert.equal(accepted.length, 1);
  assert.equal(accepted[0].title, undefined);
  assert.equal(accepted[0].message, "把今天的消息里需要我回复的筛出来");
  assert.equal(await field().inputValue(), "");

  // Rename: the header, main entry, composer, settings and main-owned tasks follow at once.
  await side.getByRole("button", { name: "Bot 设置" }).click();
  const settings = page.getByRole("dialog", { name: "Bot 设置" });
  assert.match(await settings.innerText(), /主 Bot[\s\S]*子 Bot[\s\S]*只读/);
  assert.doesNotMatch(await settings.innerText(), /新建助手|切换|绑定并使用|编辑/);
  await settings.getByLabel("主 Bot 名称").fill("代码助手");
  await settings.getByRole("button", { name: "保存名字" }).click();
  await settings.getByText("不能与子 Bot 重名。").waitFor();
  await settings.getByLabel("主 Bot 名称").fill("小助");
  await settings.getByRole("button", { name: "保存名字" }).click();
  await settings.getByText("已保存").waitFor();
  assert.deepEqual(patches, ["小助"]);
  await page.keyboard.press("Escape");
  await page.getByLabel("给 小助 发消息").waitFor();
  assert.equal((await side.locator(".mb-main-entry b").innerText()).trim(), "小助");
  await side.getByRole("button", { name: "主会话 · 小助" }).waitFor();
  await side.locator(".mb-sub-row").filter({ hasText: "示例任务 6" }).locator(".sub-meta").getByText(/^小助$/).waitFor();
  await page.reload();
  await page.getByLabel("给 小助 发消息").waitFor();
  await ready();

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
  await page.locator(".mb-compose [role=alert]").waitFor();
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
  await page.locator(".mb-mine .mb-receipt").filter({ hasText: /发送中|未收到回执/ }).waitFor({ state: "hidden" });
  const retries = sent.filter(s => s.message === "现在有哪些未关闭的告警？");
  assert.equal(retries.length, 2);
  assert.equal(retries[0].requestId, retries[1].requestId);
  assert.equal(await page.locator(".mb-mine").filter({ hasText: "现在有哪些未关闭的告警？" }).count(), 1);
  assert.equal(await field().inputValue(), "下一句草稿");
  // A lost reply after commit is reconciled from history without sending again.
  await page.route("**/api/monitor/chats/messages", async route => {
    const receipt = await route.fetch();
    assert.equal(receipt.ok(), true, "expected accepted message, status " + receipt.status());
    assert.equal((await receipt.json()).acceptedRequestId, route.request().postDataJSON().requestId);
    return route.fulfill({ status: 503, body: "" });
  }, { times: 1 });
  await field().fill("你是谁？");
  await field().press("Enter");
  await page.locator(".mb-compose [role=alert]").waitFor();
  await page.reload();
  await ready();
  await page.locator(".mb-mine").filter({ hasText: "你是谁？" }).first().waitFor();
  await page.getByRole("button", { name: "重试原消息" }).waitFor({ state: "hidden" });
  assert.equal(await page.locator(".mb-mine").filter({ hasText: "你是谁？" }).count(), 1);
  await field().fill("");

  // Old links: #chat/<id> opens that chat as a read-only sub-session, #chat/main the main session.
  await page.goto(url + "/#chat/" + legacyId);
  await page.locator(".sub-readonly").waitFor();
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
  await page.locator(".sub-readonly").waitFor();
  await page.locator(".mb-stream .mb-reply").first().waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  if (shots) await page.screenshot({ path: shots + "/390-sub.png" });
  await click("主会话");
  await page.getByLabel("给 小助 发消息").waitFor();
  assert.equal(await field().inputValue(), "窄屏草稿");
  await click("查看详情");
  await page.getByRole("dialog", { name: "详情" }).locator(".rail-tasks h3").getByText("任务", { exact: true }).waitFor();
  await page.keyboard.press("Escape");
  if (shots) {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.screenshot({ path: shots + "/1440-many.png", fullPage: false });
  }
  await field().fill("");
  assert.deepEqual(errors, []);
  console.log("PASS: moni home, no guide or picker, 20+ sub-sessions, read-only sub-session, say-in-main, IME, parallel, rename, relaunch retry, old links, 390 back");
} finally {
  await browser?.close();
  await app?.close();
  await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
  await database.close();
}
