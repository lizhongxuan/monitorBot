// End-to-end from the real send button to the first visible, correct answer in a disposable session.
import { resolve,join } from "node:path";
import { writeFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { withStack, until } from "../tests/monitor/flywheel-e2e/stack.mjs";
import { say } from "../tests/monitor/flywheel-e2e/scenarios.mjs";
const out=resolve("tmp/opt19-warm-"+Date.now());
console.log(out);
const samples=[];
const record=async()=>writeFile(join(out,"measurements.json"),JSON.stringify(samples,null,2));
await withStack(out,async ctx=>{
  const {api,page,sql}=ctx;
  ctx.log=async()=>{};
  assert.ok(ctx.db.name.endsWith("_test"));
  await until("assistant",async()=>(await api("chats/assistant-status")).status===200);
  assert.ok((await api("chats/bots/main",{instanceId:"openaiCompat",model:ctx.omb.model})).status<300);
  await page.reload();
  await page.evaluate(()=>{
    document.addEventListener("click",e=>{
      if(e.target.closest("button")?.textContent.trim()==="发送" || e.target.closest("button")?.getAttribute("aria-label")==="发送")
        window.lastSend=performance.now();
    },true);
  });
  for(let i=0;i<=50;i++) {
    const n=3100+i, question=`计算 ${n} 加 123，直接回答阿拉伯数字。`;
    const start=Date.now(), turn=await say(ctx,question);
    const result=await until("terminal response",async()=> (await sql(
      "SELECT routing->>'action' AS action,answer FROM monitor_chat_turns WHERE id=$1 AND routing->>'state'='done'",[turn.id]))[0],{timeout:90000,every:80});
    const correct=result.action==="answer" && result.answer?.includes(String(n+123));
    let visible=null;
    if(correct) {
      await page.locator('[data-message-id="'+turn.id+'-reply"]').filter({hasText:String(n+123)}).waitFor({state:"visible",timeout:10000});
      visible=await page.evaluate(()=>performance.now()-window.lastSend);
      assert.ok(Number.isFinite(visible));
    }
    samples.push({cold:i===0,correct,visible,elapsed:Date.now()-start,action:result.action});
    await record();
    console.log(i,result.action,visible);
  }
  const sorted=samples.slice(1).filter(x=>x.correct).map(x=>x.visible).sort((a,b)=>a-b);
  console.log(JSON.stringify({model:ctx.omb.model, count:sorted.length,failures:50-sorted.length,median:sorted[24],p95:sorted[47],max:sorted.at(-1),cold:samples[0].visible}));
  assert.equal(sorted.length,50);
  assert.deepEqual(ctx.pageErrors,[]);
},{model:"deepseek-flash",env:{MONITOR_BOT_API_RATE_LIMIT:"51"}});
