import { ingestInboxItem } from "./inbox-triage.ts";
import { isSingleItemScopedTool, SINGLE_ITEM_TOOLS } from "../routes/monitor/app-connections.ts";
import { allowsItemRead } from "./owner-constraints.ts";
import type { StoreScope, StoreTransaction } from "./store/types.ts";

export type ResourceType = "issue" | "page" | "thread" | "local_copy";
export type SyncMode = "once" | "watch";
export type ItemSyncStatus =
  | "ok_no_new"
  | "ok_updated"
  | "partial_page"
  | "disconnected"
  | "unauthorized"
  | "stopped";
export type SyncFailureStatus = "partial_page" | "disconnected" | "unauthorized";

export interface ResourceSyncGrantRow {
  organization_id: string;
  project_id: string;
  user_id: string;
  id: string;
  app_slug: string;
  mcp_server_name: string;
  account_ref: string;
  resource_type: ResourceType;
  resource_id: string;
  allowed_tools: string[];
  allowed_params: Record<string, unknown>;
  mode: SyncMode;
  cadence_seconds: number | null;
  max_reads: number | null;
  used_reads: number;
  last_read_at:Date|null;
  task_id: string | null;
  task_revision: number;
  expires_at: Date;
  revoked_at: Date | null;
  revoke_reason: string | null;
  created_at: Date;
}

export interface ItemSyncStateRow {
  organization_id: string;
  project_id: string;
  user_id: string;
  grant_id: string;
  account_ref: string;
  resource_id: string;
  baseline_at: Date | null;
  cursor: string | null;
  last_status: ItemSyncStatus;
  last_checked_at: Date | null;
  next_check_at: Date | null;
  last_error: string | null;
}

export interface ItemRecordRow {
  organization_id: string;
  project_id: string;
  user_id: string;
  id: string;
  grant_id: string;
  account_ref: string;
  resource_id: string;
  thread_id: string;
  external_id: string;
  version_hash: string;
  author_ref: string | null;
  author_name: string | null;
  body: string;
  source_at: Date | null;
  observed_at: Date;
  quarantined: boolean;
}

export interface CreateResourceSyncGrantInput {
  appSlug: string;
  mcpServerName: string;
  accountRef: string;
  resourceType: ResourceType;
  resourceId: string;
  allowedTools?: string[];
  allowedParams?: Record<string, unknown>;
  mode?: SyncMode;
  cadenceSeconds?: number | null;
  maxReads?: number | null;
  taskId?: string | null;
  taskRevision?: number;
  expiresAt: Date | string;
  baselineAt?: Date | string | null;
  now?: Date | string;
}

export type CreateResourceSyncGrantResult =
  | { ok: true; grant: ResourceSyncGrantRow; state: ItemSyncStateRow }
  | { ok: false; fallback: "local_copy"; reason: string };

export interface ValidateScopedToolCallInput {
  grantId: string;
  tool: string;
  input: Record<string, unknown> | null | undefined;
  currentAccountRef: string;
  now?: Date | string;
}

export type ValidateScopedToolCallResult =
  | { ok: true; grant: ResourceSyncGrantRow }
  | { ok: false; reason: string };

export interface ItemRecordInput {
  threadId?: string;
  externalId: string;
  versionHash: string;
  authorRef?: string | null;
  authorName?: string | null;
  body?: string;
  sourceAt?: Date | string | null;
}

export interface SyncSingleItemPageInput {
  grantId: string;
  currentAccountRef: string;
  records: readonly ItemRecordInput[];
  nextCursor?: string | null;
  hasMore?: boolean;
  interrupted?: boolean;
  baselineAt?: Date | string | null;
  now?: Date | string;
}

export type SyncSingleItemPageResult =
  | {
      ok: true;
      status: "ok_no_new" | "ok_updated" | "partial_page";
      insertedCount: number;
      totalReceived: number;
      state: ItemSyncStateRow;
    }
  | { ok: false; status: "stopped" | "unauthorized"; reason: string };

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

function normalizeToolAction(slug: string, tool: string): string {
  const mcpPrefix = new RegExp(`^mcp__mb_${slug}_[a-f0-9]{16}__`);
  if (mcpPrefix.test(tool)) return tool.replace(mcpPrefix, "");
  const atPrefix = new RegExp(`^@mb_${slug}_[a-f0-9]{16}/`);
  if (atPrefix.test(tool)) return tool.replace(atPrefix, "");
  return tool;
}

/**
 * OPT-13: Create a single-item scoped resource sync grant.
 * If the provider lacks strict single-item tool isolation, returns a local_copy fallback
 * instead of ever widening to full-project or workspace reads.
 */
export async function createResourceSyncGrant(
  tx: StoreTransaction,
  scope: StoreScope,
  input: CreateResourceSyncGrantInput,
): Promise<CreateResourceSyncGrantResult> {
  const providerTools = SINGLE_ITEM_TOOLS[input.appSlug];
  if (!providerTools || providerTools.length === 0) {
    return {
      ok: false,
      fallback: "local_copy",
      reason: `provider_${input.appSlug || "unknown"}_lacks_single_item_isolation`,
    };
  }

  const requestedTools = input.allowedTools ?? [...providerTools];
  if (requestedTools.length === 0) {
    return {
      ok: false,
      fallback: "local_copy",
      reason: "no_single_item_tools_requested",
    };
  }
  const invalidTool = requestedTools.find((tool) => !providerTools.includes(tool));
  if (invalidTool) {
    return {
      ok: false,
      fallback: "local_copy",
      reason: `tool_not_single_item:${invalidTool}`,
    };
  }

  const mcpServerName = input.mcpServerName.trim();
  const accountRef = input.accountRef.trim();
  const resourceId = input.resourceId.trim();
  if (!mcpServerName || !accountRef || !resourceId) {
    return {
      ok: false,
      fallback: "local_copy",
      reason: "missing_grant_identity_fields",
    };
  }

  const now = toDate(input.now ?? new Date());
  const expiresAt = toDate(input.expiresAt);
  const baselineAt = input.baselineAt != null ? toDate(input.baselineAt) : null;
  const mode: SyncMode = input.mode ?? "once";
  const cadenceSeconds = mode === "watch" ? (input.cadenceSeconds ?? null) : null;
  const maxReads = input.maxReads ?? (mode === "once" ? 1 : null);
  if (!Number.isFinite(now.getTime()) || !Number.isFinite(expiresAt.getTime()) || expiresAt <= now ||
      (mode==="watch" && (!cadenceSeconds || !Number.isSafeInteger(cadenceSeconds) || cadenceSeconds<1))) {
    return {ok:false, fallback:"local_copy",reason:"invalid_schedule"};
  }
  if (!await allowsItemRead(tx,scope,{app_slug:input.appSlug,resource_id:resourceId,task_id:input.taskId??null},now))
    return {ok:false,fallback:"local_copy",reason:"authorization_changed"};
  const nextCheckAt =
    mode === "watch" && cadenceSeconds != null ? new Date(now.getTime() + cadenceSeconds * 1000) : null;

  const grantResult = await tx.query<ResourceSyncGrantRow>(
    `INSERT INTO monitor_resource_sync_grants (
       organization_id, project_id, user_id,
       app_slug, mcp_server_name, account_ref,
       resource_type, resource_id, allowed_tools, allowed_params,
       mode, cadence_seconds, max_reads, used_reads,
       task_id, task_revision, expires_at
     )
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb,$11,$12,$13,0,$14,$15,$16)
     RETURNING *`,
    [
      scope.organizationId,
      scope.projectId,
      scope.userId,
      input.appSlug,
      mcpServerName,
      accountRef,
      input.resourceType,
      resourceId,
      JSON.stringify(requestedTools),
      JSON.stringify(input.allowedParams ?? {}),
      mode,
      cadenceSeconds,
      maxReads,
      input.taskId ?? null,
      input.taskRevision ?? 1,
      expiresAt,
    ],
  );
  const grant = grantResult.rows[0]!;

  const stateResult = await tx.query<ItemSyncStateRow>(
    `INSERT INTO monitor_item_sync_state (
       organization_id, project_id, user_id,
       grant_id, account_ref, resource_id,
       baseline_at, cursor, last_status, last_checked_at, next_check_at, last_error
     )
     VALUES ($1,$2,$3,$4,$5,$6,$7,NULL,'ok_no_new',NULL,$8,NULL)
     RETURNING *`,
    [
      scope.organizationId,
      scope.projectId,
      scope.userId,
      grant.id,
      accountRef,
      resourceId,
      baselineAt,
      nextCheckAt,
    ],
  );

  return { ok: true, grant, state: stateResult.rows[0]! };
}

async function stillAuthorized(tx:StoreTransaction,scope:StoreScope,grant:ResourceSyncGrantRow,now:Date) {
  if (grant.task_id && !(await tx.query(`SELECT 1 FROM monitor_tasks WHERE organization_id=$1 AND project_id=$2 AND user_id=$3
      AND id=$4 AND revision=$5 AND status IN ('RUNNING','QUEUED','NEEDS_CONFIRM') FOR SHARE`,
    [scope.organizationId,scope.projectId,scope.userId,grant.task_id,grant.task_revision])).rowCount) return false;
  return allowsItemRead(tx,scope,grant,now);
}

/**
 * Validate a single-item tool invocation against an active, non-expired, account-matched grant,
 * enforcing read quotas and single-item parameter isolation. Increments used_reads when allowed.
 */
export async function validateScopedToolCall(
  tx: StoreTransaction,
  scope: StoreScope,
  params: ValidateScopedToolCallInput,
): Promise<ValidateScopedToolCallResult> {
  const now = toDate(params.now ?? new Date());
  const grantResult = await tx.query<ResourceSyncGrantRow>(
    `SELECT * FROM monitor_resource_sync_grants
      WHERE organization_id = $1 AND project_id = $2 AND user_id = $3 AND id = $4
      FOR UPDATE`,
    [scope.organizationId, scope.projectId, scope.userId, params.grantId],
  );
  const grant = grantResult.rows[0];
  if (!grant) {
    return { ok: false, reason: "grant_not_found" };
  }
  if (grant.revoked_at !== null) {
    return { ok: false, reason: "grant_revoked" };
  }
  if (now.getTime() >= new Date(grant.expires_at).getTime()) {
    return { ok: false, reason: "grant_expired" };
  }
  if (grant.account_ref !== params.currentAccountRef) {
    return { ok: false, reason: "account_mismatch" };
  }

  const withinQuota =
    grant.mode === "once"
      ? grant.used_reads < 1
      : grant.max_reads == null || grant.used_reads < grant.max_reads;
  if (!withinQuota) {
    return { ok: false, reason: "read_limit_reached" };
  }

  const toolCheck = isSingleItemScopedTool(grant.app_slug, params.tool, params.input, grant.resource_id);
  if (!toolCheck.ok) {
    return { ok: false, reason: toolCheck.reason };
  }

  const action = normalizeToolAction(grant.app_slug, params.tool);
  const grantAllowedTools = Array.isArray(grant.allowed_tools) ? grant.allowed_tools : [];
  if (!grantAllowedTools.includes(action)) {
    return { ok: false, reason: "tool_not_in_grant" };
  }

  if (params.tool !== action && params.tool !== "mcp__"+grant.mcp_server_name+"__"+action &&
      params.tool !== "@"+grant.mcp_server_name+"/"+action) return {ok:false,reason:"server_mismatch"};
  if (Object.entries(grant.allowed_params).some(([k,v]) => params.input?.[k] !== v) ||
      (params.input?.cloudId !== undefined && params.input.cloudId !== grant.allowed_params.cloudId))
    return {ok:false,reason:"parameter_mismatch"};
  if (!await stillAuthorized(tx,scope,grant,now)) return {ok:false,reason:"authorization_changed"};
  const state = (await tx.query<ItemSyncStateRow>(`SELECT * FROM monitor_item_sync_state
    WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND grant_id=$4 FOR UPDATE`,
    [scope.organizationId,scope.projectId,scope.userId,grant.id])).rows[0];
  if (!state || ["stopped","unauthorized","disconnected"].includes(state.last_status))
    return {ok:false,reason:"connection_disconnected"};
  if (action==="list_comments" && (params.input?.cursor ?? "") !== (state.cursor ?? ""))
    return {ok:false,reason:"cursor_mismatch"};
  const continuation=action==="list_comments" && state.last_status==="partial_page" && !!state.cursor;
  if (!continuation && grant.last_read_at && grant.cadence_seconds &&
      now.getTime()<grant.last_read_at.getTime()+grant.cadence_seconds*1000) return {ok:false,reason:"too_soon"};
  const updated = await tx.query<ResourceSyncGrantRow>(
    `UPDATE monitor_resource_sync_grants
        SET used_reads = used_reads + 1,last_read_at=$5
      WHERE organization_id = $1 AND project_id = $2 AND user_id = $3 AND id = $4
      RETURNING *`,
    [scope.organizationId, scope.projectId, scope.userId, grant.id, now],
  );

  return { ok: true, grant: updated.rows[0]! };
}

/**
 * Persist a fetched page of single-item records and advance the cursor atomically in the same transaction.
 */
export async function syncSingleItemPage(
  tx: StoreTransaction,
  scope: StoreScope,
  params: SyncSingleItemPageInput,
): Promise<SyncSingleItemPageResult> {
  const now = toDate(params.now ?? new Date());
  const grantResult = await tx.query<ResourceSyncGrantRow>(
    `SELECT * FROM monitor_resource_sync_grants
      WHERE organization_id = $1 AND project_id = $2 AND user_id = $3 AND id = $4
      FOR UPDATE`,
    [scope.organizationId, scope.projectId, scope.userId, params.grantId],
  );
  const grant = grantResult.rows[0];
  if (!grant) {
    return { ok: false, status: "stopped", reason: "grant_not_found" };
  }
  if (grant.revoked_at !== null) {
    return { ok: false, status: "stopped", reason: "grant_revoked" };
  }
  if (now.getTime() >= new Date(grant.expires_at).getTime()) {
    return { ok: false, status: "stopped", reason: "grant_expired" };
  }
  if (grant.account_ref !== params.currentAccountRef) {
    return { ok: false, status: "unauthorized", reason: "account_mismatch" };
  }

  if (!await stillAuthorized(tx,scope,grant,now)) return {ok:false,status:"stopped",reason:"authorization_changed"};
  const state = (await tx.query<ItemSyncStateRow>(`SELECT * FROM monitor_item_sync_state
    WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND grant_id=$4 FOR UPDATE`,
    [scope.organizationId,scope.projectId,scope.userId,grant.id])).rows[0];
  if (!state || ["stopped","unauthorized","disconnected"].includes(state.last_status) ||
      (state.last_checked_at && state.last_checked_at > now)) return {ok:false,status:"stopped",reason:"stale_page"};
  let insertedCount = 0;
  for (const record of params.records) {
    const insertResult = await tx.query<{ id: string }>(
      `INSERT INTO monitor_item_records (
         organization_id, project_id, user_id,
         grant_id, account_ref, resource_id,
         thread_id, external_id, version_hash,
         author_ref, author_name, body, source_at, observed_at, quarantined
       )
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,false)
       ON CONFLICT (organization_id, project_id, user_id, account_ref, resource_id, thread_id, external_id, version_hash)
       DO NOTHING
       RETURNING id`,
      [
        scope.organizationId,
        scope.projectId,
        scope.userId,
        grant.id,
        grant.account_ref,
        grant.resource_id,
        record.threadId ?? "",
        record.externalId,
        record.versionHash,
        record.authorRef ?? null,
        record.authorName ?? null,
        record.body ?? "",
        record.sourceAt != null ? toDate(record.sourceAt) : null,
        now,
      ],
    );
    if (insertResult.rowCount && insertResult.rowCount > 0) {
      const id=insertResult.rows[0]!.id;
      await ingestInboxItem(tx,scope,{sourceKind:"item_sync",accountRef:grant.account_ref,
        externalId:id,rawRef:id,senderId:record.authorRef??"",senderName:record.authorName??"",
        sourceAt:record.sourceAt??null});
      insertedCount += 1;
    }
  }

  const status: "ok_no_new" | "ok_updated" | "partial_page" =
    params.hasMore || params.interrupted
      ? "partial_page"
      : insertedCount > 0
        ? "ok_updated"
        : "ok_no_new";

  const nextCheckAt =
    grant.mode === "watch" && grant.cadence_seconds != null
      ? new Date(now.getTime() + grant.cadence_seconds * 1000)
      : null;
  const baselineAt = params.baselineAt != null ? toDate(params.baselineAt) : null;
  const updateCursor = !params.interrupted && params.nextCursor !== undefined;

  const stateResult = await tx.query<ItemSyncStateRow>(
    `UPDATE monitor_item_sync_state
        SET cursor = CASE WHEN $5::boolean THEN $6 ELSE cursor END,
            baseline_at = COALESCE($7, baseline_at),
            last_status = $8,
            last_checked_at = $9,
            next_check_at = $10,
            last_error = NULL
      WHERE organization_id = $1 AND project_id = $2 AND user_id = $3 AND grant_id = $4
      RETURNING *`,
    [
      scope.organizationId,
      scope.projectId,
      scope.userId,
      grant.id,
      updateCursor,
      params.nextCursor ?? null,
      baselineAt,
      status,
      now,
      nextCheckAt,
    ],
  );

  return {
    ok: true,
    status,
    insertedCount,
    totalReceived: params.records.length,
    state: stateResult.rows[0]!,
  };
}

/**
 * Record an explicit sync failure status without advancing the cursor.
 */
export async function recordSyncFailure(
  tx: StoreTransaction,
  scope: StoreScope,
  grantId: string,
  status: SyncFailureStatus,
  error: string,
  now?: Date | string,
): Promise<ItemSyncStateRow | null> {
  const checkedAt = toDate(now ?? new Date());
  const trimmedError = error.trim().slice(0, 300) || status;
  const result = await tx.query<ItemSyncStateRow>(
    `UPDATE monitor_item_sync_state
        SET last_status = $5,
            last_error = $6,
            last_checked_at = $7
      WHERE organization_id = $1 AND project_id = $2 AND user_id = $3 AND grant_id = $4
      RETURNING *`,
    [scope.organizationId, scope.projectId, scope.userId, grantId, status, trimmedError, checkedAt],
  );
  return result.rows[0] ?? null;
}

/**
 * Revoke a grant and mark its sync state as stopped.
 */
export async function revokeSyncGrant(
  tx: StoreTransaction,
  scope: StoreScope,
  grantId: string,
  reason: string,
  now?: Date | string,
): Promise<{ grant: ResourceSyncGrantRow | null; state: ItemSyncStateRow | null }> {
  const revokedAt = toDate(now ?? new Date());
  const trimmedReason = reason.trim().slice(0, 200) || "revoked";

  const grantResult = await tx.query<ResourceSyncGrantRow>(
    `UPDATE monitor_resource_sync_grants
        SET revoked_at = COALESCE(revoked_at, $5),
            revoke_reason = COALESCE(revoke_reason, $6)
      WHERE organization_id = $1 AND project_id = $2 AND user_id = $3 AND id = $4
      RETURNING *`,
    [scope.organizationId, scope.projectId, scope.userId, grantId, revokedAt, trimmedReason],
  );

  const stateResult = await tx.query<ItemSyncStateRow>(
    `UPDATE monitor_item_sync_state
        SET last_status = 'stopped',
            next_check_at = NULL,
            last_checked_at = $5
      WHERE organization_id = $1 AND project_id = $2 AND user_id = $3 AND grant_id = $4
      RETURNING *`,
    [scope.organizationId, scope.projectId, scope.userId, grantId, revokedAt],
  );

  return {
    grant: grantResult.rows[0] ?? null,
    state: stateResult.rows[0] ?? null,
  };
}

/**
 * Quarantine all records belonging to a previous accountRef and revoke any active grants for it
 * so switched-account data never enters prompts, caches, or memory.
 */
export async function quarantineAccountRecords(
  tx: StoreTransaction,
  scope: StoreScope,
  oldAccountRef: string,
  reason = "account_switched",
  now?: Date | string,
): Promise<{ quarantinedCount: number; revokedGrantCount: number }> {
  const at = toDate(now ?? new Date());
  const trimmedReason = reason.trim().slice(0, 200) || "account_switched";

  const quarantined = await tx.query<{ id: string }>(
    `UPDATE monitor_item_records
        SET quarantined = true
      WHERE organization_id = $1 AND project_id = $2 AND user_id = $3
        AND account_ref = $4 AND quarantined = false
      RETURNING id`,
    [scope.organizationId, scope.projectId, scope.userId, oldAccountRef],
  );

  const revokedGrants = await tx.query<{ id: string }>(
    `UPDATE monitor_resource_sync_grants
        SET revoked_at = COALESCE(revoked_at, $5),
            revoke_reason = COALESCE(revoke_reason, $6)
      WHERE organization_id = $1 AND project_id = $2 AND user_id = $3
        AND account_ref = $4 AND revoked_at IS NULL
      RETURNING id`,
    [scope.organizationId, scope.projectId, scope.userId, oldAccountRef, at, trimmedReason],
  );

  await tx.query(
    `UPDATE monitor_item_sync_state
        SET last_status = 'stopped',
            next_check_at = NULL,
            last_checked_at = $5
      WHERE organization_id = $1 AND project_id = $2 AND user_id = $3
        AND account_ref = $4`,
    [scope.organizationId, scope.projectId, scope.userId, oldAccountRef, at],
  );

  return {
    quarantinedCount: quarantined.rowCount ?? 0,
    revokedGrantCount: revokedGrants.rowCount ?? 0,
  };
}

/**
 * Read active (non-quarantined) synced item records for a grant's current account_ref and resource_id.
 * Always marks externalStatusOnly: true so external issue closure never marks local acceptance passed.
 */
export async function readActiveItemRecords(
  tx: StoreTransaction,
  scope: StoreScope,
  grantId: string,
  now=new Date(),
): Promise<{
  grant: ResourceSyncGrantRow | null;
  records: ItemRecordRow[];
  externalStatusOnly: true;
}> {
  const grantResult = await tx.query<ResourceSyncGrantRow>(
    `SELECT * FROM monitor_resource_sync_grants
      WHERE organization_id = $1 AND project_id = $2 AND user_id = $3 AND id = $4`,
    [scope.organizationId, scope.projectId, scope.userId, grantId],
  );
  const grant = grantResult.rows[0] ?? null;
  if (!grant) {
    return { grant: null, records: [], externalStatusOnly: true };
  }

  if (grant.revoked_at || !(grant.expires_at>now) || !await stillAuthorized(tx,scope,grant,now) ||
      !(await tx.query(`SELECT 1 FROM monitor_item_sync_state WHERE organization_id=$1 AND project_id=$2 AND user_id=$3
        AND grant_id=$4 AND last_status NOT IN ('stopped','unauthorized','disconnected')`,
        [scope.organizationId,scope.projectId,scope.userId,grantId])).rowCount)
    return {grant,records:[],externalStatusOnly:true};
  const recordsResult = await tx.query<ItemRecordRow>(
    `SELECT * FROM monitor_item_records
      WHERE organization_id = $1 AND project_id = $2 AND user_id = $3
        AND account_ref = $4 AND resource_id = $5 AND grant_id=$6
        AND quarantined = false
      ORDER BY source_at ASC NULLS LAST, observed_at ASC, id ASC`,
    [scope.organizationId, scope.projectId, scope.userId, grant.account_ref, grant.resource_id, grantId],
  );

  return {
    grant,
    records: recordsResult.rows,
    externalStatusOnly: true,
  };
}
