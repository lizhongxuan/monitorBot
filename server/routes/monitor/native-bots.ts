import { createHash, randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { AppConfig } from "../../config.ts";
import type { Actor } from "../../monitor/domain.ts";
import type { MonitorDatabase } from "../../monitor/store/database.ts";
import type { StoreTransaction } from "../../monitor/store/types.ts";
import type { BotDirectory, BotProfile } from "../../../web/monitor/src/native-contract.ts";
import { fixtureIdentities } from "../../monitor/auth.ts";
import { tools } from "../../monitor/adapters/openmausbot/search.ts";
import { appendAudit, requestActor, storeScope } from "./shared.ts";
import { validId,clean } from "./task-model.ts";

export function enabled(config:AppConfig,actor:Actor) {
  if(config.personal)return !!config.localTaskOrigin && actor.authMode==="local";
  return config.nodeEnv !== "production" && config.localFixtureAuth && !!config.localTaskOrigin &&
    actor.authMode === "fixture" && actor.roles.includes("super_admin") &&
    fixtureIdentities.some(f=>f.id===actor.userId && f.organizationId===actor.organizationId &&
      f.projectId===actor.projectId && f.roles.includes("super_admin"));
}

export const MAIN_BOT_OFFLINE="本机助手服务没有启动或连不上，还不能建主 Bot。启动后再试一次。";
export const MAIN_BOT_NO_MODEL="本机助手服务还没有可用的模型。打开「Bot 设置」里的连接设置，添加模型的 API Key 后再试。";

export function refuse(statusCode:number,message:string):never {
  throw Object.assign(new Error(message),{statusCode});
}

export async function native<T>(origin:string,path:string,body?:object,method="POST"):Promise<T> {
  const response=await fetch(origin+"/api/"+path,{
    redirect:"error",credentials:"omit",signal:AbortSignal.timeout(10000),
    headers:{Origin:origin,"Content-Type":"application/json"},
    ...(body?{method,body:JSON.stringify(body)}:{})
  }).catch(()=>refuse(503,"本机助手服务暂时无法连接，请稍后重试。"));
  if (!response.ok) refuse(response.status===409?409:502,"助手未接受请求，请检查模型、授权或当前任务。");
  return response.json() as Promise<T>;
}

interface Instance {
  instanceId:string;displayName:string;snapshot:{state:string;authenticated:boolean};
  models?:{options:{id:string;label:string;effortLevels?:string[];variants?:{id:string}[]}[]}
}
export async function engines(origin:string):Promise<BotDirectory["engines"]> {
  const {instances}=await native<{instances:Instance[]}>(origin,"instances");
  return instances.filter(i=>i.snapshot.state==="available" && i.snapshot.authenticated && i.models?.options?.length)
    .map(i=>({id:i.instanceId,name:clean(i.displayName)||i.instanceId,
      models:i.models!.options.map(m=>({id:m.id,label:m.label||m.id,
        levels:m.effortLevels?.map(x=>"effort:"+x)??m.variants?.map(v=>"variant:"+v.id)??[]}))}));
}
export interface Upstream {
  id:string; name:string; approvalMode:string; soul?:string; computer?:string; browser?:boolean; browserProfile?:string;
  busy?:boolean; autoApprove?:boolean; alwaysAllow?:string[]; toolScope?:{allow?:string[];deny?:string[]}; cwd?:string|null;
  modelSelection:{instanceId:string;model:string;effort?:string;variant?:string};
  tasks:{threadId:string;busy?:boolean;modelSelection?:Upstream["modelSelection"]}[];
}
const intensity=(s:Upstream["modelSelection"])=>s.effort?"effort:"+s.effort:s.variant?"variant:"+s.variant:"";
// OpenMausBot's default tool selection is an absent scope. An empty allow
// list explicitly disables tools. PATCH uses null to return to the defaults.
const defaults={approvalMode:"ask",browser:true,browserProfile:"guest"};
const instruction="自我介绍时只说“我是”加你当前的助手名称，名称末尾若没有 Bot 则补上 Bot。不提平台、服务或所属产品。普通问题直接回答。需要执行或核实时，按任务选择已接入的工具、技能和应用。遵守审批要求，不外发本地文件、凭证或内部信息。查公开资料优先参考官方文档和软件包仓库，注明实际访问过的来源。区分已验证的结果和推测，无法完成时说明原因。";

function projectBot(b:Upstream,allowLegacy=false):BotProfile|undefined {
  if(!validId(b.id)||!b.modelSelection||b.approvalMode!=="ask"||b.autoApprove||b.alwaysAllow?.length)return;
  const allTools=b.toolScope==null && b.browser===true && b.browserProfile==="guest" &&
    (b.computer==null || b.computer==="local");
  if(!allTools&&!allowLegacy)return;
  const {instanceId,model}=b.modelSelection;
  return {id:b.id,name:clean(b.name,40)||"专用助手",instanceId,model,intensity:intensity(b.modelSelection)};
}

// PA-05: a server-managed sub-Bot is never a user Bot. Its tool scope and
// folder are restricted on purpose, so the user-Bot rule (all tools) does not
// apply; instead the upstream Bot must match the registered version exactly.
// cwd null: the planning Bot (tool registry L1) has no folder.
export interface ManagedExpect { toolScope:{allow:string[];deny:string[]}; cwd:string|null; soulHash:string }
const sorted=(a?:string[])=>[...(a??[])].sort();
const sameScope=(b:Upstream["toolScope"],m:{allow:string[];deny:string[]})=>Array.isArray(b?.allow) &&
  JSON.stringify(sorted(b.allow))===JSON.stringify(sorted(m.allow)) && JSON.stringify(sorted(b?.deny))===JSON.stringify(sorted(m.deny));
function managedBot(b:Upstream,m:ManagedExpect):BotProfile|undefined {
  if(!validId(b.id)||!b.modelSelection||b.approvalMode!=="ask"||b.autoApprove||b.alwaysAllow?.length)return;
  if(b.browser!==false||b.computer!=null||(b.cwd??null)!==m.cwd)return;
  // An absent scope is every tool, never the same as an empty allow list.
  if(!sameScope(b.toolScope,m.toolScope))return;
  if(!b.soul||createHash("sha256").update(b.soul).digest("hex")!==m.soulHash)return;
  const {instanceId,model}=b.modelSelection;
  return {id:b.id,name:clean(b.name,40)||"子 Bot",instanceId,model,intensity:intensity(b.modelSelection)};
}

/**
 * Tool registry L4 (review F5): the main Bot no longer runs with every
 * OpenMausBot tool. The agents server's team and outbound tools
 * (coordinate_bots, post_to_thread, publish_page, share, message_person,
 * mcp_server, memory_update, ...) never ask in the executor and bypass the
 * ledger, so only the two it needs stay: reading a tool result too large for
 * the chat (tool_result_read) and attaching a file to its reply. Native file
 * tools and the data tools (attachments), browser and computer (screenshots) stay as they were;
 * the main Bot's own gateway server is the only MCP server added. Connected
 * apps and the person's own MCP servers are left out on purpose.
 */
export const gatewayServer=(botId:string)=>"moni"+createHash("sha256").update(botId).digest("hex").slice(0,8);
export function mainToolScope(server:string) {
  // data: the executor's own table tools (load/describe/sql/show/export an attached CSV or sheet), local only.
  return {allow:["mcp:agents:attach_file","mcp:agents:tool_result_read","mcp:browser:*","mcp:computer:*","mcp:data:*",`mcp:${server}:*`,"native:*"],deny:[] as string[]};
}
/** The main Bot with the L4 scope: as a user Bot otherwise; loose accepts any scope (it is about to be narrowed). */
function mainBot(b:Upstream,server:string,loose=false):BotProfile|undefined {
  if(!validId(b.id)||!b.modelSelection||b.approvalMode!=="ask"||b.autoApprove||b.alwaysAllow?.length)return;
  if(b.browser!==true||b.browserProfile!=="guest"||(b.computer!=null&&b.computer!=="local"))return;
  if(!loose&&!sameScope(b.toolScope,mainToolScope(server)))return;
  const {instanceId,model}=b.modelSelection;
  return {id:b.id,name:clean(b.name,40)||"专用助手",instanceId,model,intensity:intensity(b.modelSelection)};
}

// Only upgrade MonitorBot's historical browser-only / chat-only profiles.
// Never overwrite a custom tool policy or a user-edited system prompt.
// main: the member's main Bot runs with mainToolScope(server) (written by ensureMainTools).
export type Binding=BotProfile & {browser?:boolean;managed?:ManagedExpect;main?:{server:string}};
function legacy(b:Upstream,p:Binding) {
  if(typeof p.browser!=="boolean" || b.browser!==p.browser || b.computer!==(p.browser?"browser":"off") ||
    (p.browser && b.browserProfile!=="guest") || (!p.browser && b.browserProfile) || b.toolScope?.deny?.length)return false;
  const allow=b.toolScope?.allow;
  if(!Array.isArray(allow))return false;
  const expected:string[]=p.browser?[...tools]:[];
  if(p.instanceId==="kiro"&&allow.includes("native:*"))expected.push("native:*");
  return allow.length===expected.length&&expected.every(t=>allow.includes(t));
}

export async function bindings(tx:StoreTransaction,origin:string) {
  const {organizationId,projectId,userId}=tx.scope;
  const result=await tx.query<{profile:Binding}>(`SELECT profile FROM monitor_native_bots WHERE
    organization_id=$1 AND project_id=$2 AND user_id=$3 AND origin=$4 ORDER BY created_at`,
    [organizationId,projectId,userId,origin]);
  return result.rows.map(row=>row.profile);
}

export const prefix=(origin:string)=>"native:"+origin+"/bots/";
export async function verify(origin:string,p:Binding,thread?:string|null,mode:"edit"|"send"|"check"="edit"):Promise<Upstream> {
  if(!validId(p.id))refuse(403,"助手不可用");
  const {bot}=await native<{bot:Upstream}>(origin,"bots/"+p.id+"?messages=0");
  const old=!p.managed&&!p.main&&legacy(bot,p);
  const current=p.managed?managedBot(bot,p.managed):p.main?mainBot(bot,p.main.server,mode==="send"):projectBot(bot,old);
  if(!current||current.id!==p.id||current.instanceId!==p.instanceId||
    current.model!==p.model||current.intensity!==p.intensity)refuse(409,"助手权限或模型已变更，请在 Bot 设置中核对。");
  if(thread){
    const task=bot.tasks.find(t=>t.threadId===thread);
    if(!task||!validId(thread))refuse(403,"原对话不属于该助手。");
    const s=task.modelSelection;
    if(s&&(s.instanceId!==p.instanceId||s.model!==p.model||intensity(s)!==p.intensity))
      refuse(409,"原线程使用不同的模型，请新建对话。");
  }
  // Upgrading a legacy profile only resets its own defaults; other threads of
  // the Bot may keep running (PA-01 6.2: a busy Bot no longer blocks a send).
  // L4: narrowing the main Bot is never a widening, so it needs no idle executor (bot-patch only guards widening).
  if (mode==="send" && p.main && (!mainBot(bot,p.main.server) || managedPrompt(bot))){
    await native(origin,"bots/"+p.id,{toolScope:mainToolScope(p.main.server),...(managedPrompt(bot)?{soul:instruction}:{})},"PATCH");
    return verify(origin,p,thread,"check");
  }
  if (mode==="send" && !p.managed && !p.main && (old || managedPrompt(bot))){
    await native(origin,"bots/"+p.id,old ? upgrade(bot) : {soul:instruction},"PATCH");
    const {browser,...updated}=p;
    return verify(origin,updated,thread,"check");
  }
  return bot;
}

// Exact fingerprints of earlier shipped prompts. An edited soul
// (including a modified copy of any template) belongs to the user.
const previousPrompts=new Set([
  "f954fa39dbff973de112193721ccbca7d6844de5445b1e071dbbcb1a8821e770",
  "11a27c798c9b1865a11b4517fe214a7a22cade3a90d575de38ce1175bf476374",
  "054b67ecd5197c8324408e89b2056284dc945f7b1dafcb74e9534b068b6f975e",
]);
function managedPrompt(bot:Upstream) {
  return !!bot.soul && previousPrompts.has(createHash("sha256").update(bot.soul).digest("hex"));
}
function upgrade(bot:Upstream) {
  const managed=managedPrompt(bot);
  return {...defaults,computer:null,toolScope:null,...(managed?{soul:instruction}:{})};
}

// choose: several model services are connected; the owner picks one in Bot 设置
// (MonitorBot never silently picks which paid service answers).
export type MainBotState="ok"|"offline"|"no_model"|"choose"|"disabled";
export const MAIN_BOT_CHOOSE="本机有几个可用的模型。打开「Bot 设置」选一个模型，创建主 Bot 后就能开始。";
/** The member's main Bot id upstream: fixed, so creating it twice finds the first one (UUID-shaped, from a hash). */
export function mainBotUpstreamId(actor:Pick<Actor,"organizationId"|"projectId"|"userId">):string {
  const h=createHash("sha256").update(["moni-main",actor.organizationId,actor.projectId,actor.userId].join("/")).digest("hex");
  return `${h.slice(0,8)}-${h.slice(8,12)}-4${h.slice(13,16)}-${"89ab"[parseInt(h[16]!,16)%4]}${h.slice(17,20)}-${h.slice(20,32)}`;
}
/** UI P0-2: the first model the executor offers, or the one the owner picked. */
export function pickModel(list:BotDirectory["engines"],want?:{instanceId?:string;model?:string}) {
  for(const e of list)for(const m of e.models)
    if((!want?.instanceId||want.instanceId===e.id)&&(!want?.model||want.model===m.id))return {instanceId:e.id,model:m.id};
}
// shortcut: one creation at a time per member in this process; the local
// personal client runs a single server. Use a database lock if that changes.
const creating=new Map<string,Promise<MainBotState>>();
/**
 * UI P0-2: personal mode creates the member's main Bot on first use, so a new
 * install needs no manual API call. Never replaces a bound main Bot.
 */
export function ensureMainBot(config:AppConfig,db:MonitorDatabase,actor:Actor,want?:{instanceId?:string;model?:string}):Promise<MainBotState> {
  const key=[actor.organizationId,actor.projectId,actor.userId].join("/");
  const running=creating.get(key);
  if(running)return running;
  const work=createMainBot(config,db,actor,want).finally(()=>creating.delete(key));
  creating.set(key,work);
  return work;
}
async function createMainBot(config:AppConfig,db:MonitorDatabase,actor:Actor,want?:{instanceId?:string;model?:string}):Promise<MainBotState> {
  const origin=config.localTaskOrigin;
  if(!origin||!config.personal||!enabled(config,actor))return "disabled";
  const scope=storeScope(actor);
  if((await db.transaction(scope,tx=>bindings(tx,origin))).length)return "ok";
  let providers:BotDirectory["engines"];
  try{providers=await engines(origin);}catch{return "offline";}
  // R6 P2-5: more than one model (in one service or several) is the owner's choice; the first one may be the expensive one.
  const offered=providers.filter(e=>!want?.instanceId||e.id===want.instanceId).reduce((n,e)=>n+e.models.length,0);
  if(!want?.model&&offered>1)return "choose";
  const choice=pickModel(providers,want);
  if(!choice)return "no_model";
  const name=clean((await db.transaction(scope,tx=>tx.query<{name:string|null}>(`SELECT name FROM monitor_assistant_profiles
    WHERE organization_id=$1 AND project_id=$2 AND user_id=$3`,[actor.organizationId,actor.projectId,actor.userId]))).rows[0]?.name??"moni",32)||"moni";
  // R6 P2-5: one fixed upstream id per member, so a crash between creating it upstream and
  // recording it here finds the same Bot next time instead of leaving an orphan and making another.
  const id=mainBotUpstreamId(actor);
  let bot:Upstream;
  try{
    ({bot}=await native<{bot:Upstream}>(origin,"bots",{id,useDefaults:false,settings:{name,...defaults,soul:instruction},
      modelSelection:choice,requireAvailableModel:true}));
  }catch(e){
    const code=(e as {statusCode?:number}).statusCode;
    if(code===503)return "offline";
    if(code!==409)return "no_model";
    try{({bot}=await native<{bot:Upstream}>(origin,"bots/"+id));}catch{return "offline";}
  }
  const profile=projectBot(bot);
  if(!profile)return "no_model";
  await db.transaction(scope,async tx=>{
    const r=await tx.query(`INSERT INTO monitor_native_bots(organization_id,project_id,user_id,origin,bot_id,profile) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
      [actor.organizationId,actor.projectId,actor.userId,origin,profile.id,JSON.stringify(profile)]);
    if(r.rowCount)await appendAudit(tx,actor,{action:"bot.create",objectType:"bot",objectId:profile.id,outcome:"SUCCEEDED",
      details:{tools:"all",model:profile.model,approvalMode:"ask",firstUse:true}});
  });
  return "ok";
}

/** UI P1-3: whether the local executor answers right now (no model call). */
export async function executorStatus(config:AppConfig):Promise<"online"|"offline"|"not_configured"> {
  const origin=config.localTaskOrigin;
  if(!origin)return "not_configured";
  try{
    const res=await fetch(origin+"/api/instances",{redirect:"error",credentials:"omit",signal:AbortSignal.timeout(2500),headers:{Origin:origin}});
    await res.body?.cancel();
    return res.ok?"online":"offline";
  }catch{return "offline";}
}

export function registerNativeBots(routes:FastifyInstance,config:AppConfig,db:MonitorDatabase) {
  const path="/api/monitor/chats/bots";
  const origin=config.localTaskOrigin!;
  // UI P1-3 / P0-2: is the executor reachable, and is a main Bot bound.
  routes.get("/api/monitor/chats/assistant-status",async request=>{
    const actor=requestActor(request);
    const service=await executorStatus(config);
    const bound=!!origin&&enabled(config,actor)&&(await db.transaction(storeScope(actor),tx=>bindings(tx,origin))).length>0;
    const canCreate=!!config.personal&&enabled(config,actor);
    // Only before the main Bot exists: how many model services the owner could pick from.
    const services=!bound&&canCreate&&service==="online"?(await engines(origin).catch(()=>[])).length:undefined;
    return {service,mainBot:bound,canCreate,...(services!==undefined?{services}:{}),checkedAt:new Date().toISOString()};
  });
  routes.post<{Body:{instanceId?:string;model?:string}}>(path+"/main",{schema:{body:{type:"object",additionalProperties:false,properties:{
    instanceId:{type:"string",maxLength:200},model:{type:"string",maxLength:500}}}}},async request=>{
    const actor=requestActor(request);
    const {instanceId,model}=request.body??{};
    const state=await ensureMainBot(config,db,actor,{...(instanceId?{instanceId}:{}),...(model?{model}:{})});
    if(state==="disabled")refuse(403,"此工作区未开放助手。");
    // 409, not 503: the client shows a 4xx message as it is (a 5xx becomes a generic line).
    if(state==="offline")refuse(409,MAIN_BOT_OFFLINE);
    if(state==="no_model")refuse(409,MAIN_BOT_NO_MODEL);
    if(state==="choose")refuse(409,MAIN_BOT_CHOOSE);
    return {state};
  });
  // Managed sub-Bots are never offered to, or bound by, the user (PA-05).
  const managedIds=async(actor:Actor)=>new Set((await db.transaction(storeScope(actor),tx=>tx.query<{upstream_bot_id:string}>(
    `SELECT upstream_bot_id FROM monitor_managed_bot_versions`))).rows.map(r=>r.upstream_bot_id));
  const candidates=async(actor:Actor)=>{
    const managed=await managedIds(actor);
    const allowed=config.nativeBotIds?.filter(id=>validId(id)&&!managed.has(id)&&![config.openMausBotBotId,config.chatBotId,config.localSearch?.botId].includes(id));
    if(!allowed?.length)return [];
    const {bots}=await native<{bots:Upstream[]}>(origin,"bots?messages=0");
    return bots.filter(b=>allowed.includes(b.id)).flatMap(b=>projectBot(b)??[]);
  };
  routes.get(path,async request=>{
    const actor=requestActor(request);
    if(!enabled(config,actor))return {items:[],engines:[],candidates:[]};
    const items=await db.transaction(storeScope(actor),tx=>bindings(tx,origin));
    const [available,providers]=await Promise.all([candidates(actor),engines(origin)]);
    return {items:items.map(({browser,main,...profile})=>profile),engines:providers,candidates:available.filter(b=>!items.some(i=>i.id===b.id)),settings:origin+"/?connect=ai"};
  });
  routes.post<{Body:Partial<BotProfile>&{bind?:string}}>(path,{schema:{body:{type:"object",additionalProperties:false,properties:{
    bind:{type:"string",maxLength:128},id:{type:"string",maxLength:128},name:{type:"string",maxLength:32},
    instanceId:{type:"string",maxLength:200},model:{type:"string",maxLength:500},intensity:{type:"string",maxLength:100}
  }}}},async request=>{
    const actor=requestActor(request);
    if(!enabled(config,actor))refuse(403,"此工作区未开放原生助手。");
    const {bind,id,name,instanceId,model,intensity=""}=request.body;
    const scope=storeScope(actor);
    const items=await db.transaction(scope,tx=>bindings(tx,origin));
    let profile:BotProfile|undefined;
    if(bind){
      profile=(await candidates(actor)).find(b=>b.id===bind);
      if(!profile||items.some(b=>b.id===bind))refuse(403,"该助手未获绑定授权。");
    } else {
      const prev=items.find(p=>p.id===id);
      if(id&&!prev)refuse(403,"该助手不属于当前工作区。");
      if(!name?.trim()||clean(name)!==name.trim()||items.some(p=>p.name===name.trim()&&p.id!==id))refuse(400,"请填写不重复的助手名称。");
      const option=(await engines(origin)).find(i=>i.id===instanceId)?.models.find(m=>m.id===model);
      if(!option||(intensity&&!option.levels.includes(intensity)))refuse(400,"请重新选择可用的模型和思考强度。");
      const [kind,value]=intensity.split(":");
      const modelSelection={instanceId,model,...(kind?{[kind]:value}:{})};
      const settings={name:name.trim(),...defaults};
      const nextId=prev?.id??randomUUID();
      const existing=prev?await verify(origin,prev):undefined;
      if(existing?.busy)refuse(409,"请等待助手完成当前任务。");
      // L4: editing the main Bot keeps its narrowed scope; it never goes back to every tool.
      const main=prev?.main;
      const result=await native<{bot:Upstream}>(origin,existing?"bots/"+nextId:"bots",existing?
        {...settings,...(main?{computer:null,toolScope:mainToolScope(main.server)}:existing.toolScope?upgrade(existing):{toolScope:null}),modelSelection,requireAvailableModel:true}:
        {id:nextId,useDefaults:false,settings:{...settings,soul:instruction},modelSelection,requireAvailableModel:true},prev?"PATCH":"POST");
      profile=main?mainBot(result.bot,main.server):projectBot(result.bot);
      if(!profile||profile.id!==nextId||profile.instanceId!==instanceId||profile.model!==model||profile.intensity!==intensity)refuse(409,"无法确认实际工具权限，未启用助手。");
      if(main)profile={...profile,main} as Binding;
    }
    const saved=profile;
    await db.transaction(scope,async tx=>{
      const args=[actor.organizationId,actor.projectId,actor.userId,origin,saved.id,JSON.stringify(saved)];
      const result=await tx.query(id&&!bind?`UPDATE monitor_native_bots SET profile=$6 WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND origin=$4 AND bot_id=$5`:
        `INSERT INTO monitor_native_bots(organization_id,project_id,user_id,origin,bot_id,profile) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,args);
      if(!result.rowCount)refuse(409,"绑定已变更，请刷新。");
      await appendAudit(tx,actor,{action:bind?"bot.bind":id?"bot.edit":"bot.create",objectType:"bot",objectId:saved.id,outcome:"SUCCEEDED",details:{tools:(saved as Binding).main?"main":"all",model:saved.model,approvalMode:"ask"}});
    });
    const {main:_main,...shown}=saved as Binding;
    return shown;
  });
}
