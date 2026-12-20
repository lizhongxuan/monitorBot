// PA-03b browser regression: pause one task while another keeps running,
// resume, revise prefilled from the sub-session (with a 409), confirmation
// cards (allow, deny, expiry, ALWAYS_CONFIRM), acceptance display and live counts.
// The task routes are mocked in the browser with the contract shapes; the
// server, login and chats are real.
import { reviewTab, leaveReview, reviewDetails } from "./chat-navigation.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { Pool } from "pg";
import { createMonitorApp } from "../../server/main.ts";
import { reviewSnapshot } from "../../server/monitor/review-history.ts";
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
  const { actor, csrfToken: csrf } = await (await page.request.get(url + "/api/monitor/session")).json();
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
      action: perm(3, "shell", '{"command":"git merge feat/export"}'), category: "code_merge", presentation: {context: "把导出功能合入发布分支。"}, target: "feat/export → release" } }),
    base(4, "随机生成一张图片", "NEEDS_CONFIRM", { confirmation: { id: uid(104), revision: 1, expiresAt: iso(30 * 60e3),
      action: perm(4, "run_command", JSON.stringify({command:'sandbox-exec -f /test/profile.sb node /test/checks/check.mjs 2>&1; echo "EXIT:$?"',cwd:'/test'})), category: "permission" } }),
    base(5, "周报整理", "DONE", { revision: 2, acceptance: "PASSED", summary: "已完成",
      acceptanceEvidence: { revision: 2, verdict: "PASSED", checks: [{ name: "字段齐全", ok: true }, { name: "金额核对", ok: true, detail: "12 条一致" }], checkedAt: iso(-5e3) },
      archived: [{ revision: 1, attempt: 1, reason: "superseded", summary: "旧版缺客户名称列", at: iso(-7200e3) }] }),
    base(6, "依赖检查", "DONE", { summary: "已完成，待验收" }),
    base(7, "检查示例提交", "NEEDS_CONFIRM", { confirmation: { id: uid(107), revision: 1, expiresAt: iso(25e3),
      action: perm(7, "data_query", '{"source":"example"}') } }),
    // Local questions offer the main Bot's choices, with a free answer still available.
    base(8, "测试看护", "NEEDS_CONFIRM", { confirmation: { id: uid(108), revision: 1, expiresAt: iso(30 * 60e3), category: "question",
      action: { id: "moni-ask:" + uid(8) + ":1:1", turnId: "turn-8", kind: "question", title: "原始用例统计口径", detail: "", options: [],
        card: { title: "跳过的 2 个用例要算失败吗", context: "本机测试里有 2 个用例一直被跳过。", choices: ["算失败，告诉我", "不算，跳过就行"] } } } }),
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
      const c = t.confirmation;
      (t.reviews ??= []).push({ id: cid, revision: c.revision, createdAt: c.createdAt ?? t.updatedAt, decidedAt: iso(),
        behavior: body.behavior, ...(body.readKey && {taskRead: true}), answer: body.message, question: c.action.kind === "question" || undefined,
        ...(c.category === "code_merge" ? { headline: "允许这次合并代码吗？", target: c.target } : reviewSnapshot(c.action)) });
      delete t.confirmation;
      touch(t, { status: "RUNNING", summary: body.behavior === "deny" ? "已拒绝，换个做法" : "正在执行" });
      return route.fulfill({ json: t });
    }
    return route.fallback();
  });
  await page.route(/\/api\/monitor\/sessions(\?.*)?$/, route => route.fulfill({ json: { main: null, items: [] } }));
  await page.reload();
  await page.getByLabel("给 moni 发消息").waitFor();

  await page.getByRole("button", { name: "展开会话栏" }).click();
  await page.getByRole("button", { name: "展开详情栏" }).click();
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

  // A single live form, also available from the regular chat without opening reviews.
  const inline = page.locator('#chat-feed [data-confirm="' + uid(3) + '"]');
  await inline.waitFor();
  assert.match(await inline.innerText(), /合并代码[\s\S]*feat\/export → release/);
  assert.equal(await page.locator('[data-confirm="' + uid(3) + '"]').count(), 1);
  const check = page.locator('#chat-feed [data-confirm="' + uid(4) + '"]');
  assert.match(await check.innerText(), /随机生成一张图片[\s\S]*运行检查脚本[\s\S]*读写文件[\s\S]*拒绝后/);
  assert.doesNotMatch(await check.innerText(), /T-000004|sandbox-exec|run_command|\/test\//);
  await check.getByRole("button", {name:"允许运行一次"}).waitFor();
  await check.locator(".card-raw > summary").click();
  assert.match(await check.innerText(), /sandbox-exec.*check.mjs.*EXIT/);
  await check.locator(".card-raw > summary").click();
  await page.setViewportSize({width:390,height:844});
  await page.emulateMedia({colorScheme:"dark",reducedMotion:"reduce"});
  await check.scrollIntoViewIfNeeded();
  assert(await check.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  if (shots) await page.screenshot({ path: shots + "/390-inline-check.png" });
  // A compact decision now fits on a single row. Only the first heading should be visible here.
  await page.setViewportSize({width:390,height:260});
  const reviewsTab = await reviewTab(page);
  await reviewsTab.getByTitle("5 条未读").waitFor();
  await reviewsTab.click();
  await reviewsTab.getByTitle("4 条未读").waitFor();
  const reviewPane = page.locator("#chat-reviews");
  assert.equal(await reviewPane.locator("[data-confirm]").count(), 5);
  assert.equal(answers.length, 0);
  assert.equal(await reviewPane.locator(".task-confirm.critical").evaluate(el => getComputedStyle(el).backgroundImage), "none");
  if (shots) await page.screenshot({ path: shots + "/unread-first.png" });
  await leaveReview(page);
  await page.setViewportSize({width:1440,height:900});
  await page.emulateMedia({colorScheme:"light",reducedMotion:"no-preference"});
  await reviewsTab.getByTitle("4 条未读").waitFor();
  await reviewsTab.click();
  for (const heading of await reviewPane.locator(".card-meta").all()) await heading.scrollIntoViewIfNeeded();
  await reviewsTab.locator(".count").waitFor({state:"detached"});
  assert.equal(answers.length, 0);
  assert(await page.locator("#chat-feed").isVisible());
  assert.equal(await page.locator(".mb-chat-head .conversation-tabs, .mb-chat-head [aria-label=会话设置]").count(), 0);
  assert.equal(await page.locator("#chat-feed [data-confirm]").count(), 0);
  assert.equal(await page.locator(".mb-rail #chat-reviews [data-confirm]").count(), 5);
  assert(await reviewPane.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await reviewPane.evaluate(el => { el.scrollTop = 0; });
  // Confirmation cards in the main session: action, target, validity; ALWAYS_CONFIRM is loud.
  const merge = page.locator('.task-confirm[data-confirm="' + uid(3) + '"]');
  await merge.waitFor();
  const reviewOrder = () => page.locator("#chat-reviews .review-list > li").evaluateAll(rows => rows.map(r => r.dataset.requestedAt));
  const initialOrder = await reviewOrder();
  assert.deepEqual(initialOrder, [3,4,7,8,9].map(i => tasks.get(uid(i)).updatedAt));
  assert.match(await merge.getAttribute("class"), /critical/);
  // Design round 11: one title line and the choices in view; action, target and validity under 看原话.
  assert.match(await merge.innerText(), /审核 · 合并代码[\s\S]*合并 feat\/export/);
  assert.doesNotMatch(await merge.innerText(), /有效期/);
  const approvalDetails = await reviewDetails(page, merge);
  assert.equal(await approvalDetails.locator("[data-answer]").count(), 0);
  assert.match(await merge.locator(".card-purpose").innerText(), /把导出功能合入发布分支/);
  assert.match(await approvalDetails.innerText(), /动作[\s\S]*git merge feat\/export[\s\S]*目标\s*feat\/export → release[\s\S]*有效期\s*还剩 (29|30) 分钟/);
  await approvalDetails.getByRole("button", {name:"关闭审核详情"}).click();
  const plain = page.locator('.task-confirm[data-confirm="' + uid(4) + '"]');
  assert.doesNotMatch(await plain.getAttribute("class"), /critical/);
  const web = page.locator('.task-confirm[data-confirm="' + uid(7) + '"]');
  assert.match(await web.innerText(), /代码助手 想查询监控记录 · example/);
  assert.doesNotMatch(await web.innerText(), /data_query/);
  assert.doesNotMatch(await web.innerText(), /只用这一次|它会换个做法/);
  assert.ok((await web.boundingBox()).height <= 112);
  const queryDialog = await reviewDetails(page, web);
  assert.match(await queryDialog.innerText(), /data_query[\s\S]*数据源\s*example[\s\S]*本次只读已授权/);
  await page.keyboard.press("Escape");
  const skip = page.locator('.task-confirm[data-confirm="' + uid(8) + '"]');
  const cal = page.locator('.task-confirm[data-confirm="' + uid(9) + '"]');
  assert.match(await skip.innerText(), /待回答[\s\S]*跳过的 2 个用例要算失败吗[\s\S]*本机测试里有 2 个用例一直被跳过/);
  // Only the first seven fixtures have a transcript. A task without one opens its detail.
  await merge.getByRole("button", { name: "查看子会话" }).waitFor();
  assert.deepEqual(await skip.locator(".card-actions button").allInnerTexts(), ["算失败，告诉我", "不算，跳过就行", "其他回答"]);
  assert.equal(await skip.locator("[data-answer=deny]").count(), 0);
  const questionDialog = await reviewDetails(page, skip, "看原话");
  assert.match(await questionDialog.innerText(), /原始用例统计口径/);
  await page.keyboard.press("Escape");
  assert(await skip.getByRole("button", {name:"看原话"}).evaluate(el=>el===document.activeElement));
  // Older tasks with no presentation start with an inline field. A live edit
  // on that same confirmation keeps the draft and must not submit it.
  const action = tasks.get(uid(8)).confirmation.action;
  const presentation = action.card;
  delete action.card;
  const freeAnswer = skip.getByLabel("你的回答");
  await freeAnswer.waitFor();
  assert.equal(await skip.locator("[data-answer=write]").count(), 0);
  await freeAnswer.fill("暂不统计");
  action.card = presentation;
  await skip.getByRole("button", { name: "收起", exact:true }).waitFor();
  assert.equal(await skip.locator("[data-answer=write]").count(), 0);
  assert.equal(await freeAnswer.inputValue(), "暂不统计");
  assert.equal(answers.length, 0);
  await skip.getByRole("button", { name: "收起", exact:true }).click();
  await skip.getByRole("button", { name: "其他回答" }).click();
  await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "你的回答");
  assert.equal(await freeAnswer.inputValue(), "暂不统计");
  await skip.getByRole("button", { name: "收起", exact:true }).click();
  assert.equal(await skip.locator("textarea").count(), 0);
  if (shots) await page.screenshot({ path: shots + "/1440-main-confirm.png" });

  // Spoken commands go to the main Bot, never directly to a card on the client.
  const asMessage = page.waitForRequest(r => r.url().endsWith("/api/monitor/chats/messages") && r.method() === "POST" && r.postDataJSON().message === "同意");
  await field().fill("同意");
  await field().press("Enter");
  await asMessage;
  assert.equal(answers.length, 0);
  // With no connected model the failed send leaves a draft. A separate card must not clear it.
  await page.waitForFunction(() => document.querySelector(".mb-compose textarea")?.value === "同意");

  await (await reviewTab(page)).click();
  // Even a double click leaves one read-only receipt and no extra message.
  const record = i => reviewPane.locator('[data-reviewed="' + uid(i) + '"]');
  const inlineReceipt = i => page.locator('#chat-feed [data-reviewed="' + uid(i) + '"]');
  await merge.getByRole("button", { name: "同意本次" }).dblclick();
  await record(103).getByText("已允许一次").waitFor();
  const mergeReceipt = await reviewDetails(page, record(103));
  assert.match(await mergeReceipt.innerText(), /合并 feat\/export[\s\S]*feat\/export → release/);
  assert.equal(await mergeReceipt.locator(".review-dialog-body :is(button,textarea)").count(), 0);
  await page.keyboard.press("Escape");
  assert.equal(answers.filter(a => a.id === uid(3)).length, 1);
  assert.deepEqual(answers[0], { id: uid(3), cid: uid(103), behavior: "allow" });
  // X25: no main-session line, no executor name, after a card is answered.
  assert.equal(await page.locator(".mb-notice").filter({ hasText: /已同意本次|会接着处理|替你答了/ }).count(), 0);
  // A decision in the conversation keeps its place in the review list.
  await leaveReview(page);
  // The same decision belongs to the main feed, its originating sub-session and the task.
  // Opening a sibling or switching to the review tab must not duplicate it.
  await check.getByRole("button", { name:"查看子会话" }).click();
  await page.locator(".mb-side .mb-sub-row[aria-current]").filter({hasText:"随机生成一张图片"}).waitFor();
  await check.waitFor();
  assert.equal(await page.locator("#chat-feed [data-confirm]").count(),1);
  assert.equal(await check.getByRole("button",{name:"查看子会话"}).count(),0);
  await reviewsTab.click();
  await reviewPane.locator('[data-confirm="' + uid(4) + '"]').waitFor();
  assert.equal(await page.locator("[data-confirm]").count(),1);
  await leaveReview(page);
  await row("消息筛选").click();
  await check.waitFor({state:"detached"});
  await row("随机生成一张图片").click();
  await check.locator('[data-answer="deny"]').click();
  await inlineReceipt(104).getByText("已拒绝").waitFor();
  await side.locator(".mb-main-entry").click();
  await check.waitFor({state:"detached"});
  assert.equal(answers.filter(a=>a.cid===uid(104)).length,1);
  await inlineReceipt(104).getByText("已拒绝").waitFor();
  assert.match(await inlineReceipt(104).innerText(), /随机生成一张图片[\s\S]*运行检查脚本/);
  assert.equal(answers.at(-1).behavior, "deny");
  await (await reviewTab(page)).click();
  await plain.waitFor({state:"detached"});
  const storedReceipt = await record(104).innerText();
  assert.doesNotMatch(storedReceipt, /check\.mjs/);
  const checkDetails = await reviewDetails(page, record(104));
  assert.match(await checkDetails.innerText(), /运行检查脚本[\s\S]*处理于[\s\S]*check\.mjs/);
  await page.keyboard.press("Escape");
  assert.equal(await record(104).innerText(), storedReceipt);
  // 「其他回答」 opens the answer box on the card; the written answer goes as the answer.
  await cal.getByRole("button", { name: "其他回答" }).click();
  const box = cal.getByLabel("自己写回答");
  await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "自己写回答");
  await box.fill("只要工作日历里的会议");
  await page.locator(".rail-toggle").click();
  assert.equal(await page.locator("#chat-feed").getByLabel("自己写回答").inputValue(), "只要工作日历里的会议");
  await page.locator(".rail-toggle").click();
  assert.equal(await reviewPane.getByLabel("自己写回答").inputValue(), "只要工作日历里的会议");
  await leaveReview(page);
  assert.equal(await box.inputValue(), "只要工作日历里的会议");
  await (await reviewTab(page)).click();
  assert.equal(await box.inputValue(), "只要工作日历里的会议");
  await cal.getByRole("button", { name: "提交回答" }).click();
  await cal.waitFor({ state: "detached" });
  const answerDetails = await reviewDetails(page, record(109));
  assert.match(await answerDetails.innerText(), /已回答[\s\S]*同步哪个日历[\s\S]*只要工作日历里的会议/);
  await page.keyboard.press("Escape");
  assert.deepEqual(await page.locator("#chat-reviews .review-record").evaluateAll(els => els.map(el => el.dataset.reviewed)), [uid(103), uid(104), uid(109)]);
  assert.equal(await page.locator("#chat-reviews").getByText("已处理", { exact: true }).count(), 0);
  assert.deepEqual(await reviewOrder(), initialOrder);
  const needsReply = page.locator("#chat-reviews").getByRole("checkbox",{name:/只看待回复/});
  await needsReply.check();
  assert.equal(await page.locator("#chat-reviews .review-record:visible").count(),0);
  assert.equal(await page.locator("#chat-reviews .review-list > li:visible").count(),2);
  await needsReply.uncheck();
  assert.deepEqual(await reviewOrder(), initialOrder);
  assert.equal(await record(109).locator("time").getAttribute("datetime"), tasks.get(uid(9)).reviews[0].createdAt);
  if (shots) await page.screenshot({ path: shots + "/mixed-reviews.png" });
  assert.deepEqual(answers.at(-1), { id: uid(9), cid: uid(109), behavior: "answer", message: "只要工作日历里的会议" });
  // Expiry: the card turns into "已过期" and cannot be answered (its choices are gone).
  await web.getByText("已过期", { exact: true }).waitFor({ timeout: 30000 });
  assert.equal(await web.getByText("待审核", { exact: true }).count(), 0);
  assert.equal(await web.getByRole("button", { name: "同意本次" }).count(), 0);
  assert.equal(await web.getByRole("button", { name: "拒绝" }).count(), 0);
  assert.equal(answers.length, 3);
  assert.match(await web.innerText(), /过期的确认不能再用。任务仍在等待，可以在这里告诉 moni/);
  if (shots) await page.screenshot({ path: shots + "/1440-main-expired.png" });
  await web.getByRole("button", { name: "知道了" }).click();
  await web.waitFor({ state: "detached" });
  // The explicit choice on a clarification card is still handled directly.
  const custom = skip.getByLabel("你的回答");
  if (!(await custom.isVisible())) await skip.getByRole("button", { name: "其他回答" }).click();
  assert.equal(await custom.inputValue(), "暂不统计");
  await skip.getByRole("button", { name: "算失败，告诉我", exact: true }).click();
  await skip.waitFor({ state: "detached" });
  assert.deepEqual(answers.at(-1), { id: uid(8), cid: uid(108), behavior: "answer", message: "算失败，告诉我" });
  assert.equal(await field().inputValue(), "同意");
  await field().fill("");

  // Pause one task: "暂停中…" until PAUSED; the other task keeps running.
  assert.equal(await stateOf("订单导出"), "运行中");
  // The right column's task row opens the task's detail on the 任务 page, where its controls are.
  await leaveReview(page);
  await rail.locator(".task-row").filter({ hasText: "消息筛选" }).click();
  await detail.locator("h1").getByText("消息筛选", { exact: true }).waitFor();
  const dock = page.locator(".task-card");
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

  // Resume from the relocated control in the task header.
  await openTask("消息筛选");
  await dock.getByRole("button", { name: "继续这件", exact: true }).click();
  await dock.getByRole("button", { name: "暂停这件", exact: true }).waitFor();
  await toChat();
  assert.deepEqual(commands.at(-1), { id: uid(2), requestId: commands.at(-1).requestId, kind: "resume", expectedRevision: 1 });
  assert.equal(await field().inputValue(), "");
  await page.waitForFunction(() => [...document.querySelectorAll(".mb-sub-row")].some(r => r.title === "消息筛选" && r.dataset.state === "排队"));

  // The header has one action. Old revision drafts survive an upgrade, including conflict recovery.
  await openTask("订单导出");
  // Retest2 P2-1: the sub-Bot task's token use against its budget shows on the task (2026-12-17: under 更多 on the
  // task's head card, which stays the work list's head), and an estimated figure is labelled 估算.
  await detail.locator(".task-card").getByRole("button", { name: "更多", exact: true }).click();
  await detail.getByRole("heading", { name: "Token 用量" }).waitFor();
  const tokenText = await detail.locator(".task-tokens").innerText();
  assert.match(tokenText, /估算/);
  assert.match(tokenText, /已用 4[,，]?096 \/ 预算 5[,，]?000（剩 904）/);
  assert.equal(await dock.getByRole("button", { name: "修改", exact: true }).count(), 0);
  assert.equal(await dock.locator(".task-now-top").count(), 0);
  assert.equal(await dock.locator(".task-command + button").innerText(), "更多");
  const { draftKey } = await import("../../web/monitor/src/draft-storage.ts");
  await page.evaluate(([key, value]) => localStorage.setItem(key, value),
    [draftKey(actor) + "revise", JSON.stringify({ taskId: uid(1), title: "订单导出", receipt: "T-000001", revision: 1 })]);
  await toChat();
  await page.reload();
  await page.locator(".revise-choice").getByText("修改 T-000001「订单导出」 · 基于第 1 版").waitFor();
  assert.equal(new URL(page.url()).hash, "#chat/main");
  assert.equal(await field().getAttribute("placeholder"), "写下要怎么改，例如：加一列客户名称");
  await field().fill("加一列客户名称");
  conflictOnce = true;
  await page.getByRole("button",{ name: "提交修改", exact:true }).click();
  const revisionConflict = page.locator("#chat-feed .chat-feedback [role=alert]");
  await revisionConflict.filter({ hasText: "任务已更新，请核对后再提交。" }).waitFor();
  assert.doesNotMatch(await revisionConflict.innerText(), /任务已有更新/);
  await revisionConflict.locator("summary").click();
  assert.match(await revisionConflict.innerText(), /任务已有更新/);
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
  assert.equal(await page.locator(".task-reader .task-controls, .task-dock").count(), 0);
  assert.doesNotMatch(await detail.innerText(), /要改结果，点/);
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
  await page.locator(".task-card").getByRole("button", { name: "暂停这件", exact: true }).click();
  await page.locator(".task-card").getByText(/未确认是否已停止/).waitFor({ timeout: 15000 });
  assert.equal(await page.locator(".task-card").getByRole("button", { name: "继续这件", exact: true }).count(), 0);
  assert.equal(await stateOf("订单导出"), "待核对");

  // A query without a worker transcript belongs on the task rail only.
  tasks.set(uid(10), base(10, "独立查询", "DONE", { owner: { kind: "main", botId: null, name: "moni" }, sessionId: null, updatedAt: iso() }));
  // Older receipts have no snapshot. One lookup completes while open, the other after closing.
  const legacy = [110,111].map(i => ({ id: uid(i), revision: 1, behavior: "allow", headline: "操作授权",
    createdAt: iso((i-115)*60000), decidedAt: iso((i-114)*60000), lookup: true }));
  tasks.get(uid(4)).reviews.push(...legacy);
  const requests = [];
  const delayed = Promise.withResolvers();
  await page.route("**/tasks/" + uid(4) + "/confirmations/*/review", async route => {
    const id = route.request().url().split("/").at(-2);
    requests.push(id);
    if (id === uid(111)) await delayed.promise;
    const command = id === uid(110) ? "node /test/check.mjs" : "ls /test/workspace";
    await route.fulfill({ json: { content: reviewSnapshot(perm(id,"run_command",JSON.stringify({command}))) } });
  });
  await toChat();
  await page.reload();
  await rail.locator(".task-row").filter({ hasText: "独立查询" }).waitFor();
  assert.equal(await row("独立查询").count(), 0);
  const receiptState = card => card.evaluate(el => [el.innerText,el.getAttribute("aria-label"),el.offsetHeight]);
  const first = inlineReceipt(110), second = inlineReceipt(111);
  await first.waitFor();
  const before = await Promise.all([receiptState(first),receiptState(second)]);
  assert.deepEqual(requests, []);
  await first.locator("summary").click();
  await first.locator(".source-body").getByText(/运行检查脚本/).waitFor();
  assert.equal(await first.locator(".card-title").innerText(), "操作授权");
  assert.match(await first.innerText(), /收起详情[\s\S]*check\.mjs/);
  await first.locator("summary").press("Enter");
  assert.deepEqual(await receiptState(first),before[0]);
  await second.locator("summary").click();
  await second.getByRole("status").waitFor();
  await second.locator("summary").click();
  delayed.resolve();
  await second.locator(".source-body").getByText("ls /test/workspace").waitFor({state:"attached"});
  assert.deepEqual(await receiptState(second),before[1]);
  await second.locator("summary").press("Enter");
  assert.match(await second.innerText(), /收起详情[\s\S]*ls \/test\/workspace/);
  await second.locator("summary").click();
  assert.deepEqual(await Promise.all([receiptState(first),receiptState(second)]), before);
  assert.deepEqual(requests,legacy.map(r=>r.id));
  console.log("PASS: opening and closing two old permissions preserves each receipt, including a late response");
  await row("订单导出").click();
  await page.locator("#chat-feed .mb-mine").first().waitFor();
  assert.equal(await page.locator("#chat-feed .sub-brief, #chat-feed .sub-progress").count(), 0);
  await side.getByRole("button", { name: "主会话 · moni" }).click();

  // Repeating a read is an explicit task-scoped choice, independent of
  // the one-shot command and merge choices exercised above.
  const readKey = "d".repeat(64);
  tasks.set(uid(12), base(12, "核对客户总数", "NEEDS_CONFIRM", { updatedAt: iso(), confirmation: {
    id: uid(112), revision: 1, expiresAt: iso(30 * 60e3), category: "permission",
    action: perm(12, "Read File", JSON.stringify({path: "/tmp/客户表.csv"})),
    taskRead: { key: readKey, hours: 8, targets: ["/tmp/客户表.csv"] },
  }}));
  await page.reload();
  const read = page.locator('#chat-feed [data-confirm="' + uid(12) + '"]');
  await read.getByRole("button", {name: "允许本任务读取"}).waitFor();
  assert.doesNotMatch(await read.innerText(), /同意本次|readKey/);
  await read.locator("summary").press("Enter");
  assert.match(await read.innerText(), /仅限本版任务.*最长 8 小时/);
  await read.getByRole("button", {name:"允许本任务读取"}).click();
  await inlineReceipt(112).getByText("已允许本任务读取").waitFor();
  assert.deepEqual(answers.filter(a => a.cid === uid(112)), [{id: uid(12), cid: uid(112), behavior: "allow", readKey}]);

  // 390 px: the task page shows the list first, then one task with its controls; cards fit the width.
  await page.setViewportSize({ width: 390, height: 844 });
  await toChat();
  await page.getByLabel("给 moni 发消息").waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  if (shots) await page.screenshot({ path: shots + "/390-main-confirm.png" });
  await openTask("消息筛选");
  await page.locator(".task-card .task-command").waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  if (shots) await page.screenshot({ path: shots + "/390-task-controls.png" });
  assert.deepEqual(errors, []);
  console.log("PASS: confirm allow/deny/expiry + ALWAYS_CONFIRM, 看原话 + 自己写, typed message to main Bot, direct clarification, pause one (other unchanged), resume from header, revise prefill + 409, acceptance, unconfirmed stop, 390");
} finally {
  await browser?.close();
  await app?.close();
  await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
  await database.close();
}
