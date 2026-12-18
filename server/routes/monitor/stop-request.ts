import { native, NativeHttpError } from "./native-bots.ts";
import type { NativeRun } from "./native-run.ts";
import { validId, type Line } from "./task-model.ts";

type Snapshot = {messageId:string;activeLeafId:string|null;activeTurnId:string|null;executionId:string|null;phase:string};
type Stop = {ok:true;outcome:"cancelled"|"stopped"|"settled"|"requested";turnId?:string};

/** Bind to an exact queue receipt or compare-and-stop the request. A stale lease must never stop its successor. */
export async function stopRequest(origin:string, bot:string, threadId:string, run:Partial<NativeRun>):Promise<Stop>{
  if(!validId(bot)||!validId(threadId))throw Error("Invalid stop target");
  const base="bots/"+bot;
  if(run.queued && validId(run.queueId)){
    try {
      const receipt=await native<{ok:boolean}>(origin,base+"/queue/"+run.queueId,{threadId},"DELETE");
      if(!receipt.ok)throw Error("Queue cancellation not confirmed");
      return {ok:true,outcome:"cancelled"};
    } catch(e) {
      if(!(e instanceof NativeHttpError && e.upstreamStatus===404))throw e;
      // The queued message may have started while the cancel was in flight.
    }
  }
  const id=run.fallback ?? run.sendId;
  if(id && /^[\w-]{16,80}$/.test(id)){
    const path=base+"/requests/"+id;
    const s=await native<Snapshot>(origin,path+"?threadId="+threadId);
    if(!validId(s.messageId) || (run.request && run.request!==s.messageId))throw Error("Request changed");
    if(s.phase==="settled")return {ok:true,outcome:"settled"};
    if(s.phase!=="working" && s.phase!=="waiting")throw Error("No verified live owner");
    const reply=await native<{ok:boolean;outcome:string}>(origin,path+"/interrupt",{
      threadId,messageId:s.messageId,expectedActiveLeafId:s.activeLeafId,
      expectedTurnId:s.activeTurnId,expectedExecutionId:s.executionId
    });
    if(!reply.ok || reply.outcome!=="stopped")throw Error("Stop not confirmed");
    return {ok:true,outcome:"stopped",...(s.activeTurnId?{turnId:s.activeTurnId}:{})};
  }
  // Pre-upgrade rows have no sendId. Only a turn bound to the saved request is usable.
  if(!validId(run.request))throw Error("Missing stop receipt");
  const {messages}=await native<{messages:Line[]}>(origin,"threads/"+threadId+"/messages?limit=100");
  const last=messages.findLast(m=>m.requestMessageId===run.request && m.turnId);
  if(last?.turnTerminal)return {ok:true,outcome:"settled"};
  const turnId=last?.turnId??run.providerTurn;
  if(!turnId)throw Error("Missing provider turn");
  const reply=await native<{ok:boolean}>(origin,base+"/interrupt",{threadId,turnId});
  if(!reply.ok)throw Error("Interrupt not confirmed");
  return {ok:true,outcome:"requested",turnId};
}
