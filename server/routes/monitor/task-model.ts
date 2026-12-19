import { cardState, type OptionCard } from "../../monitor/adapters/openmausbot/cards.ts";
import { presentReply, serviceText } from "./assistant-profile.ts";
import { createHash } from "node:crypto";
import type { BotTask, TaskActivity, TaskNode } from "../../../web/monitor/src/bot-task.ts";

export const key = (...parts: string[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0,32);
export const validId = (id: unknown): id is string => typeof id === "string" && /^[\w-]{1,128}$/.test(id);
export const stamp = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x) && x >= 0 && x < 8640000000000000;
export function clean(text: unknown, max = 280) {
  if (typeof text !== "string" || /^\s*[{[]/.test(text) || /(?:\bsk-|bak_|bearer\s|password|secret|token|api[_ -]?key|authorization|cookie|密钥|密码|令牌|凭证|-----BEGIN|[a-z0-9_-]{36,})/i.test(text)) return "";
  return text.replace(/(?:https?|file):\/\/\S+|\/(?:Users|home|var|tmp)\/\S+|\b1[3-9]\d{9}\b|\b(?:\d{1,3}\.){3}\d{1,3}\b|\b[\w.+-]+@[\w.-]+\.\w+\b/gi,"[已隐藏]")
    .replace(/open[\s_-]*maus[\s_-]*bot/gi,"助手").replace(/\s+/g," ").trim().slice(0,max);
}
// Task content is already scoped to the authorised local viewer. Keep the
// original text, including line breaks, URLs and paths, for the detail view.
export const taskText=(value:unknown)=>typeof value==="string"?value:"";
const labels = new Map(Object.entries({
  queued:"已派发", resume:"已派发", dispatched:"已派发", working:"执行中", running:"执行中",
  "parked.computer":"执行中", waiting:"等待协作", needs_input:"等你决定", "needs-input":"等你决定",
  "waiting-on-you":"等你决定", completed:"已完成", failed:"失败", dead:"失败", cancelled:"已取消",
  stopped:"已停止", stalled:"进度停滞", "no-signal":"进度停滞", blocked:"受阻", paused:"已暂停",
  "limit-reached":"已达上限", missed:"错过执行",
}));
export const stateOf = (s?: string) => labels.get(s ?? "") ?? "状态未知";
export const conclusion = (state: string) => {
  switch (state) {
    case "已完成": return "已完成，未记录结果";
    case "失败": return "执行失败，未记录原因";
    case "等你决定": return "等你回答或决定要不要授权";
    case "已派发": return "已派发，等待开始执行";
    case "执行中": return "正在执行，尚未返回结果";
    case "等待协作": return "正在等待协作任务返回";
    case "进度停滞": return "暂未收到新的执行进度";
    case "状态未知": return "仅有线程活动，未确认运行结果";
    default: return state + "，未记录结果";
  }
};
export interface Source { botId:string; thread:string; task:BotTask }
export interface Assignment {
  id:string; parentId?:string; rootId:string; threadId:string; botId?:string; botName?:string;
  status:string; outcome?:string; outcomeDetail?:string; result?:string; question?:string; awaited?:boolean;
  executions?:number; createdAt?:number; startedAt?:number; finishedAt?:number; threadTitle?:string;
  turnId?:string; requestMessageId?:string;
}
export interface Job {
  threadId:string; state:string; reason?:string; conversation?:{queued?:number;busy?:boolean}; nodes:Assignment[]; roots:string[]; hidden?:number;
  counts?:Record<string,number>; needsInput?:{id:string;question?:string}[];
}
export interface Run {
  task:BotTask;
  nodes:TaskNode[];
  warning?:string;
  assignments?:Map<string,Assignment>;
}
const ended = (s:string) => ["completed","failed","cancelled"].includes(s);
const start = (a:Assignment) => a.createdAt ?? a.startedAt;
export function toolScopeFailure(n:Assignment) {
  if(n.status!=="failed"||n.outcome!=="provider_error")return;
  if(n.result?.includes("native tool selection is not supported by this engine"))
    return n.result.startsWith("Kiro:") ? "Kiro 不支持当前工具限制，请在 Bot 设置中重新保存助手" :
      "所选引擎不支持当前工具限制，请在 Bot 设置中更换服务";
}
const outcomes = new Map(Object.entries({provider_error:"模型服务返回错误", stopped:"执行已停止", stalled:"长时间没有进展", timeout:"执行超时", timed_out:"执行超时"}));

// The coordinator uses this exact fallback when closing a direct turn without
// an outcome. It is not a diagnostic from the model provider.
function interrupted(n:Assignment) {
  return n.status==="failed" && n.outcome==="provider_error" &&
    n.result==="The coordinated turn was interrupted" && !n.outcomeDetail;
}

export function runs(source:Source, job:Job, allowed:Map<string,Source>): Run[] {
  if (job.threadId !== source.thread || !Array.isArray(job.nodes) || !Array.isArray(job.roots)) throw Error("Invalid job");
  const ids = new Set<string>();
  const children = new Map<string,Assignment[]>();
  const scopes = new Set(job.roots);
  for (const n of job.nodes) {
    if (!validId(n.id) || ids.has(n.id)) throw Error("Invalid node");
    ids.add(n.id);
    if (n.parentId) {
      if (!children.has(n.parentId)) children.set(n.parentId,[]);
      children.get(n.parentId)!.push(n);
    }
  }
  const owns = (n:Assignment) => allowed.has(n.threadId) && (n.botId===undefined || allowed.get(n.threadId)?.botId === n.botId);
  const roots = job.nodes.filter(n => scopes.has(n.id) && !n.parentId && n.id === n.rootId && n.threadId === source.thread && owns(n));
  const incomplete = !!job.hidden || Object.values(job.counts ?? {}).reduce((a,b)=>a+b,0)>ids.size;
  return roots.map(root => {
    const assignments = new Map<string,Assignment>();
    const nodes:TaskNode[] = [];
    const taskId = source.task.id + "." + key("run",root.id);
    let restricted = incomplete;
    function add(n:Assignment, depth:number) {
      if (n.rootId !== root.id || !owns(n) || depth>64) { restricted=true; return; }
      const id = key(taskId,n.id);
      assignments.set(id,n);
      const need = job.needsInput?.find(v=>v.id===n.id);
      const state = need && !ended(n.status) ? "等你决定" : stateOf(n.status);
      const result = (state==="等你决定" && (taskText(need?.question) || taskText(n.question))) || taskText(n.outcomeDetail) ||
        (interrupted(n) && "任务协调中断") ||
        (n.status==="failed" && n.result?.startsWith("Stopped because the tool call ") && n.result.includes("wasn't allowed") && "工具请求未获授权") || toolScopeFailure(n) || (n.status==="failed" && outcomes.get(n.outcome ?? "")) || taskText(n.result);
      const owner = allowed.get(n.threadId)!.task.bot;
      const bot = n.botName && !/(?:open)?mausbot/i.test(n.botName) ? n.botName : owner;
      nodes.push({
        id, ...(n.parentId ? {parent:key(taskId,n.parentId)}:{}),
        title:taskText(n.threadTitle) || allowed.get(n.threadId)!.task.title,
        bot,
        state, result:presentReply(result,bot) || (ended(n.status) ? "未记录结果" : conclusion(state)), hasSteps:true,
        ...(typeof n.awaited==="boolean" ? {awaited:n.awaited}:{}),
        ...(stamp(n.startedAt)?{startedAt:n.startedAt}:{}), ...(stamp(n.finishedAt)?{finishedAt:n.finishedAt}:{}),
      });
      for (const child of children.get(n.id) ?? []) add(child,depth+1);
    }
    add(root,0);
    const main = nodes[0]!;
    if (job.nodes.some(n=>n.rootId===root.id && !assignments.has(key(taskId,n.id)))) restricted=true;
    const only = scopes.size===1 && !restricted;
    const failed = nodes.slice(1).find(n=>n.state==="失败");
    const waiting = nodes.find(n=>n.state==="等你决定");
    const active = nodes.slice(1).find(n=>n.awaited!==false && ["执行中","等待协作","已派发"].includes(n.state));
    let state = main.state;
    let summary = main.result==="未记录结果" ? conclusion(state) : main.result;
    if (failed) {
      state="子任务失败";
      summary=failed.bot+" 的子任务失败 · "+failed.result;
    } else if (waiting || (only && job.state==="needs-input")) {
      state="等你决定";
      summary=(waiting?.result!==conclusion(state) && waiting?.result) || (only && taskText(job.reason)) || conclusion(state);
    } else if (only && ["failed","stalled"].includes(job.state) && (!ended(root.status) || root.status==="completed")) {
      state=stateOf(job.state);
      summary=taskText(job.reason) || conclusion(state);
    } else if (active && !["failed","cancelled"].includes(root.status)) {
      state="执行中";
      summary="正在等待"+active.bot+"处理「"+active.title+"」";
    } else if (restricted && state==="已完成") {
      state="状态未知"; summary="主任务已完成，部分子任务不可见";
    } else if (only && job.state==="running" && root.status==="completed") {
      state="执行中"; summary="主任务已返回，等待本次运行结束";
    } else if (only && root.status==="waiting" && job.state==="completed") {
      state="已完成"; summary=taskText(root.result) || conclusion(state);
    } else if (only && state==="执行中" && taskText(job.reason)) {
      summary=taskText(job.reason);
    }
    if (only && summary===conclusion(state) && taskText(job.reason) && state!=="已完成") summary=taskText(job.reason);
    const created = start(root);
    const updated = Math.max(...nodes.map(n=>n.finishedAt ?? n.startedAt ?? 0));
    const task:BotTask = {...source.task, id:taskId, kind:"运行", bot:main.bot, state,summary:presentReply(summary,main.bot),
      createdAt:stamp(created)?created:source.task.createdAt,
      updatedAt:ended(root.status) && updated ? updated : source.task.updatedAt};
    return {task,nodes,assignments,...(restricted?{warning:"部分子任务不可见或记录不完整"}:{})};
  });
}

export interface Line {
  id:string; at:number; kind:string; role:string; turnId?:string; requestMessageId?:string;
  via?:string; turnTerminal?:boolean; turnSucceeded?:boolean; sendId?:string; text?:string;
  parentId?:string; card?:OptionCard;
  tool?:{name?:string; summary?:string; ok?:boolean; input?:string; output?:string; clipped?:boolean;
    step?:{activity?:string;target?:string;detail?:string}};

}

// Coordinator assignment IDs and provider turn IDs are different. Prefer explicit
// links. Otherwise accept only an exclusive time interval and one request chain.
export function scopedLines(lines:Line[], n:Assignment, peers:Assignment[]) {
  const begin = start(n);
  const end = n.finishedAt ?? Infinity;
  const same = peers.filter(p=>p.threadId===n.threadId && p.id!==n.id);
  const overlaps = !stamp(begin) || same.some(p=> (start(p) ?? 0)<=end && (p.finishedAt ?? Infinity)>=begin);
  const window = lines.filter(l=>stamp(begin) && l.at>=begin && l.at<=end);
  const foreign = new Set(same.flatMap(p=>[p.id,p.turnId,p.requestMessageId]).filter(Boolean));
  const links = new Set(window.flatMap(l=>l.requestMessageId ? [l.requestMessageId]:[]));
  const providerTurns = new Set(window.flatMap(l=>l.turnId ? [l.turnId]:[]));
  const ref = n.requestMessageId ?? (!overlaps && links.size===1 ? [...links][0] : undefined);
  const turns = new Set([n.id,n.turnId].filter(Boolean));
  if (ref && !n.turnId) for (const l of window) if (l.requestMessageId===ref && l.turnId) turns.add(l.turnId);
  return lines.filter(l=>{
    if (foreign.has(l.turnId) || foreign.has(l.requestMessageId) || foreign.has(l.id)) return false;
    if (ref && l.requestMessageId && ref!==l.requestMessageId) return false;
    if (n.turnId && l.turnId && n.turnId!==l.turnId) return false;
    if (ref && l.id===ref) return true;
    if (stamp(begin) && (l.at<begin || l.at>end)) return false;
    if (turns.has(l.turnId) || (ref && ref===l.requestMessageId)) return true;
    if (n.turnId && l.turnId!==n.turnId && !ref) return false;
    return !overlaps && links.size<=1 && providerTurns.size<=1 && (!ref || !l.turnId) && !(ref && l.role==="user");
  });
}

// A verified API reply is a separate fact from successful completion of a job.
// Never promote a workflow, a retry or a partially visible tree based on it.
export function interruptedTurn(run:Run) {
  if (run.warning || run.task.state!=="失败" || run.nodes.length!==1) return;
  const n=run.assignments?.get(run.nodes[0]!.id);
  if (n && interrupted(n) && !n.parentId && n.executions===1 && stamp(start(n)) && stamp(n.finishedAt)) return n;
}

export function withReplyEvidence(run:Run, lines:Line[], peers:Assignment[]):Run {
  const n=interruptedTurn(run);
  if (!n) return run;
  const begin=start(n)!;
  const end=n.finishedAt!;
  const others=peers.filter(p=>p.threadId===n.threadId && p.id!==n.id);
  const scoped=scopedLines(lines,n,peers).filter(l=>l.kind!=="digest");
  const request=scoped.find(l=>l.kind==="text" && l.role==="user" && l.via==="api");
  const reply=scoped.find(l=>l.kind==="text" && l.role==="bot");
  if (scoped.length!==2 || !request || !reply || !validId(reply.turnId) || !validId(request.id) ||
      reply.requestMessageId!==request.id || reply.turnTerminal!==true || reply.turnSucceeded!==true ||
      typeof reply.text!=="string" || !reply.text.trim() || request.at>reply.at || reply.at<begin || reply.at>end ||
      // Reject extra activity even if scoping discarded it as a foreign turn.
      lines.some(l=>l.at>=begin && l.at<=end && l.kind!=="digest" && l!==request && l!==reply) ||
      others.some(p=>(start(p) ?? 0)<=end && (p.finishedAt ?? Infinity)>=Math.min(begin,request.at))) return run;
  // Do not forward the conversation body or rewrite the native job as completed.
  const state="已回复";
  const summary="本轮对话已收到最终答复";
  return {...run,warning:"任务协调记录显示中断，仅确认本轮回复成功。",task:{...run.task,state,summary},nodes:[{...run.nodes[0]!,state,result:summary}]};
}

export function browserName(name?:string) {
  if(name==="Fetch URL")return "kiro_fetch_url";
  return name?.replace(/^@browser\/agent_browser_(open|read|snapshot)$/, "browser_agent_browser_$1");
}

const actions=new Map(Object.entries({
  write:"写入文件", edit:"编辑文件", command:"执行命令", web:"搜索网页",
  read:"读取内容", fetch:"获取网页", search:"搜索文件",
}));

export function activity(line:Line): TaskActivity[] {
  const {at}=line;
  const id=key(line.id);
  if (line.kind==="activity" && line.tool) {
    const tool=line.tool;
    const name=browserName(tool.name) ?? "";
    if (name==="Resuming after a restart") return [{id,at,label:"重启后恢复执行"}];
    if (name==="stopped: You stopped this.") return [{id,at,label:"已由用户停止"}];
    if (name==="notice: Kiro answered after a slow start.") return [{id,at,label:"Kiro 启动较慢，已恢复响应"}];
    const repeated=/^Same call repeated (\d{1,4})×/.exec(name);
    if(repeated)return [{id,at,label:"检测到重复调用",summary:"同一操作已重复 "+repeated[1]+" 次，可能停滞"}];
    const label=name==="Tool Load"?"加载工具":actions.get(tool.step?.activity??"")??"调用工具";
    const summary=serviceText(taskText(tool.summary));
    const target=taskText(tool.step?.detail)||taskText(tool.step?.target);
    return [{id,at,label,...(tool.name && name!=="Tool Load"?{tool:tool.name}:{}),
      result:tool.ok===true ? "成功" : tool.ok===false ? "失败" : "未记录结果",
      ...(target?{target}:{}),...(summary?{summary}:{}),
      ...(typeof tool.input==="string"?{input:tool.input}:{}),
      ...(typeof tool.output==="string"?{output:tool.output}:{}),
      ...(tool.clipped===true?{clipped:true}:{})}];
  }
  if (line.kind==="options" && line.card) {
    const permission=line.card.requestType==="permission";
    const label={
      allow: permission ? "已授权本次调用" : "已同意",
      deny: permission ? "工具请求未获授权" : "已拒绝",
      answer: "已回答提问", expired: "请求已过期", stopped: "已停止", undone: "已撤销",
      dismissed: permission ? "授权请求已关闭" : "请求已关闭",
      open: permission ? "请求工具授权" : "请求确认",
    }[cardState(line.card)];
    return [{id,at,label}];
  }
  if (line.kind==="approval") return [{id,at,label:"请求授权"}];
  if (line.kind==="options") return [{id,at,label:"请求确认"}];
  if (line.kind!=="text") return [];
  if (line.role==="user") return [{id,at,label:"收到请求"}];
  if (line.role!=="bot" || (!line.turnTerminal&&line.text?.trimStart().startsWith("<｜DSML｜"))) return [];
  const summary=!line.turnTerminal && line.turnSucceeded===undefined ? serviceText(taskText(line.text?.split("<｜DSML｜")[0])) : "";
  return [{id,at,...(summary?{summary}:{}),label:line.turnSucceeded===false ? "回复未成功" : line.turnTerminal || line.turnSucceeded ? "已返回结果" : "回复进度"}];
}
