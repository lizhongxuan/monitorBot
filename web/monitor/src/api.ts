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
  Notification,
  Operation,
  ReviewedConfiguration,
  Session,
} from "./types";

let csrfToken: string | undefined;

export class MonitorApiError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "MonitorApiError";
    this.status = status;
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  let response: Response;
  try {
    const method = (init.method ?? "GET").toUpperCase();
    response = await fetch(path, {
      ...init,
      credentials: "same-origin",
      headers: {
        Accept: "application/json",
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...(!["GET", "HEAD", "OPTIONS"].includes(method) && csrfToken ? { "x-csrf-token": csrfToken } : {}),
        ...init.headers,
      },
    });
  } catch {
    throw new Error("无法连接监控服务，请确认 API 正在运行后重试。");
  }

  const bodyText = await response.text();
  let body: unknown;
  try {
    body = bodyText ? JSON.parse(bodyText) : undefined;
  } catch {
    body = undefined;
  }

  if (!response.ok) {
    const value = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
    const nestedError = value.error && typeof value.error === "object" ? value.error as Record<string, unknown> : {};
    const detail = response.status >= 500
      ? "服务暂时不可用，请稍后重试。"
      : typeof value.message === "string"
        ? value.message
        : typeof nestedError.message === "string"
          ? nestedError.message
        : typeof value.error === "string"
          ? value.error
          : "请求失败（HTTP " + response.status + "）";
    throw new MonitorApiError(response.status, detail);
  }

  return body as T;
}

async function collection<T>(path: string): Promise<ApiList<T>> {
  const response = await request<unknown>(path);
  if (Array.isArray(response)) {
    return { items: response as T[] };
  }
  if (response && typeof response === "object" && Array.isArray((response as { items?: unknown }).items)) {
    return response as ApiList<T>;
  }
  throw new Error("服务返回的数据格式不符合集合合同。");
}

export const monitorApi = {
  authOptions: () => request<AuthOptions>("/api/monitor/auth/options"),
  fixtureLogin: async (identityId: string) => {
    const session = await request<Session>("/api/monitor/fixture-login", { method: "POST", body: JSON.stringify({ identityId }) });
    csrfToken = session.csrfToken;
    return session;
  },
  session: async () => {
    const session = await request<Session>("/api/monitor/session");
    csrfToken = session.csrfToken;
    return session;
  },
  logout: async () => {
    await request<void>("/api/monitor/logout", { method: "POST" });
    csrfToken = undefined;
  },
  requests: () => collection<MonitorRequest>("/api/monitor/requests"),
  capabilities: () => collection<Capability>("/api/monitor/capabilities"),
  gaps: () => collection<Gap>("/api/monitor/gaps"),
  rules: () => collection<ReviewedConfiguration>("/api/monitor/rules"),
  collectors: () => collection<ReviewedConfiguration>("/api/monitor/collectors"),
  events: () => collection<MonitorEvent>("/api/monitor/events"),
  eventDetails: (id: string) => request<EventDetail>("/api/monitor/events/" + encodeURIComponent(id)),
  notifications: () => collection<Notification>("/api/monitor/notifications"),
  health: () => request<Health>("/api/monitor/health"),

  createRequest: (payload: {
    requestId: string;
    title: string;
    description: string;
    objectType: string;
    scope: string;
    timeWindow: { from: string; to: string };
  }) => request<MonitorRequest>("/api/monitor/requests", {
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
  }) => request<Capability>("/api/monitor/capabilities", {
    method: "POST",
    body: JSON.stringify(payload),
  }),

  runTrial: (id: string, requestId: string) => request<Operation>(
    "/api/monitor/requests/" + encodeURIComponent(id) + "/trials",
    { method: "POST", body: JSON.stringify({ requestId }) },
  ),

  recheckGap: (id: string, requestId: string) => request<Operation>(
    "/api/monitor/gaps/" + encodeURIComponent(id) + "/rechecks",
    { method: "POST", body: JSON.stringify({ requestId }) },
  ),

  review: (kind: "rules" | "collectors", item: ReviewedConfiguration, decision: "approve" | "reject", comment: string) => {
    const path = "/api/monitor/" + kind + "/" + encodeURIComponent(item.id)
      + "/versions/" + encodeURIComponent(String(item.currentVersion)) + "/reviews";
    return request<unknown>(path, {
      method: "POST",
      body: JSON.stringify({
        requestId: crypto.randomUUID(),
        decision,
        comment,
        expectedVersion: item.currentVersion,
      }),
    });
  },

  createConfigurationVersion: (
    kind: ConfigurationKind,
    item: ReviewedConfiguration,
    draft: ConfigurationVersionDraft,
  ) => request<unknown>("/api/monitor/" + kind + "/" + encodeURIComponent(item.id) + "/versions", {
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

  configurationAction: (
    kind: "rules" | "collectors",
    item: ReviewedConfiguration,
    action: "activate" | "pause" | "rollback",
    targetVersion?: number,
  ) => request<unknown>(
    "/api/monitor/" + kind + "/" + encodeURIComponent(item.id) + "/actions",
    { method: "POST", body: JSON.stringify({
      requestId: crypto.randomUUID(),
      expectedVersion: item.currentVersion,
      action,
      ...(targetVersion !== undefined ? { targetVersion } : {}),
    }) },
  ),

  eventAction: (id: string, action: string, reason: string) => request<unknown>(
    "/api/monitor/events/" + encodeURIComponent(id) + "/actions",
    { method: "POST", body: JSON.stringify({ action, reason, requestId: crypto.randomUUID() }) },
  ),

  operation: (id: string) => request<Operation>("/api/monitor/operations/" + encodeURIComponent(id)),
};
