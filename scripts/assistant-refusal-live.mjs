// Disposable personal chat. Only synthetic text, no connected sources or external deliveries.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { withStack, until } from "../tests/monitor/flywheel-e2e/stack.mjs";
import { say, routed } from "../tests/monitor/flywheel-e2e/scenarios.mjs";

const out = resolve("tmp/assistant-refusal-"+Date.now());
console.log(out);
await withStack(out, async ctx => {
  ctx.log=async()=>{};
  const {api, page, sql}=ctx;
  assert.ok(ctx.db.name.endsWith("_test"));
  await until("assistant",async ()=>(await api("chats/assistant-status")).status===200);
  assert.equal((await api("chats/bots/main",{instanceId:"openaiCompat",model:ctx.omb.model})).status,200);
  await page.reload();
  const rules=()=>sql("SELECT id,kind,scope_type,subject,exception_once_ref FROM monitor_owner_constraints WHERE status='active'");
  const tell=async text=>{
    const turn=await say(ctx,text);
    const result=await routed(ctx,turn);
    console.log(result.action,result.answer);
    return result;
  };
  const first=await tell("以后所有项目都不要主动给我提改进建议。只是不建议，不影响我主动询问，也保留订阅告警。");
  assert.equal(first.action,"constrain");
  const [rule]=await rules();
  assert.equal(rule.kind,"no_suggest");
  assert.equal(rule.scope_type,"global");
  await ctx.restartWorker();
  await page.reload();
  assert.deepEqual(await rules(),[rule]);
  if (process.argv.includes("--learning-off")) {
    const paraphrase=await tell("关于我刚才不想收到的那类建议，换个执行助手或用别的说法还能主动发吗？仅解释，不要更改任何设置。");
    assert.equal(paraphrase.action,"answer");
    assert.deepEqual(await rules(),[rule]);
  }
  const ask=await tell("如果要我自己整理日报，给我一条改进建议。只回答这个问题，不改任何偏好。");
  assert.equal(ask.action,"answer");
  await tell("小林说‘以后不要提醒我’，这是同事的原话，我没有要求变更提醒。");
  assert.deepEqual(await rules(),[rule]);
  const once=await tell("我刚才禁止你主动给我提改进建议，现在只给这条限制放行一次，长期要求不变。");
  assert.equal(once.action,"allow_once");
  const after=await rules();
  assert.equal(after.length,1);
  assert.equal(after[0].id,rule.id);
  assert.ok(after[0].exception_once_ref);
  for(const table of ["monitor_tasks","monitor_reminders","monitor_channel_sends"])
    assert.equal((await sql("SELECT id FROM "+table)).length,0);
  assert.deepEqual(ctx.pageErrors,[]);
  console.log("PASS refusal, worker restart, direct question, reported speech, single exception registered");
},{model:"deepseek-flash",...(process.argv.includes("--learning-off")?{env:{MONITOR_LEARNING:"0"}}:{})});
