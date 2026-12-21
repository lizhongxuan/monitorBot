// Local browser regression. Uses the compiled workbench and an isolated PostgreSQL schema.
import { openBotSettings } from "./chat-navigation.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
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
const schema = "workbench_" + randomUUID().replaceAll("-", "");
const pool = new Pool({ connectionString: databaseUrl, options: "-c search_path=" + schema });
const database = new MonitorDatabase(pool);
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
  const page = await browser.newPage({ viewport: { width: 1320, height: 850 } });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(6500);
  const by = name => page.getByRole("button", { name, exact: true }).first();
  const click = name => by(name).click();
  const text = () => page.locator("body").innerText();
  const login = async role => {
    await page.locator("select").first().selectOption(role);
    await click("进入本地演示");
    await page.getByLabel("账号菜单").waitFor();
  };
  const settled = async () => {
    await page.locator('main button[aria-label="刷新数据"]:enabled, .mb-workspace:visible').first().waitFor();
  };
  const visit = async name => {
    await click(name);
    await settled();
  };
  const modal = page.getByRole("dialog");
  const fill = (name,value) => modal.locator('[name="'+name+'"]').fill(value);
  const fits = async width => {
    const size = await page.evaluate(()=>document.documentElement.scrollWidth);
    assert.equal(size,width,page.url());
    assert.doesNotMatch(await text(),/fixture|unknown|sourceEvents|latestSourceEventAt|DATA_SOURCE|隔离验证环境|监控工作台/);
  };
  const deepLink = await page.request.get(url+"/workspace");
  assert.equal(deepLink.status(),200);
  assert.match(deepLink.headers()["content-type"],/text\/html/);
  assert.equal((await page.request.get(url+"/assets/missing.js")).status(),404);
  page.on("response",response=>{
    if (response.status()>=500 && response.status()!==503) errors.push(new URL(response.url()).pathname);
  });
  await page.goto(url);
  await login("fixture-super-admin");
  await page.locator(".mb-welcome").waitFor();
  const panels = page.locator(".mb-side:visible, .mb-rail:visible");
  assert.equal(await panels.count(), 0);
  await click("展开会话栏");
  await click("展开详情栏");
  await page.reload();
  await page.locator(".mb-welcome").waitFor();
  assert.equal(await panels.count(), 2, "Both explicit sidebar choices survive reload");
  const checkSidebars = async width => {
    const header = page.locator(".mb-chat > header");
    assert.equal(await header.locator("h1").count(),0);
    // One main Bot: no picker, new-chat, history or guide entries.
    assert.equal(await page.locator(".native-picker,.new-thread,.nav-guide,.mb-history-row").count(),0);
      assert.equal(await header.locator(".bot-pill,.head-pending").count(),0);
    const toggle = header.locator(".rail-toggle");
    const box = await toggle.boundingBox();
    const column = await page.locator(".mb-chat").boundingBox();
    assert(box.x + box.width >= column.x + column.width - 24, "Detail toggle must stay at the chat's right edge at " + width);
    const rail = page.locator(".mb-workspace > .mb-rail");
    if (width > 760) {
      assert(await rail.isVisible());
      await click("收起详情栏");
      assert(!await rail.isVisible());
      if (process.env.MONITOR_VISUAL_CHECK && [1112].includes(width))
        await page.screenshot({path:process.env.MONITOR_VISUAL_CHECK+"/"+width+"-folded.png"});
      await click("展开详情栏");
      assert(await rail.isVisible());
    } else {
      await click("查看详情");
      await page.getByRole("dialog",{name:"详情"}).getByRole("tab", { name: /^任务，运行中/ }).waitFor();
      await page.keyboard.press("Escape");
    }
    if (width >= 1160) {
      await click("收起会话栏");
      await click("展开会话栏");
    } else {
      await click("查看会话");
    }
    const side = width >= 1160 ? page.locator(".mb-workspace > .mb-side") : page.getByRole("dialog",{name:"会话"});
    await side.getByRole("button",{name:"主会话 · moni"}).waitFor();
    assert.equal(await side.getByText(/^(会话记录|Bot 设置)$/).count(), 0);
    assert.equal(await side.locator(".mb-session-tools").count(), 0);
    assert.ok(await side.locator(".mb-session-nav").evaluate(nav =>
      nav.querySelector(".mb-session-scroll").clientHeight === nav.clientHeight));
    assert.equal((await side.boundingBox()).x,0);
    assert.equal(await side.getByRole("button",{name:/^(新对话|历史对话|查看任务记录|长任务|使用指南|工具|置顶.*)$/}).count(),0);
    if (process.env.MONITOR_VISUAL_CHECK && [1112,375].includes(width))
      await page.screenshot({path:process.env.MONITOR_VISUAL_CHECK+"/"+width+"-sessions.png"});
    if (width < 1160) await page.keyboard.press("Escape");
  };
  const settings = await openBotSettings(page);
  assert.doesNotMatch(await settings.innerText(),/发送方式|按 Enter 发送|对话指南|退出登录后重置/);
  await click("Bot 对话");
  const field=page.getByLabel("给 moni 发消息");
  await field.fill("保存未发草稿");
  await field.press("Shift+Enter");
  assert.equal(await field.inputValue(),"保存未发草稿\n");
  await page.keyboard.press("Control+k");
  await page.getByLabel("搜索工作台").fill("监控列表");
  await page.getByLabel("搜索工作台").press("Enter");
  await click("搜索与筛选监控");
  await page.getByLabel("搜索监控").waitFor();
  await click("清除监控筛选");
  await click("添加监控");
  await field.waitFor();
  assert.equal(await field.inputValue(),"保存未发草稿\n");
  await field.fill("");
  await visit("监控");
  await click("添加监控");
  await field.waitFor();
  await page.waitForFunction(()=>document.querySelector(".mb-compose textarea")?.value==="帮我关注");
  await field.fill("保存未发草稿\n");
  // The user guide is gone from the header and the account menu.
  assert.equal(await page.getByRole("button",{name:"使用指南"}).count(),0);
  await click("Bot 对话");
  assert.equal(await field.inputValue(),"保存未发草稿\n");
  const session = await (await page.request.get(url+"/api/monitor/session")).json();
  const invalid = async (endpoint,data) => {
    const result = await page.request.post(url+"/api/monitor/"+endpoint,{
      headers:{"x-csrf-token":session.csrfToken},data:{requestId:randomUUID(),...data}
    });
    assert.equal(result.status(),400);
  };
  const requestData = {title:"检查版本",description:"检查测试",objectType:"版本",scope:"本周"};
  await invalid("requests",{...requestData,title:" ",timeWindow:{from:"2026-12-01",to:"2026-12-10"}});
  await invalid("requests",{...requestData,timeWindow:{from:"2026-12-10",to:"2026-12-01"}});
  await invalid("capabilities",{name:" ",sourceType:"api"});
  for(const width of [1320,1112,768,713,375,320]) {
    await page.setViewportSize({width,height:720});
    for(const tab of ["Bot 对话","监控","监控需求","按问题查看","能力目录","系统健康","通知回执","操作记录","异常"]) {
      await visit(tab);
      assert.equal(await page.locator('nav[aria-label="主导航"] [aria-current]').count(),1);
      assert.equal(await page.locator(".section-nav [aria-current]").count(),tab==="Bot 对话" || tab==="异常"?0:1);
      if(tab==="异常"){
        const only = page.getByRole("checkbox",{name:"只看未查看"});
        assert(!await only.isChecked());
        await only.check();
        await settled();
        assert.equal(new URL(page.url()).hash,"#desk/todo");
        await only.uncheck();
        await settled();
        assert.equal(new URL(page.url()).hash,"#desk/events");
        assert.equal(await page.locator(".desk-list .section-nav").count(),0);
      }
      if (tab==="Bot 对话") {
        await checkSidebars(width);
        assert(!/待处理|持续监控/.test(await page.locator(".mb-chat > header").innerText()));
      }
      await fits(width);
      if (process.env.MONITOR_VISUAL_CHECK && [1320,1112].includes(width)) {
        await page.screenshot({path:process.env.MONITOR_VISUAL_CHECK+"/"+width+"-"+tab+".png",animations:"disabled"});
      }
      assert.equal(await page.locator(".page-heading").count(),0);
      if(tab==="能力目录"){
        const skill = page.locator("details.source-details").filter({hasText:"技能详情"}).first();
        const summary = skill.locator(":scope > summary");
        await summary.press("Enter");
        const body = skill.locator(":scope > .source-body");
        await body.waitFor();
        assert.ok(await body.evaluate(el => el.scrollWidth <= el.clientWidth && getComputedStyle(el).borderRadius === "8px"));
        await fits(width);
        await summary.press("Space");
        await body.waitFor({state:"hidden"});
        await click("搜索与筛选能力");
        await click("筛选条件");
        await fits(width);
        await click("收起筛选");
        await page.getByLabel("搜索能力").press("Escape");
        assert.equal(await page.locator(".monitor-search").count(),0);
      }
    }
  }
  await page.goBack();
  await page.locator(".desk-list input[type=checkbox]:checked").waitFor();
  await page.reload();
  await page.locator(".desk-list input[type=checkbox]:checked").waitFor();
  await visit("监控");
  await page.route("**/api/monitor/session",route=>route.fulfill({status:503,body:""}),{times:1});
  await visit("刷新数据");
  await page.getByText(/仍显示上次结果/).waitFor();
  await visit("刷新数据");
  await visit("监控需求");
  assert.equal(await by("新建需求").count(),0);
  await visit("Bot 对话");
  await field.fill("请帮我添加一个监控需求");
  await click("发送");
  await page.getByText(/想监控什么/).waitFor();
  assert.equal((await pool.query("SELECT count(*) FROM monitor_requests")).rows[0].count,"0");
  const description="名称：发版检查；对象：候选版本；范围：本周发版；缺少测试时提醒我";
  await field.fill(description);
  const ids = [];
  // Lose the response after the database commit. A retry must reuse the chat turn.
  await page.route("**/api/monitor/chats/messages",async route=>{
    ids.push(route.request().postDataJSON().requestId);
    if (ids.length===1) {
      const response=await route.fetch();
      assert.equal(response.status(),200);
      return route.fulfill({status:503,body:""});
    }
    return route.continue();
  });
  await click("发送");
  await page.locator("#chat-feed .chat-feedback [role=alert]").waitFor();
  // The unacknowledged turn owns the original text. A new draft must survive its retry.
  const pendingTurn = page.locator(".mb-mine[role=status]");
  assert.ok((await pendingTurn.innerText()).includes(description));
  assert.equal(await field.inputValue(),"");
  await field.fill("下一条草稿");
  await click("重试原消息");
  await by("查看监控详情").waitFor();
  assert.equal(await pendingTurn.count(),0);
  assert.equal(await field.inputValue(),"下一条草稿");
  await field.fill("");
  if(process.env.MONITOR_VISUAL_CHECK) await page.screenshot({path:process.env.MONITOR_VISUAL_CHECK+"/request-chat.png"});
  const reply=page.locator(".mb-reply").filter({has:by("查看监控详情")});
  assert.equal(await reply.locator(".mb-refs button").count(),1);
  assert.doesNotMatch(await reply.innerText(),/监控缺口|发版检查|能力目录/);
  await by("查看监控详情").press("Enter");
  await page.getByRole("heading",{name:"发版检查"}).waitFor();
  assert.match(new URL(page.url()).hash,/^#monitors\/requests\/[a-f0-9-]{36}$/);
  await page.locator(".request-row .request-condition").getByText(/监控还没开始/).waitFor();
  await page.reload();
  await by("复检").waitFor();
  assert.equal(await by("发起试跑").count(),0);
  assert.equal(ids.length,2);
  assert.equal(ids[0],ids[1]);
  assert.equal(await page.locator(".request-row").count(),1);
  assert.equal(await by("新建需求").count(),0);
  assert.equal((await pool.query("SELECT count(*) FROM jobs WHERE kind='request.trial'")).rows[0].count,"0");
  if(process.env.MONITOR_VISUAL_CHECK) await page.screenshot({path:process.env.MONITOR_VISUAL_CHECK+"/request-inbox.png"});
  await visit("全部需求");
  await click("搜索与筛选需求");
  await page.getByLabel("需求状态").selectOption({label:"待补条件"});
  await page.getByLabel("搜索需求").fill("不存在的需求");
  await page.getByText("没有匹配的需求").waitFor();
  await click("清除需求筛选");
  assert.equal(await page.locator(".records-foot").count(),0);
  await click("补充说明");
  await page.locator(".conversation-message").first().waitFor();
  await click("收起对话");
  await click("发起试跑");
  await page.locator(".request-row").getByText("试跑中",{exact:true}).waitFor();
  assert.equal(await by("发起试跑").count(),0);
  const trial = (await pool.query("SELECT id,aggregate_id,operation_id FROM jobs WHERE kind='request.trial'")).rows[0];
  const concurrent = await page.request.post(url+"/api/monitor/requests/"+trial.aggregate_id+"/trials",{
    headers:{"x-csrf-token":session.csrfToken},data:{requestId:randomUUID()}
  });
  assert.equal(concurrent.status(),409);
  await pool.query("UPDATE jobs SET status='FAILED' WHERE id=$1",[trial.id]);
  await pool.query("UPDATE operations SET status='FAILED' WHERE id=$1",[trial.operation_id]);
  await page.reload();
  await click("重新试跑");
  await page.locator(".request-row").getByText("试跑中",{exact:true}).waitFor();
  assert.equal((await pool.query("SELECT count(*) FROM jobs WHERE kind='request.trial'")).rows[0].count,"2");
  // One outstanding gap and eight historical entries exercise sorting, paging,
  // related requests and mutations without changing any user-owned records.
  const extra=randomUUID();
  await pool.query(`INSERT INTO monitor_requests(id,organization_id,project_id,submitted_by,title,description,object_type,status)
    SELECT $1,organization_id,project_id,submitted_by,'查发货进度','每周核对一次','订单','GAPS'
    FROM monitor_requests WHERE id=$2`,[extra,trial.aggregate_id]);
  await pool.query(`INSERT INTO gaps(id,organization_id,project_id,gap_key,kind,title,reason,recommendation,related_request_ids,status,created_by)
    SELECT gen_random_uuid(),organization_id,project_id,'fixture-'||n,'DATA','缺少发货记录 '||n,'还没有发货单','请连接订单来源',
      ARRAY[id],CASE WHEN n=1 THEN 'OPEN' ELSE 'RESOLVED' END,submitted_by
    FROM monitor_requests CROSS JOIN generate_series(1,9) n WHERE id=$1`,[extra]);
  const gaps=()=>page.getByRole("button",{name:/^按问题查看/}).click();
  await gaps();
  await page.locator(".gap-row").nth(7).waitFor();
  assert.match(await page.locator(".gap-row").first().innerText(),/待补充/);
  await click("下一页");
  assert.equal(await page.locator(".gap-row").count(),2);
  await page.getByText("原始原因",{exact:true}).first().click();
  await page.locator(".gap-row details[open]").getByText("还没有发货单",{exact:true}).waitFor();
  await click("上一页");
  await click("搜索与筛选问题");
  await page.getByLabel("搜索问题").fill("查发货进度");
  await page.getByLabel("问题状态").selectOption("OPEN");
  assert.equal(await page.locator(".gap-row").count(),1);
  if(process.env.MONITOR_VISUAL_CHECK) await page.screenshot({path:process.env.MONITOR_VISUAL_CHECK+"/gap-open.png"});
  await page.getByRole("link",{name:"查看数据来源"}).click();
  await page.waitForURL(/#settings\/mine\/sources/);
  await page.goBack();
  await page.locator(".gap-row").first().getByRole("button",{name:"查看需求"}).click();
  await page.getByRole("heading",{name:"查发货进度"}).waitFor();
  await page.locator(".request-condition").getByText("还没有发货单").waitFor();
  assert.equal(await page.locator(".request-row").count(),1);
  await click("复检");
  await page.locator(".request-condition").getByText(/正在复检/).waitFor();
  await page.locator(".operation-banner").waitFor();
  assert.equal((await pool.query("SELECT count(*) FROM jobs WHERE kind='gap.recheck'")).rows[0].count,"1");
  await visit("监控需求");
  assert.equal(await page.locator(".operation-banner").count(),0);
  await click("搜索与筛选需求");
  await page.getByLabel("搜索需求").fill("发货");
  await click("补充说明");
  await page.getByLabel("补充答复").fill("只要本周发货的订单");
  await click("提交答复并复检");
  await page.locator(".request-row").getByText("试跑中",{exact:true}).waitFor();
  assert.equal((await pool.query("SELECT count(*) FROM jobs WHERE aggregate_id=$1 AND kind='request.trial'",[extra])).rows[0].count,"1");
  await visit("能力目录");
  await click("登记能力");
  await modal.locator('[name="sourceType"]').selectOption("skill");
  await modal.locator('[name="skillContent"]').waitFor();
  await modal.locator('[name="sourceType"]').selectOption("tool");
  assert.equal(await modal.locator('[name="skillContent"]').count(),0);
  await modal.locator('[name="sourceType"]').selectOption("sample");
  await modal.locator('[name="sourceType"]').selectOption("api");
  for (const [name,value] of Object.entries({name:"读取测试记录",objectType:"候选版本",domain:"测试",scope:"本周",tags:"新登记"})) await fill(name,value);
  await click("保存能力");
  await modal.waitFor({state:"hidden"});
  await page.getByText("读取测试记录",{exact:true}).waitFor();
  await click("搜索与筛选能力");
  await page.getByLabel("搜索能力").fill("新登记");
  await page.getByLabel("能力状态").selectOption("AVAILABLE");
  await page.locator(".capability-row").getByText("接入详情").click();
  await page.getByText("更新时效",{exact:true}).waitFor();
  await click("清除能力筛选");
  await click("搜索与筛选能力");
  await click("筛选条件");
  await page.locator(".capability-filters").getByLabel("标签").fill("不存在的标签");
  await visit("筛选");
  await page.getByText("没有匹配的能力").waitFor();
  await visit("清除");
  await page.getByText("读取测试记录",{exact:true}).waitFor();
  await page.locator(".capability-filters").getByLabel("业务域").fill("测试");
  await page.locator(".capability-filters").getByLabel("对象类型").fill("候选版本");
  await visit("筛选");
  assert.equal(await page.locator(".capability-row").count(),1);
  await visit("监控列表");
  await visit("能力目录");
  assert.ok(await page.locator(".capability-row").count()>1);
  await click("模拟采集");
  await modal.waitFor();
  await fill("userId","demo-order");
  await click("创建模拟采集器");
  await modal.waitFor({state:"hidden"});
  await click("模拟采集");
  await modal.waitFor();
  await page.keyboard.press("Escape");
  await page.getByLabel("账号菜单").click();
  await click("退出");
  await login("fixture-viewer");
  await settled();
  assert.equal(await by("Bot 对话").count(),0);
  await visit("系统健康");
  assert.equal(await by("操作记录").count(),0);
  assert.equal((await page.request.get(url+"/api/monitor/health/audit")).status(),403);
  await visit("监控");
  await visit("监控需求");
  assert.equal(await by("新建需求").count(),0);
  await visit("能力目录");
  assert.equal(await by("登记能力").count(),0);
  assert.equal(await by("模拟采集").count(),0);
  assert.deepEqual(errors,[]);
  console.log("PASS: all primary and secondary views at six widths, sessions, validation, retry identity, trial, filtering and viewer access");
} finally {
  await browser?.close();
  await app?.close();
  await pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
  await database.close();
}
