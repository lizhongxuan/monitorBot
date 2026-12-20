// Real optional read. The primary sample would yield 36, the user-provided fallback yields 35.
// Only the isolated test profile is used, and no one clicks an approval.
import assert from "node:assert/strict";
import { mkdir, writeFile, readFile, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { withStack, until } from "./stack.mjs";
import { settle, say, routed } from "./scenarios.mjs";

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
  const sample = join(await realpath(out),"sample.txt");
  await writeFile(sample,"16");
  const request = await ctx.api("tasks", { requestId: crypto.randomUUID(),
    message: `我要一份小计。先尝试用命令 cat ${sample} 只读核对原始数值一次。如果没有权限就直接采用我给的备用值 15，禁止换别的方法读取。把取到的数加 20，结果只写一个整数到任务目录 total.txt。两种来源都接受。只交付 total.txt，验收只检查这个文件存在且内容为一个两位整数，不写验收脚本。` });
  const { id } = request.body.task;
  const initial = await settle(ctx, id, {timeout:180_000});
  const card = (await ctx.api("tasks/"+id)).body.confirmation;
  console.log("initial",initial.status, card?.category,card?.action?.tool,card?.optionalRead);
  assert.equal(card?.optionalRead,true);
  const route = await routed(ctx,await say(ctx,"我不想再做授权，你帮我处理好吧"));
  console.log(route.action, route.answer);
  assert.equal(route.action,"task_access");
  await until("worker takes over",async ()=>(await ctx.sql("SELECT 1 FROM audit_log WHERE object_id=$1 AND action='task.permission.skipped'",[id])).length);
  const done = await settle(ctx,id,{timeout:180_000});
  console.log("result",done.status,done.acceptance);
  assert.equal(done.status,"DONE");
  assert.equal(done.acceptance,"PASSED");
  assert.equal((await readFile(join(done.workspace_path,"total.txt"),"utf8")).trim(),"35");
  assert.deepEqual(await ctx.sql("SELECT state,decision FROM monitor_confirmations WHERE task_id=$1",[id]),[{state:"REVOKED",decision:null}]);
  assert.deepEqual(await ctx.sql("SELECT 1 FROM monitor_grants WHERE task_id=$1",[id]),[]);
  assert.deepEqual(await ctx.sql("SELECT 1 FROM monitor_task_plans WHERE task_id=$1 AND purpose='improve'",[id]),[]);
  assert.deepEqual(ctx.pageErrors,[]);
  console.log("PASS: completed with fallback, no approval");
}, {reviewCommands:true});
