import { createHmac } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { AppConfig } from "../../config.ts";
import type { Actor } from "../../monitor/domain.ts";
import {enabled, bindings, prefix} from "./native-bots.ts";
import { plannerOf, routerOf } from "../../monitor/managed-bots/planner.ts";
import { assistantName } from "../../monitor/tasks.ts";
import { registerUpstreamSessions } from "./upstream-sessions.ts";

import type { MonitorDatabase } from "../../monitor/store/database.ts";
import type { BotTask, ChatAnchor } from "../../../web/monitor/src/bot-task.ts";
import { errorBody, requestActor, storeScope } from "./shared.ts";
import { activity, interruptedTurn, withReplyEvidence, taskText, conclusion, key, runs, scopedLines, stamp, stateOf, validId,
  type Assignment, type Job, type Line, type Run, type Source } from "./task-model.ts";
import { goals, schedules, type Routines } from "./task-receipts.ts";
import { modelLine } from "../../../web/monitor/src/model-labels.ts";

export interface Task {
  threadId: string; title?: string; activity?: string; busy?: boolean;
  createdAt: number; updatedAt: number;
  modelSelection?: { instanceId?: string; model?: string; effort?: string; variant?: string };
}

export async function read<T>(origin: string, path: string): Promise<T> {
  const response = await fetch(origin + "/api" + path, {
    method: "GET", headers: { Origin: origin }, signal: AbortSignal.timeout(6000),
    redirect: "error", credentials: "omit",
  });
  if (!response.ok) throw Error("Task read failed");
  return response.json() as Promise<T>;
}

export async function catalog(config:AppConfig,db:MonitorDatabase,actor:Actor) {
  const bots=new Map<string,string>();
  if (config.openMausBotBotId) bots.set(config.openMausBotBotId,"监控助手");
  if (config.chatBotId) bots.set(config.chatBotId,"对话助手");
  if (config.localSearch) bots.set(config.localSearch.botId,"搜索助手");
  const {managed,subs,name,main:recorded}=await db.transaction(storeScope(actor),async tx=>({
    managed:await bindings(tx,config.localTaskOrigin!),
    // The member's sub-Bots (managed by the main Bot), so their own threads can be read too.
    subs:(await tx.query<{upstream_bot_id:string;name:string}>(`SELECT v.upstream_bot_id,b.name FROM monitor_managed_bot_versions v
        JOIN monitor_managed_bots b ON b.id=v.managed_bot_id
       WHERE v.organization_id=$1 AND v.project_id=$2 AND v.user_id=$3 AND v.status NOT IN ('CREATING','RECLAIMED','UNKNOWN')
       ORDER BY v.created_at DESC LIMIT 100`,[actor.organizationId,actor.projectId,actor.userId])).rows,
    name:await assistantName(tx),
    main:(await tx.query<{main_bot_id:string|null}>(`SELECT main_bot_id FROM monitor_assistant_profiles
      WHERE organization_id=$1 AND project_id=$2 AND user_id=$3`,[actor.organizationId,actor.projectId,actor.userId])).rows[0]?.main_bot_id}));
  // The main Bot speaks as the member's chosen name (a local preference), not its upstream name.
  const main=recorded ?? managed[0]?.id;
  for(const bot of managed)bots.set(bot.id,bot.id===main?name:bot.name);
  for(const s of subs)if(!bots.has(s.upstream_bot_id))bots.set(s.upstream_bot_id,s.name);
  // Tool registry L1: plans run on the main Bot's planning Bot, so its threads (安排) are the member's too.
  const mainProfile=managed.find(p=>p.id===main);
  const planner=mainProfile?plannerOf(mainProfile).id:undefined;
  if(planner)bots.set(planner,name+"·规划");
  // Memory line (design §8): the shared routing planner speaks as the assistant (ROUTER_SOUL), so it is listed by that name.
  const router=mainProfile?routerOf(mainProfile).id:undefined;
  if(router)bots.set(router,name);
  const own=new Set([...managed.map(p=>p.id),...subs.map(s=>s.upstream_bot_id),...(planner?[planner]:[]),...(router?[router]:[])]);
  const models=new Map<string,string>();
  const busy=new Set<string>();
  const selections=new Map<string,NonNullable<Task["modelSelection"]>>();
  const names=readEngineNames(config.localTaskOrigin!);
  const pages=await Promise.allSettled([...bots].map(async ([botId,bot])=>{
    if (!validId(botId)) throw Error("Invalid bot");
    const result=await read<{bot:{id:string;mainThreadId?:string;tasks:Task[]}}>(config.localTaskOrigin!,"/bots/"+botId+"?messages=0");
    if (result.bot.id!==botId) throw Error("Bot mismatch");
    return result.bot.tasks.filter(t=>!(own.has(botId)&&t.threadId===result.bot.mainThreadId&&t.title==="Main"&&t.activity==="idle"&&t.createdAt===t.updatedAt)).map(t=>{
      if (t.modelSelection?.model) selections.set(t.threadId,t.modelSelection);
      if (t.busy) busy.add(t.threadId);
      if (!validId(t.threadId) || !stamp(t.createdAt) || !stamp(t.updatedAt)) throw Error("Invalid task");
      const state=stateOf(t.busy && (!t.activity || t.activity==="idle")?"working":t.activity);
      const task:BotTask={id:key(botId,t.threadId),bot,title:taskText(t.title) || "任务记录",
        state,summary:conclusion(state),kind:"线程",createdAt:t.createdAt,updatedAt:t.updatedAt};
      return {botId,task,thread:t.threadId};
    });
  }));
  await names;
  for (const [thread,s] of selections) models.set(thread,modelLabel(s));
  let partial=false;
  const allowed=new Map<string,Source>();
  const duplicates=new Set<string>();
  const visibleBots=new Map<string,string>();
  pages.forEach((page,i)=>{
    const [id,label]=[...bots][i]!;
    // The planning Bot exists only once something was planned: its absence hides nothing.
    if (page.status==="rejected") { if(id!==planner&&id!==router)partial=true; return; }
    visibleBots.set(id,label);
    for (const source of page.value) {
      if (allowed.has(source.thread)) duplicates.add(source.thread);
      allowed.set(source.thread,source);
    }
  });
  for (const thread of duplicates) {partial=true;allowed.delete(thread);}
  return {allowed,partial,bots:visibleBots,origin:config.localTaskOrigin!,models,busy};
}
/** The services' own names (instance id -> display name), from the last read; an unread id keeps its id. */
const engineNames=new Map<string,string>();
async function readEngineNames(origin:string) {
  try {
    const {instances}=await read<{instances?:{instanceId?:unknown;displayName?:unknown}[]}>(origin,"/instances");
    for (const i of instances ?? []) if (typeof i.instanceId==="string" && typeof i.displayName==="string" && i.displayName.trim())
      engineNames.set(i.instanceId,i.displayName.trim().slice(0,60));
  } catch { /* names stay as last read */ }
}
/** Final verify P2-1: "Kiro · claude-sonnet-5.5 · 高", said as Bot 设置 and the design draft say it. */
export function modelLabel(s:NonNullable<Task["modelSelection"]>,names:ReadonlyMap<string,string>=engineNames) {
  return modelLine(names.get(s.instanceId ?? "") ?? s.instanceId ?? "",s.model ?? "",s.effort ?? s.variant ?? "").slice(0,120);
}
type Catalog=Awaited<ReturnType<typeof catalog>>;
const plans=async (c:Catalog)=>schedules(await read<Routines>(c.origin,"/routines"),c.allowed,c.bots);
const longGoals=(c:Catalog,s:Source)=>goals(s,cursor=>read(c.origin,"/threads/"+s.thread+"/goals?limit=100"+(cursor?"&before="+cursor:"")));

// Task creation is a server timestamp. Query that history, then pin the exact
// root by digest on every read. Never reuse the latest job for another root.
async function history(c:Catalog,s:Source) {
  const job=await read<Job>(c.origin,"/threads/"+s.thread+"/job?since="+s.task.createdAt);
  const items=runs(s,job,c.allowed);
  const peers=job.nodes;
  const candidates=items.map(interruptedTurn).filter(n=>n!==undefined);
  if (!candidates.length) return {items,peers};
  // One bounded read per affected thread, shared by all of its runs. A request
  // may precede its assignment and be the last message on the preceding page.
  const earliest=Math.min(...candidates.map(n=>n.createdAt ?? n.startedAt!));
  try {
    const {lines}=await messageWindow(c,s.thread,undefined,(lines,first)=>
      first.at<earliest && lines.every(l=>l.at<earliest || !l.requestMessageId ||
        lines.some(q=>q.id===l.requestMessageId)));
    return {items:items.map(r=>withReplyEvidence(r,lines,peers)),peers,lines};
  } catch {
    return {items,peers,partial:true};
  }
}
function fallback(s:Source):Run {
  return {task:s.task,nodes:[],warning:"未能确认具体运行，以下仅为线程活动。"};
}

async function list(c:Catalog) {
  const items:BotTask[]=[];
  let partial=c.partial;
  const queue=[...c.allowed.values()];
  const until=Date.now()+8000;
  async function worker() {
    while (queue.length) {
      const s=queue.pop()!;
      if (Date.now()>until) {partial=true;items.push(s.task);continue;}
      const [jobs,targets]=await Promise.allSettled([history(c,s),longGoals(c,s)]);
      if (jobs.status==="rejected" || jobs.value.partial || targets.status==="rejected") partial=true;
      const found=jobs.status==="fulfilled"?jobs.value.items:[];
      const goalsFound=targets.status==="fulfilled"?targets.value:[];
      if (!found.length && !goalsFound.length) items.push(s.task);
      for (const run of [...found,...goalsFound]) items.push(run.task);
    }
  }
  await Promise.all([plans(c).then(rows=>{for(const row of rows)items.push(row.task);}).catch(()=>{partial=true;}),
    ...Array.from({length:5},worker)]);
  items.sort((a,b)=>b.updatedAt-a.updatedAt || a.id.localeCompare(b.id));
  return {items,...(partial?{warning:"部分任务记录暂不可用，请刷新重试"}:{})};
}

// Search uses the local chat turn UUID as sendId. Ordinary Bot API messages
// require the exact configured binding, thread and an unambiguous local turn.
async function chatAnchor(db:MonitorDatabase,actor:Actor,config:AppConfig,s:Source,lines:Line[]):Promise<ChatAnchor|undefined> {
  const users=lines.filter(l=>l.role==="user" && l.kind==="text");
  const user=users.length===1?users[0]:undefined;
  if (!user?.text) return;
  const search=s.botId===config.localSearch?.botId && config.localSearch?.origin===config.localTaskOrigin;
  const target=config.openMausBotBaseUrl?new URL(config.openMausBotBaseUrl).origin:"unix:"+config.openMausBotSocketPath;
  const binding=target+"/bots/"+encodeURIComponent(s.botId);
  if (search && !validId(user.sendId)) return;
  return db.transaction(storeScope(actor),async tx=>{
    const matches=await tx.query<ChatAnchor>(
      `SELECT c.id AS "chatId",t.id AS "turnId" FROM monitor_chats c JOIN monitor_chat_turns t
        ON (c.organization_id,c.project_id,c.user_id,c.id)=(t.organization_id,t.project_id,t.user_id,t.chat_id)
       WHERE c.organization_id=$1 AND c.project_id=$2 AND c.user_id=$3
         AND ((t.message=$4
         AND (($5::boolean AND t.id::text=$6) OR (t.id::text=$6 AND c.thread_id=$7 AND c.bot_id=$10) OR (NOT $5 AND c.thread_id=$7 AND c.bot_id=$8
           AND abs(extract(epoch FROM t.created_at)*1000 - $9::numeric)<45000)))
         OR (NOT $5 AND EXISTS (SELECT 1 FROM monitor_goal_runs g
           WHERE g.organization_id=c.organization_id AND g.project_id=c.project_id AND g.user_id=c.user_id
             AND g.chat_id=c.id AND g.id=t.id AND g.thread_id=$7 AND g.bot_binding=$8
             AND right($4,length(g.target))=g.target)))
       LIMIT 2`,[actor.organizationId,actor.projectId,actor.userId,user.text,search,user.sendId ?? "",s.thread,binding,user.at,prefix(config.localTaskOrigin!)+s.botId]);
    return matches.rows.length===1 ? matches.rows[0]:undefined;
  });
}

interface Page {messages:Line[];hasMore?:boolean}
async function messageWindow(c:Catalog,thread:string,before:string|undefined,
  enough:(lines:Line[],first:Line)=>boolean) {
  const seen=new Set<string>();
  const cursors=new Set<string>();
  const lines:Line[]=[];
  let cursor=before;
  // Skip pages for later runs without returning their activity. Bound work per request.
  for (let i=0;i<5;i++) {
    if (cursor) cursors.add(cursor);
    const page=await read<Page>(c.origin,"/threads/"+thread+"/messages?limit=100"+(cursor?"&before="+cursor:""));
    // Upstream orders equal timestamps by message id. Keep that order for ties.
    const first=page.messages.reduce<Line|undefined>((oldest,l)=>
      !oldest || l.at<oldest.at ? l : oldest,undefined);
    cursor=page.hasMore?first?.id:undefined;
    if (page.hasMore && (!validId(cursor) || cursors.has(cursor))) throw Error("Invalid page");
    for (const l of page.messages) {
      if (!validId(l.id) || !stamp(l.at) || seen.has(l.id)) continue;
      seen.add(l.id);
      lines.push(l);
    }
    if (!cursor || !first || enough(lines,first)) break;
  }
  return {lines,cursor};
}

async function steps(c:Catalog,thread:string,selected:Assignment|undefined,peers:Assignment[],before?:string) {
  const start=selected?.createdAt ?? selected?.startedAt;
  let {lines,cursor}=await messageWindow(c,thread,before,(rows,first)=>
    !selected || (stamp(start) && first.at<start && !selected.requestMessageId) ||
    scopedLines(rows,selected,peers).length>0);
  if (stamp(start) && !selected?.requestMessageId && lines.some(l=>l.at<start)) cursor=undefined;
  return projectSteps(lines,selected,peers,cursor);
}
function projectSteps(lines:Line[],selected:Assignment|undefined,peers:Assignment[],cursor?:string) {
  const filtered=selected?scopedLines(lines,selected,peers):lines;
  filtered.sort((a,b)=>a.at-b.at);
  return {filtered,entries:filtered.flatMap(activity),...(cursor?{before:cursor}:{})};
}

export function registerBotTasks(routes:FastifyInstance,config:AppConfig,db:MonitorDatabase) {
  const path="/api/monitor/chats/bot-tasks";
  // Opaque, node-specific continuation. Do not expose native message IDs or
  // accept arbitrary upstream cursors. An expired page can be read from the top.
  const pages = new Map<string,{scope:string;before:string;request?:string}>();
  const invalidCursor = errorBody("BAD_REQUEST","记录位置已失效，请刷新记录");
  routes.get(path,async request=>{
    if (!enabled(config,requestActor(request))) return {items:[],warning:"暂未连接任务服务"};
    return list(await catalog(config,db,requestActor(request)));
  });
  routes.get<{Params:{id:string};Querystring:{before?:string;node?:string}}>(path+"/:id",async (request,reply)=>{
    const actor=requestActor(request);
    const missing=()=>reply.code(404).send(errorBody("NOT_FOUND","任务不存在或不可见"));
    const unavailable=()=>reply.code(502).send(errorBody("UPSTREAM_UNAVAILABLE","暂时无法读取任务详情，请重试"));
    if (!enabled(config,actor)) return missing();
    const {before,node}=request.query;
    if ((before!==undefined && !validId(before)) || (node!==undefined && !validId(node)))
      return reply.code(400).send(errorBody("BAD_REQUEST","记录位置无效"));
    const {id}=request.params;
    if (!/^(?:plan\.[a-f0-9]{32}|[a-f0-9]{32}(?:\.[a-f0-9]{32})?)$/.test(id)) return missing();
    try {
      const c=await catalog(config,db,actor);
      if (id.startsWith("plan.")) {
        const plan=(await plans(c)).find(r=>r.task.id===id);
        return plan && !node && !before?{...plan,entries:[]}:missing();
      }
      const s=[...c.allowed.values()].find(v=>v.task.id===id.split(".")[0]);
      if (!s) return c.partial?unavailable():missing();
      let run:Run|undefined;
      let peers:Assignment[]=[];
      let replyLines:Line[]|undefined;
      if (id===s.task.id) run=fallback(s);
      else {
        const jobs=await history(c,s).catch(()=>undefined);
        peers=jobs?.peers ?? [];
        run=jobs?.items.find(r=>r.task.id===id);
        if (run?.task.state==="已回复") replyLines=jobs?.lines;
        if (!run) {
          const goal=(await longGoals(c,s)).find(r=>r.task.id===id);
          if (goal && !node && !before) return {...goal,entries:[]};
          return jobs?missing():unavailable();
        }
      }
      const {task,nodes,warning,assignments}=run;
      const selected=assignments?.get(node ?? nodes[0]!.id);
      if ((node || assignments) && !selected) return missing();
      const thread=selected?.threadId ?? s.thread;
      if (!c.allowed.has(thread)) return missing();
      if (selected && thread!==s.thread) {
        const other=await history(c,c.allowed.get(thread)!);
        peers=[...peers,...other.peers];
      }
      const scope=key(actor.organizationId,actor.projectId,actor.userId,id,selected?.id ?? "",thread);
      const earlier=before ? pages.get(before) : undefined;
      if (before && earlier?.scope!==scope) return reply.code(400).send(invalidCursor);
      const n=selected && earlier?.request ? {...selected,requestMessageId:earlier.request} : selected;
      const {filtered,entries,before:cursor}=replyLines && !earlier
        ? projectSteps(replyLines,n,peers)
        : await steps(c,thread,n,peers,earlier?.before);
      let next:string|undefined;
      if (cursor) {
        const refs=new Set(filtered.map(l=>l.requestMessageId).filter(validId));
        const request=n?.requestMessageId ?? (refs.size===1 ? [...refs][0] : undefined);
        next=createHmac("sha256",config.sessionSecret).update(key(scope,cursor,request ?? "")).digest("hex");
        if (pages.size>=2048) pages.delete(pages.keys().next().value!);
        pages.set(next,{scope,before:cursor,...(request?{request}:{})});
      }
      const origin=selected && !selected.parentId ? await chatAnchor(db,actor,config,s,filtered):undefined;
      return {task,nodes,entries,...(next?{before:next}:{}),...(origin?{origin}:{}),...(warning?{warning}:{})};
    } catch { return unavailable(); }
  });
  registerUpstreamSessions(routes,config,db);
}
