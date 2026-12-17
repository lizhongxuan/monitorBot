import type { Health } from "./types";
import { HealthIssues } from "./HealthIssues";
import { failedTotal, groups, healthSummary, issueTitle, metric } from "./health-model";
import "./health-issues.css";

interface Props {
  health: Health;
  onOpen: () => void;
  revision: number;
  canInspect?: boolean;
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

export function HealthPage({ health, revision, canInspect, onOpen, receipts }: Props) {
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
