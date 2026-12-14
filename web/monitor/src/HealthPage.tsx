import type { Health } from "./types";
import { HealthIssues } from "./HealthIssues";
import { groups, healthSummary, issueTitle, metric } from "./health-model";
import "./health-issues.css";

interface Props {
  health: Health;
  onOpen: () => void;
  revision: number;
  canInspect?: boolean;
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

export function HealthPage({ health, revision, canInspect, onOpen }: Props) {
  const { title, tone, actions, notes } = healthSummary(health);
  const first = actions[0];
  const metrics = health.metrics ?? {};
  return <div className="hp-page">
    <section className="hp-box hp-summary" aria-label="运行情况">
      <h2 className={"hp-state hp-" + tone}>{title}</h2>
      {first && <p>{issueDetail(first)}</p>}
      {actions.slice(1).map((issue, i) => <details className="hp-extra" key={issue.id ?? i}>
        <summary>{issueTitle(issue)}</summary>
        <p>{issueDetail(issue)}</p>
      </details>)}
      {notes.length > 0 && <p>{notes.join("，")}。</p>}
      <Readings health={health}/>
    </section>
    {canInspect && <HealthIssues revision={revision} onRetried={onOpen} />}
    <section className="hp-box hp-metrics" aria-label="详细指标">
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
