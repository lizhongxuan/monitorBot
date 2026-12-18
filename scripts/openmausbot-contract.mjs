// Read-only compatibility check for the application. Starts a disposable OpenMausBot,
// with a local deterministic model so the first turn stays open until the second is inspected.
// OMB_SOURCE=/path/to/OpenMausBot node --experimental-strip-types scripts/openmausbot-contract.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { native } from "../server/routes/monitor/native-bots.ts";
import { currentAction, nativeInspect, nativeSettle, nativeSubmit } from "../server/routes/monitor/native-run.ts";
import { plannerOf } from "../server/monitor/managed-bots/planner.ts";
import { ensurePlanner } from "../server/monitor/managed-bots/runner.ts";
import { ChatStreams } from "../server/routes/monitor/chat-stream.ts";

if (!process.env.OMB_SOURCE) throw Error("Set OMB_SOURCE to the local OpenMausBot checkout");
const entry = resolve(process.env.OMB_SOURCE, "server/index.ts");
const {parseAskQuestions, askQuestionSummary} = await import(resolve(process.env.OMB_SOURCE, "shared/ask-question.ts"));
const {stopReachesLiveTurn} = await import(resolve(process.env.OMB_SOURCE, "server/person-stops.ts"));
async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}
async function freePort() {
  const s = createServer();
  const port = await listen(s);
  await new Promise(done => s.close(done));
  return port;
}
const model = "deepseek-flash";
const instanceId = "openaiCompat";
const gate = Promise.withResolvers();
const control = process.argv.includes("--no-memory");
const noRecall = process.argv.includes("--no-recall");
const capacity = process.argv.includes("--two-threads") ? 2 : 1;
console.log("controls", { capacity, noRecall, noMemory:control });
let sawFirstInSecond = false;
let reachedModel = false;
let secondReachedModel = false;
const modelServer = createServer(async (req, res) => {
  if (req.url === "/v1/models") {
    res.writeHead(200, {"content-type":"application/json"});
    return res.end(JSON.stringify({ object:"list",data:[{id:model,object:"model",owned_by:"local"}] }));
  }
  if (req.url !== "/v1/chat/completions") return res.writeHead(404).end();
  const chunks = [];
  for await (const block of req) chunks.push(block);
  const body = JSON.parse(Buffer.concat(chunks));
  const request = JSON.stringify(body.messages.findLast(m => m.role === "user")) ?? "";
  const tag = request.includes("MBPROBE-SECOND") ? "SECOND" : request.includes("MBPROBE-FIRST") ? "FIRST" : "CHECK";
  if (tag === "SECOND") secondReachedModel = true;
  if (tag === "FIRST") reachedModel = true;
  if (tag === "SECOND") {
    sawFirstInSecond ||= JSON.stringify(body.messages).includes("MBPROBE-FIRST");
    console.log("second prompt", {
      recentWorkBlock: request.includes("Your recent work"),
      recallBlock: request.includes("end of recalled passages"),
      priorReply: request.includes("FIRST local response."),
    });
  }
  const base = { id:"chatcmpl-"+randomUUID(), created: Math.floor(Date.now()/1000), model };
  const content = tag==="CHECK" ? "OK" : tag+" local response.";
  if (!body.stream) {
    if (tag === "FIRST") await gate.promise;
    res.writeHead(200, {"content-type":"application/json"});
    return res.end(JSON.stringify({...base,object:"chat.completion",choices:[{index:0,message:{role:"assistant",content},finish_reason:"stop"}]}));
  }
  res.writeHead(200, {"content-type":"text/event-stream"});
  const emit = (delta, finish_reason=null) => res.write("data: "+JSON.stringify({...base,object:"chat.completion.chunk",choices:[{index:0,delta,finish_reason}]})+"\n\n");
  emit({role:"assistant",content:tag==="CHECK" ? "OK" : tag+" "});
  if (tag === "FIRST") await gate.promise;
  if (tag!=="CHECK") emit({content:"local response."});
  emit({}, "stop");
  res.end("data: [DONE]\n\n");
});
const home = await mkdtemp("/tmp/monitorbot-contract-");
const data = join(home,"data");
const streams = new ChatStreams();
let child;
try {
  const port = await freePort(), hook = await freePort(), relay = await listen(modelServer);
  const origin = "http://127.0.0.1:"+port;
  await mkdir(data);
  await writeFile(join(data,"config.json"),JSON.stringify({threads:{maxConcurrentPerBot:capacity},...(noRecall?{features:{autoRecall:false}}:{})}));
  child = spawn(process.execPath, ["--experimental-strip-types",entry], {
    cwd: home, stdio:"ignore", env:{ HOME:home, TMPDIR:home, LANG:"en_US.UTF-8", PATH:"/usr/bin:/bin",
      OMB_DATA_DIR:data, OMB_PORT:String(port), OMB_WEBHOOK_PORT:String(hook),
      OMB_OFF_THE_GRID:"1",OMB_TELEMETRY:"0",OMB_DAILY_CHECKIN:"0",
      OPENAI_COMPAT_URL:"http://127.0.0.1:"+relay+"/v1",OPENAI_COMPAT_MODEL:model,OPENAI_COMPAT_API_KEY:randomUUID() }
  });
  for (let i=0; ; i++) {
    if (child.exitCode !== null || i >= 100) throw Error("Isolated OpenMausBot startup failed");
    await sleep(200);
    if (await native(origin,"instances").catch(()=>null)) break;
  }
  const isolated=process.argv.includes("--isolated");
  const main={id:randomUUID(),instanceId,model,intensity:""};
  const profile = plannerOf(main, "openai-compat", isolated?"first":undefined);
  await ensurePlanner(origin,profile);
  console.log("late stop reaches new turn", {
    withoutTurnId:stopReachesLiveTurn(undefined,"next"),
    withTurnId:stopReachesLiveTurn("previous","next")
  });
  const questions=parseAskQuestions({questions:[
    {question:"Format?",options:["CSV","JSON"]},{question:"Order?",options:["A","B"]}
  ]});
  assert.equal(questions?.length,2);
  for (const items of [questions.slice(0,1),questions]) {
    const line={role:"bot",kind:"options",id:"card",at:Date.now(),requestMessageId:"user",
      card:{requestId:"test",requestType:"question",title:askQuestionSummary(items),questionRequest:{version:1,questions:items}}};
    const action=currentAction([line],"turn","thread",profile);
    console.log("question count",items.length,"mapped",action?.kind??"none");
  }
  if (control) await native(origin,"bots/"+profile.id,{memoryEnabled:false},"PATCH");
  console.log("planner memory",control?"off":"default",(await native(origin,"bots/"+profile.id+"?messages=0")).bot.memoryEnabled);
  async function send(tag,bot=profile) {
    const profile=bot;
    const turnId = randomUUID();
    const call = {profile,turnId,thread:null,task:null};
    const result=await nativeSubmit(origin,{...call,message:"MBPROBE-"+tag,beforeSend:thread=>streams.start(origin,thread,profile.id,turnId)});
    if (!result.run) throw Error("Could not submit "+tag+": "+result.answer);
    return {...call,thread:result.thread,run:result.run};
  }
  async function read(call) {
    const obs = await nativeInspect(origin,call);
    const state = await nativeSettle(origin,call,obs);
    return { job:obs.job.state, queued:obs.job.conversation.queued, seen:obs.ordered.some(m=>m.sendId===call.turnId),
      status:state.status, answer:state.answer };
  }
  const first=await send("FIRST");
  let stream="";
  streams.subscribe(first.turnId,first.thread,first.run.request)?.on("data",s=>stream+=s);
  for (let i=0;i<100 && !reachedModel;i++) await sleep(100);
  if (!reachedModel) throw Error("First prompt never reached the local model");
  const next=isolated?plannerOf(main,"openai-compat","second"):profile;
  if(isolated)await ensurePlanner(origin,next);
  const second=await send("SECOND",next);
  assert.notEqual(first.thread,second.thread);
  // Two Bot slots do not imply two provider slots on the loopback driver.
  await sleep(capacity===2 ? 2500 : 600);
  console.log("second reached provider before release",secondReachedModel);
  console.log("first turn stream before release",stream.includes("FIRST"));
  console.log("second receipt", {queued:second.run.queued, request:!!second.run.request});
  const before=await read(second);
  console.log("second before release",before);
  assert.equal(before.status,"WORKING");
  if (capacity===2 || isolated) assert.ok(before.seen && !before.queued,"Second thread did not start");
  else assert.ok(second.run.queued && before.queued===1,"Queue condition was not created");
  if(process.argv.includes("--hold")){
    assert(second.run.queueId);
    const stored=JSON.stringify(second.run);
    await sleep(46000);
    second.run=JSON.parse(stored);
    const reloaded=await read(second);
    console.log("restored after 46s",reloaded);
    assert.equal(reloaded.status,"WORKING");
    assert.equal(reloaded.queued,1);
  }
  gate.resolve();
  for(const call of [first,second]) {
    for(let i=0;i<50;i++) {
      await sleep(200);
      const state=await read(call);
      if (state.status==="READY" || i===49) {
        console.log(call===first?"first final":"second final",state);
        assert.equal(state.status,"READY");
        assert.equal(state.answer,(call===first?"FIRST":"SECOND")+" local response.");
        break;
      }
    }
  }
  console.log("first thread marker in second model input",sawFirstInSecond);
  if(isolated)assert(!sawFirstInSecond);
  const path="bots/"+profile.id+"/messages";
  const invalid={threadId:first.thread,sendId:"short",text:"MBPROBE-BAD-ID"};
  const response=await fetch(origin+"/api/"+path,{method:"POST",headers:{Origin:origin,"Content-Type":"application/json"},body:JSON.stringify(invalid)});
  await response.body?.cancel();
  const mapped=await native(origin,path,invalid).then(()=>"accepted",e=>e.statusCode);
  assert.equal(mapped,response.status);
  console.log("invalid sendId", {upstream:response.status,mapped});
} finally {
  gate.resolve();
  streams.close();
  if (child?.exitCode===null) {
    const closed=once(child,"close");
    child.kill("SIGTERM");
    const timer=setTimeout(()=>child.kill("SIGKILL"),5000);
    await closed;
    clearTimeout(timer);
  }
  modelServer.close();
  modelServer.closeAllConnections();
  await rm(home,{recursive:true,force:true});
}
