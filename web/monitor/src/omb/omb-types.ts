export interface OmbModelSelection {
  instanceId: string;
  model: string;
  effort?: string;
  variant?: string;
}

export interface OmbContextReading {
  tokens: number;
  window?: number;
}

export interface OmbContextBreakdownCategory {
  id: string;
  kind: "used" | "buffer" | "free";
  tokens: number;
}

export interface OmbContextBreakdown {
  tokens: number;
  window: number;
  categories: OmbContextBreakdownCategory[];
  messages?: {
    toolCalls: number;
    toolResults: number;
    attachments: number;
    assistant: number;
    user: number;
  };
  autoCompact?: boolean;
  autoCompactAt?: number;
}

export interface OmbWireTool {
  name: string;
  ok?: boolean;
  spoken?: string;
  summary?: string;
  input?: string;
  output?: string;
  clipped?: boolean;
  label?: string;
  partial?: boolean;
  problem?: string;
  itemId?: string;
  fullResult?: boolean;
  step?: { activity?: string; target?: string; detail?: string };
}

export interface OmbConnectorCard {
  source?: "composio" | "mcp" | "github";
  slug: string;
  person?: string;
  label: string;
  description: string;
  status: "required" | "authorizing" | "connected" | "failed";
  resumeKey: string;
  alias?: string;
  error?: string;
  dismissed?: boolean;
  superseded?: boolean;
  resumed?: boolean;
  stopped?: boolean;
}

export interface OmbSecretCard {
  target: string;
  label: string;
  description: string;
  placeholder?: string;
  helpUrl?: string;
  reason?: string;
  requestKey: string;
  provided?: boolean;
  dismissed?: boolean;
  superseded?: boolean;
  resumed?: boolean;
  error?: string;
  stopped?: boolean;
}

export interface OmbSignInCard {
  url: string;
  site: string;
  reason?: string;
  instruction?: string;
  need?: "sign_in" | "captcha" | "payment" | "approval" | "other";
  place?: string;
  done?: boolean;
  cancelled?: boolean;
  superseded?: boolean;
  expired?: boolean;
  savedLogin?: string;
  resumed?: boolean;
  error?: string;
  stopped?: boolean;
}

export interface OmbOptionCard {
  title: string;
  subtitle?: string;
  options: string[];
  requestType?: "permission" | "question";
  answered?: string;
  answeredText?: string;
  dismissed?: boolean;
  requestId?: string;
  tool?: string;
  expired?: boolean;
  stopped?: boolean;
  allowSession?: boolean;
  questionRequest?: {
    version: 1;
    questions: Array<{
      question: string;
      header?: string;
      multiSelect?: boolean;
      options: Array<{ label: string; description?: string }>;
      custom?: false;
      optional?: boolean;
    }>;
  };
}

export interface OmbWidgetNode {
  type: string;
  id?: string;
  title?: string;
  caption?: string;
  text?: string;
  label?: string;
  url?: string;
  children?: OmbWidgetNode[];
}

export interface OmbWidgetPayload {
  v?: number;
  root?: OmbWidgetNode;
}

export interface OmbGoalRunCard {
  runId: string;
  goal: string;
  status: "working" | "completed" | "needs-input" | "blocked" | "limit-reached" | "paused" | "stopped" | "failed";
  coordinatorBotId?: string;
  coordinatorName?: string;
  turnCount: number;
  maxTurns: number;
  detail?: string;
  startedAt?: number;
  finishedAt?: number;
}

export interface OmbRoutineRunCard {
  runId: string;
  routineId?: string;
  routineName: string;
  status: "queued" | "running" | "waiting" | "completed" | "failed" | "cancelled" | "missed";
  summary?: string;
  error?: string;
  scheduledFor?: number;
}

export interface OmbCompaction {
  summary: string;
  firstKeptId?: string;
  foldedThroughId?: string;
  tokensBefore: number;
  by: "person" | "harness";
  fresh?: true;
}

export interface OmbWireAttachment {
  kind: "image" | "file" | "audio";
  path: string;
  mime: string;
  name?: string;
  source?: string;
  durationMs?: number;
  text?: string;
}

export interface OmbUploadedAttachment {
  kind: "image" | "file";
  path: string;
  mime: string;
  name: string;
  bytes: number;
}

export interface OmbMessage {
  id: string;
  role: "bot" | "user" | "assistant";
  kind?:
    | "text"
    | "options"
    | "activity"
    | "screen"
    | "connector"
    | "secret"
    | "signin"
    | "routine.run"
    | "goal.run"
    | "burst"
    | "digest"
    | "compaction"
    | "call"
    | "widget"
    | "app";
  text?: string;
  at: number;
  replyToId?: string;
  sendId?: string;
  turnId?: string;
  itemId?: string;
  from?: { botId: string; name: string; color?: string };
  tool?: OmbWireTool;
  connector?: OmbConnectorCard;
  secret?: OmbSecretCard;
  signIn?: OmbSignInCard;
  card?: OmbOptionCard;
  widget?: OmbWidgetPayload;
  serverCard?: boolean;
  goalRun?: OmbGoalRunCard;
  routineRun?: OmbRoutineRunCard;
  compaction?: OmbCompaction;
  attachments?: OmbWireAttachment[];
  png?: string;
  mime?: string;
}

export interface OmbTaskUsage {
  input: number;
  output: number;
  cachedInput?: number;
  costUsd: number | null;
  turns: number;
  context?: OmbContextReading;
}

export interface OmbTask {
  threadId: string;
  title: string;
  createdAt: number;
  updatedAt?: number;
  pinned?: boolean;
  unread?: boolean;
  busy?: boolean;
  activity?: string;
  modelSelection?: OmbModelSelection;
  usage?: OmbTaskUsage;
  messages?: OmbMessage[];
}

export interface OmbBot {
  id: string;
  threadId: string;
  mainThreadId?: string;
  name: string;
  title?: string;
  description?: string;
  color?: string;
  avatarUrl?: string | null;
  unread?: boolean;
  pinned?: boolean;
  busy?: boolean;
  activity?: "working" | "waiting-on-you" | "idle" | "no-signal" | "dead" | "parked.computer" | string;
  modelSelection?: OmbModelSelection;
  approvalMode?: string;
  memoryEnabled?: boolean;
  mcpServers?: string[];
  computer?: string;
  tasks?: OmbTask[];
  createdAt?: number;
}

export interface OmbGroup {
  id: string;
  threadId: string;
  name: string;
  memberIds: string[];
  description?: string | null;
  unread?: boolean;
  working?: boolean;
  busyBotId?: string | null;
  memberContext?: Record<string, { tokens: number; window: number; compactRequested?: true }> | null;
}

export interface OmbQueuedMessage {
  id: string;
  botId?: string;
  threadId?: string;
  text: string;
  at?: number;
}

export interface OmbInstanceModelOption {
  id: string;
  label?: string;
  name?: string;
  efforts?: string[];
  variants?: string[];
}

export interface OmbInstance {
  instanceId: string;
  driverKind?: string;
  displayName?: string;
  snapshot?: {
    state?: string;
    authenticated?: boolean;
    version?: string;
    reason?: string;
    busy?: boolean;
  };
  models?: {
    default?: string;
    options?: Array<string | OmbInstanceModelOption>;
  };
  capabilities?: {
    effortLevels?: string[];
    modelVariants?: boolean;
    queueing?: boolean;
  };
  access?: string;
  readOnly?: boolean;
}

export interface OmbCatalogCard {
  slug: string;
  label: string;
  blurb: string;
  logo?: string | null;
  noAuth?: boolean;
  domain?: string | null;
  categories?: string[];
}

export interface OmbConnectedService {
  connected: boolean;
  pending: boolean;
  status: string;
  accounts?: Array<{ id: string; alias?: string; status: string }>;
}

export interface OmbMcpServer {
  name: string;
  type?: "http" | "sse" | "stdio" | string;
  url?: string;
  command?: string;
  args?: string[];
  envKeys?: string[];
  headerKeys?: string[];
  enabled: boolean;
  apps?: boolean;
  auth?: "signed-in" | "needs-sign-in";
  bot?: string;
  scope?: "team" | "person";
  managedBy?: string;
  offFor?: string[];
}

export interface OmbInboxRow {
  id: string;
  kind: "message" | "ask" | "result" | "notice";
  tab: "needs-you" | "info" | "done";
  from: { name: string; email?: string; botId?: string };
  via?: { botId: string; name: string };
  origin?: { botId: string; threadId: string; title: string; groupId?: string; messageId?: string };
  text: string;
  at: number;
  unread: boolean;
  reason?: string;
  card?: OmbOptionCard;
  secret?: OmbSecretCard;
  signIn?: OmbSignInCard;
  connector?: OmbConnectorCard;
}

export interface OmbInboxView {
  botId: string | null;
  threadId: string | null;
  rows: OmbInboxRow[];
  anchor: string | null;
}

export interface OmbNeedsYouItem {
  kind: string;
  id: string;
  at: number;
  botId?: string;
  botIds?: string[];
  threadId?: string;
  app?: string;
  text?: string;
  from?: string;
}

export interface OmbVaultState {
  logins?: Array<{ id: string; name?: string; site?: string; username?: string; bots?: string[] | "all" }>;
  secrets?: Array<{
    id: string;
    name: string;
    source?: string;
    bots?: string[] | "all";
    createdAt?: number;
    readOnly?: boolean;
  }>;
  onePassword?: { connected?: boolean; status?: string };
  bitwarden?: { connected?: boolean; status?: string };
  bitwardenSecrets?: { connected?: boolean; status?: string };
}

export interface OmbConfig {
  features?: {
    claudeUserMcp?: boolean;
    claudeUserSkills?: boolean;
    showToolCalls?: boolean;
    [key: string]: unknown;
  };
  profile?: { name?: string; email?: string; aboutMe?: string; avatarUrl?: string };
  computerName?: string;
  tts?: Record<string, unknown>;
  live?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface LiveToolItem {
  itemId: string;
  name: string;
  summary?: string;
  input?: string;
  output?: string;
  status: "running" | "done" | "error";
  ok?: boolean;
}

export interface LiveRequestItem {
  requestId: string;
  requestType: "permission" | "question";
  tool?: string;
  summary: string;
  choices?: string[];
  allowSession?: boolean;
}

export interface LiveTurnState {
  threadId: string;
  botId?: string;
  turnId?: string;
  active: boolean;
  assistantText: string;
  reasoningText: string;
  activityLabel?: string;
  tools: Map<string, LiveToolItem>;
  openRequests: LiveRequestItem[];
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
