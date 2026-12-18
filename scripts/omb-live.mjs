import {stepIo} from "../server/routes/monitor/tasks.ts";
import {key} from "../server/routes/monitor/task-model.ts";
import {workSources} from "../web/monitor/src/work-sources.ts";
// Opt-in, synthetic text only. Starts a disposable local server. Never reads the desktop workspace.
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {stopRequest} from "../server/routes/monitor/stop-request.ts";
import {createHash,randomUUID} from "node:crypto";
import {once} from "node:events";
import {mkdtemp,mkdir,rm,writeFile} from "node:fs/promises";
import {createServer} from "node:http";
import {join,resolve} from "node:path";
import {setTimeout as sleep} from "node:timers/promises";
import {native} from "../server/routes/monitor/native-bots.ts";
import {nativeInspect,nativeSettle,nativeSubmit} from "../server/routes/monitor/native-run.ts";
import {plannerOf,ensurePlanner,retirePlanner} from "../server/monitor/managed-bots/runner.ts";
import {ChatStreams} from "../server/routes/monitor/chat-stream.ts";

assert(process.env.DEEPSEEK_API_KEY && process.env.OMB_SOURCE);
const free=async()=>{const s=createServer();s.listen(0,"127.0.0.1");await once(s,"listening");const p=s.address().port;await new Promise(r=>s.close(r));return p;};
const home=await mkdtemp("/tmp/mb-live-contract-"),data=join(home,"data");
const port=await free(), hook=await free(), origin="http://127.0.0.1:"+port;
const model="deepseek-flash", main={id:randomUUID(),instanceId:"openaiCompat",model,intensity:""};
const streams=new ChatStreams();
await mkdir(data);
await writeFile(join(data,"config.json"),JSON.stringify({threads:{maxConcurrentPerBot:1}}));
const kiro=process.argv.includes("--kiro");
const child=spawn(process.execPath,["--experimental-strip-types",resolve(process.env.OMB_SOURCE,"server/index.ts")],{
  cwd:home,stdio:"ignore",env:{HOME:kiro?process.env.HOME:home,TMPDIR:home,PATH:kiro?process.env.PATH:"/usr/bin:/bin",LANG:"en_US.UTF-8",
    OMB_DATA_DIR:data,OMB_PORT:String(port),OMB_WEBHOOK_PORT:String(hook),OMB_OFF_THE_GRID:"1",OMB_TELEMETRY:"0",OMB_DAILY_CHECKIN:"0",
    OPENAI_COMPAT_URL:"https://api.deepseek.com/v1",OPENAI_COMPAT_MODEL:model,OPENAI_COMPAT_API_KEY:process.env.DEEPSEEK_API_KEY}
});
async function send(profile,message,thread=null,defer=false,replaceRequest) {
  const turnId=randomUUID(),call={profile,turnId,thread,task:null,
    ...(replaceRequest?{publicLookup:true,replaceRequest}:{})};
  const result=await nativeSubmit(origin,{...call,message,beforeSend:t=>streams.start(origin,defer?'':t,profile.id,turnId)});
  assert.equal(result.status,"WORKING",result.answer??"submit failed");
  const state={...call,thread:result.thread,run:result.run,stream:""};
  streams.subscribe(turnId,result.thread,result.run.request)?.on("data",s=>state.stream+=s);
  return state;
}
async function poll(call,decision) {
  const obs=await nativeInspect(origin,call);
  const state=await nativeSettle(origin,{...call,decision},obs);
  if(state.run)call.run=state.run;
  return {...state,obs};
}
async function done(call) {
  for(let i=0;i<200;i++) {
    await sleep(600);
    const r=await poll(call);
    if(r.status!=="WORKING")return r;
  }
  throw Error("no terminal receipt");
}
const planner=async scope=>{const p=plannerOf(main,"openai-compat",scope);await ensurePlanner(origin,p);return p;};
try {
  for(let i=0;;i++) {
    if(i>120||child.exitCode!==null)throw Error("startup failed");
    await sleep(200); if(await native(origin,"instances").catch(()=>null))break;
  }
  if(!process.argv.includes("--tools")){
  const a=await planner("alpha"),b=await planner("beta");
  const first=await send(a,"请输出从 1 到 400 的整数，每行一个，最后一行写 ALPHA_END。");
  const second=await send(b,"仅输出 BETA_END",null,true);
  const ra=await poll(first);
  console.log("parallel",ra.status,!!second.run.request,ra.obs.ordered.map(m=>[m.role,m.kind,!!m.turnId,!!m.requestMessageId]).slice(-5));
  assert.equal(ra.status,"WORKING");
  const y=await done(second);
  assert.equal((await poll(first)).status,"WORKING","first finished before second");
  const x=await done(first);
  console.log("stream bytes",first.stream.length,second.stream.length);
  assert(first.stream.includes("ALPHA") && second.stream.includes("BETA"));
  assert(!first.stream.includes("BETA") && !second.stream.includes("ALPHA"));
  console.log("final",x.status,y.status,"streams",first.stream.length,second.stream.length,"provider",!!first.run.providerTurn);
  assert(x.answer?.includes("ALPHA_END") && y.answer?.includes("BETA_END"));
  await retirePlanner(origin,main,a,first.thread);
  console.log("retired",await native(origin,"bots/"+a.id+"?messages=0").then(()=>false,e=>e.upstreamStatus===404));
  const c=await planner("gamma");
  const isolated=await send(c,"如果前面的对话有大写英文标识，回复那些标识，否则只回复 EMPTY。");
  const check=await done(isolated);
  assert(check.answer?.includes("EMPTY")&&!/ALPHA|BETA/.test(check.answer));
  console.log("isolated",check.status);
  await retirePlanner(origin,main,c,isolated.thread);
  const hold=process.argv.includes("--long-queue");
  const running=await send(b,hold?"逐行写出 1 到 3000 的所有整数。每行写 数字、平方、立方，不能省略。":"逐行输出从1到500的整数。",second.thread);
  await sleep(600);
  const waiting=await send(b,"仅回复 CANCEL_ME");
  const cancel=await send(b,"仅回复 CANCEL_OTHER");
  const w=await poll(waiting);
  console.log("queue",w.status,!!w.run?.queueId,!!cancel.run.queueId);
  assert(w.run.queued && w.status==="WORKING");
  assert.equal((await stopRequest(origin,b.id,cancel.thread,cancel.run)).outcome,"cancelled");
  const late=await stopRequest(origin,b.id,second.thread,second.run).then(r=>r.outcome,e=>e.upstreamStatus);
  console.log("late stop",late);
  assert(late===409||late==="settled");
  assert.equal((await poll(running)).status,"WORKING");
  if(hold){
    const saved=JSON.stringify(waiting.run);
    await sleep(46_000);
    waiting.run=JSON.parse(saved);
    const resumed=await poll(waiting);
    console.log("after hold",resumed.status,resumed.obs.job.state,resumed.obs.job.conversation?.queued,!!resumed.run?.queued,(await poll(running)).status);
    assert(resumed.status==="WORKING" && resumed.run?.queued && resumed.run.queueId===JSON.parse(saved).queueId);
    console.log("restored after 46s",resumed.status);
  }
  const stopped=await stopRequest(origin,b.id,running.thread,running.run);
  console.log("stop",stopped.outcome);
  assert.equal(stopped.outcome,"stopped");
  const final=await done(waiting);
  console.log("queued result",final.status,final.answer?.includes("CANCEL_ME"));
  assert.equal(final.status,"READY");
  assert(final.answer.includes("CANCEL_ME"));
  assert.equal(final.obs.ordered.filter(m=>m.sendId===waiting.turnId).length,1);
  const invalid=await nativeSubmit(origin,{profile:b,thread:second.thread,turnId:"bad",message:"test",task:null});
  console.log("invalid",invalid.status,invalid.upstreamStatus);
  assert.equal(invalid.upstreamStatus,400);
  }
  async function toolsBot(tool){
    const soul="本地集成测试，只处理本轮测试内容。",toolScope={allow:[tool==="web_search"&&kiro?"native:*":"native:"+tool],deny:[]};
    const profile={...main,...(tool==="web_search"&&kiro?{instanceId:"kiro",model:"agent-default"}:{}),id:randomUUID(),name:"probe",managed:{toolScope,cwd:null,soulHash:createHash("sha256").update(soul).digest("hex")}};
    await native(origin,"bots",{id:profile.id,useDefaults:false,settings:{name:"probe",approvalMode:"ask",browser:false,toolScope,soul},modelSelection:{instanceId:profile.instanceId,model:profile.model}});
    return profile;
  }
  if(!process.argv.includes("--search")){
  const ask=await toolsBot("ask_user");
  const question=await send(ask,"请用 ask_user 工具一次提出两个问题，第一题问格式（CSV、JSON 二选一），第二题问列名（日期、城市、温度，可多选）。得到答复后简短复述我的选择。");
  const r=await done(question);
  console.log("ask",r.status,r.run?.pending?.kind,r.run?.pending?.questions?.length, r.obs.ordered.at(-1)?.card?.questionRequest?.questions?.map(q=>[q.options.length,q.multiSelect]));
  const action=r.run?.pending;
  assert.equal(action?.questions?.length,2);
  const choices=action.questions.map((q,i)=>q.options.slice(0,i===1&&q.multiSelect?2:1).map(o=>o.label));
  await poll(question,{actionId:action.id,behavior:"answer",message:JSON.stringify(choices)});
  const reply=await done(question);
  console.log("answered",reply.status,choices.flat().map(o=>reply.answer?.includes(o)));
  assert.equal(reply.status,"READY");
  assert(choices.flat().every(o=>reply.answer?.includes(o)));
  }
  if(kiro){
  const web=await toolsBot("web_search");
  const old=await send(web,"请简单介绍 W3C 组织，先逐行列出 1 到 400 的所有整数。");
  await sleep(350);
  assert.equal((await poll(old)).status,"WORKING");
  const search=await send(web,"不用列数字了。使用 web_search 搜索 W3C Web Accessibility Initiative，给我一个来源链接。",old.thread,false,old.run.request);
  const s=await done(search);
  console.log("amend",s.status,!!search.run.request,s.obs.job.state);
  assert.equal(s.status,"READY");
  assert.notEqual(search.run.request,old.run.request);
  const hit=s.obs.ordered.find(m=>m.requestMessageId===search.run.request && m.tool?.name==="web_search" && m.tool.output);
  assert(hit,"missing search result");
  const detail=await stepIo(origin,search.thread,key(hit.id));
  const before=workSources("web_search",{text:hit.tool.output,cut:0,clipped:true});
  console.log("source counts",before.length,detail.sources?.length);
  assert(detail.sources?.length>before.length);
  console.log("search",s.status,s.obs.ordered.map(m=>[m.tool?.name?.slice(0,78),m.tool?.output?.length,m.tool?.clipped]).slice(-9));
  }
} finally {
  streams.close();
  if(child.exitCode===null){const stopped=once(child,"close");child.kill();const t=setTimeout(()=>child.kill("SIGKILL"),5000);await stopped;clearTimeout(t);}
  await rm(home,{recursive:true,force:true});
}
