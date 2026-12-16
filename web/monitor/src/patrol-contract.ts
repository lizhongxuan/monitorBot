// Line E (PA-16/PA-17): types shared by the patrol, field-remap routes and any page that shows them.
// Server: server/monitor/patrol.ts, server/monitor/field-remap.ts, server/routes/monitor/line-e.ts.

export type FaultKind = "SILENT" | "FIELD_CHANGE" | "AUTHORIZATION" | "CURSOR" | "DELIVERY";
export type PatrolCheckId = "authorization" | "heartbeat" | "fields" | "cursor" | "trial" | "delivery";

export interface PatrolCheck {
  /** null for project-wide checks (delivery). */
  collectorId: string | null;
  name: string;
  items: Array<{ id: PatrolCheckId; ok: boolean; detail: string }>;
}

export interface PatrolRunView {
  bucket: string;
  startedAt: string;
  finishedAt: string | null;
  checks: PatrolCheck[];
  opened: number;
  merged: number;
  recovered: number;
  /** Always 0: a patrol never calls a model. */
  modelCalls: number;
}

export interface FaultSpan { from: string; to: string; events: number }

export interface PatrolFaultView {
  id: string;
  faultKey: string;
  collectorId: string | null;
  kind: FaultKind;
  status: "OPEN" | "RECOVERED";
  startedAt: string;
  lastTrustedAt: string | null;
  detectedAt: string;
  lastSeenAt: string;
  recoveredAt: string | null;
  occurrences: number;
  detail: { reason?: string; collectorName?: string; missing?: string[]; mapping?: Record<string, string> } & Record<string, unknown>;
  impact: { rules?: Array<{ ruleId: string; name: string; version: number }>; tasks?: Array<{ taskId: string; userId: string; receipt: string | null; title: string | null }> };
  recovery: { backfilled: FaultSpan[]; missing: FaultSpan[] } | null;
  fixTaskId: string | null;
  fixTaskReceipt: string | null;
}

export type FieldRemapStatus = "FAILED" | "NEEDS_CONFIRM" | "SWITCH_FAILED" | "SWITCHED" | "ROLLED_BACK" | "SWITCHING";

export interface FieldRemapGrantView {
  id: string;
  ruleId: string;
  fields: string[];
  ruleVersion: number;
  status: "ACTIVE" | "REVOKED";
  createdBy: string;
  createdAt: string;
  revokedAt: string | null;
}

export interface FieldRemapRunView {
  id: string;
  faultId: string;
  ruleId: string;
  grantId: string | null;
  mapping: Record<string, string>;
  fromVersion: number;
  toVersion: number | null;
  status: FieldRemapStatus;
  reason: string;
  checks: Array<{ id: "history" | "missing" | "duplicate" | "fresh" | "remap_only" | "value_kind" | "meaning" | "grant" | "power_boundary" | "post_switch"; ok: boolean; detail: string }>;
  diff: unknown[];
  evidence: Record<string, unknown>;
  createdAt: string;
}

export interface CreateFieldRemapGrantBody { requestId: string; fields: string[] }
export interface RevokeFieldRemapGrantBody { requestId: string }
