import { GithubWatchCard, ReadGaps, branchName } from "./GithubWatch";
import { cadence, watchReceipt, watchState } from "./watch-state";
import { PairingDialog, PairingPage } from "./BrowserPairing";
import { SourceDetails } from "./SourceDetails";
import { Records } from "./Records";
import { REMINDER_STATE_LABEL } from "./local-reminders";
import { useEffect, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { clearDrafts, draftKey, readDraft, saveDraft } from "./draft-storage";
import { HealthPage, HealthBrief } from "./HealthPage";
import { Audit, Desk, Finder, type Entry } from "./WorkViews";
import { assistantApi } from "./assistant";
import { useAssistantStatus } from "./assistant-status";
import { Header, SectionTabs, Glyph, Mark, Dialog, locationView, paths, sections, isDesk, isHealth, type View, type Destination } from "./Navigation";
import { SettingAskCards, useSettingAsks } from "./MySettings";
import { mineHash } from "./my-settings-contract";
import { OPEN_MAIN, OPEN_SESSION, OPEN_SESSIONS, taskHash } from "./sessions";
import { ConnectionReviewPanel, type ConnectionRows } from "./Reminder";
import { ScheduledMonitorCard, matchesSchedule, changeRoutineMonitor, useRoutineMonitors, matchesRoutine, RoutineMonitorCard } from "./ScheduledMonitorCard";
import { taskApi } from "./task-api";
import type { ScheduledMonitor } from "./task-contract";
import { ChatWorkspace, WATCH_STARTER, type WorkspaceFinder } from "./ChatWorkspace";
import { ConfigurationVersionEditor } from "./ConfigurationVersionEditor";
import { MonitorApiError, monitorApi } from "./api";
import { activityRows, describeEvidence, evidencePreview, queueTitle } from "./EventEvidence";
import { ReuseEvidence } from "./ReuseEvidence";
import { SourceDeliveryCell } from "./SourceDeliveryCell";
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
  | { state: "error"; error: string; status?: number };

interface Snapshot {
  session: Load<Session>;
  requests: Load<MonitorRequest[]>;
  focusedRequest?: { id:string; detail:Load<MonitorRequestDetail> };
  capabilities: Load<Capability[]>;
  gaps: Load<Gap[]>;
  schedules: Load<ScheduledMonitor[]>;
  rules: Load<ReviewedConfiguration[]>;
  collectors: Load<ReviewedConfiguration[]>;
  events: Load<MonitorEvent[]>;
  notifications: Load<Notification[]>;
  health: Load<Health>;
}

interface ReviewAdvance {
  kind: ReviewItem["kind"];
  id: string;
  version: number;
  name: string;
}

const readable: Record<string, string> = {
  "fixture://release-risk-review": "演示技能 · 发布风险审核",
  github_default_head: "分支最新提交", plugin:"插件", connection_attempt: "连接", user_activity: "用户活动", INFO: "提示", LOW: "低", MEDIUM: "中", HIGH: "高", CRITICAL: "紧急",
  DATA_SOURCE: "数据源", OTHER: "其他", "monitorbot-synthetic": "模拟数据", release:"版本", connection:"连接", fixture:"演示", API: "数据接口", TOOL: "工具", SKILL: "技能", SAMPLE: "样本", SYNTHETIC: "模拟数据", UNKNOWN: "判不了",
};
const display = (value: string) => Object.hasOwn(readable,value) ? readable[value] : Object.hasOwn(readable,value?.toUpperCase()) ? readable[value.toUpperCase()] : value;
const activeEvent = (event: MonitorEvent) => !["RESOLVED", "CLOSED", "RECOVERED"].includes(event.status);
const deliveryLabel = (value: string) => value === "UNKNOWN" ? "送达未确认" : value === "FAILED" ? "发送失败" : labelForStatus(value);

const emptySnapshot = (): Snapshot => ({
  session: { state: "loading" },
  requests: { state: "loading" },
  capabilities: { state: "loading" },
  gaps: { state: "loading" },
  schedules: { state: "loading" },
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
      ...(error instanceof MonitorApiError ? {status:error.status} : {}),
    };
  }
}

function items<T>(resource: Load<{ items: T[] }>): Load<T[]> {
  if (resource.state === "ready") return { state: "ready", value: resource.value.items };
  return resource;
}

function requestTarget() {
  return /^#monitors\/requests\/([0-9a-f-]{36})$/i.exec(location.hash)?.[1]?.toLowerCase();
}
function openRequest(id:string) { location.hash="#"+paths.requests+"/"+id; }

function monitorTarget() {
  const prefix = "#" + paths.reviews + "/";
  return location.hash.startsWith(prefix) ? location.hash.slice(prefix.length) : "";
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
  if (value === "github_default_head") return "GitHub 分支最新提交";
  return typeof value === "string" && value.trim() ? value.trim() : "未绑定对象";
}

function reviewName(item: ReviewItem): string {
  return item.kind === "collectors" && currentReviewVersion(item)?.definition?.origin === "github-head"
    ? item.name.replace(/ · [a-f0-9]{12}$/, "") : item.name;
}

function reviewItemKey(item: ReviewItem): string {
  return `${item.kind}:${item.id}:v${item.currentVersion}`;
}

const NOTICE_KIND: Record<NonNullable<Notification["kind"]>, string> = { RISK_ALERT: "异常提醒", REVIEW_REMINDER: "人工复核提醒", RECOVERY: "恢复通知" };

// Design (library 触发条件): what makes it alert, in words: the rule's first RISK check (or its condition text).
function configCondition(item: ReviewItem): string {
  const d = currentReviewVersion(item)?.definition ?? {};
  if (typeof d.condition === "string" && d.condition) return d.condition;
  const checks = Array.isArray(d.checks) ? d.checks as Array<{ outcome?: string; reason?: string }> : [];
  const risk = checks.find(c => c.outcome === "RISK")?.reason;
  return risk ? risk.replace(/。$/, "") : item.kind === "rules" ? "未说明提醒条件" : "按计划读取数据";
}
// Design (library 采集方式): how often the data is read, from the collector's cadence.
function configCadence(item: ReviewItem | undefined): string {
  const s = item && currentReviewVersion(item)?.cadenceSeconds;
  return s ? cadence(s) : "—";
}

function formatDate(value?: string, includeSeconds = false): string {
  if (!value) return "时间未提供";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "时间未提供";
  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    ...(includeSeconds ? {second: "2-digit"} : {}),
  }).format(date);
}

function labelForStatus(status?: string): string {
  const labels: Record<string, string> = {
    RECEIVED: "已登记",
    TRIALING: "试跑中",
    // Design (monitor requests): a request held up by a missing permission or source is 「待补条件」.
    GAPS: "待补条件",
    READY: "待配置",
    OPEN: "待回复",
    RESOLVED: "已解决",
    ACKNOWLEDGED: "已确认",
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
    UNKNOWN: "判不了",
    PENDING: "待发送",
    DELIVERED: "已送达",
    FAILED: "失败", AVAILABLE: "可用", LIMITED: "受限", UNAVAILABLE: "不可用",
    ARCHIVED: "已归档", SUPERSEDED: "已替换", DISABLED: "已停用",
    SILENCED: "已静默",
    QUEUED: "排队中",
    RUNNING: "处理中",
    FRESH: "新鲜",
    STALE: "已过刷新周期",
    EXPIRED: "已过期",
    RATE_LIMITED: "限流等待",
    SUBMITTING: "正在提交",
    WAITING_APPROVAL: "等待授权",
    SUBMIT_UNKNOWN: "提交结果未知",
    DONE: "已完成",
  };
  return status && Object.hasOwn(labels,status) ? labels[status]! : "状态未知";
}

function toneForStatus(status?: string): string {
  if (status === "UNAVAILABLE" || status === "RISK" || status === "FAILED" || status === "REJECTED" || status === "error") return "danger";
  if (status === "AVAILABLE" || status === "healthy" || status === "PASS" || status === "APPROVED" || status === "ACTIVE" || status === "ENABLED" || status === "DELIVERED" || status === "DONE" || status === "FRESH") return "success";
  if (status === "GAPS" || status === "LIMITED" || status === "warning" || status === "STALE" || status === "EXPIRED" || status === "RATE_LIMITED") return "warning";
  if (status === "UNKNOWN" || status === "SUBMIT_UNKNOWN" || status === "WAITING_APPROVAL") return "warning";
  if (status === "OPEN" || status === "PENDING" || status === "PENDING_REVIEW" || status === "DRAFT" || status === "TRIALING") return "accent";
  return "neutral";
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
    return <div className="state-card" role="status"><span className="spinner" />正在加载…</div>;
  }
  return (
    <div className="state-card state-error" role="alert">
      <span className="state-symbol">!</span>
      <div><strong>暂时无法读取</strong><p>{error}</p></div>
      <button className="button button-quiet" onClick={onRetry}>重试</button>
    </div>
  );
}

function EmptyState({ title, detail, children, icon }: { title: string; detail: string; children?: ReactNode; icon?:"reviews"|"tasks"|"events"|"health" }) {
  return (
    <div className={"empty-state"+(icon?" ux-start":"")}>
      {icon && <span className="ux-mark"><Glyph name={icon} /></span>}
      <strong>{title}</strong>
      {detail && <p>{detail}</p>}
      {children}
    </div>
  );
}

function StatusPill({ status, children }: { status?: string | undefined; children?: ReactNode }) {
  return <span className={"status-pill tone-" + toneForStatus(status)}><i />{children ?? labelForStatus(status)}</span>;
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
  request,
  loaded,
  generation,
  canSubmit,
  busy,
  onSubmit,
}: {
  request: MonitorRequest;
  loaded?: MonitorRequestDetail | undefined;
  generation: number;
  canSubmit: boolean;
  busy: boolean;
  onSubmit: (answer: string) => Promise<boolean>;
}) {
  const requestId = request.id;
  const [expanded, setExpanded] = useState(false);
  const [details, setDetails] = useState<Load<MonitorRequestDetail> | null>(null);
  const [retry, setRetry] = useState(0);
  const [answer, setAnswer] = useState("");

  useEffect(() => {
    if (!expanded || loaded) return;
    let current = true;
    setDetails({ state: "loading" });
    void monitorApi.requestDetails(requestId)
      .then((value) => { if (current) setDetails({ state: "ready", value }); })
      .catch((error) => { if (current) setDetails({ state: "error", error: errorText(error) }); });
    return () => { current = false; };
  }, [requestId, expanded, generation, retry, loaded]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    const value = answer.trim();
    if (!value || busy) return;
    if (await onSubmit(value)) {
      setAnswer("");
      setExpanded(false);
    }
  }

  const messages = loaded?.messages ?? (details?.state === "ready" ? details.value.messages : []);
  return (
    <div className="request-clarification">
      <button type="button" className="text-button" aria-expanded={expanded} onClick={() => setExpanded((value) => !value)}>
        {expanded ? "收起对话" : canSubmit ? "补充说明" : "查看对话记录"}
      </button>
      {expanded && (
        <div className="conversation-panel">
          {request.scope && request.scope!==request.title && <p>监控范围 · {request.scope}</p>}
          {request.description && request.description!==request.title && request.description!==request.scope &&
            !messages.some(message=>message.content===request.description) && <p>{request.description}</p>}
          {details?.state === "loading" && <p>正在读取对话记录…</p>}
          {details?.state === "error" && <p role="alert" className="form-error">{details.error} <button className="text-button" onClick={()=>setRetry(n=>n+1)}>重试</button></p>}
          {(loaded || details?.state === "ready") && (messages.length > 0
            ? <div className="conversation-list">
                {messages.map((message) => (
                  <article className={`conversation-message conversation-message-${message.role.toLowerCase()}`} key={message.id}>
                    <div className="conversation-heading">
                      <strong>{message.role === "USER" ? "用户" : message.role === "ASSISTANT" ? assistantApi.cached() : "流程状态"}</strong>
                      <span>{formatDate(message.createdAt ?? undefined)}</span>
                    </div>
                    <p>{message.content}</p>
                    {message.metadata.operationStatus && <small>{labelForStatus(message.metadata.operationStatus)}</small>}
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
                placeholder="说明要检查什么、什么时候提醒你。"
              /></label>
              <button className="button button-primary" type="submit" disabled={busy || !answer.trim()}>
                {busy ? "提交中…" : "提交答复并复检"}
              </button>
            </form>
          )}
        </div>
      )}
    </div>
  );
}

// #chat/<id> (old links and reloads) opens that conversation; #chat/main is the main session.
function chatLink() {
  const id = /^#chat\/(main|[0-9a-f-]{36})$/i.exec(location.hash)?.[1];
  return id?.toLowerCase();
}

function useSubmissionId() {
  const last = useRef({payload:"", id:""});
  return (values: FormData) => {
    const payload = JSON.stringify([...values]);
    if (last.current.payload !== payload) last.current = { payload, id: crypto.randomUUID() };
    return last.current.id;
  };
}

const gapLabels = { OPEN: "待补充", RECHECKING: "复检中", RESOLVED: "已解决", REJECTED: "已拒绝" };
const unresolved = (g: Gap) => g.status === "OPEN" || g.status === "RECHECKING";

function SourceApprovals({ ids, name, reload, notify }: {
  ids: string[]; name: string; reload: () => void; notify: (text: string) => void;
}) {
  const { items, load } = useSettingAsks(true, ids.join(","));
  const pending = items.filter(a => a.kind === "plugin.install" && a.gapId && ids.includes(a.gapId) && a.stage !== "draft");
  return <SettingAskCards name={name} items={pending} openTask={() => { location.hash = "#chat/main"; }}
    notify={notify} load={async () => { reload(); await load(); }}/>;
}

export function App() {
  const [destination, setDestination] = useState<Destination>(locationView);
  const [editor, setEditor] = useState<"capability" | "sample">();
  const [linkedChat,setLinkedChat]=useState<string|undefined>(chatLink);
  // Design (quickFind): sub-sessions and sub-Bots for ⌘K, published by the chat workspace (one source).
  const [found,setFound]=useState<WorkspaceFinder>({sessions:[],bots:[],tasks:[]});
  const [fileTarget,setFileTarget]=useState<{id:string;name:string}>();
  const [citation,setCitation]=useState<Pick<MonitorEvent,"id"|"title">>();
  const [prefill,setPrefill]=useState<string>();
  const [assistantName,setAssistantName]=useState(assistantApi.cached);
  const [overlay,setOverlay]=useState<"search"|"pair">();
  const [showFilters,setShowFilters]=useState(false);
  const sheet = useRef<HTMLDivElement>(null);
  const monitorSearchButton = useRef<HTMLButtonElement>(null);
  function resetCapabilityFilters() {
    setCapabilityFilterDraft({});
    filters.current = {};
    setFilteredCapabilities(undefined);
    setFilterVisible(false);
  }
  function closeMonitorSearch() {
    setRequestSearch("");
    setListStatus("");
    if(view==="capabilities"){
      const applied=Object.keys(filters.current).length>0;
      resetCapabilityFilters();
      if(applied) void refresh();
    }
    setShowFilters(false);
    setReviewQuery("");
    setStatusFilter("");
    monitorSearchButton.current?.focus();
  }
  const [reviewQuery,setReviewQuery]=useState("");
  const [watchPageSize,setWatchPageSize]=useState(5);
  const [statusFilter,setStatusFilter]=useState("");
  const [focusConfig,setFocusConfig]=useState(monitorTarget);
  function clearMonitorFocus() {
    setFocusConfig("");
    setPanelTarget(undefined);
    if (monitorTarget()) history.replaceState(null, "", "#" + paths.reviews);
  }
  const [requestSearch,setRequestSearch]=useState("");
  const [listStatus,setListStatus]=useState("");
  useEffect(()=>{
    const search=(e:KeyboardEvent)=>{
      if ((e.metaKey||e.ctrlKey) && e.key.toLowerCase()==="k" && !e.isComposing && !document.querySelector("dialog[open]")) {
        e.preventDefault(); setOverlay("search");
      }
    };
    document.addEventListener("keydown",search);
    return ()=>document.removeEventListener("keydown",search);
  },[]);
  const [failedOnly, setFailedOnly] = useState(false);
  const [retryPoll, setRetryPoll] = useState(0);
  const mutation = useRef(false);
  const [generation,setGeneration] = useState(0);
  const sessionKey = useRef("");
  const currentActor = useRef<Session["actor"] | undefined>(undefined);
  const [leaving, setLeaving] = useState(false);
  const [panelTarget, setPanelTarget] = useState<ReviewAdvance>();
  const [reviewTarget, setReviewTarget] = useState<ReviewAdvance>();

  const [data, setData] = useState<Snapshot>(emptySnapshot);
  const revision = useRef(0);
  const [refreshing, setRefreshing] = useState(false);

  const [notice, setNotice] = useState<{ kind: "success" | "error"; text: string; detail?: string } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [operationView,setOperationView]=useState<string>();
  const [operation, setOperation] = useState<Operation | null>(null);
  const [operationReadError, setOperationReadError] = useState<string | null>(null);
  const [selectedEventId, setSelectedEventId] = useState<string | null>(null);
  const [reviewComments, setReviewComments] = useState<Record<string, string>>({});
  const [reviewErrors, setReviewErrors] = useState<Record<string, string>>({});
  const [reviewReuseCollectors, setReviewReuseCollectors] = useState<Record<string, string>>({});
  const [reviewReuseReasons, setReviewReuseReasons] = useState<Record<string, string>>({});

  const [rollbackTargets, setRollbackTargets] = useState<Record<string, string>>({});
  const [rulePreviews, setRulePreviews] = useState<Record<string, Load<RulePreviewResult>>>({});
  const [capabilityFilterDraft, setCapabilityFilterDraft] = useState<CapabilityFilters>({});
  const [filteredCapabilities, setFilteredCapabilities] = useState<Load<Capability[]>>();
  const filters = useRef<CapabilityFilters>({});
  const [filterVisible,setFilterVisible] = useState(false);
  const [authOptions, setAuthOptions] = useState<AuthOptions | null>();
  const [fixtureIdentity, setFixtureIdentity] = useState("fixture-super-admin");
  const [loggingIn, setLoggingIn] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);

  async function refresh(capabilityFilters: CapabilityFilters = filters.current): Promise<Snapshot> {
    const current = ++revision.current;
    setRefreshing(true);
    // Never fan out private API requests until the current identity is known.
    const session = await capture(monitorApi.session({timeoutMs: 12000}));
    if (current !== revision.current) return emptySnapshot();
    if (session.state === "error" && session.status!==401 && session.status!==403) {
      setRefreshing(false);
      if (currentActor.current) setNotice({kind:"error",text:"暂时无法刷新，仍显示上次结果。请稍后重试。"});
      else setData({...emptySnapshot(),session});
      return emptySnapshot();
    }
    if (session.state !== "ready") {
      const signedOut = { ...emptySnapshot(), session };
      setData(signedOut);
      setOperation(null);
      setSelectedEventId(null);
      clearSession();
      setRefreshing(false);
      return signedOut;
    }
    // Retest P1-D: an unconfirmed page reads nothing (the server refuses it); it only shows how to open the local link.
    if (session.value.confirmReady === false) {
      setData({ ...emptySnapshot(), session });
      setRefreshing(false);
      return emptySnapshot();
    }
    const key = draftKey(session.value.actor);
    if (key !== sessionKey.current) {
      if (sessionKey.current) {
        clearSession();
        capabilityFilters = {};
      }
      sessionKey.current = key;
      currentActor.current = session.value.actor;
      setData({ ...emptySnapshot(), session });
    }
    const {actor}=session.value;
    const canSeeSchedules=actor.authMode==="local" || actor.roles.some(role=>["admin","super_admin","operator","reviewer"].includes(role));
    // The two overview lists are capped independently. A bookmark or an older
    // reply reads the exact request and all of its conditions in one snapshot.
    const target=requestTarget();
    const [requests, capabilities, gaps, rules, collectors, events, notifications, health, filtered, schedules, detail] = await Promise.all([
      capture(monitorApi.requests()),
      capture(monitorApi.capabilities()),
      capture(monitorApi.gaps()),
      capture(monitorApi.rules()),
      capture(monitorApi.collectors()),
      capture(monitorApi.events()),
      capture(monitorApi.notifications()),
      capture(monitorApi.health()),
      Object.keys(capabilityFilters).length ? capture(monitorApi.capabilities(capabilityFilters)) : undefined,
      canSeeSchedules && locationView()==="reviews" ? capture(taskApi.schedules()) : undefined,
      target ? capture(monitorApi.requestDetails(target)) : undefined,
    ]);
    if (current !== revision.current) return emptySnapshot();
    if ([requests,capabilities,gaps,rules,collectors,events,notifications,health,filtered,schedules,detail]
        .some(row=>row?.state==="error" && row.status===401)) {
      clearSession();
      setData({...emptySnapshot(),session:{state:"error",status:401,error:"连接已过期，请刷新页面。"}});
      setRefreshing(false);
      return emptySnapshot();
    }
    const snapshot: Snapshot = {
      session,
      requests: items(requests),
      ...(target && detail ? {focusedRequest:{id:target,detail}} : {}),
      capabilities: items(capabilities),
      gaps: items(gaps),
      schedules: schedules ? items(schedules) : canSeeSchedules ? {state:"loading"} : {state:"ready",value:[]},
      rules: items(rules),
      collectors: items(collectors),
      events: items(events),
      notifications: items(notifications),
      health,
    };
    setFilteredCapabilities(filtered ? items(filtered) : undefined);
    setData(snapshot);
    setGeneration(n=>n+1);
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
    let active = true;
    const timer = window.setTimeout(async () => {
      try {
        const value = await monitorApi.operation(operation.operationId, {timeoutMs:12000});
        if (!active) return;
        setOperationReadError(null);
        setOperation(value);
        if (["DONE", "FAILED", "SUBMIT_UNKNOWN"].includes(value.status)) void refresh();
      } catch (error) {
        if (active) {
          setOperationReadError(errorText(error));
          if (error instanceof MonitorApiError && [401,403].includes(error.status)) void refresh();
        }
      }
    }, retryPoll && operationReadError ? 50 : operation.status === "WAITING_APPROVAL" ? 15_000 : 2500);
    return () => { active = false; window.clearTimeout(timer); };
  }, [operation, retryPoll]);

  useEffect(() => {
    if (notice?.kind !== "success") return;
    const timer = window.setTimeout(()=>setNotice(null),4000);
    return ()=>window.clearTimeout(timer);
  },[notice]);

  useEffect(() => {
    const changed = () => {
      resetCapabilityFilters();
      setDestination(locationView());setRequestSearch("");setListStatus("");
      const link = chatLink();
      if (link) setLinkedChat(link);
      setOverlay(undefined); setShowFilters(false); setReviewQuery(""); setStatusFilter(""); setFocusConfig(monitorTarget());
      setPanelTarget(undefined);
      setReviewTarget(undefined);
      setNotice(null);
      if (!mutation.current) { setEditor(undefined); setSelectedEventId(null); }
      window.scrollTo(0,0);
      void refresh();
    };
    window.addEventListener("hashchange",changed);
    return ()=>window.removeEventListener("hashchange",changed);
  },[]);

  const actor = data.session.state === "ready" ? data.session.value.actor : undefined;
  useEffect(() => {
    if (!actor) return;
    let current = true;
    assistantApi.get().then(profile => { if (current) setAssistantName(profile.name); }).catch(() => undefined);
    return () => { current = false; };
  }, [actor && draftKey(actor)]);
  // Keep the inbox fresh without replacing drafts or reloading all eight resources.
  const [incoming,setIncoming] = useState<MonitorEvent>();
  useEffect(() => {
    if (isDesk(destination)) setIncoming(undefined);
  }, [destination]);
  const [readChecks,setReadChecks]=useState<Map<string,number>>(()=>new Map());
  const seenEvents = useRef<Set<string> | undefined>(undefined);
  const actorScope = actor && draftKey(actor);
  const routines=useRoutineMonitors(destination==="reviews" && actor?.authMode==="local" ? actorScope : undefined,generation);
  useEffect(() => {
    seenEvents.current = undefined;
    setIncoming(undefined);
  },[actorScope]);
  useEffect(() => {
    if (data.events.state!=="ready") return;
    const rows = data.events.value;
    const seen = seenEvents.current;
    seenEvents.current = new Set(rows.map(row=>row.id));
    if (!seen) return;
    const arrived = rows.find(row => !seen.has(row.id) && !row.viewed && activeEvent(row) && row.verdict!=="PASS" &&
      row.status!=="SILENCED" && (!row.silencedUntil || Date.parse(row.silencedUntil)<=Date.now()));
    if (arrived) setIncoming(arrived);
    else setIncoming(old=>old && rows.some(row=>row.id===old.id && !row.viewed && activeEvent(row) && row.status!=="SILENCED") ? old : undefined);
  },[data.events]);
  useEffect(()=>{
    if (!actorScope || refreshing || leaving) return;
    let disposed = false;
    let reading = false;
    const controller = new AbortController();
    const options = {signal:controller.signal,timeoutMs:10000};
    const monitorPage = ["reviews","requests","gaps"].includes(destination);
    // Keep the overview current, but leave an open record, retry confirmation or focused action in place.
    let lastHealthRead = Date.now();
    const canUpdateHealth = () => destination === "health" &&
      !document.querySelector(".hp-page details[data-section][open], .hp-more[open], .hp-summary :focus");
    async function sync(){
      if (disposed || reading || document.hidden || mutation.current) return;
      reading = true;
      const rev = revision.current;
      const stale = () => disposed || rev!==revision.current || mutation.current;
      try {
        const current = await monitorApi.session(options);
        if (stale()) return;
        if (draftKey(current.actor)!==actorScope) { void refresh(); return; }
        const [events,notifications,rules,collectors,schedules,health] = await Promise.all([
          capture(monitorApi.events(options)),
          destination==="notifications" || destination==="overview" ? capture(monitorApi.notifications(options)) : undefined,
          monitorPage ? capture(monitorApi.rules(options)) : undefined,
          monitorPage ? capture(monitorApi.collectors(options)) : undefined,
          destination==="reviews" && canChat ? capture(taskApi.schedules(options)) : undefined,
          canUpdateHealth() && Date.now() - lastHealthRead >= 30_000 ? capture(monitorApi.health(options)) : undefined,
        ]);
        if (stale()) return;
        if ([events,notifications,rules,collectors,schedules,health].some(r=>r?.state==="error" && [401,403].includes(r.status ?? 0))) {
          void refresh();
          return;
        }
        const updateHealth = health?.state === "ready" && canUpdateHealth();
        if (updateHealth) lastHealthRead = Date.now();
        setData(old=>({...old,
          ...(updateHealth ? {health} : {}),
          events: events.state==="ready" ? items(events) : old.events,
          notifications: notifications?.state==="ready" ? items(notifications) : old.notifications,
          ...(schedules ? {schedules:items(schedules)} : {}),
          ...(rules && collectors ? {rules:items(rules),collectors:items(collectors)} : {}),
        }));
      } catch(e) {
        if (stale()) return;
        if (e instanceof MonitorApiError && [401,403].includes(e.status)) void refresh();
        else if (monitorPage) setData(old=>({...old, rules:{state:"error",error:"无法确认当前状态"}}));
      } finally { reading=false; }
    }
    document.addEventListener("visibilitychange",sync);
    if (monitorPage) void sync();
    const timer = window.setInterval(sync,destination==="reviews" ? 5000 : 12000);
    return ()=>{ disposed=true; controller.abort(); window.clearInterval(timer); document.removeEventListener("visibilitychange",sync); };
  },[actorScope,refreshing,leaving,destination,generation]);
  const isAdmin = Boolean(actor && (actor.authMode==="local" || actor.roles.includes("super_admin") || actor.roles.includes("admin")));
  const canReview = Boolean(actor && (isAdmin || actor.roles.includes("reviewer")));
  const canOperate = Boolean(actor && (isAdmin || actor.roles.includes("operator")));
  const canChat = !!actor && (canReview || canOperate);
  const chatOpen = canChat && destination === "chat";
  // D10: 「设置」 (#settings/mine), for a member who talks to moni.
  const settingsOpen = canChat && destination === "settings";
  // Design: the 任务 page, drawn by the chat workspace (it holds the tasks, cards and commands).
  const tasksOpen = canChat && destination === "tasks";
  const view: View = destination==="chat" || destination==="settings" || destination==="tasks" ? "reviews"
    : destination==="audit" && !isAdmin ? "health" : destination;
  // UI P1-3: the navigation marks 系统健康 when the local assistant service is offline.
  const assistantStatus = useAssistantStatus(canChat);
  // UI P2-10: the window title names the page, as in the design ("页名 · MonitorBot").
  // A reload or a second operation loses the in-memory operation id. Poll until
  // the shared gap record has the worker's outcome in either monitor tab.
  useEffect(() => {
    const gaps = data.focusedRequest?.detail.state==="ready" ? data.focusedRequest.detail.value.gaps :
      data.gaps.state==="ready" ? data.gaps.value : [];
    if (!["gaps","requests","reviews"].includes(destination) || refreshing || !gaps.some(g=>g.status==="RECHECKING")) return;
    const timer = window.setTimeout(()=>void refresh(), 1800);
    return ()=>window.clearTimeout(timer);
  }, [data.gaps, data.focusedRequest, destination, refreshing]);
  useEffect(() => { document.title = (chatOpen ? "Bot 对话" : tasksOpen ? "任务" : settingsOpen ? "设置" : sections[view]) + " · MonitorBot"; }, [chatOpen, tasksOpen, settingsOpen, view]);

  if (data.session.state === "loading" || (!actor && authOptions===undefined)) return <LoadState state="loading" onRetry={() => void refresh()} />;

  if (data.session.state === "error" && [401,403].includes(data.session.status ?? 0) && (authOptions?.fixtureLoginEnabled || authOptions?.oidcLoginEnabled)) {
    const authError = new URLSearchParams(window.location.search).get("auth");
    return (
      <main className="fixture-login" aria-labelledby="fixture-login-title">
        <section className="fixture-login-card">
          <div className="product"><Mark /><strong>MonitorBot</strong></div>
          <h1 id="fixture-login-title">{authOptions.oidcLoginEnabled ? "登录 MonitorBot" : "本地演示"}</h1>
          {authOptions.fixtureLoginEnabled && <p>使用模拟数据体验监控流程。</p>}
          {authError === "failed" && <p role="alert" className="form-error">账号验证未完成，请重试。</p>}
          {authError === "not-authorized" && <p role="alert" className="form-error">当前账号已撤销工作区访问权限，请检查账号设置。</p>}
          {authOptions?.fixtureLoginEnabled && <label>演示角色
            <select value={fixtureIdentity} onChange={(event) => setFixtureIdentity(event.target.value)} disabled={loggingIn}>
              {authOptions.identities.map((identity) => <option key={identity.id} value={identity.id}>{identity.displayName.replace(/^合成/,"")}</option>)}
            </select>
          </label>}
          {loginError && <p role="alert" className="form-error">{loginError}</p>}
          {authOptions?.oidcLoginEnabled && <a className="button button-primary" href="/api/monitor/auth/oidc/start">登录 MonitorBot</a>}
          {authOptions?.fixtureLoginEnabled && <button className="button button-primary" disabled={loggingIn || !fixtureIdentity} onClick={() => {
            setLoggingIn(true);
            setLoginError(null);
            void monitorApi.fixtureLogin(fixtureIdentity).then(() => refresh()).catch((error) => setLoginError(errorText(error))).finally(() => setLoggingIn(false));
          }}>{loggingIn ? "进入中…" : "进入本地演示"}</button>}

        </section>
      </main>
    );
  }

  if (!actor) return <LoadState state="error" error="暂时无法连接工作区" onRetry={()=>location.reload()} />;

  async function perform(
    id: string,
    action: () => Promise<unknown>,
    success: string,
    afterRefresh?: (snapshot: Snapshot) => void,
    onConflict?: (reason: string) => void,
  ): Promise<boolean> {
    if (mutation.current) return false;
    mutation.current = true;
    const scope = sessionKey.current;
    const operationAddress = location.hash;
    setBusyId(id);
    setNotice(null);
    try {
      const result = await action();
      if (sessionKey.current !== scope) return false;
      const operationResult = result && typeof result === "object" && "operationId" in result
        ? result as Operation
        : null;
      if (operationResult) {
        setOperationView(operationAddress);
        setOperation(operationResult);
        setOperationReadError(null);
        setNotice(null);
      } else {
        setNotice({ kind: "success", text: success });
      }
      const snapshot = await refresh();
      if (sessionKey.current === scope) afterRefresh?.(snapshot);
      return true;
    } catch (error) {
      if (sessionKey.current !== scope) return false;
      if (error instanceof MonitorApiError && error.code === "WATCH_CHANGED") {
        if (onConflict) onConflict(error.message);
        else setNotice({kind:"error",text:error.message});
      } else {
        setNotice({ kind: "error", text: error instanceof MonitorApiError && error.status === 409
          ? "内容已更新，请核对后再操作。" : "操作未确认，请先查看当前状态。", detail: errorText(error) });
      }
      if (error instanceof MonitorApiError && [401, 403, 409].includes(error.status)) await refresh();
      return false;
    } finally {
      mutation.current = false;
      setBusyId(null);
    }
  }

  function citeEvent(event: MonitorEvent) {
    if (mutation.current || !canChat) return;
    setSelectedEventId(null);
    // Persist before navigating. The main chat may still be loading when the
    // owner refreshes, before ChatWorkspace can consume the in-memory quote.
    if (actorScope) {
      const key=actorScope+"input:main";
      if (saveDraft(key+":event",event.id)) {
        saveDraft(key+":reply");
        saveDraft(key+":pending");
      }
    }
    setCitation({id:event.id,title:event.title});
    navigate("chat");
  }

  function viewed(event: MonitorEvent) {
    // A refresh may have read the list just before the viewing receipt
    // committed. It must not resurrect an unread dot for that same version.
    if (sessionKey.current!==actorScope) return;
    setReadChecks(previous=>{
      if ((previous.get(event.id) ?? 0)>=event.version) return previous;
      const next=new Map(previous);
      next.set(event.id,event.version);
      if (next.size>200) next.delete(next.keys().next().value!);
      return next;
    });
  }

  function openEventDetails(id: string) {
    setIncoming(undefined);
    setSelectedEventId(id);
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
    if (leaving || mutation.current) return;
    setLeaving(true);
    try {
      ++revision.current;
      await monitorApi.logout();
      ++revision.current;
      clearSession();
      history.replaceState(null,"",location.pathname);
      setDestination("chat");
      setData({ ...emptySnapshot(), session: { state: "error", status:401, error: "已退出登录。" } });
    } catch (error) {
      setNotice({ kind: "error", text: "未能确认是否已退出，请检查当前账号。", detail: errorText(error) });
      await refresh();
    } finally { setLeaving(false); setRefreshing(false); }
  }

  function clearSession() {
      setReadChecks(new Map());
      sessionKey.current = "";
      if (currentActor.current) clearDrafts(currentActor.current);
      currentActor.current = undefined;
      setEditor(undefined);
      setLinkedChat(undefined); setCitation(undefined); setRequestSearch("");setListStatus("");
      setPrefill(undefined); setFileTarget(undefined); setFound({sessions:[],bots:[],tasks:[]});
      setOverlay(undefined); setStatusFilter(""); setReviewQuery(""); setFocusConfig("");
      setFailedOnly(false);
      setPanelTarget(undefined);
      setReviewTarget(undefined);
      setReviewComments({});
      setReviewErrors({});
      setReviewReuseReasons({});
      setReviewReuseCollectors({});
      resetCapabilityFilters();
      setRollbackTargets({});
      setRulePreviews({});
      setNotice(null);
      setOperation(null);
      setOperationReadError(null);
      setSelectedEventId(null);
  }


  const target = view==="requests" ? requestTarget() : undefined;
  const selected = target && target===data.focusedRequest?.id ? data.focusedRequest.detail : undefined;
  const focused = selected?.state==="ready" ? selected.value : undefined;
  const requestList = data.requests.state === "ready" ? data.requests.value : [];
  const gapList = data.gaps.state === "ready" ? data.gaps.value : [];
  const eventList = data.events.state === "ready" ? data.events.value.map(event=>
    !event.viewed && readChecks.get(event.id)===event.version ? {...event,viewed:true} : event) : [];
  const noticeList = data.notifications.state === "ready" ? data.notifications.value : [];
  const schedules = data.schedules.state==="ready" ? data.schedules.value : [];
  const allConfigurations = reviewItemsFromSnapshot(data);
  const canManagePairs = isAdmin && (actor.authMode==="fixture" || (data.session.state==="ready" && data.session.value.localSamples===true));
  const readOnlyPairs = canManagePairs ? [] : allConfigurations.filter(item => item.connectionManaged);
  const standalone = allConfigurations.filter(item => !item.connectionManaged);
  const watches = standalone.flatMap(({id, watch, gaps, moreGaps}) =>
    watch ? [{id, watch, gaps, moreGaps}] : []);
  const grouped = new Set(watches.flatMap(({id, watch}) => [id, watch.collectorId]));
  const reviewItems = standalone.filter(item => !grouped.has(item.id));
  const activeEvents = eventList.filter(activeEvent);
  const deliveryProblems = noticeList.filter(n=>["FAILED","UNKNOWN"].includes(n.status));
  const openGaps = gapList.filter(unresolved);
  const configured = new Set(allConfigurations.flatMap(item => reviewAssociation(item, []).requestIds));
  const watchByRequest = new Map(standalone.flatMap(item=>item.watch
    ? reviewAssociation(item,[]).requestIds.map(id=>[id,{item, state:watchState(item.watch!,item.gaps)}] as const) : []));
  const pendingMonitors = requestList.filter(r => !configured.has(r.id) && ["GAPS","RECEIVED","TRIALING"].includes(r.status));
  const visiblePending = pendingMonitors.filter(r => !focusConfig && (!statusFilter || statusFilter === "未启用")
    && [r.title, r.id, r.scope, r.objectType].join(" ").toLowerCase().includes(reviewQuery.trim().toLowerCase()));
  function sourceApprovals(gaps: Gap[]) {
    if (!canChat || !gaps.length || chatOpen || tasksOpen || settingsOpen) return null;
    return <SourceApprovals key={actorScope} ids={gaps.map(g=>g.id)} name={assistantName}
      reload={()=>void refresh()} notify={text=>setNotice({kind:"success", text})}/>;
  }
  const reload = () => { setNotice(null); void refresh(); };
  function draftInMain(text:string) {
    setPrefill(text);
    navigate("chat");
  }
  const addWatch = canChat && <button className="button button-primary add-watch" type="button"
    onClick={()=>draftInMain(WATCH_STARTER)}><Glyph name="plus"/>添加监控</button>;
  const listMatch=(...values:(string|undefined)[])=>values.join(" ").toLowerCase().includes(requestSearch.trim().toLowerCase());
  const searchNames:Partial<Record<View,string>>={reviews:"监控",requests:"需求",gaps:"问题",capabilities:"能力"};
  const searchName=target ? undefined : searchNames[view];
  const searching=showFilters || !!requestSearch || !!listStatus;
  const searchLabel=searching ? "清除"+searchName+"筛选" : "搜索与筛选"+searchName;
  function scrollListTop() {
    sheet.current?.scrollTo(0,0);
    if (window.matchMedia("(max-width:760px)").matches) window.scrollTo(0,0);
  }
  function listTools(name:string,hint:string,choices:Record<string,string>,buttons?:ReactNode) {
    if(!searching) return null;
    // Links from chat select an exact id, even when two requests have the same title.
    const selected = !requestSearch ? undefined
      : view==="requests" ? requestList.find(r=>r.id===requestSearch)
      : view==="gaps" ? gapList.find(g=>g.id===requestSearch) ?? requestList.find(r=>r.id===requestSearch)
      : undefined;
    return <div className="monitor-search" role="search" aria-label={"筛选"+name}
      onKeyDown={event=>{if(event.key==="Escape" && !event.nativeEvent.isComposing){event.preventDefault();closeMonitorSearch();}}}>
      <input autoFocus={showFilters} type="search" aria-label={"搜索"+name} placeholder={hint} value={selected?.title ?? requestSearch}
        onChange={e=>{setShowFilters(true);setRequestSearch(e.target.value);}}/>
      <select aria-label={name+"状态"} value={listStatus} onChange={e=>setListStatus(e.target.value)}>
        <option value="">全部状态</option>
        {Object.entries(choices).map(([key,text])=><option value={key} key={key}>{text}</option>)}
      </select>
      {buttons}
    </div>;
  }
  const listKey=JSON.stringify([requestSearch,listStatus]);
  function requestStatus(item:MonitorRequest) {
    const watch=watchByRequest.get(item.id);
    if(watch) return watch.state.title;
    if(item.status==="CLOSED") return "已关闭";
    if(item.trialStatus==="FAILED") return "试跑失败";
    return labelForStatus(item.trialStatus && ["SUBMIT_UNKNOWN","WAITING_APPROVAL","DONE"].includes(item.trialStatus)
      ? item.trialStatus : item.status);
  }
  function recheck(gap:Gap) {
    if (!canOperate || gap.status!=="OPEN") return null;
    return <button className="button button-secondary" disabled={busyId!==null}
      title="只检查现有条件，不会授权或开启监控"
      onClick={()=>void perform(gap.id,()=>monitorApi.recheckGap(gap.id,crypto.randomUUID(),gap.version),"复检任务已提交")}>
      {busyId===gap.id ? "提交中…" : "复检"}
    </button>;
  }
  function renderRequests(resource: Load<MonitorRequest[]>) {
    if (resource.state !== "ready") return <LoadState state={resource.state} error={resource.state === "error" ? resource.error : undefined} onRetry={() => void refresh()} />;
    if (!resource.value.length && (requestSearch.trim()||listStatus)) return <EmptyState title="没有匹配的需求" detail="请更换搜索词。" />;
    if (resource.value.length === 0) return <EmptyState icon="tasks" title="还没有监控需求" detail={canChat ? "告诉助手要关注什么、何时提醒你。发送前可以修改。" : "登记后的监控需求会显示在这里。"}>{addWatch}</EmptyState>;
    return (
      <Records items={resource.value} key={listKey} hideSingle showPage onPageChange={scrollListTop}>{items=><div className="monitor-rows">
        {items.map(item => {
          const watch = watchByRequest.get(item.id);
          const status=requestStatus(item);
          const related=(focused?.gaps ?? gapList).filter(g=>g.requestIds.includes(item.id));
          const blockers=related.filter(unresolved);
          const rejected=!blockers.length && related.some(g=>g.status==="REJECTED");
          return <article className="monitor-row request-row" key={item.id}>
            <header><h3>{item.title}</h3>
              {watch ? <span className="watch-state" data-state={watch.state.tone}>{status}</span> :
                <StatusPill status={item.status==="CLOSED" ? item.status : item.trialStatus ?? item.status}>{status}</StatusPill>}
            </header>
            <p>{watch ? "GitHub · "+branchName(watch.item.watch?.branch)+" · " : focused ? "登记于 " : display(item.objectType)+" · "}{formatDate(item.createdAt)}
              {item.timeWindow?.from && item.timeWindow.to && <> · {formatDate(item.timeWindow.from)} 至 {formatDate(item.timeWindow.to)}</>}</p>
            {focused && blockers.map(g=><div className="request-condition" key={g.id}>
              {g.status==="RECHECKING" ? <span role="status">正在复检数据来源…</span> : <>
                <span>{g.summary ?? g.reason}</span>
                {blockers.length>1 && recheck(g)}
              </>}
              {g.recheck && <small>上次复检{g.recheck.passed ? "通过" : "未通过"} · {formatDate(g.recheck.at)}</small>}
            </div>)}
            {rejected && item.status==="GAPS" && <p>已拒绝接入数据源，监控未启用。</p>}
            {focused && sourceApprovals(blockers)}
            <div className="monitor-actions">
              {watch && <button className="text-button" onClick={()=>focusReview(watch.item)}>查看监控</button>}
              {!focused && (blockers.length>0 || item.status==="GAPS") &&
                <button className="text-button" onClick={()=>openRequest(item.id)}>查看监控详情</button>}
              {focused && canOperate && canChat && blockers.some(g=>g.status==="OPEN") &&
                <a className="text-link" href={mineHash("sources")}>查看数据来源</a>}
              <RequestConversationPanel
                request={item}
                loaded={focused}
                generation={generation}
                canSubmit={canOperate && item.status === "GAPS"}
                busy={busyId === "clarification-" + item.id}
                onSubmit={(answer) => perform(
                  "clarification-" + item.id,
                  () => monitorApi.clarifyRequest(item.id, crypto.randomUUID(), answer),
                  "补充答复已提交",
                )}
              />
              {focused && blockers.length===1 && recheck(blockers[0]!)}
              {!watch && (!focused || !blockers.length) && canOperate && item.status!=="CLOSED" && (item.status!=="TRIALING" || item.trialStatus==="FAILED") &&
                <button className="button button-secondary" disabled={busyId!==null}
                  onClick={()=>void perform(item.id,()=>monitorApi.runTrial(item.id,crypto.randomUUID()),"试跑请求已提交")}>
                  {busyId===item.id ? "提交中…" : item.trialStatus==="FAILED" ? "重新试跑" : "发起试跑"}
                </button>}
            </div>
            {focused && related.length>0 && <SourceDetails label="检查记录">
              {related.map(g=><div key={g.id}>
                <strong>{gapLabels[g.status]} · {g.title}</strong>
                <p>{g.reason}</p>
                {g.status==="OPEN" && g.recommendation && <p>{g.recommendation}</p>}
                {g.requestIds.length>1 && <small>同一项检查关联了 {g.requestIds.length} 条监控需求。</small>}
              </div>)}
            </SourceDetails>}
          </article>;
        })}
      </div>}</Records>
    );
  }

  function renderGapList(resource: Load<Gap[]>) {
    if (resource.state !== "ready") return <LoadState state={resource.state} error={resource.state === "error" ? resource.error : undefined} onRetry={() => void refresh()} />;
    const titles=new Map(requestList.map(r=>[r.id,r.title]));
    const visible=resource.value.filter(g=>(!listStatus || listStatus===g.status) &&
      listMatch(g.id,g.title,g.reason,g.impact,g.recommendation,...g.requestIds,...g.requestIds.map(id=>titles.get(id)??"")))
      .sort((a,b)=>Number(unresolved(b))-Number(unresolved(a)));
    if(!visible.length && (requestSearch || listStatus)) return <EmptyState title="没有匹配的问题" detail="请更换筛选条件。" />;
    if(!visible.length) return <EmptyState icon="reviews" title="暂无问题" detail="监控缺少数据或权限时，可以在这里查看原因。"/>;
    return <Records items={visible} key={listKey} hideSingle showPage onPageChange={scrollListTop}>{items=><>
      {sourceApprovals(items.filter(unresolved))}
      <div className="monitor-rows">{items.map(gap=>{
        const watch = gap.status==="RESOLVED" && gap.requestIds.length===1 ? watchByRequest.get(gap.requestIds[0]!) : undefined;
        return <article className="monitor-row gap-row" key={gap.id}>
          <header><h3>{watch?.item.watch ? "GitHub · "+watch.item.watch.repo : gap.title}</h3>
            <StatusPill status={gap.status==="RECHECKING"?"TRIALING":gap.status}>{gapLabels[gap.status]}</StatusPill>
          </header>
          {gap.status==="OPEN" && <>
            {gap.reason!==gap.title && <p>{gap.reason}</p>}
            {gap.impact && gap.impact!==gap.reason && <p>影响 · {gap.impact}</p>}
            {gap.recommendation && <p>建议 · {gap.recommendation}</p>}
          </>}
          {gap.status==="RECHECKING" && <p role="status">正在检查数据来源是否可用…</p>}
          {watch && <p>数据来源已接入 · 监控{watch.state.title==="已暂停" ? "已暂停" : "状态为「"+watch.state.title+"」"}</p>}
          {gap.recheck && <p>{gap.recheck.passed ? "复检通过" : "复检未通过"} · {formatDate(gap.recheck.at,true)}</p>}
          <div className="monitor-actions">
            {watch && <button className="text-button" onClick={()=>focusReview(watch.item)}>查看监控</button>}
            {canOperate && gap.status==="OPEN" && <>
              {recheck(gap)}
              {canChat && <a className="text-link" href={mineHash("sources")}>查看数据来源</a>}
            </>}
            {gap.requestIds.length===1 ? <button className="text-button" onClick={()=>openRequest(gap.requestIds[0]!)}>查看需求</button>
              : gap.requestIds.length>1 && <details className="gap-requests">
                <summary>查看 {gap.requestIds.length} 条需求</summary>
                {gap.requestIds.map((id,i)=><button key={id} className="text-link" onClick={()=>openRequest(id)}>
                  {titles.get(id) ?? "需求 "+(i+1)}</button>)}
              </details>}
            {!unresolved(gap) && (gap.reason || watch) && <SourceDetails label="原始原因">{watch && <p>{gap.title}</p>}<p>{gap.reason}</p></SourceDetails>}
          </div>
        </article>;
      })}</div>
    </>}</Records>;
  }

  function renderCapabilityList(resource: Load<Capability[]>) {
    if (resource.state !== "ready") return <LoadState state={resource.state} error={resource.state === "error" ? resource.error : undefined} onRetry={() => void refresh()} />;
    const visible=resource.value.filter(c=>(!listStatus || c.status===listStatus) &&
      listMatch(c.name,c.id,c.domain,c.objectType,c.scope,c.sourceType,display(c.sourceType),
        display(c.objectType),display(c.domain),c.delivery?.label,...c.tags,...c.tags.map(display)));
    if (!visible.length) {
      const hasFilters = requestSearch || listStatus || Object.values(filters.current).some(Boolean);
      return <EmptyState title={hasFilters ? "没有匹配的能力" : "能力目录为空"} detail={hasFilters ? "请调整筛选条件。" : "可用的数据接口和工具会显示在这里。"} />;
    }
    return (
      <Records items={visible} key={listKey+JSON.stringify(filters.current)} hideSingle showPage onPageChange={scrollListTop}>
        {items=><div className="monitor-rows">{items.map(item=>
          <article className="monitor-row capability-row" key={item.id}>
            <header><h3>{item.name}</h3><StatusPill status={item.status}/></header>
            <p>{[...new Set([display(item.sourceType),display(item.objectType),
              item.scope && !item.name.includes(item.scope) ? item.scope : ""].filter(Boolean))].join(" · ")}</p>
            <SourceDetails label={item.skillRef ? "技能详情" : "接入详情"} openLabel="收起详情">
              <dl>
                {item.scope && <><dt>授权范围</dt><dd>{item.scope}</dd></>}
                <dt>业务域</dt><dd>{display(item.domain) || "未知"}</dd>
                {item.domain!=="monitorbot-synthetic" && item.tags.some(t=>display(t)!==display(item.domain)) && <><dt>标签</dt><dd>{item.tags.map(display).join(" · ")}</dd></>}
                {["DATA_SOURCE","API"].includes(item.sourceType) && <><dt>接入方式</dt><dd><SourceDeliveryCell delivery={item.delivery}/></dd></>}
                <dt>更新时效</dt><dd>{item.freshnessSeconds==null ? "未知" : item.freshnessSeconds%60===0 ? item.freshnessSeconds/60+" 分钟" : item.freshnessSeconds+" 秒"}</dd>
                {item.skillRef && <><dt>技能</dt><dd>{display(item.skillRef)}{item.version ? " · v"+item.version : ""}</dd></>}
              </dl>
            </SourceDetails>
          </article>
        )}</div>}
      </Records>
    );
  }

  function matchesConfig(item:ReviewItem) {
    if(focusConfig && focusConfig!==item.id)return false;
    const status=reviewItemStatus(item);
    if(statusFilter && !(statusFilter==="运行中" && !!item.runningVersion && item.status!=="PAUSED")
      && !(statusFilter==="待审核" && ["DRAFT","PENDING_REVIEW"].includes(status))
      && !(statusFilter==="待启用" && status==="APPROVED" && item.runningVersion!==item.currentVersion)
      && labelForStatus(item.status)!==statusFilter && labelForStatus(status)!==statusFilter)return false;
    return [item.id,item.name,reviewObjectType(item),configCondition(item),labelForStatus(status)].join(" ").toLowerCase().includes(reviewQuery.toLowerCase().trim());
  }
  function renderReviewList(visibleItems:ReviewItem[],visibleWatches:typeof watches) {
    const versionEditor = (item:ReviewItem) => <ConfigurationVersionEditor
      key={reviewItemKey(item)} kind={item.kind} item={item} canEdit={canOperate} busy={busyId === item.id}
      onSave={(draft: ConfigurationVersionDraft) => perform(item.id,
        () => monitorApi.createConfigurationVersion(item.kind, item, draft), "新版本已保存，等待独立审核")} />;
    return (
      <>
        {visibleWatches.map(({id,watch,gaps,moreGaps}) => <GithubWatchCard key={id} watch={watch} canManage={isAdmin} history={{gaps,moreGaps}} disabled={busyId !== null || refreshing}
          onSwitch={(branch,report)=>perform(id,()=>monitorApi.switchBranch(id,watch.revision,branch),
            "已切换到 "+branchName(branch)+"，已安排首次检查。",undefined,report)}
          onAction={action=>void perform(id,()=>monitorApi.watchAction(id,watch.revision,action),watchReceipt[action],
            ()=>{if(action==="remove" && (focusConfig===id || focusConfig===watch.collectorId)) clearMonitorFocus();})}
          versions={()=>standalone.filter(item=>item.id===id || item.id===watch.collectorId).map(item=><div key={item.id}>
            <strong>{item.kind==="rules" ? "提醒条件" : "采集方式"} · v{item.currentVersion} · {labelForStatus(reviewItemStatus(item))}</strong>
            {versionEditor(item)}
          </div>)} />)}
        {visibleItems.length > 0 && <div className="review-grid">
        <div className="config-head" aria-hidden="true"><span>监控 / 范围</span><span>触发条件</span><span>采集方式</span><span>状态</span><span>操作</span></div>
        {visibleItems.map((item) => {
          const version = currentReviewVersion(item);
          const reviewKey = reviewItemKey(item);
          const commentKey = actor ? draftKey(actor) + "review:" + reviewKey : "";
          const commentDraft = actor && canReview ? reviewComments[commentKey] ?? readDraft(commentKey) : "";
          const association = reviewAssociation(item, standalone);
          const reuseCandidates = reusableCollectorCandidates(item, standalone);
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
          const reviewDisabled = !canReview || busyId !== null || !waiting;
          const dedicated = Boolean(item.connectionManaged);
          const canActivate = !dedicated && item.approvedVersion === item.currentVersion
            && reviewStatus === "APPROVED" && (item.status !== "ACTIVE" || item.runningVersion !== item.currentVersion);
          const githubPeer = version?.definition?.origin === "github-head" && !version.reuse ? association.peer : undefined;
          const needsCollector = githubPeer?.kind === "collectors" && githubPeer.status !== "ACTIVE";
          const canResumeApproved = !dedicated && item.approvedVersion != null
            && item.approvedVersion !== item.currentVersion && item.status !== "ACTIVE";
          const rollbackVersions = item.versions
            .filter((candidate) => candidate.status === "APPROVED" && candidate.version !== item.runningVersion && !dedicated
              && (!(canActivate || canResumeApproved) || candidate.version !== item.approvedVersion))
            .sort((left, right) => right.version - left.version);
          const selectedRollbackVersion = rollbackVersions.some(v=>String(v.version)===rollbackTargets[reviewKey])
            ? rollbackTargets[reviewKey]! : String(rollbackVersions[0]?.version ?? "");
          const kindLabel = item.kind === "rules" ? "监控规则" : "数据采集器";
          const submitReview = (decision: "approve" | "reject") => {
            if (reviewDisabled) return;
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
              () => {
                saveDraft(commentKey);
                saveDraft(selectionKey);
                saveDraft(reasonKey);
                setReviewComments((current) => ({ ...current, [commentKey]: "" }));
              });
          };
          return (
            // Keep the disclosure open across saves. Inputs and decisions still belong to one version.
            <details className="config-record" key={item.kind+":"+item.id} open={focusConfig===item.id} data-waiting={waiting || undefined}>
              {/* Design (library): 监控 / 范围 · 触发条件 · 采集方式 · 状态 · 操作, one row per configuration. */}
              <summary><span className="config-name"><strong>{reviewName(item)}</strong><small>{boundCapability?.scope || display(reviewObjectType(item))}</small></span>
                <span className="config-condition" data-label="触发条件">{configCondition(item)}<small>v{item.currentVersion}{waiting ? " · 新版本" : ""}</small></span>
                <span className="config-cadence" data-label="采集方式">{configCadence(item.kind === "collectors" ? item : association.peer)}</span>
                <span className="config-state" data-label="状态"><StatusPill status={item.status === "ACTIVE" ? "ACTIVE" : reviewStatus}/></span><span className="config-toggle"/></summary>
            <article className="review-card" key={reviewKey}>
              <div className="review-topline"><span className="eyebrow">{kindLabel}</span><StatusPill status={reviewStatus} /></div>
              <h3>{reviewName(item)}</h3>
              {item.gaps?.length ? <details><summary>检查记录</summary><ReadGaps history={item} /></details> : null}
              <div className="review-version"><span>审核对象 · {display(reviewObjectType(item))}</span><strong>v{item.currentVersion}</strong></div>
              {version?.reuse && <ReuseEvidence version={version} collectors={standalone}
                running={item.runningVersion} active={item.status === "ACTIVE"} />}
              {association.requestIds.length > 0 && (
                <div className="review-association">
                  <span>试跑需求 · {association.requestIds.map(id=>requestList.find(r=>r.id===id)?.title ?? id.slice(0,8)).join("、")}</span>
                  {version?.reuse ? <span>采集方式已复用，无需为此规则启用其他采集器。</span> : association.peer
                    ? <span>关联{association.peer.kind === "rules" ? "规则" : "采集方式"}：{reviewName(association.peer)} · v{association.peer.currentVersion}</span>
                    : <span>{association.ambiguous ? "存在多个候选配置，无法唯一关联" : "未找到同需求、同能力和同对象的对应配置"}</span>}
                </div>
              )}
              {item.approvedVersion != null && <p className="review-running-version">已批准 v{item.approvedVersion} · {item.runningVersion == null ? "尚未启用" : (item.status === "ACTIVE" ? "运行版本" : "暂停版本") + " v" + item.runningVersion}</p>}

              {item.kind === "rules" && version?.skillSnapshot && (
                <SourceDetails className="skill-guidance-review" label={`审核 Skill 指引 v${version.skillSnapshot.capabilityVersion}`}>
                  <p>引用：<code>{display(version.skillSnapshot.skillRef)}</code> · SHA-256：<code>{version.skillSnapshot.contentSha256.slice(0, 16)}</code></p>
                  <pre>{version.skillSnapshot.content}</pre>
                </SourceDetails>
              )}
              {isAdmin && item.kind === "rules" && (
                <section className="rule-preview" aria-label="规则命中和潜在告警预览">
                  <div className="rule-preview-header">
                    <p>用近 24 小时数据试算，不发送通知。</p>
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
                          <span>判不了 <strong>{preview.counts.UNKNOWN}</strong></span>
                          <span>潜在告警 <strong>{preview.potentialAlertCount}{preview.truncated ? "+" : ""}</strong></span>
                        </div>
                        <p>版本 v{preview.ruleVersion} · 样本 {preview.sampledSourceEvents}/{preview.totalSourceEvents} · 近 {preview.windowHours} 小时
                          {preview.truncated ? "；只试算最近 500 条，命中数为下界" : ""}。潜在告警数未扣除后续去重或静默。</p>
                        {preview.samples.length > 0 && (
                          <SourceDetails label="查看最多 25 条样本结果">
                            <ul>{preview.samples.map((sample) => (
                              <li key={sample.sourceEventId}>
                                <StatusPill status={sample.outcome} />
                                <span>采集 {formatDate(sample.receivedAt)} · 能力 v{sample.capabilityVersion ?? "未知"} · 规则 v{sample.ruleVersion}</span>
                              </li>
                            ))}</ul>
                          </SourceDetails>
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
                        <SourceDetails label="核对采集器编号"><code>{selectedReuseCollector.id}</code></SourceDetails>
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
              {canReview && waiting && (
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
                {canReview && waiting && (
                  <div className="button-group">
                    <button className="button button-quiet" disabled={reviewDisabled}
                      onClick={() => submitReview("reject")}>退回</button>
                    <button className="button button-primary" disabled={reviewDisabled || staleSelection}
                      onClick={() => submitReview("approve")}>批准版本</button>
                  </div>
                )}
                {isAdmin && canActivate && needsCollector && (
                  <button className="button button-secondary" disabled={busyId !== null}
                    onClick={() => { setReviewQuery(""); setStatusFilter(""); setFocusConfig(githubPeer.id); }}>
                    {githubPeer.approvedVersion ? "先去启用采集器" : "先去审核采集器"}
                  </button>
                )}
                {isAdmin && canActivate && !needsCollector && (
                  <button className="button button-secondary" disabled={!isAdmin || busyId === item.id}
                    title={!isAdmin ? "启用配置仅对管理员开放；规则还要求数据能力与采集器已启用" : undefined}
                    onClick={() => void perform(item.id, () => monitorApi.configurationAction(item.kind, item, "activate"),
                      version?.reuse ? "首批验证通过，规则已启用" : "启用请求已提交", snapshot => {
                        if (githubPeer?.kind !== "rules" || githubPeer.runningVersion || !githubPeer.approvedVersion) return;
                        if (reviewItemsFromSnapshot(snapshot).some(c=>c.id===item.id && c.status==="ACTIVE")) {
                          setReviewQuery(""); setStatusFilter(""); setFocusConfig(githubPeer.id);
                          setNotice({kind:"success", text:"采集器已启用。还需启用提醒规则，提交变化时才会通知你。"});
                        }
                      })}>
                    {version?.reuse ? (version.verification?.status === "FAILED" ? "重新验证并启用" : "验证并启用") : "启用"}
                  </button>
                )}
                {isAdmin && canResumeApproved && (
                  <button className="button button-secondary" disabled={!isAdmin || busyId === item.id}
                    title={!isAdmin ? "启用配置仅对管理员开放" : "重新启用当前已批准的运行版本"}
                    onClick={() => void perform(item.id, () => monitorApi.configurationAction(item.kind, item, "rollback", item.approvedVersion!), "启用已批准运行版本请求已提交")}>
                    启用已批准版本 v{item.approvedVersion}
                  </button>
                )}
                {isAdmin && !dedicated && item.status === "ACTIVE" && (
                  <button className="button button-quiet" disabled={!isAdmin || busyId === item.id}
                    title={!isAdmin ? "暂停配置仅对管理员开放" : undefined}
                    onClick={() => void perform(item.id, () => monitorApi.configurationAction(item.kind, item, "pause"), "暂停请求已提交")}>暂停</button>
                )}
                {item.status !== reviewStatus && <StatusPill status={item.status} />}
              </div>
              {isAdmin && rollbackVersions.length > 0 && (
                <div className="review-action-row">
                  <label htmlFor={"rollback-version-" + item.id}>选择已批准版本</label>
                  <select id={"rollback-version-" + item.id} className="rollback-select"
                    value={selectedRollbackVersion}
                    disabled={!isAdmin || busyId === item.id}
                    onChange={(event) => setRollbackTargets((current) => ({ ...current, [reviewKey]: event.target.value }))}>
                    {rollbackVersions.map((candidate) => <option key={candidate.version} value={candidate.version}>v{candidate.version}</option>)}
                  </select>
                  <button className="button button-secondary" disabled={!isAdmin || busyId === item.id || !selectedRollbackVersion}
                    title={!isAdmin ? "版本回滚仅对管理员开放" : "切换到所选已批准版本并启用"}
                    onClick={() => void perform(item.id, () => monitorApi.configurationAction(item.kind, item, "rollback", Number(selectedRollbackVersion)), "回滚并启用请求已提交")}>回滚并启用</button>
                </div>
              )}
              {canOperate && !dedicated && versionEditor(item)}
            </article>
            </details>
          );
        })}
        </div>}
      </>
    );
  }

  function renderNotifications() {
    const resource = data.notifications;
    if (resource.state !== "ready") return <LoadState state={resource.state} error={resource.state === "error" ? resource.error : undefined} onRetry={reload} />;
    const selected = failedOnly ? deliveryProblems : noticeList;
    return <section className="panel">
      <div className="list-filters" role="group" aria-label="送达情况">
        <button aria-pressed={!failedOnly} onClick={()=>setFailedOnly(false)}>全部 <span>{noticeList.length}</span></button>
        <button aria-pressed={failedOnly} onClick={()=>setFailedOnly(true)}>送达异常 <span>{deliveryProblems.length}</span></button>
        {canChat && <a className="text-link receipt-settings" href={mineHash("sources")}>查看通知渠道</a>}
      </div>
      {selected.length===0 && <EmptyState icon="health" title={failedOnly?"没有送达异常":"暂无通知"} detail={failedOnly?"已受理的通知可在全部记录中查看。":"通知发出后，可在这里核对发送结果。"}/>}
      <Records items={selected} key={String(failedOnly)}>{items=><div className="record-table receipts-table">
        {!!items.length && <div className="record-head"><span>异常</span><span>通知</span><span>通道</span><span>时间</span><span>状态</span><span>操作</span></div>}
        {items.map(item=><article key={item.id} className="record-entry">
          <div><strong>{item.title}</strong>
            {item.reason && !item.title.includes(item.reason) && <small>{item.reason}</small>}
            {item.objectRef && !item.title.includes(item.objectRef) && !/^[a-f0-9-]{32,}$/i.test(item.objectRef) && <small>{item.objectRef}</small>}
          </div>
          {/* Design (notifications 通知): what kind of notice it was (076). */}
          <span>{item.kind ? NOTICE_KIND[item.kind] : "异常提醒"}</span>
          {/* Design (notifications 通道): 「站内 · 我」, not the raw channel name. */}
          <span>{!item.channel ? "未记录" : /^(in[-_]app|站内通知)$/i.test(item.channel) ? (actor?.authMode === "local" ? "站内 · 我" : "站内") : item.channel === "feishu" ? "飞书" : item.channel}</span>
          <div>{formatDate(item.createdAt).slice(0,10)===formatDate(new Date().toISOString()).slice(0,10) ? formatDate(item.createdAt).slice(-5) : formatDate(item.createdAt)}
            {item.evidenceAt && formatDate(item.evidenceAt)!==formatDate(item.createdAt) && <small>证据时间 {formatDate(item.evidenceAt)}</small>}
          </div>
          <div><StatusPill status={item.status}>{deliveryLabel(item.status)}</StatusPill>
            {item.reminder && <small>本机提醒 · {REMINDER_STATE_LABEL[item.reminder.state]}{item.reminder.task?.receipt ? " · 原任务 " + item.reminder.task.receipt : ""}</small>}</div>
          {item.detailsAvailable && <button className="text-button" onClick={()=>openEventDetails(item.eventId)}>查看异常</button>}
        </article>)}
      </div>}</Records>
    </section>;
  }

  function renderOverview() {
    const tiles = [
      {name:"运行中规则",value:data.rules.state==="ready"?data.rules.value.filter(r=>r.status==="ACTIVE").length:null,go:()=>navigate("reviews")},
      {name:"未关闭异常",value:data.events.state==="ready"?activeEvents.length:null,go:()=>{navigate("events");}},
      {name:"待补充需求",value:data.requests.state==="ready"?requestList.filter(r=>r.status==="GAPS").length:null,go:()=>navigate("requests")},
      {name:"送达异常",value:data.notifications.state==="ready"?deliveryProblems.length:null,go:()=>{setFailedOnly(true);navigate("notifications");}},
    ];
    return <>
      <div className="overview-stats">
        {tiles.map(tile=><button key={tile.name} onClick={tile.go}><span>{tile.name}</span>
          <strong>{tile.value ?? "—"}</strong></button>)}
      </div>
      <div className="overview-columns">
        <Panel title="最近异常" action={<button className="text-button" onClick={()=>{navigate("events");}}>查看全部</button>}>
          {data.events.state !== "ready" ? <LoadState state={data.events.state} onRetry={reload}/> :
            !eventList.length ? <EmptyState title="暂无异常" detail="" /> :
            eventList.slice(0,5).map(event=><button className="mini-alert" key={event.id} onClick={()=>openEventDetails(event.id)}>
              <span><strong>{event.title}</strong><small>{formatDate(event.observedAt)}</small></span>
              <StatusPill status={activeEvent(event)?event.verdict:event.status}>{event.repository && activeEvent(event) && event.verdict==="RISK" ? "提交变化" : undefined}</StatusPill>
            </button>)}
        </Panel>
        {data.health.state==="ready" ? <HealthBrief health={data.health.value} revision={generation} onOpen={()=>navigate("health")} />
          : <LoadState state={data.health.state} error="健康数据不可用" onRetry={reload}/>}
      </div>
    </>;
  }

  function relatedMonitor(event:MonitorEvent) {
    const item=allConfigurations.find(r=>r.kind==="rules" && r.id===event.ruleId);
    if (!item) return null;
    return <button type="button" className="text-button" onClick={()=>{
      setSelectedEventId(null);
      focusReview(item);
    }}>查看监控</button>;
  }
  const eventRows: Entry[] = eventList.map(e=>({
    id:e.id,title:e.title,compactTitle:e.repository ?? queueTitle(e.title),
    detail:(e.objectType==="collector" && e.status==="RESOLVED" ? "已解决 · " : e.repository && e.verdict==="RISK" ?  "提交有变化 · " : "")+(e.viewed?"已查看":"未查看"), unread:!e.viewed,
    time:formatDate(e.observedAt).slice(0,10)===formatDate(new Date().toISOString()).slice(0,10) ? formatDate(e.observedAt).slice(-5) : formatDate(e.observedAt).slice(5,10),kind:!activeEvent(e)?"已结束":e.verdict==="UNKNOWN"?"判不了":e.repository?"提交变化":"风险",
    target:()=>openEventDetails(e.id),
  }));
  function focusReview(r:ReviewItem) {
    navigate("reviews",r.connectionManaged ? {kind:r.kind,id:r.id,version:r.currentVersion,name:r.name} : undefined);
    setFocusConfig(r.id);
    history.replaceState(null, "", "#" + paths.reviews + "/" + r.id);
  }
  const configRows:Entry[]=allConfigurations.filter(r=>!grouped.has(r.id) || r.watch).map(r=>({
    id:r.id,title:r.watch ? "GitHub · "+r.watch.repo+" "+branchName(r.watch.branch) : r.name,kind:r.watch?"监控":"审核",detail:r.watch ? watchState(r.watch,r.gaps).title : (r.kind==="rules"?"提醒规则":"采集方式")+" · v"+r.currentVersion+" · "+labelForStatus(reviewItemStatus(r)),
    target:()=>focusReview(r),
  }));
  const eventProblem=data.events.state!=="ready" && <LoadState state={data.events.state} onRetry={reload}/>;
  const unreadRows=eventRows.filter(row=>row.unread);
  const refreshButton=<button className="refresh-button" disabled={refreshing || busyId!==null} onClick={reload} aria-label="刷新数据" title="刷新数据">
    <Glyph name="refresh"/>
  </button>;
  const newItem = (type:NonNullable<typeof editor>) => { setNotice(null); setEditor(type); };
  const operationBanner=operation && operationView===location.hash && <div className="operation-banner" role="status">
        <strong>{operationReadError ? "进度读取失败" : "最近操作 · " + labelForStatus(operation.status)}</strong>
        <span>{operationReadError || operation.failureReason}</span>
        {operationReadError && <button className="text-button" onClick={()=>setRetryPoll(n=>n+1)}>重试</button>}
        {["DONE","FAILED","SUBMIT_UNKNOWN"].includes(operation.status) &&
          <button className="text-button" onClick={()=>setOperation(null)}>收起</button>}
      </div>;
  let pageContent: ReactNode;
  let pageActions: ReactNode;
  if (view === "overview") pageContent = renderOverview();
  else if (view==="requests" && target) {
    pageActions=<button className="text-button" onClick={()=>navigate("requests")}>全部需求</button>;
    pageContent=<>{operationBanner}
      {focused ? renderRequests({state:"ready",value:[focused.request]}) :
        <LoadState state={selected?.state==="error"?"error":"loading"} error={selected?.state==="error" ? selected.error : undefined} onRetry={reload}/>}
    </>;
  } else if (view === "requests") {
    pageActions=<button className="text-button" onClick={()=>navigate("gaps")}>按问题查看{openGaps.length>0 && " · "+openGaps.length}</button>;
    const requestStates=Object.fromEntries([...new Set([...requestList.map(requestStatus),listStatus])].filter(Boolean).map(label=>[label,label]));
    pageContent = <>
      {operationBanner}
      {listTools("需求","搜索需求、分支或范围", requestStates)}
      {renderRequests(data.requests.state==="ready" ? {state:"ready",value:requestList.filter(r=>{
        const watch=watchByRequest.get(r.id)?.item.watch;
        return (!listStatus || listStatus===requestStatus(r)) &&
          listMatch(r.id,r.title,r.objectType,display(r.objectType),r.scope,r.description,watch ? "GitHub "+watch.repo+" "+branchName(watch.branch) : "");
      })} : data.requests)}
    </>;
  } else if (view==="gaps") {
    pageActions=<button className="text-button" onClick={()=>navigate("requests")}>按需求查看</button>;
    pageContent=<>{operationBanner}{listTools("问题","搜索问题、原因或关联需求",gapLabels)}
      {renderGapList(data.gaps)}</>;
  } else if (view === "capabilities") {
    pageActions = <>
      {canManagePairs && <button className="button button-quiet" onClick={()=>newItem("sample")}>模拟采集</button>}
      {isAdmin && <button className="button button-primary" onClick={()=>newItem("capability")}><Glyph name="plus"/>登记能力</button>}
    </>;
    const advanced=<button className="button button-quiet" aria-expanded={filterVisible} onClick={()=>setFilterVisible(v=>!v)}>
      {filterVisible ? "收起筛选" : filteredCapabilities ? "已筛选" : "筛选条件"}
    </button>;
    const applyCapabilityFilters = (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const next = Object.fromEntries(
        Object.entries(capabilityFilterDraft).flatMap(([key, value]) => {
          const trimmed = value?.trim();
          return trimmed ? [[key, trimmed]] : [];
        }),
      ) as CapabilityFilters;
      filters.current = next;
      void refresh(next);
    };
    const clearCapabilityFilters = () => {
      setRequestSearch("");setListStatus("");
      setCapabilityFilterDraft({});
      filters.current = {};
      void refresh({});
    };
    pageContent = <>
        {listTools("能力","搜索能力、对象或标签",{AVAILABLE:"可用",LIMITED:"受限",UNAVAILABLE:"不可用"},advanced)}
        {filterVisible &&
          <form className="capability-filters" onSubmit={applyCapabilityFilters}
            onKeyDown={e=>{if(e.key==="Escape" && !e.nativeEvent.isComposing){e.preventDefault();closeMonitorSearch();}}}>
            <label className="capability-filter-field"><span>业务域</span><input value={capabilityFilterDraft.domain ?? ""} maxLength={200} onChange={(event) => setCapabilityFilterDraft((current) => ({ ...current, domain: event.target.value }))} /></label>
            <label className="capability-filter-field"><span>对象类型</span><input value={capabilityFilterDraft.objectType ?? ""} maxLength={120} onChange={(event) => setCapabilityFilterDraft((current) => ({ ...current, objectType: event.target.value }))} /></label>
            <label className="capability-filter-field"><span>标签</span><input value={capabilityFilterDraft.tag ?? ""} maxLength={80} onChange={(event) => setCapabilityFilterDraft((current) => ({ ...current, tag: event.target.value }))} /></label>
            <div className="capability-filter-actions">
              <button className="button button-primary" type="submit" disabled={refreshing}>筛选</button>
              <button className="button button-secondary" type="button" onClick={clearCapabilityFilters} disabled={refreshing}>清除</button>
            </div>
          </form>}
          {renderCapabilityList(filteredCapabilities ?? data.capabilities)}
        </>;
  } else if (view === "reviews") {
    const visibleWatches = watches.filter(({id, watch:w, gaps}) => {
      if (focusConfig && focusConfig !== id && focusConfig !== w.collectorId) return false;
      const state = watchState(w,gaps);
      const filters = [state.title];
      if (state.tone==="ok") filters.push("运行中");
      if (state.tone==="error") filters.push("采集异常");
      if (state.title==="首次检查中") filters.push("等待首次检查");
      if (!w.collecting && !w.paused && state.title!=="已退回") filters.push("未启用");
      if (state.title!=="已退回" && (w.rule==="PENDING" || w.collection==="PENDING")) filters.push("待审核");
      if (!w.active && !w.paused && w.rule==="APPROVED" && w.collection==="APPROVED") filters.push("待启用");
      return (!statusFilter || filters.includes(statusFilter)) &&
        ["GitHub",w.repo,id,w.collectorId,branchName(w.branch),cadence(w.seconds),"最新提交变化","有新提交时在应用内提醒",...filters]
          .join(" ").toLowerCase().includes(reviewQuery.trim().toLowerCase());
    });
    const visibleItems=reviewItems.filter(matchesConfig);
    const visibleReadOnly=readOnlyPairs.filter(matchesConfig);
    const nativeSchedules=routines.items.filter(r=>matchesRoutine(r,reviewQuery,statusFilter,focusConfig));
    const daily=schedules.filter(s=>matchesSchedule(s,reviewQuery,statusFilter,focusConfig));
    const configsFailed=data.rules.state==="error" || data.collectors.state==="error";
    const ready=!routines.loading && !routines.failed && data.requests.state==="ready" && data.schedules.state==="ready" &&
      data.rules.state==="ready" && data.collectors.state==="ready";

    // Filter first and page the visible entities together. A paired collector
    // and rule consume just one slot. Keep the complete data for associations.
    function library(connections?:ConnectionRows) {
      const ids=[
        ...visiblePending.map(r=>"pending:"+r.id),
        ...daily.map(s=>"daily:"+s.id),
        ...nativeSchedules.map(r=>"routine:"+r.id),
        ...visibleWatches.map(w=>"watch:"+w.id),
        ...visibleItems.map(reviewItemKey),
        ...visibleReadOnly.map(reviewItemKey),
        ...(connections?.ids ?? []),
      ];
      if (!ids.length && ready && (!connections || connections.ready)) {
        if (focusConfig || reviewQuery.trim() || statusFilter) return <p className="monitor-no-match" role="status">
          {focusConfig ? "这项监控已结束或不可见" : "没有匹配的监控"}</p>;
        return <EmptyState icon="reviews" title="还没有监控" detail={canChat ? "告诉助手要关注什么，或每天几点把结果发到对话。" : "监控开启后，可以查看检查结果。"}>{addWatch}</EmptyState>;
      }
      return <Records items={ids} key={JSON.stringify([actorScope,reviewQuery,statusFilter,focusConfig])}
        size={watchPageSize} pageSizes={[2,5,10,20]} onSizeChange={setWatchPageSize}
        showPage hideSingle={!!focusConfig || ids.length<2} onPageChange={scrollListTop}>{rows=>{
        const page=new Set(rows);
        const pending=visiblePending.filter(r=>page.has("pending:"+r.id));
        const readOnly=visibleReadOnly.filter(r=>page.has(reviewItemKey(r)));
        const tasks=daily.filter(s=>page.has("daily:"+s.id));
        const plans=nativeSchedules.filter(r=>page.has("routine:"+r.id));
        const repos=visibleWatches.filter(w=>page.has("watch:"+w.id));
        const configs=visibleItems.filter(item=>page.has(reviewItemKey(item)));
        return <>
        {pending.length>0 && <section className="panel">
          {pending.map(r=>{
            const gap = openGaps.find(g=>g.requestIds.includes(r.id)) ?? gapList.find(g=>g.status==="REJECTED" && g.requestIds.includes(r.id));
            return <article className="event-row" key={r.id}>
              <div className="record-main"><h3>{r.title}</h3>
                <div className="meta-line">{gap?.status==="RECHECKING" ? "复检中，尚未开始采集" :
                  gap?.status==="REJECTED" ? "已拒绝接入数据源" : gap?.summary ?? gap?.reason ?? labelForStatus(r.status)}</div>
              </div>
              <StatusPill status="GAPS">未启用</StatusPill>
              <button className="text-button" onClick={()=>openRequest(r.id)}>查看监控详情</button>
            </article>;
          })}
          {sourceApprovals(openGaps.filter(g=>pending.some(r=>g.requestIds.includes(r.id))))}
        </section>}
        {!!(tasks.length || plans.length || repos.length || configs.length) && <section className="panel">
          {tasks.map(s=><ScheduledMonitorCard key={s.id+":"+s.version} schedule={s} disabled={busyId!==null || refreshing}
            change={body=>perform(s.id,()=>taskApi.changeSchedule(s.id,body),
              body.action==="time" ? "已改为每天 "+body.at+"（北京时间）"+(s.paused ? "，仍保持暂停" : "") :
              body.action==="pause" ? "定时任务已暂停" : body.action==="resume" ? "定时任务已恢复" : "已删除定时任务，已送达的内容已保留。",
              ()=>{if(body.action==="cancel" && focusConfig===s.id) clearMonitorFocus();})}/>)}
          {plans.map(r=><RoutineMonitorCard key={r.id} routine={r} disabled={busyId!==null || refreshing}
            change={action=>perform(r.id,()=>changeRoutineMonitor(r,action),
              action==="remove"?"已删除定时任务。":action==="pause"?"定时任务已暂停":"定时任务已恢复")}/>)}
          {renderReviewList(configs,repos)}
        </section>}
        {readOnly.length>0 && <Panel title="连接监控">
          {readOnly.map(item=><article className="event-row" key={reviewItemKey(item)}>
            <div className="record-main"><h3>{item.name}</h3>
              <div className="meta-line">{item.kind==="rules"?"规则":"采集器"} · v{item.runningVersion ?? item.currentVersion}</div>
            </div><StatusPill status={item.status}/>
          </article>)}
        </Panel>}
        {connections?.render(page)}
        </>;
      }}</Records>;
    }
    pageContent = (
      <>
        {focusConfig ? <div className="monitor-search">
          <button className="text-button" onClick={()=>{clearMonitorFocus();setShowFilters(false);}}>
            <Glyph name="right"/>全部监控
          </button>
        </div> : showFilters && <div className="monitor-search" role="search" aria-label="筛选监控"
          onKeyDown={e=>{if(e.key==="Escape" && !e.nativeEvent.isComposing){e.preventDefault();closeMonitorSearch();}}}>
          <input type="search" autoFocus aria-label="搜索监控" placeholder="搜索名称、分支或条件" value={reviewQuery}
            onChange={e=>setReviewQuery(e.target.value)}/>
          <select aria-label="监控状态" value={statusFilter} onChange={e=>setStatusFilter(e.target.value)}>
            {["","运行中","等待首次检查","采集异常","未启用","待审核","待启用","已暂停","已退回"].map(key=><option key={key} value={key}>{key||"全部状态"}</option>)}
          </select>
        </div>}
        {data.requests.state==="error" && <LoadState state="error" error="监控需求暂时无法读取，部分待处理事项可能未显示。" onRetry={reload}/>}
        {configsFailed && <LoadState state="error" error="部分监控状态暂时无法读取。" onRetry={reload}/>}
        {routines.failed && <LoadState state="error" error="暂时读不到在设置里创建的定时任务。" onRetry={reload}/>}
        {data.schedules.state==="error" && <LoadState state="error" error="定时任务暂时无法读取。" onRetry={reload}/>}
        {([data.schedules,data.rules,data.collectors].some(v=>v.state==="loading") || (routines.loading && !allConfigurations.length && !schedules.length)) && <LoadState state="loading" onRetry={reload}/>}
        {actor && canManagePairs ? <ConnectionReviewPanel key={draftKey(actor)} scope={draftKey(actor)}
          query={reviewQuery} statusFilter={statusFilter} focus={focusConfig} visible={!chatOpen} target={panelTarget} revision={generation} refresh={() => void refresh()}
          openChat={target => { setReviewTarget(target); navigate("chat"); }}
          openEvent={id => void openEventDetails(id)}>{library}</ConnectionReviewPanel> : library()}
      </>
    );
  } else if (view==="todo" || view==="events") {
    pageContent=<Desk unread={unreadRows} events={eventRows} mode={view} navigate={navigate}
      refresh={refreshButton} problem={eventProblem}
      detail={id=><EventDetailDrawer inline key={id} eventId={id} relatedMonitor={relatedMonitor} onViewed={viewed}
        cite={canChat?citeEvent:undefined} onClose={()=>{}}/>}/>;
  }
  else if (view==="audit") pageContent=<Audit revision={generation}/>;
  else if (view === "notifications") pageContent = renderNotifications();
  else pageContent = data.health.state === "ready"
    ? <HealthPage canChat={canChat} receipts={()=>{setFailedOnly(true);navigate("notifications");}} key={draftKey(actor)} health={data.health.value} revision={generation} onOpen={reload} canInspect={canChat}/>
    : <LoadState state={data.health.state} error={data.health.state==="error"?data.health.error:undefined} onRetry={reload}/>;

  function openBotSettings() { location.hash = mineHash("bot"); }

  function navigate(next: Destination, target?: ReviewAdvance) {
    setOverlay(undefined);
    setFileTarget(undefined);
    setShowFilters(false);setReviewQuery("");setStatusFilter("");setFocusConfig("");setRequestSearch("");setListStatus("");
    resetCapabilityFilters();
    setPanelTarget(target);
    setDestination(next);
    setNotice(null);
    if (locationView() !== next || requestTarget()) history.pushState(null,"","#" + paths[next]);
    window.scrollTo(0,0);
    if (next !== "chat") void refresh();
  }

  const feedback = notice && <div className="action-feedback" role={notice.kind==="error" ? "alert" : "status"}>
    <div>{notice.text}{notice.detail && <SourceDetails label="查看详情">{notice.detail}</SourceDetails>}</div>
    <button type="button" onClick={() => setNotice(null)} aria-label="关闭提示">×</button>
  </div>;
  const title = editor==="sample"?"模拟采集":"登记能力";
  const closeEditor = () => { setNotice(null); setEditor(undefined); };
  const saved = () => {
    setEditor(undefined);
    resetCapabilityFilters();
    setShowFilters(false);setRequestSearch("");setListStatus("");
  };

  if (data.session.state==="ready" && data.session.value.confirmReady===false) return <PairingPage />;

  return (
    <div className="work-shell">
      <Header unreadEvents={unreadRows.length} view={chatOpen?"chat":tasksOpen?"tasks":settingsOpen?"settings":view} actor={actor} role={actor.authMode==="local"?"":roleLabel({actor})} navigate={navigate}
        healthAlert={assistantStatus.service==="offline" || (data.health.state==="ready" && data.health.value.status==="error")}
        canChat={canChat} pair={()=>setOverlay("pair")} search={()=>setOverlay("search")} busy={busyId!==null || leaving} logout={()=>void logout()}/>
      {/* Design (quickFind): things first (异常, 监控, 需求), then settings, then pages. */}
      {/* Design order: open 异常 → 子会话 → 监控 → 需求 → closed 异常 → Bot → 主会话 / 子会话 / Bot 设置 → 设置 → pages. */}
      {overlay==="pair" && <PairingDialog close={()=>setOverlay(undefined)}/>}
      {overlay==="search" && <Finder close={()=>setOverlay(undefined)}
        openFile={canChat ? file=>{navigate("chat");setFileTarget(file);} : undefined} items={[
        ...(canChat ? found.tasks.map(t=>({id:"task:"+t.id,title:t.title,kind:"任务",detail:"任务 · "+t.status+" · "+t.exec,
          target:()=>{location.hash=taskHash(t.id);}})) : []),
        ...eventRows.filter((_,i)=>activeEvent(eventList[i]!)),
        ...(canChat ? found.sessions.map(s=>({id:"session:"+s.id,title:s.title,kind:"子会话",detail:`子会话 · ${s.exec} · ${s.status}`,
          target:()=>{navigate("chat");window.dispatchEvent(new CustomEvent(OPEN_SESSION,{detail:s.id}));}})) : []),
        ...configRows,...requestList.map(r=>({id:r.id,title:r.title,kind:"需求",detail:r.description,target:()=>openRequest(r.id)})),
        ...eventRows.filter((_,i)=>!activeEvent(eventList[i]!)),
        ...(canChat ? [
          {id:"bot:main",title:assistantName,kind:"Bot",detail:"主 Bot 设置",target:openBotSettings},
          ...found.bots.map(b=>({id:"bot:"+b,title:b,kind:"Bot",detail:"子 Bot 信息",target:openBotSettings})),
          {id:"open:main",title:"主会话",kind:"会话",detail:assistantName,target:()=>{navigate("chat");window.dispatchEvent(new Event(OPEN_MAIN));}},
          {id:"open:subs",title:"子会话",kind:"会话",detail:"查看全部子会话",target:()=>{navigate("chat");window.dispatchEvent(new Event(OPEN_SESSIONS));}},
          ...(chatOpen && found.actions ? found.actions : []),
          {id:"open:bot",title:"Bot 设置",kind:"操作",detail:"名称与模型、身份 IDENTITY.md、人设、记忆和子 Bot",target:openBotSettings},
        ] : []),
        // 定法 21: 设置、巡检、飞书、钥匙 are found and open their block of 「设置」.
        ...(canChat ? [
          {id:"mine-settings",title:"设置 · 通用",kind:"设置",detail:"巡检间隔、多久查一次、安静时段、系统通知、每日上限、长期无活动",target:()=>{location.hash=mineHash("settings");}},
          ...(actor.authMode==="local"?[
            {id:"mine-apps",title:"工具 · 连接器",kind:"设置",detail:"应用、连接与授权",target:()=>{location.hash=mineHash("tools","apps");}},
            {id:"mine-credentials",title:"连接器 · 安全凭证",kind:"设置",detail:"登录信息、密钥、密码",target:()=>{location.hash=mineHash("credentials");}},
            {id:"mine-routines",title:"设置 · 定时任务",kind:"设置",detail:"每天、每周、运行记录",target:()=>{location.hash=mineHash("routines");}},
          ]:[]),
          {id:"mine-sources",title:"设置 · 来源与通知",kind:"设置",detail:"数据来源、通知渠道、GitHub、插件、飞书、密钥",target:()=>{location.hash=mineHash("sources");}},
          {id:"mine-skills",title:"工具 · 插件",kind:"设置",detail:"Skills、技能、日常协助、监控核验",target:()=>{location.hash=mineHash("tools","skills");}},
          {id:"mine-tools",title:"设置 · 工具",kind:"设置",detail:"内置工具权限",target:()=>{location.hash=mineHash("tools","builtin");}},
          {id:"mine-endpoints",title:"子 Bot 可调的接口",kind:"设置",detail:"Bot 设置、登记接口",target:()=>{location.hash=mineHash("bot","endpoints");}},
          {id:"mine-prefs",title:"Bot 设置 · 记忆",kind:"设置",detail:"记忆与偏好、称呼、关注、习惯决定、记忆建议、记忆维护、最近删除",target:(query?:string)=>{location.hash=mineHash("prefs",query && "习惯决定".includes(query) ? "habits" : query && "最近删除".includes(query) ? "deleted" : query && "建议".includes(query) ? "suggestions" : undefined);}},
        ] : []),
        ...(Object.keys(paths) as Destination[]).filter(id=>id!=="settings" && id!=="todo" && (canChat || (id!=="chat" && id!=="tasks")) && (isAdmin||id!=="audit"))
          .map(id=>({id,title:id==="chat"?"Bot 对话":id==="tasks"?"任务":sections[id as View],kind:"页面",detail:"",target:()=>navigate(id)})),
      ]}/>}
      {!editor && !chatOpen && destination!=="reviews" && feedback}
      {canChat && actor && <div hidden={!chatOpen && !tasksOpen && !settingsOpen}>
        <ChatWorkspace
          personal={actor.authMode==="local"}
          feedback={chatOpen && !editor ? feedback : null} incoming={incoming}
          page={tasksOpen ? "tasks" : settingsOpen ? "settings" : "chat"}
          sayFromSettings={draftInMain}
          key={draftKey(actor)}
          scope={draftKey(actor)}
          linkedChat={linkedChat} clearLinkedChat={()=>setLinkedChat(undefined)} publishFinder={setFound}
          citation={citation} clearCitation={()=>setCitation(undefined)}
          prefill={prefill} clearPrefill={()=>setPrefill(undefined)}
          assistantName={assistantName}
          saveAssistantName={async name=>{ setAssistantName((await assistantApi.save(name)).name); }}
          target={reviewTarget}
          clearTarget={() => setReviewTarget(undefined)}
          visible={chatOpen || tasksOpen}
          searching={overlay==="search"} fileTarget={fileTarget} clearFileTarget={()=>setFileTarget(undefined)}
          simulator={canManagePairs}
          events={eventList} unread={unreadRows} eventProblem={eventProblem}
          refresh={() => void refresh()}
          openGap={id => { navigate("gaps"); setRequestSearch(id); }}
          openRequest={openRequest}
          openEvent={(id) => void openEventDetails(id)}
          navigate={navigate}
        />
      </div>}
      {!chatOpen && !tasksOpen && !settingsOpen && <main className={"main-area "+(isDesk(view)?"desk-page":"tab-page")} key={isDesk(view)?"desk":view} aria-label={sections[view]}>
        <h1 className="sr-only">{sections[view]}</h1>
        {isDesk(view) ? pageContent : <div className="work-sheet">
          <div className={isHealth(view) && view !== "overview" ? "tab-strip health-strip" : "tab-strip"}>
            <SectionTabs view={view} navigate={navigate} canAudit={isAdmin}/>
            <div className="page-actions">
              {view==="reviews" && !focusConfig && !!(allConfigurations.length || pendingMonitors.length || schedules.length || routines.items.length) && addWatch}
              {pageActions}
              {searchName && !focusConfig && <button className="refresh-button" ref={monitorSearchButton} aria-expanded={searching}
                aria-label={searchLabel} title={searchLabel}
                onClick={()=>{scrollListTop();if(searching) closeMonitorSearch();else setShowFilters(true);}}>
                {searching ? "×" : <Glyph name="search"/>}
              </button>}
              {refreshButton}
            </div>
          </div>
          {!editor && destination==="reviews" && feedback}
          <div ref={sheet} className={searchName ? "sheet-content monitor-library" : "sheet-content"}>{pageContent}</div>
        </div>}
      </main>}
      {editor && <Dialog title={title} busy={!!busyId} close={closeEditor}>
        <button className="drawer-close" aria-label="关闭表单" disabled={!!busyId} onClick={closeEditor}>×</button>
        {feedback}
        <fieldset disabled={busyId!==null}>
          {editor==="capability" && isAdmin && <CapabilityForm busy={!!busyId}
            onSubmit={payload=>perform("new-capability",()=>monitorApi.createCapability(payload),"能力已登记",saved)}/>}
          {editor==="sample" && canManagePairs && <SimulatedUserCollectorForm busy={!!busyId}
            onSubmit={payload=>perform("simulated-user-collector",()=>monitorApi.createSimulatedUserCollector(payload),"采集器已创建，请到监控列表审核",saved)}/>}
        </fieldset>
      </Dialog>}
          {selectedEventId && (
            <EventDetailDrawer
              key={selectedEventId}
              eventId={selectedEventId} relatedMonitor={relatedMonitor}
              onViewed={viewed}
              cite={canChat?citeEvent:undefined}
              onClose={() => setSelectedEventId(null)}
            />
          )}
    </div>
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
  }) => Promise<boolean>;
}) {
  const requestKey = useSubmissionId();
  const [sourceType, setSourceType] = useState("api");
  const [invalid,setInvalid] = useState(false);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    const required = ["name","domain","objectType","scope"];
    if(sourceType==="skill") required.push("sourceRef","skillContent");
    if(required.some(key=>!String(values.get(key) ?? "").trim())) { setInvalid(true); return; }
    setInvalid(false);
    const selectedSourceType = String(values.get("sourceType") ?? "api");
    void onSubmit({
      requestId: requestKey(values),
      name: String(values.get("name") ?? "").trim(),
      domain: String(values.get("domain") ?? "").trim(),
      objectType: String(values.get("objectType") ?? "").trim(),
      tags: String(values.get("tags") ?? "").split(/[,，]/).map((tag) => tag.trim()).filter(Boolean),
      scope: String(values.get("scope") ?? "").trim(),
      freshnessSeconds: Number(values.get("freshnessSeconds")),
      sourceType: selectedSourceType,
      ...(selectedSourceType === "skill" ? {
        sourceRef: String(values.get("sourceRef") ?? "").trim(),
        skillContent: String(values.get("skillContent") ?? "").trim(),
      } : {}),
    });

  }

  return (
    <Panel title="登记能力" description="只登记已授权的能力，请勿填写密钥。">
      {invalid && <p className="form-error" role="alert">请填写完整，内容不能只有空格。</p>}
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
  const requestKey = useSubmissionId();

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    await onSubmit({
      requestId: requestKey(values),
      userId: String(values.get("userId") ?? "").trim(),
      cadenceSeconds: Number(values.get("cadenceSeconds")),
    });
  }

  return (
    <Panel title="模拟采集" description="每轮生成 5 条模拟活动，审核并启用后开始采集。">
      <form className="request-form" onSubmit={(event) => void submit(event)}>
        <div className="form-row">
          <label>模拟连接用户 ID
            <input name="userId" required maxLength={64} pattern="[a-z0-9][a-z0-9._\-]{0,63}"
              placeholder="例如 demo-alice" title="使用小写字母、数字、点、下划线或连字符；最长 64 位" />
          </label>
          <label>采集周期（秒）
            <input name="cadenceSeconds" type="number" min={10} max={86400} step={1} required defaultValue={60} />
          </label>
        </div>
        <div className="form-submit">

          <button className="button button-primary" type="submit" disabled={busy}>{busy ? "创建中…" : "创建模拟采集器"}</button>
        </div>
      </form>
    </Panel>
  );
}

function EventDetailDrawer({inline=false, cite, eventId, onViewed, onClose, relatedMonitor}: {
  relatedMonitor:(event:MonitorEvent)=>ReactNode;
  inline?:boolean;
  cite?:((event:MonitorEvent)=>void)|undefined;
  eventId:string;
  onViewed:(event:MonitorEvent)=>void;
  onClose:()=>void;
}) {
  // Keep an in-flight response attached to this keyed drawer, even if a
  // different event is opened before the previous fetch completes.
  const [resource, setResource] = useState<Load<EventDetail>>({state: "loading"});
  const [revision, setRevision] = useState(0);
  const onRetry = () => { setResource({state: "loading"}); setRevision(n => n + 1); };
  useEffect(() => {
    let current = true;
    void capture(monitorApi.eventDetails(eventId)).then(data => { if (current) setResource(data); });
    return () => { current = false; };
  }, [eventId, revision]);
  const pendingDelivery = resource.state==="ready" && resource.value.notifications[0]?.status==="PENDING";
  useEffect(()=>{
    if (!pendingDelivery) return;
    let stopped=false;
    let attempts=0;
    async function check(){
      const detail=await capture(monitorApi.eventDetails(eventId));
      if (stopped) return;
      if (detail.state==="ready") {
        setResource(detail);
        if (detail.value.notifications[0]?.status!=="PENDING") return;
      }
      if (++attempts<6) timer=window.setTimeout(check,5000);
    }
    let timer=window.setTimeout(check,1200);
    return ()=>{ stopped=true; clearTimeout(timer); };
  },[eventId,pendingDelivery,revision]);
  const detail = resource.state==="ready" ? resource.value : undefined;
  const event = detail?.event;
  const [viewError, setViewError] = useState("");
  const [readVersion, setReadVersion] = useState<number>();
  const receipt = useRef(onViewed);
  receipt.current = onViewed;
  useEffect(()=>{
    if (!event || event.checkOnly || readVersion===event.version) return;
    if (event.viewed) {receipt.current(event);return;}
    let current=true;
    setViewError("");
    void monitorApi.viewEvent(event.id,event.version).then(()=>{
      receipt.current(event);
      if (current) setReadVersion(event.version);
    },error=>{ if (current) setViewError(errorText(error)); });
    return ()=>{ current=false; };
  },[event,readVersion]);
  const body = <div className="incident">
    <header className="incident-header">
      {detail && <div className="desk-meta">
        {detail.event.checkOnly ? <StatusPill status="PASS">正常检查</StatusPill> :
          detail.event.fault ? <StatusPill status={detail.event.fault.removedAt || detail.event.fault.switchedAt ? "RESOLVED" : detail.event.fault.recoveredAt ? "PASS" : detail.event.status}>
            {detail.event.fault.removedAt ? "监控已删除" : detail.event.fault.switchedAt ? "已切换分支" : detail.event.fault.recoveredAt ? "已恢复" : activeEvent(detail.event) ? "监控中断" : undefined}
          </StatusPill> :
          detail.event.github && activeEvent(detail.event) && detail.event.verdict==="RISK" ?
          <span className="check-change">提交变化</span> :
          <StatusPill status={activeEvent(detail.event) ? detail.event.verdict : detail.event.status}>
          {activeEvent(detail.event) && detail.event.verdict==="RISK" && ["HIGH","MEDIUM","LOW"].includes(detail.event.severity)
            ? display(detail.event.severity)+"风险" : undefined}
        </StatusPill>}
        {!detail.event.checkOnly && <span>{detail.event.viewed || readVersion===detail.event.version ? "已查看" : viewError ? "未查看" : "正在记录查看…"}</span>}
      </div>}
      {cite && event && <button className="button button-primary ask-event" onClick={()=>cite(event)}><Glyph name="chat"/>引用到对话</button>}
      {inline ? <button className="refresh-button" aria-label="刷新详情" onClick={onRetry}><Glyph name="refresh"/></button>
        : <button className="drawer-close" onClick={onClose} aria-label="关闭详情">×</button>}
    </header>
    {viewError && event && !event.viewed && <p role="alert">未能记录查看状态。{viewError} <button className="text-button" onClick={onRetry}>重试</button></p>}
    {resource.state === "loading" && <LoadState state="loading" onRetry={onRetry} />}
    {resource.state === "error" && <LoadState state="error" error={resource.error} onRetry={onRetry} />}
    {detail && <>
      <h2>{detail.event.title}</h2>
      <EvidenceSummary detail={detail}/>
      <div className="check-actions">{relatedMonitor(detail.event)}</div>
      <details className="check-history">
        <summary>{detail.event.fault ? "查看处理过程" : "查看检查记录"}</summary>
        <EvidenceDetails detail={detail}/>
      </details>
    </>}
  </div>;
  return inline ? body : <Dialog side title={event?.checkOnly ? "检查详情" : "异常详情"} busy={false} close={onClose}>{body}</Dialog>;
}

function CommitEvidence({event,reason}:{event:MonitorEvent;reason:string|undefined}) {
  const head=event.github!;
  const base="https://github.com/"+head.repo;
  const commit=(sha:string,label:string)=><div>
    <dt>{label}</dt>
    <dd><a href={base+"/commit/"+sha} target="_blank" rel="noopener noreferrer"
      aria-label={"在 GitHub 查看"+label+" "+sha.slice(0,10)} title={sha}>{sha.slice(0,10)} ↗</a></dd>
  </div>;
  const changed=head.previous && head.sha && head.previous!==head.sha;
  return <section className="check-facts" aria-label="提交记录">
    <p>{head.baseline ? "这是第一次检查，已记下当时的提交，供下次比较。无需处理。"
      : changed && event.verdict==="RISK" ? branchName(head.branch)+"的最新提交变了。可以对比两次提交，看看改了什么。"
      : reason || "这次检查没有留下说明。"}</p>
    {head.sha ? <dl>
      {changed && head.previous && commit(head.previous,"上次提交")}
      {commit(head.sha,head.baseline ? "首次提交记录" : "本次提交")}
      {changed && <div><dt>GitHub</dt><dd><a target="_blank" rel="noopener noreferrer"
        href={base+"/compare/"+head.previous+"..."+head.sha}>对比变化 ↗</a></dd></div>}
    </dl> : <p>这次检查没有可核对的提交编号。</p>}
  </section>;
}

function FaultEvidence({fault}:{fault:NonNullable<MonitorEvent["fault"]>}) {
  const time=(label:string,at:string|null)=><div><dt>{label}</dt>
    <dd>{at ? <time dateTime={at}>{formatDate(at,true)}</time> : "未知"}</dd></div>;
  return <section className="check-facts" aria-label="监控中断记录">
    <p>{fault.reason}{" "}{fault.removedAt ? "此后已删除监控，中断期间的变化无法确认。" : fault.switchedAt ? "此后已切换分支，原分支在中断期间的变化无法确认。" : fault.recoveredAt
      ? fault.missing ? "监控已恢复，但中断期间的变化仍无法确认。" : "监控已恢复。"
      : "还没有确认恢复，可以查看监控的最新状态。"}</p>
    <dl>
      {time("上次读到",fault.trustedAt)}
      {fault.failedAt && time("读取失败",fault.failedAt)}
      {fault.removedAt && time("删除监控",fault.removedAt)}
      {fault.switchedAt && time("切换分支",fault.switchedAt)}
      {fault.recoveredAt && time("确认恢复",fault.recoveredAt)}
    </dl>
  </section>;
}

function EvidenceSummary({ detail }: { detail: EventDetail }) {
  const { event, ticket, notifications } = detail;
  const { latest, reason, rows, total, missing } = evidencePreview(detail);
  const silenced = ticket?.silencedUntil || event.silencedUntil;
  const notice = notifications[0];
  const first = rows[0];
  const sameDay = first && rows.every(row=>formatDate(row.at).slice(0,10)===formatDate(first.at).slice(0,10));
  const repeated = first?.attempt && rows.length>1 && rows.every(row=>row.text===first.text);
  const timingLabel = first?.attempt && (event.title.includes(first.attempt.user) ? first.attempt.result : first.text);
  // Design: today's times are just the clock (12:20); other days keep the date.
  const when = (at:string) => formatDate(at).slice(0,10)===formatDate(new Date().toISOString()).slice(0,10) ? formatDate(at).slice(-5) : formatDate(at);
  return <>
    <div className="incident-meta">
      <span>{event.github ? "检查于 " + formatDate(event.observedAt,true) : latest ? "最近检查 " + when(latest.createdAt) : "最近发现 " + when(event.observedAt)}</span>
      {notice && <span>站内通知 · {deliveryLabel(notice.status)}</span>}
      {silenced && <span>静默至 {formatDate(silenced)}</span>}
    </div>
    {event.fault ? <FaultEvidence fault={event.fault}/> : event.github ? <CommitEvidence event={event} reason={reason}/> : <>
    {reason && <p>{reason}</p>}
    {first && (rows.length>1 || first.text!==reason) && <section className="incident-proof" aria-label="判断依据">
      <h3>{repeated ? timingLabel+"时间" : latest ? "本次依据" : "近期证据"}
        <small>{total > rows.length && "显示 "+rows.length+" / "+total+" 条 · "}{sameDay && formatDate(first.at).slice(0,10)}</small>
      </h3>
      <div className={repeated ? "attempts" : "observations"}>
        {rows.map(row=><div className="evidence-line" key={row.id}
          data-result={row.attempt?.result==="连接失败" ? "failed" : row.attempt?.result==="连接成功" ? "success" : undefined}>
          <time dateTime={row.at}>{sameDay ? formatDate(row.at,true).slice(-8) : formatDate(row.at,true)}</time>
          {!repeated && <span>{row.text}</span>}
        </div>)}
      </div>
    </section>}
    {missing>0 ? <p>当前列表未包含其中 {missing} 条证据。</p> : !total && <p>
      {ticket?.recoveryReportedAt && detail.evidence.length ? "本次复评没有新证据。可在原始证据中查看历史记录。" : "本次暂无可见证据。"}</p>}
    </>}
  </>;
}

function EvidenceDetails({detail}: {detail: EventDetail}) {
  const {event, evidence} = detail;
  const onlyHistory=!!event.fault && !evidence.length;
  const [view,setView] = useState(onlyHistory ? "info" : "evidence");
  const [limit,setLimit] = useState(5);
  const count = view==="evidence" ? evidence.length : 0;
  return <section className="incident-log">
    {!onlyHistory && <div className="log-nav" role="group" aria-label="异常记录">
      {([["evidence","原始证据"],["info","处理过程"]] as const).map(([key,name])=>
        <button key={key} aria-pressed={view===key} onClick={()=>{setView(key);setLimit(5);}}>
          {name}{key==="evidence" && <small>{evidence.length}</small>}
        </button>)}
    </div>}
    {view==="evidence" && evidence.slice(0,limit).map(item=>{
      const row=describeEvidence(item,event.objectType==="connection_attempt");
      return <details className="log-entry raw" key={item.id}>
        <summary><time dateTime={row.at}>{formatDate(row.at,true).slice(5)}</time><strong>{event.github ? branchName(event.github.branch)+"提交记录" : row.text}</strong></summary>
        <div>{item.title}
          {item.excerpt && <p>{item.excerpt}</p>}
          <small>记录于 {formatDate(item.observedAt,true)}{item.version!=null && " · 版本 "+item.version}</small>
          <small>证据编号 {item.id}</small>
          {item.source && <small>来源 {item.source}</small>}
        </div>
      </details>;
    })}
    {view==="info" ? <div className="incident-info">
      <ol className="check-trail">{activityRows(detail,true).map(row=>
        <li key={row.key}><time dateTime={row.at}>{formatDate(row.at,true)}</time>
          <span>{row.kind==="action" ? [row.item.actorName,display(row.item.action),row.item.reason].filter(Boolean).join(" · ") :
            row.kind==="notice" ? "站内通知 · "+deliveryLabel(row.item.status) :
            row.item.reason+(row.repeats.length ? "（共 "+(1+row.repeats.length)+" 次）" : "")}</span></li>)}</ol>
      <dl>
        <dt>记录编号</dt><dd>{event.id}</dd>
        <dt>监控对象</dt><dd>{display(event.objectType)}{event.ruleVersion!=null && " · 规则 v"+event.ruleVersion}</dd>
      </dl>
    </div> : count===0 && <p>暂无记录</p>}
    {count>limit && <button className="text-button log-more" onClick={()=>setLimit(n=>n+5)}>查看更多</button>}
  </section>;
}
