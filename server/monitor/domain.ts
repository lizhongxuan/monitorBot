export const roles = ["super_admin", "admin", "reviewer", "operator", "viewer"] as const;
export type Role = (typeof roles)[number];

export interface Actor {
  userId: string;
  displayName: string;
  organizationId: string;
  projectId: string;
  roles: Role[];
  authMode: "local" | "fixture" | "oidc" | "source";
  csrfToken: string;
}

export interface TimeWindow {
  from: string;
  to: string;
}

export type RequestStatus = "RECEIVED" | "TRIALING" | "GAPS" | "READY";
export interface MonitorRequest {
  id: string;
  organizationId: string;
  projectId: string;
  title: string;
  description: string;
  objectType: string;
  scope: Record<string, unknown>;
  timeWindow: TimeWindow;
  status: RequestStatus;
  createdBy: string;
  createdAt: string;
}

export interface Capability {
  id: string;
  organizationId: string;
  projectId: string;
  name: string;
  domain: string;
  objectType: string;
  tags: string[];
  scope: Record<string, unknown>;
  freshnessSeconds: number;
  status: "AVAILABLE" | "LIMITED" | "UNAVAILABLE";
  sourceType: string;
  credentialRef?: string;
}

export interface Gap {
  id: string;
  organizationId: string;
  projectId: string;
  title: string;
  reason: string;
  impact: string;
  recommendation: string;
  status: "OPEN" | "RESOLVED";
  requestIds: string[];
}

export type OperationStatus = "QUEUED" | "RUNNING" | "SUBMITTING" | "WAITING_APPROVAL" | "SUBMIT_UNKNOWN" | "DONE" | "FAILED";
export interface Operation {
  id: string;
  organizationId: string;
  projectId: string;
  type: string;
  status: OperationStatus;
  result?: Record<string, unknown>;
  error?: string;
  updatedAt: string;
}

export interface VersionSummary {
  version: number;
  status: "DRAFT" | "PENDING_REVIEW" | "APPROVED" | "REJECTED" | "ACTIVE" | "PAUSED";
  createdAt: string;
}

export interface VersionedConfig {
  id: string;
  organizationId: string;
  projectId: string;
  name: string;
  status: string;
  currentVersion: number;
  versions: VersionSummary[];
}

export interface MonitorEvent {
  id: string;
  organizationId: string;
  projectId: string;
  title: string;
  objectType: string;
  severity: "INFO" | "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
  verdict: "PASS" | "RISK" | "UNKNOWN";
  status: "OPEN" | "ACKNOWLEDGED" | "RESOLVED" | "SILENCED";
  observedAt: string;
  ruleVersion: number;
  evidenceCount: number;
}

export interface Notification {
  id: string;
  organizationId: string;
  projectId: string;
  eventId: string;
  title: string;
  status: "PENDING" | "DELIVERED" | "FAILED" | "UNKNOWN";
  createdAt: string;
}

export interface HealthIssue {
  id: string;
  kind: string;
  status: "OK" | "DEGRADED" | "FAILED" | "UNKNOWN";
  summary: string;
  affectedCount: number;
  observedAt: string;
}

export interface HealthSnapshot {
  status: "OK" | "DEGRADED" | "FAILED" | "UNKNOWN";
  metrics: Record<string, number | string | null>;
  issues: HealthIssue[];
  observedAt: string;
}

export interface TrialResult {
  status: "READY" | "GAPS" | "BLOCKED";
  capabilityIds: string[];
  gaps: Array<Omit<Gap, "organizationId" | "projectId">>;
  evidenceRefs: string[];
}
