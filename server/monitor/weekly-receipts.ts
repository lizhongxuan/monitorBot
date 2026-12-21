import { WEEK,type GrowthScenarioKey } from "./growth-result.ts";
import { gateTally,type GateItem,type GatePhase,type Truth } from "./flywheel/gates.ts";
import type { StoreTransaction } from "./store/types.ts";

type Receipt={kind:GrowthScenarioKey;phase:GatePhase;at:Date;truth:Truth|null;due:Date|null;cancelled:boolean;
  condition:boolean;advanced:boolean;correction:boolean;first:Truth|null;attempts:number};
const scenarios:GrowthScenarioKey[]=["personal_memory","message_triage","expert_judgment","execution_acceptance","proactive_coordination"];

// The weekly comparison uses stored receipts. No text, account, filename or
// identifier leaves the transaction. A decision to adopt is not proof of success.
export async function weeklyReceipts(tx:StoreTransaction,end=new Date()) {
  const {organizationId,projectId,userId}=tx.scope;
  const owner="organization_id=$1 AND project_id=$2 AND user_id=$3";
  const {rows}=await tx.query<Receipt>(`
    WITH samples AS (
      SELECT 'personal_memory' AS kind,'judgment' AS phase, min(created_at) AS at,
        'unknown' AS truth,NULL::timestamptz AS due,false AS cancelled,false AS condition,
        false AS advanced,false AS correction,NULL::text AS first,0 AS attempts
        FROM monitor_memory_exposures WHERE ${owner} AND created_at>=$4 AND created_at<$5
        GROUP BY target_type,target_id,revision
      UNION ALL
      SELECT 'message_triage','judgment',created_at,
        CASE WHEN triage_status='pending' THEN NULL WHEN user_corrected THEN 'wrong' ELSE 'unknown' END,
        NULL,false,false,false,user_corrected,NULL,0 FROM monitor_inbox_items WHERE ${owner}
      UNION ALL
      SELECT 'expert_judgment','judgment',updated_at,'unknown',NULL,false,false,false,false,NULL,0
        FROM monitor_chat_turns WHERE ${owner} AND routing->>'action'='answer' AND routing ? 'report'
      UNION ALL
      SELECT 'execution_acceptance','execution',e.at,
        CASE WHEN e.evidence->'recheck'->>'verified'='false' THEN 'wrong'
          WHEN e.display_state<>'displayed' THEN NULL
          WHEN e.evidence->'recheck'->>'verified'='true' THEN 'correct' ELSE 'unknown' END,
        NULL,false,false,false,e.superseded_at IS NOT NULL,NULL,0
        FROM monitor_local_events e WHERE ${owner} AND kind='delivery'
      UNION ALL
      SELECT 'execution_acceptance','execution',max(checked_at),
        CASE WHEN bool_or(verdict='PASSED') THEN 'unknown' ELSE NULL END,NULL,false,false,false,false,
        NULL,count(*)::int FROM monitor_task_acceptance_results WHERE ${owner} AND checked_at<$5
        GROUP BY task_id,task_revision
      UNION ALL
      SELECT 'proactive_coordination','follow_up',coalesce(c.until_at,e.at),
        CASE WHEN e.display_state='displayed' AND e.superseded_at IS NULL THEN
          CASE e.evidence->'recheck'->>'verified' WHEN 'true' THEN 'correct' WHEN 'false' THEN 'wrong' ELSE 'unknown' END END,
        c.until_at,c.state IN ('stopped','declined'),c.collection_state->>'formalCount' IS NOT NULL
          AND jsonb_array_length(c.roster->'members')=(c.collection_state->>'formalCount')::int,
        e.id IS NOT NULL AND e.superseded_at IS NULL,false,NULL,0
        FROM (SELECT * FROM monitor_local_cases WHERE ${owner} AND plan->>'method'='collect_merge') c
        LEFT JOIN LATERAL (SELECT * FROM monitor_local_events WHERE ${owner} AND case_id=c.id AND kind='delivery'
          ORDER BY revision LIMIT 1) e ON true
    ) SELECT * FROM samples WHERE at>=$4 AND at<$5`,
    [organizationId,projectId,userId,new Date(+end-2*WEEK),end]);
  function period(until:number) {
    const sample=rows.filter(r=>+r.at>=until-WEEK && +r.at<until);
    const items:GateItem[]=sample.map((r,i)=>({key:String(i),phase:r.phase,draft:null,
      reworks:[],delivered:r.truth,inTime:null,due:!!r.due,proactiveCancelled:r.cancelled,
      conditionMet:!!r.condition,autoAdvanced:!!r.advanced,extraUserOps:r.correction?1:0}));
    const counts=Object.fromEntries(scenarios.map(kind=>{
      const group=sample.filter(r=>r.kind===kind);
      return [kind,{total:group.length,correct:group.filter(r=>r.truth==="correct").length,
        wrong:group.filter(r=>r.truth==="wrong").length,unknown:group.filter(r=>r.truth==="unknown").length,
        undelivered:group.filter(r=>r.truth===null).length}];
    }));
    const {byPhase,autoAdvanceRate,proactiveCancelled,extraUserOps}=gateTally(items);
    return {from:new Date(until-WEEK),until:new Date(until),counts,byPhase,autoAdvanceRate,proactiveCancelled,extraUserOps,
      repeatChecks:sample.reduce((sum,r)=>sum+Math.max(0,r.attempts-1),0)};
  }
  return {current:period(+end),previous:period(+end-WEEK)};
}
