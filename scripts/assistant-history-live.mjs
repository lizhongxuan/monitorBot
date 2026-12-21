// OMB_SOURCE=/path/to/OpenMausBot node --env-file=.env scripts/assistant-history-live.mjs
// A real lookup on an isolated stack. Delay dispatch until after the first reload
// so the assertion does not depend on how quickly the research Bot replies.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { withStack, until } from "../tests/monitor/flywheel-e2e/stack.mjs";
import { say, routed } from "../tests/monitor/flywheel-e2e/scenarios.mjs";

const out = resolve("tmp/assistant-history-" + Date.now());
console.log(out);
await withStack(out, async ctx => {
  const { api, sql, page } = ctx;
  ctx.log = () => {};
  await until("assistant", async () => (await api("chats/assistant-status")).status === 200);
  const main = await api("chats/bots/main", { instanceId: "openaiCompat", model: ctx.omb.model });
  assert.ok(main.status >= 200 && main.status < 300);
  await page.reload();
  await page.getByLabel(/给 .+ 发消息/).waitFor({ timeout: 60000 });
  const turn = await say(ctx, "请打开 https://example.com/ 核对当前网页标题，告诉我结果并附上来源。");
  const route = await routed(ctx, turn);
  assert.equal(route.action, "lookup");
  const read = async () => (await sql(`SELECT routing->'lookupAck' AS ack, answer,
    routing->>'published' AS published, routing->>'lookupFailed' AS failed FROM monitor_chat_turns WHERE id=$1`, [turn.id]))[0];
  const { ack } = await read();
  assert.ok(ack?.text && ack.id && ack.at);
  const feed = page.locator("#chat-feed");
  const line = feed.locator(`.mb-reply[data-message-id="${ack.id}"]`);
  await line.waitFor();
  const text = await line.innerText();
  assert.ok(text.trim());
  await page.reload();
  await line.waitFor();
  assert.equal(await feed.locator(".mb-reply").count(), 1);
  await page.screenshot({ path: out + "/started.png" });
  await ctx.restartWorker();
  const final = await until("answer published", async () => {
    const row = await read();
    return row.published === "true" && row;
  }, { timeout: 180000, every: 500 });
  assert.deepEqual(final.ack, ack);
  const [task]=await sql(`SELECT t.thread_id, t.native_run->>'request' AS request FROM monitor_tasks t
    JOIN monitor_chat_turns c ON t.id=(c.routing->>'taskId')::uuid WHERE c.id=$1`,[turn.id]);
  assert.ok(task?.thread_id && task.request);
  const origin=ctx.omb.origin;
  const response=await fetch(origin+"/api/threads/"+task.thread_id+"/messages?limit=100",{headers:{Origin:origin}});
  const {messages}=await response.json();
  const tools=messages.filter(m=>m.requestMessageId===task.request && m.kind==="activity" && m.tool);
  console.log("Lookup receipts", tools.map(m=>[m.tool.name,m.tool.ok]));
  assert.ok(tools.some(m=>m.tool.name==="browser_agent_browser_open" && m.tool.ok &&
    JSON.parse(m.tool.input).url==="https://example.com/"));
  if (final.failed === "true") {
    await page.reload();
    await line.waitFor();
    await page.screenshot({ path: out + "/failed.png" });
    assert.fail(final.answer.slice(0, 180));
  }
  const reply = feed.locator(`[data-message-id="${turn.id}-reply"]`);
  for (const reload of [false, true]) {
    if (reload) await page.reload();
    await reply.waitFor();
    const sources=await reply.locator("a[href]").evaluateAll(links=>links.map(link=>link.href));
    assert.ok(sources.includes("https://example.com/"), "the reply must include a working source link");
    assert.ok(sources.every(href=>!decodeURI(href).includes("；")), "punctuation must stay outside the URL");
    assert.equal(await line.innerText(), text);
    assert.deepEqual(await feed.locator("[data-message-id]").evaluateAll(rows => rows.map(e => e.dataset.messageId)),
      [turn.id, ack.id, turn.id + "-reply"]);
    assert.equal(await feed.locator(".lookup-running").count(), 0);
  }
  await page.screenshot({ path: out + "/finished.png" });
  assert.deepEqual(ctx.pageErrors, []);
  assert.match(final.answer, /Example Domain/i);
  console.log("PASS", ctx.omb.model, "lookup acknowledgement retained through delivery and reload");
}, { routingOnly: true, model: "deepseek-flash",
  ombResources: process.env.OMB_RESOURCES_PATH || "/Applications/OpenMausBot.app/Contents/Resources" });
