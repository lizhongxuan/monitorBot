export interface OmbModelSelection {
  instanceId: string;
  model: string;
  effort?: string;
  variant?: string;
}

export interface OmbContextUsage {
  contextTokens?: number;
  contextWindow?: number;
  input?: number;
  output?: number;
  cachedInput?: number;
  reasoning?: number;
}

export interface OmbContextBreakdownCategory {
  key: string;
  label: string;
  tokens: number;
  percent?: number;
}

export interface OmbContextBreakdown {
  total?: number;
  window?: number;
  free?: number;
  compactionReserve?: number;
  categories?: OmbContextBreakdownCategory[];
  [key: string]: unknown;
}

export interface OmbToolInfo {
  name: string;
  title?: string;
  summary?: string;
  input?: unknown;
  output?: string;
  ok?: boolean;
  status?: "running" | "done" | "error";
  clipped?: boolean;
  step?: number;
  callId?: string;
}

export interface OmbConnectorCard {
  slug: string;
  name?: string;
  description?: string;
  status?: "pending" | "connected" | "dismissed" | "expired" | "error";
  connected?: boolean;
  related?: Array<{ slug: string; name: string }>;
  mcpServer?: string;
  requestedBy?: string;
  authorizeUrl?: string;
}

export interface OmbRequestCard {
  requestId: string;
  requestType: "permission" | "question" | "approval";
  tool?: string;
  summary?: string;
  choices?: Array<{ id?: string; label: string; value?: string; description?: string }>;
  questions?: Array<{ id?: string; question: string; options?: string[]; multiSelect?: boolean }>;
  resolved?: boolean;
  resolution?: { behavior: string; message?: string };
}

export interface OmbBriefingCard {
  title?: string;
  summary?: string;
  items?: Array<{ title: string; summary?: string; url?: string }>;
  openAction?: string;
}

export interface OmbAttachment {
  name: string;
  filename?: string;
  mimeType?: string;
  size?: number;
  url?: string;
  isImage?: boolean;
}

export interface OmbMessage {
  id: string;
  role: "user" | "assistant" | "system" | "tool";
  text?: string;
  content?: string;
  reasoning?: string;
  createdAt?: string | number;
  ts?: number;
  replyToId?: string;
  botId?: string;
  threadId?: string;
  sendId?: string;
  mode?: "chat" | "goal";
  attachments?: OmbAttachment[];
  tools?: OmbToolInfo[];
  tool?: OmbToolInfo;
  connectorCard?: OmbConnectorCard;
  connector?: OmbConnectorCard;
  requestCard?: OmbRequestCard;
  briefing?: OmbBriefingCard;
  goalRun?: { id?: string; status?: string; steps?: number; summary?: string };
  kind?: string;
  meta?: Record<string, unknown>;
}

export interface OmbTask {
  id: string;
  threadId: string;
  title?: string;
  busy?: boolean;
  updatedAt?: string | number;
  createdAt?: string | number;
  modelSelection?: OmbModelSelection;
  usage?: {
    context?: OmbContextUsage;
    input?: number;
    output?: number;
    cost?: number;
  };
  messages?: OmbMessage[];
  unreadCount?: number;
}

export interface OmbBot {
  id: string;
  name: string;
  avatar?: string;
  avatarUrl?: string;
  emoji?: string;
  color?: string;
  status?: string;
  busy?: boolean;
  pinned?: boolean;
  needsAttention?: boolean;
  unreadCount?: number;
  modelSelection?: OmbModelSelection;
  approvalMode?: string;
  memoryEnabled?: boolean;
  mcpServers?: string[] | null;
  activeThreadId?: string;
  tasks?: OmbTask[];
  lastMessagePreview?: string;
  lastMessageAt?: string | number;
}

export interface OmbQueuedMessage {
  id: string;
  botId: string;
  threadId?: string;
  text: string;
  createdAt?: number;
}

export interface OmbInstanceModel {
  id: string;
  name?: string;
  label?: string;
  supportsEffort?: boolean;
  efforts?: string[];
  variants?: string[];
  contextWindow?: number;
}

export interface OmbInstance {
  id: string;
  name?: string;
  provider?: string;
  engine?: string;
  status?: string;
  available?: boolean;
  authenticated?: boolean;
  updateAvailable?: boolean;
  models?: Array<string | OmbInstanceModel>;
}

export interface OmbConnectorItem {
  slug: string;
  name: string;
  description?: string;
  category?: string;
  categories?: string[];
  logo?: string;
  icon?: string;
  partner?: boolean;
  recommended?: boolean;
  connected?: boolean;
  signupUrl?: string;
  mcp?: boolean;
  accounts?: Array<{ id: string; alias?: string; email?: string; status?: string }>;
}

export interface OmbMcpServer {
  name: string;
  type?: "http" | "sse" | "stdio" | "url" | string;
  url?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  headers?: Record<string, string>;
  headerKeys?: string[];
  enabled?: boolean;
  apps?: boolean;
  bot?: string;
  authRequired?: boolean;
  signedIn?: boolean;
  toolCount?: number;
  status?: string;
}

export interface OmbInboxItem {
  id: string;
  lineId?: string;
  botId?: string;
  botName?: string;
  threadId?: string;
  threadTitle?: string;
  messageId?: string;
  kind?: string;
  title?: string;
  summary?: string;
  subtitle?: string;
  unread?: boolean;
  done?: boolean;
  createdAt?: string | number;
  ts?: number;
  mine?: boolean;
  category?: "all" | "my_work";
}

export interface OmbVaultState {
  logins?: Array<{ id: string; name?: string; site?: string; username?: string; bots?: string[] | "all" }>;
  secrets?: Array<{ id: string; name: string; bots?: string[] | "all"; source?: string; createdAt?: string | number }>;
  onePassword?: { connected?: boolean; status?: string };
  bitwarden?: { connected?: boolean; status?: string };
  bitwardenSecrets?: { connected?: boolean; status?: string };
}

export interface OmbConfig {
  features?: {
    claudeUserMcp?: boolean;
    claudeUserSkills?: boolean;
    [key: string]: unknown;
  };
  voice?: Record<string, unknown>;
  tts?: Record<string, unknown>;
  appearance?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface LiveTurnState {
  botId: string;
  threadId: string;
  turnId?: string;
  active: boolean;
  assistantText: string;
  reasoningText: string;
  tools: Map<string, OmbToolInfo>;
  openRequests: OmbRequestCard[];
  summarizing?: boolean;
  error?: string;
  notice?: string;
}

export interface OmbStatusResponse {
  available: boolean;
  originConfigured: boolean;
  instanceCount?: number;
  engineVersion?: string;
  status?: number;
}
