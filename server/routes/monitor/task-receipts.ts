import { taskText, conclusion, key, stamp, stateOf, validId, type Run, type Source } from "./task-model.ts";
import type { TaskNode } from "../../../web/monitor/src/bot-task.ts";

interface Goal {
  runId:string; goal:string; coordinatorBotId?:string; coordinatorName?:string;
  status:string; detail?:string; startedAt:number; finishedAt?:number;
}
export interface GoalPage {messages:{at:number;goalRun?:Goal}[];nextBefore?:string|null}

export async function goals(source:Source, page:(cursor:string)=>Promise<GoalPage>) {
  const found=new Map<string,Run>();
  const cursors=new Set<string>();
  let cursor="";
  do {
    if (cursors.has(cursor)) throw Error("Repeated goal page");
    cursors.add(cursor);
    const data=await page(cursor);
    for (const {goalRun:g,at} of data.messages) {
      if (!g || !validId(g.runId) || !stamp(g.startedAt) || (g.coordinatorBotId && g.coordinatorBotId!==source.botId)) continue;
      const id=source.task.id+"."+key("goal",g.runId);
      if (found.has(id)) continue;
      const bot=taskText(g.coordinatorName) || source.task.bot;
      const state=stateOf(g.status);
      const summary=taskText(g.detail) || conclusion(state);
      const title=taskText(g.goal) || "长目标";
      found.set(id,{task:{id,kind:"长目标",bot,state,title,summary,createdAt:g.startedAt,
        updatedAt:stamp(g.finishedAt)?g.finishedAt:stamp(at)?at:g.startedAt},
        nodes:[{id:key(id),title,bot,state,result:summary,startedAt:g.startedAt,
          ...(stamp(g.finishedAt)?{finishedAt:g.finishedAt}:{}),hasSteps:false}]});
    }
    cursor=data.nextBefore ?? "";
    if (cursor && !validId(cursor)) throw Error("Invalid goal page");
  } while (cursor);
  return [...found.values()];
}

interface Target {
  id:string; botId:string; groupId?:string; sourceThreadId?:string; resultsThreadId?:string; threadId?:string;
  createdAt:number;
}
interface Plan extends Target {
  name:string; enabled:boolean; botIds?:string[]; nextRunAt?:number; updatedAt:number;
}
interface Receipt extends Target {
  routineId:string; status:string; scheduledFor:number; startedAt?:number; finishedAt?:number;
  output?:string; error?:string; attention?:string; goalStatus?:string;
}
export interface Routines {routines:Plan[];runs:Receipt[]}

export function schedules(data:Routines, allowed:Map<string,Source>, bots:Map<string,string>):Run[] {
  function visible(t:Target) {
    return validId(t.id) && !t.groupId && bots.has(t.botId) &&
      [t.threadId,t.sourceThreadId,t.resultsThreadId].every(thread=>!thread || allowed.get(thread)?.botId===t.botId);
  }
  return data.routines.flatMap(plan=>{
    if (!visible(plan) || !stamp(plan.createdAt) || plan.botIds?.some(id=>!bots.has(id))) return [];
    const title=taskText(plan.name) || "预定任务";
    const bot=bots.get(plan.botId)!;
    const id="plan."+key(plan.botId,plan.id);
    const nodes:TaskNode[]=[];
    const seen=new Set<string>();
    for (const r of data.runs) {
      if (r.routineId!==plan.id || !visible(r) || !(plan.botIds ?? [plan.botId]).includes(r.botId) || seen.has(r.id)) continue;
      seen.add(r.id);
      const state=stateOf(r.goalStatus ?? r.status);
      nodes.push({id:key(id,r.id),bot:bots.get(r.botId)!,state,title:"执行回执",
        result:taskText(r.error) || taskText(r.attention) || taskText(r.output) || conclusion(state),
        ...(stamp(r.scheduledFor)?{scheduledFor:r.scheduledFor}:{}),
        ...(stamp(r.startedAt)?{startedAt:r.startedAt}:{}),...(stamp(r.finishedAt)?{finishedAt:r.finishedAt}:{}),hasSteps:false});
    }
    const order=(n:TaskNode)=>n.startedAt ?? n.scheduledFor ?? 0;
    nodes.sort((a,b)=>order(b)-order(a));
    const latest=nodes[0];
    const state=latest?.state ?? (plan.enabled?"待执行":"已暂停");
    const summary=(plan.enabled?"":"计划已暂停 · ")+(latest?"最近一次 · "+latest.result:"尚无执行回执");
    return [{task:{id,title,kind:"计划",bot,state,summary,createdAt:plan.createdAt,
      updatedAt:Math.max(stamp(plan.updatedAt)?plan.updatedAt:plan.createdAt,...nodes.map(n=>n.finishedAt ?? n.startedAt ?? 0)),
      ...(plan.enabled && stamp(plan.nextRunAt)?{nextRunAt:plan.nextRunAt}:{})},nodes}];
  });
}
