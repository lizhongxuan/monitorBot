import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { scheduleCollectorPoll } from "../../monitor/collector-coverage.ts";
import type { DigestDecision } from "../../../web/monitor/src/chat-contract.ts";
import { confirmDigest, prepareDigest, RestrictedRead, type DigestResult } from "../../monitor/github-digest.ts";
import { HEAD_INTERVAL, validBranch } from "../../monitor/github-head.ts";
import { branchProbeTarget, pairs, retireGithubWatch, check, Conflict, probeBranch, switchGithubBranch } from "../../monitor/github-watch.ts";
export { withWatches, withSourceWatches } from "../../monitor/github-watch.ts";
import { trialFetch } from "../../monitor/my-settings.ts";
import { settleDraftAsks } from "../../monitor/setting-asks.ts";
import type { MonitorDatabase } from "../../monitor/store/database.ts";
import { reviewCollectorVersion, reviewRuleVersion, setCollectorAction, setRuleAction } from "../../monitor/store/repositories.ts";
import { appendAudit, denyRole, errorBody, idempotent, requestActor, requireRoles, response, storeScope } from "./shared.ts";

type Action = "confirmRule" | "start" | "pause" | "check" | "decline" | "remove" | "switchBranch";
interface Command { requestId:string; revision:string; action:Action; branch?:string|null }

export function registerWatchActions(app:FastifyInstance, database:MonitorDatabase, origin?:string) {
  // Repeated clicks share the same fetch and model reservation. The database
  // lock and saved task id cover retries across restarts and other processes.
  const starts=new Map<string,Promise<DigestResult>>();
  // Only an owner click on the saved proposal can start a recurring read.
  // No repository, clock, chat or URL is accepted from the caller.
  app.post<{Params:{id:string};Body:{first?:DigestDecision}}>("/api/monitor/github-digests/:id", {
    schema:{
      params:{type:"object",required:["id"],properties:{id:{type:"string",format:"uuid"}}},
      body:{type:"object",additionalProperties:false,properties:{first:{type:"string",enum:["snapshot","scheduled","decline"]}}},
    },
  },async (request,reply)=>{
    const actor=requestActor(request), {id}=request.params;
    if (request.headers["x-monitor-internal"]!==undefined)
      return reply.code(403).send(errorBody("FORBIDDEN","请在本机页面确认每日简报。"));
    if (!requireRoles(actor,"admin")) return denyRole(database,actor,reply,{action:"digest.start",objectType:"proposal",objectId:id});
    const scope=storeScope(actor);
    const {first}=request.body;
    const key=JSON.stringify([scope.organizationId,scope.projectId,scope.userId,id,first]);
    try {
      const start=async():Promise<DigestResult>=>{
        const proposal=await database.transaction(scope,tx=>confirmDigest(tx,id,first ? {first} : undefined));
        if (!("turn" in proposal)) return proposal;
        const edition=await prepareDigest(database,scope,origin,id,proposal.target,undefined,trialFetch).catch((e:unknown)=>{
          if (e instanceof RestrictedRead) return e;
          throw e;
        });
        const saved=await database.transaction(scope,tx=>confirmDigest(tx,id,{...proposal,edition}));
        check(!("turn" in saved));
        return saved;
      };
      const pending=starts.get(key) ?? start().finally(()=>starts.delete(key));
      starts.set(key,pending);
      const result=await pending;
      if ("alternative" in result) return reply.code(409).send(errorBody(
        result.alternative==="snapshot" ? "DIGEST_OFFER_SNAPSHOT" : "DIGEST_OFFER_SCHEDULE",
        "GitHub 读取受限，简报任务还没创建。"));
      return result;
    } catch (e) {
      if (e instanceof Conflict) return reply.code(409).send(errorBody("DIGEST_UNAVAILABLE",e.message));
      throw e;
    }
  });

  app.post<{Params:{id:string};Body:Command}>("/api/monitor/rules/:id/watch", {
    schema:{
      params:{type:"object",required:["id"],properties:{id:{type:"string",format:"uuid"}}},
      body:{type:"object",additionalProperties:false,required:["requestId","revision","action"],properties:{
        requestId:{type:"string",minLength:8,maxLength:200},revision:{type:"string",pattern:"^[a-f0-9]{64}$"},
        action:{type:"string",enum:["confirmRule","start","pause","check","decline","remove","switchBranch"]},
        branch:{type:["string","null"],maxLength:200},
      }},
    },
  },async (request,reply)=>{
    const actor=requestActor(request);
    const {id}=request.params;
    const {requestId,revision,action}=request.body;
    if (request.headers["x-monitor-internal"] !== undefined) {
      return reply.code(403).send(errorBody("FORBIDDEN","请在本机页面确认监控操作。"));
    }
    if (!requireRoles(actor,"admin")) return denyRole(database,actor,reply,{action:"watch."+action,objectType:"rule",objectId:id});
    try {
      let probe:Awaited<ReturnType<typeof probeBranch>>|undefined;
      if (action==="switchBranch") {
        const branch=request.body.branch;
        check(branch===null || validBranch(branch),"请填写有效的 GitHub 分支名。");
        const repo=await database.transaction(storeScope(actor),tx=>branchProbeTarget(tx,id,revision,branch));
        if (repo) probe=await probeBranch(repo,branch,trialFetch);
      }
      return response(reply,await database.transaction(storeScope(actor),tx=>idempotent(tx,{
        operationType:"monitor.github.watch",requestId,body:{...request.body,id,member:actor.userId},
      },async()=>{
        if (action==="switchBranch") {
          const {branch}=request.body;
          check(branch===null || validBranch(branch),"请填写有效的 GitHub 分支名。");
          const result=await switchGithubBranch(tx,id,revision,branch,probe);
          await appendAudit(tx,actor,{action:"rule.switchBranch",objectType:"rule",objectId:id,outcome:"SUCCEEDED",details:{...result,requestId}});
          return {status:200,body:{action,...result}};
        }
        check(request.body.branch===undefined);
        const watch=(await pairs(tx,{rules:[id]},true)).get(id);
        check(watch && watch.view.revision===revision);
        const {pair:p,view}=watch;
        const {ruleId,ruleVersion,collectorId,collectorVersion}=p;
        const audit=(kind:"rule"|"collector",op:string,decision?:string)=>appendAudit(tx,actor,{
          action:kind+"."+op,objectType:kind,objectId:kind==="rule"?ruleId:collectorId,outcome:"SUCCEEDED",
          details:{version:kind==="rule"?ruleVersion:collectorVersion,decision,requestId},
        });
        if (action==="remove" || action==="decline") {
          if (action==="decline") check(!view.collecting && p.ruleState!=="ACTIVE" && (p.ruleReview==="PENDING" || p.collectorReview==="PENDING"));
          if (p.ruleReview==="PENDING") {
            check(await reviewRuleVersion(tx,{ruleId,version:ruleVersion,decision:"reject",comment:"不启用监控"}));
            await audit("rule","review","reject");
          }
          if (p.collectorReview==="PENDING") {
            check(await reviewCollectorVersion(tx,{collectorId,version:collectorVersion,decision:"reject",comment:"不启用监控"}));
            await audit("collector","review","reject");
          }
          if (action==="remove") {
            await retireGithubWatch(tx,p);
            await audit("rule","retire");
            await audit("collector","retire");
          }
          await settleDraftAsks(tx);
        } else if (action==="pause") {
          check(view.collecting || p.ruleState==="ACTIVE");
          check(await setRuleAction(tx,{ruleId,expectedCurrentVersion:ruleVersion,action:"pause"}));
          check(await setCollectorAction(tx,{collectorId,expectedCurrentVersion:collectorVersion,action:"pause"}));
          await audit("rule","pause");
          await audit("collector","pause");
        } else {
          check(view.ready && p.collectorReview!=="REJECTED" && p.ruleReview!=="REJECTED",
            "当前来源不可用或授权已变更，未开始采集。请重新核对数据源。");
          if (action==="confirmRule") {
            check(p.ruleReview==="PENDING");
            check(await reviewRuleVersion(tx,{ruleId,version:ruleVersion,decision:"approve"}));
            await audit("rule","review","approve");
            await settleDraftAsks(tx);
          } else {
            check(p.ruleReview==="APPROVED");
            if (action==="start") {
              check(!view.active);
              if (p.collectorReview==="PENDING") {
                check(await reviewCollectorVersion(tx,{collectorId,version:collectorVersion,decision:"approve"}));
                await audit("collector","review","approve");
              }
              // No worker can see a newly started source until the matching alert is live.
              check(await setCollectorAction(tx,{collectorId,expectedCurrentVersion:collectorVersion,action:"activate"}));
              check(await setRuleAction(tx,{ruleId,expectedCurrentVersion:ruleVersion,action:"activate",collectorVersionId:p.versionId}));
              await audit("collector","activate");
              await audit("rule","activate");
              await settleDraftAsks(tx);
            } else {
              check(view.active && !view.checking && (view.failure || view.overdue),"已有检查安排，请等本次检查结束。");
              await audit("collector","retry");
            }
            // A resume and a retry both reuse any existing queued poll. Honour the same
            // minimum interval as the approved public source, even after a failed request.
            const last=Math.max(view.checkedAt?.getTime() ?? 0,view.failedAt?.getTime() ?? 0);
            await scheduleCollectorPoll(tx,{collectorId,collectorVersion,
              availableAt:new Date(Math.max(Date.now(),last+HEAD_INTERVAL*1000)),
              dedupeKey:"collector.poll:"+collectorId+":"+collectorVersion+":watch:"+randomUUID()});
          }
        }
        return {status:200,body:{action,ruleId,collectorId}};
      })));
    } catch(e) {
      // Throw through the transaction so that any partial reviews, activations and receipts roll back.
      if (e instanceof Conflict) return reply.code(409).send(errorBody("WATCH_CHANGED",e.message));
      throw e;
    }
  });
}
