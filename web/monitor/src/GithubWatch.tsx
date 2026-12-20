import { useState, type ReactNode } from "react";
import type { GithubWatch, WatchAction, ReadGap } from "./types";
import { cadence, startAction, watchState } from "./watch-state";
import { monitorApi, MonitorApiError } from "./api";
import type { ChatReference } from "./chat-contract";
import "./github-watch.css";

export const branchName=(branch?:string|null)=>branch ? branch+" 分支" : "默认分支";

export function DigestProposal({proposal:p,done}:{proposal:Extract<ChatReference,{kind:"digest"}>; done:()=>void}) {
  const [task,setTask]=useState("");
  const [sending,setSending]=useState(false);
  const [error,setError]=useState("");
  const start=async()=>{
    setSending(true);
    setError("");
    try {
      const result=await monitorApi.startDigest(p.id);
      setTask(result.taskId);
      done();
    } catch(e) {
      setError(e instanceof MonitorApiError ? e.message : "暂时无法核对结果，请重试。");
    } finally { setSending(false); }
  };
  return <div className="branch-proposal" role="status">
    {p.taskId || task ? "已确认" :
      p.expired ? "简报提议已过期" :
      <button type="button" className="button button-primary" disabled={sending} onClick={()=>void start()}>
        {sending ? "正在核对分支…" : "开启每日简报"}
      </button>}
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

function BranchEditor({current,disabled,onSwitch}:{current:string;disabled:boolean;onSwitch:(branch:string|null)=>void}) {
  const [draft,setDraft]=useState(current);
  return <details className="watch-branch">
    <summary>切换分支</summary>
    <form onSubmit={e=>{e.preventDefault();if (!disabled && draft!==current) onSwitch(draft || null);}}>
      <label>分支名<input value={draft} onChange={e=>setDraft(e.target.value)} placeholder="跟随默认分支"
        spellCheck={false} autoCapitalize="none" autoComplete="off" maxLength={200} disabled={disabled}/></label>
      <button className="button button-primary" disabled={disabled || draft===current}>{disabled ? "正在核对…" : "确认切换"}</button>
    </form>
    <p>留空跟随默认分支。首次检查不提醒，无法读取时保留原监控。</p>
  </details>;
}

const time = new Intl.DateTimeFormat("zh-CN", {month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",second:"2-digit",hourCycle:"h23"});
function when(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "时间未知" : <time dateTime={value} title={date.toLocaleString()}>{time.format(date)}</time>;
}

type History = { gaps?: ReadGap[] | undefined; moreGaps?: boolean | undefined };

export function ReadGaps({ history }: { history: History }) {
  if (!history.gaps?.length) return null;
  return <div className="watch-gaps">
    <h4>中断与恢复{history.moreGaps && "（仅显示最近 30 次）"}</h4>
    <ul>{history.gaps.map(gap => <li key={gap.eventId}>
      <a href={"#desk/events/" + gap.eventId}>
        {when(gap.startedAt)}{gap.switchedAt || gap.recoveredAt ? <> 至 {when((gap.switchedAt ?? gap.recoveredAt)!)}</> : " 起"}
      </a>
      <span>{gap.switchedAt ? "已切换分支，原分支的变化无法确认" : !gap.recoveredAt ? "读取中断" : gap.missing ? "已恢复，期间的变化无法确认" : "已恢复"}</span>
    </li>)}</ul>
  </div>;
}

export function GithubWatchCard({watch:w, disabled, onAction, onSwitch, versions, history}: {
  history: History; onSwitch:(branch:string|null)=>void;
  versions: ()=>ReactNode;
  watch: GithubWatch; disabled: boolean; onAction: (action:WatchAction)=>void;
}) {
  const [advanced,setAdvanced] = useState(false);
  const state = watchState(w);
  const interrupted = w.active && history.gaps?.some(gap => !gap.switchedAt && !gap.recoveredAt);
  const note = state.note || (interrupted ? "暂时无法确认是否有新提交，恢复后会继续检查。" : "");
  const next = !w.collecting ? "已停止" : w.checking ? "正在检查" : !w.nextAt ? "未安排" :
    new Date(w.nextAt).getTime() <= Date.now() ? "等待执行" : when(w.nextAt);
  const primary = startAction(w);
  const pending = w.rule === "PENDING" || w.collection === "PENDING";
  const commit = (sha:string) => <a href={`https://github.com/${w.repo}/commit/${sha}`} target="_blank"
    rel="noreferrer" title={sha} aria-label={`在 GitHub 打开提交 ${sha}`}><code>{sha.slice(0, 10)}</code> ↗</a>;
  return <article className="repo-watch" aria-label={w.repo}>
    <div className="watch-heading">
      <h3><span>GitHub</span>{w.repo}</h3>
      <span className="watch-state" data-state={interrupted ? "error" : state.tone} role="status">
        {interrupted ? "读取中断" : state.title}
      </span>
    </div>
    <p>{cadence(w.seconds)}检查<strong>{branchName(w.branch)}</strong>，最新提交变化时在应用内提醒你。</p>
    {w.active && w.ready && <BranchEditor key={w.revision} current={w.branch ?? ""} disabled={disabled} onSwitch={onSwitch}/>}
    {!w.collecting && !w.paused && <p className="watch-privacy">匿名只读公开仓库，首次检查不提醒。</p>}
    {note && <p className="watch-note">{note}</p>}
    <div className="watch-actions">
      {w.collecting && <div className="watch-times">
        {w.checkedAt && <span>上次成功 {when(w.checkedAt)}</span>}
        <span>{w.failure ? "下次重试" : "下次检查"} {next}</span>
      </div>}
      <div className="watch-buttons">
        {w.collecting && <button type="button" className="button button-secondary" disabled={disabled}
          onClick={()=>onAction("pause")}>{w.active ? "暂停监控" : "暂停采集"}</button>}
        {primary && <button key={primary.action} type="button" className="button button-primary" disabled={disabled}
          onClick={event=>{if (event.detail < 2) onAction(primary.action);}}>{primary.label}</button>}
      </div>
    </div>
    <details>
      <summary>检查记录</summary>
      {w.sha && !w.observedAt && <p>最近读到的提交 {commit(w.sha)}</p>}
      {w.failure && <p>最近一次失败 {w.failedAt ? when(w.failedAt) : "时间未知"}</p>}
      <ReadGaps history={history} />
      <p>首次检查不提醒，之后只比较最新一条提交。匿名读取公开仓库，不下载代码，不保存作者或提交说明。</p>
      <p>本机服务停止或电脑关机时不会检查。恢复后按上次记录比较。检测到变化后，可在「异常」查看提醒。</p>
      {w.sha && w.observedAt && <p>{when(w.observedAt)} {w.previous ? <>从 {commit(w.previous)} 变为</> : "首次记录"} {commit(w.sha)}</p>}
      {w.failure && <p>最近一次失败的错误码为 <code>{w.failure}</code></p>}
      {pending && !w.collecting && <p>不需要这项监控可以退回。退回后如需开启，须重新提交审核。
        <button type="button" className="text-button" disabled={disabled} onClick={()=>onAction("decline")}>退回并保持关闭</button></p>}
      <details className="watch-versions" onToggle={event=>setAdvanced(event.currentTarget.open)}>
        <summary>版本与高级设置</summary>
        {advanced && versions()}
      </details>
    </details>
  </article>;
}
