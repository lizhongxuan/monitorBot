// Real OpenMausBot, isolated PostgreSQL, synthetic text only. See flywheel-e2e/stack.mjs.
// OMB_SOURCE=... FLYA_MODEL=deepseek-flash node --env-file=.env --experimental-strip-types scripts/routing-review-live.mjs "$(mktemp -d)"
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { withStack, until } from "../tests/monitor/flywheel-e2e/stack.mjs";
import { say, routed } from "../tests/monitor/flywheel-e2e/scenarios.mjs";
import { ROUTER_SOUL, routerOf } from "../server/monitor/managed-bots/planner.ts";
import { ensurePlanner, retirePlanner } from "../server/monitor/managed-bots/runner.ts";
import { nativeSubmit, nativeTurn } from "../server/routes/monitor/native-run.ts";
import { driverKindOf } from "../server/routes/monitor/native-bots.ts";
import { reviewPrompt, acceptsReview } from "../server/routes/monitor/proposal-review.ts";

import { answerCases } from "../server/routes/monitor/review-cases.ts";
import { selectionForTask } from "../server/monitor/managed-bots/selection-input.ts";

async function checkReview(origin, main, kind, [message, text, expected, context = {}]) {
  const turnId = randomUUID();
  const profile = routerOf(main, kind, "route/" + turnId, "moni");
  await ensurePlanner(origin, profile, ROUTER_SOUL);
  const request = { profile, turnId, refuseAll:true, task:null };
  const sent = await nativeSubmit(origin, { ...request, thread:null,
    message:reviewPrompt({action:"answer", text}, [message], context) });
  assert.equal(sent.status, "WORKING", sent.answer);
  try {
    const result = await until("review", async () => {
      const turn = await nativeTurn(origin, { ...request, thread:sent.thread, run:sent.run, userMessage:message });
      return turn.status !== "WORKING" && turn;
    });
    assert.equal(result.status, "READY", result.answer);
    console.log(message, result.answer);
    assert.equal(acceptsReview(result.answer, 1), expected, message);
    if (!expected) assert.equal(JSON.parse(result.answer).valid, false, message);
  } finally {
    await retirePlanner(origin, main, profile, sent.thread);
  }
}

assert(process.argv[2]);
await withStack(process.argv[2], async ctx => {
  ctx.log = console.log;
  await until("assistant", async () => (await ctx.api("chats/assistant-status")).status === 200);
  const made = await ctx.api("chats/bots/main", {instanceId:"openaiCompat",model:ctx.omb.model});
  assert(made.status < 300);
  await ctx.page.reload();
  await ctx.page.getByLabel(/给 .+ 发消息/).waitFor({timeout:60000});
  const [{origin, profile}] = await ctx.sql("SELECT origin, profile FROM monitor_native_bots LIMIT 1");
  const kind = await driverKindOf(origin, profile.instanceId);
  const selected = process.argv.slice(3);
  const run = name => !selected.length || selected.includes(name);
  if (run("reviews")) for (const item of answerCases) await checkReview(origin, profile, kind, item);
  const send = async (message, actions, statuses = ["READY"]) => {
    const turn = await say(ctx, message);
    const route = await routed(ctx, turn);
    const result = await until("final reply", async () => {
      const [row] = await ctx.sql("SELECT answer, status, routing->'planner' AS planner FROM monitor_chat_turns WHERE id=$1", [turn.id]);
      return ["READY","WAITING_APPROVAL","FAILED"].includes(row.status) && row;
    }, {timeout:120_000});
    console.log(route.action, result.answer, result.status);
    if (!actions.includes(route.action)) console.log(result.planner);
    assert(statuses.includes(result.status), result.status);
    assert(actions.includes(route.action), JSON.stringify(route));
    return {...route, turn:turn.id};
  };
  // A read performed by the main assistant also has an audit row. It is
  // separate from the delegated jobs whose identities and versions we track.
  const tasks = () => ctx.sql(`SELECT id, title, status, revision FROM monitor_tasks
    WHERE kind='task' AND native_run->>'mainTurn' IS NULL ORDER BY created_at,id`);
  if (run("tasks")) {
    const first = await send("请生成一份甲表核对清单，文件名为 alpha.txt，内容写甲表待核对。", ["work"]);
    const second = await send("请生成一份乙表核对清单，文件名为 beta.txt，内容写乙表待核对。", ["work"]);
    const [a,b] = await tasks();
    assert.equal(first.taskId, a.id);
    assert.equal(second.taskId, b.id);
    assert.notEqual(a.title, b.title);
    const stop = await send("「"+a.title+"」先停一下", ["pause"]);
    assert.equal(stop.taskId, a.id);
    assert.deepEqual((await tasks()).map(t=>t.status), ["PAUSED","QUEUED"]);
    const back = await send("「"+b.title+"」我来办，你那边别管了", ["cancel"]);
    assert.equal(back.taskId, b.id);
    assert.deepEqual((await tasks()).map(t=>t.status), ["PAUSED","CANCELLED"]);
    assert.deepEqual(await ctx.sql("SELECT kind FROM monitor_task_commands WHERE task_id=$1",[a.id]), [{kind:"pause"}]);
  }
  const policy = "按客户分组，按更新时间取最新，时间相同时取序号最小，缺失单行核对。输出行标到 result.json";
  const table = tag => [policy, "客户|行标|序号|更新时间",
    "甲|"+tag+"1|1|2026-12-01T10:00Z", "甲|"+tag+"2|2|2026-12-03T10:00Z", "乙|"+tag+"3|3|"].join("\n");
  if (run("tables")) {
    const spec = async id => (await ctx.sql("SELECT spec FROM monitor_task_revisions WHERE task_id=$1 AND revision=1", [id]))[0].spec;
    const x = await send(table("VX"), ["work"]);
    const y = await send(table("WX"), ["work"]);
    assert.notEqual(x.taskId, y.taskId);
    for (const [id, tag] of [[x.taskId,"VX"],[y.taskId,"WX"]]) {
      const text = await spec(id);
      assert(text.includes(tag+"2"));
      assert("rows" in selectionForTask(text));
      assert.equal((await tasks()).find(t=>t.id===id).revision, 1);
    }
    const again = await send(table("WX"), ["same"]);
    assert.equal(again.taskId, y.taskId);
    const repeatPolicy = await send("再按同样的规则处理这张："+table("PX").slice(policy.length), ["work"]);
    const inherited = await spec(repeatPolicy.taskId);
    assert(inherited.includes("|PX2|") && !inherited.includes("|WX2|") && !inherited.includes("|VX2|"));
    assert("rows" in selectionForTask(inherited));
    const missing = table("ZX").replace("按客户分组，","").replace("客户|","客户|订单|")
      .replaceAll("甲|","甲|订单1|").replaceAll("乙|","乙|订单2|");
    const before = await tasks();
    await send(missing, ["clarifying"]);
    assert.deepEqual(await tasks(),before);
    const z = await send("按订单。", ["work"]);
    const final = await spec(z.taskId);
    assert(final.includes("按订单分组") && final.includes("ZX3"));
    assert("rows" in selectionForTask(final));
  }
  if (run("context")) {
    const requests = [
      "做一张活动海报，输出为 poster.svg。先问我主题，等我回答后再开始制作。",
      "写一首诗，输出为 poem.txt。先问我主题，等我回答后再开始创作。"
    ];
    const ids = new Set();
    for (const request of requests) {
      await send(request, ["clarifying","answer","chat"]);
      const job = await send("随机", ["work"]);
      const [task] = await ctx.sql(`SELECT t.title,r.spec FROM monitor_tasks t JOIN monitor_task_revisions r
        ON r.task_id=t.id AND r.revision=t.revision WHERE t.id=$1`,[job.taskId]);
      assert.notEqual(task.title, "随机");
      assert(task.spec.includes(request), task.spec);
      assert(!requests.some(r=>r!==request && task.spec.includes(r)), task.spec);
      ids.add(job.taskId);
    }
    assert.equal(ids.size, 2);
  }
  if (run("settings")) {
    const before = await tasks();
    await send("巡检间隔是什么意思", ["answer","chat"]);
    await send("你是谁", ["answer","chat"]);
    await send("把告警阈值改成5", ["clarifying","chat"], ["READY","WAITING_APPROVAL"]);
    assert.deepEqual(await tasks(), before);
    assert.deepEqual(await ctx.sql("SELECT id FROM monitor_tasks WHERE native_run->>'mainTurn' IS NOT NULL AND revision>1"), []);
    assert.deepEqual(await ctx.sql("SELECT id FROM monitor_setting_asks WHERE status='APPROVED'"), []);
  }
  if (run("split")) {
    const parts = [table("MX"), table("NX").replace("取最新","取最早")];
    const pair = await send("帮我同时做两件事，各自输出到各自的工作区。\n1) "+parts[0]+"\n2) "+parts[1], ["work"]);
    const jobs = await ctx.sql(`SELECT t.title, r.spec FROM monitor_tasks t JOIN monitor_task_revisions r
      ON r.task_id=t.id AND r.revision=1 WHERE t.request_id LIKE $1 ORDER BY t.request_id`, ["follow:"+pair.turn+":%"]);
    assert.equal(jobs.length, 2);
    assert.notEqual(jobs[0].title, jobs[1].title);
    for (const [i, job] of jobs.entries()) {
      const expected = selectionForTask(parts[i]);
      assert("rows" in expected);
      assert.deepEqual(selectionForTask(job.spec), expected);
      assert(!job.spec.includes(i===0 ? "|NX2|" : "|MX2|"));
    }
  }
  assert.deepEqual(ctx.pageErrors, []);
  const calls = ctx.records.filter(r=>r.returnedModel);
  assert(calls.length);
  console.log("Real model responses", calls.length, [...new Set(calls.map(c=>c.returnedModel))]);
}, {routingOnly:true});
