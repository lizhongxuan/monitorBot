import { useEffect, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { clearDrafts, draftKey, readDraft, saveDraft } from "./draft-storage";
import { HealthIssues } from "./HealthIssues";
import { ConnectionReviewPanel } from "./Reminder";
import { ChatWorkspace, WorkHeader } from "./ChatWorkspace";
import { ConfigurationVersionEditor } from "./ConfigurationVersionEditor";
import { connectionApi } from "./connection-api";
import { MonitorApiError, monitorApi } from "./api";
import { ReuseEvidence } from "./ReuseEvidence";
import type { CapabilityFilters } from "./api";
import { reviewAssociation, reviewVersion as currentReviewVersion, reusableCollectorCandidates, reuseSelectionKey, runningCollector, type ReviewItem } from "./review-associations";
import type {
  AuthOptions,
  Capability,
  ConfigurationVersionDraft,
  EventDetail,
  Gap,
  Health,
  MonitorEvent,
  MonitorRequest,
  MonitorRequestDetail,
  Notification,
  Operation,
  ReusedCollectorSelection,
  ReviewedConfiguration,
  RulePreviewResult,
  Session,
} from "./types";

type Load<T> =
  | { state: "loading" }
  | { state: "ready"; value: T }
  | { state: "error"; error: string };

interface Snapshot {
  session: Load<Session>;
  requests: Load<MonitorRequest[]>;
  capabilities: Load<Capability[]>;
  gaps: Load<Gap[]>;
  rules: Load<ReviewedConfiguration[]>;
  collectors: Load<ReviewedConfiguration[]>;
  events: Load<MonitorEvent[]>;
  notifications: Load<Notification[]>;
  health: Load<Health>;
}

type View = "overview" | "requests" | "capabilities" | "reviews" | "events" | "notifications" | "health";
type ReviewOrder = "rules-first" | "collectors-first";

interface ReviewAdvance {
  kind: ReviewItem["kind"];
  id: string;
  version: number;
  name: string;
}

const navItems: Array<{ id: View; label: string; icon: string; group: string }> = [
  { id: "overview", label: "运行总览", icon: "◫", group: "监控" },
  { id: "requests", label: "需求与缺口", icon: "▤", group: "监控" },
  { id: "capabilities", label: "能力目录", icon: "◇", group: "配置" },
  { id: "reviews", label: "规则与采集器", icon: "☷", group: "配置" },
  { id: "events", label: "事件与工单", icon: "⚑", group: "处置" },
  { id: "notifications", label: "通知记录", icon: "◉", group: "处置" },
  { id: "health", label: "系统健康", icon: "⌁", group: "系统" },
];

const emptySnapshot = (): Snapshot => ({
  session: { state: "loading" },
  requests: { state: "loading" },
  capabilities: { state: "loading" },
  gaps: { state: "loading" },
  rules: { state: "loading" },
  collectors: { state: "loading" },
  events: { state: "loading" },
  notifications: { state: "loading" },
  health: { state: "loading" },
});

async function capture<T>(operation: Promise<T>): Promise<Load<T>> {
  try {
    return { state: "ready", value: await operation };
  } catch (error) {
    return {
      state: "error",
      error: error instanceof Error ? error.message : "读取失败，请稍后重试。",
    };
  }
}

function items<T>(resource: Load<{ items: T[] }>): Load<T[]> {
  if (resource.state === "ready") return { state: "ready", value: resource.value.items };
  return resource;
}

function reviewItemsFromSnapshot(snapshot: Snapshot): ReviewItem[] {
  return [
    ...(snapshot.rules.state === "ready" ? snapshot.rules.value.map((item) => ({ ...item, kind: "rules" as const })) : []),
    ...(snapshot.collectors.state === "ready" ? snapshot.collectors.value.map((item) => ({ ...item, kind: "collectors" as const })) : []),
  ];
}

function reviewItemStatus(item: ReviewItem): string {
  return currentReviewVersion(item)?.status ?? item.status;
}

function reviewObjectType(item: ReviewItem): string {
  const value = currentReviewVersion(item)?.definition?.objectType;
  return typeof value === "string" && value.trim() ? value.trim() : "未绑定对象";
}

function reviewItemKey(item: ReviewItem): string {
  return `${item.kind}:${item.id}:v${item.currentVersion}`;
}

function orderReviewItems(itemsToOrder: ReviewItem[], order: ReviewOrder): ReviewItem[] {
  const kindRank = order === "rules-first"
    ? { rules: 0, collectors: 1 }
    : { collectors: 0, rules: 1 };
  return [...itemsToOrder].sort((left, right) =>
    kindRank[left.kind] - kindRank[right.kind]
    || reviewObjectType(left).localeCompare(reviewObjectType(right), "zh-CN")
    || left.name.localeCompare(right.name, "zh-CN")
    || left.currentVersion - right.currentVersion
    || left.id.localeCompare(right.id));
}

function formatDate(value?: string): string {
  if (!value) return "时间未提供";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "时间未提供";
  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

function labelForStatus(status?: string): string {
  const labels: Record<string, string> = {
    RECEIVED: "已登记",
    TRIALING: "试跑中",
    GAPS: "存在缺口",
    READY: "待配置",
    OPEN: "待处理",
    RESOLVED: "已解决",
    IN_PROGRESS: "跟进中",
    CLOSED: "已关闭",
    DRAFT: "草稿",
    PENDING_REVIEW: "待审核",
    APPROVED: "已批准",
    REJECTED: "已退回",
    ACTIVE: "运行中",
    ENABLED: "运行中",
    PAUSED: "已暂停",
    healthy: "运行正常",
    warning: "需要关注",
    error: "服务异常",
    PASS: "未发现风险",
    RISK: "确认风险",
    UNKNOWN: "待确认",
    PENDING: "待发送",
    DELIVERED: "已送达",
    FAILED: "发送失败",
    SILENCED: "已静默",
    QUEUED: "排队中",
    RUNNING: "处理中",
    FRESH: "新鲜",
    STALE: "已过刷新周期",
    EXPIRED: "已过期",
    RATE_LIMITED: "限流等待",
    SUBMITTING: "正在提交",
    WAITING_APPROVAL: "等待底座内人工审批",
    SUBMIT_UNKNOWN: "提交结果未知",
    DONE: "已完成",
  };
  return status ? labels[status] ?? status : "状态未知";
}

function toneForStatus(status?: string): string {
  if (status === "RISK" || status === "FAILED" || status === "REJECTED" || status === "error") return "danger";
  if (status === "healthy" || status === "PASS" || status === "APPROVED" || status === "ACTIVE" || status === "ENABLED" || status === "DELIVERED" || status === "DONE" || status === "FRESH") return "success";
  if (status === "warning" || status === "STALE" || status === "EXPIRED" || status === "RATE_LIMITED") return "warning";
  if (status === "UNKNOWN" || status === "SUBMIT_UNKNOWN" || status === "WAITING_APPROVAL") return "warning";
  if (status === "OPEN" || status === "PENDING" || status === "PENDING_REVIEW" || status === "DRAFT") return "accent";
  return "neutral";
}

function healthMetricLabel(key: string): string {
  const labels: Record<string, string> = {
    sourceEvents: "来源事件数",
    latestSourceEventAt: "最近来源时间",
    activeDataSources: "已启用数据源",
    freshDataSources: "新鲜数据源",
    staleDataSources: "已过刷新周期的数据源",
    unknownFreshnessDataSources: "新鲜度未知的数据源",
    collectorPollJobs24h: "近 24 小时采集轮询次数",
    successfulCollectorPollJobs24h: "近 24 小时成功轮询",
    failedCollectorPollJobs24h: "近 24 小时失败轮询",
    currentCollectorPollFailures: "最近一次轮询失败的采集器",
    currentInvalidSourceCredentials: "当前凭证无效的采集器",
    collectorSuccessRate24h: "近 24 小时采集成功率",
    queuedJobs: "可执行队列任务",
    scheduledJobs: "未来定时任务",
    oldestReadyJobWaitSeconds: "可执行队列最长等待",
    botRateLimitedJobs: "等待 Bot 限流重试",
    botRateLimitEvents24h: "近 24 小时 Bot 限流次数",
    botNextRetryAt: "下次 Bot 限流重试",
    currentUnavailableBots: "当前不可用的 Bot",
    runningJobs: "运行中任务",
    expiredLeases: "过期租约",
    failedJobs: "失败任务",
    activeOperations: "进行中操作",
    unknownBotSubmissions: "Bot 结果未知",
    failedOperations: "失败操作",
    pendingNotifications: "待发送通知",
    failedNotifications: "失败通知",
    unknownNotifications: "通知回执未知",
    openTickets: "未关闭工单",
    openGaps: "待补齐缺口",
    affectedRules: "仍有未关闭事件的规则",
    botConnectivity: "OpenMausBot 连接",
    sourceConnectivity: "数据源连接",
    credentialValidity: "凭证有效性",
    sourceFreshness: "数据新鲜度",
    lastAuditAt: "最近审计时间",
  };
  return labels[key] ?? key;
}

function healthMetricValue(key: string, value: unknown): string {
  if (key === "collectorSuccessRate24h") {
    if (value == null) return "未知（近 24 小时无采集轮询记录）";
    const rate = Number(value);
    return Number.isFinite(rate) ? `${rate.toFixed(1)}%` : "未知";
  }
  if (key === "oldestReadyJobWaitSeconds" && typeof value === "number") return `${value} 秒`;
  if (key === "botNextRetryAt") {
    return typeof value === "string" && Number.isFinite(Date.parse(value)) ? formatDate(value) : "暂无重试排期";
  }
  if (value == null) return key === "latestSourceEventAt" || key === "lastAuditAt" ? "暂无记录" : "未知";
  if (key === "botConnectivity" && value === "UNKNOWN") return "未知（未探测）";
  if (key === "botConnectivity" && value === "UNAVAILABLE") return "最近响应显示不可用";
  if ((key === "sourceConnectivity" || key === "credentialValidity") && value === "UNKNOWN") return "未知（未探测）";
  if (key === "credentialValidity" && value === "INVALID") return "发现无效凭证";
  if (key === "sourceFreshness") {
    if (value === "FRESH") return "新鲜";
    if (value === "STALE") return "已过刷新周期";
    if (value === "UNKNOWN") return "未知（无刷新周期或尚无来源样本）";
  }
  if (key === "latestSourceEventAt" || key === "lastAuditAt") {
    return typeof value === "string" && Number.isFinite(Date.parse(value)) ? formatDate(value) : "未知";
  }
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "未知";
  return String(value);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : "操作失败，请稍后重试。";
}

function roleLabel(session: Session): string {
  const roles = session.actor.roles.map((role) => ({
    super_admin: "超级管理员",
    admin: "管理员",
    reviewer: "审核员",
    operator: "运营人员",
    viewer: "只读用户",
  }[role] ?? role));
  return roles.length ? roles.join(" · ") : "无已授权角色";
}

function LoadState({ state, error, onRetry }: { state: "loading" | "error"; error?: string | undefined; onRetry: () => void }) {
  if (state === "loading") {
    return <div className="state-card" role="status"><span className="spinner" />正在读取服务端数据…</div>;
  }
  return (
    <div className="state-card state-error" role="alert">
      <span className="state-symbol">!</span>
      <div><strong>暂时无法读取</strong><p>{error}</p></div>
      <button className="button button-quiet" onClick={onRetry}>重试</button>
    </div>
  );
}

function EmptyState({ title, detail }: { title: string; detail: string }) {
  return (
    <div className="empty-state">
      <div className="empty-icon">⌕</div>
      <strong>{title}</strong>
      <p>{detail}</p>
    </div>
  );
}

function StatusPill({ status }: { status?: string | undefined }) {
  return <span className={"status-pill tone-" + toneForStatus(status)}><i />{labelForStatus(status)}</span>;
}

function Panel({
  title,
  description,
  action,
  children,
  className = "",
}: {
  title: string;
  description?: string;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={"panel " + className}>
      <div className="panel-heading">
        <div><h2>{title}</h2>{description && <p>{description}</p>}</div>
        {action}
      </div>
      {children}
    </section>
  );
}

function RequestConversationPanel({
  requestId,
  canOperate,
  canSubmit,
  busy,
  onSubmit,
}: {
  requestId: string;
  canOperate: boolean;
  canSubmit: boolean;
  busy: boolean;
  onSubmit: (answer: string) => Promise<boolean>;
}) {
  const [expanded, setExpanded] = useState(false);
  const [details, setDetails] = useState<Load<MonitorRequestDetail> | null>(null);
  const [answer, setAnswer] = useState("");

  useEffect(() => {
    if (!expanded) return;
    let current = true;
    setDetails({ state: "loading" });
    void monitorApi.requestDetails(requestId)
      .then((value) => { if (current) setDetails({ state: "ready", value }); })
      .catch((error) => { if (current) setDetails({ state: "error", error: errorText(error) }); });
    return () => { current = false; };
  }, [requestId, expanded]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    const value = answer.trim();
    if (!value || busy) return;
    if (await onSubmit(value)) {
      setAnswer("");
      setExpanded(false);
    }
  }

  const messages = details?.state === "ready" ? details.value.messages : [];
  return (
    <div className="request-clarification">
      <button type="button" className="text-button" onClick={() => setExpanded((value) => !value)}>
        {expanded ? "收起对话" : "查看对话记录"}
      </button>
      {expanded && (
        <div className="conversation-panel">
          {details?.state === "loading" && <p>正在读取对话记录…</p>}
          {details?.state === "error" && <p role="alert" className="form-error">{details.error}</p>}
          {details?.state === "ready" && (messages.length > 0
            ? <div className="conversation-list">
                {messages.map((message) => (
                  <article className={`conversation-message conversation-message-${message.role.toLowerCase()}`} key={message.id}>
                    <div className="conversation-heading">
                      <strong>{message.role === "USER" ? "用户" : message.role === "ASSISTANT" ? "监控助手" : "流程状态"}</strong>
                      <span>{formatDate(message.createdAt ?? undefined)}</span>
                    </div>
                    <p>{message.content}</p>
                    <div className="meta-line">
                      <span><b>需求版本</b>v{message.requestVersion}</span>
                      {message.createdBy && <span><b>提交者</b>{message.createdBy}</span>}
                      {message.operationId && <span title={message.operationId}><b>操作</b>{message.operationId.slice(0, 8)}</span>}
                      {message.metadata.operationStatus && <span><b>状态</b>{message.metadata.operationStatus}</span>}
                      {message.metadata.botId && <span><b>Bot</b>{message.metadata.botId}</span>}
                      {message.metadata.thread && <span title={message.metadata.thread}><b>线程</b>{message.metadata.thread.slice(0, 12)}</span>}
                      {message.metadata.draftStatus && <span><b>规则草稿</b>{message.metadata.draftStatus}</span>}
                      {message.metadata.collectorDraftStatus && <span><b>采集器草稿</b>{message.metadata.collectorDraftStatus}</span>}
                      {message.metadata.ruleId && <span title={message.metadata.ruleId}><b>规则</b>{message.metadata.ruleId.slice(0, 8)}{message.metadata.ruleVersion ? ` · v${message.metadata.ruleVersion}` : ""}</span>}
                      {message.metadata.collectorId && <span title={message.metadata.collectorId}><b>采集器</b>{message.metadata.collectorId.slice(0, 8)}{message.metadata.collectorVersion ? ` · v${message.metadata.collectorVersion}` : ""}</span>}
                    </div>
                  </article>
                ))}
              </div>
            : <p>还没有对话消息。</p>)}
          {canSubmit && (
            <form className="request-form" onSubmit={(event) => void submit(event)}>
              <label>补充答复<textarea
                value={answer}
                onChange={(event) => setAnswer(event.target.value)}
                required
                maxLength={4_000}
                rows={3}
                placeholder="回答当前缺口或补充监控口径；提交后系统会自动复检。"
              /></label>
              <button className="button button-primary" type="submit" disabled={busy || !answer.trim()}>
                {busy ? "提交中…" : "提交答复并复检"}
              </button>
            </form>
          )}
          {!canOperate && <p>当前身份为只读，可查看对话记录。</p>}
          {canOperate && !canSubmit && <p>仅待澄清需求可以继续补充。</p>}
        </div>
      )}
    </div>
  );
}

function StatCard({
  label,
  value,
  detail,
  icon,
  tone = "blue",
}: {
  label: string;
  value: string | number;
  detail: string;
  icon: string;
  tone?: string;
}) {
  return (
    <article className="stat-card">
      <div className={"stat-icon stat-icon-" + tone}>{icon}</div>
      <div className="stat-copy"><span>{label}</span><strong>{value}</strong><small>{detail}</small></div>
      <span className="stat-mark" aria-hidden="true">↗</span>
    </article>
  );
}

function getLoad<T, U>(resource: Load<T>, map: (value: T) => U): Load<U> {
  if (resource.state === "ready") return { state: "ready", value: map(resource.value) };
  return resource;
}

export function App() {
  const [view, setView] = useState<View>("overview");
  const [panelTarget, setPanelTarget] = useState<ReviewAdvance>();
  const [reviewTarget, setReviewTarget] = useState<ReviewAdvance>();
  const [chatOpen, setChatOpen] = useState(true);
  const [data, setData] = useState<Snapshot>(emptySnapshot);
  const revision = useRef(0);
  const [refreshing, setRefreshing] = useState(false);
  const [updatedAt, setUpdatedAt] = useState<string | undefined>();
  const [notice, setNotice] = useState<{ kind: "success" | "error"; text: string } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [operation, setOperation] = useState<Operation | null>(null);
  const [operationReadError, setOperationReadError] = useState<string | null>(null);
  const [selectedEventId, setSelectedEventId] = useState<string | null>(null);
  const [eventDetails, setEventDetails] = useState<Load<EventDetail> | null>(null);
  const [reviewComments, setReviewComments] = useState<Record<string, string>>({});
  const [reviewErrors, setReviewErrors] = useState<Record<string, string>>({});
  const [reviewReuseCollectors, setReviewReuseCollectors] = useState<Record<string, string>>({});
  const [reviewReuseReasons, setReviewReuseReasons] = useState<Record<string, string>>({});
  const [reviewOrder, setReviewOrder] = useState<ReviewOrder>("rules-first");
  const [reviewAdvance, setReviewAdvance] = useState<ReviewAdvance | null>(null);
  const [rollbackTargets, setRollbackTargets] = useState<Record<string, string>>({});
  const [rulePreviews, setRulePreviews] = useState<Record<string, Load<RulePreviewResult>>>({});
  const [capabilityFilterDraft, setCapabilityFilterDraft] = useState<CapabilityFilters>({});
  const [appliedCapabilityFilters, setAppliedCapabilityFilters] = useState<CapabilityFilters>({});
  const [authOptions, setAuthOptions] = useState<AuthOptions | null>(null);
  const [fixtureIdentity, setFixtureIdentity] = useState("fixture-super-admin");
  const [loggingIn, setLoggingIn] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);

  async function refresh(capabilityFilters: CapabilityFilters = appliedCapabilityFilters): Promise<Snapshot> {
    const current = ++revision.current;
    setRefreshing(true);
    // Never fan out private API requests until the current identity is known.
    const session = await capture(monitorApi.session());
    if (current !== revision.current) return emptySnapshot();
    if (session.state !== "ready") {
      const signedOut = { ...emptySnapshot(), session };
      setData(signedOut);
      setOperation(null);
      setEventDetails(null);
      setSelectedEventId(null);
      setUpdatedAt(undefined);
      setRefreshing(false);
      return signedOut;
    }
    const [requests, capabilities, gaps, rules, collectors, events, notifications, health] = await Promise.all([
      capture(monitorApi.requests()),
      capture(monitorApi.capabilities(capabilityFilters)),
      capture(monitorApi.gaps()),
      capture(monitorApi.rules()),
      capture(monitorApi.collectors()),
      capture(monitorApi.events()),
      capture(monitorApi.notifications()),
      capture(monitorApi.health()),
    ]);
    const snapshot: Snapshot = {
      session,
      requests: items(requests),
      capabilities: items(capabilities),
      gaps: items(gaps),
      rules: items(rules),
      collectors: items(collectors),
      events: items(events),
      notifications: items(notifications),
      health,
    };
    if (current !== revision.current) return emptySnapshot();
    setData(snapshot);
    setUpdatedAt(new Date().toISOString());
    setRefreshing(false);
    return snapshot;
  }

  useEffect(() => {
    let mounted = true;
    queueMicrotask(() => {
      if (!mounted) return;
      void refresh();
      void monitorApi.authOptions().then(setAuthOptions).catch(() => setAuthOptions(null));
    });
    return () => { mounted = false; ++revision.current; };
  }, []);

  useEffect(() => {
    if (!operation || ["DONE", "FAILED", "SUBMIT_UNKNOWN"].includes(operation.status)) return;
    const timer = window.setTimeout(() => {
      void monitorApi.operation(operation.operationId)
        .then((value) => {
          setOperationReadError(null);
          setOperation(value);
        })
        .catch((error) => setOperationReadError(errorText(error)));
    }, operation.status === "WAITING_APPROVAL" ? 15_000 : 2500);
    return () => window.clearTimeout(timer);
  }, [operation]);

  const actor = data.session.state === "ready" ? data.session.value.actor : undefined;
  const isAdmin = Boolean(actor && (actor.roles.includes("super_admin") || actor.roles.includes("admin")));
  const canReview = Boolean(actor && (isAdmin || actor.roles.includes("reviewer")));
  const canOperate = Boolean(actor && (isAdmin || actor.roles.includes("operator")));
  const canChat = !!actor && (canReview || canOperate);
  const activeNav = navItems.find((item) => item.id === view) ?? navItems[0]!;

  if (data.session.state === "loading") return <LoadState state="loading" onRetry={() => void refresh()} />;

  if (data.session.state === "error" && (authOptions?.fixtureLoginEnabled || authOptions?.oidcLoginEnabled)) {
    const authError = new URLSearchParams(window.location.search).get("auth");
    return (
      <main className="fixture-login" aria-labelledby="fixture-login-title">
        <section className="fixture-login-card">
          <div className="brand-mark"><span />M</div>
          <p className="eyebrow">{authOptions?.oidcLoginEnabled ? "企业工作区" : "仅本机隔离演示"}</p>
          <h1 id="fixture-login-title">{authOptions?.oidcLoginEnabled ? "使用企业账号登录" : "选择合成身份"}</h1>
          <p>{authOptions?.oidcLoginEnabled
            ? "登录身份默认只读；工作区超级管理员由服务端 subject 白名单授权。"
            : "此登录只在显式启用 `LOCAL_FIXTURE_AUTH` 的 loopback 环境可用。身份和样本均为合成数据，不用于生产。"}</p>
          {authError === "failed" && <p role="alert" className="form-error">企业身份验证未完成，请重试。</p>}
          {authError === "not-authorized" && <p role="alert" className="form-error">当前账号已撤销工作区访问权限，请联系超级管理员。</p>}
          {authOptions?.fixtureLoginEnabled && <label>演示角色
            <select value={fixtureIdentity} onChange={(event) => setFixtureIdentity(event.target.value)} disabled={loggingIn}>
              {authOptions.identities.map((identity) => <option key={identity.id} value={identity.id}>{identity.displayName} · {identity.roles.map((role) => ({
                super_admin: "超级管理员", admin: "管理员", reviewer: "审核员", operator: "运营人员", viewer: "只读用户",
              }[role] ?? role)).join("/")}</option>)}
            </select>
          </label>}
          {loginError && <p role="alert" className="form-error">{loginError}</p>}
          {authOptions?.oidcLoginEnabled && <a className="button button-primary" href="/api/monitor/auth/oidc/start">用企业账号继续</a>}
          {authOptions?.fixtureLoginEnabled && <button className="button button-primary" disabled={loggingIn || !fixtureIdentity} onClick={() => {
            setLoggingIn(true);
            setLoginError(null);
            void monitorApi.fixtureLogin(fixtureIdentity).then(() => refresh()).catch((error) => setLoginError(errorText(error))).finally(() => setLoggingIn(false));
          }}>{loggingIn ? "进入中…" : "进入本地演示"}</button>}
          <button className="text-button" onClick={() => void refresh()} disabled={refreshing}>重试服务连接</button>
        </section>
      </main>
    );
  }

  async function perform(
    id: string,
    action: () => Promise<unknown>,
    success: string,
    afterRefresh?: (snapshot: Snapshot) => void,
  ): Promise<boolean> {
    setBusyId(id);
    setNotice(null);
    try {
      const result = await action();
      const operationResult = result && typeof result === "object" && "operationId" in result
        ? result as Operation
        : null;
      if (operationResult) {
        setOperation(operationResult);
        setOperationReadError(null);
        setNotice({ kind: "success", text: success + "，操作已持久化：" + labelForStatus(operationResult.status) });
      } else {
        setNotice({ kind: "success", text: success });
      }
      const snapshot = await refresh();
      afterRefresh?.(snapshot);
      return true;
    } catch (error) {
      setNotice({ kind: "error", text: errorText(error) });
      if (error instanceof MonitorApiError && [401, 403, 409].includes(error.status)) await refresh();
      return false;
    } finally {
      setBusyId(null);
    }
  }

  async function openEventDetails(id: string) {
    setSelectedEventId(id);
    setEventDetails({ state: "loading" });
    try {
      setEventDetails({ state: "ready", value: await monitorApi.eventDetails(id) });
    } catch (error) {
      setEventDetails({ state: "error", error: errorText(error) });
    }
  }

  async function previewRule(item: ReviewedConfiguration, previewKey: string) {
    setRulePreviews((current) => ({ ...current, [previewKey]: { state: "loading" } }));
    try {
      const result = await monitorApi.previewRule(item.id, item.currentVersion);
      setRulePreviews((current) => ({ ...current, [previewKey]: { state: "ready", value: result } }));
    } catch (error) {
      setRulePreviews((current) => ({ ...current, [previewKey]: { state: "error", error: errorText(error) } }));
    }
  }

  async function logout() {
    try {
      ++revision.current;
      await monitorApi.logout();
      ++revision.current;
      setData({ ...emptySnapshot(), session: { state: "error", error: "已退出登录。" } });
      setRefreshing(false);
      setUpdatedAt(undefined);
      if (actor) clearDrafts(actor);
      setChatOpen(true);
      setView("overview");
      setPanelTarget(undefined);
      setReviewTarget(undefined);
      setReviewComments({});
      setReviewErrors({});
      setReviewReuseReasons({});
      setReviewReuseCollectors({});
      setReviewAdvance(null);
      setCapabilityFilterDraft({});
      setAppliedCapabilityFilters({});
      setRollbackTargets({});
      setRulePreviews({});
      setNotice(null);
      setOperation(null);
      setOperationReadError(null);
      setSelectedEventId(null);
      setEventDetails(null);
    } catch (error) {
      setNotice({ kind: "error", text: errorText(error) });
    }
  }

  const requestList = data.requests.state === "ready" ? data.requests.value : [];
  const gapList = data.gaps.state === "ready" ? data.gaps.value : [];
  const eventList = data.events.state === "ready" ? data.events.value : [];
  const noticeList = data.notifications.state === "ready" ? data.notifications.value : [];
  const allConfigurations = reviewItemsFromSnapshot(data);
  const canManagePairs = actor?.authMode === "fixture" && isAdmin;
  const reviewItems = orderReviewItems(allConfigurations.filter(item => !item.connectionManaged), reviewOrder);
  const waitingReviewItems = reviewItems.filter((item) => ["DRAFT", "PENDING_REVIEW"].includes(reviewItemStatus(item)));
  const activeReviewKey = waitingReviewItems[0] ? reviewItemKey(waitingReviewItems[0]) : null;
  const pendingReviewCount = waitingReviewItems.length;
  function renderRequests(resource: Load<MonitorRequest[]>) {
    if (resource.state !== "ready") return <LoadState state={resource.state} error={resource.state === "error" ? resource.error : undefined} onRetry={() => void refresh()} />;
    if (resource.value.length === 0) return <EmptyState title="还没有监控需求" detail="登记需要关注的业务对象、范围和时间窗口，系统会基于已授权能力进行试跑。" />;
    return (
      <div className="record-list">
        {resource.value.map((item) => (
          <article className="request-row" key={item.id}>
            <div className="record-main">
              <div className="record-title-line"><h3>{item.title}</h3><StatusPill status={item.status} /></div>
              <p>{item.description}</p>
              <div className="meta-line">
                <span><b>对象</b>{item.objectType || "未提供"}</span>
                <span><b>范围</b>{item.scope || "未提供"}</span>
                <span><b>登记</b>{formatDate(item.createdAt)}</span>
              </div>
              <RequestConversationPanel
                requestId={item.id}
                canOperate={canOperate}
                canSubmit={canOperate && item.status === "GAPS"}
                busy={busyId === "clarification-" + item.id}
                onSubmit={(answer) => perform(
                  "clarification-" + item.id,
                  () => monitorApi.clarifyRequest(item.id, crypto.randomUUID(), answer),
                  "补充答复已提交",
                )}
              />
            </div>
            <div className="row-actions">
              <button
                className="button button-primary"
                disabled={!actor || busyId === item.id}
                onClick={() => void perform(item.id, () => monitorApi.runTrial(item.id, crypto.randomUUID()), "试跑请求已提交")}
              >{busyId === item.id ? "提交中…" : "发起试跑"}</button>
            </div>
          </article>
        ))}
      </div>
    );
  }

  function renderGapList(resource: Load<Gap[]>) {
    if (resource.state !== "ready") return <LoadState state={resource.state} error={resource.state === "error" ? resource.error : undefined} onRetry={() => void refresh()} />;
    const open = resource.value.filter((gap) => gap.status === "OPEN");
    if (open.length === 0) return <EmptyState title="没有待处理缺口" detail="当能力、权限、字段或数据时效不满足需求时，缺口会在这里列出。" />;
    return (
      <div className="record-list">
        {open.map((gap) => (
          <article className="gap-row" key={gap.id}>
            <div className="gap-mark">!</div>
            <div className="record-main">
              <div className="record-title-line"><h3>{gap.title}</h3><StatusPill status={gap.status} /></div>
              <p>{gap.reason}</p>
              <div className="gap-details"><span><b>影响</b>{gap.impact || "待确认"}</span><span><b>建议</b>{gap.recommendation || "待确认"}</span></div>
              <small>关联需求 {gap.requestIds.length} 项</small>
            </div>
            <div className="row-actions">
              <button className="button button-secondary" disabled={!canOperate || busyId === gap.id}
                title={!canOperate ? "当前会话没有复检权限" : undefined}
                onClick={() => void perform(gap.id, () => monitorApi.recheckGap(gap.id, crypto.randomUUID()), "复检任务已提交")}>
                重新复检
              </button>
            </div>
          </article>
        ))}
      </div>
    );
  }

  function renderCapabilityList(resource: Load<Capability[]>) {
    if (resource.state !== "ready") return <LoadState state={resource.state} error={resource.state === "error" ? resource.error : undefined} onRetry={() => void refresh()} />;
    if (resource.value.length === 0) {
      const hasFilters = Object.values(appliedCapabilityFilters).some(Boolean);
      return <EmptyState title={hasFilters ? "没有匹配的能力" : "能力目录为空"} detail={hasFilters ? "请调整筛选条件；查询始终限定在当前账号可访问的组织和项目内。" : "经授权的数据源、工具和 Skill 登记后会显示在这里。"} />;
    }
    return (
      <div className="table-wrap">
        <table>
          <thead><tr><th>能力</th><th>业务域 / 对象</th><th>数据范围</th><th>来源类型</th><th>更新时效</th><th>状态</th></tr></thead>
          <tbody>
            {resource.value.map((item) => (
              <tr key={item.id}>
                <td><strong>{item.name}</strong><small>{item.tags.join(" · ") || item.id}</small>{item.skillRef && <small>Skill 引用：<code>{item.skillRef}</code> · v{item.version ?? "?"}</small>}</td>
                <td>{item.domain}<small>{item.objectType}</small></td>
                <td>{item.scope || "未提供"}</td>
                <td>{item.sourceType || "未提供"}</td>
                <td>{item.freshnessSeconds == null ? "未知" : item.freshnessSeconds + " 秒"}</td>
                <td><StatusPill status={item.status} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }

  function renderReviewList() {
    const configsFailed = data.rules.state === "error" || data.collectors.state === "error";
    if (data.rules.state === "loading" || data.collectors.state === "loading") {
      return <LoadState state="loading" onRetry={() => void refresh()} />;
    }
    if (configsFailed) {
      return <LoadState state="error" error="规则或采集器接口读取失败，请分别检查服务状态。" onRetry={() => void refresh()} />;
    }
    if (reviewItems.length === 0) return <EmptyState title="还没有规则或采集器" detail="需求试跑通过后可生成草稿。规则与采集器需要分别审核并保留版本。" />;
    return (
      <>
        <details className="review-order-details">
          <summary>审核详情 · 查看和调整审核顺序</summary>
          <div className="review-order-body">
            <fieldset>
              <legend>待审核配置顺序</legend>
              <label><input type="radio" name="review-order" value="rules-first"
                checked={reviewOrder === "rules-first"} onChange={() => setReviewOrder("rules-first")} />提醒规则优先</label>
              <label><input type="radio" name="review-order" value="collectors-first"
                checked={reviewOrder === "collectors-first"} onChange={() => setReviewOrder("collectors-first")} />采集方式优先</label>
            </fieldset>
            <p>每次只开放队列中的一项。提交后先确认结果，再继续下一项；每次审核绑定配置类型、对象和当前版本。</p>
            <p>如果规则复用已核验采集器，请在审核意见中记录采集器 ID、版本和复用原因。规则仍需单独审核，系统不会自动批准新规则。</p>
          </div>
        </details>
        <div className="review-queue-status" role="status">
          <span>待审核 {waitingReviewItems.length} 项{waitingReviewItems[0]
            ? ` · 下一项：${waitingReviewItems[0].kind === "rules" ? "提醒规则" : "采集方式"} · ${reviewObjectType(waitingReviewItems[0])} · v${waitingReviewItems[0].currentVersion}`
            : " · 当前没有待审核配置"}</span>
          {reviewAdvance && waitingReviewItems.length > 0 && (
            <div className="review-advance-prompt">
              <p>已提交“{reviewAdvance.kind === "rules" ? "提醒规则" : "采集方式"} · {reviewAdvance.name} · v{reviewAdvance.version}”的审核。确认后再处理下一项。</p>
              <button className="button button-secondary" type="button" onClick={() => setReviewAdvance(null)}>继续审核下一项</button>
            </div>
          )}
        </div>
        <div className="review-grid">
        {reviewItems.map((item) => {
          const version = currentReviewVersion(item);
          const reviewKey = reviewItemKey(item);
          const commentKey = actor ? draftKey(actor) + "review:" + reviewKey : "";
          const commentDraft = actor && canReview ? reviewComments[commentKey] ?? readDraft(commentKey) : "";
          const association = reviewAssociation(item, reviewItems);
          const reuseCandidates = reusableCollectorCandidates(item, reviewItems);
          const selectionKey = commentKey + ":reuse";
          const selectedBinding = canReview ? reviewReuseCollectors[selectionKey] ?? readDraft(selectionKey) : "";
          const selectedReuseCollector = reuseCandidates.find(candidate => reuseSelectionKey(candidate) === selectedBinding);
          const selectedVersion = selectedReuseCollector && runningCollector(selectedReuseCollector);
          const staleSelection = !!selectedBinding && !selectedVersion;
          const reasonKey = selectionKey + ":" + selectedBinding;
          const reasonDraft = selectedBinding ? reviewReuseReasons[reasonKey] ?? readDraft(reasonKey) : "";
          const boundCapability = data.capabilities.state === "ready"
            ? data.capabilities.value.find(cap => cap.id === version?.definition?.capabilityId)
            : undefined;
          const previewState = rulePreviews[reviewKey];
          const reviewStatus = version?.status ?? item.status;
          const waiting = ["DRAFT", "PENDING_REVIEW"].includes(reviewStatus);
          const waitingIndex = waitingReviewItems.findIndex((candidate) => reviewItemKey(candidate) === reviewKey);
          const isNextReview = waiting && reviewKey === activeReviewKey;
          const reviewDisabled = !canReview || busyId !== null || Boolean(reviewAdvance) || !isNextReview;
          const reviewDisabledReason = !canReview
            ? "规则和采集器审核仅对服务端授权的审核角色开放"
            : reviewAdvance
              ? "请先确认上一项审核结果，再继续队列"
              : !isNextReview
                ? "请按队列顺序先处理前一项"
                : undefined;
          const dedicated = Boolean(item.connectionManaged);
          const canActivate = !dedicated && item.approvedVersion === item.currentVersion
            && reviewStatus === "APPROVED" && (item.status !== "ACTIVE" || item.runningVersion !== item.currentVersion);
          const canResumeApproved = !dedicated && item.approvedVersion != null
            && item.approvedVersion !== item.currentVersion && item.status !== "ACTIVE";
          const rollbackVersions = item.versions
            .filter((candidate) => candidate.status === "APPROVED" && candidate.version !== item.runningVersion && !dedicated)
            .sort((left, right) => right.version - left.version);
          const selectedRollbackVersion = rollbackTargets[item.id] ?? String(rollbackVersions[0]?.version ?? "");
          const kindLabel = item.kind === "rules" ? "监控规则" : "数据采集器";
          const submitReview = (decision: "approve" | "reject") => {
            if (!isNextReview || reviewAdvance || busyId !== null) return;
            const comment = commentDraft.trim();
            const reuseReason = reasonDraft.trim();
            if (decision === "approve" && staleSelection) return;
            if (decision === "reject" && !comment) {
              setReviewErrors((current) => ({ ...current, [reviewKey]: "退回时请填写原因。" }));
              return;
            }
            if (decision === "approve" && selectedReuseCollector && !reuseReason) {
              setReviewErrors((current) => ({ ...current, [reviewKey]: "选择复用采集器时请填写复用原因。" }));
              return;
            }
            const reusedCollector: ReusedCollectorSelection | undefined = decision === "approve" && selectedReuseCollector && selectedVersion?.capabilityVersion
              ? { collectorId: selectedReuseCollector.id, version: selectedVersion.version,
                  expectedCapabilityVersion: selectedVersion.capabilityVersion, reason: reuseReason }
              : undefined;
            setReviewErrors((current) => {
              const next = { ...current };
              delete next[reviewKey];
              return next;
            });
            void perform(item.id, () => monitorApi.review(item.kind, item, decision, comment, reusedCollector),
              decision === "reject" ? "已提交退回意见" : "已提交审核",
              (snapshot) => {
                saveDraft(commentKey);
                saveDraft(selectionKey);
                saveDraft(reasonKey);
                setReviewComments((current) => ({ ...current, [commentKey]: "" }));
                const nextPending = reviewItemsFromSnapshot(snapshot)
                  .filter((candidate) => !candidate.connectionManaged && ["DRAFT", "PENDING_REVIEW"].includes(reviewItemStatus(candidate)));
                setReviewAdvance(nextPending.length > 0 ? {
                  kind: item.kind, id: item.id, version: item.currentVersion, name: item.name,
                } : null);
              });
          };
          return (
            <article className={"review-card" + (isNextReview ? " review-card-next" : "")} key={reviewKey}>
              <div className="review-topline"><span className="eyebrow">{kindLabel}{waiting ? ` · 队列 ${waitingIndex + 1}` : ""}</span><StatusPill status={reviewStatus} /></div>
              <h3>{item.name}</h3>
              <div className="review-version"><span>审核对象 · {reviewObjectType(item)}</span><strong>v{item.currentVersion}</strong></div>
              {version?.reuse && <ReuseEvidence version={version} collectors={reviewItems}
                running={item.runningVersion} active={item.status === "ACTIVE"} />}
              {association.requestIds.length > 0 && (
                <div className="review-association">
                  <span>试跑需求：{association.requestIds.join("、")}</span>
                  {version?.reuse ? <span>采集方式已复用，无需为此规则启用其他采集器。</span> : association.peer
                    ? <span>关联{association.peer.kind === "rules" ? "规则" : "采集方式"}：{association.peer.name} · ID {association.peer.id} · v{association.peer.currentVersion}</span>
                    : <span>{association.ambiguous ? "存在多个候选配置，无法唯一关联" : "未找到同需求、同能力和同对象的对应配置"}</span>}
                </div>
              )}
              {item.approvedVersion != null && <p className="review-running-version">已批准 v{item.approvedVersion} · {item.runningVersion == null ? "尚未启用" : (item.status === "ACTIVE" ? "运行版本" : "暂停版本") + " v" + item.runningVersion}</p>}
              <p>版本状态：{labelForStatus(reviewStatus)}。{waiting ? "批准前不会进入运行。" : "版本状态以服务端记录为准。"}</p>
              {item.kind === "rules" && version?.skillSnapshot && (
                <details className="skill-guidance-review">
                  <summary>审核 Skill 指引 v{version.skillSnapshot.capabilityVersion}</summary>
                  <p>引用：<code>{version.skillSnapshot.skillRef}</code> · SHA-256：<code>{version.skillSnapshot.contentSha256.slice(0, 16)}</code></p>
                  <pre>{version.skillSnapshot.content}</pre>
                </details>
              )}
              {item.kind === "rules" && (
                <section className="rule-preview" aria-label="规则命中和潜在告警预览">
                  <div className="rule-preview-header">
                    <p>用近 24 小时同一数据能力的已存事件试算当前版本；不刷新数据、不创建事件、不发送通知。</p>
                    <button className="button button-quiet" type="button"
                      disabled={!isAdmin || previewState?.state === "loading"}
                      title={!isAdmin ? "规则预览仅对管理员开放" : undefined}
                      onClick={() => void previewRule(item, reviewKey)}>
                      {previewState?.state === "loading" ? "试算中…" : "预览命中"}
                    </button>
                  </div>
                  {previewState?.state === "error" && (
                    <p className="form-error" role="alert">预览失败：{previewState.error}</p>
                  )}
                  {previewState?.state === "ready" && (() => {
                    const preview = previewState.value;
                    return (
                      <div className="rule-preview-result" aria-live="polite">
                        <div className="rule-preview-counts">
                          <span>确认风险 <strong>{preview.counts.RISK}</strong></span>
                          <span>未命中 <strong>{preview.counts.PASS}</strong></span>
                          <span>待确认 <strong>{preview.counts.UNKNOWN}</strong></span>
                          <span>潜在告警 <strong>{preview.potentialAlertCount}{preview.truncated ? "+" : ""}</strong></span>
                        </div>
                        <p>版本 v{preview.ruleVersion} · 样本 {preview.sampledSourceEvents}/{preview.totalSourceEvents} · 近 {preview.windowHours} 小时
                          {preview.truncated ? "；只试算最近 500 条，命中数为下界" : ""}。潜在告警数未扣除后续去重或静默。</p>
                        {preview.samples.length > 0 && (
                          <details>
                            <summary>查看最多 25 条样本结果</summary>
                            <ul>{preview.samples.map((sample) => (
                              <li key={sample.sourceEventId}>
                                <StatusPill status={sample.outcome} />
                                <span>采集 {formatDate(sample.receivedAt)} · 能力 v{sample.capabilityVersion ?? "未知"} · 规则 v{sample.ruleVersion}</span>
                              </li>
                            ))}</ul>
                          </details>
                        )}
                      </div>
                    );
                  })()}
                </section>
              )}
              {waiting && (
                canReview && item.kind === "rules" && (
                  <div className="review-reuse">
                    <label htmlFor={"review-reuse-collector-" + reviewKey}>复用已核验采集器（可选）</label>
                    <select id={"review-reuse-collector-" + reviewKey} value={selectedBinding} disabled={busyId !== null}
                      onChange={(event) => {
                        const choice = event.target.value;
                        saveDraft(selectionKey, choice);
                        setReviewReuseCollectors(current => ({ ...current, [selectionKey]: choice }));
                        setReviewErrors((current) => { const next = { ...current }; delete next[reviewKey]; return next; });
                      }}>
                      <option value="">不指定复用采集器</option>
                      {staleSelection && <option value={selectedBinding} disabled>原选择已失效</option>}
                      {reuseCandidates.map((candidate) => (
                        <option key={candidate.id} value={reuseSelectionKey(candidate)}>{candidate.name} · v{candidate.runningVersion} · {candidate.id.slice(0, 8)}</option>
                      ))}
                    </select>
                    {staleSelection ? <p className="form-error" role="alert">原采集器版本或授权已变化，或记录未加载。请重新核对后选择。</p>
                      : reuseCandidates.length === 0
                      ? <small>暂无同一数据能力、对象、授权版本且正在运行的已批准采集器。</small>
                      : selectedReuseCollector && selectedVersion && <>
                        <strong>数据能力 v{selectedVersion.capabilityVersion} · 每 {selectedVersion.cadenceSeconds ?? 60} 秒采集</strong>
                        {boundCapability && <span>{boundCapability.name} · {boundCapability.scope ? "范围 " + boundCapability.scope : "范围由服务端按授权核对"}
                          {boundCapability.freshnessSeconds ? " · 有效期 " + boundCapability.freshnessSeconds + " 秒" : ""}</span>}
                        <details><summary>核对采集器编号</summary>{selectedReuseCollector.id}</details>
                        <label htmlFor={"review-reuse-reason-" + reviewKey}>复用原因 <span>（批准时必填）</span></label>
                        <textarea id={"review-reuse-reason-" + reviewKey} rows={2} maxLength={500}
                          value={reasonDraft} disabled={busyId !== null}
                          onChange={(event) => {
                            const reason = event.target.value;
                            saveDraft(reasonKey, reason);
                            setReviewReuseReasons(current => ({ ...current, [reasonKey]: reason }));
                            if (event.target.value.trim()) setReviewErrors((current) => { const next = { ...current }; delete next[reviewKey]; return next; });
                          }} placeholder="说明该规则为何可复用此采集器。" />
                      </>}
                  </div>
                )
              )}
              {waiting && (
                <div className="review-opinion">
                  <label htmlFor={"review-comment-" + reviewKey}>审核意见 <span>（退回必填）</span></label>
                  <textarea id={"review-comment-" + reviewKey} rows={2} maxLength={1000}
                    disabled={!canReview || busyId !== null} value={commentDraft}
                    aria-describedby={reviewErrors[reviewKey] ? "review-error-" + reviewKey : undefined}
                    onChange={(event) => {
                      saveDraft(commentKey, event.target.value);
                      setReviewComments((current) => ({ ...current, [commentKey]: event.target.value }));
                      if (event.target.value.trim()) setReviewErrors((current) => {
                        const next = { ...current };
                        delete next[reviewKey];
                        return next;
                      });
                    }}
                    placeholder="填写审核依据；退回须写明原因。" />
                  {reviewErrors[reviewKey] && <small id={"review-error-" + reviewKey} role="alert" className="form-error">{reviewErrors[reviewKey]}</small>}
                </div>
              )}
              <div className="review-footer">
                <span>{item.versions.length} 个版本</span>
                {waiting && (
                  <div className="button-group">
                    <button className="button button-quiet" disabled={reviewDisabled}
                      title={reviewDisabledReason}
                      onClick={() => submitReview("reject")}>退回</button>
                    <button className="button button-primary" disabled={reviewDisabled || staleSelection}
                      title={reviewDisabledReason}
                      onClick={() => submitReview("approve")}>批准版本</button>
                  </div>
                )}
                {canActivate && (
                  <button className="button button-secondary" disabled={!isAdmin || busyId === item.id}
                    title={!isAdmin ? "启用配置仅对管理员开放；规则还要求数据能力与采集器已启用" : undefined}
                    onClick={() => void perform(item.id, () => monitorApi.configurationAction(item.kind, item, "activate"),
                      version?.reuse ? "首批验证通过，规则已启用" : "启用请求已提交")}>
                    {version?.reuse ? (version.verification?.status === "FAILED" ? "重新验证并启用" : "验证并启用") : "启用"}
                  </button>
                )}
                {canResumeApproved && (
                  <button className="button button-secondary" disabled={!isAdmin || busyId === item.id}
                    title={!isAdmin ? "启用配置仅对管理员开放" : "重新启用当前已批准的运行版本"}
                    onClick={() => void perform(item.id, () => monitorApi.configurationAction(item.kind, item, "rollback", item.approvedVersion!), "启用已批准运行版本请求已提交")}>
                    启用已批准版本 v{item.approvedVersion}
                  </button>
                )}
                {!dedicated && item.status === "ACTIVE" && (
                  <button className="button button-quiet" disabled={!isAdmin || busyId === item.id}
                    title={!isAdmin ? "暂停配置仅对管理员开放" : undefined}
                    onClick={() => void perform(item.id, () => monitorApi.configurationAction(item.kind, item, "pause"), "暂停请求已提交")}>暂停</button>
                )}
                <StatusPill status={item.status} />
              </div>
              {rollbackVersions.length > 0 && (
                <div className="review-action-row">
                  <label htmlFor={"rollback-version-" + item.id}>选择已批准版本</label>
                  <select id={"rollback-version-" + item.id} className="rollback-select"
                    value={selectedRollbackVersion}
                    disabled={!isAdmin || busyId === item.id}
                    onChange={(event) => setRollbackTargets((current) => ({ ...current, [item.id]: event.target.value }))}>
                    {rollbackVersions.map((candidate) => <option key={candidate.version} value={candidate.version}>v{candidate.version}</option>)}
                  </select>
                  <button className="button button-secondary" disabled={!isAdmin || busyId === item.id || !selectedRollbackVersion}
                    title={!isAdmin ? "版本回滚仅对管理员开放" : "切换到所选已批准版本并启用"}
                    onClick={() => void perform(item.id, () => monitorApi.configurationAction(item.kind, item, "rollback", Number(selectedRollbackVersion)), "回滚并启用请求已提交")}>回滚并启用</button>
                </div>
              )}
              {!dedicated && <ConfigurationVersionEditor
                key={item.kind + item.id + item.currentVersion}
                kind={item.kind}
                item={item}
                canEdit={canOperate}
                busy={busyId === item.id}
                onSave={(draft: ConfigurationVersionDraft) => perform(
                  item.id,
                  () => monitorApi.createConfigurationVersion(item.kind, item, draft),
                  "新版本已保存，等待独立审核",
                )}
              />}
            </article>
          );
        })}
        </div>
      </>
    );
  }

  function renderEventList(resource: Load<MonitorEvent[]>) {
    if (resource.state !== "ready") return <LoadState state={resource.state} error={resource.state === "error" ? resource.error : undefined} onRetry={() => void refresh()} />;
    if (resource.value.length === 0) return <EmptyState title="暂时没有监控事件" detail="事件由获准的数据源、已批准规则和持续采集共同产生。" />;
    return (
      <div className="record-list">
        {resource.value.map((event) => (
          <article className="event-row" key={event.id}>
            <div className={"event-indicator verdict-" + event.verdict.toLowerCase()} />
            <div className="record-main">
              <div className="record-title-line"><h3>{event.title}</h3><StatusPill status={event.verdict} /></div>
              <p>{event.objectType} · 级别 {event.severity} · {labelForStatus(event.status)}</p>
              <div className="meta-line">
                <span><b>发现时间</b>{formatDate(event.observedAt)}</span>
                <span><b>规则版本</b>{event.ruleVersion == null ? "未知" : "v" + event.ruleVersion}</span>
                <span><b>证据</b>{event.evidenceCount} 项</span>
                {event.silencedUntil && <span><b>静默至</b>{formatDate(event.silencedUntil)}</span>}
              </div>
            </div>
            <div className="row-actions">
              <button className="button button-quiet" onClick={() => void openEventDetails(event.id)}>查看证据</button>
              {canOperate && !["RESOLVED", "CLOSED"].includes(event.status) && (
                <details className="action-details">
                  <summary className="button button-secondary">记录处置</summary>
                  <form onSubmit={(submitEvent) => {
                    submitEvent.preventDefault();
                    const form = submitEvent.currentTarget;
                    const reason = String(new FormData(form).get("reason") ?? "").trim();
                    const action = String(new FormData(form).get("action") ?? "review");
                    const silenceMinutes = Number(new FormData(form).get("silenceMinutes") ?? 60);
                    if (!reason) return;
                    void perform(event.id, () => monitorApi.eventAction(event.id, action, reason, silenceMinutes),
                      event.objectType === "connection_attempt" && action === "recover" ? "已报告恢复，请查看证据并运行复评" : "处置记录已保存")
                      .then((saved) => { if (saved) form.reset(); });
                  }}>
                    <label>操作<select name="action" defaultValue="review"><option value="review">人工复核</option><option value="action">记录处置</option><option value="silence">静默事件</option><option value="recover">{event.objectType === "connection_attempt" ? "报告已恢复，等待复评" : "记录恢复"}</option></select></label>
                    <label>静默时长（分钟，1–10080）<input name="silenceMinutes" type="number" min={1} max={10_080} step={1} defaultValue={60} /></label>
                    <label>处置说明<textarea name="reason" required rows={3} maxLength={1000} /></label>
                    <button className="button button-primary" type="submit" disabled={busyId === event.id}>保存记录</button>
                  </form>
                </details>
              )}
            </div>
          </article>
        ))}
      </div>
    );
  }

  function renderNotifications(resource: Load<Notification[]>) {
    if (resource.state !== "ready") return <LoadState state={resource.state} error={resource.state === "error" ? resource.error : undefined} onRetry={() => void refresh()} />;
    if (resource.value.length === 0) return <EmptyState title="暂无通知记录" detail="通知意图、发送结果和回执将在此保留；结果未知时不会显示为已送达。" />;
    return (
      <div className="table-wrap">
        <table>
          <thead><tr><th>通知与对象</th><th>判断理由</th><th>证据时间</th><th>送达状态</th><th>详情</th></tr></thead>
          <tbody>{resource.value.map((item) => (
            <tr key={item.id}>
              <td><strong>{item.title}</strong><small>{item.objectType || "对象未知"} · {item.objectRef || "引用未知"} · 级别 {item.severity}</small><small>创建于 {formatDate(item.createdAt)}</small></td>
              <td>{item.reason || "未提供判断理由"}</td>
              <td>{item.evidenceAt ? formatDate(item.evidenceAt) : "未知"}</td>
              <td><StatusPill status={item.status} /></td>
              <td>{item.detailsAvailable
                ? <button className="button button-quiet" onClick={() => void openEventDetails(item.eventId)}>查看授权详情</button>
                : <span>无可访问详情</span>}</td>
            </tr>
          ))}</tbody>
        </table>
      </div>
    );
  }

  function renderHealth(resource: Load<Health>) {
    if (resource.state !== "ready") return <LoadState state={resource.state} error={resource.state === "error" ? resource.error : undefined} onRetry={() => void refresh()} />;
    const metrics = Object.entries(resource.value.metrics ?? {});
    const issues = resource.value.issues ?? [];
    return (
      <>
        <div className="health-banner">
          <div className={"health-pulse tone-" + toneForStatus(resource.value.status)}>
            <span />
          </div>
          <div><span className="eyebrow">服务端健康状态</span><h3>{labelForStatus(resource.value.status)}</h3></div>
          <StatusPill status={resource.value.status} />
        </div>
        {actor && canChat && <HealthIssues key={draftKey(actor)} />}
        {metrics.length === 0 ? (
          <EmptyState title="健康指标尚未返回" detail="系统不会用估算值替代真实队列、采集和 Bot 状态。" />
        ) : (
          <div className="metric-grid">
            {metrics.map(([key, raw]) => {
              const metric = raw && typeof raw === "object" ? raw as { label?: string; value?: unknown; unit?: string; status?: string; details?: string } : { value: raw };
              const value = healthMetricValue(key, metric.value) + (metric.unit ? " " + metric.unit : "");
              return (
                <article className="metric-card" key={key}>
                  <span>{metric.label ?? healthMetricLabel(key)}</span><strong>{value}</strong>
                  {metric.status && <StatusPill status={metric.status} />}
                  {metric.details && <small>{metric.details}</small>}
                </article>
              );
            })}
          </div>
        )}
        <Panel title="待关注事项" description="仅显示服务端明确报告的问题">
          {issues.length === 0
            ? <EmptyState title="服务端没有报告待关注事项" detail="这不代表所有业务数据源都已完成配置；请以能力目录和实际接入状态为准。" />
            : <div className="issue-list">{issues.map((issue, index) => (
              <div className="issue-row" key={issue.id ?? index}>
                <span className={"issue-dot tone-" + toneForStatus(issue.severity)} />
                <div><strong>{issue.title ?? "运行异常"}</strong><p>{issue.message ?? "服务端未提供详细说明"}</p></div>
                <StatusPill status={issue.status ?? issue.severity} />
              </div>
            ))}</div>}
        </Panel>
      </>
    );
  }

  function renderOverview() {
    const requestValue = getLoad(data.requests, (list) => list.length);
    const gapValue = getLoad(data.gaps, (list) => list.filter((gap) => gap.status === "OPEN").length);
    const eventValue = getLoad(data.events, (list) => list.filter((event) => !["RESOLVED", "CLOSED"].includes(event.status)).length);
    const notificationValue = getLoad(data.notifications, (list) => list.filter((item) => ["FAILED", "UNKNOWN"].includes(item.status)).length);
    const statValue = (value: Load<number>) => value.state === "ready" ? value.value : value.state === "loading" ? "…" : "未知";
    const statDetail = (value: Load<number>, ok: string) => value.state === "error" ? "接口暂不可用" : value.state === "loading" ? "读取中" : ok;

    return (
      <>
        <div className="stat-grid">
          <StatCard label="监控需求" value={statValue(requestValue)} detail={statDetail(requestValue, "已登记的需求")} icon="▤" />
          <StatCard label="待处理缺口" value={statValue(gapValue)} detail={statDetail(gapValue, "需补齐能力或权限")} icon="!" tone="amber" />
          <StatCard label="未关闭事件" value={statValue(eventValue)} detail={statDetail(eventValue, "风险与待确认项")} icon="⚑" tone="violet" />
          <StatCard label="异常通知" value={statValue(notificationValue)} detail={statDetail(notificationValue, "发送失败或结果未知")} icon="◉" tone="rose" />
        </div>
        {operation && (
          <div className={"operation-banner tone-border-" + toneForStatus(operation.status)}>
            <span className="operation-spinner">{["QUEUED", "RUNNING", "SUBMITTING"].includes(operation.status) ? <span className="spinner" /> : "•"}</span>
            <div><strong>{operationReadError ? "操作状态暂时无法同步" : "最近操作：" + labelForStatus(operation.status)}</strong><p>{operation.operationId}{operationReadError ? " · " + operationReadError : operation.failureReason ? " · " + operation.failureReason : ""}</p></div>
            {operation.status === "SUBMIT_UNKNOWN" && <StatusPill status={operation.status} />}
          </div>
        )}
        <div className="overview-grid">
          <Panel title="最新监控事件" description="事件结论、触发版本与证据数量">
            {data.events.state === "ready"
              ? data.events.value.length
                ? <div className="compact-list">{data.events.value.slice(0, 5).map((event) => (
                  <div className="compact-row" key={event.id}>
                    <span className={"event-indicator verdict-" + event.verdict.toLowerCase()} />
                    <div className="compact-copy"><strong>{event.title}</strong><small>{formatDate(event.observedAt)} · {event.evidenceCount} 项证据</small></div>
                    <StatusPill status={event.verdict} />
                  </div>
                ))}</div>
                : <EmptyState title="暂无事件" detail="事件将在获授权数据和已批准规则接入后生成。" />
              : <LoadState state={data.events.state} error={data.events.state === "error" ? data.events.error : undefined} onRetry={() => void refresh()} />}
          </Panel>
          <Panel title="运行状态" description="指标由监控服务返回，未知项保持未知" action={<button className="text-button" onClick={() => setView("health")}>查看健康页 →</button>}>
            {data.health.state === "ready"
              ? <div className="health-summary">
                <div className={"health-summary-status tone-" + toneForStatus(data.health.value.status)}><span className="health-check">{data.health.value.status === "healthy" ? "✓" : "•"}</span><div><strong>{labelForStatus(data.health.value.status)}</strong><small>服务端健康响应</small></div></div>
                <div className="health-summary-metrics">
                  {Object.entries(data.health.value.metrics ?? {}).slice(0, 3).map(([key, raw]) => {
                    const value = raw && typeof raw === "object" ? (raw as { value?: unknown }).value : raw;
                    return <div key={key}><span>{raw && typeof raw === "object" && "label" in raw ? String((raw as { label?: string }).label ?? key) : key}</span><strong>{value == null ? "未知" : String(value)}</strong></div>;
                  })}
                  {Object.keys(data.health.value.metrics ?? {}).length === 0 && <p className="muted">当前未返回指标</p>}
                </div>
                <small className="muted">异常项 {data.health.value.issues?.length ?? 0} 个</small>
              </div>
              : <LoadState state={data.health.state} error={data.health.state === "error" ? data.health.error : undefined} onRetry={() => void refresh()} />}
          </Panel>
        </div>
        <Panel title="规则与采集器审核" description="两类配置分别审核；未批准版本不进入运行" action={<button className="text-button" onClick={() => setView("reviews")}>查看全部 →</button>}>
          {data.rules.state === "ready" && data.collectors.state === "ready"
            ? allConfigurations.length
              ? <div className="review-strip">{allConfigurations.slice(0, 4).map((item) => <div className="review-strip-item" key={item.kind + item.id}><span className="review-kind">{item.kind === "rules" ? "规则" : "采集器"}</span><strong>{item.name}</strong><StatusPill status={item.status} /></div>)}</div>
              : <EmptyState title="暂无配置版本" detail="需求试跑后生成的规则和采集器草稿会分别进入审核。" />
            : <LoadState state={data.rules.state === "loading" || data.collectors.state === "loading" ? "loading" : "error"} error="规则或采集器接口不可用" onRetry={() => void refresh()} />}
        </Panel>
      </>
    );
  }

  function renderRequestPage() {
    return (
      <>
        <RequestForm
          actor={actor}
          busy={busyId === "new-request"}
          onSubmit={(payload) => void perform("new-request", () => monitorApi.createRequest(payload), "需求已登记")}
        />
        <Panel title="需求收件箱" description="每条原始需求独立留痕；同范围合并由服务端判断">
          {renderRequests(data.requests)}
        </Panel>
        <Panel title="需求缺口" description="缺权限、字段、关联或数据时效时保留原因与复检结果">
          {renderGapList(data.gaps)}
        </Panel>
      </>
    );
  }

  let pageContent: ReactNode;
  if (view === "overview") pageContent = renderOverview();
  else if (view === "requests") pageContent = renderRequestPage();
  else if (view === "capabilities") {
    const applyCapabilityFilters = (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const next = Object.fromEntries(
        Object.entries(capabilityFilterDraft).flatMap(([key, value]) => {
          const trimmed = value?.trim();
          return trimmed ? [[key, trimmed]] : [];
        }),
      ) as CapabilityFilters;
      setAppliedCapabilityFilters(next);
      void refresh(next);
    };
    const clearCapabilityFilters = () => {
      setCapabilityFilterDraft({});
      setAppliedCapabilityFilters({});
      void refresh({});
    };
    pageContent = (
      <>
        {isAdmin && <SimulatedUserCollectorForm
          busy={busyId === "simulated-user-collector"}
          onSubmit={(payload) => perform(
            "simulated-user-collector",
            () => monitorApi.createSimulatedUserCollector(payload),
            "模拟数据源和采集器草稿已创建；请在审核队列批准并启用采集器",
          )}
        />}
        {isAdmin && <CapabilityForm busy={busyId === "new-capability"} onSubmit={(payload) => void perform("new-capability", () => monitorApi.createCapability(payload), "能力已登记")} />}
        {!isAdmin && <div className="notice-strip"><span>i</span><p>当前身份可浏览授权范围内的目录。新增能力需要管理员权限，服务端仍会再次校验。</p></div>}
        <Panel title="能力目录" description="查询当前账号有权访问的目录；组织和项目范围由服务端强制校验">
          <form className="capability-filters" onSubmit={applyCapabilityFilters}>
            <label className="capability-filter-field"><span>业务域</span><input value={capabilityFilterDraft.domain ?? ""} maxLength={200} onChange={(event) => setCapabilityFilterDraft((current) => ({ ...current, domain: event.target.value }))} /></label>
            <label className="capability-filter-field"><span>对象类型</span><input value={capabilityFilterDraft.objectType ?? ""} maxLength={120} onChange={(event) => setCapabilityFilterDraft((current) => ({ ...current, objectType: event.target.value }))} /></label>
            <label className="capability-filter-field"><span>标签</span><input value={capabilityFilterDraft.tag ?? ""} maxLength={80} onChange={(event) => setCapabilityFilterDraft((current) => ({ ...current, tag: event.target.value }))} /></label>
            <label className="capability-filter-field"><span>状态</span><select value={capabilityFilterDraft.status ?? ""} onChange={(event) => {
              const value = event.target.value;
              setCapabilityFilterDraft((current) => {
                const next = { ...current };
                delete next.status;
                return value ? { ...next, status: value as NonNullable<CapabilityFilters["status"]> } : next;
              });
            }}>
              <option value="">全部状态</option>
              <option value="AVAILABLE">可用</option>
              <option value="LIMITED">受限</option>
              <option value="UNAVAILABLE">不可用</option>
            </select></label>
            <div className="capability-filter-actions">
              <button className="button button-primary" type="submit" disabled={refreshing}>筛选</button>
              <button className="button button-secondary" type="button" onClick={clearCapabilityFilters} disabled={refreshing}>清除</button>
            </div>
          </form>
          {renderCapabilityList(data.capabilities)}
        </Panel>
      </>
    );
  } else if (view === "reviews") {
    pageContent = (
      <>
        <div className="notice-strip"><span>i</span><p>规则和采集器独立审批。只有已批准且依赖就绪的版本可运行；页面操作仍由服务端权限校验。</p></div>
        {actor && canManagePairs && <ConnectionReviewPanel key={draftKey(actor)} scope={draftKey(actor)}
          visible={!chatOpen} target={panelTarget} refresh={() => void refresh()}
          openChat={target => { setReviewTarget(target); setChatOpen(true); }}
          openEvent={id => void openEventDetails(id)} />}
        {(reviewItems.length > 0 || !canManagePairs || allConfigurations.length === 0 ||
          data.rules.state !== "ready" || data.collectors.state !== "ready") &&
          <Panel title="审核队列" description="当前版本与审核意见以服务端返回为准">{renderReviewList()}</Panel>}
      </>
    );
  } else if (view === "events") {
    pageContent = <>
      {canManagePairs && <button type="button" className="button button-secondary"
        onClick={() => navigate("reviews")}>审核连接监控</button>}
      <Panel title="事件与工单" description="风险、未知结论与处置证据保持关联">{renderEventList(data.events)}</Panel></>;
  } else if (view === "notifications") {
    pageContent = <Panel title="通知记录" description="送达、失败和结果未知分开呈现">{renderNotifications(data.notifications)}</Panel>;
  } else {
    pageContent = <div className="health-page">{renderHealth(data.health)}</div>;
  }

  function navigate(destination: View | "chat", target?: ReviewAdvance) {
    setPanelTarget(target);
    setChatOpen(destination === "chat");
    if (destination !== "chat") {
      setView(destination);
      void refresh();
    }
  }

  return (
    <div className={canChat ? "work-shell" : "app-shell"}>
      {canChat && actor ? (
        <WorkHeader actor={actor} view={chatOpen ? "chat" : view} navigate={navigate} logout={logout} />
      ) : <aside className="sidebar">
        <div className="brand"><div className="brand-mark"><span />M</div><div><strong>Monitor</strong><small>企业监控平台</small></div></div>
        <div className="workspace-chip"><span className="workspace-dot" /><div><small>工作空间</small><strong>{actor?.projectId ?? "未连接项目"}</strong></div><span className="chevron">⌄</span></div>
        <nav aria-label="主导航">
          {["监控", "配置", "处置", "系统"].map((group) => (
            <div className="nav-group" key={group}>
              <span className="nav-group-label">{group}</span>
              {navItems.filter((item) => item.group === group).map((item) => (
                <button key={item.id} className={"nav-item " + (view === item.id ? "active" : "")} onClick={() => setView(item.id)}>
                  <span className="nav-icon">{item.icon}</span><span>{item.label}</span>
                  {item.id === "reviews" && pendingReviewCount > 0 && <small className="nav-count">{pendingReviewCount}</small>}
                </button>
              ))}
            </div>
          ))}
        </nav>
        <div className="sidebar-bottom">
          <div className="connection-card">
            <span className={"connection-dot " + (data.health.state === "ready" ? "online" : data.health.state === "error" ? "offline" : "")} />
            <div><strong>{data.health.state === "ready" ? "监控服务已响应" : data.health.state === "error" ? "监控服务不可用" : "正在连接服务"}</strong><small>{data.health.state === "ready" ? labelForStatus(data.health.value.status) : "状态由服务端确认"}</small></div>
          </div>
          <div className="sidebar-footnote">仅展示服务端授权范围内的信息</div>
        </div>
      </aside>}
      {canChat && actor && <div hidden={!chatOpen}>
        <ChatWorkspace
          key={draftKey(actor)}
          scope={draftKey(actor)}
          target={reviewTarget}
          clearTarget={() => setReviewTarget(undefined)}
          visible={chatOpen}
          simulator={actor.authMode === "fixture" && isAdmin}
          pending={pendingReviewCount}
          events={eventList}
          refresh={() => void refresh()}
          openEvent={(id) => void openEventDetails(id)}
          navigate={navigate}
        />
      </div>}
      <main className="main-area" hidden={canChat && chatOpen}>
        <header className="topbar">
          {canChat ? <nav className="work-subnav" aria-label="工作台">
            {navItems.map((item) => <button key={item.id} aria-current={item.id === view ? "page" : undefined}
              onClick={() => navigate(item.id)}>{item.label}</button>)}
          </nav> : <div className="breadcrumbs"><span>监控平台</span><b>/</b><strong>{activeNav.label}</strong></div>}
          <div className="topbar-actions">
            <button className="refresh-button" onClick={() => void refresh()} disabled={refreshing} aria-label="刷新数据">
              <span className={refreshing ? "refresh-icon rotating" : "refresh-icon"}>↻</span><span>{refreshing ? "刷新中" : "刷新"}</span>
            </button>
            <span className="topbar-divider" />
            {!canChat && <div className="user-menu">
              <div className="avatar">{actor?.displayName?.slice(0, 1) ?? "?"}</div>
              <div className="user-copy">
                <strong>{actor?.displayName ?? "身份未确认"}</strong>
                <small>{actor ? roleLabel({ actor }) : data.session.state === "error" ? "会话读取失败" : "正在读取会话"}</small>
              </div>
              {actor && <button className="text-button" onClick={() => void logout()}>退出</button>}
              <span className="chevron">⌄</span>
            </div>}
          </div>
        </header>

        <div className="content">
          <div className="page-heading">
            <div>
              <div className="eyebrow">{activeNav.group} / 监控工作台</div>
              <h1>{activeNav.label}</h1>
              <p>{pageDescription(view)}</p>
            </div>
            {updatedAt && <div className="last-updated"><span className="live-dot" />数据读取于 {formatDate(updatedAt)}</div>}
          </div>

          {data.session.state === "error" && (
            <div className="session-warning" role="status"><span>!</span><div><strong>身份会话尚未确认</strong><p>{data.session.error} 页面不会假定当前用户或权限；受保护的写入由服务端再次校验。</p></div></div>
          )}
          {actor?.authMode === "fixture" && (
            <div className="fixture-banner"><span>隔离验证环境</span><p>当前身份由本地 fixture 提供；这里的数据和权限不代表企业账号或真实业务数据。</p></div>
          )}
          {notice && <div className={"toast toast-" + notice.kind} role="status"><span>{notice.kind === "success" ? "✓" : "!"}</span><p>{notice.text}</p><button onClick={() => setNotice(null)} aria-label="关闭提示">×</button></div>}
          {pageContent}
          <footer className="content-footer">
            <span>Monitor Bot</span>
            <span>只展示服务端已返回的事实；缺失或超时数据保持未知。</span>
          </footer>
        </div>
      </main>
          {selectedEventId && (
            <EventDetailDrawer
              key={selectedEventId}
              canOperate={canOperate}
              canSimulate={isAdmin && actor?.authMode === "fixture"}
              refresh={() => void refresh()}
              eventId={selectedEventId}
              resource={eventDetails ?? { state: "loading" }}
              onRetry={() => void openEventDetails(selectedEventId)}
              onClose={() => { setSelectedEventId(null); setEventDetails(null); }}
            />
          )}
    </div>
  );
}

function pageDescription(view: View): string {
  const descriptions: Record<View, string> = {
    overview: "持续监控已授权的数据源，跟踪规则、事件和处置状态。",
    requests: "登记业务监控目标，通过试跑发现数据与权限缺口。",
    capabilities: "查看当前身份可用的数据源、接口、工具和 Skill。",
    reviews: "对规则与采集器版本分别审核，审核结果由服务端留痕。",
    events: "基于证据查看风险与待确认项，记录后续处置。",
    notifications: "核对告警通知状态，区分已送达、失败和结果未知。",
    health: "查看采集、队列、Bot 调用与通知通道的运行情况。",
  };
  return descriptions[view];
}

function RequestForm({
  actor,
  busy,
  onSubmit,
}: {
  actor: Session["actor"] | undefined;
  busy: boolean;
  onSubmit: (payload: {
    requestId: string;
    title: string;
    description: string;
    objectType: string;
    scope: string;
    timeWindow: { from: string; to: string };
  }) => void;
}) {
  const [validationError, setValidationError] = useState<string | null>(null);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    const start = String(values.get("from") ?? "");
    const end = String(values.get("to") ?? "");
    if (!start || !end) return;
    if (new Date(end).getTime() <= new Date(start).getTime()) {
      setValidationError("结束时间必须晚于开始时间。");
      return;
    }
    setValidationError(null);
    onSubmit({
      requestId: crypto.randomUUID(),
      title: String(values.get("title") ?? "").trim(),
      description: String(values.get("description") ?? "").trim(),
      objectType: String(values.get("objectType") ?? "").trim(),
      scope: String(values.get("scope") ?? "").trim(),
      timeWindow: {
        from: new Date(start).toISOString(),
        to: new Date(end).toISOString(),
      },
    });
    form.reset();
  }

  return (
    <Panel title="登记监控需求" description="写清对象、数据范围和时间窗口，先试跑再配置规则">
      <form className="request-form" onSubmit={submit}>
        <div className="form-row form-row-two">
          <label>需求名称<input name="title" required maxLength={120} placeholder="例如：检查版本发布前的高风险缺陷" /></label>
          <label>业务对象<input name="objectType" required maxLength={120} placeholder="例如：候选版本、缺陷、测试任务" /></label>
        </div>
        <label>监控目标与判断口径<textarea name="description" required rows={3} maxLength={4000} placeholder="描述需要监控的信号、期望发现的问题，以及什么情况应转人工复核。" /></label>
        <div className="form-row form-row-three">
          <label>业务范围<input name="scope" required maxLength={240} placeholder="填写业务范围；服务端仍会按会话授权校验" /></label>
          <label>开始时间<input type="datetime-local" name="from" required /></label>
          <label>结束时间<input type="datetime-local" name="to" required /></label>
        </div>
        <div className="form-submit">
          <p>{validationError ? <span className="form-error">{validationError}</span> : actor ? "提交后服务端会校验范围权限并保存原始需求。" : "需先取得有效会话；服务端会校验身份和范围权限。"}</p>
          <button className="button button-primary" type="submit" disabled={!actor || busy}>{busy ? "登记中…" : "登记需求"}</button>
        </div>
      </form>
    </Panel>
  );
}

function CapabilityForm({
  busy,
  onSubmit,
}: {
  busy: boolean;
  onSubmit: (payload: {
    requestId: string;
    name: string;
    domain: string;
    objectType: string;
    tags: string[];
    scope: string;
    freshnessSeconds: number;
    sourceType: string;
    sourceRef?: string;
    skillContent?: string;
  }) => void;
}) {
  const [sourceType, setSourceType] = useState("api");

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    const selectedSourceType = String(values.get("sourceType") ?? "api");
    onSubmit({
      requestId: crypto.randomUUID(),
      name: String(values.get("name") ?? "").trim(),
      domain: String(values.get("domain") ?? "").trim(),
      objectType: String(values.get("objectType") ?? "").trim(),
      tags: String(values.get("tags") ?? "").split(",").map((tag) => tag.trim()).filter(Boolean),
      scope: String(values.get("scope") ?? "").trim(),
      freshnessSeconds: Number(values.get("freshnessSeconds")),
      sourceType: selectedSourceType,
      ...(selectedSourceType === "skill" ? {
        sourceRef: String(values.get("sourceRef") ?? "").trim(),
        skillContent: String(values.get("skillContent") ?? "").trim(),
      } : {}),
    });
    form.reset();
    setSourceType("api");
  }

  return (
    <Panel title="登记能力" description="仅登记已授权的接口、工具或 Skill；凭证只保存服务端引用，不在此填写明文">
      <form className="request-form" onSubmit={submit}>
        <div className="form-row form-row-three">
          <label>能力名称<input name="name" required maxLength={120} placeholder="例如：查询候选版本" /></label>
          <label>业务域<input name="domain" required maxLength={120} placeholder="例如：研发效能" /></label>
          <label>业务对象<input name="objectType" required maxLength={120} placeholder="例如：候选版本" /></label>
        </div>
        <div className="form-row form-row-three">
          <label>授权范围<input name="scope" required maxLength={240} placeholder="填写已批准的最小数据范围" /></label>
          <label>更新时效（秒）<input name="freshnessSeconds" type="number" min={1} max={2592000} required defaultValue={300} /></label>
          <label>能力来源
            <select name="sourceType" value={sourceType} onChange={(event) => setSourceType(event.target.value)}>
              <option value="api">数据接口</option>
              <option value="tool">受控工具</option>
              <option value="skill">Skill 指引</option>
              <option value="sample">隔离样本</option>
            </select>
          </label>
        </div>
        {sourceType === "skill" && (
          <>
            <label>Skill 引用<input name="sourceRef" required maxLength={500} placeholder="例如：skill://release-risk-review/v1" /></label>
            <label>版本化 Skill 指引<textarea name="skillContent" required rows={5} maxLength={4000}
              placeholder="写清适用口径与人工复核提示；此内容只是参考指引，不能授予数据访问权限或覆盖已批准规则。" /></label>
          </>
        )}
        <label>标签<input name="tags" maxLength={500} placeholder="多个标签用逗号分隔" /></label>
        <div className="form-submit">
          <p>新增目录项会记录操作者与授权依据；后续接入还需通过服务端验证。</p>
          <button className="button button-primary" type="submit" disabled={busy}>{busy ? "登记中…" : "保存能力"}</button>
        </div>
      </form>
    </Panel>
  );
}

function SimulatedUserCollectorForm({
  busy,
  onSubmit,
}: {
  busy: boolean;
  onSubmit: (payload: { requestId: string; userId: string; cadenceSeconds: number }) => Promise<boolean>;
}) {
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    const succeeded = await onSubmit({
      requestId,
      userId: String(values.get("userId") ?? "").trim(),
      cadenceSeconds: Number(values.get("cadenceSeconds")),
    });
    if (succeeded) {
      form.reset();
      setRequestId(crypto.randomUUID());
    }
  }

  return (
    <Panel title="快速创建模拟用户采集器" description="创建一个按用户隔离的合成数据源和待审核采集器，不连接真实业务系统">
      <form className="request-form" onSubmit={(event) => void submit(event)}>
        <div className="form-row">
          <label>模拟连接用户 ID
            <input name="userId" required maxLength={64} pattern="[a-z0-9][a-z0-9._-]{0,63}"
              placeholder="例如 demo-alice" title="使用小写字母、数字、点、下划线或连字符；最长 64 位" />
          </label>
          <label>采集周期（秒）
            <input name="cadenceSeconds" type="number" min={10} max={86400} step={1} required defaultValue={60} />
          </label>
        </div>
        <div className="form-submit">
          <p>每轮为该用户生成 5 条带 `synthetic` 标记的随机活动。仅 development/test 可用；创建后需在审核队列批准并启用。</p>
          <button className="button button-primary" type="submit" disabled={busy}>{busy ? "创建中…" : "创建模拟采集器"}</button>
        </div>
      </form>
    </Panel>
  );
}

function EventDetailDrawer({
  canOperate, canSimulate, refresh,
  eventId,
  resource,
  onRetry,
  onClose,
}: {
  canOperate: boolean;
  canSimulate: boolean;
  refresh: () => void;
  eventId: string;
  resource: Load<EventDetail>;
  onRetry: () => void;
  onClose: () => void;
}) {
  const [result, setResult] = useState("");
  const [saving, setSaving] = useState(false);
  const [reason, setReason] = useState("");
  const [action, setAction] = useState("action");

  async function record(actionName: string) {
    if (saving || !canOperate) return;
    setSaving(true);
    setResult("");
    try {
      if (actionName === "simulateRecovery" && canSimulate) {
        const row = (await connectionApi.list()).find((pair) => pair.active && pair.eventId === eventId);
        if (!row) throw new Error("此工单没有关联当前已启用的模拟版本。请核对规则版本。");
        await connectionApi.action(row, "simulateRecovery");
        setResult("已投递一条成功连接，请等待 Worker 处理后再运行复评。");
      } else {
        const outcome = await monitorApi.eventAction(eventId, actionName, reason.trim()) as { outcome?: string; reason?: string };
        setResult(actionName === "recheck"
          ? (outcome.outcome === "PASS" ? "复评通过" : "未确认恢复") + " · " + (outcome.reason || "请核对最新研判记录。")
          : actionName === "recover" ? "已报告恢复，等待复评。" : "处置记录已保存。");
        setReason("");
        setAction("action");
      }
      onRetry();
      refresh();
    } catch (e) {
      setResult(errorText(e));
    } finally { setSaving(false); }
  }
  return (
    <div className="drawer-backdrop" onMouseDown={(event) => {
      if (!saving && event.target === event.currentTarget) onClose();
    }}>
      <aside className="detail-drawer" role="dialog" aria-modal="true" aria-label="事件证据详情">
        <header className="drawer-header">
          <div><span className="eyebrow">事件证据</span><h2>{resource.state === "ready" ? resource.value.event.title : "事件详情"}</h2><small>{eventId}</small></div>
          <button className="drawer-close" onClick={onClose} disabled={saving} aria-label="关闭详情">×</button>
        </header>
        {result && <p className="mb-result" role="status">{result}</p>}
        {resource.state === "loading" && <LoadState state="loading" onRetry={onRetry} />}
        {resource.state === "error" && <LoadState state="error" error={resource.error} onRetry={onRetry} />}
        {resource.state === "ready" && (
          <div className="drawer-content">
            <div className="drawer-summary">
              <div><span>研判结论</span><StatusPill status={resource.value.event.verdict} /></div>
              <div><span>事件状态</span><StatusPill status={resource.value.event.status} /></div>
              <div><span>规则版本</span><strong>{resource.value.event.ruleVersion == null ? "未知" : "v" + resource.value.event.ruleVersion}</strong></div>
            </div>
            {canOperate && resource.value.event.objectType === "connection_attempt" && resource.value.ticket
              && !["RESOLVED", "CLOSED"].includes(resource.value.ticket.status) && (
              <section className="drawer-section">
                <div className="drawer-section-title"><h3>{resource.value.ticket.recoveryReportedAt ? "已报告恢复，等待复评" : "记录处置"}</h3></div>
                <form className="mb-recovery" onSubmit={(e) => {
                  e.preventDefault();
                  if (reason.trim()) void record(resource.value.ticket?.recoveryReportedAt ? "recheck" : action);
                }}>
                  {!resource.value.ticket.recoveryReportedAt && <select aria-label="处置操作" value={action} onChange={(e) => setAction(e.target.value)}>
                    <option value="action">继续跟进</option><option value="recover">报告已恢复，等待复评</option>
                  </select>}
                  <textarea aria-label="处置或复评依据" value={reason} onChange={(e) => setReason(e.target.value)}
                    required maxLength={1000} placeholder="填写跟进记录、恢复或复评依据" />
                  <div className="button-group">
                    <button className="button button-primary" disabled={saving || !reason.trim()}>
                      {resource.value.ticket.recoveryReportedAt ? "运行复评" : "保存记录"}</button>
                    {canSimulate && resource.value.ticket.recoveryReportedAt &&
                      <button type="button" className="button button-quiet" disabled={saving} onClick={() => void record("simulateRecovery")}>模拟成功连接</button>}
                  </div>
                </form>
              </section>)}
            <section className="drawer-section">
              <div className="drawer-section-title"><h3>研判记录</h3><span>{resource.value.verdicts.length} 项</span></div>
              {resource.value.verdicts.length
                ? resource.value.verdicts.map((verdict, index) => (
                  <article className="evidence-card verdict-card" key={index}>
                    <div className="record-title-line"><StatusPill status={verdict.status} /><small>{formatDate(verdict.createdAt)}</small></div>
                    <p>{verdict.reason || "服务端未提供判断说明。"}</p>
                    <small>规则版本 {verdict.ruleVersion == null ? "未知" : "v" + verdict.ruleVersion} · 关联证据 {verdict.evidenceIds.length} 项</small>
                  </article>
                ))
                : <p className="drawer-empty">没有研判明细；结论保持为服务端返回状态。</p>}
            </section>
            <section className="drawer-section">
              <div className="drawer-section-title"><h3>证据</h3><span>{resource.value.evidence.length} 项</span></div>
              {resource.value.evidence.length
                ? resource.value.evidence.map((item) => (
                  <article className="evidence-card" key={item.id}>
                    <div className="evidence-heading"><strong>{item.title}</strong><span className="evidence-id">{item.id}</span></div>
                    <div className="evidence-meta"><span>{item.source || "来源未提供"}</span><span>{formatDate(item.observedAt)}</span><span>版本 {item.version ?? "未知"}</span></div>
                    <p>{item.excerpt || "服务端未提供证据摘要。"}</p>
                  </article>
                ))
                : <p className="drawer-empty">未返回可见证据；不能据此将未知判断显示为通过。</p>}
            </section>
            <section className="drawer-section">
              <div className="drawer-section-title"><h3>处置工单</h3><span>{resource.value.ticket ? "1 项" : "0 项"}</span></div>
              {resource.value.ticket
                ? <article className="ticket-card"><div><strong>{resource.value.ticket.title ?? resource.value.ticket.id}</strong><StatusPill status={resource.value.ticket.status} /></div><small>负责人：{resource.value.ticket.assignee || "待分配"} · 更新于 {formatDate(resource.value.ticket.updatedAt)}</small>{resource.value.ticket.silencedUntil && <small>静默至 {formatDate(resource.value.ticket.silencedUntil)}</small>}</article>
                : <p className="drawer-empty">当前没有关联工单。</p>}
            </section>
            <section className="drawer-section">
              <div className="drawer-section-title"><h3>通知与操作</h3><span>{resource.value.notifications.length + resource.value.actions.length} 项</span></div>
              {[...resource.value.notifications.map((item) => ({ id: item.id, title: item.title, status: item.status, detail: formatDate(item.createdAt) })), ...resource.value.actions.map((item) => ({ id: item.id, title: item.action + " · " + item.actorName, status: "DONE", detail: item.reason + " · " + formatDate(item.createdAt) }))].length
                ? <div className="detail-timeline">
                  {resource.value.notifications.map((item) => <div className="timeline-row" key={"notice-" + item.id}><span /><div><strong>{item.title}</strong><small>{formatDate(item.createdAt)}</small></div><StatusPill status={item.status} /></div>)}
                  {resource.value.actions.map((item) => <div className="timeline-row" key={"action-" + item.id}><span /><div><strong>{item.action === "REPORT_RECOVERY" ? "报告恢复" : item.action === "RECHECK" ? "复评" : item.action} · {item.actorName}</strong><small>{item.reason} · {formatDate(item.createdAt)}</small></div><StatusPill status="DONE" /></div>)}
                </div>
                : <p className="drawer-empty">没有通知或处置记录。</p>}
            </section>
          </div>
        )}
      </aside>
    </div>
  );
}
