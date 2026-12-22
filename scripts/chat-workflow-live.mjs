// Synthetic monitor in a disposable database. No login, public search, notification or live user data.
import { resolve } from "node:path";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { withStack, until } from "../tests/monitor/flywheel-e2e/stack.mjs";
import { say } from "../tests/monitor/flywheel-e2e/scenarios.mjs";
import { watchingSql } from "../server/monitor/tasks.ts";

const out = resolve("tmp","chat-workflow-"+Date.now());
console.log(out);
await withStack(out, async ctx => {
  const {api,page,sql}=ctx;
  ctx.log=async()=>{};
  assert.ok(ctx.db.name.endsWith("_test"));
  await until("session",async()=>(await api("chats/assistant-status")).status===200);
  assert.equal((await api("chats/bots/main",{instanceId:"openaiCompat",model:ctx.omb.model})).status,200);
  // Include actual business-tool and review time. The final bubble must have
  // replaced the live stream in the product UI before this timer can stop.
  await page.addInitScript(()=>{
    document.addEventListener("click",e=>{
      if(e.target.closest("button")?.innerText.trim()==="发送") window.sentAt=performance.now();
    },true);
  });
  async function visibleMs(reply) {
    await reply.waitFor({state:"visible",timeout:90000});
    const elapsed=await page.evaluate(()=>Math.round(performance.now()-window.sentAt));
    assert.ok(Number.isFinite(elapsed));
    return elapsed;
  }
  let original;
  for (const [text,at] of [["每天早上9点帮我看最新的个人智能体新闻，发到这里。","09:00"],
      ["改成早上八点。","08:00"],["改成早上七点吧。","07:00"]]) {
    await page.reload();
    await page.getByLabel(/给 .+ 发消息/).waitFor();
    assert.equal(await page.locator(".mb-workspace:visible").count(),1);
    assert.equal(await page.locator(".omb-shell").count(),0);
    const sent=page.waitForRequest(r=>r.url().endsWith("/chats/messages"));
    const turn=await say(ctx,text);
    const body=(await sent).postDataJSON();
    const ms=await visibleMs(page.locator('[data-message-id="'+turn.id+'-reply"]'));
    const done=await until("review and execution",async()=>{
      const [result]=await sql(`SELECT status,routing->>'action' AS action FROM monitor_chat_turns
        WHERE id=$1 AND routing->>'state'='done' AND status IN ('READY','WAITING_APPROVAL','FAILED')`,[turn.id]);
      return result;
    },{timeout:90000});
    assert.equal(done.status,"READY");
    console.log("visible",at,ms,"ms");
    const replay=await api("chats/messages",body);
    assert.equal(replay.status,200);
    assert.equal((await sql("SELECT id FROM monitor_chat_turns WHERE request_id=$1",[body.requestId])).length,1);
    const rows=await sql(`SELECT id, ${watchingSql("t")} AS watching, watch_state->'brief'->>'at' AS at,
      watch_state->>'nextAt' AS next_at, (SELECT count(*)::int FROM jobs j WHERE j.kind='task.watch'
        AND j.aggregate_id=t.id AND j.status IN ('QUEUED','RUNNING')) AS active
      FROM monitor_tasks t WHERE kind='monitor'`);
    console.log(done.action,rows,await sql("SELECT tool,outcome FROM monitor_tool_calls ORDER BY at"));
    if(rows.length!==1) {
      console.log("schedule mismatch",await sql(`SELECT kind,status FROM monitor_tasks`),
        await sql(`SELECT routing->>'action' AS action, routing->>'inspections' AS inspections, left(answer,160) AS reply FROM monitor_chat_turns WHERE id=$1`,[turn.id]));
    }
    assert.equal(rows.length,1);
    const [task]=rows;
    original??=task.id;
    assert.equal(task.id,original);
    assert.equal(task.at,at);
    assert.equal(task.watching,true);
    assert.equal(new Intl.DateTimeFormat("en-GB", {
      hour:"2-digit",minute:"2-digit",timeZone:"Asia/Shanghai",
    }).format(new Date(task.next_at)),at);
    assert.equal(task.active,1);
  }
  await page.reload();
  await page.getByLabel(/给 .+ 发消息/).waitFor();
  const query=await say(ctx,"请用 monitor_status 查一下刚才那项监控的实际安排，告诉我每天几点，不做任何修改。");
  const reply=page.locator('[data-message-id="'+query.id+'-reply"]');
  console.log("visible query",await visibleMs(reply),"ms");
  const [status]=await sql(`SELECT status,routing->>'transport' AS transport,native_run->'context' AS usage,
    native_run->'steps' @? '$[*] ? (@.tool == "monitor_status")' AS checked
    FROM monitor_chat_turns WHERE id=$1`,[query.id]);
  console.log("query",status);
  assert.equal(status.status,"READY");
  assert.equal(status.transport,"native");
  assert.equal(status.checked,true);
  await reply.getByText("工具记录",{exact:true}).click({timeout:5000});
  assert.match(await reply.innerText(),/成功/);
  assert.equal((await sql("SELECT id FROM monitor_tasks")).length,1);
  if(status.usage) {
    await page.getByRole("button",{name:"对话工具"}).click();
    await page.getByText(/上下文已用/).waitFor({timeout:4000});
    await page.keyboard.press("Escape");
  }
  assert.deepEqual(ctx.pageErrors,[]);
},{
  traceChoices:true,
  ombResources: process.env.OMB_SOURCE && existsSync(resolve(process.env.OMB_SOURCE,"browser-engine")) ? process.env.OMB_SOURCE : undefined,
  model:process.env.FLYA_MODEL??"deepseek-flash"});
