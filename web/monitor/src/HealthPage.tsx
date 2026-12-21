import type { Health } from "./types";
import { useRef } from "react";
import { Glyph } from "./Navigation";
import { failedTasksHash } from "./sessions";
import { useHealthIssues } from "./HealthIssues";
import { countOf, failedTotal, groups, checkTime, serviceOverview, shortTime, metric, type Notice } from "./health-model";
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
    <span>最近收到新数据<strong>{metric(metrics, "latestSourceEventAt")}</strong></span>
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

export function HealthBrief({ health, onOpen }: Props) {
  const { lead, tone } = serviceOverview(health);
  return <button className="hp-box hp-brief" onClick={onOpen}>
    <span className="hp-head">系统健康<svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24"
      fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M5 12h14m-6-6 6 6-6 6" /></svg></span>
    <span className={"hp-state hp-" + tone}>{lead.title}</span>
    <Readings health={health} />
  </button>;
}

const receiptState: Record<string, string> = { PENDING: "等待发送", SENDING: "发送中", SENT: "渠道已受理，未确认已读",
  FAILED: "未受理", UNKNOWN: "回执待核对", SKIPPED_QUIET: "安静时段跳过", SKIPPED_STALE: "已停止发送" };
const when = (v: string | null) => v ? new Date(v).toLocaleString("zh-CN", { hour12: false }) : "未知";

function Latency({ rows }: { rows: NonNullable<Health["latency"]> }) {
  return <details>
    <summary>从发现到通知用了多久<small>最近 24 小时 · {rows.length} 条记录</small></summary>
    {!rows.length && <p>暂无可计算用时的记录。</p>}
    {rows.map((r, i) => <article className="hp-timing" key={r.eventId + i}>
      <strong>{r.title}</strong> · {r.mode}
      <p>发生到发现 {spanText(r.occurToFindMs)} · 发现到通知 {spanText(r.findToNotifyMs)}
        {(r.findToNotifyMs ?? 0) > 600_000 && <strong>（超过 10 分钟）</strong>}</p>
      <dl>{([["源头发生", r.happenedAt], ["采集", r.receivedAt], ["触发", r.triggeredAt],
        ["研判", r.judgedAt], ["送达", r.deliveredAt], ["展示", r.shownAt]] as const).map(([label, at]) =>
          <div key={label}><dt>{label}</dt><dd>{clockOf(at)}</dd></div>)}</dl>
      {r.missing.length > 0 && <p>{r.missing.join("；")}</p>}
    </article>)}
  </details>;
}

function SourceHistory({ health }: { health: Health }) {
  const sources = health.reliability?.sources ?? [];
  if (!sources.length) return null;
  return <details data-record="coverage">
    <summary>检查记录详情</summary>
    {sources.map((s, i) => <article key={i}>
      <strong>{s.name}</strong>{s.error && " · 未查全，漏读数量未知 · " + s.error}
      <p>最后查全 {when(s.completeAt)} · 最近观测 {when(s.observedAt)}</p>
    </article>)}
  </details>;
}

function JobHistory({ info }: { info: NonNullable<Health["reliability"]> }) {
  const { gateway, actions } = info;
  return <>
    {gateway && <details data-record="gateway">
      <summary>工具连接<small>{gateway.recoveredAt ? "已恢复" : "待验证"}</small></summary>
      <p>{when(gateway.failedAt)} · {gateway.reason}</p>
      {gateway.recoveredAt && <p>{when(gateway.recoveredAt)} · 已通过进度查询验证恢复</p>}
    </details>}
    {actions.length > 0 && <details data-record="actions">
      <summary>待核对的操作</summary>
      {actions.map((a, i) => <p key={i}>{when(a.at)} · {a.receipt ? a.receipt + " 第 " + a.revision + " 版，第 " + a.attempt + " 次执行" : "主会话"} · {a.tool}</p>)}
    </details>}
  </>;
}

function ChannelHistory({ sends }: { sends: NonNullable<Health["reliability"]>["sends"] }) {
  return <details data-record="sends">
    <summary>外部渠道回执</summary>
    <p>请在渠道中核对同一时间的记录。连接失败时，可在「来源与通知」检查渠道。</p>
    {sends.map((s, i) => <article key={i}>
      <strong>{s.channel} · {receiptState[s.outcome] ?? "待核对"}</strong>
      <p>{when(s.acceptedAt ?? s.createdAt)} · {s.attempts} 次尝试{s.reason && " · " + s.reason}</p>
      <small>{s.ref}</small>
    </article>)}
  </details>;
}

function dailyLines(metrics: Health["metrics"]) {
  const polls = countOf(metrics, "collectorPollJobs24h");
  const success = countOf(metrics, "successfulCollectorPollJobs24h");
  const total = countOf(metrics, "notifications24h");
  const sent = countOf(metrics, "deliveredNotifications24h");
  const failed = failedTotal(metrics);
  return {
    sources: polls == null || success == null || success > polls ? "暂无统计"
      : !polls ? "还没有检查记录" : success === polls ? `${polls} 次检查全部成功` : `检查 ${polls} 次，${success} 次成功`,
    jobs: failed === "待核对" ? "暂无统计" : failed === "0" ? "没有失败记录" : `${failed} 次失败`,
    notifications: total == null || sent == null || sent > total ? "暂无统计"
      : !total ? "没有需要发送的通知" : sent === total ? `${total} 条全部送达` : `共 ${total} 条，已送达 ${sent} 条`,
  };
}

function Checks({ health, linkedMonitor }: { health: Health; linkedMonitor: string | undefined }) {
  const checks = health.sourceChecks ?? [];
  if (!checks.length) return null;
  const priority = (s: typeof checks[number]) => s.state === "paused" ? 2 : s.failed || s.state !== "fresh" ? 0 : 1;
  return <div className="hp-checks">
    {[...checks].sort((a,b) => priority(a) - priority(b)).map((s,i) =>
      <article key={s.collectorId ?? i}>
        <div><strong>{s.name}</strong>
          <p>{s.state === "paused" ? "已暂停" : s.invalid ? "需要重新授权" : s.failed ? "上次检查没成功"
            : s.state === "late" ? s.poll ? "没有按时检查" : "没有按时更新"
            : s.state === "unknown" ? "还不能判断是否按时更新" : s.poll ? "已检查" : "已收到数据"}
            {checkTime(s) && " · " + checkTime(s)}</p></div>
        {s.collectorId && s.collectorId !== linkedMonitor &&
          <a href={"#monitors/rules/" + s.collectorId}>查看监控<Glyph name="right"/></a>}
      </article>)}
  </div>;
}

export function HealthPage({ health, revision, canInspect, canChat, onOpen, receipts }: Props) {
  const { lead, tone, rest } = serviceOverview(health);
  const metrics = health.metrics ?? {};
  const read = (key: string) => metric(metrics, key);
  const info = health.reliability;
  const details = useRef<HTMLDivElement>(null);
  const timestamp = health.observedAt && Number.isFinite(Date.parse(health.observedAt)) ? health.observedAt : null;
  const records = useHealthIssues(!!canInspect, timestamp ? Date.parse(timestamp) : revision, onOpen);
  const lines = dailyLines(metrics);
  const tickets = countOf(metrics, "openTickets");
  const assistant = read("assistantService");

  function reveal({ destination, record }: Notice) {
    const section = details.current?.querySelector<HTMLDetailsElement>(`details[data-section="${destination}"]`);
    if (!section) return;
    section.open = true;
    const entry = record && section.querySelector<HTMLDetailsElement>(`details[data-record="${record}"]`);
    if (entry) entry.open = true;
    const summary = (entry || section).querySelector("summary");
    summary?.focus({ preventScroll: true });
    summary?.scrollIntoView({ block: "nearest" });
  }

  function action(notice: Notice) {
    const arrow = <Glyph name="right"/>;
    if (notice.monitor) return <a href={"#monitors/rules/" + notice.monitor}>查看监控{arrow}</a>;
    switch (notice.destination) {
      case "tasks": return canChat && <a href={failedTasksHash(timestamp)}>查看任务{arrow}</a>;
      case "bot": return canChat && <a href="#settings/mine/bot">检查助手设置{arrow}</a>;
      case "gaps": return <a href="#monitors/gaps">查看缺少的条件{arrow}</a>;
      case "receipts": return receipts && <button onClick={receipts}>查看发送记录{arrow}</button>;
      case undefined: return null;
      default: {
        if (notice.destination === "sources" && !health.sourceChecks?.length && !info?.sources.length && !canInspect)
          return <a href="#monitors/rules">查看监控{arrow}</a>;
        return <button onClick={() => reveal(notice)}>{notice.label ?? sections[notice.destination].label}{arrow}</button>;
      }
    }
  }

  const sections = {
    sources: {
      icon: "capabilities", label: "查看检查记录",
      content: <>
        <Checks health={health} linkedMonitor={lead.monitor}/>
        {records.list("credential", "source")}
        {!health.sourceChecks?.length && <a className="text-link" href="#monitors/rules">查看监控列表</a>}
      </>,
      extra: <SourceHistory health={health}/>,
      fields: { latestSourceEventAt: "最近收到新数据", collectorSuccessRate24h: "24 小时检查成功率" },
    },
    jobs: {
      icon: "tasks", label: "查看处理记录",
      content: <>
        {info && <JobHistory info={info}/>}
        {records.list("unknown", "failed", "limited", "due", "future")}
        <p>正在执行 {read("runningJobs")} 项 · 排队 {read("queuedJobs")} 项</p>
      </>,
      fields: { failedOperations24h: "24 小时失败操作" },
    },
    notifications: {
      icon: "notifications", label: "查看发送记录",
      content: <>
        {info && info.sends.length > 0 && <ChannelHistory sends={info.sends}/>}
        {health.latency && <Latency rows={health.latency}/>}
        <p>统计不含已静默的通知。</p>
      </>,
      fields: { notifications24h: "24 小时应发通知", deliveredNotifications24h: "已送达" },
    },
  } as const;
  const visible = Math.max(1, rest.filter(item => item.error).length);
  const list = (items: Notice[]) => items.length > 0 && <ul className="hp-notices">
    {items.map((item, i) => <li key={i}>
      <div><strong>{item.title}</strong><p>{item.detail}</p></div>{action(item)}
    </li>)}
  </ul>;

  return <div className="hp-page">
    <section className={"hp-summary hp-" + tone} aria-label="当前状态">
      <header>
        <span className="hp-signal"><Glyph name={tone === "error" || tone === "warning" ? "risk" :
          tone === "info" ? "tasks" : "health"}/></span>
        <div>
          <h2>{lead.title}</h2>
          {lead.detail && <p>{lead.detail}</p>}
        </div>
        {action(lead)}
      </header>
      {list(rest.slice(0,visible))}
      {rest.length > visible && <details className="hp-more">
        <summary>查看其他 {rest.length - visible} 条提醒</summary>
        {list(rest.slice(visible))}
      </details>}
    </section>

    <section aria-label="最近 24 小时">
      <div className="hp-caption">
        <h3>最近 24 小时</h3>
        {timestamp && <time dateTime={timestamp}>更新于 {shortTime(timestamp)}</time>}
      </div>
      {records.status}
      <div className="hp-sections" ref={details}>
        {groups.map(([label, fields, id]) => {
          const group = sections[id];
          return <details key={id} data-section={id}
            onToggle={e => { if (id === "jobs" && !e.currentTarget.open) records.cancelConfirmation(); }}>
            <summary><Glyph name={group.icon}/><span>{label}</span><small>{lines[id]}</small></summary>
            <div className="hp-details">
              {group.content}
              <details className="hp-metrics"><summary>更多数据</summary>
                {"extra" in group && group.extra}
                <dl>{Object.entries({...group.fields,...fields}).map(([key, name]) =>
                  <div key={key}><dt>{name}</dt><dd>{read(key)}</dd></div>)}</dl>
              </details>
            </div>
          </details>;
        })}
      </div>
    </section>
    <div className="hp-footer">
      {(assistant === "在线" || assistant === "离线") && <span data-online={assistant==="在线"}>助手{assistant}</span>}
      {!!tickets && <a href="#desk/events">{tickets} 条异常还没关闭<Glyph name="right"/></a>}
    </div>
  </div>;
}
