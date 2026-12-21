// A daily public query is a wall-clock delivery, not a change detector.
// Only the reviewed standalone query is handed to the read-only researcher.
import { dailyScheduleText } from "../../web/monitor/src/task-contract.ts";
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { bindings, driverKindOf, supportsLowEffort } from "../routes/monitor/native-bots.ts";
import { nativeSubmit, nativeTurn } from "../routes/monitor/native-run.ts";
import { requestDigest, redactSecrets } from "../routes/monitor/shared.ts";
import { stopRequest } from "../routes/monitor/stop-request.ts";
import type { Choice } from "../routes/monitor/turn-decision.ts";
import { nextDigestAt } from "./github-digest.ts";
import { researcherOf, RESEARCH_SOUL } from "./managed-bots/planner.ts";
import type { ManagedDeps } from "./managed-bots/runner.ts";
import { taskBudgetLeft } from "./model-budget.ts";
import { appendAudit } from "./store/repositories.ts";
import type { StoreScope, StoreTransaction } from "./store/types.ts";
import { acceptTask, enqueueWatch, mainBotId, type TaskJobPayload, type WatchState } from "./tasks.ts";
import { isOff, nativeRefusal } from "./tool-prefs.ts";

const owner = (tx:StoreTransaction) => [tx.scope.organizationId,tx.scope.projectId,tx.scope.userId];
const scoped = "organization_id=$1 AND project_id=$2 AND user_id=$3";
export type DailyDelivery = {at:string; bot:string} & ({query:string} | {reminder:string});
type Edition = {body:string} | {error:string};
type Turn = {id:string; chat_id:string; message:string; routing:{bot:string}};

export async function scheduleDaily(tx:StoreTransaction, origin:string, row:Turn, choice:Extract<Choice,{action:"daily_lookup"|"daily_reminder"}>) {
  const bot=row.routing.bot;
  if (await mainBotId(tx,origin)!==bot) return {error:"当前助手已更换，没有创建定时任务。"};
  const reminder=choice.action==="daily_reminder";
  if (!reminder && await isOff(tx,"api_call")) return {error:"「调外部网站的接口」已关闭，没有创建定时任务。可在设置的内置工具中开启后重试。"};
  const keys=owner(tx);
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",[requestDigest(["brief",...keys,row.chat_id])]);
  // Identity and replay checks only. Deciding whether a follow-up is a new request belongs to the planner.
  const old=(await tx.query<{id:string;title:string;status:string}>(`SELECT id,title,status FROM monitor_tasks t
    WHERE ${scoped} AND parent_chat_id=$4 AND status IN ('DONE','PAUSED') AND watch_state->'brief'->>'at'=$5
    AND watch_state->'brief'->>'bot'=$6 AND (watch_state->'brief' ? 'reminder')=$9
    AND (coalesce(watch_state->'brief'->>'query',watch_state->'brief'->>'reminder')=$7 OR
      (t.title=$10 AND EXISTS (SELECT 1 FROM monitor_task_revisions r WHERE r.organization_id=t.organization_id AND r.project_id=t.project_id
        AND r.user_id=t.user_id AND r.task_id=t.id AND r.revision=t.revision AND r.spec=$8))) LIMIT 1`,
    [...keys,row.chat_id,choice.at,bot,reminder ? choice.text : choice.query,row.message,reminder,choice.title.slice(0,48)])).rows[0];
  if (old) return {...old,receipt:old.status==="PAUSED" ? "该定时任务已暂停，未重复创建。":"该定时任务已存在，未重复创建。"};
  const now=new Date();
  const next=nextDigestAt(choice.at,now.getTime());
  const summary=dailyScheduleText({dailyAt:choice.at,dailyReminder:reminder,publicBrief:!reminder});
  const {task,replayed}=await acceptTask(tx,{requestId:"brief:"+row.id,kind:"monitor",everyMinutes:1440,
    sessionId:row.chat_id,title:choice.title,message:row.message},null,undefined,
    {run:{digestTurn:row.id,steps:[]},status:"DONE",summary,createdAt:now,updatedAt:now});
  if (!replayed) {
    const state:WatchState={runs:0,brief:{at:choice.at,bot,...(reminder ? {reminder:choice.text} : {query:choice.query})},nextAt:new Date(next).toISOString()};
    await tx.query(`UPDATE monitor_tasks SET watch_state=$5::jsonb,acceptance='PASSED' WHERE ${scoped} AND id=$4`,
      [...keys,task.id,JSON.stringify(state)]);
    await enqueueWatch(tx,{taskId:task.id,revision:1,attempt:1,holderSeq:0},next-now.getTime());
    await appendAudit(tx,{action:"brief.start",objectType:"task",objectId:task.id,outcome:"SUCCEEDED",details:{at:choice.at}});
  }
  return {id:task.id,title:task.title,receipt:choice.ack};
}

export const unavailableEdition:Edition={error:"这次未能核实公开资料，没有生成简报。下次会按原时间再查。"};

export async function prepareResearch({database,origin,signal}:ManagedDeps, user:StoreScope, p:TaskJobPayload,
  brief:DailyDelivery,due:number):Promise<Edition> {
  // Reviewed static text is a delivery, never an instruction to a tool or model.
  // The worker checks the holder and due slot again under lock before publishing.
  if ("reminder" in brief) return database.transaction(user,async tx=>await mainBotId(tx,origin)===brief.bot
    ? {body:brief.reminder} : {error:"原助手已更换，未发送本次提醒。"});
  const slot=requestDigest(["brief",user.organizationId,user.projectId,user.userId,p.taskId,p.revision,due]);
  const alive=async (tx:StoreTransaction)=>!signal?.aborted && !!(await tx.query(`SELECT 1 FROM monitor_tasks
    WHERE ${scoped} AND id=$4 AND revision=$5 AND attempt=$6 AND holder_seq=$7 AND status='DONE'
    AND acceptance='PASSED' AND watch_state->>'nextAt'=$8 AND watch_state->'brief'->>'bot'=$9`,
    [...owner(tx),p.taskId,p.revision,p.attempt,p.holderSeq,new Date(due).toISOString(),brief.bot])).rowCount &&
    await mainBotId(tx,origin)===brief.bot && !await isOff(tx,"api_call");
  const main=await database.transaction(user,async tx=>await alive(tx) && (await bindings(tx,origin)).find(b=>b.id===brief.bot));
  if (!main) return {error:"无法使用原助手或访问公开资料，请检查 Bot 和工具设置。"};
  const {id,instanceId,model}=main;
  const driver=await driverKindOf(origin,instanceId);
  const intensity=supportsLowEffort(origin,instanceId,model) ? "effort:low" : main.intensity;
  const profile=researcherOf({id,instanceId,model,intensity,...(driver ? {driver} : {})},
    requestDigest([user.organizationId,user.projectId,user.userId]));
  const {ensurePlanner}=await import("./managed-bots/runner.ts");
  await ensurePlanner(origin,profile,RESEARCH_SOUL);
  // Reserve once per edition, including across lost leases. Never resend an ambiguous upstream submission.
  let budgetExhausted=false;
  const before=()=>database.transaction(user,async tx=>{
    const keys=owner(tx);
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",[requestDigest(["task-budget",...keys])]);
    budgetExhausted=!(await taskBudgetLeft(tx)).left;
    if (budgetExhausted || !await alive(tx) || (await tx.query(`SELECT 1 FROM audit_log
      WHERE ${scoped} AND action='brief.model' AND object_id=$4 LIMIT 1`,[...keys,slot])).rowCount) throw new Error("BRIEF_NOT_RESERVED");
    await appendAudit(tx,{action:"brief.model",objectType:"digest",objectId:slot,outcome:"ALLOWED",
      details:{taskId:p.taskId,revision:p.revision,due:new Date(due).toISOString()}});
  });
  const call={profile,policyRole:"worker" as const,turnId:"brief-"+slot.slice(0,32),publicLookup:true,task:{id:p.taskId,revision:p.revision}};
  const message="本期查询时间为北京时间 "+new Date().toLocaleString("zh-CN",{timeZone:"Asia/Shanghai"})+
    "。只做这一次公开查询。优先直接打开相关的权威公开来源，核对少量最新内容和日期，附来源链接。"+
    "最多打开 3 个页面。优先使用可直接阅读的原文，避免跳转链接、超长网址和全文摘抄。"+
    "打开后已有足够信息就结束。遇到访问失败时换来源，不反复尝试。没有新资料或不能核实就如实说。禁止写入、登录、外发或安排后续操作。简报和链接总长不超过 1500 字。查询要求："+JSON.stringify(brief.query);
  const sent=await nativeSubmit(origin,{...call,thread:null,before,message}).catch(()=>undefined);
  if (budgetExhausted) return {error:"今天的任务调用次数已达上限，本期未查询。下次会按原时间再查。"};
  if (!sent) return unavailableEdition;
  const thread=sent.thread;
  if (!thread || sent.status!=="WORKING" || !sent.run) return unavailableEdition;
  let run=sent.run, finished=false;
  try {
    const deadline=Date.now()+150_000;
    while (Date.now()<deadline && !signal?.aborted) {
      await wait(800);
      if (!await database.transaction(user,alive)) break;
      const result=await nativeTurn(origin,{...call,thread,run,refuse:action=>database.transaction(user,async tx=>
        await alive(tx) ? nativeRefusal(tx,action,{id:p.taskId}) : "任务已停止")});
      run=result.run ?? run;
      if (result.status==="WORKING") continue;
      finished=result.status==="READY" || result.status==="FAILED";
      // nativeTurn requires a successful public read in this exact turn before READY.
      if (result.status==="READY" && result.answer?.trim()) return {body:redactSecrets(result.answer.trim())};
      break;
    }
    if (Date.now()>=deadline) return {error:"本次查询超时，没有生成简报。下次会按原时间再查。"};
    return unavailableEdition;
  } finally {
    if (!finished) await stopRequest(origin,profile.id,thread,run).catch(()=>undefined);
  }
}

// Called under the task row lock, in the same transaction as lease renewal.
export async function settleResearch(tx:StoreTransaction, taskId:string, revision:number, title:string, state:WatchState,
  edition:Edition, now:number,jobId?:string) {
  const next=nextDigestAt(state.brief!.at,now);
  const key="digest:brief:"+taskId+":"+revision+":"+state.nextAt;
  const ok="body" in edition;
  const body=ok ? edition.body : edition.error;
  const detail=ok ? "已送达原对话" : body;
  const saved=await tx.query(`INSERT INTO monitor_reminders (id,organization_id,project_id,user_id,kind,dedupe_key,task_id,task_revision,title,body)
    VALUES ($1,$2,$3,$4,'RESULT',$5,$6,$7,$8,$9) ON CONFLICT (organization_id,project_id,user_id,dedupe_key) DO NOTHING RETURNING id`,
    [randomUUID(),...owner(tx),key,taskId,revision,title.slice(0,300),body.length>2000 ? body.slice(0,1980)+"…（内容已截断）" : body]);
  const updated:WatchState={...state,runs:state.runs+1,lastOk:ok,lastRunAt:new Date(now).toISOString(),lastDetail:detail,nextAt:new Date(next).toISOString()};
  await tx.query(`UPDATE monitor_tasks SET watch_state=$5::jsonb,updated_at=now() WHERE ${scoped} AND id=$4`,
    [...owner(tx),taskId,JSON.stringify(updated)]);
  await appendAudit(tx,{action:"brief.delivery",objectType:"task",objectId:taskId,outcome:ok ? "SUCCEEDED":"FAILED",
    details:{revision,jobId,due:state.nextAt,runs:updated.runs,reminderId:saved.rows[0]?.id,inserted:!!saved.rowCount}});
  return next;
}
