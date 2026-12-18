// PA-03b browser regression: pause one task while another keeps running,
// resume, revise prefilled from the sub-session (with a 409), confirmation
// cards (allow, deny, expiry, ALWAYS_CONFIRM), acceptance display and live counts.
// The task routes are mocked in the browser with the contract shapes; the
// server, login and chats are real.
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
const shots = process.env.MONITOR_PA03B_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
const schema = "taskctl_" + randomUUID().replaceAll("-", "");
const pool = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + schema });
const database = new MonitorDatabase(pool);
let browser, app;

const iso = (ms = 0) => new Date(Date.now() + ms).toISOString();
const uid = i => "00000000-0000-4000-8000-" + String(i).padStart(12, "0");
const perm = (id, tool, input) => ({ id: "act-" + id, turnId: "turn-" + id, kind: "permission", tool, input, canAllow: true });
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
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.setDefaultTimeout(8000);
  await page.goto(url);
  await page.locator("select").first().selectOption("fixture-super-admin");
  await page.getByRole("button", { name: "进入本地演示", exact: true }).click();
  await page.getByLabel("给 moni 发消息").waitFor();

  // Real chats so every sub-session opens a transcript.
  const csrf = (await (await page.request.get(url + "/api/monitor/session")).json()).csrfToken;
  const chat = async message => (await (await page.request.post(url + "/api/monitor/chats/messages", { headers: { "x-csrf-token": csrf },
    data: { requestId: randomUUID(), message } })).json()).id;
  const chats = [];
  for (let i = 0; i < 7; i++) chats.push(await chat("现在有哪些未关闭的告警？"));

  const sub = name => ({ kind: "sub", botId: "b-" + name, name });
  const base = (i, title, status, extra = {}) => ({ id: uid(i), receipt: "T-" + String(i).padStart(6, "0"), title, status, acceptance: "NONE",
    revision: 1, attempt: 1, owner: sub("代码助手"), sessionId: chats[i - 1], parentSessionId: null, dependsOn: [], summary: "进行中",
    createdAt: iso(-3600e3), updatedAt: iso(-60e3 * i), ...extra });
  const tasks = new Map([
    base(1, "订单导出", "RUNNING", { tokens: { used: 4096, budget: 5000, left: 904, estimated: true } }),
    base(2, "消息筛选", "RUNNING", { owner: sub("测试看护") }),
    base(3, "合并 feat/export", "NEEDS_CONFIRM", { confirmation: { id: uid(103), revision: 1, expiresAt: iso(30 * 60e3),
      action: perm(3, "shell", '{"command":"git merge feat/export"}'), category: "code_merge", target: "feat/export → release" } }),
    base(4, "清理临时文件", "NEEDS_CONFIRM", { confirmation: { id: uid(104), revision: 1, expiresAt: iso(30 * 60e3),
      action: perm(4, "shell", '{"command":"rm -r ./tmp"}'), category: "permission", target: "./tmp" } }),
    base(5, "周报整理", "DONE", { revision: 2, acceptance: "PASSED", summary: "已完成",
      acceptanceEvidence: { revision: 2, verdict: "PASSED", checks: [{ name: "字段齐全", ok: true }, { name: "金额核对", ok: true, detail: "12 条一致" }], checkedAt: iso(-5e3) },
      archived: [{ revision: 1, attempt: 1, reason: "superseded", summary: "旧版缺客户名称列", at: iso(-7200e3) }] }),
    base(6, "依赖检查", "DONE", { summary: "已完成，待验收" }),
    base(7, "读取网页", "NEEDS_CONFIRM", { confirmation: { id: uid(107), revision: 1, expiresAt: iso(25e3),
      action: perm(7, "Fetch URL", '{"url":"https://example.com"}') } }),
    // Design round 11: question cards are a title, their options and 「自己写」; a typed choice answers them too.
    base(8, "测试看护", "NEEDS_CONFIRM", { confirmation: { id: uid(108), revision: 1, expiresAt: iso(30 * 60e3), category: "question",
      action: { id: "act-8", turnId: "turn-8", kind: "question", title: "跳过的 2 个用例要算失败吗", detail: "本机测试里有 2 个用例一直被跳过。", options: ["算失败，告诉我", "不算，跳过就行"] } } }),
    base(9, "日历同步", "NEEDS_CONFIRM", { confirmation: { id: uid(109), revision: 1, expiresAt: iso(30 * 60e3), category: "question",
      action: { id: "act-9", turnId: "turn-9", kind: "question", title: "同步哪个日历", detail: "你有工作和个人两个日历。", options: ["只同步工作日历", "两个都同步"] } } }),
  ].map(t => [t.id, t]));
  const commands = [], answers = [], history = new Map();
  let pauseAt = 0, conflictOnce = false;
  const touch = (t, change) => { Object.assign(t, change, { updatedAt: iso() }); return t; };
  const byReceipt = r => [...tasks.values()].find(t => t.receipt === r);

  await page.route(/\/api\/monitor\/tasks(\/[^?]*)?(\?.*)?$/, async route => {
    const req = route.request();
    const path = new URL(req.url()).pathname.replace(/^\/api\/monitor\/tasks\/?/, "");
    const [id, sub2, cid] = path.split("/");
    if (!id) {
      // Executor side: a pending pause gets its receipt 3 s later.
      const s2 = byReceipt("T-000002");
      if (s2.status === "PAUSING" && Date.now() - pauseAt > 3000) touch(s2, { status: "PAUSED", summary: "已暂停" });
      const s1 = byReceipt("T-000001");
      if (s1.status === "PAUSING" && Date.now() - pauseAt > 3000) {
        touch(s1, { status: "UNKNOWN", summary: "暂停未确认" });
        const last = history.get(s1.id)?.[0];
        if (last) Object.assign(last, { status: "UNKNOWN", ackedAt: iso() });
      }
      const items = [...tasks.values()];
      return route.fulfill({ json: { items, counts: counts(items), cursor: String(Date.now()) } });
    }
    const t = tasks.get(id);
    if (!t) return route.fulfill({ status: 404, json: { error: { code: "NOT_FOUND", message: "任务不存在或不可见" } } });
    if (!sub2) return route.fulfill({ json: t });
    if (sub2 === "commands" && req.method() === "GET") return route.fulfill({ json: { items: history.get(id) ?? [] } });
    if (sub2 === "commands") {
      const body = req.postDataJSON();
      commands.push({ id, ...body });
      if (conflictOnce) { conflictOnce = false; touch(t, { revision: t.revision + 1 }); }
      if (body.expectedRevision !== t.revision)
        return route.fulfill({ status: 409, json: { error: { code: "CONFLICT", message: "任务已有更新，请核对最新版本后再操作。" } } });
      let status = "APPLIED";
      if (body.kind === "pause") { status = "ACCEPTED"; pauseAt = Date.now(); touch(t, { status: "PAUSING", summary: "暂停中，停下了告诉你" }); }
      if (body.kind === "resume") touch(t, { status: "QUEUED", attempt: t.attempt + 1, summary: "继续执行" });
      if (body.kind === "revise") touch(t, { status: "QUEUED", revision: t.revision + 1, acceptance: "NONE", summary: "需求已更新" });
      const command = { id: randomUUID(), taskId: id, kind: body.kind, status: t.receipt === "T-000001" && body.kind === "pause" ? "ACCEPTED" : status,
        expectedRevision: body.expectedRevision, requestedAt: iso(), ackedAt: status === "APPLIED" ? iso() : null };
      history.set(id, [command, ...(history.get(id) ?? [])]);
      return route.fulfill({ json: { task: t, command } });
    }
    if (sub2 === "confirmations") {
      const body = req.postDataJSON();
      answers.push({ id, cid, ...body });
      if (t.confirmation?.id !== cid || Date.parse(t.confirmation.expiresAt) <= Date.now())
        return route.fulfill({ status: 409, json: { error: { code: "CONFLICT", message: "确认已失效、已使用或已过期。" } } });
      delete t.confirmation;
      touch(t, { status: "RUNNING", summary: body.behavior === "deny" ? "已拒绝，换个做法" : "正在执行" });
      return route.fulfill({ json: t });
    }
    return route.fallback();
  });
  await page.route(/\/api\/monitor\/sessions(\?.*)?$/, route => route.fulfill({ json: { main: null, items: [] } }));
  await page.reload();
  await page.getByLabel("给 moni 发消息").waitFor();

  const side = page.locator(".mb-workspace > .mb-side");
  const rail = page.locator(".mb-workspace > .mb-rail");
  const row = title => side.locator(".mb-sub-row").filter({ hasText: title });
  // 2026-12-17: a left row shows only name, time and Bot; its state stays on the row as data-state (and the dot's tone).
  const stateOf = async title => row(title).getAttribute("data-state");
  // Pause, resume, revise, acceptance and tokens live on the 任务 page's detail (#tasks/t/<id>).
  const detail = page.locator(".task-reader");
  const openTask = async title => {
    const t = [...tasks.values()].find(x => x.title === title);
    await page.evaluate(id => { location.hash = "#tasks/t/" + id; }, t.id);
    await detail.locator("h1").getByText(title, { exact: true }).waitFor();
  };
  const toChat = () => page.locator(".work-header nav").getByRole("button", { name: "Bot 对话" }).click();
  const field = () => page.locator(".mb-compose textarea");

  // Confirmation cards in the main session: action, target, validity; ALWAYS_CONFIRM is loud.
  await page.getByRole("button", {name:/^审核与提问/}).click();
  const merge = page.locator('.task-confirm[data-confirm="' + uid(3) + '"]');
  await merge.waitFor();
  assert.match(await merge.getAttribute("class"), /critical/);
  // Design round 11: one title line and the choices in view; action, target and validity under 看原话.
  assert.match(await merge.innerText(), /审核 · 合并代码[\s\S]*T-000003 · 合并 feat\/export/);
  assert.doesNotMatch(await merge.innerText(), /有效期/);
  await merge.locator(".card-raw > summary").click();
  assert.match(await merge.locator(".card-raw").innerText(), /动作[\s\S]*git merge feat\/export[\s\S]*目标\s*feat\/export → release[\s\S]*有效期\s*还剩 (29|30) 分钟/);
  const plain = page.locator('.task-confirm[data-confirm="' + uid(4) + '"]');
  assert.doesNotMatch(await plain.getAttribute("class"), /critical/);
  const web = page.locator('.task-confirm[data-confirm="' + uid(7) + '"]');
  await web.locator(".card-raw > summary").click();
  assert.match(await web.locator(".card-raw").innerText(), /目标\s*后端未提供/);
  const skip = page.locator('.task-confirm[data-confirm="' + uid(8) + '"]');
  const cal = page.locator('.task-confirm[data-confirm="' + uid(9) + '"]');
  assert.match(await skip.innerText(), /澄清[\s\S]*跳过的 2 个用例要算失败吗[\s\S]*本机测试里有 2 个用例一直被跳过/);
  assert.deepEqual(await skip.locator(".card-actions button").allInnerTexts(), ["算失败，告诉我", "不算，跳过就行", "自己写", "查看子会话", "不回答，让它自己定"]);
  assert.equal(await skip.locator("textarea").count(), 0);
  if (shots) await page.screenshot({ path: shots + "/1440-main-confirm.png" });

  // Typing a choice with several cards waiting: moni asks which card first; 「都不是」 sends it as an ordinary message.
  await field().fill("同意");
  await field().press("Enter");
  const pick = page.locator(".pick-card");
  await pick.getByText("你想回复哪一项？").waitFor();
  assert.match(await pick.innerText(), /主会话里有 5 件待回复[\s\S]*你说：「同意」/);
  assert.deepEqual(await pick.locator("button").allInnerTexts(), ["回答「合并 feat/export」：同意本次", "回答「清理临时文件」：同意本次", "回答「读取网页」：同意本次", "都不是，当普通消息"]);
  assert.equal(answers.length, 0, "nothing is answered before the owner says which");
  const asMessage = page.waitForRequest(r => r.url().endsWith("/api/monitor/chats/messages") && r.method() === "POST" && r.postDataJSON().message === "同意");
  await pick.getByRole("button", { name: "都不是，当普通消息" }).click();
  await pick.waitFor({ state: "detached" });
  await asMessage;
  assert.equal(answers.length, 0);

  await page.getByRole("button", {name:/^审核与提问/}).click();
  // X25/H1: answered once even on a double click; the card turns into 「你答了：…」 in place, not a moni line.
  await merge.getByRole("button", { name: "同意本次" }).dblclick();
  await page.locator(".task-confirm-detail").getByText("「合并 feat/export」的确认你答了：同意本次。").waitFor();
  assert.equal(answers.filter(a => a.id === uid(3)).length, 1);
  assert.deepEqual(answers[0], { id: uid(3), cid: uid(103), behavior: "allow" });
  // X25: no main-session line, no executor name, after a card is answered.
  assert.equal(await page.locator(".mb-notice").filter({ hasText: /已同意本次|会接着处理|替你答了/ }).count(), 0);
  // Deny: turns into 「你答了：拒绝」 in place, no moni line.
  await plain.getByRole("button", { name: "拒绝" }).click();
  await page.locator(".task-confirm-detail").getByText("「清理临时文件」的确认你答了：拒绝。").waitFor();
  assert.equal(answers.at(-1).behavior, "deny");
  // 「自己写」 opens the answer box on the card; the written answer goes as the answer.
  await cal.getByRole("button", { name: "自己写" }).click();
  const box = cal.getByLabel("自己写回答");
  await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "自己写回答");
  await box.fill("只要工作日历里的会议");
  await cal.getByRole("button", { name: "提交回答" }).click();
  // X25/H1: the written answer turns the card into 「你答了：…」 in place, no moni line.
  await page.locator(".task-confirm-detail").getByText("「日历同步」的确认你答了：只要工作日历里的会议。").waitFor();
  assert.deepEqual(answers.at(-1), { id: uid(9), cid: uid(109), behavior: "answer", message: "只要工作日历里的会议" });
  // Expiry: the card turns into "已过期" and cannot be answered (its choices are gone).
  await web.getByText("已过期", { exact: true }).waitFor({ timeout: 30000 });
  assert.equal(await web.getByRole("button", { name: "同意本次" }).count(), 0);
  assert.equal(await web.getByRole("button", { name: "拒绝" }).count(), 0);
  assert.equal(answers.length, 3);
  assert.match(await web.innerText(), /过期的确认不能再用。任务仍在等待，可以在这里告诉 moni/);
  if (shots) await page.screenshot({ path: shots + "/1440-main-expired.png" });
  await web.getByRole("button", { name: "知道了" }).click();
  await web.waitFor({ state: "detached" });
  // One card left: typing its choice answers it at once, and moni says which card it answered.
  await field().fill("算失败");
  await field().press("Enter");
  // X25/H1: typing the choice turns the card into 「你答了：…」 in place; no moni line, no executor name.
  await page.locator(".task-confirm-detail").getByText("「测试看护」的确认你答了：算失败，告诉我。").waitFor();
  assert.deepEqual(answers.at(-1), { id: uid(8), cid: uid(108), behavior: "answer", message: "算失败，告诉我" });
  assert.equal(await field().inputValue(), "");
  assert.equal(await page.locator(".mb-notice").filter({ hasText: /已回答|会接着处理/ }).count(), 0);

  // Pause one task: "暂停中…" until PAUSED; the other task keeps running.
  assert.equal(await stateOf("订单导出"), "运行中");
  // The right column's task row opens the task's detail on the 任务 page, where its controls are.
  await rail.locator(".task-row").filter({ hasText: "消息筛选" }).click();
  await detail.locator("h1").getByText("消息筛选", { exact: true }).waitFor();
  const dock = page.locator(".task-dock");
  await dock.getByRole("button", { name: "暂停这件", exact: true }).dblclick();
  await dock.getByRole("button", { name: "暂停中…" }).waitFor();
  assert.equal(commands.filter(c => c.kind === "pause").length, 1, "a double click sends one pause");
  // O6/P8: before the receipt only 暂停中, never 执行端.
  await dock.getByText(/暂停中，停下了告诉你/).first().waitFor();
  assert.equal(await dock.getByText(/执行端/).count(), 0);
  assert.equal(await stateOf("消息筛选"), "暂停中");
  if (shots) await page.screenshot({ path: shots + "/1440-task-pausing.png" });
  await dock.getByRole("button", { name: "继续这件", exact: true }).waitFor({ timeout: 15000 });
  assert.equal(await stateOf("消息筛选"), "已暂停");
  assert.equal(await stateOf("订单导出"), "运行中");
  // The flat task list shows the changed status on the same row.
  await page.locator(".task-list-panel .task-row").filter({ hasText: "消息筛选" }).getByText("已暂停", { exact: true }).waitFor();

  // Back in the main session the same task shows the same status.
  await toChat();
  await side.getByRole("button", { name: "主会话 · moni" }).click();
  await rail.locator(".task-row").filter({ hasText: "消息筛选" }).getByText("已暂停", { exact: true }).waitFor();
  // 订单导出, plus the four answered cards' tasks (合并, 清理, 测试看护, 日历同步) now running again; 消息筛选 is paused.
  assert.equal(await rail.locator(".task-row[data-group=run]").count(), 5);

  // Resume by natural language in the main session.
  await field().fill("继续 T-000002");
  // The main composer unlocks once the session resolves (mainResolved); a send before then is ignored. Retry while the
  // text is still in the box: once the command takes, spokenCommand clears it, so this sends exactly one resume.
  for (let i = 0; i < 40 && (await field().inputValue()); i++) {
    await field().press("Enter");
    await page.waitForTimeout(250);
  }
  await page.locator(".mb-notice").getByText(/T-000002「消息筛选」：已继续/).waitFor();
  assert.deepEqual(commands.at(-1), { id: uid(2), requestId: commands.at(-1).requestId, kind: "resume", expectedRevision: 1 });
  assert.equal(await field().inputValue(), "");
  await page.waitForFunction(() => [...document.querySelectorAll(".mb-sub-row")].some(r => r.title === "消息筛选" && r.dataset.state === "排队"));

  // Revise from the task page: the main session opens with the task named; a 409 is explained.
  await openTask("订单导出");
  // Retest2 P2-1: the sub-Bot task's token use against its budget shows on the task (2026-12-17: under 更多 on the
  // task's head card, which stays the work list's head), and an estimated figure is labelled 估算.
  await detail.locator(".task-card").getByRole("button", { name: "更多", exact: true }).click();
  await detail.getByRole("heading", { name: "Token 用量" }).waitFor();
  const tokenText = await detail.locator(".task-tokens").innerText();
  assert.match(tokenText, /估算/);
  assert.match(tokenText, /已用 4[,，]?096 \/ 预算 5[,，]?000（剩 904）/);
  await page.locator(".task-dock").getByRole("button", { name: "修改", exact: true }).click();
  await page.locator(".revise-choice").getByText("修改 T-000001「订单导出」 · 基于第 1 版").waitFor();
  assert.equal(new URL(page.url()).hash, "#chat/main");
  assert.equal(await field().getAttribute("placeholder"), "写下要怎么改，例如：加一列客户名称");
  await field().fill("加一列客户名称");
  conflictOnce = true;
  // Retry until the composer has resolved and the revise reaches the server (which answers the first one with a 409).
  for (let i = 0; i < 40 && !(await page.locator(".mb-compose [role=alert]").getByText(/任务刚有变化/).count()); i++) {
    await field().press("Enter");
    await page.waitForTimeout(250);
  }
  await page.locator(".mb-compose [role=alert]").getByText(/任务刚有变化（可能在别处改过），已刷新到最新状态/).waitFor();
  await page.locator(".revise-choice").getByText(/基于第 2 版/).waitFor();
  assert.equal(await field().inputValue(), "加一列客户名称");
  await field().press("Enter");
  await page.locator(".mb-notice").getByText(/T-000001「订单导出」：已提交修改，现在是第 3 版需求/).waitFor();
  const revises = commands.filter(c => c.kind === "revise");
  assert.equal(revises.length, 2);
  assert.deepEqual(revises.map(c => c.expectedRevision), [1, 2]);
  assert.notEqual(revises[0].requestId, revises[1].requestId);
  assert.equal(revises[1].message, "加一列客户名称");
  assert.equal(await page.locator(".revise-choice").count(), 0);

  // Acceptance: only a passed check of the current revision is "已交付"; older results are archive only.
  // 2026-12-17: 验收 opens from the task's head card (标题 · 目标 · 验收 · 待回复).
  const showAcceptance = () => detail.locator(".task-card").getByRole("button", { name: "验收", exact: true }).click();
  await openTask("周报整理");
  await showAcceptance();
  await detail.getByText("已交付 · 验收通过").waitFor();
  assert.match(await detail.innerText(), /字段齐全[\s\S]*金额核对[\s\S]*12 条一致/);
  await detail.getByText("旧版本，仅归档", { exact: true }).first().click();
  assert.match(await detail.innerText(), /第 1 版 · 第 1 次 · 需求已更新：旧版缺客户名称列/);
  await openTask("依赖检查");
  await showAcceptance();
  await detail.getByText("已完成，未验收").waitFor();
  assert.doesNotMatch(await detail.innerText(), /已交付/);
  assert.match(await detail.innerText(), /还没有验收证据/);

  // An unconfirmed pause is shown as such, never as paused.
  await openTask("订单导出");
  await page.locator(".task-dock").getByRole("button", { name: "暂停这件", exact: true }).click();
  await page.locator(".task-dock").getByText(/未确认是否已停止/).waitFor({ timeout: 15000 });
  assert.equal(await page.locator(".task-dock").getByRole("button", { name: "继续这件", exact: true }).count(), 0);
  assert.equal(await stateOf("订单导出"), "待核对");

  // 390 px: the task page shows the list first, then one task with its controls; cards fit the width.
  await page.setViewportSize({ width: 390, height: 844 });
  await toChat();
  await page.getByLabel("给 moni 发消息").waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  if (shots) await page.screenshot({ path: shots + "/390-main-confirm.png" });
  await openTask("消息筛选");
  await page.locator(".task-dock .task-controls").waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  if (shots) await page.screenshot({ path: shots + "/390-task-controls.png" });
  assert.deepEqual(errors, []);
  console.log("PASS: confirm allow/deny/expiry + ALWAYS_CONFIRM, 看原话 + 自己写, typed answer (one card: answered and named; several: which one?), pause one (other unchanged), resume by words, revise prefill + 409, acceptance, unconfirmed stop, 390");
} finally {
  await browser?.close();
  await app?.close();
  await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
  await database.close();
}
