import { MonitorControls } from "./MonitorControls";
import { request } from "./api";
import { mineHash } from "./my-settings-contract";
import { frequency } from "./BotHub";
import type { RoutineSummary } from "./bot-hub-contract";
import { useEffect, useState } from "react";
import { Glyph } from "./Navigation";
import type { ScheduledMonitor, ScheduleChange } from "./task-contract";

const timeZone = "Asia/Shanghai";
const clock = new Intl.DateTimeFormat("zh-CN",{timeZone,hour:"2-digit",minute:"2-digit",hourCycle:"h23"});
const date = new Intl.DateTimeFormat("zh-CN",{timeZone,year:"numeric",month:"2-digit",day:"2-digit"});
function when(at:string) {
  const value=new Date(at);
  const today=date.format(Date.now());
  const day=date.format(value);
  const label=day===today ? "今天" : day===date.format(Date.now()+86400000) ? "明天" :
    day.slice(0,4)===today.slice(0,4) ? day.slice(5) : day;
  return <time dateTime={at} title={day+" "+clock.format(value)+" 北京时间"}>{label} {clock.format(value)}</time>;
}

const types = {reminder:"每日提醒", brief:"每日简报", digest:"GitHub 提交简报"};
export function matchesSchedule(s:ScheduledMonitor, query:string, filter:string, focus:string) {
  const status=s.paused ? "已暂停" : s.lastOk===false ? "上次未完成" : "运行中";
  return (!focus || focus===s.id) && (!filter || filter===status || (filter==="采集异常" && !s.paused && s.lastOk===false)) &&
    [s.title,types[s.kind],"定时任务","每天",s.at,"北京时间","发回原对话",status].join(" ").toLowerCase().includes(query.trim().toLowerCase());
}

export function ScheduledMonitorCard({schedule:s, disabled, change}:{
  schedule:ScheduledMonitor; disabled:boolean; change:(body:ScheduleChange)=>Promise<boolean>;
}) {
  const [draft,setDraft]=useState(s.at);
  return <article className="repo-watch daily-watch" aria-label={s.title}>
    <div className="watch-heading">
      <span className="watch-logo"><Glyph name="tasks"/></span>
      <div className="watch-object">
        <h3>{s.title}</h3>
        <div className="watch-spec">
          <strong>每天 {s.at}（北京时间）</strong>
        </div>
      </div>
      <MonitorControls disabled={disabled} title={s.title} remove={()=>void change({action:"cancel",version:s.version})}
        impact="将停止后续执行，已发到对话的内容会保留。">
        <span className="watch-state" data-state={s.paused ? "paused" : s.lastOk===false ? "error" : "ok"} role="status">{s.paused ? "已暂停" : s.lastOk===false ? "上次未完成" : "运行中"}</span>
        <button type="button" className={"button "+(s.paused ? "button-primary" : "button-secondary")} disabled={disabled}
          onClick={()=>void change({action:s.paused ? "resume" : "pause",version:s.version})}>{s.paused ? "恢复" : "暂停"}</button>
      </MonitorControls>
    </div>
    <details className="watch-history" onToggle={e=>{if (!e.currentTarget.open) setDraft(s.at);}}>
      <summary>
        <span className="watch-times">
          {s.lastRunAt && <span data-failed={s.lastOk===false || undefined}>{s.lastOk===false ? "上次未完成" : "上次执行"} {when(s.lastRunAt)}</span>}
          {!s.paused && (
            s.nextAt ? <span>下次执行 {Date.parse(s.nextAt)<=Date.now() ? "等待执行" : when(s.nextAt)}</span> : <span>下次执行时间待确认</span>)}
        </span>
        <span className="watch-disclosure"><span>修改时间</span><Glyph name="right"/></span>
      </summary>
      <div className="watch-log">
        <p>定时任务 · 结果发回原对话</p>
        <form className="watch-branch" onSubmit={e=>{
          e.preventDefault();
          if (!disabled && draft && draft!==s.at) void change({action:"time",version:s.version,at:draft});
        }}>
          <label>每天（北京时间）<input type="time" required step={60} value={draft} disabled={disabled}
            onChange={e=>setDraft(e.target.value)}/></label>
          <button className="button button-primary" type="submit" disabled={disabled || !draft || draft===s.at}>保存时间</button>
        </form>
      </div>
    </details>
  </article>;
}

export function changeRoutineMonitor(r:RoutineSummary,action:"pause"|"resume"|"remove") {
  return request("/api/monitor/bot-config/routines",{
    method:"POST",timeoutMs:30_000,
    body:JSON.stringify({requestId:crypto.randomUUID(),action,id:r.id,revision:r.revision}),
  });
}

// The native scheduler can be offline. Never block local watches on its response.
export function useRoutineMonitors(scope:string|undefined,generation:number) {
  const [state,setState]=useState<{scope:string;items:RoutineSummary[];failed:boolean}>();
  useEffect(()=>{
    if (!scope) {setState(undefined);return;}
    const owner=scope;
    const controller=new AbortController();
    const {signal}=controller;
    let pending=false;
    async function read() {
      if (pending || document.hidden) return;
      pending=true;
      try {
        const {items}=await request<{items:RoutineSummary[]}>("/api/monitor/bot-config/routine-monitors",{signal});
        if (!signal.aborted) setState({scope:owner,items,failed:false});
      } catch {
        if (!signal.aborted) setState({scope:owner,items:[],failed:true});
      } finally {pending=false;}
    }
    void read();
    const timer=window.setInterval(read,30000);
    document.addEventListener("visibilitychange",read);
    return ()=>{controller.abort();window.clearInterval(timer);document.removeEventListener("visibilitychange",read);};
  },[scope,generation]);
  return scope && state?.scope===scope ? {...state,loading:false} : {items:[],failed:false,loading:!!scope};
}

function routineState(r:RoutineSummary) {
  return r.held || !r.enabled ? "已暂停" : r.lastIssue ?? (r.next ? "运行中" : "等待首次检查");
}
export function matchesRoutine(r:RoutineSummary,query:string,filter:string,focus:string) {
  const state=routineState(r);
  return !focus && (!filter || filter===state || (filter==="采集异常" && !!r.lastIssue && r.enabled && !r.held)) && [r.name,frequency(r),"定时任务",state]
    .join(" ").toLowerCase().includes(query.trim().toLowerCase());
}

export function RoutineMonitorCard({routine:r, disabled, change}:{
  routine:RoutineSummary; disabled:boolean; change:(action:"pause"|"resume"|"remove")=>Promise<boolean>;
}) {
  const expired = r.schedule?.type==="once" && r.schedule.at<=Date.now();
  const editable = Number.isSafeInteger(r.revision);

  return <article className="repo-watch daily-watch" aria-label={r.name}>
    <div className="watch-heading">
      <span className="watch-logo"><Glyph name="tasks"/></span>
      <div className="watch-object">
        <h3>{r.name}</h3>
        <div className="watch-spec"><strong>{frequency(r)}</strong><span>本机时间</span></div>
      </div>
      <MonitorControls key={r.revision} disabled={disabled} title={r.name}
        remove={editable ? ()=>void change("remove") : undefined}
        impact="不再执行，也不再显示运行记录。已开始的执行不会中断。">
        <span className="watch-state" data-state={!r.enabled || r.held ? "paused" : r.lastIssue ? "error" : r.next ? "ok" : "waiting"}>{routineState(r)}</span>
        {editable && !r.held && !expired && <button type="button" className="button button-secondary" disabled={disabled}
          onClick={()=>void change(r.enabled?"pause":"resume")}>{r.enabled?"暂停":"恢复"}</button>}
      </MonitorControls>
    </div>
    <div className="watch-history routine-footer">
      <span className="watch-times">{r.next && r.enabled && !r.held ? <>下次执行 <time dateTime={new Date(r.next).toISOString()}>
        {new Date(r.next).toLocaleString("zh-CN",{month:"numeric",day:"numeric",hour:"2-digit",minute:"2-digit",hour12:false})}
      </time></> : r.held ? "服务已暂停计划" : r.enabled ? "下次时间待确认" : null}</span>
      <a className="text-link" href={mineHash("routines",r.id)} aria-label="管理与运行记录">管理与记录<Glyph name="right"/></a>
    </div>
  </article>;
}
