import { request } from "../api";
import type {
  OmbAttachment,
  OmbBot,
  OmbConfig,
  OmbConnectorItem,
  OmbContextBreakdown,
  OmbInboxItem,
  OmbInstance,
  OmbMcpServer,
  OmbMessage,
  OmbModelSelection,
  OmbQueuedMessage,
  OmbStatusResponse,
  OmbVaultState,
} from "./omb-types";

const BASE = "/api/monitor/omb";

function enc(s: string): string {
  return encodeURIComponent(s);
}

export const ombApi = {
  // Status & MonitorBot MCP Gateway binding
  status: () => request<OmbStatusResponse>(`${BASE}/status`),
  bindGateway: (botId: string, readOnly?: boolean) =>
    request<{ ok: boolean; server?: string; mode?: "readonly" | "full" }>(`${BASE}/bind-gateway`, {
      method: "POST",
      body: JSON.stringify({ botId, ...(readOnly !== undefined ? { readOnly } : {}) }),
    }),

  // Bots & Threads
  listBots: (messages = 40, tail = 40) =>
    request<{
      bots: OmbBot[];
      botQueuedMessages?: Record<string, OmbQueuedMessage[]>;
      groups?: Array<{ id: string; name: string; memberIds?: string[] }>;
    }>(`${BASE}/bots?messages=${messages}&tail=${tail}`),

  getBot: (botId: string, messages = 40) =>
    request<{ bot: OmbBot }>(`${BASE}/bots/${enc(botId)}?messages=${messages}`),

  createBot: (body: { name: string; modelSelection?: OmbModelSelection; soul?: string }) =>
    request<{ bot: OmbBot }>(`${BASE}/bots`, { method: "POST", body: JSON.stringify(body) }),

  patchBot: (botId: string, patch: Record<string, unknown>) =>
    request<{ bot?: OmbBot; ok?: boolean }>(`${BASE}/bots/${enc(botId)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),

  createThread: (botId: string, title?: string) =>
    request<{ task?: { id: string; threadId: string; title?: string }; threadId?: string }>(
      `${BASE}/bots/${enc(botId)}/tasks`,
      { method: "POST", body: JSON.stringify(title ? { title } : {}) },
    ),

  getThreadMessages: (threadId: string, opts?: { limit?: number; before?: string }) => {
    const params = new URLSearchParams();
    if (opts?.limit) params.set("limit", String(opts.limit));
    if (opts?.before) params.set("before", opts.before);
    const qs = params.toString();
    return request<{ messages: OmbMessage[]; hasMore?: boolean }>(
      `${BASE}/threads/${enc(threadId)}/messages${qs ? `?${qs}` : ""}`,
    );
  },

  getToolOutput: (threadId: string, msgId: string) =>
    request<{ output?: string; input?: unknown; text?: string }>(
      `${BASE}/threads/${enc(threadId)}/messages/${enc(msgId)}/tool`,
    ),

  markBotRead: (botId: string, threadId?: string) =>
    request<{ ok?: boolean }>(`${BASE}/bots/${enc(botId)}/read`, {
      method: "POST",
      body: JSON.stringify(threadId ? { threadId } : {}),
    }),

  // Messaging, Queueing, Interrupt, Goals ("做到完成")
  sendMessage: (
    botId: string,
    payload: {
      text: string;
      threadId?: string;
      sendId?: string;
      replyToId?: string;
      followUp?: "steer" | "queue" | "restart";
      mode?: "chat" | "goal";
      attachments?: OmbAttachment[];
    },
  ) =>
    request<{ ok?: boolean; threadId?: string; message?: OmbMessage; queued?: boolean }>(
      `${BASE}/bots/${enc(botId)}/messages`,
      { method: "POST", body: JSON.stringify(payload) },
    ),

  interrupt: (botId: string, threadId?: string) =>
    request<{ ok?: boolean; outcome?: string }>(`${BASE}/bots/${enc(botId)}/interrupt`, {
      method: "POST",
      body: JSON.stringify(threadId ? { threadId } : {}),
    }),

  cancelQueued: (botId: string, queueId: string, threadId?: string) =>
    request<{ ok?: boolean }>(`${BASE}/bots/${enc(botId)}/queue/${enc(queueId)}`, {
      method: "DELETE",
      body: JSON.stringify(threadId ? { threadId } : {}),
    }),

  steerQueued: (botId: string, queueId: string, threadId?: string) =>
    request<{ ok?: boolean }>(`${BASE}/bots/${enc(botId)}/queue/${enc(queueId)}/steer`, {
      method: "POST",
      body: JSON.stringify(threadId ? { threadId } : {}),
    }),

  respondRequest: (
    botId: string,
    payload: {
      threadId?: string;
      requestId: string;
      behavior: "allow" | "deny" | "answer";
      message?: string;
      always?: boolean;
    },
  ) =>
    request<{ ok?: boolean }>(`${BASE}/bots/${enc(botId)}/respond`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  // Context Meter & Compaction
  getContextBreakdown: (botId: string, threadId?: string) =>
    request<{ threadId?: string; breakdown?: OmbContextBreakdown }>(
      `${BASE}/bots/${enc(botId)}/context`,
      { method: "POST", body: JSON.stringify(threadId ? { threadId } : {}) },
    ),

  compactContext: (botId: string, threadId?: string) =>
    request<{ ok?: boolean; threadId?: string }>(`${BASE}/bots/${enc(botId)}/compact`, {
      method: "POST",
      body: JSON.stringify(threadId ? { threadId } : {}),
    }),

  startFresh: (botId: string, threadId?: string) =>
    request<{ ok?: boolean; threadId?: string; message?: OmbMessage }>(
      `${BASE}/bots/${enc(botId)}/start-fresh`,
      { method: "POST", body: JSON.stringify(threadId ? { threadId } : {}) },
    ),

  // Models & Providers
  listInstances: () => request<{ instances: OmbInstance[] }>(`${BASE}/instances`),

  setBotModel: (botId: string, selection: OmbModelSelection) =>
    request<{ ok?: boolean }>(`${BASE}/bots/${enc(botId)}/model`, {
      method: "PATCH",
      body: JSON.stringify(selection),
    }),

  // Connectors / Apps Directory & In-chat Connector Cards
  getConnectorsCatalog: () =>
    request<{ configured?: boolean; cards?: OmbConnectorItem[]; items?: OmbConnectorItem[] }>(
      `${BASE}/connectors/catalog`,
    ),

  getConnectedApps: () =>
    request<{ configured?: boolean; services?: OmbConnectorItem[] }>(
      `${BASE}/connectors/connected`,
    ),

  authorizeConnector: (slug: string, alias?: string) =>
    request<{ url?: string; redirectUrl?: string; authorizeUrl?: string; ok?: boolean }>(
      `${BASE}/connectors/${enc(slug)}/authorize`,
      { method: "POST", body: JSON.stringify(alias ? { alias } : {}) },
    ),

  disconnectConnector: (slug: string) =>
    request<{ ok?: boolean }>(`${BASE}/connectors/${enc(slug)}`, { method: "DELETE" }),

  authorizeConnectorCard: (botId: string, msgId: string, threadId?: string) =>
    request<{ url?: string; redirectUrl?: string; authorizeUrl?: string; ok?: boolean }>(
      `${BASE}/bots/${enc(botId)}/connector-cards/${enc(msgId)}/authorize`,
      { method: "POST", body: JSON.stringify(threadId ? { threadId } : {}) },
    ),

  getConnectorCardStatus: (botId: string, msgId: string, threadId?: string) =>
    request<{ connected?: boolean; pending?: boolean; status?: string }>(
      `${BASE}/bots/${enc(botId)}/connector-cards/${enc(msgId)}/status${threadId ? `?threadId=${enc(threadId)}` : ""}`,
    ),

  resumeConnectorCard: (botId: string, msgId: string, threadId?: string) =>
    request<{ ok?: boolean }>(`${BASE}/bots/${enc(botId)}/connector-cards/${enc(msgId)}/resume`, {
      method: "POST",
      body: JSON.stringify(threadId ? { threadId } : {}),
    }),

  dismissConnectorCard: (botId: string, msgId: string, threadId?: string) =>
    request<{ ok?: boolean }>(`${BASE}/bots/${enc(botId)}/connector-cards/${enc(msgId)}/dismiss`, {
      method: "POST",
      body: JSON.stringify(threadId ? { threadId } : {}),
    }),

  // Custom MCP Servers
  listMcpServers: () => request<{ servers: OmbMcpServer[] }>(`${BASE}/mcp/servers`),

  addMcpServer: (payload: Record<string, unknown>) =>
    request<{ ok?: boolean; server?: OmbMcpServer }>(`${BASE}/mcp/servers`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  importMcpServers: (json: string) =>
    request<{ ok?: boolean; imported?: string[] }>(`${BASE}/mcp/servers/import`, {
      method: "POST",
      body: JSON.stringify({ json }),
    }),

  updateMcpServer: (name: string, payload: Record<string, unknown>) =>
    request<{ ok?: boolean }>(`${BASE}/mcp/servers/${enc(name)}`, {
      method: "PUT",
      body: JSON.stringify(payload),
    }),

  patchMcpServer: (name: string, patch: { enabled?: boolean; apps?: boolean }) =>
    request<{ ok?: boolean }>(`${BASE}/mcp/servers/${enc(name)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),

  deleteMcpServer: (name: string) =>
    request<{ ok?: boolean }>(`${BASE}/mcp/servers/${enc(name)}`, { method: "DELETE" }),

  testMcpServer: (name: string) =>
    request<{ ok: boolean; tools?: Array<{ name: string; description?: string }>; total?: number; auth?: boolean; reason?: string }>(
      `${BASE}/mcp/servers/${enc(name)}/test`,
      { method: "POST", body: JSON.stringify({}) },
    ),

  signInMcpServer: (name: string) =>
    request<{ url?: string; authorizeUrl?: string; flowId?: string }>(
      `${BASE}/mcp/servers/${enc(name)}/sign-in`,
      { method: "POST", body: JSON.stringify({}) },
    ),

  // Inbox / Needs You
  getInbox: () =>
    request<{ items?: OmbInboxItem[]; unread?: OmbInboxItem[]; earlier?: OmbInboxItem[]; count?: number }>(
      `${BASE}/inbox`,
    ),

  getNeedsYou: () => request<{ items?: OmbInboxItem[] }>(`${BASE}/needs-you`),

  markAllInboxRead: () =>
    request<{ ok?: boolean }>(`${BASE}/inbox/read-all`, { method: "POST", body: JSON.stringify({}) }),

  markInboxLine: (lineId: string, action: "read" | "unread" | "done") =>
    request<{ ok?: boolean }>(`${BASE}/inbox/${enc(lineId)}/${action}`, {
      method: "POST",
      body: JSON.stringify({}),
    }),

  // Config & Vault
  getConfig: () => request<OmbConfig>(`${BASE}/config`),

  patchConfig: (patch: Record<string, unknown>) =>
    request<OmbConfig>(`${BASE}/config`, { method: "PATCH", body: JSON.stringify(patch) }),

  getVault: () => request<OmbVaultState>(`${BASE}/vault`),

  addVaultSecret: (payload: { name: string; value: string; bots: "all" | string[] }) =>
    request<{ ok?: boolean; id?: string }>(`${BASE}/vault/secrets`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  deleteVaultSecret: (id: string) =>
    request<{ ok?: boolean }>(`${BASE}/vault/secrets/${enc(id)}`, { method: "DELETE" }),

  // Binary File / Image Attachments & Voice Dictation
  uploadFile: async (file: File): Promise<OmbAttachment> => {
    const isImage = file.type.startsWith("image/");
    const endpoint = isImage
      ? `${BASE}/attachments`
      : `${BASE}/files?name=${enc(file.name)}`;
    const buf = await file.arrayBuffer();
    const res = await request<OmbAttachment>(endpoint, {
      method: "POST",
      headers: { "Content-Type": file.type || "application/octet-stream" },
      body: buf,
    });
    return { ...res, filename: res.filename || file.name, mimeType: res.mimeType || file.type, isImage };
  },

  transcribeAudio: (wavOrAudio: ArrayBuffer, mimeType = "audio/wav") =>
    request<{ text?: string; transcript?: string }>(`${BASE}/tts/transcribe`, {
      method: "POST",
      headers: { "Content-Type": mimeType },
      body: wavOrAudio,
    }),

  startLiveCall: (botId: string, threadId?: string) =>
    request<{ ok?: boolean; callId?: string; url?: string }>(`${BASE}/live/session`, {
      method: "POST",
      body: JSON.stringify({ botId, ...(threadId ? { threadId } : {}) }),
    }),

  endLiveCall: () =>
    request<{ ok?: boolean }>(`${BASE}/live/call/end`, {
      method: "POST",
      body: JSON.stringify({}),
    }),

  eventsUrl: (since?: string) =>
    `${BASE}/events${since ? `?since=${enc(since)}` : ""}`,

  attachmentUrl: (name: string) => `${BASE}/attachments/${enc(name)}`,
};
