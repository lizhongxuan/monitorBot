// Synthetic personal profile, real worker, main Bot and browser. No approvals.
import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { withStack, until } from "./stack.mjs";
import { say, settle, routed } from "./scenarios.mjs";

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
  const card = page.locator(`#chat-feed .task-confirm[data-confirm="` + id + `"][data-question="task"]`);
  await card.waitFor();
  await page.setViewportSize({ width: 931, height: 758 });
  const before = await pending();
  assert(before?.action.card?.choices?.length >= 2);
  console.log("Proposed", before.action.card);
  const buttons = card.locator("[data-option]");
  assert.deepEqual(await buttons.allTextContents(), before.action.card.choices);
  await card.screenshot({ path: join(out, "shots/initial.png") });
  await card.getByRole("button", { name: "其他回答", exact: true }).click();
  const draft = card.getByLabel("你的回答");
  await draft.fill("还在考虑");
  const turn = await say(ctx, "刚才收货清单的提问卡看不懂，请在这张卡上改成更简短的问题，把红苹果放在青苹果前面，补一句每种的颜色。只整理原卡，不要替我选择、修改任务或重新派活。");
  const route = await routed(ctx, turn);
  console.log(route.action, route.answer);
  assert.equal(route.action, "task_card_edit");
  await until("main Bot updates the same question", async () =>
    (await ctx.sql("SELECT 1 FROM audit_log WHERE action='task.question.edited' AND object_id=$1", [id])).length,
  { timeout: 100_000, every: 1000 });
  const updated = await pending();
  console.log("Updated", updated.action.card);
  assert.equal(updated.id, before.id);
  assert.equal(updated.action.title, before.action.title);
  assert.equal(updated.revision, before.revision);
  assert.equal(updated.expiresAt, before.expiresAt);
  const options = updated.action.card.choices;
  assert(options.length >= 2 && options[0].includes("红苹果"));
  assert.equal((await ctx.sql("SELECT count(*)::int AS n FROM monitor_tasks"))[0].n, 1);
  await until("new options", async () => (await buttons.allTextContents()).join() === options.join());
  assert.equal(await draft.inputValue(), "还在考虑");
  await card.getByRole("button", { name: "收起", exact:true }).click();
  await page.setViewportSize({ width: 360, height: 780 });
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await card.getByText("看原话", { exact: true }).click();
  assert((await card.innerText()).includes(before.action.title));
  assert(await card.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await card.screenshot({ path: join(out, "shots/original.png") });
  await page.reload();
  await card.waitFor();
  assert.deepEqual(await buttons.allTextContents(), options);
  await card.screenshot({ path: join(out, "shots/updated.png") });
  const index = options.findIndex(o => o.includes("红苹果"));
  assert(index >= 0);
  await buttons.nth(index).click();
  const [reply] = await until("one response", async () => {
    const rows = await ctx.sql("SELECT decision FROM monitor_confirmations WHERE id=$1 AND state='CONSUMED'", [updated.id]);
    return rows.length && rows;
  });
  assert.equal(reply.decision.behavior, "answer");
  assert.equal(reply.decision.message, options[index]);
  assert.deepEqual(ctx.pageErrors, []);
  const done = await settle(ctx, id, { timeout: 150_000 });
  assert.equal(done.status, "DONE");
  assert.equal(done.acceptance, "PASSED");
  assert.equal(done.revision, t.revision + 1);
  assert.equal((await readFile(join(done.workspace_path, "清单.txt"), "utf8")).trim(), "红苹果");
  console.log("PASS: same card edited once, answer and file verified");
});
