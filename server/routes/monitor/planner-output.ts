// Memory line L2 (docs/个人助理/MonitorBot记忆与学习设计方案.md §9): the routing planner's own output, kept on its turn as
// routing.planner = [{raw, verdict}] (the first answer and the one read again), so a wrong reply can be traced later.
// R0a §5: it was read and thrown away. Seven days, as forgotten items (§5.2). Never shown in the main session (no page
// shows it yet: the task detail and 「看过程」 are L4's).
import type { StoreTransaction } from "../../monitor/store/types.ts";
import { redactSecrets } from "./shared.ts";

export const INVALID_PLAN_NOTICE="这次没能处理，尚未执行任何操作。原消息已保留。";
export const invalidPlanSql=`(routing->>'action'='unavailable' AND (
          routing->>'invalidPlan'='true' OR routing->>'rejectedPlan'='true' OR (
            -- Older turns have no durable failure type. Only use the final
            -- rejection after two recorded attempts, never the model text.
            routing->>'rechecked'='true' AND split_part(routing->'planner'->1->>'verdict',':',1)
              IN ('bad_field','extra_field','unknown_action','several_actions','not_json','review_rejected')
          )))`;
// Only today's latest standalone, pre-execution failure can be retried on
// the original turn. The daily model budget is charged by turn creation date.
// Never infer eligibility from text, legacy verdicts or transport errors.
export const retryablePlanSql=`ct.routing->>'state'='done' AND ct.routing->>'action'='unavailable'
  AND (ct.routing->>'invalidPlan'='true' OR ct.routing->>'rejectedPlan'='true')
  AND ct.created_at>=date_trunc('day',now()) AND ct.status='READY' AND ct.answer IS NOT NULL
  AND ct.superseded_by IS NULL AND ct.native_run IS NULL AND ct.reply_to IS NULL
  AND ct.attached_file_id IS NULL AND ct.quoted_event_id IS NULL AND ct.refs='[]'::jsonb
  AND NOT (ct.routing ?| ARRAY['inputIds','taskId','lookupAck','configChange','filePreview','usedTurns'])
  AND NOT EXISTS (SELECT FROM monitor_local_cases lc WHERE lc.id=ct.id)
  AND NOT EXISTS (SELECT FROM monitor_chat_turns newer WHERE newer.chat_id=ct.chat_id AND newer.seq>ct.seq)`;
export interface PlannerOutput { raw: string; verdict: string }
const KEPT = 2, RAW = 4000;

/** Add one output to the turn's routing (the caller writes the routing); the newest two are kept. */
export function keepOutput(routing: { planner?: PlannerOutput[] }, raw: string, verdict: string) {
  routing.planner = [...(routing.planner ?? []), { raw: redactSecrets(raw).slice(0, RAW), verdict }].slice(-KEPT);
}

/** The server's own reason for not taking an output it could read (claims_memory, quote_mismatch …). */
export function markOutput(routing: { planner?: PlannerOutput[] }, verdict: string) {
  const last = routing.planner?.at(-1);
  if (last && last.verdict === "ok") last.verdict = verdict;
}

/**
 * §9: outputs older than 7 days are cleared. With a chat: that chat's, each time one is kept (its (chat_id, seq) index).
 * Without: all of this member's, for L1's 7-day sweep (purgeForgotten's L2 hook, L2 handover).
 * shortcut: no index of its own (L1a's migration test takes 101 as the last migration); add a partial index
 * (routing ? 'planner') in a later migration if the member-wide sweep gets slow.
 */
export async function dropOldOutputs(tx: StoreTransaction, chatId?: string) {
  await tx.query(`UPDATE monitor_chat_turns SET routing=routing-'planner' WHERE organization_id=$1 AND project_id=$2 AND user_id=$3
    AND ($4::uuid IS NULL OR chat_id=$4) AND routing ? 'planner' AND created_at < clock_timestamp() - interval '7 days'`,
    [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId, chatId ?? null]);
}
