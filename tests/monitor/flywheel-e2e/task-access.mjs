// Real browser, planner and reviewer. An isolated pending read, no approval or external data.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { withStack, until } from "./stack.mjs";
import { Pool } from "pg";
import { MonitorDatabase } from "../../../server/monitor/store/index.ts";
import { requestDigest } from "../../../server/monitor/request-digest.ts";
import { requestConfirmation, cardContentDigest } from "../../../server/monitor/authorization.ts";
import { say, routed } from "./scenarios.mjs";

assert(process.argv[2], "Supply a private test output directory");
const out = resolve(process.argv[2]);
await mkdir(join(out, "shots"), { recursive: true });
await withStack(out, async ctx => {
  ctx.log = console.log;
  const { page } = ctx;
  const status = await until("assistant status", async () => {
    const r = await ctx.api("chats/assistant-status");
    return r.status === 200 && r.body;
  });
  if (!status.mainBot) {
    const made = await ctx.api("chats/bots/main", { instanceId: "openaiCompat", model: ctx.omb.model });
    assert.equal(made.status, 200);
  }
  await page.reload();
  await page.getByLabel(/给 .+ 发消息/).waitFor({ timeout: 60_000 });
  const request = await ctx.api("tasks", { requestId: crypto.randomUUID(), message: "帮我核对测试仓库 release 分支最近的更新。" });
  const { id, revision } = request.body.task;
  const [scope] = await ctx.sql(`SELECT organization_id AS "organizationId",project_id AS "projectId",user_id AS "userId"
    FROM monitor_tasks WHERE id=$1`, [id]);
  const db = new MonitorDatabase(new Pool({ connectionString: ctx.db.appUrl }));
  const pending = { kind: "permission", turnId: "example", id: crypto.randomUUID(), canAllow: true,
    tool: "data_query", input: JSON.stringify({source:"test"}) };
  try {
    await db.transaction(scope, async tx => {
      await tx.query("UPDATE monitor_tasks SET status='NEEDS_CONFIRM',native_run=$1 WHERE id=$2",
        [{ since: Date.now(), steps: [], pending }, id]);
      await requestConfirmation(tx, { taskId:id, revision, action:"tool.permission", actionDigest:pending.id,
        targetDigest:requestDigest([id,pending.id]), contentDigest:cardContentDigest(pending), ttlMs:600_000 });
    });
    await page.reload();
    const card = page.locator(`#chat-feed .task-confirm[data-confirm="${id}"]`);
    await card.waitFor();
    await card.getByText("查看详情", { exact: true }).click();
    await card.getByText("不想逐次确认").waitFor();
    for (const [words, enabled] of [["我不想再做授权，你帮我处理好吧", true], ["这件事恢复正常询问", false]]) {
      const route = await routed(ctx, await say(ctx, words));
      console.log(route.action, route.answer);
      assert.equal(route.action, "task_access");
      assert.equal(route.taskId, id);
      assert.deepEqual(await ctx.sql("SELECT existing_access_only FROM monitor_task_revisions WHERE task_id=$1 AND revision=$2",
        [id,revision]), [{existing_access_only:enabled}]);
      assert.deepEqual(await ctx.sql("SELECT state,decision FROM monitor_confirmations WHERE task_id=$1", [id]),
        [{state:"PENDING",decision:null}]);
      assert.deepEqual(await ctx.sql("SELECT 1 FROM monitor_grants WHERE task_id=$1", [id]), []);
    }
    assert.deepEqual(ctx.pageErrors, []);
    console.log("PASS: owner changed the task preference both ways without granting access");
  } finally { await db.close(); }
}, { routingOnly: true });
