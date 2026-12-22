// Run after npm run build with OMB_SOURCE pointing at a built source tree or read-only app resources.
// Synthetic text only. The isolated server never launches or updates the installed desktop app.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { writeFile } from "node:fs/promises";
import { mainToolScope } from "../server/routes/monitor/native-bots.ts";
import { withStack, until } from "../tests/monitor/flywheel-e2e/stack.mjs";

const out = resolve("tmp", "chat-native-" + Date.now());
const pairs = Number(process.env.CHAT_PAIRS ?? 5);
assert(Number.isInteger(pairs) && pairs >= 1 && pairs <= 100);
// Optional control only. The normal test leaves the business gateway enabled.
const control = process.env.CHAT_CONTROL === "1";
const scopedReference = process.env.CHAT_SCOPED_REFERENCE === "1";
const samples = [];
console.log(out);

async function measure(page, client, question, expected) {
  const native = client === "OpenMausBot";
  const input = native ? page.getByLabel("给 原生对照 发消息",{exact:true}) : page.getByLabel(/给 .+ 发消息/);
  await page.bringToFront();
  // New test profiles may offer to add another coordinator after the first reply.
  // Dismiss onboarding before typing. Do not change the test bot or create a team.
  if (native) {
    const later=page.getByRole("button",{name:"以后再说",exact:true});
    if (await later.isVisible()) await later.click();
  }
  await input.fill(question);
  const button = page.getByRole("button",{name:native ? "发送消息" : "发送",exact:true}).last();
  await button.waitFor();
  // Sample the visible answer on animation frames. No progress indicator, hidden bubble,
  // user's echo, assistant name or wait for a Playwright polling interval counts as a reply.
  await page.evaluate(({native,expected}) => {
    const selector = native ? '[data-look="bot-bubble"]' : '#chat-feed .mb-reply .mb-markdown';
    const latest = () => Array.from(document.querySelectorAll(selector)).findLast(el => el.getClientRects().length);
    const old = latest()?.innerText;
    performance.clearResourceTimings();
    delete window.timing;
    document.addEventListener("click", () => {
      const start = performance.now();
      const timing = window.timing = {click:performance.timeOrigin+start};
      const frame = () => {
        const el = latest(), text = el?.innerText.trim();
        const elapsed = performance.now()-start;
        if (el && text && text !== old?.trim() && el.getBoundingClientRect().top < innerHeight) {
          timing.first ??= elapsed;
          const final = native ? !document.querySelector('[data-composer-end="stop"]') :
            el.closest('[data-message-id$="-reply"]');
          if (final) {
            const sent = performance.getEntriesByType("resource").findLast(entry => entry.startTime >= start &&
              (native ? /^\/api\/bots\/[^/]+\/messages$/.test(new URL(entry.name).pathname) : entry.name.endsWith("/chats/messages")));
            if (sent) Object.assign(timing,{dispatch:sent.startTime-start,ack:sent.responseEnd-start});
            if (!native) timing.refreshes=performance.getEntriesByType("resource")
              .filter(e=>e.name.endsWith("/refresh") && e.startTime>=start).map(e=>[e.startTime-start,e.responseEnd-start]);
            timing.finished = elapsed;
            timing.correct = !expected || text.replaceAll(",", "") === expected;
            return;
          }
        }
        if (elapsed<45000) requestAnimationFrame(frame);
      };
      requestAnimationFrame(frame);
    }, {capture:true, once:true});
  },{native,expected});
  const response = page.waitForResponse(r => r.request().method()==="POST" && (native ?
    /^\/api\/bots\/[^/]+\/messages$/.test(new URL(r.url()).pathname) : r.url().endsWith("/chats/messages")));
  const [sent] = await Promise.all([response,button.click()]);
  assert.ok(sent.ok(),String(sent.status()));
  await page.waitForFunction(()=>window.timing?.finished,undefined,{timeout:46000});
  return page.evaluate(()=>window.timing);
}

const summary = () => ["OpenMausBot","MonitorBot"].map(client=>{
  const warm=samples.filter(s=>s.client===client && s.i>0 && Number.isFinite(s.first) && Number.isFinite(s.finished));
  const percentile=(field,p)=>warm.length? Math.round(warm.map(s=>s[field]).sort((a,b)=>a-b)[Math.ceil(p*warm.length)-1]):null;
  return {client,warm:warm.length,failed:samples.filter(s=>s.client===client && !s.correct).length,
    firstP50:percentile("first",.5), firstP95:percentile("first",.95),
    finalP50:percentile("finished",.5), finalP95:percentile("finished",.95)};
});

await withStack(out,async ctx=>{
  const {api,page,sql,omb}=ctx;
  assert.ok(ctx.db.name.endsWith("_test"));
  await until("session",async()=>(await api("chats/assistant-status")).status===200);
  const modelSelection={instanceId:"openaiCompat",model:omb.model};
  assert.equal((await api("chats/bots/main",modelSelection)).status,200);
  await page.addInitScript(()=>{
    const Source=window.EventSource;
    window.EventSource=class extends Source {
      constructor(...args) {
        super(...args);
        if (this.url.includes("/stream/")) {
          const timing=window.timing;
          const start=window.clickAt;
          this.addEventListener("settled",()=>{ if (timing) timing.terminal=performance.now()-start; });
        }
      }
    };
    document.addEventListener("click",()=>window.clickAt=performance.now(),true);
  });
  await page.reload();
  await page.getByLabel(/给 .+ 发消息/).waitFor();
  assert.equal(await page.locator(".omb-shell").count(),0);
  assert.equal(await page.locator("#chat-feed:visible").count(),1);
  const created=await fetch(omb.origin+"/api/bots",{method:"POST",headers:{Origin:omb.origin,"Content-Type":"application/json"},
    body:JSON.stringify({id:"reference",useDefaults:false,settings:{name:"原生对照",approvalMode:"ask",browser:true,browserProfile:"guest"},modelSelection})});
  assert.ok(created.ok,"native reference bot "+created.status);
  if (scopedReference) {
    // Same native tool permissions. Do not give the reference bot a business gateway token.
    const toolScope=mainToolScope("unbound");
    toolScope.allow=toolScope.allow.filter(tool=>tool!=="mcp:unbound:*");
    const updated=await fetch(omb.origin+"/api/bots/reference",{method:"PATCH",
      headers:{Origin:omb.origin,"Content-Type":"application/json"},body:JSON.stringify({toolScope})});
    assert.ok(updated.ok,"reference permissions "+updated.status);
  }
  const reference=await ctx.browser.newPage({locale:"zh-CN",viewport:{width:1440,height:960}});
  // Pair only the isolated Playwright profile with the fresh local test server.
  // No credentials, browser sessions or other data from the desktop app are used.
  assert.match(omb.origin,/^http:\/\/127\.0\.0\.1:\d+$/);
  const pairing=await fetch(omb.origin+"/api/auth/pairing",{method:"POST",
    headers:{Origin:omb.origin,"Content-Type":"application/json"},body:JSON.stringify({scopes:["client"]})});
  assert.ok(pairing.ok,"test session "+pairing.status);
  const {code}=await pairing.json();
  const paired=await reference.request.post(omb.origin+"/api/auth/pair",{
    headers:{Origin:omb.origin},data:{code,cookie:true,label:"isolated benchmark"}});
  assert.ok(paired.ok(),"reference session "+paired.status());
  await reference.goto(omb.origin);
  await reference.getByText("原生对照",{exact:true}).first().click();
  await reference.getByLabel("给 原生对照 发消息",{exact:true}).waitFor();
  const clients = [["OpenMausBot",reference],["MonitorBot",page]];
  for (let i=0;i<=pairs;i++) {
    const n=3100+i;
    const question=i===0?"你好":i===2?"上个结果再加 10，只回答数字。":`计算 ${n} 加 123，只回答数字。`;
    const expected=i===0?"":String(i===2?3234:n+123);
    for (const [client,tab] of (i%2?[...clients].reverse():clients)) {
      const before=ctx.records.length;
      try {
        const timing=await measure(tab,client,question,expected);
        const posts=ctx.records.slice(before).filter(r=>r.method==="POST");
        const sample={i,client,...timing,overlappingPosts:posts.length,
          modelStart:posts.map(p=>Math.round(Date.parse(p.at)-timing.click)),
          modelFinish:posts.map(p=>Math.round(Date.parse(p.endAt)-timing.click)),models:posts.map(p=>p.returnedModel),tools:posts.map(p=>p.tools)};

        console.log(i,client,Math.round(timing.first),Math.round(timing.finished),timing.correct,posts.length);
        if (client==="MonitorBot") {
          const [row]=await sql("SELECT status,routing->>'transport' AS transport, routing->>'inspections' AS inspections FROM monitor_chat_turns WHERE message=$1",[question]);
          assert.equal(row?.status,"READY");
          assert.equal(row.transport,"native");
          assert.equal(row.inspections,"0");
        }
        samples.push(sample);
      } catch(e) {
        samples.push({client,i,correct:false,error:e.name});
        throw e;
      } finally {
        await writeFile(join(out,"measurements.json"),JSON.stringify({model:omb.model,control,scopedReference,samples,summary:summary()},null,2));
      }
    }
  }
  assert.equal((await sql("SELECT id FROM monitor_chat_turns")).length,pairs+1);
  assert.equal((await sql("SELECT id FROM monitor_tasks")).length,0);
  assert.deepEqual(ctx.pageErrors,[]);
  console.table(summary());
  assert.ok(samples.every(s=>s.correct));
},{
  ombResources: process.env.OMB_SOURCE && existsSync(resolve(process.env.OMB_SOURCE,"browser-engine")) ? process.env.OMB_SOURCE : undefined,
  model:process.env.FLYA_MODEL??"deepseek-flash",compareNativeUI:true,env:{...(control?{MONITOR_TOOL_GATEWAY:"0"}:{}),MONITOR_BOT_API_RATE_LIMIT:String(pairs+5)}});
