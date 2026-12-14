import { useEffect, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { clearDrafts, draftKey, readDraft, saveDraft } from "./draft-storage";
import { HealthPage, HealthBrief } from "./HealthPage";
import { Header, SideNav, Glyph, Mark, Dialog, locationView, sections, type View, type Destination } from "./Navigation";
import { ConnectionReviewPanel } from "./Reminder";
import { ChatWorkspace } from "./ChatWorkspace";
import { ConfigurationVersionEditor } from "./ConfigurationVersionEditor";
import { connectionApi } from "./connection-api";
import { MonitorApiError, monitorApi } from "./api";
import { evidencePreview } from "./EventEvidence";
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
  | { state: "error"; error: string; status?: number };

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

type ReviewOrder = "rules-first" | "collectors-first";

interface ReviewAdvance {
  kind: ReviewItem["kind"];
  id: string;
  version: number;
  name: string;
}

const readable: Record<string, string> = {
  connection_attempt: "连接", user_activity: "用户活动", INFO: "提示", LOW: "低", MEDIUM: "中", HIGH: "高", CRITICAL: "紧急",
  DATA_SOURCE: "数据源", OTHER: "其他", "monitorbot-synthetic": "模拟数据", release:"版本", connection:"连接", fixture:"演示", API: "数据接口", TOOL: "工具", SKILL: "技能", SAMPLE: "样本", SYNTHETIC: "模拟数据", UNKNOWN: "待确认",
};
const display = (value: string) => Object.hasOwn(readable,value) ? readable[value] : Object.hasOwn(readable,value?.toUpperCase()) ? readable[value.toUpperCase()] : value;
const activeEvent = (event: MonitorEvent) => !["RESOLVED", "CLOSED", "RECOVERED"].includes(event.status);
const deliveryLabel = (value: string) => value === "UNKNOWN" ? "送达未确认" : value === "FAILED" ? "发送失败" : labelForStatus(value);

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
      ...(error instanceof MonitorApiError ? {status:error.status} : {}),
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
    GAPS: "存在缺口",
    READY: "待配置",
    OPEN: "待处理",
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
    UNKNOWN: "待确认",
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
  return status && Object.hasOwn(labels,status) ? labels[status]! : "待确认";
}

function toneForStatus(status?: string): string {
  if (status === "UNAVAILABLE" || status === "RISK" || status === "FAILED" || status === "REJECTED" || status === "error") return "danger";
  if (status === "AVAILABLE" || status === "healthy" || status === "PASS" || status === "APPROVED" || status === "ACTIVE" || status === "ENABLED" || status === "DELIVERED" || status === "DONE" || status === "FRESH") return "success";
  if (status === "LIMITED" || status === "warning" || status === "STALE" || status === "EXPIRED" || status === "RATE_LIMITED") return "warning";
  if (status === "UNKNOWN" || status === "SUBMIT_UNKNOWN" || status === "WAITING_APPROVAL") return "warning";
  if (status === "OPEN" || status === "PENDING" || status === "PENDING_REVIEW" || status === "DRAFT") return "accent";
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

function EmptyState({ title, detail }: { title: string; detail: string }) {
  return (
    <div className="empty-state">

      <strong>{title}</strong>
      <p>{detail}</p>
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
  requestId,
  generation,
  canSubmit,
  busy,
  onSubmit,
}: {
  requestId: string;
  generation: number;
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
  }, [requestId, expanded, generation]);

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
                placeholder="回答当前缺口或补充监控口径；提交后系统会自动复检。"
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

function useSubmissionId() {
  const last = useRef({payload:"", id:""});
  return (values: FormData) => {
    const payload = JSON.stringify([...values]);
    if (last.current.payload !== payload) last.current = { payload, id: crypto.randomUUID() };
    return last.current.id;
  };
}

export function App() {
  const [destination, setDestination] = useState<Destination>(locationView);
  const [editor, setEditor] = useState<"request" | "capability" | "sample">();
  const [eventFilter, setEventFilter] = useState<"all" | "active" | "closed">("all");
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

  const [notice, setNotice] = useState<{ kind: "success" | "error"; text: string } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [operation, setOperation] = useState<Operation | null>(null);
  const [operationReadError, setOperationReadError] = useState<string | null>(null);
  const [selectedEventId, setSelectedEventId] = useState<string | null>(null);
  const [reviewComments, setReviewComments] = useState<Record<string, string>>({});
  const [reviewErrors, setReviewErrors] = useState<Record<string, string>>({});
  const [reviewReuseCollectors, setReviewReuseCollectors] = useState<Record<string, string>>({});
  const [reviewReuseReasons, setReviewReuseReasons] = useState<Record<string, string>>({});
  const [reviewOrder, setReviewOrder] = useState<ReviewOrder>("rules-first");
  const [reviewAdvance, setReviewAdvance] = useState<ReviewAdvance | null>(null);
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
    const [requests, capabilities, gaps, rules, collectors, events, notifications, health, filtered] = await Promise.all([
      capture(monitorApi.requests()),
      capture(monitorApi.capabilities()),
      capture(monitorApi.gaps()),
      capture(monitorApi.rules()),
      capture(monitorApi.collectors()),
      capture(monitorApi.events()),
      capture(monitorApi.notifications()),
      capture(monitorApi.health()),
      Object.keys(capabilityFilters).length ? capture(monitorApi.capabilities(capabilityFilters)) : undefined,
    ]);
    if (current !== revision.current) return emptySnapshot();
    if ([requests,capabilities,gaps,rules,collectors,events,notifications,health,filtered]
        .some(row=>row?.state==="error" && row.status===401)) {
      clearSession();
      setData({...emptySnapshot(),session:{state:"error",status:401,error:"登录已过期。"}});
      setRefreshing(false);
      return emptySnapshot();
    }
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
    if (snapshot.rules.state==="ready" && snapshot.collectors.state==="ready" &&
        !reviewItemsFromSnapshot(snapshot).some(item=>!item.connectionManaged && ["DRAFT","PENDING_REVIEW"].includes(reviewItemStatus(item)))) {
      setReviewAdvance(null);
    }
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
      setDestination(locationView());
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
  // Keep the inbox fresh without replacing drafts or reloading all eight resources.
  const [incoming,setIncoming] = useState<MonitorEvent>();
  const seenEvents = useRef<Set<string> | undefined>(undefined);
  const actorScope = actor && draftKey(actor);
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
    const arrived = rows.find(row => !seen.has(row.id) && activeEvent(row) && row.verdict!=="PASS" &&
      row.status!=="SILENCED" && (!row.silencedUntil || Date.parse(row.silencedUntil)<=Date.now()));
    if (arrived) setIncoming(arrived);
    else setIncoming(old=>old && rows.some(row=>row.id===old.id && activeEvent(row) && row.status!=="SILENCED") ? old : undefined);
  },[data.events]);
  useEffect(()=>{
    if (!incoming) return;
    const timer = window.setTimeout(()=>setIncoming(undefined),15000);
    return ()=>clearTimeout(timer);
  },[incoming]);
  useEffect(()=>{
    if (!actorScope || refreshing || leaving) return;
    let disposed = false;
    let reading = false;
    const controller = new AbortController();
    const options = {signal:controller.signal,timeoutMs:10000};
    async function sync(){
      if (disposed || reading || document.hidden || mutation.current) return;
      reading = true;
      const rev = revision.current;
      const stale = () => disposed || rev!==revision.current || mutation.current;
      try {
        const current = await monitorApi.session(options);
        if (stale()) return;
        if (draftKey(current.actor)!==actorScope) { void refresh(); return; }
        const [events,notifications] = await Promise.all([
          monitorApi.events(options),
          destination==="notifications" || destination==="overview" ? monitorApi.notifications(options) : undefined,
        ]);
        if (stale()) return;
        setData(old=>({...old,events:{state:"ready",value:events.items},
          notifications:notifications ? {state:"ready",value:notifications.items} : old.notifications}));
      } catch(e) {
        if (!stale() && e instanceof MonitorApiError && [401,403].includes(e.status)) void refresh();
      } finally { reading=false; }
    }
    document.addEventListener("visibilitychange",sync);
    const timer = window.setInterval(sync,12000);
    return ()=>{ disposed=true; controller.abort(); window.clearInterval(timer); document.removeEventListener("visibilitychange",sync); };
  },[actorScope,refreshing,leaving,destination,generation]);
  const isAdmin = Boolean(actor && (actor.roles.includes("super_admin") || actor.roles.includes("admin")));
  const canReview = Boolean(actor && (isAdmin || actor.roles.includes("reviewer")));
  const canOperate = Boolean(actor && (isAdmin || actor.roles.includes("operator")));
  const canChat = !!actor && (canReview || canOperate);
  const chatOpen = canChat && destination === "chat";
  const view: View = destination === "chat" ? "overview" : destination;

  if (data.session.state === "loading" || (!actor && authOptions===undefined)) return <LoadState state="loading" onRetry={() => void refresh()} />;

  if (data.session.state === "error" && [401,403].includes(data.session.status ?? 0) && (authOptions?.fixtureLoginEnabled || authOptions?.oidcLoginEnabled)) {
    const authError = new URLSearchParams(window.location.search).get("auth");
    return (
      <main className="fixture-login" aria-labelledby="fixture-login-title">
        <section className="fixture-login-card">
          <div className="product"><Mark /><strong>MonitorBot</strong></div>
          <h1 id="fixture-login-title">{authOptions.oidcLoginEnabled ? "登录工作区" : "本地演示"}</h1>
          {authOptions.fixtureLoginEnabled && <p>使用模拟数据体验监控流程。</p>}
          {authError === "failed" && <p role="alert" className="form-error">企业身份验证未完成，请重试。</p>}
          {authError === "not-authorized" && <p role="alert" className="form-error">当前账号已撤销工作区访问权限，请联系超级管理员。</p>}
          {authOptions?.fixtureLoginEnabled && <label>演示角色
            <select value={fixtureIdentity} onChange={(event) => setFixtureIdentity(event.target.value)} disabled={loggingIn}>
              {authOptions.identities.map((identity) => <option key={identity.id} value={identity.id}>{identity.displayName.replace(/^合成/,"")}</option>)}
            </select>
          </label>}
          {loginError && <p role="alert" className="form-error">{loginError}</p>}
          {authOptions?.oidcLoginEnabled && <a className="button button-primary" href="/api/monitor/auth/oidc/start">用企业账号继续</a>}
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
  ): Promise<boolean> {
    if (mutation.current) return false;
    mutation.current = true;
    const scope = sessionKey.current;
    setBusyId(id);
    setNotice(null);
    try {
      const result = await action();
      if (sessionKey.current !== scope) return false;
      const operationResult = result && typeof result === "object" && "operationId" in result
        ? result as Operation
        : null;
      if (operationResult) {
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
      setNotice({ kind: "error", text: errorText(error) });
      if (error instanceof MonitorApiError && [401, 403, 409].includes(error.status)) await refresh();
      return false;
    } finally {
      mutation.current = false;
      setBusyId(null);
    }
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
      setNotice({ kind: "error", text: errorText(error) });
      await refresh();
    } finally { setLeaving(false); setRefreshing(false); }
  }

  function clearSession() {
      sessionKey.current = "";
      if (currentActor.current) clearDrafts(currentActor.current);
      currentActor.current = undefined;
      setEditor(undefined);
      setEventFilter("all");
      setFailedOnly(false);
      setReviewOrder("rules-first");
      setPanelTarget(undefined);
      setReviewTarget(undefined);
      setReviewComments({});
      setReviewErrors({});
      setReviewReuseReasons({});
      setReviewReuseCollectors({});
      setReviewAdvance(null);
      setCapabilityFilterDraft({});
      filters.current = {};
      setFilteredCapabilities(undefined);
      setFilterVisible(false);
      setRollbackTargets({});
      setRulePreviews({});
      setNotice(null);
      setOperation(null);
      setOperationReadError(null);
      setSelectedEventId(null);
  }


  const requestList = data.requests.state === "ready" ? data.requests.value : [];
  const gapList = data.gaps.state === "ready" ? data.gaps.value : [];
  const eventList = data.events.state === "ready" ? data.events.value : [];
  const noticeList = data.notifications.state === "ready" ? data.notifications.value : [];
  const allConfigurations = reviewItemsFromSnapshot(data);
  const canManagePairs = actor.authMode === "fixture" && isAdmin;
  const readOnlyPairs = canManagePairs ? [] : allConfigurations.filter(item => item.connectionManaged);
  const reviewItems = orderReviewItems(allConfigurations.filter(item => !item.connectionManaged), reviewOrder);
  const waitingReviewItems = reviewItems.filter((item) => ["DRAFT", "PENDING_REVIEW"].includes(reviewItemStatus(item)));
  const activeReviewKey = waitingReviewItems[0] ? reviewItemKey(waitingReviewItems[0]) : null;
  const pendingReviewCount = waitingReviewItems.length;
  const activeEvents = eventList.filter(activeEvent);
  const deliveryProblems = noticeList.filter(n=>["FAILED","UNKNOWN"].includes(n.status));
  const openGaps = gapList.filter(g=>g.status==="OPEN");
  const reload = () => { setNotice(null); void refresh(); };
  function renderRequests(resource: Load<MonitorRequest[]>) {
    if (resource.state !== "ready") return <LoadState state={resource.state} error={resource.state === "error" ? resource.error : undefined} onRetry={() => void refresh()} />;
    if (resource.value.length === 0) return <EmptyState title="还没有监控需求" detail="登记监控对象和条件后即可试跑。" />;
    return (
      <div className="record-list">
        {resource.value.map((item) => (
          <article className="request-row" key={item.id}>
            <div className="record-main">
              <div className="record-title-line"><h3>{item.title}</h3><StatusPill status={item.trialStatus ?? item.status}>
                {item.trialStatus==="FAILED" ? "试跑失败" : item.trialStatus && ["SUBMIT_UNKNOWN","WAITING_APPROVAL","DONE"].includes(item.trialStatus)
                  ? labelForStatus(item.trialStatus) : labelForStatus(item.status)}
              </StatusPill></div>
              {item.description !== item.title && <p>{item.description}</p>}
              <div className="meta-line">
                <span><b>对象</b>{item.objectType || "未提供"}</span>
                <span><b>范围</b>{item.scope || "未提供"}</span>
                <span>{formatDate(item.timeWindow?.from)} 至 {formatDate(item.timeWindow?.to)}</span>
              </div>
              <RequestConversationPanel
                requestId={item.id}
                generation={generation}
                canSubmit={canOperate && item.status === "GAPS"}
                busy={busyId === "clarification-" + item.id}
                onSubmit={(answer) => perform(
                  "clarification-" + item.id,
                  () => monitorApi.clarifyRequest(item.id, crypto.randomUUID(), answer),
                  "补充答复已提交",
                )}
              />
            </div>
            {canOperate && (item.status !== "TRIALING" || item.trialStatus==="FAILED") && <div className="row-actions">
              <button
                className="button button-secondary"
                disabled={!actor || busyId === item.id}
                onClick={() => void perform(item.id, () => monitorApi.runTrial(item.id, crypto.randomUUID()), "试跑请求已提交")}
              >{busyId === item.id ? "提交中…" : item.trialStatus==="FAILED" ? "重新试跑" : "发起试跑"}</button>
            </div>}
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
            {canOperate && <div className="row-actions">
              <button className="button button-secondary" disabled={busyId !== null}
                title={!canOperate ? "当前会话没有复检权限" : undefined}
                onClick={() => void perform(gap.id, () => monitorApi.recheckGap(gap.id, crypto.randomUUID()), "复检任务已提交")}>
                复检
              </button>
            </div>}
          </article>
        ))}
      </div>
    );
  }

  function renderCapabilityList(resource: Load<Capability[]>) {
    if (resource.state !== "ready") return <LoadState state={resource.state} error={resource.state === "error" ? resource.error : undefined} onRetry={() => void refresh()} />;
    if (resource.value.length === 0) {
      const hasFilters = Object.values(filters.current).some(Boolean);
      return <EmptyState title={hasFilters ? "没有匹配的能力" : "能力目录为空"} detail={hasFilters ? "请调整筛选条件。" : "可用的数据接口和工具会显示在这里。"} />;
    }
    return (
      <div className="table-wrap">
        <table>
          <thead><tr><th>能力</th><th>业务域 / 对象</th><th>数据范围</th><th>来源类型</th><th>更新时效</th><th>状态</th></tr></thead>
          <tbody>
            {resource.value.map((item) => (
              <tr key={item.id}>
                <td><strong>{item.name}</strong>{item.tags.length>0 && item.domain !== "monitorbot-synthetic" && <small>{item.tags.map(display).join(" · ")}</small>}{item.skillRef && <details><summary>技能详情{item.version ? " · v"+item.version : ""}</summary><code>{item.skillRef}</code></details>}</td>
                <td data-label="业务">{display(item.domain)}<small>{display(item.objectType)}</small></td>
                <td data-label="范围">{item.scope || "—"}</td>
                <td data-label="来源">{display(item.sourceType) || "—"}</td>
                <td data-label="时效">{item.freshnessSeconds == null ? "未知" : item.freshnessSeconds % 60 === 0 ? item.freshnessSeconds/60 + " 分钟" : item.freshnessSeconds + " 秒"}</td>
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
        {canReview && waitingReviewItems.length > 1 && <details className="review-order-details">
          <summary>审核顺序</summary>
          <div className="review-order-body">
            <fieldset>
              <legend>待审核配置顺序</legend>
              <label><input type="radio" name="review-order" value="rules-first"
                checked={reviewOrder === "rules-first"} onChange={() => setReviewOrder("rules-first")} />提醒规则优先</label>
              <label><input type="radio" name="review-order" value="collectors-first"
                checked={reviewOrder === "collectors-first"} onChange={() => setReviewOrder("collectors-first")} />采集方式优先</label>
            </fieldset>
          </div>
        </details>}
        {canReview && waitingReviewItems.length > 0 && <div className="review-queue-status" role="status">
          <span>待审核 {waitingReviewItems.length} 项{waitingReviewItems[0]
            ? ` · 下一项：${waitingReviewItems[0].kind === "rules" ? "提醒规则" : "采集方式"} · ${reviewObjectType(waitingReviewItems[0])} · v${waitingReviewItems[0].currentVersion}`
            : " · 当前没有待审核配置"}</span>
          {reviewAdvance && waitingReviewItems.length > 0 && (
            <div className="review-advance-prompt">
              <p>已提交“{reviewAdvance.kind === "rules" ? "提醒规则" : "采集方式"} · {reviewAdvance.name} · v{reviewAdvance.version}”的审核。确认后再处理下一项。</p>
              <button className="button button-secondary" type="button" onClick={() => setReviewAdvance(null)}>继续审核下一项</button>
            </div>
          )}
        </div>}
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
            .filter((candidate) => candidate.status === "APPROVED" && candidate.version !== item.runningVersion && !dedicated
              && (!(canActivate || canResumeApproved) || candidate.version !== item.approvedVersion))
            .sort((left, right) => right.version - left.version);
          const selectedRollbackVersion = rollbackVersions.some(v=>String(v.version)===rollbackTargets[reviewKey])
            ? rollbackTargets[reviewKey]! : String(rollbackVersions[0]?.version ?? "");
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
              <div className="review-version"><span>审核对象 · {display(reviewObjectType(item))}</span><strong>v{item.currentVersion}</strong></div>
              {version?.reuse && <ReuseEvidence version={version} collectors={reviewItems}
                running={item.runningVersion} active={item.status === "ACTIVE"} />}
              {association.requestIds.length > 0 && (
                <div className="review-association">
                  <span>试跑需求 · {association.requestIds.map(id=>requestList.find(r=>r.id===id)?.title ?? id.slice(0,8)).join("、")}</span>
                  {version?.reuse ? <span>采集方式已复用，无需为此规则启用其他采集器。</span> : association.peer
                    ? <span>关联{association.peer.kind === "rules" ? "规则" : "采集方式"}：{association.peer.name} · v{association.peer.currentVersion}</span>
                    : <span>{association.ambiguous ? "存在多个候选配置，无法唯一关联" : "未找到同需求、同能力和同对象的对应配置"}</span>}
                </div>
              )}
              {item.approvedVersion != null && <p className="review-running-version">已批准 v{item.approvedVersion} · {item.runningVersion == null ? "尚未启用" : (item.status === "ACTIVE" ? "运行版本" : "暂停版本") + " v" + item.runningVersion}</p>}

              {item.kind === "rules" && version?.skillSnapshot && (
                <details className="skill-guidance-review">
                  <summary>审核 Skill 指引 v{version.skillSnapshot.capabilityVersion}</summary>
                  <p>引用：<code>{version.skillSnapshot.skillRef}</code> · SHA-256：<code>{version.skillSnapshot.contentSha256.slice(0, 16)}</code></p>
                  <pre>{version.skillSnapshot.content}</pre>
                </details>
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
                      title={reviewDisabledReason}
                      onClick={() => submitReview("reject")}>退回</button>
                    <button className="button button-primary" disabled={reviewDisabled || staleSelection}
                      title={reviewDisabledReason}
                      onClick={() => submitReview("approve")}>批准版本</button>
                  </div>
                )}
                {isAdmin && canActivate && (
                  <button className="button button-secondary" disabled={!isAdmin || busyId === item.id}
                    title={!isAdmin ? "启用配置仅对管理员开放；规则还要求数据能力与采集器已启用" : undefined}
                    onClick={() => void perform(item.id, () => monitorApi.configurationAction(item.kind, item, "activate"),
                      version?.reuse ? "首批验证通过，规则已启用" : "启用请求已提交")}>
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
              {canOperate && !dedicated && <ConfigurationVersionEditor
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

  function renderEvents() {
    const resource = data.events;
    if (resource.state !== "ready") return <LoadState state={resource.state} error={resource.state === "error" ? resource.error : undefined} onRetry={reload} />;
    const selected = eventList.filter(event => eventFilter==="all" || (eventFilter==="active")===activeEvent(event));
    return <section className="panel">
      <div className="list-filters" role="group" aria-label="告警状态">
        {(["all","active","closed"] as const).map(id=><button key={id} aria-pressed={eventFilter===id} onClick={()=>setEventFilter(id)}>
          {{all:"全部",active:"未关闭",closed:"已关闭"}[id]} <span>{{all:eventList.length,active:activeEvents.length,closed:eventList.length-activeEvents.length}[id]}</span>
        </button>)}
      </div>
      {selected.length === 0 && <EmptyState title="暂无符合条件的告警" detail={eventList.length ? "切换状态查看其他告警。" : ""} />}
      <div className="record-list">
        {selected.map(event => <article className="event-row" key={event.id}>
          <StatusPill status={activeEvent(event) ? event.verdict : event.status} />
          <div className="record-main">
            <h3>{event.title}</h3>
            <div className="meta-line">
              {activeEvent(event) && <span>{labelForStatus(event.status)}</span>}
              <span>{formatDate(event.observedAt)}</span>
              <span>{event.evidenceCount} 条证据</span>
              {event.silencedUntil && <span>静默至 {formatDate(event.silencedUntil)}</span>}
            </div>
          </div>
          <button className="button button-quiet" onClick={()=>openEventDetails(event.id)}>查看证据</button>
        </article>)}
      </div>
    </section>;
  }

  function renderNotifications() {
    const resource = data.notifications;
    if (resource.state !== "ready") return <LoadState state={resource.state} error={resource.state === "error" ? resource.error : undefined} onRetry={reload} />;
    const selected = failedOnly ? deliveryProblems : noticeList;
    return <section className="panel">
      <div className="list-filters" role="group" aria-label="送达情况">
        <button aria-pressed={!failedOnly} onClick={()=>setFailedOnly(false)}>全部 <span>{noticeList.length}</span></button>
        <button aria-pressed={failedOnly} onClick={()=>setFailedOnly(true)}>送达异常 <span>{deliveryProblems.length}</span></button>
      </div>
      {selected.length===0 && <EmptyState title={failedOnly?"没有送达异常":"暂无通知"} detail="" />}
      {selected.map(item=><article key={item.id} className="event-row">
        <StatusPill status={item.status}>{deliveryLabel(item.status)}</StatusPill>
        <div className="record-main">
          <h3>{item.title}</h3>
          {item.reason && !item.title.includes(item.reason) && <p>{item.reason}</p>}
          <div className="meta-line">
            <span>{formatDate(item.createdAt)}</span>
            {item.objectRef && !item.title.includes(item.objectRef) && !/^[a-f0-9-]{32,}$/i.test(item.objectRef) && <span>{item.objectRef}</span>}
            {item.evidenceAt && formatDate(item.evidenceAt)!==formatDate(item.createdAt) && <span>证据时间 {formatDate(item.evidenceAt)}</span>}
          </div>
        </div>
        {item.detailsAvailable && <button className="button button-quiet" onClick={()=>openEventDetails(item.eventId)}>查看证据</button>}
      </article>)}
    </section>;
  }

  function renderOverview() {
    const tiles = [
      {name:"运行中规则",value:data.rules.state==="ready"?data.rules.value.filter(r=>r.status==="ACTIVE").length:null,go:()=>navigate("reviews")},
      {name:"未关闭告警",value:data.events.state==="ready"?activeEvents.length:null,go:()=>{setEventFilter("active");navigate("events");}},
      {name:"待补充需求",value:data.requests.state==="ready"?requestList.filter(r=>r.status==="GAPS").length:null,go:()=>navigate("requests")},
      {name:"送达异常",value:data.notifications.state==="ready"?deliveryProblems.length:null,go:()=>{setFailedOnly(true);navigate("notifications");}},
    ];
    return <>
      <div className="overview-stats">
        {tiles.map(tile=><button key={tile.name} onClick={tile.go}><span>{tile.name}</span>
          <strong>{tile.value ?? "—"}</strong></button>)}
      </div>
      <div className="overview-columns">
        <Panel title="最近告警" action={<button className="text-button" onClick={()=>{setEventFilter("all");navigate("events");}}>查看全部</button>}>
          {data.events.state !== "ready" ? <LoadState state={data.events.state} onRetry={reload}/> :
            !eventList.length ? <EmptyState title="暂无告警" detail="" /> :
            eventList.slice(0,5).map(event=><button className="mini-alert" key={event.id} onClick={()=>openEventDetails(event.id)}>
              <span><strong>{event.title}</strong><small>{formatDate(event.observedAt)}</small></span>
              <StatusPill status={activeEvent(event)?event.verdict:event.status}/>
            </button>)}
        </Panel>
        {data.health.state==="ready" ? <HealthBrief health={data.health.value} revision={generation} onOpen={()=>navigate("health")} />
          : <LoadState state={data.health.state} error="健康数据不可用" onRetry={reload}/>}
      </div>
    </>;
  }

  const newItem = (type:NonNullable<typeof editor>) => { setNotice(null); setEditor(type); };
  let pageContent: ReactNode;
  let pageActions: ReactNode;
  if (view === "overview") pageContent = renderOverview();
  else if (view === "requests") {
    if (canOperate) pageActions = <button className="button button-primary" onClick={()=>newItem("request")}><Glyph name="plus"/>新建需求</button>;
    pageContent = <>
      {operation && <div className="operation-banner" role="status">
        <strong>{operationReadError ? "进度读取失败" : "最近操作 · " + labelForStatus(operation.status)}</strong>
        <span>{operationReadError || operation.failureReason}</span>
        {operationReadError && <button className="text-button" onClick={()=>setRetryPoll(n=>n+1)}>重试</button>}
        {["DONE","FAILED","SUBMIT_UNKNOWN"].includes(operation.status) &&
          <button className="text-button" onClick={()=>setOperation(null)}>收起</button>}
      </div>}
      {(data.gaps.state!=="ready" || !!openGaps.length) && <Panel title="待补充">{renderGapList(data.gaps)}</Panel>}
      <section className="panel">{renderRequests(data.requests)}</section>
    </>;
  } else if (view === "capabilities") {
    pageActions = <>
      <button className="button button-quiet" aria-expanded={filterVisible} onClick={()=>setFilterVisible(v=>!v)}>
        {filterVisible ? "收起筛选" : filteredCapabilities ? "已筛选" : "筛选条件"}
      </button>
      {canManagePairs && <button className="button button-quiet" onClick={()=>newItem("sample")}>模拟采集</button>}
      {isAdmin && <button className="button button-primary" onClick={()=>newItem("capability")}><Glyph name="plus"/>登记能力</button>}
    </>;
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
      setCapabilityFilterDraft({});
      filters.current = {};
      void refresh({});
    };
    pageContent = <section className="panel">
        {filterVisible &&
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
          </form>}
          {renderCapabilityList(filteredCapabilities ?? data.capabilities)}
        </section>;
  } else if (view === "reviews") {
    if (canOperate) pageActions = <button className="button button-primary" onClick={()=>newItem("request")}><Glyph name="plus"/>新建需求</button>;
    pageContent = (
      <>
        {actor && canManagePairs && <ConnectionReviewPanel key={draftKey(actor)} scope={draftKey(actor)}
          visible={!chatOpen} target={panelTarget} revision={generation} refresh={() => void refresh()}
          openChat={target => { setReviewTarget(target); navigate("chat"); }}
          openEvent={id => void openEventDetails(id)} />}
        {readOnlyPairs.length>0 && <Panel title="连接监控">
          {readOnlyPairs.map(item=><article className="event-row" key={reviewItemKey(item)}>
            <div className="record-main"><h3>{item.name}</h3>
              <div className="meta-line">{item.kind==="rules"?"规则":"采集器"} · v{item.runningVersion ?? item.currentVersion}</div>
            </div><StatusPill status={item.status}/>
          </article>)}
        </Panel>}
        {(reviewItems.length > 0 || allConfigurations.length === 0 ||
          data.rules.state !== "ready" || data.collectors.state !== "ready") &&
          <section className="panel">{renderReviewList()}</section>}
      </>
    );
  } else if (view === "events") pageContent = renderEvents();
  else if (view === "notifications") pageContent = renderNotifications();
  else pageContent = data.health.state === "ready"
    ? <HealthPage key={draftKey(actor)} health={data.health.value} revision={generation} onOpen={reload} canInspect={canChat}/>
    : <LoadState state={data.health.state} error={data.health.state==="error"?data.health.error:undefined} onRetry={reload}/>;

  function navigate(next: Destination, target?: ReviewAdvance) {
    setPanelTarget(target);
    setDestination(next);
    setNotice(null);
    if (locationView() !== next) history.pushState(null,"","#" + next);
    window.scrollTo(0,0);
    if (next !== "chat") void refresh();
  }

  const toast = notice && <div className={"toast toast-" + notice.kind} role={notice.kind==="error"?"alert":"status"}>
    <p>{notice.text}</p><button onClick={() => setNotice(null)} aria-label="关闭提示">×</button></div>;
  const title = editor==="request"?"登记监控需求":editor==="sample"?"模拟采集":"登记能力";
  const closeEditor = () => { setNotice(null); setEditor(undefined); };
  const saved = () => {
    setEditor(undefined);
    if (editor==="request" && view==="reviews") {
      setDestination("requests");
      history.pushState(null,"","#requests");
      window.scrollTo(0,0);
    }
  };

  return (
    <div className="work-shell">
      <Header view={chatOpen?"chat":view} actor={actor} role={roleLabel({actor})} navigate={navigate}
        canChat={canChat} count={activeEvents.length} busy={busyId!==null || leaving} logout={()=>void logout()}/>
      {!editor && toast}
      {!editor && !selectedEventId && !notice && incoming && destination!=="events" &&
        <div className="toast incoming-alert" role="status">
          <button type="button" onClick={()=>openEventDetails(incoming.id)}>新告警 · {incoming.title}</button>
          <button type="button" aria-label="收起告警提示" onClick={()=>setIncoming(undefined)}>×</button>
        </div>}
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
      {!chatOpen && <div className="work-body">
        <SideNav view={view} navigate={navigate}/>
        <main className="main-area" key={view}>
          <div className="page-heading">
            <h1>{sections[view]}</h1>
            <div className="page-actions">
              {pageActions}
              <button className="refresh-button" disabled={refreshing || busyId!==null} onClick={reload} aria-label="刷新数据" title="刷新数据">
                <Glyph name="refresh"/>
              </button>
            </div>
          </div>
          {pageContent}
        </main>
      </div>}
      {editor && <Dialog title={title} busy={!!busyId} close={closeEditor}>
        <button className="drawer-close" aria-label="关闭表单" disabled={!!busyId} onClick={closeEditor}>×</button>
        {toast}
        <fieldset disabled={busyId!==null}>
          {editor==="request" && canOperate && <RequestForm actor={actor} busy={!!busyId}
            onSubmit={payload=>perform("new-request",()=>monitorApi.createRequest(payload),"需求已登记，可以试跑",saved)}/>}
          {editor==="capability" && isAdmin && <CapabilityForm busy={!!busyId}
            onSubmit={payload=>perform("new-capability",()=>monitorApi.createCapability(payload),"能力已登记",saved)}/>}
          {editor==="sample" && canManagePairs && <SimulatedUserCollectorForm busy={!!busyId}
            onSubmit={payload=>perform("simulated-user-collector",()=>monitorApi.createSimulatedUserCollector(payload),"采集器已创建，请到监控项审核",saved)}/>}
        </fieldset>
      </Dialog>}
          {selectedEventId && (
            <EventDetailDrawer
              key={selectedEventId}
              canOperate={canOperate}
              canSimulate={isAdmin && actor?.authMode === "fixture"}
              refresh={() => void refresh()}
              eventId={selectedEventId}
              canInspectHistory={canOperate || canReview}
              onClose={() => setSelectedEventId(null)}
            />
          )}
    </div>
  );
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
  }) => Promise<boolean>;
}) {
  const requestKey = useSubmissionId();
  const [validationError, setValidationError] = useState<string | null>(null);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    const start = String(values.get("from") ?? "");
    const end = String(values.get("to") ?? "");
    if (!start || !end) return;
    if (["title","description","objectType","scope"].some(key=>!String(values.get(key) ?? "").trim())) {
      setValidationError("请填写完整，内容不能只有空格。");
      return;
    }
    if (!Number.isFinite(Date.parse(start)) || !Number.isFinite(Date.parse(end)) || Date.parse(end) <= Date.parse(start)) {
      setValidationError("结束时间必须晚于开始时间。");
      return;
    }
    setValidationError(null);
    void onSubmit({
      requestId: requestKey(values),
      title: String(values.get("title") ?? "").trim(),
      description: String(values.get("description") ?? "").trim(),
      objectType: String(values.get("objectType") ?? "").trim(),
      scope: String(values.get("scope") ?? "").trim(),
      timeWindow: {
        from: new Date(start).toISOString(),
        to: new Date(end).toISOString(),
      },
    });
  }

  return (
    <Panel title="登记监控需求" description="登记后可试跑，审核通过后再启用。">
      <form className="request-form" onSubmit={submit}>
        <div className="form-row form-row-two">
          <label>需求名称<input name="title" required maxLength={120} placeholder="例如：检查版本发布前的高风险缺陷" /></label>
          <label>业务对象<input name="objectType" required maxLength={120} placeholder="例如：候选版本、缺陷、测试任务" /></label>
        </div>
        <label>监控目标与判断口径<textarea name="description" required rows={3} maxLength={4000} placeholder="描述需要监控的信号、期望发现的问题，以及什么情况应转人工复核。" /></label>
        <div className="form-row form-row-three">
          <label>业务范围<input name="scope" required maxLength={240} placeholder="例如：本周计划发布的版本" /></label>
          <label>开始时间<input type="datetime-local" name="from" required /></label>
          <label>结束时间<input type="datetime-local" name="to" required /></label>
        </div>
        <div className="form-submit">
          <p>{validationError ? <span className="form-error">{validationError}</span> : null}</p>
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

function EventDetailDrawer({
  canOperate, canSimulate, refresh,
  eventId,
  canInspectHistory,
  onClose,
}: {
  canOperate: boolean;
  canSimulate: boolean;
  refresh: () => void;
  eventId: string;
  canInspectHistory: boolean;
  onClose: () => void;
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
  const [result, setResult] = useState("");
  const [saving, setSaving] = useState(false);
  const [reason, setReason] = useState("");
  const [action, setAction] = useState("action");
  const [minutes, setMinutes] = useState("60");

  async function record(actionName: string) {
    if (saving || !canOperate) return;
    setSaving(true);
    setResult("");
    try {
      if (actionName === "simulateRecovery" && canSimulate) {
        const row = (await connectionApi.list()).find((pair) => pair.active && pair.eventId === eventId);
        if (!row) throw new Error("此工单没有关联当前已启用的模拟版本。请核对规则版本。");
        await connectionApi.action(row, "simulateRecovery");
        setResult("已提交模拟连接。填写复评依据后点“运行复评”。");
      } else {
        const outcome = await monitorApi.eventAction(eventId, actionName, reason.trim(), Number(minutes)) as { outcome?: string; reason?: string };
        setResult(actionName === "recheck"
          ? (outcome.outcome === "PASS" ? "复评通过，本次告警已关闭。" : "尚未确认恢复，工单保持打开。")
          : actionName === "recover" && resource.state==="ready" && resource.value.event.objectType==="connection_attempt" ? "已报告恢复，等待复评。" : "处置记录已保存。");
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
    <Dialog side title="事件证据详情" busy={saving} close={onClose}>
        <header className="drawer-header">
          <div><span className="eyebrow">事件证据</span><h2>{resource.state === "ready" ? resource.value.event.title : "事件详情"}</h2></div>
          <button className="drawer-close" onClick={onClose} disabled={saving} aria-label="关闭详情">×</button>
        </header>
        {result && <p className="mb-result" role="status">{result}</p>}
        {resource.state === "loading" && <LoadState state="loading" onRetry={onRetry} />}
        {resource.state === "error" && <LoadState state="error" error={resource.error} onRetry={onRetry} />}
        {resource.state === "ready" && (
          <div className="drawer-content">
            <EvidenceSummary detail={resource.value} />
            {canOperate && resource.value.ticket
              && !["RESOLVED", "CLOSED"].includes(resource.value.ticket.status) && (
              <details className="drawer-action" open={!!resource.value.ticket.recoveryReportedAt}>
                <summary>{resource.value.ticket.recoveryReportedAt ? "已报告恢复，等待复评" : "记录处置"}</summary>
                <form className="mb-recovery" onSubmit={(e) => {
                  e.preventDefault();
                  if (reason.trim()) void record(resource.value.ticket?.recoveryReportedAt ? "recheck" : action);
                }}>
                  {!resource.value.ticket.recoveryReportedAt && <select disabled={saving} aria-label="处置操作" value={action} onChange={(e) => setAction(e.target.value)}>
                    <option value="action">继续跟进</option><option value="review">人工复核</option>
                    <option value="silence">静默告警</option>
                    <option value="recover">{resource.value.event.objectType==="connection_attempt" ? "报告已恢复，等待复评" : "记录恢复并结案"}</option>
                  </select>}
                  {action==="silence" && !resource.value.ticket.recoveryReportedAt && <label>静默时长（分钟）
                    <input type="number" min="1" max="10080" required disabled={saving} value={minutes} onChange={e=>setMinutes(e.target.value)}/>
                  </label>}
                  {resource.value.ticket.recoveryReportedAt && <small>核对报告恢复后的新记录。只有确认连接成功才会关闭告警。</small>}
                  <textarea disabled={saving} aria-label="处置或复评依据" value={reason} onChange={(e) => setReason(e.target.value)}
                    required maxLength={1000} placeholder={resource.value.ticket.recoveryReportedAt ? "填写复评依据，如已重新连接，请核对最新请求" : "填写处置说明"} />
                  <div className="button-group">
                    <button className="button button-primary" disabled={saving || !reason.trim()}>
                      {resource.value.ticket.recoveryReportedAt ? "运行复评" : "保存记录"}</button>
                    {canSimulate && resource.value.ticket.recoveryReportedAt &&
                      <button type="button" className="button button-quiet" disabled={saving} onClick={() => void record("simulateRecovery")}>模拟成功连接</button>}
                  </div>
                </form>
              </details>)}
            <EvidenceDetails detail={resource.value} canInspectHistory={canInspectHistory} />
          </div>
        )}
    </Dialog>
  );
}

function EvidenceSummary({ detail }: { detail: EventDetail }) {
  const { event, ticket, notifications } = detail;
  const { latest, reason, rows, total, missing } = evidencePreview(detail);
  const silenced = ticket?.silencedUntil || event.silencedUntil;
  const notice = notifications[0];
  return <section className="drawer-summary">
    <div className="drawer-status">
      <StatusPill status={event.verdict} />
      {event.severity && <span>{display(event.severity)}优先级</span>}
      <StatusPill status={ticket?.status ?? event.status} />
      <span>{latest ? "最近研判 " + formatDate(latest.createdAt) : "最近发现 " + formatDate(event.observedAt)}</span>
    </div>
    {silenced && <p>静默至 {formatDate(silenced)}</p>}
    {notice && <p>站内通知 · {deliveryLabel(notice.status)}</p>}
    {reason && <p>{reason}</p>}
    <h3>{ticket?.recoveryReportedAt && !total ? "复评依据" : latest ? "本次依据" : "近期证据"}{total > 0 && <span>{total > rows.length ? "显示 " + rows.length + " / " : ""}{total} 条</span>}</h3>
    {rows.map(row => <div className="evidence-line" key={row.id}>
      <time dateTime={row.at}>{formatDate(row.at, true)}</time>
      <span>{row.text}</span>
    </div>)}
    {missing > 0 ? <p>当前列表未包含其中 {missing} 条证据。</p>
      : !total && <p>{ticket?.recoveryReportedAt && detail.evidence.length
          ? "本次复评没有新证据。此前的连接记录可在下方「查看原始证据」中找到。"
          : "本次暂无可见证据。"}</p>}
  </section>;
}

const actionLabels: Record<string, string> = {
  REPORT_RECOVERY: "报告恢复", RECHECK: "复评", START: "继续跟进", ACKNOWLEDGE: "人工复核",
  SILENCE: "静默事件", RESOLVE: "记录恢复", REOPEN: "重新打开", COMMENT: "备注",
};

function EvidenceDetails({ detail, canInspectHistory }: { detail: EventDetail; canInspectHistory: boolean }) {
  const { event, evidence, ticket, verdicts, actions, notifications } = detail;
  return <div className="drawer-details">
    <details>
      <summary>查看原始证据 · {evidence.length} 条</summary>
      <div className="evidence-detail">
        <small>事件编号 {event.id}</small>
        {event.ruleVersion != null && <small>规则 v{event.ruleVersion}</small>}
      </div>
      {evidence.map(item => <article className="evidence-detail" key={item.id}>
        <strong>{item.title}</strong> · {formatDate(item.observedAt)}
        {item.excerpt && <p>{item.excerpt}</p>}
        <small>证据编号 {item.id}</small>
        {item.source && <small>来源 {item.source}</small>}
        {item.version != null && <small>版本 {item.version}</small>}
      </article>)}
    </details>
    {(verdicts.length > 0 || (canInspectHistory && (ticket || actions.length > 0 || notifications.length > 0))) &&
      <details>
        <summary>{canInspectHistory ? "研判与处置记录" : "研判记录"}</summary>
        {canInspectHistory && ticket && <div className="evidence-detail">
          <strong>处置工单</strong> · {labelForStatus(ticket.status)}
          {ticket.title && ticket.title !== event.title && <p>{ticket.title}</p>}
          <small>工单编号 {ticket.id}</small>
          <small>负责人 {ticket.assignee || "待分配"} · 更新于 {formatDate(ticket.updatedAt)}</small>
        </div>}
        {canInspectHistory && actions.map(item => <article className="evidence-detail" key={item.id}>
          <strong>{actionLabels[item.action] ?? item.action}</strong> · {item.actorName} · {formatDate(item.createdAt)}
          <p>{item.reason}</p>
        </article>)}
        {verdicts.map((item, index) => <article className="evidence-detail" key={index}>
          <StatusPill status={item.status} /> {formatDate(item.createdAt)}
          <p>{item.reason}</p>
          <small>{item.ruleVersion != null && "规则 v" + item.ruleVersion + " · "}关联证据 {item.evidenceIds.length} 条</small>
        </article>)}
        {canInspectHistory && notifications.map(item => <article className="evidence-detail" key={item.id}>
          <strong>通知</strong> · {deliveryLabel(item.status)} · {formatDate(item.createdAt)}
          <p>{item.title}</p>
        </article>)}
      </details>}
  </div>;
}
