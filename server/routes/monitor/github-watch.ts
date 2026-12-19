import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { FastifyInstance } from "fastify";
import { gapThresholdMs, scheduleCollectorPoll } from "../../monitor/collector-coverage.ts";
import { HEAD_INTERVAL, HEAD_OBJECT, validSha, headChecks, headRepository, headTarget } from "../../monitor/github-head.ts";
import type { Manifest } from "../../monitor/plugins.ts";
import { CADENCE, effectiveCollectorCadence } from "../../monitor/settings.ts";
import { settleDraftAsks } from "../../monitor/setting-asks.ts";
import { acceptsPoll } from "../../monitor/source-profile.ts";
import { validateConnectorParameters, validateInputContract } from "../../monitor/connector-parameters.ts";
import type { MonitorDatabase } from "../../monitor/store/database.ts";
import type { StoreTransaction } from "../../monitor/store/types.ts";
import { reviewCollectorVersion, reviewRuleVersion, setCollectorAction, setRuleAction } from "../../monitor/store/repositories.ts";
import { appendAudit, denyRole, errorBody, idempotent, requestActor, requestDigest, requireRoles, response, storeScope } from "./shared.ts";

type Decision = "PENDING" | "APPROVED" | "REJECTED";
type Action = "confirmRule" | "start" | "pause" | "check" | "decline";
interface Pair {
  sourceId:string; ruleId:string; ruleVersion:number; ruleReview:Decision; ruleState:string; ruleLive:number|null; binding:string|null;
  collectorId:string; collectorVersion:number; versionId:string; collectorReview:Decision; collectorState:string; collectorLive:number|null;
  definition:Record<string,unknown>; collection:Record<string,unknown>; capabilityId:string; capabilityVersion:number;
  approvedSource:number|null; sourceProfile:unknown; input:unknown; scope:Record<string,unknown>; manifest:Manifest;
  cadence:number; override:unknown; ready:boolean; shared:boolean; stamp:string; checkedAt:Date|null; failedAt:Date|null; failure:string|null;
  nextAt:Date|null; checking:boolean; resuming:boolean; sha:string|null; previous:string|null; observedAt:Date|null; now:Date;
}

// The list and mutations share this read. Only an exact, owner-bound public source and its original
// pair qualify. A custom rule, shared source or ambiguous pair must keep the full version editor.
async function pairs(tx:StoreTransaction, filter:{rules:string[]} | {sources:string[]}, lock=false) {
  const byRule = "rules" in filter;
  const rows = (await tx.query<Pair>(`SELECT p.id AS "sourceId", r.id AS "ruleId", r.current_version AS "ruleVersion", rv.review_status AS "ruleReview",
      r.status AS "ruleState", r.running_version AS "ruleLive", r.running_collector_version_id AS binding,
      c.id AS "collectorId", c.current_version AS "collectorVersion", cv.id AS "versionId", cv.review_status AS "collectorReview",
      c.status AS "collectorState", c.running_version AS "collectorLive", cv.cadence_seconds AS cadence, settings.value AS override,
      rv.definition, cv.definition AS collection, cap.id AS "capabilityId", cap.version AS "capabilityVersion",
      cv.approved_capability_version AS "approvedSource", cap.source_profile AS "sourceProfile", cap.input_contract AS input,
      cap.scope, p.manifest, (cap.status='ACTIVE' AND p.status='ACTIVE' AND p.approved_hash=p.manifest_hash) AS ready,
      concat_ws('/',r.updated_at::text,c.updated_at::text,rv.id,cv.id,p.manifest_hash) AS stamp,
      EXISTS(SELECT 1 FROM rules other WHERE other.organization_id=r.organization_id AND other.project_id=r.project_id
        AND other.id<>r.id AND other.running_collector_version_id=cv.id AND other.status='ACTIVE') AS shared,
      cursor.last_success_at AS "checkedAt", cursor.last_error_code AS failure,
      CASE WHEN cursor.last_error_code IS NOT NULL THEN cursor.updated_at END AS "failedAt",
      (cursor.last_success_at IS NOT NULL AND cursor.last_success_at<c.updated_at) AS resuming,
      jobs.next_at AS "nextAt", jobs.checking, latest.sha,latest.previous,latest.received_at AS "observedAt", now() AS now
    FROM rules r
    JOIN rule_versions rv ON rv.organization_id=r.organization_id AND rv.project_id=r.project_id AND rv.rule_id=r.id AND rv.version=r.current_version
    JOIN capabilities cap ON cap.organization_id=r.organization_id AND cap.project_id=r.project_id
      AND cap.id::text=rv.definition->>'capabilityId' AND cap.created_by=$3
    JOIN monitor_plugins p ON p.organization_id=r.organization_id AND p.project_id=r.project_id AND p.user_id=$3
      AND p.capability_id=cap.id AND p.kind='source' AND cap.source_ref='plugin://'||p.id AND cap.credential_ref='plugin:'||p.id
    JOIN collector_versions cv ON cv.organization_id=r.organization_id AND cv.project_id=r.project_id
      AND cv.definition->>'capabilityId'=cap.id::text AND cv.definition->'requestIds'=rv.definition->'requestIds'
    JOIN collectors c ON c.organization_id=r.organization_id AND c.project_id=r.project_id AND c.id=cv.collector_id
      AND c.current_version=cv.version AND c.created_by=$3
    LEFT JOIN monitor_settings settings ON settings.organization_id=$1 AND settings.project_id=$2
      AND settings.user_id=$3 AND settings.key=$6||c.id::text
    LEFT JOIN LATERAL (
      SELECT max(poll.last_success_at) OVER () AS last_success_at,
        CASE WHEN poll.collector_version=cv.version THEN poll.last_error_code END AS last_error_code, poll.updated_at
      FROM collector_poll_cursors poll
      WHERE poll.organization_id=$1 AND poll.project_id=$2 AND poll.collector_id=c.id
        AND poll.collector_version<=cv.version AND poll.capability_id=cap.id
      ORDER BY poll.collector_version DESC, poll.updated_at DESC LIMIT 1
    ) cursor ON true
    LEFT JOIN LATERAL (
      SELECT min(available_at) FILTER (WHERE status='QUEUED') AS next_at,
        bool_or(status='RUNNING' AND lease_until>now()) AS checking FROM jobs
      WHERE organization_id=$1 AND project_id=$2 AND kind='collector.poll' AND aggregate_id=c.id
        AND status IN ('QUEUED','RUNNING') AND payload->>'collectorVersion'=cv.version::text
    ) jobs ON true
    LEFT JOIN LATERAL (
      SELECT payload->>'sha' AS sha, payload#>>'{transition,previous,sha}' AS previous,received_at FROM source_events
      -- Snapshot identity survives an interval change. An unchanged HEAD is not emitted again.
      WHERE organization_id=$1 AND project_id=$2 AND source_id=cap.id::text
        AND collector_version_id IN (SELECT history.id FROM collector_versions history
          WHERE history.organization_id=$1 AND history.project_id=$2 AND history.collector_id=c.id AND history.version<=cv.version)
        AND object_ref=cap.scope->>'description' AND snapshot_sequence IS NOT NULL
      ORDER BY snapshot_sequence DESC LIMIT 1
    ) latest ON true
    WHERE r.organization_id=$1 AND r.project_id=$2 AND r.created_by=$3
      AND ${byRule ? "r.id=ANY($4::uuid[])" : "p.id=ANY($4::text[])"}
      AND (r.owner_user_id IS NULL OR r.owner_user_id=$3) AND (c.owner_user_id IS NULL OR c.owner_user_id=$3)
      AND r.status<>'RETIRED' AND c.status<>'RETIRED'
      AND NOT EXISTS (SELECT 1 FROM monitor_strategies s WHERE s.organization_id=$1 AND s.project_id=$2
        AND (s.collector_id=c.id OR s.rule_id=r.id))
      AND NOT EXISTS (SELECT 1 FROM connection_trials t WHERE t.organization_id=$1 AND t.project_id=$2
        AND (t.rule_version_id=rv.id OR t.collector_version_id=cv.id))
      AND cap.object_type=$5 AND cap.source_type='DATA_SOURCE' AND c.source_type='DATA_SOURCE'
      AND rv.notification_policy='{"channel":"in-app","mode":"manual-review"}'::jsonb AND rv.severity='INFO'
      AND rv.reused_collector_version_id IS NULL AND rv.skill_ref IS NULL AND cv.credential_ref IS NULL
      AND (r.running_version IS NULL OR r.running_version=rv.version) AND (c.running_version IS NULL OR c.running_version=cv.version)
      AND (r.running_collector_version_id IS NULL OR r.running_collector_version_id=cv.id)
      AND NOT EXISTS(SELECT 1 FROM rule_versions v JOIN rules o ON o.id=v.rule_id AND o.current_version=v.version
        WHERE v.organization_id=$1 AND v.project_id=$2 AND v.rule_id<>r.id AND v.definition->>'capabilityId'=cap.id::text
        AND v.definition->'requestIds'=rv.definition->'requestIds')
    ` + (lock ? " FOR UPDATE OF r,c,rv,cv FOR SHARE OF cap,p" : ""),
    [tx.scope.organizationId,tx.scope.projectId,tx.scope.userId,byRule ? filter.rules : filter.sources,HEAD_OBJECT,CADENCE])).rows;
  const counts = new Map<string,number>();
  for (const {ruleId} of rows) counts.set(ruleId,(counts.get(ruleId) ?? 0)+1);
  const result = new Map<string, {pair:Pair; view:ReturnType<typeof describe>}>();
  for (const pair of rows) {
    const repo = headTarget(HEAD_OBJECT,pair.scope);
    if (!repo || headRepository(pair.manifest)!==repo || pair.shared || counts.get(pair.ruleId)!==1) continue;
    const requestIds=pair.definition.requestIds;
    const common={origin:"github-head",requestIds,objectType:HEAD_OBJECT,capabilityId:pair.capabilityId};
    if (!Array.isArray(requestIds) || !requestIds.length || !isDeepStrictEqual(pair.definition,{...common,checks:headChecks(repo)})
        || !isDeepStrictEqual(pair.collection,{...common,sampleEvents:[]})) continue;
    result.set(pair.ruleId,{pair,view:describe(pair,repo)});
  }
  return result;
}

function describe(p:Pair,repo:string) {
  const seconds=effectiveCollectorCadence(p.cadence,p.override);
  const ready=!!p.ready && seconds>=HEAD_INTERVAL && effectiveCollectorCadence(p.cadence,null)===seconds && acceptsPoll(p)
    && validateInputContract(p.input).ok && validateConnectorParameters(p.input,{}).ok
    && (p.collectorReview!=="APPROVED" || p.approvedSource===p.capabilityVersion);
  const collecting=p.collectorState==="ACTIVE" && p.collectorLive===p.collectorVersion;
  const active=collecting && p.ruleState==="ACTIVE" && p.ruleLive===p.ruleVersion && p.binding===p.versionId;
  const paused=!collecting && (p.ruleState==="PAUSED" || p.collectorState==="PAUSED");
  const nextAt=collecting ? p.nextAt : null;
  const resuming=active && p.resuming;
  const overdue=collecting && !p.checking && (!nextAt || p.now.getTime()-nextAt.getTime()>60000 ||
    (!resuming && p.checkedAt && p.now.getTime()-p.checkedAt.getTime()>gapThresholdMs(seconds)));
  // A receipt can change during a review. Only a change to the actual plan invalidates consent.
  const revision=requestDigest([p.stamp,p.capabilityId,p.capabilityVersion,p.ruleReview,p.collectorReview,p.ruleState,p.collectorState,repo,seconds,ready]);
  return {repo,revision,seconds,ready,collecting,active,paused,rule:p.ruleReview,collection:p.collectorReview,
    collectorId:p.collectorId,collectorVersion:p.collectorVersion,nextAt,resuming,checking:!!p.checking,overdue:!!overdue,
    checkedAt:p.checkedAt,failedAt:p.failedAt,failure:p.failure,sha:validSha(p.sha),previous:validSha(p.previous),observedAt:p.observedAt};
}

export async function withWatches(tx:StoreTransaction, items:Record<string,unknown>[]) {
  const ids=items.filter(item=>(item.versions as {version:number;definition?:Record<string,unknown>}[])
    .some(v=>v.version===item.currentVersion && v.definition?.origin==="github-head")).map(r=>String(r.id));
  if (!ids.length) return items;
  const watches=await pairs(tx,{rules:ids});
  return items.map(r=>watches.has(String(r.id)) ? {...r,watch:watches.get(String(r.id))!.view} : r);
}

// A settings row identifies a connection, not a rule. Only expose a direct action
// when it resolves to exactly one monitor owned by this member.
export async function withSourceWatches<T extends {id:string;kind:string;status:string}>(tx:StoreTransaction, plugins:T[]) {
  const sources=plugins.filter(p=>p.kind==="source" && p.status==="ACTIVE").map(p=>p.id);
  if (!sources.length) return plugins;
  const watches=[...(await pairs(tx,{sources})).values()];
  return plugins.map(plugin=>{
    const matches=watches.filter(({pair})=>pair.sourceId===plugin.id);
    if (matches.length!==1) return plugin;
    const {pair,view}=matches[0]!;
    return {...plugin,watch:{...view,ruleId:pair.ruleId}};
  });
}

interface Command { requestId:string; revision:string; action:Action }
class Conflict extends Error {}
function check(value:unknown, message="监控设置已变化，请核对最新状态。"): asserts value {
  if (!value) throw new Conflict(message);
}

export function registerWatchActions(app:FastifyInstance, database:MonitorDatabase) {
  app.post<{Params:{id:string};Body:Command}>("/api/monitor/rules/:id/watch", {
    schema:{
      params:{type:"object",required:["id"],properties:{id:{type:"string",format:"uuid"}}},
      body:{type:"object",additionalProperties:false,required:["requestId","revision","action"],properties:{
        requestId:{type:"string",minLength:8,maxLength:200},revision:{type:"string",pattern:"^[a-f0-9]{64}$"},
        action:{type:"string",enum:["confirmRule","start","pause","check","decline"]},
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
      return response(reply,await database.transaction(storeScope(actor),tx=>idempotent(tx,{
        operationType:"monitor.github.watch",requestId,body:{...request.body,id,member:actor.userId},
      },async()=>{
        const watch=(await pairs(tx,{rules:[id]},true)).get(id);
        check(watch && watch.view.revision===revision);
        const {pair:p,view}=watch;
        const {ruleId,ruleVersion,collectorId,collectorVersion}=p;
        const audit=(kind:"rule"|"collector",op:string,decision?:string)=>appendAudit(tx,actor,{
          action:kind+"."+op,objectType:kind,objectId:kind==="rule"?ruleId:collectorId,outcome:"SUCCEEDED",
          details:{version:kind==="rule"?ruleVersion:collectorVersion,decision,requestId},
        });
        if (action==="decline") {
          check(!view.collecting && p.ruleState!=="ACTIVE" && (p.ruleReview==="PENDING" || p.collectorReview==="PENDING"));
          if (p.ruleReview==="PENDING") {
            check(await reviewRuleVersion(tx,{ruleId,version:ruleVersion,decision:"reject",comment:"不启用监控"}));
            await audit("rule","review","reject");
          }
          if (p.collectorReview==="PENDING") {
            check(await reviewCollectorVersion(tx,{collectorId,version:collectorVersion,decision:"reject",comment:"不启用监控"}));
            await audit("collector","review","reject");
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
