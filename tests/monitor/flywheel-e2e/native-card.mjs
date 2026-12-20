// Synthetic personal profile, real worker, main Bot and browser. No approvals.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { withStack, until } from "./stack.mjs";
import { Pool } from "pg";
import { MonitorDatabase } from "../../../server/monitor/store/index.ts";
import { armNativeCard } from "../../../server/monitor/managed-bots/runner.ts";
import { requestGrant } from "../../../server/monitor/authorization.ts";
import { say, routed, settle } from "./scenarios.mjs";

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
  const request = await ctx.api("tasks", { requestId: crypto.randomUUID(),
    message: "做一份只有一行的收货清单，保存为清单.txt。我还没决定这一行放「青苹果」还是「红苹果」，必须先问我选哪一种，等我选完再写，不要替我选。" });
  const id = request.body.task.id;
  const t = await settle(ctx, id, { timeout: 120_000 });
  assert.equal(t.status, "NEEDS_CONFIRM");
  const pending = async () => (await ctx.api("tasks/" + id)).body.confirmation;
  // Seed an executor's native free-text question in the isolated cluster.
  // The main planner, scoped DB queue, refresh loop and browser are real.
  const [scope] = await ctx.sql(`SELECT organization_id AS "organizationId",project_id AS "projectId",user_id AS "userId"
    FROM monitor_tasks WHERE id=$1`, [id]);
  const db = new MonitorDatabase(new Pool({ connectionString: ctx.db.appUrl }));
  const original = { kind: "question", turnId: "example-turn", id: crypto.randomUUID(), options: [],
    title: "清单只写一行，放青苹果还是红苹果？", detail: "这次只能选一种。" };
  const before = await pending();
  try {
    await db.transaction(scope, async tx => {
      await tx.query("UPDATE monitor_tasks SET native_run=jsonb_set(native_run,'{pending}',$1::jsonb) WHERE id=$2",
        [JSON.stringify(original), id]);
      await tx.query("UPDATE monitor_confirmations SET action_digest=$1 WHERE id=$2", [original.id, before.id]);
    });
    await page.reload();
    await page.setViewportSize({ width: 390, height: 844 });
    const card = page.locator(`#chat-feed .task-confirm[data-confirm="${id}"][data-question="native"]`);
    const draft = card.getByLabel("自己写回答");
    await draft.fill("先保留这份草稿");
    await db.transaction(scope, async tx => {
      await armNativeCard(tx, id, before.id);
      await armNativeCard(tx, id, before.id);
    });
    const updated = await until("ready-to-use choices from the main Bot", async () => {
      const c = await pending();
      if (c.presentation?.choices) return c;
      const [job] = await ctx.sql("SELECT status FROM jobs WHERE kind='task.card' AND aggregate_id=$1", [id]);
      if (job?.status === "DONE") return (await pending());
      return false;
    }, { timeout: 110_000, every: 1000 });
    assert(updated.presentation?.choices?.length === 2, "expected two suggestions");
    assert.equal(updated.id, before.id);
    assert.equal(updated.expiresAt, before.expiresAt);
    assert.deepEqual(updated.action, original);
    const options = card.locator("[data-option]");
    await options.first().waitFor({timeout: 25_000});
    assert.deepEqual(await options.allTextContents(), updated.presentation.choices);
    assert.match((await options.allTextContents()).join(""), /青苹果/);
    assert.match((await options.allTextContents()).join(""), /红苹果/);
    assert.equal(await draft.inputValue(), "先保留这份草稿");
    assert(await draft.evaluate(el => el === document.activeElement));
    assert(await card.evaluate(el => el.scrollWidth <= el.clientWidth));
    await card.screenshot({ path: join(out, "shots/native.png") });
    await page.reload();
    await options.first().waitFor();
    assert.deepEqual(await options.allTextContents(), updated.presentation.choices);
    assert.deepEqual(await ctx.sql("SELECT state,decision FROM monitor_confirmations WHERE id=$1", [before.id]),
      [{state:"PENDING", decision:null}]);
    assert.equal((await ctx.sql("SELECT 1 FROM jobs WHERE kind='task.card' AND aggregate_id=$1", [id])).length, 1);
    // A second card has immutable scope and controls. Ask for a clearer
    // explanation of that card only, not a task revision or an approval.
    const permission = await db.transaction(scope, tx => requestGrant(tx, { taskId: id, kind: "action",
      scope: { action: "query", sources: ["inventory"] }, expiresInMs: 600_000 }));
    await page.reload();
    const review = page.locator(`#chat-feed .task-confirm[data-confirm="${id}"].critical`);
    await review.waitFor();
    const current = async () => (await ctx.api("tasks/" + id)).body;
    const [question, approval] = (await current()).confirmations;
    assert.equal(approval.id, permission.id);
    const turn = await say(ctx, "请在收货清单这张查 inventory 的审核卡上补一句用途说明，写明是为了核对收货数量。只整理审核卡，不要动提问卡、修改任务或替我审批。");
    const route = await routed(ctx, turn);
    assert.equal(route.action, "task_card_edit");
    await review.locator(".card-purpose").waitFor();
    const after = await current();
    assert.equal(after.status, "NEEDS_CONFIRM");
    assert.equal(after.revision, t.revision);
    const [same, { presentation, ...unchanged }] = after.confirmations;
    assert.deepEqual(same, question);
    assert.deepEqual(unchanged, approval);
    assert.match(presentation.context, /收货数量/);
    assert((await review.innerText()).includes("inventory"));
    assert(await review.getByRole("button", { name: "同意本次" }).isEnabled());
    assert(await review.getByRole("button", { name: "拒绝", exact: true }).isEnabled());
    assert.deepEqual(await ctx.sql("SELECT state,decision FROM monitor_confirmations WHERE task_id=$1", [id]),
      [{state:"PENDING",decision:null},{state:"PENDING",decision:null}]);
    await review.screenshot({path:join(out, "shots/purpose.png")});
    console.log("PASS: only the intended approval note changed", presentation);
    console.log("PASS: native question improved once, draft, focus and decision preserved", updated.presentation);
  } finally { await db.close(); }
});
