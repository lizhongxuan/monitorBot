import { useState, type ReactNode } from "react";
import type { GithubWatch, WatchAction } from "./types";
import { cadence, startAction, watchState } from "./watch-state";
import "./github-watch.css";

const time = new Intl.DateTimeFormat("zh-CN", {month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",second:"2-digit",hourCycle:"h23"});
function when(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "时间未知" : <time dateTime={value} title={date.toLocaleString()}>{time.format(date)}</time>;
}

export function GithubWatchCard({watch:w, disabled, onAction, versions}: {
  versions: ()=>ReactNode;
  watch: GithubWatch; disabled: boolean; onAction: (action:WatchAction)=>void;
}) {
  const [advanced,setAdvanced] = useState(false);
  const state = watchState(w);
  const primary = startAction(w);
  const pending = w.rule === "PENDING" || w.collection === "PENDING";
  const commit = (sha:string) => <a href={`https://github.com/${w.repo}/commit/${sha}`} target="_blank"
    rel="noreferrer" title={sha} aria-label={`在 GitHub 打开提交 ${sha}`}><code>{sha.slice(0, 10)}</code> ↗</a>;
  return <article className="repo-watch" aria-label={w.repo}>
    <div className="watch-heading">
      <h3><span>GitHub</span>{w.repo}</h3>
      <span className="watch-state" data-state={state.tone} role="status">{state.title}</span>
    </div>
    <p>{cadence(w.seconds)}检查默认分支，最新提交变化时在应用内提醒你。</p>
    <p className="watch-privacy">匿名只读公开仓库。只保留仓库名和提交编号，首次读取作为基准，不发提醒。</p>
    {(w.collecting || w.checkedAt || w.failedAt) && <dl className="watch-times">
      <div><dt>上次成功</dt><dd>{w.checkedAt ? when(w.checkedAt) : "暂无记录"}</dd></div>
      <div><dt>上次读到的提交</dt><dd>{w.sha ? commit(w.sha) : "暂未读到"}</dd></div>
      {w.failure && <div><dt>最近失败</dt><dd>{w.failedAt ? when(w.failedAt) : "时间未知"}</dd></div>}
      <div><dt>{w.failure ? "下次重试" : "下次计划"}</dt><dd>
        {!w.collecting ? "已停止" : w.checking ? "正在检查" : !w.nextAt ? "未安排" :
          new Date(w.nextAt).getTime() <= Date.now() ? "已到时间，等待执行" : when(w.nextAt)}
      </dd></div>
    </dl>}
    {(state.note || primary || w.collecting) && <div className="watch-actions">
      {state.note && <span>{state.note}</span>}
      <div>
        {w.collecting && <button type="button" className="button button-secondary" disabled={disabled}
          onClick={()=>onAction("pause")}>{w.active ? "暂停监控" : "暂停采集"}</button>}
        {primary && <button key={primary.action} type="button" className="button button-primary" disabled={disabled}
          onClick={event=>{if (event.detail < 2) onAction(primary.action);}}>{primary.label}</button>}
      </div>
    </div>}
    <details>
      <summary>采集说明{w.checkedAt || w.failure ? "与记录" : ""}</summary>
      <p>这台电脑通过 GitHub 公开接口读取默认分支最近一条提交，不使用你的账号，不下载代码，不保存作者或提交说明。两次检查之间有多次提交时，只比较最新一条。</p>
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
