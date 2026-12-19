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
const model=process.argv.includes("--kiro")?"agent-default":"deepseek-flash", main={id:randomUUID(),instanceId:process.argv.includes("--kiro")?"kiro":"openaiCompat",model,intensity:""};
const streams=new ChatStreams();
await mkdir(data);
await writeFile(join(data,"config.json"),JSON.stringify({threads:{maxConcurrentPerBot:1}}));
const kiro=process.argv.includes("--kiro");
const child=spawn(process.execPath,["--experimental-strip-types",resolve(process.env.OMB_SOURCE,"server/index.ts")],{
  cwd:home,stdio:"ignore",env:{HOME:kiro?process.env.HOME:home,TMPDIR:home,PATH:kiro?process.env.PATH:"/usr/bin:/bin",LANG:"en_US.UTF-8",
    OMB_DATA_DIR:data,OMB_PORT:String(port),OMB_WEBHOOK_PORT:String(hook),OMB_OFF_THE_GRID:"1",OMB_TELEMETRY:"0",OMB_DAILY_CHECKIN:"0",
    ...(kiro?{}:{OPENAI_COMPAT_URL:"https://api.deepseek.com/v1",OPENAI_COMPAT_MODEL:model,OPENAI_COMPAT_API_KEY:process.env.DEEPSEEK_API_KEY})}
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
const {Pool}=await import("pg")
const {MonitorDatabase,applyMigrations}=await import("../server/monitor/store/index.ts")
const {isDisposableTestDatabaseUrl}=await import("../server/monitor/test-database.ts")
const {seedLocalFixture}=await import("../server/monitor/seed.ts")
const {beginRouting,ConcurrentMessages,finishRouting}=await import("../server/routes/monitor/concurrent-messages.ts")
const {planPrompt,parsePlan,guessedTexts}=await import("../server/monitor/managed-bots/spec.ts")
const {taskSources}=await import("../server/monitor/provenance.ts")
const {ensureMainSession,getTask}=await import("../server/monitor/tasks.ts")
const schema="handoff_"+randomUUID().replaceAll("-","")
assert(isDisposableTestDatabaseUrl(process.env.MONITOR_TEST_DATABASE_URL))
const pool=new Pool({connectionString:process.env.MONITOR_TEST_DATABASE_URL,options:"-c search_path="+schema})
const db=new MonitorDatabase(pool)
const scope={organizationId:"00000000-0000-4000-8000-000000000001",projectId:"00000000-0000-4000-8000-000000000101",userId:"fixture-super-admin"}
const actor={...scope,displayName:"测试",roles:["super_admin"],authMode:"fixture",csrfToken:""}
const tx=fn=>db.transaction(scope,fn)
const runner=new ConcurrentMessages(db,origin,async()=>{console.log('fallback')},false,home)
try{
await pool.query("CREATE SCHEMA "+schema)
await applyMigrations(pool)
await seedLocalFixture(pool)
const chat=await tx(ensureMainSession)
await tx(t=>t.query("INSERT INTO monitor_native_bots(origin,bot_id,profile,organization_id,project_id,user_id) VALUES($1,$2,$3,$4,$5,$6)",[origin,main.id,{...main,name:"moni"},...Object.values(scope)]))
const ask=async(message,seed)=>{
  const start=Date.now()
  const {routingId:id}=await tx(t=>beginRouting(t,actor,{chat,bot:main.id,message,requestId:randomUUID(),digest:'a'.repeat(64),targets:[],semantic:true,primary:false}))
  if(seed) await tx(t=>finishRouting(t,actor,origin,id,seed,false)); else runner.start(actor,id)
  for(let i=0;i<400;i++){
    await sleep(100)
    const r=(await tx(t=>t.query("SELECT answer,routing,extract(epoch from updated_at-created_at) duration FROM monitor_chat_turns WHERE id=$1",[id]))).rows[0]
    if(r.routing?.state==="done"){console.log(message,Date.now()-start,r.duration,r.routing.action,r.answer?.slice(0,100));return r}
    if(i%7===6)await runner.follow(actor)
  }
  throw Error('timeout')
}
await ask('你叫我小光',{action:"answer",text:"好，小光。"})
await ask('我是谁？')
await ask('你好')
await ask('你给我讲个笑话')
await ask('你帮我生成一张图片',{action:'ask',text:'想画什么？也可以让我来挑主题和画风。'})
const r=await ask('随机')
const id=r.routing.taskId
if(id){
const task=await tx(t=>getTask(t,id))
console.log('task',task.status,task.title,task.objective,task.request)
const spec=(await tx(t=>t.query('select spec from monitor_task_revisions where task_id=$1',[id]))).rows[0].spec
const quotes=await tx(t=>taskSources(t,id,1))
const prompt=planPrompt({spec,revision:1,workspace:home+'/workspace/test',existing:[{name:'图片助手',capability:'svg-image',duty:'在工作区绘制并保存 SVG 图片'}],scope:{folders:[home+'/workspace'],tools:['native:*']},models:[{instanceId:main.instanceId,model}],quotes})
const profile=plannerOf(main,kiro?'kiro':'openai-compat','test-image')
await ensurePlanner(origin,profile)
const turnId=randomUUID()
const options={profile,turnId,thread:null,task:null,refuseAll:true}
const state=await nativeSubmit(origin,{...options,message:prompt})
const final=await done({...options,thread:state.thread,run:state.run})
const reply=parsePlan(final.answer||'',quotes)
console.log('plan',final.status,reply.plan?.title,reply.plan?.checks.map(c=>c.kind),reply.problems,reply.ask,reply.plan&&guessedTexts(reply.plan.checks,spec,reply.plan.files))
}
}finally{
await runner.close()
await pool.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE')
await db.close()
}
} finally {
  streams.close();
  if(child.exitCode===null){const stopped=once(child,"close");child.kill();const t=setTimeout(()=>child.kill("SIGKILL"),5000);await stopped;clearTimeout(t);}
  await rm(home,{recursive:true,force:true});
}
