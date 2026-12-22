import { request } from "../api";
import type {
  OmbBot,
  OmbCatalogCard,
  OmbConfig,
  OmbConnectedService,
  OmbContextBreakdown,
  OmbGroup,
  OmbInboxView,
  OmbInstance,
  OmbMcpServer,
  OmbMessage,
  OmbModelSelection,
  OmbNeedsYouItem,
  OmbQueuedMessage,
  OmbStatusResponse,
  OmbUploadedAttachment,
  OmbVaultState,
} from "./omb-types";

const BASE = "/api/monitor/omb";

function enc(s: string): string {
  return encodeURIComponent(s);
}

function xmlAttrEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\t/g, "&#9;")
    .replace(/\r/g, "&#13;")
    .replace(/\n/g, "&#10;");
}

/**
 * OpenMausBot wire format for attachments in POST /api/bots/:id/messages:
 * files/images are uploaded first, then embedded as inline XML tags in `text`.
 */
export function composeOmbMessageText(text: string, attachments: OmbUploadedAttachment[]): string {
  const tags = attachments.map(att => {
    const tag = att.kind === "image" ? "attached-image" : "attached-file";
    return `<${tag} path="${xmlAttrEscape(att.path)}" name="${xmlAttrEscape(att.name)}" />`;
  });
  const trimmed = text.trim();
  if (!tags.length) return trimmed;
  return trimmed ? `${tags.join("\n")}\n\n${trimmed}` : tags.join("\n");
}

export const ombApi = {
  // Status & MonitorBot non-destructive MCP Gateway binding
  status: () => request<OmbStatusResponse>(`${BASE}/status`),
  bindGateway: (botId: string, readOnly?: boolean) =>
    request<{ ok: boolean; server?: string; mode?: "readonly" | "full" }>(`${BASE}/bind-gateway`, {
      method: "POST",
      body: JSON.stringify({ botId, ...(readOnly !== undefined ? { readOnly } : {}) }),
    }),

  // Bots, Groups & Threads
  listBots: (messages = 40, tail = 40) =>
    request<{
      bots: OmbBot[];
      groups?: OmbGroup[];
      botQueuedMessages?: Record<string, OmbQueuedMessage[]>;
    }>(`${BASE}/bots?messages=${messages}&tail=${tail}`),

  getBot: (botId: string, messages = 40) =>
    request<{ bot: OmbBot }>(`${BASE}/bots/${enc(botId)}?messages=${messages}`),

  createBot: (body: { name: string; modelSelection?: OmbModelSelection; description?: string; soul?: string }) =>
    request<{ bot: OmbBot }>(`${BASE}/bots`, { method: "POST", body: JSON.stringify(body) }),

  patchBot: (botId: string, patch: Record<string, unknown>) =>
    request<{ bot?: OmbBot; ok?: boolean }>(`${BASE}/bots/${enc(botId)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),

  createThread: (botId: string, title?: string) =>
    request<{ task?: { threadId: string; title?: string }; threadId?: string }>(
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
    request<{ output?: string; input?: string; text?: string }>(
      `${BASE}/threads/${enc(threadId)}/messages/${enc(msgId)}/tool`,
    ),

  markBotRead: (botId: string, threadId?: string) =>
    request<{ ok?: boolean }>(`${BASE}/bots/${enc(botId)}/read`, {
      method: "POST",
      body: JSON.stringify(threadId ? { threadId } : {}),
    }),

  // Messaging, Queueing, Interrupt, Edit, Goals ("做到完成")
  sendMessage: (
    botId: string,
    payload: {
      text: string;
      threadId?: string;
      sendId?: string;
      replyToId?: string;
      followUp?: "steer" | "queue" | "restart";
      mode?: "chat" | "goal";
      mentions?: string[];
    },
  ) =>
    request<{ ok?: boolean; threadId?: string; message?: OmbMessage; queued?: boolean; queueId?: string }>(
      `${BASE}/bots/${enc(botId)}/messages`,
      { method: "POST", body: JSON.stringify(payload) },
    ),

  sendGroupMessage: (groupId: string, payload: { text: string; threadId?: string; sendId?: string }) =>
    request<{ ok?: boolean; threadId?: string; message?: OmbMessage }>(
      `${BASE}/groups/${enc(groupId)}/messages`,
      { method: "POST", body: JSON.stringify(payload) },
    ),

  editMessage: (botId: string, msgId: string, text: string, threadId?: string) =>
    request<{ ok?: boolean }>(`${BASE}/bots/${enc(botId)}/messages/${enc(msgId)}/edit`, {
      method: "POST",
      body: JSON.stringify({ text, ...(threadId ? { threadId } : {}) }),
    }),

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
    request<{ threadId: string; breakdown: OmbContextBreakdown | null }>(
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
  listInstances: (fresh = false) =>
    request<{ instances: OmbInstance[] }>(`${BASE}/instances${fresh ? "?fresh=1" : ""}`),

  setBotModel: (botId: string, selection: OmbModelSelection) => {
    // OpenMausBot PATCH /api/bots/:id/model: effort and variant are mutually exclusive
    const body: Record<string, string> = {
      instanceId: selection.instanceId,
      model: selection.model,
    };
    if (selection.variant) body.variant = selection.variant;
    else if (selection.effort) body.effort = selection.effort;
    return request<{ bot?: OmbBot }>(`${BASE}/bots/${enc(botId)}/model`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
  },

  // Connectors / Apps Directory & In-chat Connector / Secret / Sign-in Cards
  getConnectorsCatalog: () =>
    request<{
      configured: boolean;
      mode?: string;
      setup?: string;
      source?: string;
      cards: OmbCatalogCard[];
    }>(`${BASE}/connectors/catalog`),

  getConnectedApps: (noCache = false) =>
    request<{
      configured: boolean;
      credentialStore?: string;
      inventoryComplete?: boolean;
      services: Record<string, OmbConnectedService>;
    }>(`${BASE}/connectors/connected`, noCache ? { headers: { "Cache-Control": "no-cache" } } : {}),

  authorizeConnector: (slug: string, alias?: string) =>
    request<{ url: string }>(`${BASE}/connectors/${enc(slug)}/authorize`, {
      method: "POST",
      body: JSON.stringify(alias ? { alias } : {}),
    }),

  disconnectConnector: (slug: string) =>
    request<{ ok?: boolean }>(`${BASE}/connectors/${enc(slug)}`, { method: "DELETE" }),

  authorizeConnectorCard: (botId: string, msgId: string, threadId: string, alias?: string) =>
    request<{ url: string }>(`${BASE}/bots/${enc(botId)}/connector-cards/${enc(msgId)}/authorize`, {
      method: "POST",
      body: JSON.stringify({ threadId, ...(alias ? { alias } : {}) }),
    }),

  getConnectorCardStatus: (botId: string, msgId: string, threadId: string) =>
    request<{ connected: boolean; pending: boolean; status: string }>(
      `${BASE}/bots/${enc(botId)}/connector-cards/${enc(msgId)}/status?threadId=${enc(threadId)}`,
    ),

  resumeConnectorCard: (botId: string, msgId: string, threadId: string) =>
    request<{ resumed?: boolean }>(`${BASE}/bots/${enc(botId)}/connector-cards/${enc(msgId)}/resume`, {
      method: "POST",
      body: JSON.stringify({ threadId }),
    }),

  dismissConnectorCard: (botId: string, msgId: string, threadId: string) =>
    request<{ dismissed?: boolean }>(`${BASE}/bots/${enc(botId)}/connector-cards/${enc(msgId)}/dismiss`, {
      method: "POST",
      body: JSON.stringify({ threadId }),
    }),

  // Secret cards
  saveSecretCard: (botId: string, msgId: string, threadId: string, value: string) =>
    request<{ ok?: boolean }>(`${BASE}/bots/${enc(botId)}/secret-cards/${enc(msgId)}/save`, {
      method: "POST",
      body: JSON.stringify({ threadId, value }),
    }),

  dismissSecretCard: (botId: string, msgId: string, threadId: string) =>
    request<{ ok?: boolean }>(`${BASE}/bots/${enc(botId)}/secret-cards/${enc(msgId)}/dismiss`, {
      method: "POST",
      body: JSON.stringify({ threadId }),
    }),

  // Sign-in cards
  completeSignInCard: (botId: string, msgId: string, threadId: string) =>
    request<{ ok?: boolean }>(`${BASE}/bots/${enc(botId)}/sign-in-cards/${enc(msgId)}/done`, {
      method: "POST",
      body: JSON.stringify({ threadId }),
    }),

  cancelSignInCard: (botId: string, msgId: string, threadId: string) =>
    request<{ ok?: boolean }>(`${BASE}/bots/${enc(botId)}/sign-in-cards/${enc(msgId)}/cancel`, {
      method: "POST",
      body: JSON.stringify({ threadId }),
    }),

  // Custom MCP Servers (exact OpenMausBot schema)
  listMcpServers: () => request<{ servers: OmbMcpServer[] }>(`${BASE}/mcp/servers`),

  addMcpServer: (payload: Record<string, unknown>) =>
    request<{ servers: OmbMcpServer[] }>(`${BASE}/mcp/servers`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  importMcpServers: (json: string) =>
    request<{ servers?: OmbMcpServer[]; imported?: string[] }>(`${BASE}/mcp/servers/import`, {
      method: "POST",
      body: JSON.stringify({ json }),
    }),

  patchMcpServer: (name: string, patch: { enabled: boolean } | { apps: boolean }) =>
    request<{ servers: OmbMcpServer[] }>(`${BASE}/mcp/servers/${enc(name)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),

  deleteMcpServer: (name: string) =>
    request<{ servers: OmbMcpServer[] }>(`${BASE}/mcp/servers/${enc(name)}`, { method: "DELETE" }),

  testMcpServer: (name: string) =>
    request<{
      ok: boolean;
      tools?: Array<{ name: string; description?: string }>;
      total?: number;
      error?: string;
      auth?: "required";
      reason?: string;
    }>(`${BASE}/mcp/servers/${enc(name)}/test`, { method: "POST", body: JSON.stringify({}) }),

  signInMcpServer: (name: string) =>
    request<{ url?: string; authorizationUrl?: string; flowId?: string }>(
      `${BASE}/mcp/servers/${enc(name)}/sign-in`,
      { method: "POST", body: JSON.stringify({}) },
    ),

  // Inbox / Needs You (exact InboxView & NeedsYouItem)
  getInbox: () => request<OmbInboxView>(`${BASE}/inbox`),

  getNeedsYou: () => request<{ items: OmbNeedsYouItem[] }>(`${BASE}/needs-you`),

  markAllInboxRead: () =>
    request<OmbInboxView>(`${BASE}/inbox/read-all`, { method: "POST", body: JSON.stringify({}) }),

  markInboxLine: (lineId: string, action: "read" | "unread" | "done") =>
    request<OmbInboxView>(`${BASE}/inbox/${enc(lineId)}/${action}`, {
      method: "POST",
      body: JSON.stringify({}),
    }),

  // Config & Vault
  getConfig: () => request<OmbConfig>(`${BASE}/config`),

  patchConfig: (patch: Record<string, unknown>) =>
    request<OmbConfig>(`${BASE}/config`, { method: "PATCH", body: JSON.stringify(patch) }),

  getVault: () => request<OmbVaultState>(`${BASE}/vault`),

  addVaultSecret: (payload: { name: string; value: string; bots: "all" | string[] }) =>
    request<{ secret: { id: string; name: string } }>(`${BASE}/vault/secrets`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  deleteVaultSecret: (id: string) =>
    request<{ ok?: boolean }>(`${BASE}/vault/secrets/${enc(id)}`, { method: "DELETE" }),

  // Binary Uploads & Voice
  uploadFile: async (file: File): Promise<OmbUploadedAttachment> => {
    const isImage = /^image\/(png|jpeg|gif|webp)$/.test(file.type);
    const endpoint = isImage ? `${BASE}/attachments` : `${BASE}/files?name=${enc(file.name)}`;
    const buf = await file.arrayBuffer();
    const res = await request<{ path: string; mime: string; name?: string; bytes: number }>(endpoint, {
      method: "POST",
      headers: { "Content-Type": file.type || "application/octet-stream" },
      body: buf,
    });
    return {
      kind: isImage ? "image" : "file",
      path: res.path,
      mime: res.mime || file.type,
      name: res.name || file.name,
      bytes: res.bytes ?? file.size,
    };
  },

  transcribeAudio: (audio: ArrayBuffer, mimeType = "audio/wav") =>
    request<{ text?: string; transcript?: string }>(`${BASE}/tts/transcribe`, {
      method: "POST",
      headers: { "Content-Type": mimeType },
      body: audio,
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

  eventsUrl: (since?: string) => `${BASE}/events${since ? `?since=${enc(since)}` : ""}`,
  attachmentUrl: (nameOrPath: string) => {
    const leaf = nameOrPath.split("/").pop() || nameOrPath;
    return `${BASE}/attachments/${enc(leaf)}`;
  },
};
