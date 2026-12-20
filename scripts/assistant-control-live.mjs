// Two independent queued requests, a quote and a change of mind. The real
// planner handles intent while the execution worker stays off for this race.
import { randomUUID } from "node:crypto";
import { resolve, join } from "node:path";
import { writeFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { withStack, until } from "../tests/monitor/flywheel-e2e/stack.mjs";
import { say, routed } from "../tests/monitor/flywheel-e2e/scenarios.mjs";
import { policyVersion } from "../server/monitor/assistant-policy.ts";
const out = resolve("tmp/assistant-control-" + Date.now());
console.log(out);
await withStack(
  out,
  async (ctx) => {
    const { api, page, sql } = ctx;
    ctx.log = async () => {};
    const status = await until("main assistant", async () => {
      const r = await api("chats/assistant-status");
      return r.status === 200 && r.body;
    });
    if (!status.mainBot)
      assert.equal((await api("chats/bots/main", { instanceId: "openaiCompat", model: ctx.omb.model })).status, 200);
    const create = async (message) => {
      const r = await api("tasks", { requestId: randomUUID(), message });
      assert.ok(r.body.task);
      return r.body.task.id;
    };
    const a = await create("第一件，整理春季库存清单，输出库存汇总。");
    const b = await create("第二件，整理秋季展会报名表，输出报名名单。");
    const state = async () =>
      (
        await sql("select status from monitor_tasks where id=any($1::uuid[]) order by array_position($1::uuid[],id)", [
          [a, b],
        ])
      ).map((s) => s.status);
    const receipts = [];
    const check = async (turn, expected, action) => {
      const r = await routed(ctx, turn);
      const [record] = await sql(
        "select routing->>'policyVersion' version,reply_to is not null quoted from monitor_chat_turns where id=$1",
        [turn.id],
      );
      const statuses = await state();
      receipts.push({ action: r.action, answer: r.answer, quoted: record.quoted, statuses, version: record.version });
      console.log(r.action, r.answer, statuses);
      assert.equal(record.version, policyVersion);
      assert.deepEqual(statuses, expected);
      if (action) {
        assert.equal(r.action, action);
        assert.equal(r.taskId, b);
      }
    };
    try {
      await page.reload();
      await page.getByLabel(/给 .+ 发消息/).waitFor({ timeout: 60_000 });
      const requestId = randomUUID();
      const body = {
        requestId,
        message: "同事的这句话是什么意思？我只是问意思，两件事都先不要动。",
        replyTo: { author: "同事", text: "暂停第二件" },
      };
      const q = await api("chats/messages", body);
      assert.ok(q.status < 300);
      const [turn] = await sql("select id from monitor_chat_turns where request_id=$1", [requestId]);
      await check(turn, ["QUEUED", "QUEUED"]);
      assert.equal(receipts[0].quoted, true);
      await check(await say(ctx, "现在由我决定，暂停第二件，第一件保持不动。"), ["QUEUED", "PAUSED"], "pause");
      await check(await say(ctx, "改主意了，刚才暂停的那件继续。"), ["QUEUED", "QUEUED"], "resume");
      // Force the newer instruction to arrive before publication of the first plan.
      let release;
      const released = new Promise((resolve) => {
        release = resolve;
      });
      ctx.hold = { match: () => true, released };
      const p = await say(ctx, "先暂停第一件库存清单。");
      let correction;
      try {
        await until("plan held", () => ctx.hold.taken);
        correction = await say(ctx, "收回上一句，不要暂停库存，两个都照常继续。");
      } finally {
        release();
      }
      const early = await routed(ctx, p);
      await check(correction, ["QUEUED", "QUEUED"]);
      const commands = await sql(
        "select task_id=$1 AS is_second,kind from monitor_task_commands order by requested_at",
        [b],
      );
      assert.deepEqual(commands, [
        { is_second: true, kind: "pause" },
        { is_second: true, kind: "resume" },
      ]);
      assert.equal((await sql("select 1 from monitor_tasks")).length, 2);
      assert((await api("chats/messages", body)).status < 300);
      assert.equal((await sql("select 1 from monitor_chat_turns where request_id=$1", [requestId])).length, 1);
      assert.deepEqual(await state(), ["QUEUED", "QUEUED"]);
      assert(ctx.records.filter((x) => x.http === 200 && x.returnedModel && x.usage).length >= 4);
      await page.reload();
      await page.getByLabel(/给 .+ 发消息/).waitFor({ timeout: 30_000 });
      await page.screenshot({ path: join(out, "control.png") });
      console.log("PASS quote, pause, resume, in-flight correction, replay", early.action);
    } finally {
      await writeFile(join(out, "evidence.json"), JSON.stringify(receipts, null, 2));
    }
  },
  { routingOnly: true, model: "deepseek-flash" },
);
