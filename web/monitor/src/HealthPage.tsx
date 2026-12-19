import type { Health } from "./types";
import { HealthIssues } from "./HealthIssues";
import { failedTotal, groups, healthSummary, issueTitle, metric } from "./health-model";
import "./health-issues.css";

interface Props {
  health: Health;
  onOpen: () => void;
  revision: number;
  canInspect?: boolean;
  canChat?: boolean;
  receipts?: () => void;
}

function Readings({ health }: Pick<Props, "health">) {
  const metrics = health.metrics ?? {};
  return <span className="hp-readings">
    <span>最近采集<strong>{metric(metrics, "latestSourceEventAt")}</strong></span>
    <span>采集成功率 · 24 小时<strong>{metric(metrics, "collectorSuccessRate24h")}</strong></span>
    <span>执行中<strong>{metric(metrics, "runningJobs")}</strong></span>
    <span>等待执行<strong>{metric(metrics, "queuedJobs")}</strong></span>
  </span>;
}

const clockOf = (v: string | null) => v ? new Date(v).toLocaleTimeString("zh-CN", { hour12: false }) : "--";
/** 4 秒 / 5 分 2 秒 / 1 小时 3 分. */
export function spanText(ms: number | null): string {
  if (ms == null) return "--";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} 秒`;
  if (s < 3600) return `${Math.floor(s / 60)} 分${s % 60 ? ` ${s % 60} 秒` : ""}`;
  return `${Math.floor(s / 3600)} 小时${Math.floor(s % 3600 / 60) ? ` ${Math.floor(s % 3600 / 60)} 分` : ""}`;
}

/** Design (health 「发现与送达时延」): the latest alerts' stage times; a missing time is 「--」 with the reason under the row. */
export function LatencyTable({ rows }: { rows: NonNullable<Health["latency"]> }) {
  return <section className="hp-box hp-latency" aria-label="发现与送达时延">
    <div className="mb-line"><h3>发现与送达时延</h3><small>最近 24 小时的 {rows.length} 条异常</small></div>
    {rows.length ? <div className="table-wrap"><table>
      <thead><tr><th>异常 · 接入</th><th>源头发生</th><th>采集</th><th>触发</th><th>研判</th><th>送达</th><th>发生 → 发现 / 发现 → 通知</th></tr></thead>
      <tbody>{rows.map(r => <tr key={r.eventId}>
        <td>{r.title}<small>{r.mode}</small>{r.missing.length > 0 && <small>{r.missing.join("；")}</small>}</td>
        <td>{clockOf(r.happenedAt)}</td><td>{clockOf(r.receivedAt)}</td><td>{clockOf(r.triggeredAt)}</td><td>{clockOf(r.judgedAt)}</td>
        <td>{clockOf(r.deliveredAt)}{r.shownAt && <small>展示 {clockOf(r.shownAt)}</small>}</td>
        <td>{(r.findToNotifyMs ?? 0) > 600_000 ? <span className="slow">超过 10 分钟</span> : `${spanText(r.occurToFindMs)} / ${spanText(r.findToNotifyMs)}`}</td>
      </tr>)}</tbody></table></div>
      : <p>最近 24 小时没有异常，暂无时延可算。</p>}
    <small>源时间、采集、触发、研判和送达分别计时；「--」是那一步没有时间，原因写在那一行下面。</small>
  </section>;
}

export function HealthBrief({ health, onOpen }: Props) {
  const { title, tone } = healthSummary(health);
  return <button className="hp-box hp-brief" onClick={onOpen}>
    <span className="hp-head">系统健康<svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24"
      fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M5 12h14m-6-6 6 6-6 6" /></svg></span>
    <span className={"hp-state hp-" + tone}>{title}</span>
    <Readings health={health} />
  </button>;
}

const receiptState: Record<string, string> = { PENDING: "等待发送", SENDING: "发送中", SENT: "渠道已受理，未确认已读",
  FAILED: "未受理", UNKNOWN: "回执待核对", SKIPPED_QUIET: "安静时段跳过", SKIPPED_STALE: "已停止发送" };
const when = (v: string | null) => v ? new Date(v).toLocaleString("zh-CN", { hour12: false }) : "未知";

function Reliability({ info }: { info: NonNullable<Health["reliability"]> }) {
  const { gateway, actions, sends, sources } = info;
  return <>
    {gateway && <p>工具连接于 {when(gateway.failedAt)} {gateway.reason}。{gateway.recoveredAt
      ? "已通过进度查询验证恢复，时间 " + when(gateway.recoveredAt) : "暂时查不到最新进度。下次发消息时会重连，查询任务进度可验证恢复。"}</p>}
    {actions.length > 0 && <details className="hp-extra"><summary>有操作待核对，请先确认结果再继续</summary>
      {actions.map((a,i) => <p key={i}>{when(a.at)} · {a.receipt ? a.receipt + " 第 " + a.revision + " 版，第 " + a.attempt + " 次执行" : "主会话"} · {a.tool}</p>)}
    </details>}
    {sends.length > 0 && <details className="hp-extra"><summary>外部渠道回执{ sends.some(s => ["UNKNOWN","FAILED"].includes(s.outcome)) && " · 有未受理或待核对的通知"}</summary>
      <p>请在渠道中核对同一时间的记录。连接失败可在「我的设置」检查渠道。</p>
      {sends.map((s,i) => <p key={i}>{when(s.acceptedAt ?? s.createdAt)} · {s.channel} · {receiptState[s.outcome]} · {s.attempts} 次尝试
        {s.reason && " · " + s.reason}<br/><small>{s.ref}</small></p>)}
    </details>}
    {sources.length > 0 && <details className="hp-extra"><summary>采集覆盖情况</summary>
      {sources.map((s,i) => <p key={i}>{s.name} · 最后查全 {when(s.completeAt)} · 最近观测 {when(s.observedAt)}
        {s.error && " · 未查全，漏读数量未知 · " + s.error}</p>)}
    </details>}
  </>;
}

export function HealthPage({ health, revision, canInspect, canChat, onOpen, receipts }: Props) {
  const { title, tone, actions, notes } = healthSummary(health);
  const first = actions[0];
  const metrics = health.metrics ?? {};
  return <div className="hp-page">
    <section className="hp-box hp-summary" aria-label="健康结论">
      <div className="mb-line"><h2 className={"hp-state hp-" + tone}>{title}</h2><button className="text-button" onClick={receipts}>查看通知回执</button></div>
      {first && <p>{issueDetail(first)}</p>}
      {actions.slice(1).map((issue, i) => <details className="hp-extra" key={issue.id ?? i}>
        <summary>{issueTitle(issue)}</summary>
        <p>{issueDetail(issue)}</p>
      </details>)}
      {notes.length > 0 && <p>{notes.join("，")}。</p>}
      <div className="health-links">
        {canChat && actions.some(issue=>issue.id==="assistant-offline" || issue.id==="bot-connectivity") &&
          <a className="text-link" href="#settings/mine/bot">检查 Bot 设置</a>}
        {canChat && actions.some(issue=>issue.id==="failed-tasks") && <a className="text-link" href="#tasks">查看任务</a>}
        {health.issues?.some(issue=>issue.id==="unknown-data-freshness") &&
          <a className="text-link" href="#monitors/rules">核对监控与采集记录</a>}
      </div>
      {health.reliability && <Reliability info={health.reliability} />}

    </section>
    <section className="health-overview" aria-label="运行情况">
      <div className="mb-line"><h3>最近 24 小时</h3><small>积压与数据时效按当前状态显示</small></div>
      <div className="health-metrics">
        <div>采集成功率<strong>{metric(metrics,"collectorSuccessRate24h")}</strong>
          <small>{metric(metrics,"successfulCollectorPollJobs24h")} / {metric(metrics,"collectorPollJobs24h")} 批</small></div>
        <div>最新数据<strong>{metric(metrics,"latestSourceEventAt")}</strong>
          <small>{metric(metrics,"staleDataSources")} 个来源超时</small></div>
        {/* Design (health 最近 24 小时): 积压的异常 and Bot 处理错误; the job queue stays, as this tile's second line. */}
        <div>积压的异常<strong>{metric(metrics,"openTickets")}</strong>
          <small>{metric(metrics,"queuedJobs")} 个任务排队 · {metric(metrics,"runningJobs")} 个执行中</small></div>
        {/* UI P1-6: failed tasks count too, not only monitoring operations. */}
        <div>Bot 处理错误<strong>{failedTotal(metrics)}</strong>
          <small>其中任务 {metric(metrics,"failedTasks24h")} 项 · {metric(metrics,"unknownBotSubmissions")} 项提交待核对</small></div>
        <div>通知送达<strong>{metrics.notifications24h===0 ? "暂无通知" : metric(metrics,"deliveredNotifications24h")+" / "+metric(metrics,"notifications24h")}</strong>
          <small>不含已静默通知</small></div>
      </div>
    </section>
    {health.latency && <details className="hp-box ux-latency">
      <summary>发现与送达用时 · 最近 24 小时 {health.latency.length} 条异常</summary>
      <LatencyTable rows={health.latency}/>
    </details>}
    {canInspect && <HealthIssues revision={revision} onRetried={onOpen} />}
    <section className="hp-box hp-metrics" aria-label="详细指标">
      <h3>运行明细</h3>
      {groups.map(([label, fields]) => <details key={label}>
        <summary>{label}</summary>
        <dl>{Object.entries(fields).map(([key, name]) =>
          <div key={key}><dt>{name}</dt><dd>{metric(metrics, key)}</dd></div>)}</dl>
      </details>)}
    </section>
  </div>;
}

function issueDetail(issue: Health["issues"][number]) {
  switch (issue.id) {
    case "bot-connectivity": return "请检查助手服务。已失败的操作需单独核对，连接恢复后不会自动重发。";
    case "expired-leases": return "后台任务未按时更新，请检查执行服务。";
    case "unknown-results": return "请先核对提交或通知的回执，避免重复发送。";
    case "bot-rate-limited": return "达到调用上限，系统将在允许后继续执行。";
    case "queued-jobs": return "如果长时间没有进展，请检查执行服务。";
    case "failed-operations": return "请核对失败原因，确认服务恢复后再重试。";
    default: return issue.message;
  }
}
