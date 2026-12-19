// Memory line L2 (docs/个人助理/MonitorBot记忆与学习设计方案.md §9): the routing planner's own output, kept on its turn as
// routing.planner = [{raw, verdict}] (the first answer and the one read again), so a wrong reply can be traced later.
// R0a §5: it was read and thrown away. Seven days, as forgotten items (§5.2). Never shown in the main session.
import type { StoreTransaction } from "../../monitor/store/types.ts";
import { redactSecrets } from "./shared.ts";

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
 * §9: outputs older than 7 days are cleared, for this member, each time one is kept (migration 102 indexes the turns that
 * carry one). shortcut: a member who stops talking keeps theirs until L1's 7-day sweep calls this too (L2 handover).
 */
export async function dropOldOutputs(tx: StoreTransaction) {
  await tx.query(`UPDATE monitor_chat_turns SET routing=routing-'planner' WHERE organization_id=$1 AND project_id=$2 AND user_id=$3
    AND routing ? 'planner' AND created_at < clock_timestamp() - interval '7 days'`, [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId]);
}
