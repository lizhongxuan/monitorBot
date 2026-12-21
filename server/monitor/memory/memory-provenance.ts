// OPT-10: Memory taxonomy, provenance, member/project isolation, exposure audit,
// and deterministic epoch-based thread/cache staleness detection.
import { randomUUID } from "node:crypto";
import type { StoreScope, StoreTransaction } from "../store/types.ts";

export const MEMORY_CATEGORIES = ["fact", "preference", "decision", "inference"] as const;
export type MemoryCategory = typeof MEMORY_CATEGORIES[number];

export const EXPOSURE_TARGET_TYPES = ["chat_turn", "task_attempt", "local_case"] as const;
export type ExposureTargetType = typeof EXPOSURE_TARGET_TYPES[number];

export interface ProvenanceMemoryItem {
  id: string;
  topic: string;
  value: string;
  /** Business project scope; empty string / omitted means global (applies to all projects). */
  project?: string | null;
  status: string;
  category?: MemoryCategory;
  version?: number;
  expiresAt?: string | Date | null;
  reviewCondition?: string | null;
  confidence?: number | null;
  counterEvidence?: readonly unknown[];
  confirmed?: boolean;
  /** Optional tenant/member markers for strict defense-in-depth isolation checks. */
  organizationId?: string;
  projectId?: string;
  userId?: string;
}

export interface FilterApplicableMemoriesOptions {
  /** Target business project name. Empty / omitted selects global items only. */
  project?: string;
  /** Reference timestamp for expiry checks (defaults to current time). */
  now?: Date | string | number;
  /** Unconfirmed inferences are excluded by default unless explicitly requested. */
  includeUnconfirmedInferences?: boolean;
  /** Optional member/tenant scope for defense-in-depth member isolation. */
  scope?: Partial<StoreScope>;
}

export interface MemoryExposureEntry {
  id: string;
  topic?: string;
  category?: MemoryCategory;
  version?: number;
  project?: string;
  reason?: string;
  [key: string]: unknown;
}

export interface RecordMemoryExposureInput {
  targetType: ExposureTargetType;
  targetId: string;
  revision?: number;
  memoryEpoch: number;
  candidates: readonly MemoryExposureEntry[];
  injected: readonly MemoryExposureEntry[];
  cited: readonly MemoryExposureEntry[];
}

export interface MemoryExposureRow {
  organization_id: string;
  project_id: string;
  user_id: string;
  id: string;
  target_type: ExposureTargetType;
  target_id: string;
  revision: number;
  memory_epoch: string | number;
  candidates: MemoryExposureEntry[];
  injected: MemoryExposureEntry[];
  cited: MemoryExposureEntry[];
  created_at: Date;
}

export interface MemoryExposureView {
  id: string;
  targetType: ExposureTargetType;
  targetId: string;
  revision: number;
  memoryEpoch: number;
  candidates: MemoryExposureEntry[];
  injected: MemoryExposureEntry[];
  cited: MemoryExposureEntry[];
  createdAt: string;
}

export interface ThreadMemoryStaleInput {
  lastEpoch: number;
  injectedIds: readonly string[];
  now?: Date | string | number;
}

function toTimestampMs(value: Date | string | number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function ownerParams(scope: StoreScope): [string, string, string] {
  return [scope.organizationId, scope.projectId, scope.userId];
}

function assertValidExposureTarget(targetType: string): asserts targetType is ExposureTargetType {
  if (!(EXPOSURE_TARGET_TYPES as readonly string[]).includes(targetType)) {
    throw Object.assign(new Error(`Invalid exposure targetType: ${targetType}`), { statusCode: 400 });
  }
}

function toExposureView(row: MemoryExposureRow): MemoryExposureView {
  return {
    id: row.id,
    targetType: row.target_type,
    targetId: row.target_id,
    revision: row.revision,
    memoryEpoch: Number(row.memory_epoch),
    candidates: Array.isArray(row.candidates) ? row.candidates : [],
    injected: Array.isArray(row.injected) ? row.injected : [],
    cited: Array.isArray(row.cited) ? row.cited : [],
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  };
}

/**
 * Filters candidate memories for a target project and timestamp:
 * - Enforces member/tenant scope isolation (if scope markers are present on items)
 * - Enforces business project isolation (project A items never leak into project B; global items apply to both)
 * - Project-specific active items shadow global items on the same topic
 * - Excludes non-active items, expired items (expires_at <= now), and unconfirmed inferences unless requested
 */
export function filterApplicableMemories<T extends ProvenanceMemoryItem>(
  items: readonly T[],
  options: FilterApplicableMemoriesOptions = {},
): T[] {
  const nowMs = toTimestampMs(options.now) ?? Date.now();
  const targetProject = (options.project ?? "").trim();
  const includeUnconfirmed = options.includeUnconfirmedInferences === true;
  const scope = options.scope;

  const eligible: T[] = [];
  for (const item of items) {
    if (scope) {
      if (scope.organizationId && item.organizationId && item.organizationId !== scope.organizationId) continue;
      if (scope.projectId && item.projectId && item.projectId !== scope.projectId) continue;
      if (scope.userId && item.userId && item.userId !== scope.userId) continue;
    }

    if (item.status !== "active") continue;

    if (item.expiresAt !== null && item.expiresAt !== undefined) {
      const expiresMs = toTimestampMs(item.expiresAt);
      if (expiresMs === null || expiresMs <= nowMs) continue;
    }

    if (item.category === "inference" && item.confirmed !== true && !includeUnconfirmed) {
      continue;
    }

    const itemProject = (item.project ?? "").trim();
    if (itemProject !== "") {
      if (targetProject === "" || itemProject !== targetProject) continue;
    }

    eligible.push(item);
  }

  if (targetProject === "") {
    return eligible;
  }

  const projectTopics = new Set<string>();
  for (const item of eligible) {
    if ((item.project ?? "").trim() === targetProject) {
      projectTopics.add(item.topic);
    }
  }

  return eligible.filter(item => {
    const itemProject = (item.project ?? "").trim();
    return itemProject === targetProject || !projectTopics.has(item.topic);
  });
}

/**
 * Deterministic member-scoped memory epoch computed from the latest updated_at / forgotten_at
 * across monitor_preferences (microsecond precision). Any forget or edit advances the epoch.
 */
export async function currentMemoryEpoch(
  tx: StoreTransaction,
  scope: StoreScope,
): Promise<number> {
  const result = await tx.query<{ epoch: string }>(
    `SELECT COALESCE(
       FLOOR(
         EXTRACT(EPOCH FROM MAX(GREATEST(updated_at, COALESCE(forgotten_at, updated_at)))) * 1000000
       )::bigint,
       0
     )::text AS epoch
     FROM monitor_preferences
     WHERE organization_id = $1 AND project_id = $2 AND user_id = $3`,
    ownerParams(scope),
  );
  return Number(result.rows[0]?.epoch ?? "0");
}

/**
 * Records a memory exposure audit entry, separately storing candidate memories,
 * actually injected memories, and cited memories for result-detail inspection.
 */
export async function recordMemoryExposure(
  tx: StoreTransaction,
  scope: StoreScope,
  input: RecordMemoryExposureInput,
): Promise<MemoryExposureView> {
  assertValidExposureTarget(input.targetType);
  const revision = input.revision ?? 1;
  if (!Number.isInteger(revision) || revision <= 0) {
    throw Object.assign(new Error("revision must be a positive integer"), { statusCode: 400 });
  }
  if (!Number.isFinite(input.memoryEpoch) || input.memoryEpoch < 0) {
    throw Object.assign(new Error("memoryEpoch must be a non-negative integer"), { statusCode: 400 });
  }

  const id = randomUUID();
  const result = await tx.query<MemoryExposureRow>(
    `INSERT INTO monitor_memory_exposures (
       organization_id, project_id, user_id, id,
       target_type, target_id, revision, memory_epoch,
       candidates, injected, cited
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11::jsonb)
     RETURNING *`,
    [
      scope.organizationId,
      scope.projectId,
      scope.userId,
      id,
      input.targetType,
      input.targetId,
      revision,
      Math.floor(input.memoryEpoch),
      JSON.stringify(input.candidates),
      JSON.stringify(input.injected),
      JSON.stringify(input.cited),
    ],
  );
  return toExposureView(result.rows[0]!);
}

/**
 * Lists memory exposure audit entries for a given target within member-level RLS scope.
 */
export async function listMemoryExposures(
  tx: StoreTransaction,
  scope: StoreScope,
  targetType: ExposureTargetType,
  targetId: string,
): Promise<MemoryExposureView[]> {
  assertValidExposureTarget(targetType);
  const result = await tx.query<MemoryExposureRow>(
    `SELECT * FROM monitor_memory_exposures
     WHERE organization_id = $1 AND project_id = $2 AND user_id = $3
       AND target_type = $4 AND target_id = $5
     ORDER BY created_at DESC, id DESC`,
    [...ownerParams(scope), targetType, targetId],
  );
  return result.rows.map(toExposureView);
}

/**
 * Returns true if the thread/cache memory snapshot is stale and must be invalidated:
 * - currentMemoryEpoch > lastEpoch (any preference was edited or forgotten since snapshot), OR
 * - any previously injected preference ID is missing, non-active/forgotten, updated after lastEpoch, or expired.
 */
export async function isThreadMemoryStale(
  tx: StoreTransaction,
  scope: StoreScope,
  params: ThreadMemoryStaleInput,
): Promise<boolean> {
  const epoch = await currentMemoryEpoch(tx, scope);
  if (epoch > params.lastEpoch) {
    return true;
  }

  const uniqueIds = [...new Set(params.injectedIds.filter(Boolean))];
  if (uniqueIds.length === 0) {
    return false;
  }

  const nowMs = toTimestampMs(params.now) ?? Date.now();
  const result = await tx.query<{
    id: string;
    status: string;
    forgotten_at: Date | null;
    expires_at: Date | null;
    updated_epoch: string;
  }>(
    `SELECT
       id,
       status,
       forgotten_at,
       expires_at,
       FLOOR(EXTRACT(EPOCH FROM updated_at) * 1000000)::bigint::text AS updated_epoch
     FROM monitor_preferences
     WHERE organization_id = $1 AND project_id = $2 AND user_id = $3
       AND id = ANY($4::uuid[])`,
    [...ownerParams(scope), uniqueIds],
  );

  // If any previously injected memory was deleted or is no longer accessible in scope, invalidate.
  if (result.rows.length < uniqueIds.length) {
    return true;
  }

  for (const row of result.rows) {
    if (row.status !== "active" || row.forgotten_at !== null) {
      return true;
    }
    if (row.expires_at !== null && row.expires_at.getTime() <= nowMs) {
      return true;
    }
    if (Number(row.updated_epoch) > params.lastEpoch) {
      return true;
    }
  }

  return false;
}
