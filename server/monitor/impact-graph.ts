import { loadAttendance,updateAttendance, conflict, type AttendanceBinding,type AttendancePlan } from "./attendance-copy.ts";
// OPT-16: Cascading impact graph across suggestions, maintained copies, quote cases,
// waiting steps, and frozen delivered originals.
// Strictly scoped by (organization_id, project_id, user_id, event_key, fact_key).
// Never mutates delivered originals, never overrides explicit owner choices,
// and never extrapolates real prices from headcount or other fact changes.

import { randomUUID } from "node:crypto";
import type { StoreScope, StoreTransaction } from "./store/types.ts";

export const IMPACT_TARGET_KINDS = [
  "suggestion",
  "maintained_copy",
  "quote_case",
  "waiting_step",
  "delivered_original",
] as const;
export type ImpactTargetKind = (typeof IMPACT_TARGET_KINDS)[number];

export const IMPACT_LINK_STATUSES = [
  "current",
  "needs_recheck",
  "updated",
  "draft_ready",
  "frozen_original",
] as const;
export type ImpactLinkStatus = (typeof IMPACT_LINK_STATUSES)[number];

export interface ImpactLinkRow {
  binding?:AttendanceBinding;
  output_file_id?:string;
  organization_id: string;
  project_id: string;
  user_id: string;
  id: string;
  event_key: string;
  fact_key: string;
  fact_value: unknown;
  fact_version: number;
  target_kind: ImpactTargetKind;
  target_ref: string;
  writable: boolean;
  owner_override: boolean;
  status: ImpactLinkStatus;
  note: string | null;
  updated_at: Date | string;
}

export interface ImpactLink {
  outputFileId?:string;
  id: string;
  eventKey: string;
  factKey: string;
  factValue: unknown;
  factVersion: number;
  targetKind: ImpactTargetKind;
  targetRef: string;
  writable: boolean;
  ownerOverride: boolean;
  status: ImpactLinkStatus;
  note: string | null;
  updatedAt: string;
}

export interface RegisterImpactLinkInput {
  eventKey: string;
  factKey: string;
  factValue: unknown;
  factVersion?: number;
  targetKind: ImpactTargetKind;
  targetRef: string;
  writable?: boolean;
  ownerOverride?: boolean;
  note?: string | null;
}

export interface PropagateFactChangeInput {
  eventKey: string;
  factKey: string;
  newValue: unknown;
  newVersion: number;
  note?: string | null;
}

export interface QuoteDraftAction {
  fileId?:string;
  linkId: string;
  targetRef: string;
  previousFactValue: unknown;
  newFactValue: unknown;
  newFactVersion: number;
  status: "draft_ready";
  /** Real prices are never extrapolated from headcount or other facts. */
  extrapolatedPrice: null;
  inquiryDraftNote: string;
}

export interface FactPropagationResult {
  eventKey: string;
  factKey: string;
  newValue: unknown;
  newVersion: number;
  updatedCopies: ImpactLink[];
  quoteDrafts: QuoteDraftAction[];
  recheckTargets: ImpactLink[];
  frozenOriginals: ImpactLink[];
  preservedOverrides: ImpactLink[];
}

export interface ListImpactLinksFilter {
  eventKey?: string;
  factKey?: string;
  targetKind?: ImpactTargetKind;
  status?: ImpactLinkStatus;
}

const TARGET_KIND_SET = new Set<string>(IMPACT_TARGET_KINDS);

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toView(row: ImpactLinkRow): ImpactLink {
  return {
    id: row.id,
    eventKey: row.event_key,
    factKey: row.fact_key,
    factValue: row.fact_value,
    ...(row.output_file_id ? {outputFileId:row.output_file_id}:{}),
    factVersion: row.fact_version,
    targetKind: row.target_kind,
    targetRef: row.target_ref,
    writable: row.writable,
    ownerOverride: row.owner_override,
    status: row.status,
    note: row.note,
    updatedAt: toIso(row.updated_at),
  };
}

function assertNonEmptyText(value: string, name: string, maxLen: number): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen) {
    throw new Error(`Invalid ${name}: expected 1..${maxLen} characters`);
  }
  return trimmed;
}

function assertPositiveVersion(version: number, name: string): number {
  if (!Number.isSafeInteger(version) || version <= 0) {
    throw new Error(`Invalid ${name}: expected positive safe integer`);
  }
  return version;
}

function normalizeNote(note: string | null | undefined): string | null {
  if (note === undefined || note === null) return null;
  const trimmed = note.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, 400);
}

export async function registerImpactLink(
  tx: StoreTransaction,
  scope: StoreScope,
  input: RegisterImpactLinkInput,
): Promise<ImpactLink> {
  const eventKey = assertNonEmptyText(input.eventKey, "eventKey", 160);
  const factKey = assertNonEmptyText(input.factKey, "factKey", 160);
  const targetRef = assertNonEmptyText(input.targetRef, "targetRef", 240);
  if (!TARGET_KIND_SET.has(input.targetKind)) {
    throw new Error(`Invalid targetKind: ${String(input.targetKind)}`);
  }
  const factVersion = assertPositiveVersion(input.factVersion ?? 1, "factVersion");
  const isOriginal = input.targetKind === "delivered_original";
  const writable = isOriginal ? false : Boolean(input.writable);
  const ownerOverride = Boolean(input.ownerOverride);
  const status: ImpactLinkStatus = isOriginal ? "frozen_original" : "current";
  const note = normalizeNote(input.note);
  const id = randomUUID();

  const { rows } = await tx.query<ImpactLinkRow>(
    `INSERT INTO monitor_impact_links (
       organization_id, project_id, user_id, id,
       event_key, fact_key, fact_value, fact_version,
       target_kind, target_ref, writable, owner_override, status, note, updated_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11, $12, $13, $14, clock_timestamp())
     ON CONFLICT (organization_id, project_id, user_id, event_key, fact_key, target_kind, target_ref)
     DO UPDATE SET
       fact_value = CASE
         WHEN monitor_impact_links.target_kind = 'delivered_original' THEN monitor_impact_links.fact_value
         ELSE EXCLUDED.fact_value
       END,
       fact_version = CASE
         WHEN monitor_impact_links.target_kind = 'delivered_original' THEN monitor_impact_links.fact_version
         ELSE EXCLUDED.fact_version
       END,
       writable = CASE
         WHEN monitor_impact_links.target_kind = 'delivered_original' THEN false
         ELSE EXCLUDED.writable
       END,
       owner_override = EXCLUDED.owner_override,
       status = CASE
         WHEN monitor_impact_links.target_kind = 'delivered_original' THEN 'frozen_original'
         ELSE EXCLUDED.status
       END,
       note = COALESCE(EXCLUDED.note, monitor_impact_links.note),
       updated_at = clock_timestamp()
     WHERE NOT monitor_impact_links.owner_override
       AND monitor_impact_links.target_kind <> 'delivered_original'
       AND EXCLUDED.fact_version > monitor_impact_links.fact_version
     RETURNING *`,
    [
      scope.organizationId,
      scope.projectId,
      scope.userId,
      id,
      eventKey,
      factKey,
      JSON.stringify(input.factValue ?? null),
      factVersion,
      input.targetKind,
      targetRef,
      writable,
      ownerOverride,
      status,
      note,
    ],
  );
  if (rows[0]) return toView(rows[0]);
  const existing=await tx.query<ImpactLinkRow>(`SELECT * FROM monitor_impact_links WHERE organization_id=$1
    AND project_id=$2 AND user_id=$3 AND event_key=$4 AND fact_key=$5 AND target_kind=$6 AND target_ref=$7`,
    [scope.organizationId,scope.projectId,scope.userId,eventKey,factKey,input.targetKind,targetRef]);
  return toView(existing.rows[0]!);
}

export async function listImpactLinks(
  tx: StoreTransaction,
  scope: StoreScope,
  filter: ListImpactLinksFilter = {},
): Promise<ImpactLink[]> {
  const conditions = ["organization_id = $1", "project_id = $2", "user_id = $3"];
  const params: unknown[] = [scope.organizationId, scope.projectId, scope.userId];
  if (filter.eventKey !== undefined) {
    params.push(filter.eventKey);
    conditions.push(`event_key = $${params.length}`);
  }
  if (filter.factKey !== undefined) {
    params.push(filter.factKey);
    conditions.push(`fact_key = $${params.length}`);
  }
  if (filter.targetKind !== undefined) {
    params.push(filter.targetKind);
    conditions.push(`target_kind = $${params.length}`);
  }
  if (filter.status !== undefined) {
    params.push(filter.status);
    conditions.push(`status = $${params.length}`);
  }
  const { rows } = await tx.query<ImpactLinkRow>(
    `SELECT * FROM monitor_impact_links
     WHERE ${conditions.join(" AND ")}
     ORDER BY event_key, fact_key, target_kind, target_ref`,
    params,
  );
  return rows.map(toView);
}

export async function setOwnerOverride(
  tx: StoreTransaction,
  scope: StoreScope,
  linkId: string,
  ownerOverride: boolean,
  note?: string | null,
): Promise<ImpactLink | null> {
  const { rows } = await tx.query<ImpactLinkRow>(
    `UPDATE monitor_impact_links
     SET owner_override = $5,
         note = COALESCE($6, note),
         updated_at = clock_timestamp()
     WHERE organization_id = $1
       AND project_id = $2
       AND user_id = $3
       AND id = $4
     RETURNING *`,
    [scope.organizationId, scope.projectId, scope.userId, linkId, ownerOverride, normalizeNote(note)],
  );
  return rows[0] ? toView(rows[0]) : null;
}

export async function bindAttendancePlan(tx:StoreTransaction,plan:AttendancePlan) {
  const {digest}=await loadAttendance(tx,plan);
  const scope=tx.scope;
  for (const targetKind of ["maintained_copy","quote_case","delivered_original"] as const) {
    const row=await registerImpactLink(tx,scope,{targetKind,eventKey:plan.eventKey,factKey:"headcount",
      targetRef:plan.fileId,factValue:plan.headcount,writable:targetKind==="maintained_copy"});
    if (targetKind!=="delivered_original" && !(await tx.query(`UPDATE monitor_impact_links SET binding=$5
      WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4 AND fact_version=1 AND NOT owner_override
        AND (binding IS NULL OR binding=$5)`,[scope.organizationId,scope.projectId,scope.userId,row.id,{...plan,digest}])).rowCount)
      conflict("这项维护已变更。");
  }
  return listImpactLinks(tx,scope,{eventKey:plan.eventKey,factKey:"headcount"});
}

export async function propagateFactChange(
  tx: StoreTransaction,
  scope: StoreScope,
  input: PropagateFactChangeInput,
): Promise<FactPropagationResult> {
  const eventKey = assertNonEmptyText(input.eventKey, "eventKey", 160);
  const factKey = assertNonEmptyText(input.factKey, "factKey", 160);
  const newVersion = assertPositiveVersion(input.newVersion, "newVersion");
  const baseNote = normalizeNote(input.note);

  const { rows } = await tx.query<ImpactLinkRow>(
    `SELECT * FROM monitor_impact_links
     WHERE organization_id = $1
       AND project_id = $2
       AND user_id = $3
       AND event_key = $4
       AND fact_key = $5
     ORDER BY target_kind, target_ref
     FOR UPDATE`,
    [scope.organizationId, scope.projectId, scope.userId, eventKey, factKey],
  );

  const updatedCopies: ImpactLink[] = [];
  const quoteDrafts: QuoteDraftAction[] = [];
  const recheckTargets: ImpactLink[] = [];
  const frozenOriginals: ImpactLink[] = [];
  const preservedOverrides: ImpactLink[] = [];

  const files=new Map<string,Awaited<ReturnType<typeof updateAttendance>>>();
  for (const row of rows) {
    if (row.binding && row.target_kind==="maintained_copy" && row.writable && !row.owner_override && newVersion>row.fact_version) {
      if (!rows.some(r=>r.target_kind==="quote_case" && r.target_ref===row.target_ref && r.binding && !r.owner_override && r.fact_version===row.fact_version))
        continue;
      const result=await updateAttendance(tx,row.binding,row.id,input.newValue,newVersion);
      files.set(row.target_ref,result);
      await tx.query(`UPDATE monitor_impact_links SET output_file_id=CASE WHEN target_kind='quote_case' THEN $5::uuid ELSE $6::uuid END
        WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND event_key=$4 AND target_ref=$7
          AND target_kind IN ('quote_case','maintained_copy') AND binding IS NOT NULL AND NOT owner_override`,
        [scope.organizationId,scope.projectId,scope.userId,eventKey,result.draftId,result.outputId,row.target_ref]);
    }
  }
  for (const row of rows) {
    if (row.binding && !files.has(row.target_ref) && !row.owner_override) continue;
    // Delivered originals are permanently frozen and never mutated.
    if (row.target_kind === "delivered_original") {
      frozenOriginals.push(toView(row));
      continue;
    }

    // Explicit owner choices are never auto-reverted or overwritten.
    if (row.owner_override) {
      preservedOverrides.push(toView(row));
      continue;
    }

    // The fact version belongs to the link. A draft or recheck is still outstanding
    // until the target is independently verified, even if this fact is replayed.
    if (newVersion <= row.fact_version) continue;
    if (row.target_kind === "maintained_copy" && row.writable) {
      const { rows: updated } = await tx.query<ImpactLinkRow>(
        `UPDATE monitor_impact_links
         SET fact_value = $5::jsonb,
             fact_version = $6,
             status = 'updated',
             note = COALESCE($7, note),
             updated_at = clock_timestamp()
         WHERE organization_id = $1
           AND project_id = $2
           AND user_id = $3
           AND id = $4
         RETURNING *`,
        [
          scope.organizationId,
          scope.projectId,
          scope.userId,
          row.id,
          JSON.stringify(input.newValue ?? null),
          newVersion,
          files.get(row.target_ref)?.note ?? baseNote ?? `已同步最新 ${factKey}（v${newVersion}）`,
        ],
      );
      updatedCopies.push(toView(updated[0]!));
      continue;
    }

    if (row.target_kind === "quote_case") {
      const inquiryDraftNote = (
        baseNote ?? `原报价依据的 ${factKey} 已变更（v${row.fact_version} -> v${newVersion}），原报价已失效，已准备询价草稿（不推算真实价格）`
      ).slice(0, 400);
      const { rows: updated } = await tx.query<ImpactLinkRow>(
        `UPDATE monitor_impact_links
         SET status = 'draft_ready', fact_version=$6, fact_value=$7::jsonb,
             note = $5,
             updated_at = clock_timestamp()
         WHERE organization_id = $1
           AND project_id = $2
           AND user_id = $3
           AND id = $4
         RETURNING *`,
        [scope.organizationId, scope.projectId, scope.userId, row.id, inquiryDraftNote,newVersion,JSON.stringify(input.newValue ?? null)],
      );
      const view = toView(updated[0]!);
      quoteDrafts.push({
        linkId: view.id,
        ...(view.outputFileId ? {fileId:view.outputFileId}:{}),
        targetRef: view.targetRef,
        previousFactValue: row.fact_value,
        newFactValue: input.newValue,
        newFactVersion: newVersion,
        status: "draft_ready",
        extrapolatedPrice: null,
        inquiryDraftNote,
      });
      continue;
    }

    // suggestion, waiting_step, and read-only maintained_copy -> targeted local re-verification.
    const recheckNote = (
      baseNote ?? `${factKey} 已更新为 v${newVersion}，需要局部复核`
    ).slice(0, 400);
    const { rows: updated } = await tx.query<ImpactLinkRow>(
      `UPDATE monitor_impact_links
       SET status = 'needs_recheck', fact_version=$6, fact_value=$7::jsonb,
           note = $5,
           updated_at = clock_timestamp()
       WHERE organization_id = $1
         AND project_id = $2
         AND user_id = $3
         AND id = $4
       RETURNING *`,
      [scope.organizationId, scope.projectId, scope.userId, row.id, recheckNote,newVersion,JSON.stringify(input.newValue ?? null)],
    );
    recheckTargets.push(toView(updated[0]!));
  }

  return {
    eventKey,
    factKey,
    newValue: input.newValue,
    newVersion,
    updatedCopies,
    quoteDrafts,
    recheckTargets,
    frozenOriginals,
    preservedOverrides,
  };
}
