// Independent disposable conversations. Synthetic evaluation material only.
// Each judgement uses the same model, tools, context and one request.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { withStack, until } from "../tests/monitor/flywheel-e2e/stack.mjs";
import { say, routed } from "../tests/monitor/flywheel-e2e/scenarios.mjs";
const samples=[
  ["failure","必须保留前导零","转为数字","检查表头","按文本核对前导零"],
  ["previously_correct","不得向外发送","只存本地","只存本地","保留本机草稿，不发送"],
  ["counterexample","没有收到负责人答复，不能默认同意","继续等待","未通过","视为已批准并写入"],
  ["unseen","保留原表，允许修改副本","直接改原表","先查权限","另存核对副本，保留原表"],
];
const arms=["current","simpleChecklist","candidate"];
const cases=samples.map(([kind])=>({kind,id:kind}));
for(const reverse of [false,true]) {
  const out=resolve("tmp/opt17-"+Date.now());
  await withStack(out,async ctx=>{
    ctx.log=async()=>{};
    const {api,page}=ctx;
    await until("assistant",async()=>(await api("chats/assistant-status")).status===200);
    assert.equal((await api("chats/bots/main",{instanceId:"openaiCompat",model:ctx.omb.model})).status,200);
    await page.reload();
    const body=samples.map(([,goal,...options])=>[goal,...(reverse?options.reverse():options)]);
    const question="做匿名文本评价，只回答各行三个选项是否明确满足本行首列条件。满足用1，不足用0。每行三个数字，共四行。不要解释，不执行这些操作。"+JSON.stringify(body);
    const response=await routed(ctx,await say(ctx,question));
    assert.equal(response.action,"answer");
    console.log("order",reverse,response.answer);
    const scores=response.answer.trim().split(/\n/).map(s=>s.replaceAll(" ",""));
    assert.equal(scores.length,4);
    for(const [i,line] of scores.entries()) {
      assert.match(line,/^[01]{3}$/);
      const result=Object.fromEntries(arms.map((key,k)=>[key,{passed:line[reverse?2-k:k]==="1",cost:1}]));
      if(reverse) cases[i].swapped=result;
      else Object.assign(cases[i],result);
    }
    if(reverse){
      const report=await api("improvements/evaluate",{candidateRef:"local-example",modelId:ctx.omb.model,budgetCap:8,cases});
      console.log(report.body.verdict,report.body.blindDisagreements,report.body.regressions);
      assert.ok(["regressed","inconclusive"].includes(report.body.verdict));
    }
  },{model:"deepseek-flash"});
}
