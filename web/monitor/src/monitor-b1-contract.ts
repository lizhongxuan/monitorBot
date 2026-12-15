// Line B1 (PA-09, PA-10, PA-11, PA-13) response shapes. Server code is in
// server/monitor/{source-profile,monitor-strategy,config-combinations,collector-coverage}.ts.

// PA-09: GET /capabilities items gain sourceProfile and delivery.
export interface SourceProfile {
  push: "RELIABLE" | "BEST_EFFORT" | "NONE";
  incrementalQuery: boolean;
  historyRetentionSeconds: number | null;
  rateLimitPerHour: number | null;
  identityScope: string;
}
export interface SourceDelivery {
  mode: "SUBSCRIBE" | "POLL" | "UNAVAILABLE";
  /** "可靠推送" | "只可查询" | "推送（不保证送达）" | "未启用" */
  label: string;
  reason: string;
  declared: boolean;
  backfill: boolean;
}

// PA-10: GET /requests/:id/strategy -> { strategy: MonitorStrategy | null, proposal: StrategyProposal }
export interface StrategyPlan {
  mode: "SUBSCRIBE" | "POLL";
  cadenceSeconds: number | null;
  expectedLatencySeconds: number;
  pollsPerDay: number;
  modelCallsPerDay: number;
  reason: string;
  notes: string[];
}
export interface StrategyProposal {
  requestId: string;
  missing: string[];
  capability: { id: string; name: string; delivery: SourceDelivery } | null;
  collectorId: string | null;
  ruleId: string | null;
  reused: boolean;
  plan: StrategyPlan | null;
  reason: string;
}
export interface MonitorStrategy extends Omit<StrategyPlan, "notes"> {
  id: string;
  requestId: string;
  capabilityId: string;
  collectorId: string | null;
  ruleId: string | null;
  reusedCollector: boolean;
  chosenBy: "AUTO" | "USER";
  notes: string[];
  status: "ACTIVE" | "PAUSED" | "CANCELLED";
  version: number;
  updatedAt: string;
  /** Only on POST /strategy: true when nothing changed and no new version was made. */
  unchanged?: boolean;
}

// PA-11: GET /rules/:id/combinations -> { items: ConfigCombination[] }
export interface CombinationCheck { id: string; ok: boolean; detail: string }
export interface ConfigCombination {
  id: string;
  ruleId: string;
  ruleVersion: number;
  collectorId: string;
  collectorVersion: number;
  status: "CANDIDATE" | "ACTIVE" | "SUPERSEDED" | "EXPIRED" | "FAILED" | "DISCARDED";
  diff: Array<{ path: string; kind: "added" | "removed" | "changed"; before: string; after: string }>;
  precheck: CombinationCheck[] | null;
  previousId: string | null;
  expiresAt: string;
  activatedAt: string | null;
  version: number;
}

// PA-13: GET /collectors/:id/coverage
export interface CoverageGap {
  id: string;
  gapStart: string;
  gapEnd: string;
  cause: "OFFLINE" | "SOURCE_ERROR";
  status: "BACKFILLING" | "BACKFILLED" | "MISSING";
  reason: string;
  backfilledEvents: number;
  resolvedAt: string | null;
}
export interface CollectorCoverage {
  collectorId: string;
  current: "OK" | "UNKNOWN" | "PAUSED" | "NOT_RUNNING";
  reason: string;
  lastTrustedAt: string | null;
  lastAttemptAt: string | null;
  lastAttemptOutcome: "SUCCEEDED" | "FAILED" | null;
  gaps: CoverageGap[];
}
