import { useState, type ReactNode } from "react";
import type { GithubWatch, WatchAction, ReadGap } from "./types";
import { cadence, startAction, watchState } from "./watch-state";
import "./github-watch.css";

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
        {when(gap.startedAt)}{gap.recoveredAt ? <> 至 {when(gap.recoveredAt)}</> : " 起"}
      </a>
      <span>{!gap.recoveredAt ? "读取中断" : gap.missing ? "已恢复，期间的变化无法确认" : "已恢复"}</span>
    </li>)}</ul>
  </div>;
}

export function GithubWatchCard({watch:w, disabled, onAction, versions, history}: {
  history: History;
  versions: ()=>ReactNode;
  watch: GithubWatch; disabled: boolean; onAction: (action:WatchAction)=>void;
}) {
  const [advanced,setAdvanced] = useState(false);
  const state = watchState(w);
  const interrupted = w.active && history.gaps?.some(gap => !gap.recoveredAt);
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
    <p>{cadence(w.seconds)}检查默认分支，最新提交变化时在应用内提醒你。</p>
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
