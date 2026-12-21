// Disposable personal chat. Only synthetic text, no connected sources or external deliveries.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { withStack, until } from "../tests/monitor/flywheel-e2e/stack.mjs";
import { say, routed } from "../tests/monitor/flywheel-e2e/scenarios.mjs";

const out = resolve("tmp/assistant-advisor-"+Date.now());
console.log(out);
await withStack(out, async ctx => {
  ctx.log=async()=>{};
  const {api, page, sql}=ctx;
  assert.ok(ctx.db.name.endsWith("_test"));
  await until("assistant",async ()=>(await api("chats/assistant-status")).status===200);
  assert.equal((await api("chats/bots/main",{instanceId:"openaiCompat",model:ctx.omb.model})).status,200);
  await page.reload();
  const ask=async text=>{
    const turn=await say(ctx,text);
    const result=await routed(ctx,turn);
    const [row]=await sql("SELECT routing FROM monitor_chat_turns WHERE id=$1",[turn.id]);
    console.log(result.action,result.answer,row.routing.advisorVersion);
    if (!row.routing.report) console.log(JSON.stringify(row.routing.planner));
    assert.equal(result.action,"answer");
    assert.ok(row.routing.report);
    assert.ok(row.routing.report.alternatives.length>=2);
    assert.equal(row.routing.report.publicEvidence.length,0);
    await page.getByText(result.answer.slice(0,10),{exact:false}).first().waitFor({timeout:10000});
    return {...row.routing,id:turn.id};
  };
  const question="我一个人维护报名系统，过去两次收表各有一处会员编号丢失前导零。是否值得改提交系统？只给开发建议。用相同的两天和零新增费用预算，比较维持现状、收表检查、改提交页。只用我提供的情况，标明风险、反证和验证办法，别联网，别动项目。";
  const first=await ask(question);
  assert.equal(first.advisorVersion,1);
  const outcome=await api("experts/"+first.advisorId+"/outcomes",{reportTurnId:first.id,verdict:"adopted"});
  assert.equal(outcome.status,201);
  const observed=await api("expert-outcomes/"+outcome.body.outcome.id+"/observation",{result:"下轮核对发现两处编号丢失"});
  assert.equal(observed.body.report_turn_id,first.id);
  const [expert]=await sql("SELECT manifest FROM monitor_expert_versions WHERE id=$1",[first.advisorId]);
  const registered=await api("experts/register",{manifest:{...expert.manifest,version:2},status:"active"});
  assert.equal(registered.status,201);
  const second=await ask("请开发专家按我刚给出的条件再做一次三方案对照，给出建议，仍然不改项目。");
  assert.equal(second.advisorVersion,2);
  assert.notEqual(first.advisorId,second.advisorId);
  for (const table of ["monitor_tasks","monitor_channel_sends","monitor_chat_files"]) assert.equal((await sql("SELECT id FROM "+table)).length,0);
  console.log("PASS advisor",ctx.omb.model);
},{model:"deepseek-flash"});
