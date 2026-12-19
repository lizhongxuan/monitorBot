// For transaction tests only. The production path uses a separate OpenMausBot turn.
// Supply the review verdict explicitly, independent of the language of the fixture.
export * from "./concurrent-messages.ts";
import { randomUUID } from "node:crypto";
import { finishRouting as finish, readPending } from "./concurrent-messages.ts";
export const finishRouting=(...args:Parameters<typeof finish>)=>review(true,...args);
export const rejectProposal=(...args:Parameters<typeof finish>)=>review(false,...args);
async function review(valid:boolean,...args:Parameters<typeof finish>) {
  const [tx,actor,origin,id,choice,learning,root]=args;
  if (!choice || (await readPending(tx,id))?.routing.proposal) return finish(...args);
  const result=await finish(...args);
  const row=await readPending(tx,id);
  if (!row?.routing.proposal || row.routing.state!=="start") {
    if (!valid) throw new Error("Expected a proposal awaiting review");
    return result;
  }
  const covered=Array.from({length:1+(row.routing.batch?.length ?? 0)},(_,i)=>i+1);
  const thread=randomUUID();
  const {organizationId,projectId,userId}=tx.scope;
  await tx.query(`UPDATE monitor_chat_turns SET routing=routing||$5::jsonb
    WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4 AND routing->>'state'='start'`,
    [organizationId,projectId,userId,id,{state:"watch",thread}]);
  return finish(tx,actor,origin,id,undefined,learning,root,JSON.stringify({valid,covered}),thread);
}
