import { MonitorControls } from "./MonitorControls";
import { useId, useRef, useState, type ReactNode } from "react";
import type { GithubWatch, WatchAction, ReadGap } from "./types";
import { cadence, startAction, watchState } from "./watch-state";
import { monitorApi, MonitorApiError } from "./api";
import type { ChatReference, DigestAlternative } from "./chat-contract";
import { Glyph } from "./Navigation";
import "./github-watch.css";

export const branchName=(branch?:string|null)=>branch ? branch+" 分支" : "默认分支";

export function DigestProposal({proposal:p,done}:{proposal:Extract<ChatReference,{kind:"digest"}>; done:()=>void}) {
  const [task,setTask]=useState("");
  const [sending,setSending]=useState(false);
  const [error,setError]=useState("");
  const [offer,setOffer]=useState<DigestAlternative|"dismissed">();
  const first=offer ?? (p.declined ? "dismissed" : p.limited?.first);
  const alternative=first==="snapshot" || first==="scheduled" ? first : undefined;
  const start=async(decline=false)=>{
    setSending(true);
    setError("");
    try {
      const result=await monitorApi.startDigest(p.id,decline ? "decline" : alternative);
      if ("declined" in result) setOffer("dismissed");
      else setTask(result.taskId);
      done();
    } catch(e) {
      if (e instanceof MonitorApiError && (e.code==="DIGEST_OFFER_SNAPSHOT" || e.code==="DIGEST_OFFER_SCHEDULE")) {
        setOffer(e.code==="DIGEST_OFFER_SNAPSHOT" ? "snapshot" : "scheduled");
        done();
      } else setError(e instanceof MonitorApiError ? e.message : "暂时无法核对结果，请重试。");
    } finally { setSending(false); }
  };
  const taskId=p.taskId || task;
  if (p.ended) return null;
  if (taskId) return <div className="branch-proposal" role="status">已确认<a href={"#monitors/rules/"+taskId}>查看监控</a></div>;
  if (p.expired) return <div className="branch-proposal" role="status">简报提议已过期</div>;
  const label=alternative==="snapshot" ? "用分支记录开启" : alternative==="scheduled" ? "先安排定时读取" :
    first==="dismissed" ? "重新读取并开启" : "开启每日简报";
  return <div className="branch-proposal digest-proposal" data-limited={alternative ? true : undefined} role="status">
    {alternative && <div className="digest-options">
      <strong>GitHub 读取受限，简报任务还没创建。</strong>
      <p>{alternative==="snapshot"
        ? `已核实分支，但暂时读不到提交详情。要先开启简报，首期只显示提交编号吗？下次 ${p.at}（北京时间）再读最近 24 小时的提交。`
        : `要先安排定时读取吗？首次检查在下一个 ${p.at}（北京时间），届时再核实分支和最近 24 小时的提交。`}</p>
    </div>}
    {first==="dismissed" && <span>简报未开启</span>}
    <button key={first ?? "start"} type="button" className="mb-primary" disabled={sending} onClick={()=>void start()}>
      <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>
      {sending ? (alternative ? "正在保存…" : "正在核对分支…") : label}
    </button>
    {alternative && <button type="button" disabled={sending} onClick={()=>void start(true)}>暂不开启</button>}
    {error && <span role="alert">{error}</span>}
  </div>;
}

export function BranchProposal({proposal:p}:{proposal:Extract<ChatReference,{kind:"branch"}>}) {
  const [status,setStatus]=useState<"sending"|"done"|"idle">("idle");
  const [error,setError]=useState("");
  const apply=async()=>{
    setStatus("sending");
    setError("");
    try {
      await monitorApi.switchBranch(p.id,p.revision,p.branch);
      setStatus("done");
    } catch(e) {
      setStatus("idle");
      setError(e instanceof MonitorApiError ? e.message : "暂时无法核对结果，请查看监控。");
    }
  };
  return <div className="branch-proposal" role="status">
    {p.state==="expired" ? "监控设置已更新" : p.state==="applied" || status==="done" ? "已切换到 "+branchName(p.branch) :
      <button type="button" className="button button-primary" disabled={status==="sending"} onClick={()=>void apply()}>
        {status==="sending" ? "正在核对分支…" : "确认切换到 "+(p.branch ?? "默认分支")}
      </button>}
    <a href={"#monitors/rules/"+p.id}>查看监控</a>
    {error && <span role="alert">{error}</span>}
  </div>;
}

type SwitchBranch = (branch:string|null, report:(reason:string)=>void) => Promise<boolean>;

function BranchEditor({id, current, disabled, onSwitch, close}:{
  id:string; current:string; disabled:boolean; onSwitch:SwitchBranch; close:()=>void;
}) {
  const [draft,setDraft]=useState(current);
  const [error,setError]=useState("");
  const [sending,setSending]=useState(false);
  const value=draft.trim();
  const unchanged=value===current || (!!draft && !value);
  return <form className="watch-branch" id={id} onKeyDown={e=>{
    if (e.key==="Escape" && !sending) { e.preventDefault(); close(); }
  }} onSubmit={async e=>{
    e.preventDefault();
    if (sending || disabled || unchanged) return;
    setSending(true);
    setError("");
    try { if (await onSwitch(value || null,setError)) close(); }
    finally { setSending(false); }
  }}>
    <label>分支名<input value={draft} onChange={e=>{setDraft(e.target.value);setError("");}} placeholder="跟随默认分支"
      autoFocus onFocus={e=>e.target.select()} aria-describedby={id+"-hint"} spellCheck={false}
      autoCapitalize="none" autoComplete="off" maxLength={200} readOnly={sending}/></label>
    <button type="button" className="text-button" disabled={sending} onClick={close}>取消</button>
    <button className="button button-primary" disabled={sending || disabled || unchanged}>{sending ? "正在核对…" : "确认切换"}</button>
    <p id={id+"-hint"} role={error ? "alert" : undefined}>{error || "留空跟随默认分支。首次检查不提醒，读取失败时保留原监控。"}</p>
  </form>;
}

const clock = new Intl.DateTimeFormat("zh-CN", {hour:"2-digit",minute:"2-digit",hourCycle:"h23"});
const day = new Intl.DateTimeFormat("zh-CN", {month:"2-digit",day:"2-digit"});
function when(value: string, compact=false) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "时间未知";
  const today = new Date();
  const prefix = compact && today.toDateString()===date.toDateString() ? ""
    : (today.getFullYear()===date.getFullYear() ? day.format(date) : date.toLocaleDateString("zh-CN"))+" ";
  return <time dateTime={value} title={date.toLocaleString()}>{prefix}{clock.format(date)}</time>;
}

type History = { gaps?: ReadGap[] | undefined; moreGaps?: boolean | undefined };

export function ReadGaps({ history }: { history: History }) {
  const {gaps,moreGaps} = history;
  if (!gaps?.length) return null;
  // A switched branch can still have an open fault in the original source.
  // Keep every unresolved interruption visible, even alongside those records.
  const count = Math.max(2, gaps.findLastIndex(gap=>!gap.switchedAt && !gap.recoveredAt)+1);
  const entries = (items: ReadGap[]) => <ul>{items.map(gap => {
    const end = gap.switchedAt ?? gap.recoveredAt;
    return <li key={gap.eventId}>
      <a href={"#desk/events/" + gap.eventId}>{when(gap.startedAt)}{end ? <> 至 {when(end)}</> : " 起"}</a>
      <span>{gap.switchedAt ? "已切换分支，原分支的变化无法确认" : !end ? "读取中断" : gap.missing ? "已恢复，期间的变化无法确认" : "已恢复"}</span>
    </li>;
  })}</ul>;
  return <div className="watch-gaps">
    {entries(gaps.slice(0,count))}
    {gaps.length>count && <details>
      <summary>更早的中断记录（{gaps.length-count}）</summary>
      {entries(gaps.slice(count))}
    </details>}
    {moreGaps && <small>仅显示最近 {gaps.length} 次</small>}
  </div>;
}

export function GithubWatchCard({watch:w, canManage, disabled, onAction, onSwitch, versions, history}: {
  history: History; onSwitch: SwitchBranch; canManage: boolean;
  versions: ()=>ReactNode;
  watch: GithubWatch; disabled: boolean; onAction: (action:WatchAction)=>void;
}) {
  const [advanced,setAdvanced] = useState(false);
  const [editing,setEditing] = useState(false);
  const branchButton = useRef<HTMLButtonElement>(null);
  const editorId = useId();
  const canSwitch = canManage && w.active && w.ready;
  const state = watchState(w, history.gaps);
  const next = w.checking ? "正在检查" : !w.nextAt ? "未安排" :
    new Date(w.nextAt).getTime() <= Date.now() ? "等待执行" : when(w.nextAt,true);
  const primary = canManage && startAction(w);
  const pending = w.rule === "PENDING" || w.collection === "PENDING";
  const commit = (sha:string) => <a href={`https://github.com/${w.repo}/commit/${sha}`} target="_blank"
    rel="noreferrer" title={sha} aria-label={`在 GitHub 打开提交 ${sha}`}><code>{sha.slice(0, 10)}</code> ↗</a>;
  return <article className="repo-watch" aria-label={w.repo}>
    <div className="watch-heading">
      <span className="watch-logo"><Glyph name="watchBranch"/></span>
      <div className="watch-object">
        <h3>{w.repo}</h3>
        <div className="watch-spec">
          {canSwitch ? <button type="button" className="watch-switch" ref={branchButton}
            title="切换分支" aria-label={"切换分支，当前为 "+branchName(w.branch)}
            aria-expanded={editing} aria-controls={editing ? editorId : undefined}
            onClick={()=>setEditing(!editing)} disabled={disabled}>
            <span>{branchName(w.branch)}</span><Glyph name="right"/>
          </button> : <span>{branchName(w.branch)}</span>}
          <span>{cadence(w.seconds)}检查</span>
        </div>
      </div>
      <MonitorControls key={w.revision} title={w.repo+" · "+branchName(w.branch)} disabled={disabled}
        remove={canManage ? ()=>onAction("remove") : undefined}
        impact="将停止检查和新提交提醒，保留历史记录。">
        <span className="watch-state" data-state={state.tone} role="status">{state.title}</span>
        {canManage && w.collecting && <button type="button" className="button button-secondary" disabled={disabled}
          aria-label={w.active ? "暂停监控" : "暂停采集"} onClick={()=>onAction("pause")}>{w.active ? "暂停" : "暂停采集"}</button>}
        {primary && <button key={primary.action} type="button" className={"button "+(w.paused?"button-secondary":"button-primary")} disabled={disabled}
          aria-label={primary.label} onClick={event=>{if (event.detail < 2) onAction(primary.action);}}>{primary.label==="恢复监控"?"恢复":primary.label}</button>}
      </MonitorControls>
    </div>
    {canSwitch && editing && <BranchEditor key={w.revision} id={editorId} current={w.branch ?? ""}
      disabled={disabled} onSwitch={onSwitch} close={()=>{setEditing(false); branchButton.current?.focus();}}/>}
    {state.note && !(w.paused && w.ready && state.title==="已暂停") && <div className="watch-note" data-state={state.tone}>
      {state.tone==="error" && <Glyph name="risk"/>}
      <span>{state.note}{!w.collecting && !w.paused && pending && " 匿名只读公开仓库，首次检查不提醒。"}</span>
    </div>}
    <details className="watch-history">
      <summary>
        <span className="watch-times">
          {w.checkedAt && <span>上次成功 {when(w.checkedAt,true)}</span>}
          {w.collecting && <span>{state.retry ? "下次重试" : "下次检查"} {next}</span>}
        </span>
        <span className="watch-disclosure"><span>检查记录</span><Glyph name="right"/></span>
      </summary>
      <div className="watch-log">
        <p>GitHub · 有新提交时在应用内提醒。{w.paused && w.ready && state.title==="已暂停" && state.note}</p>
        {(w.failure || w.sha) && <dl className="watch-facts">
          {w.failure && <><dt>最近失败</dt><dd>{w.failedAt ? when(w.failedAt) : "时间未知"}<code>{w.failure}</code></dd></>}
          {w.sha && <><dt>{!w.observedAt ? "最近提交" : w.previous ? "提交变化" : "首次记录"}</dt>
            <dd>{w.observedAt && when(w.observedAt)}<span>{w.observedAt && w.previous && <>{commit(w.previous)} → </>}{commit(w.sha)}</span></dd></>}
        </dl>}
        {!w.failure && !w.sha && !history.gaps?.length && <p>暂无检查记录</p>}
        <ReadGaps history={history} />
        {w.failure && w.collecting && <p>如果持续中断，请检查网络，并确认仓库和分支仍可公开读取。</p>}
        {canManage && pending && !w.collecting && <p>退回后如需开启，须重新提交审核。
          <button type="button" className="text-button" disabled={disabled} onClick={()=>onAction("decline")}>退回并保持关闭</button></p>}
        <details className="watch-versions" onToggle={event=>setAdvanced(event.currentTarget.open)}>
          <summary>版本与高级设置</summary>
          {advanced && <>
            <p>首次检查不提醒，之后只比较最新一条提交。有变化时可在「异常」查看。关机或本机服务停止时暂停检查，恢复后沿用上次记录。</p>
            <p>仅读取公开仓库，不下载代码，不保存作者或提交说明。</p>
            {versions()}
          </>}
        </details>
      </div>
    </details>
  </article>;
}
