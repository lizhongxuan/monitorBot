// 2026-12-17 任务页按工作项（任务 → 工作项 → 工作项详情）. Everything is REAL: the server, login, task rows and the
// records the work items come from (plans, trial runs, recorded steps, acceptance, cards). One failed read is injected to verify recovery without restarting the task.
// - The task page scrolled to the bottom never shows the chat page under it (the user's bug: .mb-workspace's display
//   beat the hidden attribute), and neither do 异常, 监控, 系统健康 or 我的设置.
// - A task moni could not plan lists its six tries, each with the reason in plain words; the list row's middle line is
//   one line (ellipsis, whole text in title): who and the item running now, or an ended task's last result.
// - Clicking a work item (or Enter) opens its own layer at #tasks/t/<id>/w/<item>: the list is gone, the address
//   survives a reload, back returns to the list at the same scroll with focus on the item.
// - A task two sub-Bots worked on has three groups (moni, the sub-Bot whose trial failed, the one that ran it), steps per
//   attempt with the same counts as the sub-session.
// - A task waiting for you shows its card inside the item that asks you, once.
// - 360 / 760 / 1024, light and dark: nothing overflows, no light block on the dark page; reduced motion stops the pulse.
import { reviewTab as revealReviewTab, reviewDetails } from "./chat-navigation.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { Pool } from "pg";
import { createMonitorApp } from "../../server/main.ts";
import { seedLocalFixture } from "../../server/monitor/seed.ts";
import { isDisposableTestDatabaseUrl } from "../../server/monitor/test-database.ts";
import { MonitorDatabase, applyMigrations } from "../../server/monitor/store/index.ts";
import { PLAN_FAILED } from "../../server/monitor/managed-bots/runner.ts";
import { requestActionConfirmation, requestGrant } from "../../server/monitor/authorization.ts";

process.env.NODE_ENV ||= "test";
const databaseUrl = process.env.MONITOR_TEST_DATABASE_URL;
assert(isDisposableTestDatabaseUrl(databaseUrl) && /[_-]test$/i.test(new URL(databaseUrl).pathname),
  "task page workbench needs a disposable *_test database");
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || "playwright");
const shots = process.env.MONITOR_TASKPAGE_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
const schema = "taskpage_" + randomUUID().replaceAll("-", "");
const pool = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + schema });
const database = new MonitorDatabase(pool);
const scope = { organizationId: "00000000-0000-4000-8000-000000000001", projectId: "00000000-0000-4000-8000-000000000101", userId: "fixture-super-admin" };
const keys = [scope.organizationId, scope.projectId, scope.userId];
let browser, app;
const run = (sql, args = []) => database.transaction(scope, tx => tx.query(sql, [...keys, ...args]));
const step = (min, label, target) => ({ at: Date.now() - min * 60_000, label, ...(target ? { target } : {}) });

try {
  await pool.query("CREATE SCHEMA " + schema);
  await applyMigrations(pool);
  await seedLocalFixture(pool);
  const config = {
    nodeEnv: "test", host: "127.0.0.1", port: 0, databaseUrl, localFixtureAuth: true,
    sessionSecret: randomUUID(), botApiRateLimit: 10, botApiRateWindowMs: 60000,
  };
  app = await createMonitorApp({ database, config });
  const url = await app.listen({ host: "127.0.0.1", port: 0 });
  browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || "chrome", headless: true });
  const context = await browser.newContext({ viewport: { width: 1024, height: 760 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.setDefaultTimeout(12000);
  await page.goto(url);
  await page.locator("select").first().selectOption("fixture-super-admin");
  await page.getByRole("button", { name: "进入本地演示", exact: true }).click();
  await page.getByLabel("给 moni 发消息").waitFor();
  const csrf = (await (await page.request.get(url + "/api/monitor/session")).json()).csrfToken;
  const accept = async message => (await (await page.request.post(url + "/api/monitor/tasks",
    { headers: { "x-csrf-token": csrf }, data: { requestId: randomUUID(), message } })).json()).task;
  const plan = (taskId, seq, status, extra = {}) => run(`INSERT INTO monitor_task_plans
      (organization_id,project_id,user_id,id,task_id,task_revision,purpose,round,seq,send_id,status,output,error)
    VALUES ($1,$2,$3,$4,$5,1,'assign',$9,$6,$7,$8,$10::jsonb,$11)`,
    [randomUUID(), taskId, seq, "plan_" + randomUUID(), status, extra.round ?? 0, extra.output ? JSON.stringify(extra.output) : null, extra.error ?? null]);
  const bot = async (name, capability, creator) => {
    const id = randomUUID();
    await run(`INSERT INTO monitor_managed_bots (organization_id,project_id,user_id,id,capability,name,duty,status,idle_reclaim_minutes,creator_task_id)
      VALUES ($1,$2,$3,$4,$5,$6,'改导出脚本','ACTIVE',60,$7)`, [id, capability, name, creator]);
    await run(`INSERT INTO monitor_managed_bot_versions (organization_id,project_id,user_id,managed_bot_id,version,upstream_bot_id,spec,spec_hash,status)
      VALUES ($1,$2,$3,$4,1,$5,'{}'::jsonb,'h','ACTIVE')`, [id, randomUUID()]);
    return id;
  };

  // Only the planning record changes. The rail must update on its own
  // before the next full read, even though dispatch is still QUEUED.
  await page.setViewportSize({ width: 1440, height: 900 });
  const planning = await accept("整理本月订单");
  await plan(planning.id, 1, "SENDING");
  await page.reload();
  await page.getByRole("button", { name: "展开详情栏" }).click();
  const rail = page.locator(".mb-workspace > .mb-rail");
  const planningRow = rail.locator(".task-row").filter({ hasText: planning.title });
  const taskCount = n => rail.getByRole("tab", { name: "任务，运行中 " + n, exact: true }).waitFor();
  await planningRow.getByText("排队", { exact: true }).waitFor();
  await taskCount(0);
  await run(`UPDATE monitor_task_plans SET status='SENT',updated_at=clock_timestamp()
    WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND task_id=$4`, [planning.id]);
  await planningRow.getByText("运行中", { exact: true }).waitFor();
  assert.match(await planningRow.innerText(), /moni · 正在安排怎么做/);
  await taskCount(1);
  await rail.getByRole("button", { name: "搜索任务" }).click();
  const search = rail.getByRole("searchbox");
  await search.fill("没有匹配项");
  await planningRow.waitFor({ state: "hidden" });
  await taskCount(1);
  await search.press("Escape");
  const recordUrl = "**/api/monitor/tasks/" + planning.id + "/work";
  await page.route(recordUrl, route => route.fulfill({status:503,body:""}));
  await planningRow.click();
  const retry = page.locator(".task-reader").getByRole("button",{name:"重新读取",exact:true});
  await retry.waitFor();
  await page.unroute(recordUrl);
  await retry.click();
  await page.locator(".task-list-panel .task-row").filter({ hasText: planning.title }).getByText("运行中", { exact: true }).waitFor();
  await page.locator('.task-reader .work-item[data-status="running"]').getByText(/正在安排怎么做/).waitFor();
  await page.getByLabel("筛选任务阶段").selectOption("done");
  await page.getByText("没有符合条件的任务",{exact:true}).first().waitFor();
  assert.equal(await page.locator(".task-reader .task-command").count(),0);
  await page.locator(".task-list-panel").getByRole("button",{name:"清除筛选"}).click();
  await page.locator(".task-reader h1").getByText(planning.title).waitFor();
  await page.keyboard.press("Control+k");
  await page.getByLabel("搜索工作台").fill(planning.title);
  await page.locator(".finder-results button").filter({hasText:"任务 · 运行中"}).first().click();
  await page.waitForURL("**/#tasks/t/"+planning.id);
  await page.locator(".task-reader h1").getByText(planning.title).waitFor();
  await page.goto(url + "/#chat/main");
  await taskCount(1);
  await run(`UPDATE monitor_task_plans SET status='DONE',output='{"value":{"ask":"按哪一列汇总？"}}',updated_at=clock_timestamp()
    WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND task_id=$4`, [planning.id]);
  await run(`UPDATE monitor_tasks SET status='NEEDS_CONFIRM'
    WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4`, [planning.id]);
  await planningRow.getByText("待回复", { exact: true }).waitFor();
  await taskCount(0);
  await run(`UPDATE monitor_tasks SET status='CANCELLED'
    WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4`, [planning.id]);
  await page.setViewportSize({ width: 1024, height: 760 });
  console.log("PASS: waiting 0 → planning 1 → awaiting reply 0, search and task page agree");

  // 1. moni could not plan it: six refused tries, then FAILED with the plain line.
  const gomoku = await accept("你帮我写个五子棋的游戏");
  const problems = [["title 必填：给主人看的短标题，概括这件事"], ["回复里没有可解析的 JSON 对象"], ["回复里没有可解析的 JSON 对象"],
    ["acceptance.checks[1]: text 需要 1 到 200 字"], ["subBot.folder 必须包含任务工作区"], ["title 必填"]];
  for (const [i, p] of problems.entries()) await plan(gomoku.id, i + 1, "INVALID", { error: JSON.stringify(p) });
  await run(`UPDATE monitor_tasks SET status='FAILED',title='写一个五子棋小游戏',summary=$5 WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4`,
    [gomoku.id, PLAN_FAILED]);

  // 2. Same display name, different IDs. Only the second bot executed this task.
  const order = await accept("在订单导出 CSV 里加客户名称列，放在订单号后面，跑通导出测试");
  const first = await bot("代码助手", "order-export", order.id);
  const second = await bot("代码助手", "code-change", null);
  await plan(order.id, 1, "DONE", { output: { value: { plan: { capability: "order-export", title: "订单导出加客户名称列",
    brief: "要做什么：在订单导出里加客户名称列\n怎么算做完：导出测试通过", checks: [{ kind: "csv_header", path: "orders.csv" }] }, spec: { name: "代码助手" } } } });
  await run(`INSERT INTO monitor_managed_bot_runs (organization_id,project_id,user_id,id,managed_bot_id,version,kind,send_id,status,finished_at,evidence)
    VALUES ($1,$2,$3,$4,$5,1,'trial',$6,'FAILED',clock_timestamp(),$7::jsonb)`, [randomUUID(), first, "trial_" + randomUUID(),
    JSON.stringify([{ name: "文件存在 sample.csv", ok: false, detail: "没找到" }])]);
  await plan(order.id, 1, "DONE", { round: 1, output: { value: { plan: { capability: "code-change", title: "订单导出加客户名称列",
    brief: "要做什么：改 src/export/orders.ts，订单号后面加客户名称列\n产物和位置：订单表 orders.csv\n限制：保留原表", checks: [{ kind: "csv_header", path: "sample.csv" }] }, spec: null } } });
  const workerChat = randomUUID();
  await run(`INSERT INTO monitor_chats (organization_id,project_id,user_id,id,title,kind,task_id,owner_bot,parent_chat_id)
    SELECT organization_id,project_id,user_id,$5,title,'sub',id,$6,parent_chat_id FROM monitor_tasks
    WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4`, [order.id, workerChat, second]);
  await run(`UPDATE monitor_tasks SET title='订单导出加客户名称列',chat_id=$7,status='RUNNING',owner_kind='sub',managed_bot_id=$5,attempt=1,native_run=$6::jsonb
    WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4`, [order.id, second,
    JSON.stringify({ since: 1, steps: [step(9, "请求工具授权"), step(8, "写入文件", "src/export/orders.ts"), step(7, "运行命令", "npm test -- export"), step(6, "已返回结果")] }), workerChat]);
  await run(`INSERT INTO monitor_task_acceptance_criteria (organization_id,project_id,user_id,task_id,task_revision,checks,rework_budget,workspace_path)
    VALUES ($1,$2,$3,$4,1,'[{"kind":"file_exists","path":"orders.csv"}]'::jsonb,2,'/tmp/x')`, [order.id]);
  await run(`INSERT INTO monitor_task_acceptance_results (organization_id,project_id,user_id,id,task_id,task_revision,attempt,managed_bot_id,managed_version,verdict,checks)
    VALUES ($1,$2,$3,$4,$5,1,1,$6,1,'FAILED',$7::jsonb)`, [randomUUID(), order.id, second,
    JSON.stringify([{ name: "CSV 表头含 客户名称（orders.csv）", ok: false, detail: "缺少列" }, { name: "文件存在 orders.csv", ok: true }])]);
  const steps2 = [step(5, "收到请求"), ...Array.from({ length: 8 }, (_, i) => step(4 - i * 0.3, "写入文件", `src/export/part-${i + 1}.ts`))];
  await run(`UPDATE monitor_tasks SET attempt=2,native_run=$5::jsonb WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4`,
    [order.id, JSON.stringify({ since: 2, steps: steps2 })]);

  // 3. Waiting for you: a merge card moni put to you.
  const merge = await accept("把导出改动合并到 main");
  await run(`UPDATE monitor_tasks SET title='合并订单导出改动',status='RUNNING' WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4`, [merge.id]);
  const confirmMerge = target => database.transaction(scope, tx =>
    requestActionConfirmation(tx, { taskId: merge.id, action: "code.merge", target }));
  const firstCard = await confirmMerge("合并 feat/export 到 main");

  // An existing task accepted from a choice may have a good title but only "随机" in its original requirement.
  const imageTask = await accept("随机");
  await run("UPDATE monitor_tasks SET title='随机生成一张图片' WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4", [imageTask.id]);
  const reader = page.locator(".task-reader");
  const open = async (task, title) => {
    await page.evaluate(id => { location.hash = "#tasks/t/" + id; }, task.id);
    await reader.locator("h1").getByText(title, { exact: true }).waitFor();
    await reader.locator(".work-group").first().waitFor();
  };
  // The chat workspace stays mounted under the task page; it must take no room and draw nothing.
  const chatHidden = () => page.evaluate(() => {
    const w = document.querySelector(".mb-workspace");
    const scroller = document.scrollingElement;
    return { display: w && w.getClientRects().length ? "drawn" : "none", rect: w ? w.getBoundingClientRect().height : 0,
      overflow: scroller.scrollHeight - innerHeight };
  });

  // --- the bug: scroll the task page to the bottom and the chat page does not show ---
  await open(gomoku, "写一个五子棋小游戏");
  await page.mouse.move(600, 500);
  for (let i = 0; i < 6; i++) await page.mouse.wheel(0, 2000);
  await page.evaluate(() => window.scrollTo(0, document.scrollingElement.scrollHeight));
  let shown = await chatHidden();
  assert.equal(shown.display, "none", "the chat workspace under the task page is not drawn");
  assert.equal(shown.rect, 0);
  assert.ok(shown.overflow <= 1, "the task page does not scroll the document: " + shown.overflow);
  assert.equal(await page.locator(".mb-chat-head").isVisible(), false);
  for (const name of ["异常", "监控", "系统健康"]) {
    await page.locator(".work-header nav").getByRole("button", { name, exact: true }).click();
    await page.waitForTimeout(0);
    shown = await chatHidden();
    assert.equal(shown.display, "none", name + " page draws no chat workspace");
  }
  // Health links to the failed task even when other tasks were updated later.
  await page.locator(".hp-summary").getByRole("link", {name:"查看任务"}).click();
  await reader.locator("h1").getByText("写一个五子棋小游戏", {exact:true}).waitFor();
  assert.equal(await page.getByLabel("筛选任务阶段").inputValue(), "failed");
  assert.equal(await page.locator(".task-list-panel .task-row").count(), 1);
  await page.evaluate(() => { location.hash = "#settings/mine"; });
  await page.waitForFunction(() => !!document.querySelector(".mine-main"));
  assert.equal((await chatHidden()).display, "none", "我的设置 draws no chat workspace");

  // --- the failed plan: six tries, each with why, the list row's line is the newest item ---
  await open(gomoku, "写一个五子棋小游戏");
  const moni = reader.getByLabel("moni 做的");
  const titles = await moni.locator(".work-head strong").allInnerTexts();
  assert.deepEqual(titles, ["接下这件事", ...[1, 2, 3, 4, 5, 6].map(n => `第 ${n} 次方案未通过检查`), "没做成，告诉你了"]);
  const lines = await moni.locator(".work-item[data-status=failed] .work-line").allInnerTexts();
  assert.deepEqual(lines.slice(0, 6), ["没给这件事起名", "回复不是能读的安排", "回复不是能读的安排", "第 2 项验收条件要匹配的文字必须为 1 到 200 字", "子 Bot 的工作目录没有包含任务文件夹", "没给这件事起名"]);
  assert.doesNotMatch(lines.join(" "), /JSON|capability|subBot/, "the owner reads plain words; the raw problems are folded");
  // The list row's middle line: one line, 「执行者 · …」; an ended task says its last result (moni's report).
  const middle = rowTitle => page.locator(".task-list-panel .task-row").filter({ hasText: rowTitle }).locator(".sub-meta");
  const oneLine = async rowTitle => {
    const m = await middle(rowTitle).evaluate(el => ({ h: el.getBoundingClientRect().height, lh: parseFloat(getComputedStyle(el).lineHeight),
      text: el.textContent, title: el.title, cut: el.scrollWidth > el.clientWidth, ws: getComputedStyle(el).whiteSpace, to: getComputedStyle(el).textOverflow }));
    assert.ok(m.h <= m.lh * 1.5, `${rowTitle}: the middle line is one line (${m.h}px, line ${m.lh}px): ${m.text}`);
    assert.equal(m.ws, "nowrap"); assert.equal(m.to, "ellipsis");
    assert.equal(m.title, m.text, "the whole line is in its title");
    return m;
  };
  // AGENTS.md「内部编号和技术术语留在详情」：列表行用白话，不露「主 Bot」「子 Bot」这类内部词。
  assert.match((await oneLine("写一个五子棋小游戏")).text, /^moni · 6 次都没排出能执行的安排/);
  assert.doesNotMatch((await oneLine("写一个五子棋小游戏")).text, /主 ?Bot|子 ?Bot/, "the list row uses plain words, not 主 Bot / 子 Bot");
  assert.ok((await oneLine("写一个五子棋小游戏")).cut, "a long result is cut with an ellipsis, not wrapped");
  // Keyboard: the third try opens its own layer (address, refresh), with 看原话; back returns to the list where it was.
  const third = moni.getByRole("button", { name: /第 3 次方案未通过检查/ });
  await third.focus();
  await page.keyboard.press("Enter");
  const layer = reader.locator(".work-page");
  await layer.locator("h1.work-title").getByText("第 3 次方案未通过检查", { exact: true }).waitFor();
  assert.equal(await reader.locator(".work-group").count(), 0, "the work list is not the main view while an item is open");
  assert.match(await page.evaluate(() => location.hash), new RegExp(`^#tasks/t/${gomoku.id}/w/plan%3A[0-9a-f-]{36}$`));
  assert.equal(await page.evaluate(() => document.activeElement?.classList.contains("work-title")), true, "focus moves to the item's heading");
  const checkHeading = async status => {
    const title = layer.locator("h1.work-title");
    const mark = title.locator(`.work-state[data-status="${status}"]`);
    await mark.waitFor();
    assert.equal(await layer.locator(".work-status, .work-facts time").count(), 0);
    assert.equal(await layer.getByText(/^(谁|何时|失败|进行中|完成)$/).count(), 0);
    const icon = await mark.boundingBox(), label = await title.locator("span:last-child").boundingBox();
    assert.ok(icon.x + icon.width <= label.x && Math.abs(icon.y - label.y) < 5, "status icon on the first title line");
  };
  await checkHeading("failed");
  assert.equal(await layer.locator(".work-title").innerText(), "第 3 次方案未通过检查");
  if (shots) await page.screenshot({ path: shots + "/plan-item.png" });
  const disclosure = layer.locator("details.work-raw.source-details");
  const toggle = disclosure.locator(":scope > summary");
  assert.equal(await toggle.innerText(), "看原话");
  assert.equal(await toggle.locator("svg").count(), 1);
  await toggle.press("Enter");
  const raw = disclosure.locator(".source-body");
  await raw.getByText("回复里没有可解析的 JSON 对象").waitFor();
  assert.ok(await raw.evaluate(el => getComputedStyle(el).borderRadius === "8px" && el.scrollWidth <= el.clientWidth));
  await toggle.press("Space");
  await raw.waitFor({state:"hidden"});
  await page.reload();
  await reader.locator(".work-page h1.work-title").getByText("第 3 次方案未通过检查", { exact: true }).waitFor();
  await reader.locator(".work-group").first().waitFor({ state: "detached" });
  await page.goto(url + "/#tasks/t/" + gomoku.id);
  await moni.locator(".work-head strong").first().waitFor();
  await third.scrollIntoViewIfNeeded();
  const before = await reader.locator(".task-detail").evaluate(el => el.scrollTop);
  await third.click();
  await layer.waitFor();
  await layer.getByRole("button", { name: "返回", exact: true }).click();
  await moni.waitFor();
  assert.equal(await reader.locator(".task-detail").evaluate(el => el.scrollTop), before, "back keeps the list's scroll position");
  assert.equal(await page.evaluate(() => document.activeElement?.textContent?.includes("第 3 次方案未通过检查")), true, "focus returns to the item");
  assert.equal(await page.evaluate(() => location.hash), "#tasks/t/" + gomoku.id);

  await moni.locator('[data-work="accept"] button').click();
  await layer.locator(".work-title").waitFor();
  assert.equal(await layer.locator(".work-gist, .work-text").count(), 1);
  assert.doesNotMatch(await layer.innerText(), /做了什么|返回「/);
  await layer.locator(".work-back").click();

  // --- two sub-Bots: three groups, attempts counted as the sub-session counts them ---
  await open(order, "订单导出加客户名称列");
  const groups = await reader.locator(".work-actor span:not(.work-avatar)").allInnerTexts();
  assert.deepEqual(groups, ["moni", "未接手 · 代码助手", "子 Bot · 代码助手"]);
  assert.equal(await reader.locator(".work-session").count(), 1);
  await reader.getByRole("button", { name: "目标", exact: true }).click();
  await reader.locator(".task-info").getByText("改 src/export/orders.ts，订单号后面加客户名称列", { exact: true }).waitFor();
  assert.equal(await reader.locator(".task-card .task-meta, .task-card code, .task-card time").count(), 0);
  assert.equal(await reader.getByRole("button", { name: "打开子会话" }).count(), 0);
  const list = page.locator(".task-list-panel");
  assert.equal(await list.locator(".sub-group").count(), 0);
  const times = await list.locator(".task-row").evaluateAll(rows => rows.map(r => Date.parse(r.querySelector("time").dateTime)));
  assert.ok(times.length >= 3 && times.every(Number.isFinite));
  assert.deepEqual(times, [...times].sort((a, b) => b - a));
  assert.equal(await list.locator(".task-row").filter({ hasText: "合并订单导出改动" }).count(), 1);
  const moniOrder = await reader.getByLabel("moni 做的").locator(".work-head strong").allInnerTexts();
  assert.deepEqual(moniOrder.slice(0, 2), ["接下这件事", "准备试跑「代码助手」"]);
  assert.ok(moniOrder.includes("还有 1 项未通过"), moniOrder.join(" | "));
  assert.ok(moniOrder.some(t => /交给「代码助手」/.test(t)), "the redesign names the second sub-Bot");
  const candidate = reader.getByLabel("未接手 · 代码助手 做的");
  await candidate.getByText("试跑没通过").waitFor();
  assert.equal(await candidate.locator(".work-session,.work-record").count(), 0);
  await candidate.getByText("试跑没通过").click();
  await layer.getByText(/文件存在 sample.csv/).first().waitFor();
  await layer.locator(".work-back").click();
  const coder = reader.getByLabel("子 Bot · 代码助手 做的");
  await coder.getByRole("button", { name: "改进档案", exact: true }).click();
  const archive = page.getByRole("dialog", { name: "子 Bot · 代码助手" });
  await archive.getByRole("heading", { name: /改进档案/ }).waitFor();
  assert.doesNotMatch(await archive.innerText(), /评价账|一次通过|返工次数|最近失败|自动挑子 Bot/);
  await archive.getByRole("button", { name: "看它的子会话" }).waitFor();
  await archive.getByRole("button", { name: "完成" }).click();
  await archive.waitFor({ state: "hidden" });
  // 3 + 8 steps: the group folds the older ones and says how many; the newest step of the running attempt is 进行中.
  await coder.getByRole("button", { name: /前面还有 5 项 · 展开/ }).click();
  assert.deepEqual(await coder.locator(".work-attempt").allInnerTexts(), ["第 1 次执行 · 3 步", "第 2 次执行 · 8 步"]);
  assert.equal(await coder.locator(".work-item[data-kind=step]").count(), 11);
  assert.equal(await coder.locator(".work-item").last().getAttribute("data-status"), "running");
  assert.equal((await oneLine("订单导出加客户名称列")).text, "代码助手 · 写入文件", "a running task names who runs which item now");
  assert.doesNotMatch(await coder.innerText(), /收到请求|已返回结果/);
  assert.equal(await coder.locator('[data-work="step:1:2:1"]').count(), 0);
  const alignment = await reader.locator(".work-head").evaluateAll(rows => rows.map(el => ({
    height: el.getBoundingClientRect().height,
    right: el.querySelector("time").getBoundingClientRect().right,
    subtitle: !!el.querySelector(".work-line"),
    button: el.tagName === "BUTTON",
  })));
  assert.ok(alignment.some(r => !r.subtitle && !r.button) && alignment.some(r => r.subtitle && r.button));
  assert.equal(new Set(alignment.map(r => r.height)).size, 1, "every timeline row reserves two lines");
  assert.equal(new Set(alignment.map(r => r.right)).size, 1, "the detail arrow never moves the time");
  // A known target can be read without requesting missing tool records.
  await coder.locator(".work-item[data-kind=step]").last().locator("button").click();
  await checkHeading("running");
  await layer.locator(".work-facts").getByText("第 2 次").waitFor();
  await layer.getByText("src/export/part-8.ts", { exact: true }).waitFor();
  assert.doesNotMatch(await layer.innerText(), /没记下|读不到|调用记录/);
  assert.match(await page.evaluate(() => location.hash), /\/w\/step%3A1%3A2%3A9$/);
  await layer.locator(".work-back").click();
  await coder.waitFor();
  // Execution stays in task details. The worker link opens an editable conversation.
  const view = await (await page.request.get(url + "/api/monitor/tasks/" + order.id)).json();
  assert.equal(view.stepCount, 8);
  assert.equal(view.work.total, (await (await page.request.get(url + "/api/monitor/tasks/" + order.id + "/work")).json()).total);

  await coder.locator(".work-session").press("Enter");
  await page.getByRole("group", { name: "子会话视图" }).waitFor();
  await page.locator(".mb-compose textarea").waitFor();
  const handoff = page.locator(".handoff");
  await handoff.getByText("改 src/export/orders.ts，订单号后面加客户名称列", { exact: true }).waitFor();
  await handoff.getByText("交付 · 订单表 orders.csv").waitFor();
  await handoff.getByText(/交办与实际验收条件不一致/).waitFor();
  await handoff.getByText("交办详情").click();
  await handoff.getByText("限制：保留原表").waitFor();
  await handoff.getByText("实际验收 · 文件存在 orders.csv").waitFor();
  await page.goBack();
  await reader.locator(".task-card h1").getByText("订单导出加客户名称列").waitFor();

  // --- waiting for you: the card is inside the item that asks you, once ---
  await open(merge, "合并订单导出改动");
  const ask = reader.locator(".work-item[data-status=ask]");
  assert.equal(await ask.count(), 1);
  await ask.getByText("要你点头：合并代码").waitFor();
  assert.equal(await reader.locator(".task-confirm").count(), 1, "one card on the screen");
  assert.equal(await ask.locator(".task-confirm").count(), 1, "the card sits in the asking item");
  // The head card: 目标 and 验收 open on click (not shown by default); 待回复 jumps to the asking item.
  const head = reader.locator(".task-card");
  assert.equal(await head.locator(".task-info").count(), 0);
  await head.getByRole("button", { name: "目标", exact: true }).click();
  await head.locator(".task-info").getByText("把导出改动合并到 main").waitFor();
  await head.getByRole("button", { name: "验收", exact: true }).click();
  await head.locator(".task-info").getByText(/还没到验收/).waitFor();
  await head.getByRole("button", { name: "待回复", exact: true }).click();
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-status")), "ask", "待回复 moves focus to the asking item");

  await open(imageTask, "随机生成一张图片");
  await head.getByRole("button", {name:"目标",exact:true}).click();
  await head.locator(".task-info").getByText("随机生成一张图片",{exact:true}).waitFor();
  const accepted = reader.locator('[data-work="accept"] button');
  assert.match(await accepted.innerText(),/随机生成一张图片/);
  await accepted.click();
  await layer.getByText("随机",{exact:true}).waitFor();
  await layer.locator(".work-back").click();

  // --- widths and schemes ---
  for (const scheme of ["light", "dark"]) for (const width of [360, 760, 1024]) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.setViewportSize({ width, height: 860 });
    for (const [task, title, name] of [[order, "订单导出加客户名称列", "two-subbots"], [gomoku, "写一个五子棋小游戏", "plan-failed"], [merge, "合并订单导出改动", "waiting"]]) {
      await open(task, title);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${scheme}/${width}/${name}: nothing overflows`);
      if (scheme === "dark") {
        const bg = await reader.evaluate(el => getComputedStyle(el).backgroundColor);
        const [r, g, b] = bg.match(/\d+/g).map(Number);
        assert.ok(r + g + b < 200, `${width}/${name}: the task page is dark in dark mode (${bg})`);
        const detailBg = await reader.locator(".work-state").first().evaluate(el => getComputedStyle(el).backgroundColor);
        assert.ok(!/rgb\(2[3-5]\d, 2[3-5]\d, 2[3-5]\d\)/.test(detailBg), `${width}/${name}: no light block (${detailBg})`);
      }
      if (shots) await page.screenshot({ path: `${shots}/app-${name}-${width}-${scheme}.png` });
    }
    // The work-item layer, opened by its address.
    await page.evaluate(([id, w]) => { location.hash = `#tasks/t/${id}/w/${encodeURIComponent(w)}`; }, [order.id, "step:1:2:9"]);
    await checkHeading("running");
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${scheme}/${width}/workitem: nothing overflows`);
    if (scheme === "dark") {
      const [r, g, b] = (await reader.evaluate(el => getComputedStyle(el).backgroundColor)).match(/\d+/g).map(Number);
      assert.ok(r + g + b < 200, `${width}/workitem: dark in dark mode`);
    }
    if (shots) await page.screenshot({ path: `${shots}/workitem-detail-app-${width}-${scheme}.png` });
  }
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
  await page.setViewportSize({ width: 1024, height: 860 });
  await open(order, "订单导出加客户名称列");
  const anim = await reader.locator(".work-state[data-status=running]").evaluate(el => getComputedStyle(el, "::before").animationName);
  assert.equal(anim, "none", "reduced motion: the running dot does not pulse");
  // The test app itself is the only loopback origin. These per-use fixture
  // requests are never consumed and no executor or repository is involved.
  config.localTaskOrigin = url;
  await page.goto(url + "/#chat/main");
  await page.reload();
  const reviewTab = await revealReviewTab(page);
  const badge = reviewTab.locator(".count");
  const review = page.locator("#chat-reviews");
  const live = target => review.locator("[data-confirm]").filter({hasText: target});
  // Seeing the first request clears its unread badge without submitting an answer.
  await reviewTab.getByTitle("1 条未读").waitFor();
  const sibling = await context.newPage();
  await sibling.goto(url + "/#chat/main");
  const siblingBadge = (await revealReviewTab(sibling)).locator(".count");
  await siblingBadge.waitFor();
  await page.bringToFront();
  await reviewTab.click();
  await live("feat/export").waitFor();
  await badge.waitFor({ state: "detached" });
  await siblingBadge.waitFor({ state: "detached" });
  await sibling.close();
  await page.reload();
  await page.locator("#chat-feed [data-confirm]").filter({hasText:"feat/export"}).waitFor();
  assert.equal(await badge.count(), 0);
  const stillWaiting = () => run("SELECT state FROM monitor_confirmations WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4", [firstCard.id]);
  assert.equal((await stillWaiting()).rows[0].state, "PENDING");

  // A second confirmation for the same task is a new unread item, even if the task count stays one.
  const secondCard = await confirmMerge("合并 feat/customer 到 main");
  const pending = await (await page.request.get(url + "/api/monitor/pending")).json();
  const mergeRows = pending.items.filter(row => row.taskId === merge.id);
  assert.equal(mergeRows.length, 1);
  assert.deepEqual(mergeRows[0].decisionKeys, [firstCard.id,secondCard.id].sort().map(id => "confirmation:" + id));
  await reviewTab.getByTitle("1 条未读").waitFor();
  await reviewTab.click();
  await live("feat/customer").waitFor();
  await badge.waitFor({ state: "detached" });
  assert.equal((await stillWaiting()).rows[0].state, "PENDING");
  console.log("PASS: review reads sync across tabs and reload, new request for same task counts again, original still pending");
  const record = id => review.locator('[data-reviewed="' + id + '"]');
  const reviewOrder = () => review.locator(".review-list > li").evaluateAll(rows => rows.map(r => r.dataset.requestedAt));
  await live("feat/customer").waitFor();
  const beforeDecision = await reviewOrder();
  assert.equal(beforeDecision.length, 2);
  assert.ok(Date.parse(beforeDecision[0]) > Date.parse(beforeDecision[1]));
  await live("feat/export").getByRole("button",{name:"同意本次"}).click();
  await record(firstCard.id).getByText("已允许一次").waitFor();
  assert.equal(await review.locator("[data-confirm]").count(), 1);
  assert.deepEqual(await reviewOrder(), beforeDecision);
  await live("feat/customer").getByRole("button",{name:"拒绝",exact:true}).click();
  await record(secondCard.id).getByText("已拒绝").waitFor();
  assert.equal(await reviewTab.locator(".count").count(), 0);
  await page.reload();
  await page.locator('#chat-feed [data-reviewed="' + firstCard.id + '"]').waitFor();
  await reviewTab.click();
  await record(firstCard.id).waitFor();
  assert.deepEqual(await reviewOrder(), beforeDecision);
  assert.deepEqual(await review.locator("[data-reviewed]").evaluateAll(els => els.map(el => el.dataset.reviewed)), [secondCard.id,firstCard.id]);
  const firstDetails = await reviewDetails(page, record(firstCard.id));
  assert.match(await firstDetails.innerText(), /已允许一次[\s\S]*feat\/export/);
  await firstDetails.getByText(/处理于/).waitFor();
  await page.keyboard.press("Escape");
  const secondDetails = await reviewDetails(page, record(secondCard.id));
  assert.match(await secondDetails.innerText(), /已拒绝[\s\S]*feat\/customer/);
  await secondDetails.getByRole("button", {name:"关闭审核详情"}).click();
  assert.equal(await review.locator("[data-reviewed] button:not([aria-haspopup=dialog]),[data-reviewed] textarea,[data-confirm]").count(), 0);
  for (const [width, scheme] of [[1440,"light"],[360,"dark"]]) {
    await page.emulateMedia({colorScheme:scheme});
    await page.setViewportSize({width,height:860});
    if (width <= 760) await (await revealReviewTab(page)).click();
    await page.waitForFunction(() => {
      const pane = document.querySelector("#chat-reviews");
      return pane && pane.clientWidth > 0 && pane.scrollWidth <= pane.clientWidth + 1;
    });
    if (shots) await page.screenshot({ path: shots + "/review-history-" + width + ".png" });
    const trigger = record(firstCard.id).getByRole("button",{name:"查看详情"});
    const before = await review.evaluate(el=>el.scrollTop);
    const details = await reviewDetails(page, record(firstCard.id));
    assert(await details.evaluate(el => el.scrollWidth <= el.clientWidth+1));
    await page.keyboard.press("Escape");
    await details.waitFor({state:"detached"});
    assert(await trigger.evaluate(el=>el===document.activeElement));
    assert.equal(await review.evaluate(el=>el.scrollTop),before);
    const sizes = await review.evaluate(el => [el.scrollWidth, el.clientWidth]);
    assert.ok(sizes[0] <= sizes[1] + 1, "history fits the panel " + sizes);
  }
  await page.setViewportSize({width:1024,height:860});
  await open(merge, "合并订单导出改动");
  await reader.locator('[data-open="card:' + secondCard.id + '"]').click();
  await layer.locator('[data-reviewed="' + secondCard.id + '"]').getByText("已拒绝").waitFor();

  // The originating session and main feed share one pending record, including after a reload.
  const shared = await database.transaction(scope, tx =>
    requestGrant(tx, { taskId: order.id, kind: "path", scope: { access: "read", path: "/tmp/moni-card-test-" + order.id }, expiresInMs: 120000 }));
  const child = await context.newPage();
  child.on("pageerror", error => errors.push(error.message));
  await child.setViewportSize({width:360,height:800});
  await child.emulateMedia({colorScheme:"dark",reducedMotion:"reduce"});
  await child.goto(url + "/#chat/" + workerChat);
  const cardIn = tab => tab.locator('#chat-feed [data-confirm="' + order.id + '"]');
  await cardIn(child).waitFor();
  await child.reload();
  await cardIn(child).waitFor();
  assert.equal(await child.locator("#chat-feed [data-confirm]").count(),1);
  assert(await cardIn(child).evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  await page.bringToFront();
  await page.goto(url + "/#chat/main");
  await page.reload();
  await cardIn(page).waitFor();
  assert.equal(await cardIn(page).locator(".card-title").innerText(),await cardIn(child).locator(".card-title").innerText());
  for (const tab of [child, page]) {
    const card = cardIn(tab);
    const summary = card.locator(".card-raw > summary");
    const facts = card.locator(".task-confirm-facts");
    const label = tab === child ? "mobile" : "desktop";
    assert.match(await card.innerText(), /只读 .*moni-card-test-.*，2 分钟/);
    assert.doesNotMatch(await card.textContent(), /每次都要确认|只允许本次操作|拒绝后不执行这一步|不会自动放行|scope\.expand/);
    assert.equal(await facts.isVisible(), false);
    assert.equal(await summary.innerText(), "查看详情");
    const aligned = () => card.evaluate(el => {
      const action = el.querySelector("[data-answer=deny]").getBoundingClientRect();
      const toggle = el.querySelector("summary").getBoundingClientRect();
      return Math.abs(action.top - toggle.top) <= 3 && action.right < toggle.left;
    });
    assert(await aligned());
    if (shots) await card.screenshot({path: shots + "/approval-" + label + ".png"});
    await summary.press("Enter");
    await facts.waitFor();
    assert.equal(await summary.innerText(), "收起详情");
    assert(await aligned());
    assert.match(await facts.innerText(), /执行者[\s\S]*第 1 版[\s\S]*确认期限/);
    assert.equal((await card.innerText()).split("moni-card-test-").length, 2);
    assert(await card.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    if (shots) await card.screenshot({path: shots + "/approval-open-" + label + ".png"});
    await summary.press("Space");
    await facts.waitFor({state:"hidden"});
    assert.equal(await summary.innerText(), "查看详情");
  }
  await cardIn(page).getByRole("button",{name:"拒绝",exact:true}).click();
  const receiptIn = tab => tab.locator('#chat-feed [data-reviewed="' + shared.id + '"]');
  await receiptIn(page).getByText("已拒绝").waitFor();
  await child.bringToFront();
  await receiptIn(child).getByText("已拒绝").waitFor({timeout:15000});
  assert.equal(await cardIn(child).count(),0);
  // A 200-character audit preview must not hide the end of the actual grant scope.
  await run(`UPDATE monitor_tasks SET native_run=jsonb_set(native_run,'{approval}',$5::jsonb)
    WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4`,
    [order.id, JSON.stringify({what:"另一项工具操作",why:"测试",impact:"测试",rollback:"测试"})]);
  const longPath = "/tmp/" + "long-folder/".repeat(22) + "reports";
  const wide = await database.transaction(scope, tx => requestGrant(tx, {
    taskId: order.id, kind: "path", scope: { access: "read", path: longPath, branch: "release" }, expiresInMs: 120000
  }));
  await child.reload();
  await cardIn(child).waitFor();
  assert.doesNotMatch(await cardIn(child).textContent(), /另一项工具操作/);
  assert.match(await cardIn(child).innerText(), /中间已省略.*reports.*release.*2 分钟/);
  await cardIn(child).locator("summary").click();
  const fullScope = cardIn(child).locator(".task-confirm-facts");
  assert((await fullScope.innerText()).includes(longPath));
  assert(await fullScope.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  await cardIn(child).getByRole("button", {name:"拒绝",exact:true}).click();
  const denied = child.locator('#chat-feed [data-reviewed="' + wide.id + '"]');
  await denied.getByText("已拒绝").waitFor();
  assert.doesNotMatch(await denied.textContent(), /另一项工具操作/);
  await denied.locator("summary").click();
  assert((await denied.locator(".source-body").innerText()).includes(longPath));
  await child.close();

  // The tool has already succeeded. The upstream receipt and the later local decision are both history.
  const activity = [
    { at: Date.now() - 3000, label: "调用工具", tool: "asset_search", result: "成功" },
    { at: Date.now() - 2900, label: "已授权本次调用" },
  ];
  const updateExecution = () => run(`UPDATE monitor_tasks SET status='RUNNING',native_run=$5::jsonb,updated_at=clock_timestamp()
    WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4`, [order.id, JSON.stringify({ since: 2, steps: activity })]);
  await updateExecution();
  await run(`INSERT INTO monitor_confirmations (organization_id,project_id,user_id,id,task_id,task_revision,action,action_digest,
    target_digest,expires_at,state,decided_at,consumed_at,decision)
    VALUES ($1,$2,$3,$4,$5,1,'tool.permission','search','orders',clock_timestamp()+interval '1 hour',
      'CONSUMED',clock_timestamp(),clock_timestamp(),'{"behavior":"allow"}')`, [randomUUID(), order.id]);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(url + "/#tasks/t/" + order.id);
  await page.reload();
  const executor = reader.locator(".work-group").filter({ hasText: "已授权本次调用" });
  const lastRow = executor.locator(".work-list > li:last-child");
  await lastRow.getByText("正在执行", { exact: true }).waitFor();
  assert.deepEqual(await executor.locator('.work-item[data-status="done"] strong').allTextContents().then(a => a.slice(-3)),
    ["查找监控规则和采集器", "已授权本次调用", "操作授权"]);
  assert.equal(await reader.locator('.work-state[data-status="running"]').count(), 1);
  assert.equal(await lastRow.locator('.work-state[data-status="running"]').count(), 1);
  assert.equal((await oneLine("订单导出加客户名称列")).text, "代码助手 · 正在执行");
  if (shots) await executor.screenshot({ path: shots + "/after-permission.png" });
  // On the next poll, the real live step takes over without leaving a second marker behind.
  activity.push({ at: Date.now(), label: "写入文件", tool: "write_file", result: "未记录结果" });
  await updateExecution();
  await lastRow.getByText("写入文件", { exact: true }).waitFor({ timeout: 15000 });
  assert.equal(await reader.locator('.work-state[data-status="running"]').count(), 1);
  assert.equal(await lastRow.getAttribute("data-status"), "running");
  assert.equal(await executor.getByText("正在执行", { exact: true }).count(), 0);
  assert.deepEqual(errors, []);
  console.log("PASS: task page never shows the chat page under it (and 异常/监控/系统健康/我的设置 neither), moni's six plan tries with plain reasons, two sub-Bots with attempts counted as the sub-session, card in the asking item, keyboard, 360/760/1024 light and dark, reduced motion");
} finally {
  await browser?.close();
  await app?.close();
  await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
  await database.close();
}
