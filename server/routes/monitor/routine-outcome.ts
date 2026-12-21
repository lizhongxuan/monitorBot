// Decode executor receipts only. Never inspect prompts, generated output or
// arbitrary tool names. Some native releases record approval expiry without
// an errorCode (routine-waits.ts). Do not surface the appended tool arguments.
type Receipt = {
  id?:string; status:string; error?:string; errorCode?:string;
  errorParams?:{why?:string; count?:number};
  skipped?:{count?:number; behind?:string};
};

const reasons={
  signed_out:["模型未登录","请先在本机助手中登录模型，再恢复执行。"],
  approval_timeout:["授权超时","等待授权超时，请求的操作未获准执行。需要授权的工具无法无人值守运行。"],
  backoff:["连续失败","此前执行失败，助手已延长重试间隔。"],
  waiting:["等待上次执行","上一次还在等待答复，请先处理原请求。"],
  offline:["设备离线","电脑休眠或本机助手没有运行。"],
  missed:["错过执行","本次没有按时执行。"],
  failed:["上次未完成","请查看运行记录。"],
} as const;

function issue(r:Receipt) {
  if (r.status==="failed") {
    if (r.errorCode==="routines.server.signedOut") return "signed_out";
    if (!r.errorCode && r.error?.startsWith("Stopped: nobody answered the approval ")) return "approval_timeout";
    return "failed";
  }
  if (r.status==="missed") {
    switch (r.errorParams?.why) {
      case "routines.server.part.runsFailed": return "backoff";
      case "routines.server.part.stillWaiting": return "waiting";
      case "routines.server.part.computerOff": return "offline";
      default: return "missed";
    }
  }
}

// Input must already be scoped by owner, bot and routine. A skip row can
// represent many scheduled occurrences; only an exact pointer proves why.
export function routineOutcomes<T extends Receipt>(runs:T[]) {
  const failures=new Map(runs.filter(r=>r.status==="failed" && r.id).map(r=>["failed:"+r.id,r]));
  return runs.map(run=>{
    const code=issue(run);
    if (!code) return {run};
    const failed=code==="backoff" && run.skipped?.behind ? failures.get(run.skipped.behind) : undefined;
    const cause=failed && issue(failed);
    const n=run.skipped?.count ?? run.errorParams?.count;
    const count=run.status==="missed" && typeof n==="number" && Number.isSafeInteger(n) && n>0 ? n : undefined;
    const [label,detail]=reasons[cause ?? code];
    const message=(count ? "跳过 "+count+" 次。" : "")+detail+(cause ? reasons.backoff[1] : "");
    return {run,code,cause,count,label,message};
  });
}
