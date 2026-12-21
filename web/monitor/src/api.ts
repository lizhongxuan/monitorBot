import type {
  ApiList,
  AuthOptions,
  Capability,
  ConfigurationKind,
  ConfigurationVersionDraft,
  EventDetail,
  Gap,
  Health,
  MonitorEvent,
  MonitorRequest,
  MonitorRequestDetail,
  Notification,
  Operation,
  RequestClarificationResult,
  ReusedCollectorSelection,
  ReviewedConfiguration,
  RulePreviewResult,
  Session,
} from "./types";

let csrfToken: string | undefined;
let authRevision = 0;

/** A transport failure is distinct from a server response, a timeout or a caller cancellation. */
export class MonitorConnectionError extends Error {}

export class MonitorApiError extends Error {
  status: number;

  readonly code: string | undefined;

  constructor(status: number, message: string, code?:string) {
    super(message);
    this.name = "MonitorApiError";
    this.status = status;
    this.code = code;
  }
}

export interface MonitorRequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface CapabilityFilters {
  domain?: string;
  objectType?: string;
  tag?: string;
  status?: "AVAILABLE" | "LIMITED" | "UNAVAILABLE";
}

type ApiInit = RequestInit & MonitorRequestOptions;

function requestFailure(error: unknown, signal?: AbortSignal, timeoutSignal?: AbortSignal): Error {
  if (timeoutSignal?.aborted) return new MonitorApiError(408, "请求超时，请稍后重试。");
  if (signal?.aborted) {
    if (signal.reason instanceof Error) return signal.reason;
    const cancelled = new Error("请求已取消。");
    cancelled.name = "AbortError";
    return cancelled;
  }
  return new MonitorConnectionError("连不上这台电脑上的 MonitorBot。请确认应用已启动，再试一次。", { cause: error });
}

export const LEGACY_SEND_REJECTED = "这条消息没发出。请刷新页面后重新发送。";

function errorDetail(body: unknown, status: number): string {
  if (status >= 500) return "服务暂时不可用，请稍后重试。";
  if (body && typeof body === "object") {
    const value = body as Record<string, unknown>;
    const nestedError = value.error && typeof value.error === "object"
      ? value.error as Record<string, unknown>
      : {};
    const detail = typeof value.message === "string"
      ? value.message
      : typeof nestedError.message === "string"
        ? nestedError.message
        : typeof value.error === "string"
          ? value.error
          : undefined;
    // An older local server can still reject a send during an upgrade.
    if (status === 409 && detail?.startsWith("当前只能查询本项目的告警、任务或运行中的监控"))
      return LEGACY_SEND_REJECTED;
    if (detail) return detail.slice(0, 300);
  }
  return "请求失败（HTTP " + status + "）";
}

export async function request<T>(path: string, init: ApiInit = {}): Promise<T> {
  // Retest I P2: writes had no default timeout, so a stuck server left a button on 保存中… for good.
  const { timeoutMs = (init.method ?? "GET").toUpperCase() === "GET" ? 15000 : 120000, signal, headers: initHeaders, ...rest } = init;
  if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647)) {
    throw new RangeError("timeoutMs 必须是 1 至 2147483647 之间的整数。");
  }
  const timeoutSignal = timeoutMs === undefined ? undefined : AbortSignal.timeout(timeoutMs);
  const requestSignal = signal && timeoutSignal
    ? AbortSignal.any([signal, timeoutSignal])
    : signal ?? timeoutSignal;
  const method = (rest.method ?? "GET").toUpperCase();
  const headers = new Headers(initHeaders);
  if (!headers.has("Accept")) headers.set("Accept", "application/json");
  if (typeof rest.body === "string" && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  if (!["GET", "HEAD", "OPTIONS"].includes(method) && csrfToken && !headers.has("x-csrf-token")) {
    headers.set("x-csrf-token", csrfToken);
  }

  const revision = authRevision;
  let response: Response;
  try {
    response = await fetch(path, {
      ...rest,
      credentials: "same-origin",
      headers,
      ...(requestSignal ? { signal: requestSignal } : {}),
    });
  } catch (error) {
    throw requestFailure(error, signal, timeoutSignal);
  }

  let bodyText: string;
  try {
    bodyText = await response.text();
  } catch (error) {
    throw requestFailure(error, signal, timeoutSignal);
  }
  let body: unknown;
  try {
    body = bodyText ? JSON.parse(bodyText) : undefined;
  } catch {
    body = undefined;
  }

  if (response.status === 401 && revision === authRevision) csrfToken = undefined;
  if (!response.ok) {
    const code=(body as {error?:{code?:unknown}}|null)?.error?.code;
    throw new MonitorApiError(response.status, errorDetail(body, response.status), typeof code==="string" ? code : undefined);
  }
  if (bodyText && body === undefined) throw new Error("服务返回的数据格式不正确。");

  return body as T;
}

// P0-1: the start-up link carries ?launch=<token>. It is exchanged once for the
// HttpOnly cookie that confirmations need, then removed from the address bar.
async function claimLaunchToken(): Promise<boolean> {
  if (typeof window === "undefined" || !window.location?.search) return false;
  const url = new URL(window.location.href);
  const token = url.searchParams.get("launch");
  if (!token) return false;
  url.searchParams.delete("launch");
  window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
  // Retest I P2: a server that is still starting (5xx, network) gets two more tries before the page gives up;
  // a refused token (403: spent or wrong) is final.
  for (let i = 0; i < 3; i++) {
    try {
      const claimed = await request<{ confirmReady?: boolean }>("/api/monitor/session/claim", { method: "POST", body: JSON.stringify({ token }) });
      return claimed?.confirmReady === true;
    } catch (e) {
      if (e instanceof MonitorApiError && e.status < 500) return false;
      await new Promise(r => setTimeout(r, 500 * 2 ** i));
    }
  }
  return false;
}

async function collection<T>(path: string, options?: MonitorRequestOptions): Promise<ApiList<T>> {
  const response = await request<unknown>(path, options);
  if (Array.isArray(response)) {
    return { items: response as T[] };
  }
  if (response && typeof response === "object" && Array.isArray((response as { items?: unknown }).items)) {
    return response as ApiList<T>;
  }
  throw new Error("服务返回的数据格式不符合集合合同。");
}

export const monitorApi = {
  authOptions: (options?: MonitorRequestOptions) => request<AuthOptions>("/api/monitor/auth/options", options),
  fixtureLogin: async (identityId: string, options?: MonitorRequestOptions) => {
    const revision = ++authRevision;
    const session = await request<Session>("/api/monitor/fixture-login", { ...options, method: "POST", body: JSON.stringify({ identityId }) });
    if (revision === authRevision) csrfToken = session.csrfToken;
    return session;
  },
  session: async (options?: MonitorRequestOptions) => {
    const revision = ++authRevision;
    const session = await request<Session>("/api/monitor/session", options);
    if (revision === authRevision) csrfToken = session.csrfToken;
    // The session was read before the claim, so a successful claim updates it here.
    if (await claimLaunchToken()) session.confirmReady = true;
    return session;
  },
  logout: async (options?: MonitorRequestOptions) => {
    await request<void>("/api/monitor/logout", { ...options, method: "POST" });
    ++authRevision;
    csrfToken = undefined;
  },
  requests: (options?: MonitorRequestOptions) => collection<MonitorRequest>("/api/monitor/requests", options),
  requestDetails: (id: string, options?: MonitorRequestOptions) => request<MonitorRequestDetail>(
    "/api/monitor/requests/" + encodeURIComponent(id), options,
  ),
  capabilities: (filters: CapabilityFilters = {}, options?: MonitorRequestOptions) => {
    const query = new URLSearchParams();
    for (const key of ["domain", "objectType", "tag", "status"] as const) {
      const value = filters[key]?.trim();
      if (value) query.set(key, value);
    }
    const suffix = query.size > 0 ? "?" + query.toString() : "";
    return collection<Capability>("/api/monitor/capabilities" + suffix, options);
  },
  gaps: (options?: MonitorRequestOptions) => collection<Gap>("/api/monitor/gaps", options),
  rules: (options?: MonitorRequestOptions) => collection<ReviewedConfiguration>("/api/monitor/rules", options),
  previewRule: (id: string, version: number, options?: MonitorRequestOptions) => request<RulePreviewResult>(
    "/api/monitor/rules/" + encodeURIComponent(id) + "/preview?version=" + encodeURIComponent(String(version)), options,
  ),
  collectors: (options?: MonitorRequestOptions) => collection<ReviewedConfiguration>("/api/monitor/collectors", options),
  events: (options?: MonitorRequestOptions) => collection<MonitorEvent>("/api/monitor/events", options),
  viewEvent: (id: string, version: number) => request<{ viewed: true }>("/api/monitor/events/" + encodeURIComponent(id) + "/view", {
    method: "POST", body: JSON.stringify({ version }),
  }),
  eventDetails: (id: string, options?: MonitorRequestOptions) => request<EventDetail>("/api/monitor/events/" + encodeURIComponent(id), options),
  notifications: (options?: MonitorRequestOptions) => collection<Notification>("/api/monitor/notifications", options),
  health: (options?: MonitorRequestOptions) => request<Health>("/api/monitor/health", options),

  createRequest: (payload: {
    requestId: string;
    title: string;
    description: string;
    objectType: string;
    scope: string;
    timeWindow: { from: string; to: string };
  }, options?: MonitorRequestOptions) => request<MonitorRequest>("/api/monitor/requests", {
    ...options,
    method: "POST",
    body: JSON.stringify(payload),
  }),

  createCapability: (payload: {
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
  }, options?: MonitorRequestOptions) => request<Capability>("/api/monitor/capabilities", {
    ...options,
    method: "POST",
    body: JSON.stringify(payload),
  }),

  createSimulatedUserCollector: (payload: { requestId: string; userId: string; cadenceSeconds: number }, options?: MonitorRequestOptions) =>
    request<{
      capability: { id: string; name: string; objectType: string };
      collector: { id: string; name: string; status: string; currentVersion: number };
      reviewRequired: boolean;
    }>("/api/monitor/simulated-user-collectors", {
      ...options,
      method: "POST",
      body: JSON.stringify(payload),
    }),

  runTrial: (id: string, requestId: string, options?: MonitorRequestOptions) => request<Operation>(
    "/api/monitor/requests/" + encodeURIComponent(id) + "/trials",
    { ...options, method: "POST", body: JSON.stringify({ requestId }) },
  ),

  clarifyRequest: (id: string, requestId: string, answer: string, options?: MonitorRequestOptions) => request<RequestClarificationResult>(
    "/api/monitor/requests/" + encodeURIComponent(id) + "/clarifications",
    { ...options, method: "POST", body: JSON.stringify({ requestId, answer }) },
  ),

  recheckGap: (id: string, requestId: string, expectedVersion: number, options?: MonitorRequestOptions) => request<Operation>(
    "/api/monitor/gaps/" + encodeURIComponent(id) + "/rechecks",
    { ...options, method: "POST", body: JSON.stringify({ requestId, expectedVersion }) },
  ),

  review: (
    kind: "rules" | "collectors",
    item: ReviewedConfiguration,
    decision: "approve" | "reject",
    comment: string,
    reusedCollector?: ReusedCollectorSelection,
    options?: MonitorRequestOptions,
  ) => {
    const path = "/api/monitor/" + kind + "/" + encodeURIComponent(item.id)
      + "/versions/" + encodeURIComponent(String(item.currentVersion)) + "/reviews";
    return request<unknown>(path, {
      ...options,
      method: "POST",
      body: JSON.stringify({
        requestId: crypto.randomUUID(),
        decision,
        comment,
        expectedVersion: item.currentVersion,
        ...(reusedCollector ? { reusedCollector } : {}),
      }),
    });
  },

  createConfigurationVersion: (
    kind: ConfigurationKind,
    item: ReviewedConfiguration,
    draft: ConfigurationVersionDraft,
    options?: MonitorRequestOptions,
  ) => request<unknown>("/api/monitor/" + kind + "/" + encodeURIComponent(item.id) + "/versions", {
    ...options,
    method: "POST",
    body: JSON.stringify({
      requestId: crypto.randomUUID(),
      expectedVersion: item.currentVersion,
      name: item.name,
      definition: draft.definition,
      ...(draft.severity !== undefined ? { severity: draft.severity } : {}),
      ...(draft.skillRef !== undefined ? { skillRef: draft.skillRef } : {}),
      ...(draft.notificationPolicy !== undefined ? { notificationPolicy: draft.notificationPolicy } : {}),
      ...(draft.credentialRef !== undefined ? { credentialRef: draft.credentialRef } : {}),
      ...(draft.cadenceSeconds !== undefined ? { cadenceSeconds: draft.cadenceSeconds } : {}),
    }),
  }),

  startDigest: (id:string, first?:DigestDecision) => request<{taskId:string}|{declined:true}>("/api/monitor/github-digests/"+encodeURIComponent(id), {
    method:"POST",body:JSON.stringify({first}),
  }),
  switchBranch: (id:string, revision:string, branch:string|null) =>
    request<{repo:string;branch:string|null;revision:string}>("/api/monitor/rules/"+encodeURIComponent(id)+"/watch", {
      method:"POST",body:JSON.stringify({requestId:crypto.randomUUID(),revision,action:"switchBranch",branch}),
    }),

  watchAction: (id: string, revision: string, action: import("./types").WatchAction) =>
    request<unknown>("/api/monitor/rules/" + encodeURIComponent(id) + "/watch", {
      method: "POST", body: JSON.stringify({requestId: crypto.randomUUID(), revision, action}),
    }),

  configurationAction: (
    kind: "rules" | "collectors",
    item: ReviewedConfiguration,
    action: "activate" | "pause" | "rollback",
    targetVersion?: number,
    options?: MonitorRequestOptions,
  ) => request<unknown>(
    "/api/monitor/" + kind + "/" + encodeURIComponent(item.id) + "/actions",
    { ...options, method: "POST", body: JSON.stringify({
      requestId: crypto.randomUUID(),
      expectedVersion: item.currentVersion,
      action,
      ...(targetVersion !== undefined ? { targetVersion } : {}),
    }) },
  ),

  eventAction: (id: string, action: string, reason: string, silenceMinutes = 60, options?: MonitorRequestOptions) => request<unknown>(
    "/api/monitor/events/" + encodeURIComponent(id) + "/actions",
    // Tool final audit P2-16: "falsePositive" is a close that says the alert was a false alarm (counted on its rule).
    { ...options, method: "POST", body: JSON.stringify({ action: action === "falsePositive" ? "close" : action, reason, requestId: crypto.randomUUID(),
      ...(action === "silence" ? { silenceMinutes } : {}), ...(action === "falsePositive" ? { falsePositive: true } : {}) }) },
  ),

  operation: (id: string, options?: MonitorRequestOptions) => request<Operation>("/api/monitor/operations/" + encodeURIComponent(id), options),
};

import type { DigestDecision, ChatDecision, ChatDetail, ChatPage, ChatSummary, ChatTask, SendChatBody } from "./chat-contract";

const chatPath = "/api/monitor/chats";
const cursor = (before?: string) => before ? "?before=" + encodeURIComponent(before) : "";
export const chatApi = {
  stream: (id: string, turn: string) => new EventSource(chatPath + "/" + encodeURIComponent(id) + "/stream/" + encodeURIComponent(turn)),
  pin: (chatId?:string) => request<{chatId:string|null}>(chatPath+"/pin", {
    method:"POST",body:JSON.stringify({chatId}),
  }),
  resume: (bot:string,preferred:string) => {
    const query=new URLSearchParams();
    if(bot) query.set("bot",bot);
    if(preferred) query.set("preferred",preferred);
    return request<{chat:ChatDetail|null}>(chatPath+"/resume?"+query);
  },
  list: (before?: string) => request<ChatPage<ChatSummary> & { pendingGoals?: number }>(chatPath + cursor(before)),
  history: (id: string, before?: string, pendingRequestId?: string) => {
    const query = new URLSearchParams();
    if (before) query.set("before", before);
    if (pendingRequestId) query.set("pendingRequestId", pendingRequestId);
    return request<ChatDetail>(chatPath + "/" + encodeURIComponent(id) + (query.size ? "?" + query : ""));
  },
  send: (body: SendChatBody) => request<ChatDetail>(chatPath + "/messages", {
    method: "POST", body: JSON.stringify(body), timeoutMs: 65_000,
    ...(body.attachments ? { mode: "same-origin", redirect: "error" } : {}),
  }),
  retryPlan: (id: string, turnId: string, version: number) => request<ChatDetail>(chatPath + "/" + encodeURIComponent(id) + "/retry-plan", {
    method: "POST", body: JSON.stringify({turnId,version}),
  }),
  respond: (id: string, body: ChatDecision) => request<ChatDetail>(chatPath + "/" + encodeURIComponent(id) + "/respond", {
    method: "POST", body: JSON.stringify(body), timeoutMs: 65_000,
  }),
  refresh: (id: string) => request<ChatDetail>(chatPath + "/" + encodeURIComponent(id) + "/refresh", {
    method: "POST", body: "{}", timeoutMs: 65_000,
  }),
  tasks: (before?: string, status?: "active" | "ended") => {
    const query = new URLSearchParams();
    if (before) query.set("before", before);
    if (status) query.set("status", status);
    return request<ChatPage<ChatTask>>(chatPath + "/tasks" + (query.size ? "?" + query : ""));
  },
  task: (id: string) => request<ChatTask>(chatPath + "/tasks/" + encodeURIComponent(id)),
};

export type OwnerConstraintKind =
  | "no_remind"
  | "no_suggest"
  | "no_execute"
  | "stop_check"
  | "stop_follow"
  | "no_store_category";

export type OwnerConstraintScopeType =
  | "global"
  | "project"
  | "task"
  | "local_case"
  | "topic";

export type OwnerConstraintStatus = "active" | "revoked" | "expired";

export interface OwnerConstraintItem {
  id: string;
  kind: OwnerConstraintKind;
  scopeType: OwnerConstraintScopeType;
  scopeRef: string;
  subject: string;
  quote: string;
  chatId?: string | null;
  turnId?: string | null;
  expiresAt: string | null;
  exceptionOnceRef?: string | null;
  exceptionOnceUsedAt?: string | null;
  status: OwnerConstraintStatus;
  version: number;
  revokedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export type MemoryExposureTargetType = "chat_turn" | "task_attempt" | "local_case";

export interface MemoryExposureEntry {
  id: string;
  topic?: string;
  category?: "fact" | "preference" | "decision" | "inference";
  version?: number;
  project?: string;
  reason?: string;
  [key: string]: unknown;
}

export interface MemoryExposureRecord {
  id: string;
  targetType: MemoryExposureTargetType;
  targetId: string;
  revision: number;
  memoryEpoch: number;
  candidates: MemoryExposureEntry[];
  injected: MemoryExposureEntry[];
  cited: MemoryExposureEntry[];
  createdAt: string;
}

export interface TodayAttentionDecision {
  id: string;
  task_id: string;
  task_revision: number;
  action: string;
  state: string;
  expires_at: string;
  created_at: string;
}

export interface TodayAttentionDeadline {
  id: string;
  chat_id: string;
  state: string;
  due_at: string | null;
  until_at: string | null;
  next_at: string | null;
  problem: string | null;
}

export interface TodayAttentionCandidate {
  id: string;
  source_kind: string;
  account_ref: string;
  external_id: string;
  sender_id: string;
  sender_name: string;
  is_owner: boolean;
  raw_ref: string;
  raw_excerpt: string;
  model_reason: string | null;
  user_corrected: boolean;
  source_at: string | null;
  created_at: string;
}

export interface TodayAttentionCoverageGap {
  grant_id: string;
  account_ref: string;
  resource_id: string;
  last_status: "partial_page" | "disconnected" | "unauthorized";
  last_checked_at: string | null;
  last_error: string | null;
}

export interface TodayAttentionView {
  decisions: TodayAttentionDecision[];
  deadlines: TodayAttentionDeadline[];
  candidates: TodayAttentionCandidate[];
  coverageGaps: TodayAttentionCoverageGap[];
}

export async function listOwnerConstraints(options?: MonitorRequestOptions): Promise<OwnerConstraintItem[]> {
  const res = await request<
    OwnerConstraintItem[] | { items?: OwnerConstraintItem[]; constraints?: OwnerConstraintItem[] }
  >("/api/monitor/constraints", options);
  if (Array.isArray(res)) return res;
  if (res && typeof res === "object") {
    if (Array.isArray(res.items)) return res.items;
    if (Array.isArray(res.constraints)) return res.constraints;
  }
  return [];
}

export async function revokeOwnerConstraint(id: string, options?: MonitorRequestOptions): Promise<void> {
  await request<unknown>("/api/monitor/constraints/" + encodeURIComponent(id) + "/revoke", {
    ...options,
    method: "POST",
    body: "{}",
  });
}

export async function getMemoryExposures(
  targetType: MemoryExposureTargetType,
  targetId: string,
  options?: MonitorRequestOptions,
): Promise<MemoryExposureRecord[]> {
  const query = new URLSearchParams({ targetType, targetId });
  const res = await request<
    MemoryExposureRecord[] | { items?: MemoryExposureRecord[]; exposures?: MemoryExposureRecord[] }
  >("/api/monitor/memory/exposures?" + query.toString(), options);
  if (Array.isArray(res)) return res;
  if (res && typeof res === "object") {
    if (Array.isArray(res.items)) return res.items;
    if (Array.isArray(res.exposures)) return res.exposures;
  }
  return [];
}

export function getTodayAttention(options?: MonitorRequestOptions): Promise<TodayAttentionView> {
  return request<TodayAttentionView>("/api/monitor/today-attention", options);
}
