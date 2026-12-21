export type Role = "super_admin" | "admin" | "reviewer" | "operator" | "viewer";

export interface Actor {
  userId: string;
  displayName: string;
  organizationId: string;
  projectId: string;
  roles: Role[];
  authMode: "local" | "fixture" | "oidc";
}

export interface Session {
  actor: Actor;
  csrfToken?: string;
  localSamples?: boolean;
  /** Personal mode only: this page holds the local browser cookie that every write needs (R5 line S). */
  confirmReady?: boolean;
}

export interface AuthOptions {
  fixtureLoginEnabled: boolean;
  oidcLoginEnabled: boolean;
  identities: Array<{ id: string; displayName: string; roles: Role[] }>;
}

export type RequestStatus = "RECEIVED" | "TRIALING" | "GAPS" | "READY" | "CLOSED";

export interface RequestClarification {
  id: string;
  answer: string;
  submittedBy: string;
  submittedAt: string;
}

export interface MonitorRequest {
  id: string;
  title: string;
  description: string;
  objectType: string;
  scope: string;
  timeWindow: { from?: string; to?: string };
  status: RequestStatus;
  trialStatus?: string;
  createdAt: string;
  clarifications?: RequestClarification[];
}

export interface MonitorRequestDetail {
  request: MonitorRequest;
  messages: RequestMessage[];
  gaps: Gap[];
}

export interface RequestClarificationResult {
  requestId: string;
  clarificationId: string;
  operationId: string;
  status: string;
  requestVersion: number;
}

export interface RequestMessage {
  id: string;
  role: "USER" | "ASSISTANT" | "SYSTEM";
  content: string;
  createdBy: string | null;
  requestVersion: number;
  operationId: string | null;
  metadata: {
    kind?: string;
    operationStatus?: string;
    botId?: string;
    thread?: string;
    draftStatus?: string;
    collectorDraftStatus?: string;
    capabilityId?: string;
    ruleId?: string;
    ruleVersion?: number;
    collectorId?: string;
    collectorVersion?: number;
  };
  createdAt: string | null;
  updatedAt: string | null;
}

export interface Capability {
  id: string;
  name: string;
  domain: string;
  objectType: string;
  tags: string[];
  scope: string;
  freshnessSeconds: number | null;
  status: string;
  sourceType: string;
  skillRef?: string;
  skillContent?: string;
  version?: number;
  /** Line B1 (PA-09). */
  delivery?: import("./monitor-b1-contract.ts").SourceDelivery;
}

export interface Gap {
  summary?: string;
  id: string;
  title: string;
  reason: string;
  impact: string;
  recommendation: string;
  status: "OPEN" | "RECHECKING" | "RESOLVED" | "REJECTED";
  requestIds: string[];
  version: number;
  recheck?: { at: string; passed: boolean };
}

export interface VersionSummary {
  capabilityVersion?: number | null;
  currentCapabilityVersion?: number | null;
  reuse?: {
    collectorId: string;
    version: number;
    capabilityVersion: number;
    cadenceSeconds: number;
    freshnessSeconds: number | null;
    reason: string;
  } | null;
  verification?: {
    batchId: string;
    at: string;
    status: "PASS" | "FAILED";
    reason?: string;
    records: number;
  } | null;
  id?: string;
  version: number;
  status: string;
  createdAt: string;
  definition?: Record<string, unknown>;
  severity?: string;
  skillRef?: string | null;
  skillSnapshot?: {
    skillRef: string;
    capabilityId: string;
    capabilityVersion: number;
    contentSha256: string;
    content: string;
  } | null;
  notificationPolicy?: Record<string, unknown>;
  credentialRef?: string | null;
  cadenceSeconds?: number | null;
}

export interface ConfigurationVersionDraft {
  definition: Record<string, unknown>;
  severity?: "INFO" | "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
  skillRef?: string;
  notificationPolicy?: Record<string, unknown>;
  credentialRef?: string;
  cadenceSeconds?: number;
}

export type ConfigurationKind = "rules" | "collectors";

export type WatchAction = "confirmRule" | "start" | "pause" | "check" | "decline" | "remove";
export type WatchDecision = "PENDING" | "APPROVED" | "REJECTED";
export interface GithubWatch {
  branch?: string|null;
  repo: string;
  revision: string;
  seconds: number;
  ready: boolean;
  collecting: boolean;
  active: boolean;
  paused: boolean;
  rule: WatchDecision;
  collection: WatchDecision;
  collectorId: string;
  collectorVersion: number;
  nextAt: string | null;
  checking: boolean;
  resuming: boolean;
  overdue: boolean;
  checkedAt: string | null;
  failedAt: string | null;
  failure: string | null;
  sha: string | null;
  previous: string | null;
  observedAt: string | null;
}

export interface ReadGap {
  switchedAt?: string;
  eventId: string;
  startedAt: string;
  recoveredAt: string | null;
  missing: boolean | null;
}

export interface ReviewedConfiguration {
  gaps?: ReadGap[];
  moreGaps?: boolean;
  watch?: GithubWatch;
  connectionManaged?: boolean;
  id: string;
  name: string;
  status: string;
  currentVersion: number;
  approvedVersion?: number | null;
  runningVersion?: number | null;
  versions: VersionSummary[];
}

export interface ReusedCollectorSelection {
  expectedCapabilityVersion: number;
  collectorId: string;
  version: number;
  reason: string;
}

export interface RulePreviewResult {
  ruleId: string;
  ruleName: string;
  ruleStatus: string;
  ruleVersion: number;
  reviewStatus: string;
  capabilityId: string;
  capabilityVersion: number;
  capabilityStatus: string;
  windowHours: 24;
  windowStart: string;
  windowEnd: string;
  totalSourceEvents: number;
  sampledSourceEvents: number;
  sampleLimit: number;
  truncated: boolean;
  counts: { RISK: number; PASS: number; UNKNOWN: number };
  potentialAlertCount: number;
  sideEffects: false;
  samples: Array<{
    sourceEventId: string;
    receivedAt: string;
    capabilityVersion: number | null;
    ruleVersion: number;
    outcome: "RISK" | "PASS" | "UNKNOWN";
    reason: string;
  }>;
}

export interface MonitorEvent {
  checkOnly?: boolean;
  fault?: {removedAt?:string;switchedAt?:string;reason:string|null; trustedAt:string|null; failedAt:string|null; recoveredAt:string|null; missing:boolean|null};
  repository?: string|null;
  ruleId?: string;
  github?: { repo:string; branch?:string; sha:string|null; previous:string|null; baseline:boolean };
  viewed: boolean;
  version: number;
  ticketStatus?:string|null;
  awaitingRecheck?:boolean;
  id: string;
  title: string;
  objectType: string;
  severity: string;
  verdict: "PASS" | "RISK" | "UNKNOWN";
  status: string;
  silencedUntil?: string | null;
  observedAt: string;
  ruleVersion: string | number | null;
  evidenceCount: number;
}

export interface EventEvidence {
  id: string;
  title: string;
  source: string;
  observedAt: string;
  version: string | number | null;
  excerpt: string | null;
}

export interface EventVerdict {
  status: "PASS" | "RISK" | "UNKNOWN";
  reason: string;
  ruleVersion: string | number | null;
  evidenceIds: string[];
  createdAt: string;
}

export interface EventAction {
  id: string;
  action: string;
  reason: string;
  actorName: string;
  createdAt: string;
}

export interface Ticket {
  recoveryReportedAt?: string | null;
  id: string;
  status: string;
  silencedUntil?: string | null;
  title?: string;
  assignee?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface EventDetail {
  event: MonitorEvent;
  verdicts: EventVerdict[];
  evidence: EventEvidence[];
  ticket: Ticket | null;
  notifications: Notification[];
  actions: EventAction[];
}

export interface HealthMetric {
  label?: string;
  value?: string | number | null;
  unit?: string;
  status?: "healthy" | "warning" | "error" | "unknown" | string;
  details?: string;
}

/** Design 「发现与送达时延」: one alert's stage times (server/routes/monitor/health.ts latencyRow). */
export interface LatencyRow {
  eventId: string; title: string; mode: string;
  happenedAt: string | null; receivedAt: string | null; triggeredAt: string | null; judgedAt: string | null;
  deliveredAt: string | null; shownAt: string | null;
  occurToFindMs: number | null; findToNotifyMs: number | null; missing: string[];
}

export interface SourceCheck {
  name: string;
  collectorId: string | null;
  state: "fresh" | "late" | "unknown" | "paused";
  poll: boolean;
  lastAt: string | null;
  nextAt: string | null;
  checking: boolean;
  failed: boolean;
  invalid: boolean;
}

export interface Health {
  sourceChecks?: SourceCheck[];
  observedAt?: string | null;
  reliability?: {
    gateway?: { failedAt: string; reason: string; recoveredAt: string | null };
    sends: { ref: string; channel: string; outcome: string; reason: string | null; attempts: number; createdAt: string; acceptedAt: string | null }[];
    actions: { tool: string; at: string; receipt: string | null; revision: number | null; attempt: number | null }[];
    sources: { name: string; completeAt: string | null; observedAt: string | null; error: string | null }[];
  };
  latency?: LatencyRow[];
  status: string;
  metrics: Record<string, HealthMetric | string | number | null>;
  issues: Array<{
    id?: string;
    title?: string;
    message?: string;
    severity?: string;
    status?: string;
  }>;
}

export interface Notification {
  id: string;
  eventId: string;
  title: string;
  objectType: string;
  objectRef: string;
  severity: "INFO" | "LOW" | "MEDIUM" | "HIGH" | "CRITICAL" | "UNKNOWN";
  reason?: string | null;
  evidenceAt?: string | null;
  detailsAvailable: boolean;
  channel?: string;
  /** 076: 风险告警 / 人工复核提醒 / 恢复通知. */
  kind?: "RISK_ALERT" | "REVIEW_REMINDER" | "RECOVERY";
  status: "PENDING" | "DELIVERED" | "FAILED" | "UNKNOWN" | "SILENCED";
  createdAt: string;
  /** Line B2 (PA-15): this member's local reminder and the task it belongs to. */
  reminder?: { state: "GENERATED" | "SHOWN" | "READ" | "UNKNOWN"; task?: { id: string; receipt: string | null } };
}

export interface Operation {
  operationId: string;
  status: "QUEUED" | "RUNNING" | "SUBMITTING" | "WAITING_APPROVAL" | "SUBMIT_UNKNOWN" | "DONE" | "FAILED";
  result?: unknown;
  failureReason?: string;
  updatedAt?: string;
}

export interface ApiList<T> {
  items: T[];
}

export interface ApiError extends Error {
  status?: number;
}
