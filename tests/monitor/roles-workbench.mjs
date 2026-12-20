// D2 + D3 browser regression (roles plan, design roleUnknownCard / roleProxyCard / ROLE_TRIAGE): the main session's
// "这条判不了" card with its three ways out, every triage as one standing 核查助手 · 细查记录 row, and moni's answer in a
// sub-session with its quoted source and 「不对」. Task, triage and proxy-answer routes are mocked with the contract
// shapes; the server and login are real. MONITOR_D23_SHOTS=<dir> also saves 360/760/1024 light and dark screenshots.
import { reviewTab, reviewDetails } from "./chat-navigation.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { Pool } from "pg";
import { createMonitorApp } from "../../server/main.ts";
import { seedLocalFixture } from "../../server/monitor/seed.ts";
import { isDisposableTestDatabaseUrl } from "../../server/monitor/test-database.ts";
import { MonitorDatabase, applyMigrations } from "../../server/monitor/store/index.ts";

process.env.NODE_ENV ||= "test";
const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL;
assert(isDisposableTestDatabaseUrl(databaseUrl) && /[_-]test$/i.test(new URL(databaseUrl).pathname),
  "Set MONITOR_TEST_DATABASE_URL to a loopback test database ending in _test.");
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || "playwright");
const shots = process.env.MONITOR_D23_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
const schema = "roles_" + randomUUID().replaceAll("-", "");
const pool = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + schema });
const database = new MonitorDatabase(pool);
let browser, app;

const iso = (ms = 0) => new Date(Date.now() + ms).toISOString();
const uid = i => "00000000-0000-4000-8000-" + String(i).padStart(12, "0");
const counts = items => {
  const c = { total: items.length, running: 0, queued: 0, needsConfirm: 0, checking: 0, unknown: 0, paused: 0, done: 0, failed: 0 };
  for (const t of items) c[{ RUNNING: "running", DONE: "done" }[t.status]]++;
  return c;
};
const GOAL = "在订单导出 CSV 里加“客户名称”列，放在订单号后面，跑通导出测试。没有客户名的就留空，别编。";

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

  const base = (i, title, status, extra = {}) => ({ id: uid(i), receipt: "T-" + String(i).padStart(6, "0"), title, status, acceptance: "NONE",
    revision: 1, attempt: 2, owner: { kind: "sub", botId: "b1", name: "代码助手" }, sessionId: uid(100 + i), parentSessionId: null, dependsOn: [],
    summary: "正在跑导出测试", request: GOAL, createdAt: iso(-3600e3), updatedAt: iso(-60e3 * i), ...extra });
  const triageOwner = { owner: { kind: "sub", botId: "b5", name: "核查助手" }, triage: true };
  const tasks = [base(1, "订单导出加客户名称列", "RUNNING"),
    base(2, "细查：demo-user-02", "DONE", { ...triageOwner, acceptance: "PASSED" }), base(3, "细查：测试报告已过期", "DONE", { ...triageOwner, acceptance: "PASSED" })];
  await page.route(/\/api\/monitor\/tasks(\/[^?]*)?(\?.*)?$/, async route => {
    const path = new URL(route.request().url()).pathname.replace(/^\/api\/monitor\/tasks\/?/, "");
    const [id, sub] = path.split("/");
    if (id === uid(1) && sub === "proxy-answers") return route.fulfill({ json: { items: proxies } });
    if (path) return route.fallback();
    return route.fulfill({ json: { items: tasks, counts: counts(tasks), cursor: String(Date.now()) } });
  });
  const proxies = [{ id: uid(301), taskId: uid(1), revision: 1, attempt: 1, question: "客户名称这一列放在订单号后面，还是放在最后？", answer: "放在订单号后面。",
    nth: 1, max: 3, source: { kind: "spec", label: "你交代任务时的原话", quote: "放在订单号后面", text: GOAL }, status: "ACTIVE", at: iso(-600e3) }];
  const corrected = [];
  await page.route(/\/api\/monitor\/proxy-answers\/[^/]+\/correct$/, async route => {
    const body = route.request().postDataJSON();
    corrected.push(body);
    Object.assign(proxies[0], { status: "VOID", corrected: body.answer, correctedRevision: 2, voidedAt: iso() });
    return route.fulfill({ json: { proxy: proxies[0] } });
  });
  const triage = [
    { id: uid(401), taskId: uid(2), sessionId: uid(102), rule: "敏感报表异常访问", objectRef: "demo-user-02 访问销售汇总报表", reasons: "设备记录缺 10:20–10:30 这一段，算不出风险分",
      status: "DECIDED", verdict: "RISK", reason: "同一台没登记的设备 demo-device-09，10 分钟内认证失败 6 次", evidence: ["查了 10:15–10:35 的登录日志"],
      ownerChoice: null, eventIds: [uid(501)], at: iso(-900e3), decidedAt: iso(-800e3) },
    { id: uid(402), taskId: uid(3), sessionId: uid(103), rule: "候选版本完整性", objectRef: "测试报告已过期", reasons: "最新测试报告停在 09:10",
      status: "DECIDED", verdict: "UNKNOWN", reason: "测试报告停在 09:10，找不到新的，说不准这一版测没测过。", evidence: ["找了测试目录和构建记录，没有更新的报告"],
      ownerChoice: null, eventIds: [uid(502)], at: iso(-500e3), decidedAt: iso(-400e3) },
  ];
  const decided = [];
  await page.route(/\/api\/monitor\/triage(\/.*)?$/, async route => {
    const m = /\/triage\/([^/]+)\/decide$/.exec(new URL(route.request().url()).pathname);
    if (m) {
      const body = route.request().postDataJSON();
      decided.push({ id: m[1], ...body });
      triage.find(t => t.id === m[1]).ownerChoice = body.choice;
      return route.fulfill({ json: { choice: body.choice, events: 1 } });
    }
    return route.fulfill({ json: { title: "核查助手 · 细查记录", items: triage } });
  });
  await page.route(/\/api\/monitor\/sessions(\?.*)?$/, route => route.fulfill({ json: { main: null, items: [] } }));
  await page.reload();
  await page.getByLabel("给 moni 发消息").waitFor();
  await page.getByRole("button", { name: "展开会话栏" }).click();
  const side = page.locator(".mb-workspace > .mb-side");

  // D2: the UNKNOWN triage is one 待回复 card with three ways out; the RISK one is not a card.
  await (await reviewTab(page)).click();
  const card = page.locator(".triage-cards .task-confirm");
  await card.first().waitFor();
  // The welcome turns into the conversation once the main session loads (the card remounts): wait for exactly one.
  // (The wait itself is the check for exactly one; a count read right after can land in the remount and see none.)
  await page.waitForFunction(() => document.querySelectorAll(".triage-cards .task-confirm").length === 1);
  await card.first().waitFor();
  assert.match(await card.innerText(), /这条判不了[\s\S]*澄清[\s\S]*测试报告停在 09:10，找不到新的[\s\S]*你来定算不算风险/);
  // The welcome turns into the conversation once the main session loads, so wait for each button rather than count once.
  for (const name of ["算有风险，提醒我", "算正常", "去补查报告"]) await card.getByRole("button", { name, exact: true }).waitFor();
  const investigation = await reviewDetails(page, card, "看细查经过");
  assert.match(await investigation.innerText(), /规则判不了：最新测试报告停在 09:10[\s\S]*找了测试目录和构建记录/);
  if (shots) await page.screenshot({ path: shots + "/1440-main-unknown.png" });
  await page.keyboard.press("Escape");
  await card.getByRole("button", { name: "算正常" }).dblclick();
  await card.getByText("已答「算正常」").waitFor();
  assert.deepEqual(decided, [{ id: uid(402), choice: "pass" }], "a double click decides once");

  // 定法 8: every triage is one standing row, never a row each.
  const rows = side.locator(".mb-sub-row");
  await rows.filter({ hasText: "核查助手 · 细查记录" }).waitFor();
  assert.equal(await rows.filter({ hasText: "细查：" }).count(), 0);
  await rows.filter({ hasText: "核查助手 · 细查记录" }).click();
  const log = page.getByRole("list", { name: "核查助手 · 细查记录" });
  await log.waitFor();
  assert.equal(await log.locator(":scope > li").count(), 2);
  assert.match(await log.innerText(), /demo-user-02 访问销售汇总报表[\s\S]*结论：风险。同一台没登记的设备[\s\S]*已提醒你[\s\S]*测试报告已过期[\s\S]*结论：判不了。[\s\S]*你定为正常/);
  if (shots) await page.screenshot({ path: shots + "/1440-triage-log.png" });

  // D3: moni's answer in the sub-session, with its quoted source and 「不对」 (定法 5, 6).
  await rows.filter({ hasText: "订单导出加客户名称列" }).click();
  const proxy = page.locator(".proxy-card").first();
  await proxy.waitFor();
  assert.match(await proxy.innerText(), /moni 代答[\s\S]*这个任务代答了 1 次，最多 3 次[\s\S]*代码助手问：客户名称这一列放在订单号后面，还是放在最后？[\s\S]*答：放在订单号后面。/);
  await proxy.getByRole("button", { name: /出处：你交代任务时的原话「放在订单号后面」/ }).click();
  assert.equal(await proxy.locator(".proxy-quote mark").innerText(), "放在订单号后面");
  await page.getByRole("group", { name: "子会话视图" }).waitFor();
  await page.locator(".mb-compose textarea").waitFor();
  if (shots) await page.screenshot({ path: shots + "/1440-proxy.png" });
  await proxy.getByRole("button", { name: "不对" }).click();
  await proxy.getByLabel("你的答案").fill("放在最后");
  await proxy.getByRole("button", { name: "改答案" }).click();
  await proxy.getByText("你改了答案：放在最后").waitFor();
  assert.match(await proxy.innerText(), /答：放在订单号后面。（已作废）[\s\S]*代码助手按新答案重做这一步/);
  assert.equal(corrected.length, 1);
  assert.equal(corrected[0].answer, "放在最后");
  assert.match(corrected[0].requestId, /^proxy-fix-/);

  // An answered question stays in the list as a read-only receipt.
  await side.getByRole("button", { name: "主会话 · moni" }).click();
  await page.getByLabel("给 moni 发消息").waitFor();
  await (await reviewTab(page)).click();
  await card.locator(".task-picked").waitFor();
  assert.equal(await card.locator(".mb-options").count(), 0);
  // 360 / 760 / 1024, light and dark, with the card waiting again: nothing overflows; the cards follow the system colours.
  triage[1].ownerChoice = null;
  await page.reload();
  await (await reviewTab(page)).click();
  for (const scheme of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme: scheme });
    for (const width of [360, 760, 1024]) {
      await page.setViewportSize({ width, height: 860 });
      await page.locator(".mb-chat-head").waitFor();
      if (width <= 760) await (await reviewTab(page)).click();
      await card.waitFor();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width, `${scheme} ${width}`);
      if (scheme === "dark") assert.notEqual(await card.evaluate(el => getComputedStyle(el).backgroundColor), "rgb(255, 255, 255)", "dark card");
      if (shots) await page.screenshot({ path: `${shots}/${width}-${scheme}-main.png`, fullPage: false });
    }
  }
  assert.deepEqual(errors, []);
  console.log("PASS: 这条判不了 card (3 ways out, decided once), one standing 细查记录 row with its sections, moni 代答 with quoted source and 不对, 360/760/1024 light and dark");
} finally {
  await browser?.close();
  await app?.close();
  await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
  await database.close();
}
