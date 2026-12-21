import type { QueryResult, QueryResultRow } from "pg";
import type { StoreScope } from "./store/types.ts";

export interface Queryable {
  query<Row extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: readonly unknown[],
  ): Promise<QueryResult<Row>>;
}

export type JudgmentRootCause =
  | "page_missing_false_positive"
  | "sync_delay"
  | "real_late_submission"
  | "draft_only";

export interface CoverageGapEvidence {
  id: string;
  collectorId?: string;
  gapStart: string;
  gapEnd: string;
  cause: string;
  status: string;
  reason: string;
  resolvedAt: string | null;
}

export interface JudgmentClassificationInput {
  deadlineAt: string | Date;
  judgedAt: string | Date;
  coverageComplete: boolean;
  overlappingCoverageGaps?: ReadonlyArray<{
    gapStart: string | Date;
    gapEnd: string | Date;
    status?: string;
  }>;
  memberStatus?: string | null;
  submittedAt?: string | Date | null;
  observedAt?: string | Date | null;
}

export interface JudgmentTimelineEntry {
  at: string;
  source: "roster" | "collection_state" | "coverage_gap" | "local_event" | "audit_log";
  kind: string;
  summary: string;
  details?: Record<string, unknown>;
}

export interface JudgmentExplanation {
  caseId: string;
  memberKey: string;
  memberName: string;
  rootCause: JudgmentRootCause;
  deadlineAt: string | null;
  judgedAt: string | null;
  submittedAt: string | null;
  observedAt: string | null;
  memberStatus: string | null;
  coverageComplete: boolean;
  overlappingCoverageGaps: CoverageGapEvidence[];
  timeline: JudgmentTimelineEntry[];
}

function toMs(value: string | Date | null | undefined): number | null {
  if (value == null) return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function toIso(value: string | Date | null | undefined): string | null {
  const ms = toMs(value);
  return ms === null ? null : new Date(ms).toISOString();
}

/**
 * OPT-08: Deterministic root-cause classifier for missing/late judgment explanations.
 */
export function classifyJudgmentCause(input: JudgmentClassificationInput): JudgmentRootCause {
  const deadlineMs = toMs(input.deadlineAt);
  const judgedMs = toMs(input.judgedAt);
  if (deadlineMs === null || judgedMs === null) {
    throw new Error("deadlineAt and judgedAt must be valid timestamps");
  }

  const hasGap =
    !input.coverageComplete ||
    Boolean(
      input.overlappingCoverageGaps?.some((gap) => {
        const startMs = toMs(gap.gapStart);
        const endMs = toMs(gap.gapEnd);
        if (startMs === null || endMs === null) return false;
        // Gap overlaps the window around deadline/judgment time
        const windowStart = Math.min(deadlineMs, judgedMs);
        const windowEnd = Math.max(deadlineMs, judgedMs);
        return startMs <= windowEnd && endMs >= windowStart;
      }),
    );

  if (hasGap) {
    return "page_missing_false_positive";
  }

  if (input.memberStatus === "draft") {
    return "draft_only";
  }

  const submittedMs = toMs(input.submittedAt);
  const observedMs = toMs(input.observedAt);

  if (submittedMs !== null && observedMs !== null && submittedMs <= deadlineMs && observedMs > deadlineMs) {
    return "sync_delay";
  }

  if (submittedMs !== null && submittedMs > deadlineMs) {
    return "real_late_submission";
  }

  return "real_late_submission";
}

interface RosterMember {
  key?: string;
  id?: string;
  name?: string;
  storeName?: string;
  aliases?: string[];
}

interface CollectionMemberState {
  key?: string;
  id?: string;
  name?: string;
  storeName?: string;
  status?: string;
  submittedAt?: string | null;
  observedAt?: string | null;
  checkedAt?: string | null;
  coverageComplete?: boolean;
}

interface CollectionStateShape {
  coverageComplete?: boolean;
  checkedAt?: string | null;
  members?: CollectionMemberState[] | Record<string, CollectionMemberState>;
}

function matchesMember(
  item: { key?: string; id?: string; name?: string; storeName?: string; aliases?: string[] },
  memberKey: string,
): boolean {
  const target = memberKey.trim();
  if (!target) return false;
  if (item.key === target || item.id === target || item.name === target || item.storeName === target) return true;
  if (Array.isArray(item.aliases) && item.aliases.includes(target)) return true;
  return false;
}

function extractRosterMembers(roster: unknown): RosterMember[] {
  if (Array.isArray(roster)) {
    return roster.filter((x): x is RosterMember => Boolean(x && typeof x === "object"));
  }
  if (roster && typeof roster === "object" && Array.isArray((roster as { members?: unknown }).members)) {
    return ((roster as { members: unknown[] }).members).filter(
      (x): x is RosterMember => Boolean(x && typeof x === "object"),
    );
  }
  return [];
}

function extractCollectionMember(
  state: CollectionStateShape | null | undefined,
  memberKey: string,
): CollectionMemberState | null {
  if (!state?.members) return null;
  if (Array.isArray(state.members)) {
    return state.members.find((m) => matchesMember(m, memberKey)) ?? null;
  }
  if (typeof state.members === "object") {
    const direct = state.members[memberKey];
    if (direct) return direct;
    for (const [k, v] of Object.entries(state.members)) {
      if (k === memberKey || (v && matchesMember(v, memberKey))) return v;
    }
  }
  return null;
}

export interface ReconstructTimelineInput {
  caseId: string;
  memberKey: string;
  collectorId?: string | null;
  deadlineAt?: string | Date | null;
}

/**
 * OPT-08: Reconstructs a unified judgment timeline for a local case / member
 * by reading `roster`, `collection_state`, `collector_coverage_gaps`,
 * `monitor_local_events`, and `audit_log` within member-level RLS isolation.
 */
export async function reconstructJudgmentTimeline(
  tx: Queryable,
  scope: StoreScope,
  input: ReconstructTimelineInput,
): Promise<JudgmentExplanation> {
  const caseResult = await tx.query<{
    id: string;
    roster: unknown;
    collectionState: CollectionStateShape | null;
    dueAt: Date | null;
    checkedAt: Date | null;
    state: string;
  }>(
    `SELECT id,
            roster,
            collection_state AS "collectionState",
            due_at AS "dueAt",
            checked_at AS "checkedAt",
            state
       FROM monitor_local_cases
      WHERE organization_id = $1 AND project_id = $2 AND user_id = $3 AND id = $4`,
    [scope.organizationId, scope.projectId, scope.userId, input.caseId],
  );

  const localCase = caseResult.rows[0];
  if (!localCase) {
    throw new Error(`Local case not found in scope: ${input.caseId}`);
  }

  const eventsResult = await tx.query<{
    id: string;
    kind: string;
    at: Date;
    slotAt: Date | null;
    notice: string | null;
    evidence: Record<string, unknown> | null;
    decisionKey: string | null;
    supersededAt: Date | null;
    supersededBy: string | null;
    correctionReason: string | null;
  }>(
    `SELECT id,
            kind,
            at,
            slot_at AS "slotAt",
            notice,
            evidence,
            decision_key AS "decisionKey",
            superseded_at AS "supersededAt",
            superseded_by AS "supersededBy",
            correction_reason AS "correctionReason"
       FROM monitor_local_events
      WHERE organization_id = $1 AND project_id = $2 AND user_id = $3 AND case_id = $4
      ORDER BY at ASC, id ASC`,
    [scope.organizationId, scope.projectId, scope.userId, input.caseId],
  );

  const gapsResult = await tx.query<{
    id: string;
    collectorId: string;
    gapStart: Date;
    gapEnd: Date;
    cause: string;
    status: string;
    reason: string;
    resolvedAt: Date | null;
  }>(
    `SELECT id,
            collector_id AS "collectorId",
            gap_start AS "gapStart",
            gap_end AS "gapEnd",
            cause,
            status,
            reason,
            resolved_at AS "resolvedAt"
       FROM collector_coverage_gaps
      WHERE organization_id = $1 AND project_id = $2
        AND ($3::text IS NULL OR collector_id::text = $3)
      ORDER BY gap_start ASC, id ASC
      LIMIT 100`,
    [scope.organizationId, scope.projectId, input.collectorId ?? null],
  );

  const auditResult = await tx.query<{
    id: string;
    action: string;
    outcome: string;
    objectId: string;
    occurredAt: Date;
    details: Record<string, unknown> | null;
  }>(
    `SELECT id,
            action,
            outcome,
            object_id AS "objectId",
            occurred_at AS "occurredAt",
            details
       FROM audit_log
      WHERE organization_id = $1 AND project_id = $2
        AND (object_id = $3 OR ($4::text IS NOT NULL AND object_id = $4))
      ORDER BY occurred_at ASC, id ASC
      LIMIT 200`,
    [scope.organizationId, scope.projectId, input.caseId, input.collectorId ?? null],
  );

  const rosterMembers = extractRosterMembers(localCase.roster);
  const rosterEntry = rosterMembers.find((m) => matchesMember(m, input.memberKey)) ?? null;
  const memberState = extractCollectionMember(localCase.collectionState, input.memberKey);
  const memberName = rosterEntry?.name ?? rosterEntry?.storeName ?? memberState?.name ?? input.memberKey;

  const deadlineIso = toIso(input.deadlineAt ?? localCase.dueAt);
  const lastEventAt = eventsResult.rows.at(-1)?.at ?? null;
  const judgedIso = toIso(
    memberState?.checkedAt ?? localCase.collectionState?.checkedAt ?? localCase.checkedAt ?? lastEventAt,
  );
  const submittedIso = toIso(memberState?.submittedAt);
  const observedIso = toIso(memberState?.observedAt);
  const memberStatus = memberState?.status ?? null;
  const coverageComplete =
    memberState?.coverageComplete !== undefined
      ? Boolean(memberState.coverageComplete)
      : localCase.collectionState?.coverageComplete !== undefined
        ? Boolean(localCase.collectionState.coverageComplete)
        : true;

  const deadlineMs = toMs(deadlineIso);
  const judgedMs = toMs(judgedIso);
  const overlappingCoverageGaps: CoverageGapEvidence[] = gapsResult.rows
    .map((g) => ({
      id: g.id,
      collectorId: g.collectorId,
      gapStart: new Date(g.gapStart).toISOString(),
      gapEnd: new Date(g.gapEnd).toISOString(),
      cause: g.cause,
      status: g.status,
      reason: g.reason,
      resolvedAt: g.resolvedAt ? new Date(g.resolvedAt).toISOString() : null,
    }))
    .filter((g) => {
      if (deadlineMs === null || judgedMs === null) return true;
      const startMs = Date.parse(g.gapStart);
      const endMs = Date.parse(g.gapEnd);
      const winStart = Math.min(deadlineMs, judgedMs);
      const winEnd = Math.max(deadlineMs, judgedMs);
      return startMs <= winEnd && endMs >= winStart;
    });

  const timeline: JudgmentTimelineEntry[] = [];

  if (rosterEntry && deadlineIso) {
    timeline.push({
      at: deadlineIso,
      source: "roster",
      kind: "deadline",
      summary: `应交名单包含 ${memberName}，截止时间 ${deadlineIso}`,
    });
  }

  if (submittedIso) {
    timeline.push({
      at: submittedIso,
      source: "collection_state",
      kind: "member_submitted",
      summary: `${memberName} 提交时间 ${submittedIso}`,
      details: { status: memberStatus },
    });
  }

  if (observedIso) {
    timeline.push({
      at: observedIso,
      source: "collection_state",
      kind: "member_observed",
      summary: `系统同步/读取到 ${memberName} 状态(${memberStatus ?? "unknown"})`,
      details: { status: memberStatus, coverageComplete },
    });
  }

  for (const gap of overlappingCoverageGaps) {
    timeline.push({
      at: gap.gapStart,
      source: "coverage_gap",
      kind: gap.cause,
      summary: `采集覆盖缺口 [${gap.gapStart} ~ ${gap.gapEnd}] (${gap.status}): ${gap.reason}`,
      details: { gapId: gap.id, status: gap.status, resolvedAt: gap.resolvedAt },
    });
  }

  for (const ev of eventsResult.rows) {
    const atIso = new Date(ev.at).toISOString();
    timeline.push({
      at: atIso,
      source: "local_event",
      kind: ev.kind,
      summary: ev.notice ?? `事件 ${ev.kind}`,
      details: {
        eventId: ev.id,
        decisionKey: ev.decisionKey,
        supersededAt: ev.supersededAt ? new Date(ev.supersededAt).toISOString() : null,
        supersededBy: ev.supersededBy,
        correctionReason: ev.correctionReason,
      },
    });
  }

  for (const audit of auditResult.rows) {
    const entry: JudgmentTimelineEntry = {
      at: new Date(audit.occurredAt).toISOString(),
      source: "audit_log",
      kind: `${audit.action}:${audit.outcome}`,
      summary: `审计记录 ${audit.action} (${audit.outcome})`,
    };
    if (audit.details != null) entry.details = audit.details;
    timeline.push(entry);
  }

  timeline.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));

  const rootCause = classifyJudgmentCause({
    deadlineAt: deadlineIso ?? judgedIso ?? new Date(0).toISOString(),
    judgedAt: judgedIso ?? deadlineIso ?? new Date(0).toISOString(),
    coverageComplete,
    overlappingCoverageGaps,
    memberStatus,
    submittedAt: submittedIso,
    observedAt: observedIso,
  });

  return {
    caseId: input.caseId,
    memberKey: input.memberKey,
    memberName,
    rootCause,
    deadlineAt: deadlineIso,
    judgedAt: judgedIso,
    submittedAt: submittedIso,
    observedAt: observedIso,
    memberStatus,
    coverageComplete,
    overlappingCoverageGaps,
    timeline,
  };
}

export interface CorrectEventInPlaceInput {
  correctedNotice: string;
  reason: string;
  replacementEventId: string;
}

export interface CorrectEventInPlaceResult {
  supersededEventId: string;
  replacementEventId: string;
  correctedNotice: string;
  reason: string;
  supersededAt: string;
  mutatedAlertRules: false;
}

/**
 * OPT-08: Marks a prior wrong event in `monitor_local_events` as superseded in-place
 * (`superseded_at = clock_timestamp()`, `superseded_by = replacementEventId`,
 * `correction_reason = reason`), strictly within member-level RLS scope and
 * WITHOUT mutating any alert rules or recipients.
 */
export async function correctEventInPlace(
  tx: Queryable,
  scope: StoreScope,
  eventId: string,
  input: CorrectEventInPlaceInput,
): Promise<CorrectEventInPlaceResult> {
  if (!input.reason.trim() || input.reason.length > 300) {
    throw new Error("correction reason must be 1..300 characters");
  }
  if (!input.replacementEventId.trim()) {
    throw new Error("replacementEventId is required");
  }

  const result = await tx.query<{
    id: string;
    supersededAt: Date;
    supersededBy: string;
    correctionReason: string;
  }>(
    `UPDATE monitor_local_events
        SET superseded_at = clock_timestamp(),
            superseded_by = $5::uuid,
            correction_reason = $6
      WHERE organization_id = $1 AND project_id = $2 AND user_id = $3
        AND id = $4::uuid
        AND superseded_at IS NULL
      RETURNING id,
                superseded_at AS "supersededAt",
                superseded_by AS "supersededBy",
                correction_reason AS "correctionReason"`,
    [
      scope.organizationId,
      scope.projectId,
      scope.userId,
      eventId,
      input.replacementEventId,
      input.reason,
    ],
  );

  const row = result.rows[0];
  if (!row) {
    throw new Error(`Event not found or already superseded in scope: ${eventId}`);
  }

  return {
    supersededEventId: row.id,
    replacementEventId: row.supersededBy,
    correctedNotice: input.correctedNotice,
    reason: row.correctionReason,
    supersededAt: new Date(row.supersededAt).toISOString(),
    mutatedAlertRules: false,
  };
}

export interface ReplaySampleMember {
  memberKey: string;
  memberName?: string;
  memberStatus?: string | null;
  submittedAt?: string | null;
  observedAt?: string | null;
  coverageComplete?: boolean;
  overlappingCoverageGaps?: Array<{ gapStart: string; gapEnd: string; status?: string }>;
  rawNotes?: string;
  sourcePath?: string;
}

export interface ReplayCaseSnapshot {
  caseId: string;
  deadlineAt: string;
  judgedAt: string;
  coverageComplete: boolean;
  overlappingCoverageGaps?: Array<{ gapStart: string; gapEnd: string; status?: string }>;
  members: ReplaySampleMember[];
  metadata?: Record<string, unknown>;
}

export interface ReplayMemberResult {
  memberKey: string;
  rootCause: JudgmentRootCause;
}

export interface ReplaySanitizedCaseResult {
  sanitizedSnapshot: ReplayCaseSnapshot;
  results: ReplayMemberResult[];
  summary: Record<JudgmentRootCause, number>;
}

const REDACT_PATTERNS: Array<[RegExp, string]> = [
  // Bearer / API tokens
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [REDACTED_TOKEN]"],
  [/\b(?:sk|pk|ghp|gho|ghu|ghs|xoxb|xoxp|pat)[-_][A-Za-z0-9_-]{8,}\b/g, "[REDACTED_TOKEN]"],
  [/\b(?:token|api[_-]?key|secret|password)\s*[:=]\s*["']?[^\s"',;]{6,}["']?/gi, "[REDACTED_SECRET]"],
  // Emails
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[REDACTED_EMAIL]"],
  // macOS / Linux personal home paths
  [/\/(?:Users|home)\/[^\s"'`,;)}\]]+/g, "[REDACTED_PATH]"],
  // Windows personal paths
  [/[A-Za-z]:\\Users\\[^\s"'`,;)}\]]+/g, "[REDACTED_PATH]"],
];

function sanitizeString(value: string): string {
  let out = value;
  for (const [pattern, replacement] of REDACT_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

function sanitizeValue<T>(value: T): T {
  if (typeof value === "string") return sanitizeString(value) as unknown as T;
  if (Array.isArray(value)) return value.map((item) => sanitizeValue(item)) as unknown as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = sanitizeValue(v);
    }
    return out as T;
  }
  return value;
}

/**
 * OPT-08: Pure replay helper on a sanitized copy of a case snapshot (redacting
 * personal file paths, emails, and tokens) to verify checker fixes on the exact
 * same sample set without mutating production data or leaking PII.
 */
export function replaySanitizedCase(
  snapshot: ReplayCaseSnapshot,
  checker: (input: JudgmentClassificationInput) => JudgmentRootCause = classifyJudgmentCause,
): ReplaySanitizedCaseResult {
  const sanitizedSnapshot = sanitizeValue(structuredClone(snapshot));
  const summary: Record<JudgmentRootCause, number> = {
    page_missing_false_positive: 0,
    sync_delay: 0,
    real_late_submission: 0,
    draft_only: 0,
  };

  const results: ReplayMemberResult[] = sanitizedSnapshot.members.map((member) => {
    const gaps = member.overlappingCoverageGaps ?? sanitizedSnapshot.overlappingCoverageGaps;
    const input: JudgmentClassificationInput = {
      deadlineAt: sanitizedSnapshot.deadlineAt,
      judgedAt: sanitizedSnapshot.judgedAt,
      coverageComplete: member.coverageComplete ?? sanitizedSnapshot.coverageComplete,
      memberStatus: member.memberStatus ?? null,
      submittedAt: member.submittedAt ?? null,
      observedAt: member.observedAt ?? null,
    };
    if (gaps !== undefined) input.overlappingCoverageGaps = gaps;
    const rootCause = checker(input);
    summary[rootCause] += 1;
    return { memberKey: member.memberKey, rootCause };
  });

  return { sanitizedSnapshot, results, summary };
}
