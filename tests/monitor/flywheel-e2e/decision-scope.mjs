// Isolated macOS profile, real OpenMausBot + model. OpenCode must ask for
// shell commands. Do not answer any cards on the user's behalf.
import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { withStack, until } from "./stack.mjs";
import { settle } from "./scenarios.mjs";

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
    message: "请用 Node.js 在任务目录里计算 1 到 20 的整数和，把结果写进 total.txt，文件里只留总数。用同一个 Node.js 脚本连续跑两次确认结果一致，只交付 total.txt。" });
  const { id } = request.body.task;
  const done = await settle(ctx, id, { timeout: 180_000 });
  const cards = await ctx.sql("SELECT action, state FROM monitor_confirmations WHERE task_id=$1", [id]);
  const audit = await ctx.sql("SELECT details->>'kind' AS kind, details->>'reason' AS reason FROM audit_log WHERE object_id=$1 AND action='task.permission.auto'", [id]);
  console.log({ cards, audit });
  assert.deepEqual(cards, []);
  // A file alone does not establish that the executor used the scoped command path.
  assert(audit.filter(r => r.kind === "test" && r.reason === "在任务沙箱内").length >= 2);
  assert.equal(done.status, "DONE");
  assert.equal(done.acceptance, "PASSED");
  assert.equal((await readFile(join(done.workspace_path, "total.txt"), "utf8")).trim(), "210");
  assert.deepEqual(ctx.pageErrors, []);
  console.log("PASS: local file delivered without prompting");
}, { reviewCommands: true });
