import { randomUUID } from "node:crypto";
import Papa from "papaparse";
// Disposable personal chat. Only synthetic text, no connected sources or external deliveries.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { withStack, until } from "../tests/monitor/flywheel-e2e/stack.mjs";
import { say, routed } from "../tests/monitor/flywheel-e2e/scenarios.mjs";

const out = resolve("tmp/assistant-attendance-"+Date.now());
console.log(out);
await withStack(out, async ctx => {
  ctx.log=async()=>{};
  const {api, page, sql}=ctx;
  assert.ok(ctx.db.name.endsWith("_test"));
  await until("assistant",async ()=>(await api("chats/assistant-status")).status===200);
  assert.equal((await api("chats/bots/main",{instanceId:"openaiCompat",model:ctx.omb.model})).status,200);
  await page.reload();
  const original="序号,编号,姓名\n"+Array.from({length:20},(_,i)=>[i+1,i===0?"007":String(i+6),"参会人"+(i+1)].join(",")).join("\n");
  const source=await api("files/import",{requestId:randomUUID(),file:{
    name:"签到表.csv",mime:"text/csv",data:Buffer.from(original).toString("base64")}});
  assert.equal(source.status,200);
  const fileId=source.body.id.slice(2);
  const plan={eventKey:"会务-A",fileId,headcount:20,capacity:22,sequenceColumn:"序号",maintainCopy:true,prepareInquiry:true};
  assert.equal((await api("impact-links/attendance",plan)).status,200);
  const patch={eventKey:plan.eventKey,factKey:"headcount",newVersion:2,newValue:24};
  const change=await api("impact-links/propagate",patch);
  assert.equal(change.status,200);
  const {updatedCopies:[copy],quoteDrafts:[draft]}=change.body;
  assert.ok(copy.note.includes("还差 2"));
  assert.equal(draft.extrapolatedPrice,null);
  const read=async id=>page.evaluate(async id=>{
    const reply=await fetch("/api/monitor/file-versions/a-"+id+"/content");
    if(!reply.ok) throw new Error("未能打开 "+reply.status);
    return reply.text();
  },id);
  assert.equal(await read(fileId),original);
  const rows=Papa.parse(await read(copy.outputFileId)).data;
  assert.equal(rows.length,25);
  assert.deepEqual(rows.slice(0,21),Papa.parse(original).data);
  assert.deepEqual(rows[24],["24","",""]);
  const inquiry=await read(draft.fileId);
  assert.ok(inquiry.includes("24") && !inquiry.includes("元"));
  await ctx.restartWorker();
  assert.equal((await api("impact-links/propagate",patch)).body.updatedCopies.length,0);
  assert.equal((await sql("SELECT id FROM monitor_chat_files")).length,3);
  assert.equal((await sql("SELECT id FROM monitor_channel_sends")).length,0);
  console.log("PASS 20->24, capacity, draft, unchanged original, once");
},{model:"deepseek-flash"});
