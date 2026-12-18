import type { StoreTransaction } from "../store/types.ts";

export async function gatewayFailure(tx: StoreTransaction, origin: string, bot: string, reason: "注册失败" | "凭据已更换", turnId?: string) {
  const { organizationId, projectId, userId } = tx.scope;
  // A stale executor can call again without a turn ID. Preserve the known
  // affected reply instead of guessing from a different unfinished chat.
  await tx.query(`UPDATE monitor_native_bots SET gateway_failed_at=clock_timestamp(), gateway_failure=$6,
    gateway_recovered_at=NULL, gateway_turn_id=coalesce($7::uuid, gateway_turn_id, (
      SELECT t.id FROM monitor_chat_turns t JOIN monitor_chats c ON c.id=t.chat_id
        WHERE t.organization_id=$1 AND t.project_id=$2 AND t.user_id=$3 AND c.bot_id='native:'||$4||'/bots/'||$5
          AND t.status IN ('SUBMITTING','WORKING') ORDER BY t.created_at DESC LIMIT 1))
    WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND origin=$4 AND bot_id=$5`,
    [organizationId, projectId, userId, origin, bot, reason, turnId ?? null]);
}

// A registration, a stale process, or a successful write says nothing about reading current task progress.
export async function verifyGatewayRead(tx: StoreTransaction, tokenId: string) {
  const { organizationId, projectId, userId } = tx.scope;
  await tx.query(`UPDATE monitor_native_bots b SET gateway_recovered_at=clock_timestamp(), gateway_turn_id=NULL
    FROM monitor_tool_tokens t WHERE t.organization_id=$1 AND t.project_id=$2 AND t.user_id=$3 AND t.id=$4
      AND t.role='main' AND t.revoked_at IS NULL AND t.registered_at IS NOT NULL AND (t.expires_at IS NULL OR t.expires_at>now())
      AND b.organization_id=t.organization_id AND b.project_id=t.project_id AND b.user_id=t.user_id
      AND b.origin=t.origin AND b.bot_id=t.bot_id AND b.gateway_failed_at IS NOT NULL AND b.gateway_recovered_at IS NULL`,
    [organizationId, projectId, userId, tokenId]);
}
