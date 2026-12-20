// 2026-12-17 browser regression (user screenshot: "结果 · 可以 · 未完成" stuck above the input after every message):
// a task's result card is a message of the main session at the time it was made. Two messages sent after it go
// below it, and the card never comes back under the newest message. The server, login and chat are real; only the
// reminder list is mocked with the contract shape (its task already renamed by moni).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { mkdtemp, realpath, readFile, writeFile, rm, symlink, unlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { acceptTask, handoverSpec, ensureMainSession, createMainBotSession } from "../../server/monitor/tasks.ts";
import { deliveryFile } from "../../server/monitor/task-files.ts";
import { backfillMainQueries } from "../../server/monitor/main-queries.ts";
import { generateTaskResultReminders } from "../../server/monitor/local-reminders.ts";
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
const shots = process.env.MONITOR_RESULT_CARD_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
const schema = "card_" + randomUUID().replaceAll("-", "");
const pool = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + schema });
const database = new MonitorDatabase(pool);
const workspaceRoot = await realpath(await mkdtemp(join(tmpdir(), "delivery-test-")));
let browser, app;

try {
  await pool.query("CREATE SCHEMA " + schema);
  await applyMigrations(pool);
  await seedLocalFixture(pool);
  app = await createMonitorApp({ database, config: {
    nodeEnv: "test", host: "127.0.0.1", port: 0, databaseUrl, localFixtureAuth: true, workspaceRoot,
    sessionSecret: randomUUID(), botApiRateLimit: 10, botApiRateWindowMs: 60000,
  } });
  const url = await app.listen({ host: "127.0.0.1", port: 0 });
  browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || "chrome", headless: true });
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.setDefaultTimeout(8000);
  const reminder = { id: "00000000-0000-4000-8000-000000000950", kind: "RESULT", state: "SHOWN", title: "处理监控审批卡住 · 未完成",
    body: "按你的决定结束，验收未通过", eventId: null, notificationId: null,
    task: { id: "00000000-0000-4000-8000-000000000001", receipt: "T-000001", revision: 1, title: "处理监控审批卡住" },
    createdAt: new Date(Date.now() - 60_000).toISOString(), shownAt: null, readAt: null, showAttempts: 1, lastShowError: null };
  // R3 P2-3: later in this run a second result, whose file changed after the pass, asks which one to use.
  const changed = { ...reminder, id: "00000000-0000-4000-8000-000000000951", title: "按客户取最新行 · 验收后被改过",
    body: "result.json 在验收后被改过，现在这份没核对过，没按完成交给你。下面「打开」的是通过验收的那份。要用哪份跟我说一声。",
    task: { id: "00000000-0000-4000-8000-000000000002", receipt: "T-000002", revision: 1, title: "按客户取最新行" },
    files: [{ name: "result.json", href: "/api/monitor/tasks/00000000-0000-4000-8000-000000000002/result-file?revision=1&path=result.json" }],
    choice: { revision: 1, options: ["用通过验收的那份", "用现在这份"] } };
  let withChoice = false;
  const picks = [];
  await page.route(/\/api\/monitor\/tasks\/[^/]+\/result-choice$/, route => {
    picks.push(route.request().postDataJSON());
    return route.fulfill({ json: { task: null } });
  });
  await page.route(/\/api\/monitor\/reminders(\/.*)?(\?.*)?$/, route => /\/(shown|read)$/.test(new URL(route.request().url()).pathname)
    ? route.fulfill({ json: reminder }) : route.fulfill({ json: { items: withChoice ? [changed] : [reminder], unread: 1 } }));
  await page.goto(url);
  await page.locator("select").first().selectOption("fixture-super-admin");
  await page.getByRole("button", { name: "进入本地演示", exact: true }).click();
  const field = page.getByLabel("给 moni 发消息");
  await field.waitFor();
  const card = page.locator(".mb-reminder.is-result");
  await card.waitFor();
  assert.match(await card.innerText(), /处理监控审批卡住 · 未完成/);
  assert.deepEqual(await card.getByRole("button").evaluateAll(nodes => nodes.map(n => n.getAttribute("aria-label"))), ["复制消息", "引用消息"]);
  assert.doesNotMatch(await card.innerText(), /可以 · 未完成/);

  // What follows the card in the transcript, in DOM (= reading) order.
  const after = () => page.evaluate(() => {
    const all = [...document.querySelectorAll(".mb-transcript .mb-reminder.is-result, .mb-transcript .mb-mine, .mb-transcript .mb-reply")];
    const i = all.findIndex(e => e.classList.contains("mb-reminder"));
    return { index: i, last: all.length - 1, later: all.slice(i + 1).filter(e => e.classList.contains("mb-mine")).map(e => e.textContent.trim()) };
  });
  for (const [n, text] of [[1, "你能帮我做什么?"], [2, "你都记得什么"]]) {
    await field.fill(text);
    // Reminders can load before the main conversation has an ID.
    await page.locator('.mb-compose button[type="submit"]:enabled').waitFor();
    await field.press("Enter");
    await page.locator(".mb-mine").filter({ hasText: text }).waitFor();
    await page.waitForFunction(n => document.querySelectorAll(".mb-transcript .mb-reply").length >= n, n, { timeout: 15000 });
    const at = await after();
    assert.equal(at.later.length, n, `after message ${n} the card stays above the ${n} new message(s): ${JSON.stringify(at)}`);
    assert.ok(at.index < at.last, "the card is not the last thing in the chat");
    if (shots) await page.screenshot({ path: `${shots}/1440-after-${n}.png` });
  }
  assert.equal(await card.count(), 1, "one card, never repeated at the bottom");
  // The 回到最新 / 等你决定 row above the input holds no result card.
  assert.equal(await page.locator(".mb-compose .mb-reminder").count(), 0);
  // Scrolled up to the card, then back to the newest: the card scrolls with the chat.
  await card.scrollIntoViewIfNeeded();
  await page.locator(".mb-latest").click().catch(() => undefined);
  if (shots) await page.screenshot({ path: `${shots}/1440-latest.png` });
  for (const width of [760, 360]) {
    await page.setViewportSize({ width, height: 800 });
    await card.scrollIntoViewIfNeeded();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    if (shots) await page.screenshot({ path: `${shots}/${width}-card.png` });
  }
  // R3 P2-3: changed after the pass, the card asks which one to use; a click picks it and the card says so.
  withChoice = true;
  await page.setViewportSize({ width: 1440, height: 900 });
  // Let the receipt arrive while the reminder is still waiting to be placed in history.
  const historyUrl = /\/api\/monitor\/chats\/[0-9a-f-]{36}$/;
  const resumeHistory = Promise.withResolvers();
  await page.route(historyUrl, async route => {
    await resumeHistory.promise;
    await route.continue();
  }, {times:1});
  await Promise.all([page.waitForRequest(historyUrl),page.reload()]);
  const asking = page.locator(".mb-reminder.is-result").filter({ hasText: "验收后被改过" });
  await asking.waitFor();
  assert.match(await asking.innerText(), /打开 result\.json/);
  try {
    await asking.getByRole("button", { name: "用通过验收的那份", exact: true }).click();
    await asking.getByText("你选了：用通过验收的那份").waitFor();
  } finally { resumeHistory.resolve(); }
  await page.locator(".mb-transcript .mb-mine").first().waitFor();
  await asking.getByText("你选了：用通过验收的那份").waitFor();
  assert.deepEqual(picks, [{ revision: 1, use: "passed" }]);
  assert.equal(await asking.getByRole("button", { name: "用现在这份", exact: true }).count(), 0);
  if (shots) await page.screenshot({ path: `${shots}/1440-changed-picked.png` });
  // An actual file result survives opening, downloading, reading its reminder and switching chats.
  await page.unrouteAll();
  await page.setViewportSize({ width: 1055, height: 955 });
  await page.goto(url + "/#chat/main");
  await page.reload();
  await field.waitFor();
  const scope = { organizationId: "00000000-0000-4000-8000-000000000001", projectId: "00000000-0000-4000-8000-000000000101", userId: "fixture-super-admin" };
  const worker = { ...scope, userId: "worker" };
  const parent = await database.transaction(scope, ensureMainSession);
  const other = await database.transaction(scope, tx => createMainBotSession(tx, randomUUID()));
  const spec = handoverSpec("生成随机数据表", [{said:"另一件事", answer:"不相关的对话内容"}]);
  const child = randomUUID();
  const task = (await database.transaction(scope, tx => acceptTask(tx, {requestId:randomUUID(),title:"生成随机数据表",message:spec,sessionId:parent}, null))).task;
  const folder = join(workspaceRoot, task.id);
  mkdirSync(folder, {recursive:true});
  const name = "随机数据.csv", csv = "id,city\r\n1,杭州\r\n2,上海\r\n";
  const file = join(folder, name);
  await writeFile(file, csv);
  await generateTaskResultReminders(database, worker);
  await database.transaction(scope, async tx => {
    const keys = [scope.organizationId, scope.projectId, scope.userId, task.id];
    const brief = "要做什么：写一个随机数据表\n产物和位置：随机数据.csv\n怎么算做完：首行有 id、city 两列";
    await tx.query(`INSERT INTO monitor_task_plans (organization_id,project_id,user_id,task_id,task_revision,id,purpose,send_id,status,output)
      VALUES ($1,$2,$3,$4,1,$5,'assign',$6,'DONE',$7)`, [...keys,randomUUID(),randomUUID(),JSON.stringify({value:{plan:{brief}}})]);
    await tx.query(`INSERT INTO monitor_chats (organization_id,project_id,user_id,id,title,kind,task_id,owner_bot,parent_chat_id)
      VALUES ($1,$2,$3,$5,'生成随机数据表','sub',$4,'test',$6)`, [...keys,child,parent]);
    await tx.query(`INSERT INTO monitor_task_acceptance_criteria (organization_id,project_id,user_id,task_id,task_revision,checks,rework_budget,workspace_path)
      VALUES ($1,$2,$3,$4,1,$5::jsonb,1,$6)`, [...keys, JSON.stringify([{kind:"file_exists",path:name},{kind:"csv_header",path:name,columns:["id","city"]}]), folder]);
    await tx.query(`INSERT INTO monitor_task_acceptance_results (organization_id,project_id,user_id,task_id,id,task_revision,attempt,verdict,checks)
      VALUES ($1,$2,$3,$4,$5,1,1,'PASSED','[]')`, [...keys,randomUUID()]);
    await tx.query(`UPDATE monitor_tasks SET status='DONE',acceptance='PASSED',attempt=1,chat_id=$2,owner_kind='sub' WHERE id=$1`, [task.id,child]);
  });
  await generateTaskResultReminders(database, worker);
  const attachment = page.locator("article.file-message").filter({hasText:name});
  await attachment.waitFor({ timeout: 18_000 });
  assert.equal(await attachment.count(), 1);
  const description = page.locator(".mb-reply").filter({hasText:/CSV 文件已做好.*id、city/});
  assert.equal(await description.count(), 1);
  assert.equal(await description.locator(".chat-file").count(), 0);
  assert.equal(await description.getByRole("button", {name:"复制消息"}).count(), 1);
  assert.equal(await attachment.locator("details, [aria-label='复制消息']").count(), 0);
  const fileLabel = attachment.locator(".chat-file");
  assert.ok((await fileLabel.boundingBox()).height <= 42);
  assert.ok((await fileLabel.boundingBox()).width < 248);
  assert.equal(await attachment.locator("time + button.file-action").count(), 1);
  const resultId = await attachment.getAttribute("data-delivery");
  const toolbar = attachment.locator(".message-tools");
  const opacity = () => toolbar.evaluate(el => getComputedStyle(el).opacity);
  await page.mouse.move(5,5);
  assert.equal(await opacity(), "0");
  await fileLabel.hover();
  assert.equal(await opacity(), "1");
  const box = await fileLabel.boundingBox();
  await page.mouse.move(box.x + box.width + 180, box.y + 12);
  assert.equal(await opacity(), "0");
  const list = page.locator('[role="tabpanel"].file-panel');
  const panel = page.locator("dialog.fp-viewer");
  const opened = async () => {
    await panel.waitFor();
    await panel.evaluate(el=>Promise.all(el.getAnimations().map(a=>a.finished)));
    assert.ok(await panel.evaluate(el=>el.matches(":modal")));
    return panel.boundingBox();
  };
  const fileButton = name => panel.getByRole("button",{name,exact:true});
  const table = panel.locator("tbody");
  await page.getByRole("button", { name: "展开详情栏" }).click();
  const rail=page.locator(".mb-rail");
  const tabs=rail.getByRole("tab");
  const fileTab=rail.getByRole("tab",{name:"文件",exact:true});
  const geometry=()=>rail.evaluate(el=>{
    const chat=el.parentElement.querySelector(".mb-chat");
    return [el.offsetWidth,chat.offsetWidth,el.querySelector(".rail-title").offsetHeight];
  });
  assert.equal(await tabs.count(),4);
  assert.equal(await page.locator(".mb-chat-head").getByText("文件",{exact:true}).count(),0);
  // A previously running desktop service can still be serving the old API.
  const unavailable=/\/api\/monitor\/files(?:\/resolve\/versions)?\?/;
  await page.route(unavailable,route=>route.fulfill({
    status:404,json:{error:{code:"NOT_FOUND",message:"未找到资源"}}
  }));
  await fileTab.click();
  await list.getByText("暂时无法加载文件列表").waitFor();
  await fileLabel.click();
  await panel.getByRole("heading",{name,exact:true}).waitFor();
  await panel.getByText("暂时无法打开文件").waitFor();
  assert.match(await panel.innerText(),/请重启 MonitorBot/);
  assert.doesNotMatch(await panel.innerText(),/未找到资源/);
  await opened();
  if(shots)await page.screenshot({path:join(shots,"files-unavailable.png")});
  await page.unroute(unavailable);
  await fileButton("重新打开").click();
  await table.waitFor();
  await fileButton("关闭预览").click();
  await list.getByRole("button",{name:"重试"}).click();
  await list.locator(".fp-item").first().waitFor();
  console.log("PASS: file name survives unavailable service, list and preview retry after recovery");
  await page.keyboard.press("Control+k");
  await page.getByLabel("搜索工作台").fill(name);
  await page.locator(".finder-results button").filter({hasText:"文件 · "}).filter({hasText:name}).first().click();
  await opened();
  await table.getByText("杭州").waitFor();
  await fileButton("关闭预览").click();
  console.log("PASS: workspace search opens the matched CSV in the original viewer");
  const checkFilters = async () => {
    const filters = list.locator(".fp-filters");
    assert.equal(await list.locator("input[type=file]").count(),0);
    assert.doesNotMatch(await list.innerText(),/打开本机文件/);
    assert.equal(await filters.getByRole("combobox").count(),2);
    const view = await list.getByLabel("文件视图").boundingBox();
    const source = await list.getByLabel("文件来源").boundingBox();
    assert.equal(view.y,source.y);
    assert.ok(view.height>=36 && view.height===source.height);
    assert.ok(Math.abs(view.width-source.width)<1 && source.x>view.x+view.width);
    assert.ok(await filters.evaluate(el=>el.scrollWidth<=el.clientWidth));
  };
  for(const width of [1440,1201,1160,960,761,1055]){
    const height=width===1201?859:955;
    await page.setViewportSize({width,height});
    await tabs.first().click();
    const expected=await geometry();
    await tabs.nth(1).click();
    assert.deepEqual(await geometry(),expected);
    await tabs.nth(1).press("ArrowRight");
    const review = rail.getByRole("tab", { name: /^审核/ });
    assert.equal(await review.getAttribute("aria-selected"), "true");
    await rail.getByRole("tabpanel", { name: "审核" }).waitFor();
    assert(await page.locator("#chat-feed").isVisible());
    await review.press("ArrowRight");
    assert.equal(await fileTab.getAttribute("aria-selected"),"true");
    assert.deepEqual(await geometry(),expected);
    await list.locator(".fp-item").first().waitFor();
    await checkFilters();
    assert.ok(await list.evaluate(el=>el.scrollWidth<=el.clientWidth));
    if(shots)await rail.screenshot({path:join(shots,"files-list-"+width+".png")});
    await list.locator(".fp-item").first().click();
    await table.waitFor();
    const frame=await opened();
    assert.equal(frame.x,0);
    assert.ok(frame.width>=width*.79 && frame.width>expected[0]*2 && frame.height===height);
    assert.deepEqual(await geometry(),expected);
    if(shots&&[1440,761].includes(width))await page.screenshot({path:join(shots,"files-"+width+".png")});
    await fileButton("全屏查看").click();
    assert.equal((await panel.boundingBox()).width,width);
    await fileButton("退出全屏").click();
    assert.equal((await panel.boundingBox()).width,frame.width);
    await page.mouse.click(width-5,200);
    await panel.waitFor({state:"hidden"});
    await page.waitForFunction(()=>document.activeElement?.matches(".fp-item"));
    await fileTab.press("ArrowRight");
    assert.equal(await tabs.first().getAttribute("aria-selected"),"true");
  }
  const separator=rail.getByRole("separator",{name:"调整详情栏宽度"});
  const startWidth=(await geometry())[0];
  await separator.press("ArrowLeft");
  const resized=await geometry();
  assert.equal(resized[0],startWidth+24);
  await fileTab.click();
  assert.deepEqual(await geometry(),resized);
  await rail.getByRole("button",{name:"搜索文件"}).click();
  await rail.getByRole("searchbox",{name:"搜索文件"}).fill("随机");
  await list.locator(".fp-item").first().waitFor();
  await list.locator(".fp-item").first().click();
  await table.waitFor();
  await fileButton("关闭预览").click();
  assert.equal(await rail.getByRole("searchbox",{name:"搜索文件"}).inputValue(),"随机");
  await rail.getByRole("searchbox",{name:"搜索文件"}).press("Escape");
  await tabs.nth(1).click();
  assert.deepEqual(await geometry(),resized);
  await separator.press("Home");
  await tabs.first().click();
  await page.getByRole("button",{name:"收起详情栏"}).click();
  await fileLabel.click();
  await table.waitFor();
  assert.equal((await geometry())[0],0);
  await page.keyboard.press("Escape");
  await panel.waitFor({state:"hidden"});
  await page.getByRole("button",{name:"展开详情栏"}).click();
  assert.equal((await geometry())[0],startWidth);
  assert.equal(await tabs.first().getAttribute("aria-selected"),"true");
  console.log("PASS: shared rail, independent left-side viewer, fullscreen, backdrop dismissal, focus and search recovery");
  await description.getByRole("button", { name: "引用消息" }).focus();
  await page.keyboard.press("Tab");
  assert.ok(await fileLabel.evaluate(b => b.matches(":focus-visible")));
  await page.keyboard.press("Enter");
  await table.waitFor();
  assert.match(await table.innerText(),/杭州/);
  await panel.getByRole("searchbox",{name:"搜索表格"}).fill("上海");
  assert.doesNotMatch(await table.innerText(),/杭州/);
  await fileButton("整理文件").click();
  await page.keyboard.press("Escape");
  assert.equal(await panel.getByLabel("显示名",{exact:true}).count(),0);
  await fileButton("整理文件").click();
  await panel.getByLabel("显示名",{exact:true}).fill("门店");
  await fileButton("保存").click();
  await panel.locator(".fp-detail").getByText("门店.csv",{exact:true}).waitFor();
  await fileButton("收藏文件").click();
  await fileButton("取消收藏").waitFor();
  await fileButton("整理文件").click();
  await fileButton("归档").click();
  await panel.getByRole("status").filter({hasText:"已归档"}).waitFor();
  await fileButton("撤回").click();
  await panel.getByRole("status").filter({hasText:"已归档"}).waitFor({state:"hidden"});
  await fileButton("关闭预览").click();
  await page.waitForFunction(()=>document.activeElement?.matches(".chat-file"));
  await fileTab.click();
  await list.getByLabel("文件视图").selectOption("starred");
  await list.getByLabel("文件来源").selectOption("mine");
  await list.getByText("没有匹配的文件").waitFor();
  await list.getByRole("button",{name:"查看最近文件"}).click();
  assert.equal(await list.getByLabel("文件来源").inputValue(),"");
  assert.equal(await list.getByLabel("文件视图").inputValue(),"recent");
  await list.getByLabel("文件视图").selectOption("starred");
  await list.getByLabel("文件来源").selectOption("delivery");
  await list.locator(".fp-item").filter({hasText:"门店.csv"}).waitFor();
  if(shots)await rail.screenshot({path:join(shots,"files-filtered.png")});
  await list.locator(".fp-item").filter({hasText:"门店.csv"}).click();
  await table.waitFor();
  const dl = page.waitForEvent("download");
  await fileButton("下载原件").click();
  const original = await dl;
  assert.equal(original.suggestedFilename(), name);
  assert.equal(await readFile(await original.path(),"utf8"),csv);
  await page.keyboard.press("Escape");
  await panel.waitFor({state:"hidden"});
  await page.waitForFunction(()=>document.activeElement?.matches(".fp-item"));
  assert.equal(await list.getByLabel("文件视图").inputValue(),"starred");
  assert.equal(await list.getByLabel("文件来源").inputValue(),"delivery");
  await fileLabel.focus();
  await page.keyboard.press("Tab");
  assert.ok(await attachment.locator(".file-action").evaluate(b => b.matches(":focus-visible")));
  assert.equal(await opacity(), "1");
  await fileLabel.hover();
  await attachment.getByRole("button", { name:"引用消息" }).click();
  assert.ok((await page.locator(".reply-strip").innerText()).includes("文件：" + name));
  await page.reload();
  await page.locator(".reply-strip").waitFor();
  await attachment.waitFor();
  const sendQuote = async () => {
    await field.fill("文件有什么？");
    await page.locator(".mb-compose button[type=submit]:enabled").waitFor();
    const sent = page.waitForResponse(r => r.url()===url+"/api/monitor/chats/messages" && r.request().method()==="POST");
    await field.press("Enter");
    const response = await sent;
    assert.equal(response.status(),200);
    assert.deepEqual(response.request().postDataJSON().replyTo.file,{deliveryId:resultId,index:0});
    return response;
  };
  const sent = await sendQuote();
  const preview = page.locator("#chat-feed .mb-reply pre");
  await preview.waitFor();
  assert.equal(await preview.textContent(), csv.trim().replaceAll("\r\n","\n"));
  const {requestId,replyTo} = sent.request().postDataJSON();
  const [turn] = (await pool.query("SELECT answer, native_run FROM monitor_chat_turns WHERE request_id=$1",[requestId])).rows;
  assert.match(turn.answer,/2 行数据、2 列/);
  assert.doesNotMatch(turn.answer,/杭州|上海/);
  assert.equal(turn.native_run,null);
  const fileTasks=async()=> (await pool.query(`SELECT t.id,t.title,t.status,t.native_run AS run,v.spec,
      (SELECT count(*)::int FROM jobs j WHERE j.payload->>'taskId'=t.id::text) AS jobs
    FROM monitor_tasks t JOIN monitor_task_revisions v ON t.id=v.task_id AND t.revision=v.revision
      JOIN monitor_chat_turns c ON c.id::text=t.native_run->>'mainTurn' AND c.chat_id=t.parent_chat_id
    WHERE t.parent_chat_id=$1 AND c.routing->>'action'='file' ORDER BY c.seq`,[parent])).rows;
  const [read]=await fileTasks();
  assert.equal(read.title,"查看 "+name);
  assert.equal(read.status,"DONE");
  assert.equal(read.jobs,0);
  assert.notEqual(read.id,task.id);
  assert.equal(read.run.steps[0].target,name);
  assert.doesNotMatch(JSON.stringify(read),/杭州|上海|delivery-test-/);
  await database.transaction(scope,async tx=>{
    await tx.query("SAVEPOINT legacy_file");
    const id=randomUUID();
    await tx.query(`INSERT INTO monitor_chat_turns
      (organization_id,project_id,user_id,chat_id,id,request_id,request_digest,message,status,answer,reply_to,routing)
      SELECT organization_id,project_id,user_id,chat_id,$2,$3,request_digest,message,status,answer,reply_to,routing-'fileFailed'
      FROM monitor_chat_turns WHERE request_id=$1`,[requestId,id,randomUUID()]);
    await backfillMainQueries(tx);
    await backfillMainQueries(tx);
    assert.deepEqual((await tx.query("SELECT title,status FROM monitor_tasks WHERE native_run->>'mainTurn'=$1",[id])).rows,
      [{title:read.title,status:"DONE"}]);
    await tx.query("ROLLBACK TO SAVEPOINT legacy_file");
  });
  assert.deepEqual(await fileTasks(),[read]);
  const post = async (chatId, quote) => (await page.request.post(sent.url(), {
    headers:{origin:url,"x-csrf-token":sent.request().headers()["x-csrf-token"]},
    data:{requestId:randomUUID(),chatId,message:"文件有什么？",replyTo:quote},
  })).status();
  assert.equal(await post(other,replyTo),404);
  assert.equal(await post(parent,{...replyTo,text:"文件：另一个.csv"}),404);
  assert.equal(await post(parent,{...replyTo,file:{deliveryId:resultId,index:1}}),404);
  assert.equal(await post(parent,{...replyTo,file:{deliveryId:resultId,index:-1}}),400);
  assert.equal(await page.locator(".mb-reminder.is-result").filter({hasText:"生成随机数据表"}).count(), 0);
  const lookup = tx => deliveryFile(tx, resultId, 0);
  assert.equal((await database.transaction(scope, lookup)).path, name);
  assert.equal(await database.transaction({ ...scope, userId: "another-member" }, lookup), undefined);
  const home = page.url();
  await fileLabel.click();
  await table.waitFor();
  await fileButton("关闭预览").click();
  assert.equal(page.url(), home);
  await panel.waitFor({state:"hidden"});
  await fileLabel.hover();
  assert.equal(await opacity(), "1");
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    attachment.getByRole("button", { name:"下载",exact:true }).click()
  ]);
  assert.equal(download.suggestedFilename(), name);
  assert.equal(await readFile(await download.path(),"utf8"), csv);
  await page.mouse.move(5,5);
  assert.equal(await opacity(), "0");
  assert.equal(page.url(), home);
  await page.goto(url+"/#chat/"+child);
  const handoff = page.locator(".mb-mine .handoff");
  await handoff.waitFor();
  assert.match(await handoff.innerText(), /写一个随机数据表/);
  assert.doesNotMatch(await page.locator("#chat-feed").textContent(), /另一件事|不相关的对话内容|之前的对话/);
  await handoff.locator("summary").click();
  assert.match(await handoff.innerText(), /首行有 id、city 两列/);
  await handoff.getByRole("button", {name:"主会话"}).click();
  await attachment.waitFor();
  console.log("PASS: scoped handoff, expandable acceptance and link to original conversation");
  await page.goto(url+"/#chat/"+other);
  await attachment.waitFor({state:"detached"});
  await page.goto(home);
  await attachment.waitFor();
  await page.reload();
  await attachment.waitFor();
  assert.equal(await attachment.count(), 1);
  assert.equal(await preview.textContent(),csv.trim().replaceAll("\r\n","\n"));
  console.log("PASS: keyboard and mouse file tools, scoped quote through draft reload, real CSV preview without a model");
  await page.emulateMedia({colorScheme:"dark",reducedMotion:"reduce"});
  await page.setViewportSize({width:760,height:800});
  await fileLabel.click();
  await table.waitFor();
  assert.equal((await opened()).width,760);
  assert.equal(await panel.evaluate(el=>getComputedStyle(el).animationName),"none");
  assert.equal(await fileButton("全屏查看").isVisible(),false);
  await page.keyboard.press("Escape");
  await panel.waitFor({state:"hidden"});
  await page.setViewportSize({ width:360,height:800 });
  await attachment.getByRole("button", {name:"下载"}).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 360);
  await field.fill("这是未发送的草稿");
  // Only an attachment with missing content offers to reselect a local original.
  await pool.query(`INSERT INTO monitor_chat_turns
    (organization_id,project_id,user_id,chat_id,id,request_id,request_digest,message,status,answer,native_run)
    SELECT organization_id,project_id,user_id,chat_id,$2,$3,request_digest,'旧附件',status,'已收到',$4
    FROM monitor_chat_turns WHERE request_id=$1`,[requestId,randomUUID(),randomUUID(),
      JSON.stringify({filename:"旧附件.csv",since:Date.now(),steps:[]})]);
  await page.getByRole("button",{name:"查看详情",exact:true}).click();
  const details=page.getByRole("dialog",{name:"详情",exact:true});
  const mobileWidth=(await details.boundingBox()).width;
  await details.getByRole("tab",{name:"文件",exact:true}).click();
  assert.equal(await list.evaluate(el=>!!el.closest("dialog:modal")),true);
  assert.equal((await details.boundingBox()).width,mobileWidth);
  assert.equal(await details.getByRole("tab").count(),4);
  await checkFilters();
  await list.getByLabel("文件来源").selectOption("mine");
  const missing=list.locator(".fp-item").filter({hasText:"旧附件.csv"});
  await missing.waitFor();
  if(shots)await details.screenshot({path:join(shots,"files-filter-mobile.png")});
  const reselect = async file => {
    await missing.click();
    const [chooser] = await Promise.all([page.waitForEvent("filechooser"),fileButton("重新选择").click()]);
    await chooser.setFiles(file);
  };
  await reselect({ name:"note.html",mimeType:"text/html",buffer:Buffer.from("<script>window.bad=true</script>") });
  await panel.locator("pre").waitFor();
  assert.equal(await page.evaluate(()=>window.bad),undefined);
  assert.equal((await pool.query("SELECT count(*) FROM monitor_chat_files")).rows[0].count,"0");
  assert.equal((await opened()).width,360);
  await fileButton("关闭预览").click();
  assert.ok(await details.isVisible());
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 768"><defs><linearGradient id="sky"><stop stop-color="#8535aa"/><stop offset="100%" stop-color="#fa9353"/></linearGradient></defs><rect width="1024" height="768" fill="url(#sky)"/></svg>';
  const pictureName="random-image.svg";
  const chooseImage=async (text,name=pictureName)=>{
    await reselect({name,mimeType:"image/svg+xml",buffer:Buffer.from(text)});
    await panel.getByRole("heading",{name,exact:true}).waitFor();
  };
  await chooseImage(svg);
  const img=panel.getByRole("img",{name:pictureName});
  await img.waitFor();
  // Wait for the fit after the original-size scrollbars disappear (360px minus both 16px insets).
  const fit=328;
  await page.waitForFunction(w=>document.querySelector(".fp-canvas img")?.offsetWidth===w,fit);
  assert.equal(await img.evaluate(el=>el.naturalWidth),1024);
  if(shots)await page.screenshot({path:join(shots,"files-svg-mobile.png")});
  await fileButton("放大图片").click();
  await page.waitForFunction(w=>document.querySelector(".fp-canvas img")?.offsetWidth>w,fit);
  await fileButton("原始大小").click();
  await page.waitForFunction(()=>document.querySelector(".fp-canvas img")?.offsetWidth===1024);
  await fileButton("适应窗口").click();
  await page.waitForFunction(w=>document.querySelector(".fp-canvas img")?.offsetWidth===w,fit);
  await fileButton("源码").click();
  assert.equal(await panel.locator("pre").innerText(),svg);
  await fileButton("预览").click();
  await img.waitFor();
  await fileButton("关闭预览").click();
  for(const invalid of ['<script>window.bad=true</script>', '<image href="/not-requested.png"/>',
      '<path onload="window.bad=true" />', '<rect fill="url(https://example.invalid/paint)"/>']){
    await chooseImage(svg.replace('</svg>',invalid+'</svg>'),"很长的文件名称".repeat(10)+".svg");
    await panel.locator("pre").waitFor();
    assert.equal(await panel.locator("img").count(),0);
    assert.equal(await panel.evaluate(el=>el.scrollWidth<=el.clientWidth),true);
    assert.equal(await page.evaluate(()=>window.bad),undefined);
    await fileButton("关闭预览").click();
  }
  console.log("PASS: isolated SVG drawing, mobile fit, zoom, source view, long title, active or external content stays text");
  await reselect({ name:"note.csv",mimeType:"text/csv",buffer:Buffer.from("id,note,金额,日期,备注\n00001,杭州,63,12/01,测试\n00002,上海,13,12/02,测试") });
  await table.waitFor();
  assert.match(await table.innerText(),/00001/);
  assert.ok(await panel.locator(".fp-grid").evaluate(el=>el.scrollWidth>el.clientWidth));
  assert.deepEqual(await panel.locator("tr:first-child > :nth-child(4)").evaluateAll(cells=>cells.map(cell=>getComputedStyle(cell).textAlign)),["right","right"]);
  assert.equal(await panel.evaluate(el=>el.scrollWidth<=el.clientWidth),true);
  await fileButton("加入对话文件").click();
  await fileButton("下载原件").waitFor();
  const copy=(await pool.query("SELECT id FROM monitor_chat_files")).rows[0];
  assert.equal(await page.evaluate(async path=>(await fetch(path)).status,"/api/monitor/file-versions/a-"+copy.id+"/content?chat="+other),404);
  await page.keyboard.press("Escape");
  await panel.waitFor({state:"hidden"});
  assert.ok(await details.isVisible());
  await details.getByRole("button",{name:"关闭",exact:true}).click();
  assert.equal(await field.inputValue(),"这是未发送的草稿");
  await field.fill("");
  await fileLabel.click();
  await table.waitFor();
  assert.equal((await opened()).width,360);
  assert.equal(await panel.evaluate(el=>el.scrollWidth<=el.clientWidth),true);
  if(shots)await page.screenshot({path:join(shots,"files-mobile.png")});
  await fileButton("查看原消息").click();
  await page.locator(".fp-located").waitFor();
  console.log("PASS: modal and keyboard viewer, safe temporary content, retained copy, original download, labels, draft and message focus");
  await writeFile(file, "changed after acceptance");
  const fileUrl = "/api/monitor/deliveries/" + resultId + "/files/0";
  assert.equal(await page.evaluate(async path => (await fetch(path)).status, fileUrl), 404);
  await unlink(file);
  await symlink(join(workspaceRoot, "private.txt"), file);
  await writeFile(join(workspaceRoot, "private.txt"), "private");
  await fileLabel.hover();
  await attachment.getByRole("button", { name:"引用消息" }).click();
  const denied = (await (await sendQuote()).json()).messages.at(-1);
  assert.match(denied.content,/已更改、移走或不可用/);
  assert.equal(denied.filePreview,undefined);
  await database.transaction(scope,backfillMainQueries);
  assert.deepEqual((await fileTasks()).map(t=>[t.status,t.jobs]),[["DONE",0],["FAILED",0]]);
  await fileLabel.hover();
  await attachment.getByRole("button", { name:"下载" }).click();
  await attachment.getByRole("alert").waitFor();
  assert.equal(page.url(), home);
  console.log("PASS: persisted CSV, original bytes, no redirect, isolated members, blocked replacement and symlink");
  assert.deepEqual(errors, []);
  console.log("PASS: result card stays in the time line after two messages, never pinned under the newest message, renamed task title, 1440/760/360; a result changed after its pass asks which one to use");
} finally {
  await browser?.close();
  await app?.close();
  await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
  await database.close();
  await rm(workspaceRoot, {recursive:true, force:true});
}
