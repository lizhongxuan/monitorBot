import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { AppConfig } from "../../config.ts";
import type { MonitorDatabase } from "../../monitor/store/database.ts";
import type { StoreTransaction } from "../../monitor/store/types.ts";
import {
  createRuleWithVersion, createCollectorWithVersion, createRuleVersion, createCollectorVersion,
  reviewRuleVersion, reviewCollectorVersion, setCollectorAction, setRuleAction, upsertCapability,
  assertSourceEventCapacity, insertSourceEvent, createOperation, enqueueJob, SourceEventCapacityExceededError,
} from "../../monitor/store/repositories.ts";
import { CONNECTION_TYPE, evaluateAttempts, type Condition, type Attempt } from "../../monitor/connection.ts";
import { SourceAdapterError } from "../../monitor/adapters/source/contract.ts";
import { createRegisteredSourceAdapter, isLocalSyntheticSourceEnvironment } from "../../monitor/adapters/source/factory.ts";
import { SIMULATED_USER_SOURCE_BASE } from "../../monitor/adapters/source/simulated-user.ts";
import { settleDraftAsks } from "../../monitor/setting-asks.ts";
import { appendAudit, denyRole, errorBody, idempotent, requestActor, requireRoles, response, storeScope } from "./shared.ts";

const path = "/api/monitor/connections";
const actions = ["new", "merge", "edit", "approveRule", "approveCollector", "rejectRule", "rejectCollector", "enable", "pause", "resume", "simulate", "simulateRecovery", "sample"] as const;
const modes = ["live", "expired", "missing"] as const;
type SampleMode = typeof modes[number];
interface Input extends Condition {
  text: string;
  recoveryNotification?: boolean;
  action: typeof actions[number];
  requestId: string;
  version?: number;
  ruleId?: string;
  collectorVersion?: number;
  comment?: string;
  sampleMode?: SampleMode;
  sampleRevision?: number;
  previousBatchId?: string;
}
interface Pair extends Condition {
  sampleMode: SampleMode;
  sampleRevision: number;
  verificationBatchId: string | null;
  verifiedAt: Date | null;
  checkedRevision: number | null;
  recoveryNotification:boolean; ruleId:string; ruleVersion:number; ruleVersionId:string; collectorId:string; collectorVersion:number;
  collectorVersionId:string; capabilityId:string; capabilityVersion:number; text:string;
  ruleStatus:string; collectorStatus:string; active:boolean; paused:boolean; failure?:string; eventId:string|null;
}
const scope = (tx:StoreTransaction) => [tx.scope.organizationId,tx.scope.projectId];
class Conflict extends Error {}
function check(value: unknown, message = "版本已变化，请刷新后核对。"): asserts value {
  if (!value) throw new Conflict(message);
}

async function pairs(tx: StoreTransaction, ruleId?:string) {
  return (await tx.query<Pair>(`SELECT r.id AS "ruleId", rv.version AS "ruleVersion", rv.id AS "ruleVersionId",
      c.id AS "collectorId", cv.version AS "collectorVersion", cv.id AS "collectorVersionId",
      t.capability_id AS "capabilityId", t.capability_version AS "capabilityVersion",
      COALESCE(rv.notification_policy->>'recoveryNotification','false')::boolean AS "recoveryNotification",
      t.user_ref AS "userId", t.window_minutes AS minutes, t.threshold AS count, t.originals->0->>'text' AS text,
      CASE rv.review_status WHEN 'PENDING' THEN 'DRAFT' ELSE rv.review_status END AS "ruleStatus",
      CASE cv.review_status WHEN 'PENDING' THEN 'DRAFT' ELSE cv.review_status END AS "collectorStatus",
      COALESCE(NULLIF(rv.review_comment,''),cv.review_comment) AS comment,
      t.sample_mode AS "sampleMode", t.sample_revision AS "sampleRevision",
      t.verification->>'batchId' AS "verificationBatchId", t.verified_at AS "verifiedAt",
      (t.verification->>'revision')::int AS "checkedRevision",
      t.verification->>'failure' AS failure, r.running_version AS "runningVersion",
      live.window_minutes AS "runningMinutes", live.threshold AS "runningCount",
      COALESCE(r.status='ACTIVE' AND c.status='ACTIVE' AND r.running_version=rv.version
        AND c.running_version=cv.version AND r.running_collector_version_id=cv.id,false) AS active,
      (r.status='PAUSED' OR c.status='PAUSED') AS paused,
      (SELECT max(j.updated_at) FROM jobs j WHERE j.organization_id=$1 AND j.project_id=$2
        AND j.aggregate_type='collector' AND j.aggregate_id=c.id AND j.kind='collector.poll'
        AND j.status='DONE' AND j.payload->>'collectorVersion'=cv.version::text) AS "lastPollAt",
      (SELECT min(j.available_at) FROM jobs j WHERE j.organization_id=$1 AND j.project_id=$2
        AND j.aggregate_type='collector' AND j.aggregate_id=c.id AND j.kind='collector.poll'
        AND j.status='QUEUED' AND j.payload->>'collectorVersion'=cv.version::text) AS "nextPollAt",
      (SELECT e.id FROM monitor_events e WHERE e.organization_id=$1 AND e.project_id=$2
         AND e.rule_version_id=rv.id AND e.collector_version_id=cv.id AND e.status<>'RESOLVED'
         ORDER BY e.last_seen_at DESC LIMIT 1) AS "eventId"
    FROM connection_trials t JOIN rule_versions rv ON rv.id=t.rule_version_id
    JOIN rules r ON r.id=rv.rule_id AND r.current_version=rv.version
    JOIN collector_versions cv ON cv.id=t.collector_version_id
    JOIN collectors c ON c.id=cv.collector_id AND c.current_version=cv.version
    LEFT JOIN rule_versions run ON run.rule_id=r.id AND run.version=r.running_version
    LEFT JOIN connection_trials live ON live.rule_version_id=run.id
    WHERE t.organization_id=$1 AND t.project_id=$2 AND ($3::uuid IS NULL OR r.id=$3)
    ORDER BY r.updated_at DESC, r.id ` + (ruleId ? "FOR UPDATE OF r,c,t" : ""), [...scope(tx),ruleId??null])).rows;
}

async function verify(tx:StoreTransaction, capabilityId:string, userId:string, version:number, mode: SampleMode = "live") {
  const origin = await tx.query(`SELECT id FROM capabilities WHERE organization_id=$1 AND project_id=$2
    AND id=$3 AND version=$4 AND scope=$5::jsonb AND status='ACTIVE' AND object_type='connection_attempt'
    AND source_type='DATA_SOURCE' AND source_ref=$6 AND credential_ref IS NULL AND refresh_seconds=600 FOR SHARE`,
    [...scope(tx),capabilityId,version,JSON.stringify({userId}), SIMULATED_USER_SOURCE_BASE+"/"+userId]);
  check(origin.rowCount, "来源、授权范围或版本已变化，请重新试跑。");
  const now = new Date();
  // The client chooses an adverse scenario, never the verification result or records.
  const observed = mode === "expired" ? new Date(now.getTime() - 660_000) : now;
  const adapter = createRegisteredSourceAdapter({sourceId:capabilityId,sourceRef:SIMULATED_USER_SOURCE_BASE+"/"+userId,
    scope:{userId},objectType:CONNECTION_TYPE,observedAt:observed.toISOString(),freshnessSeconds:600,cadenceSeconds:300});
  const batch = await adapter.readPage({sourceId:capabilityId,scope:{userId},now,cursor:null,limit:100}).catch(error => {
    if (!(error instanceof SourceAdapterError)) throw error;
    throw new Conflict(error.code === "SOURCE_STALE" ? "首批连接数据已过期，请重新采集。" : "首批读取失败，请检查来源后重试。");
  });
  const attempts = batch.records.map((row, index) => {
    const payload = mode === "missing" && index === 0 ? { ...row.payload, attemptId: null } : row.payload;
    check(row.happenedAt && payload.happenedAt === row.happenedAt && payload.userId === userId
      && row.objectType === CONNECTION_TYPE, "首批记录与授权用户或类型不匹配，请核对来源。");
    check(typeof payload.attemptId === "string" && payload.attemptId.trim(), "首批记录缺少请求编号，无法关联连接记录。");
    const age = now.getTime() - Date.parse(row.happenedAt);
    check(age >= 0 && age <= 600_000, "首批连接数据已过期或时间异常，请重新采集。");
    return payload as unknown as Attempt;
  });
  check(attempts.length && evaluateAttempts(attempts,{userId,minutes:5,count:3}).outcome!=="UNKNOWN","首批连接记录不完整。");
  return {batchId:randomUUID(),at:now.toISOString(),attempts};
}

async function draft(tx:StoreTransaction, body:Input, current?:Pair) {
  const {userId,minutes,count,text,action}=body;
  check(userId && minutes && count && text?.trim(), "请补齐用户、时间、次数和需求原话。");
  // Serialize exact-match and merge decisions in the same scope, even across browser tabs.
  const matching = (await pairs(tx)).find(p=>p.userId===userId&&p.minutes===minutes&&p.count===count&&p.recoveryNotification===(body.recoveryNotification??false));
  const original = JSON.stringify([{text,actor:tx.scope.userId,at:new Date().toISOString()}]);
  if (action==="merge") {
    check(current && matching?.ruleId===current.ruleId,"找不到相同口径的监控，请重新核对。");
    await tx.query(`UPDATE connection_trials SET originals=originals||$4::jsonb
      WHERE organization_id=$1 AND project_id=$2 AND rule_version_id=$3`,[...scope(tx),current.ruleVersionId,original]);
    return current.ruleId;
  }
  check(!matching || (current && matching.ruleId===current.ruleId &&
    (current.ruleStatus==="REJECTED"||current.collectorStatus==="REJECTED"||matching.failure)),
    "存在相同条件，请查看原记录或确认合并。");
  if (current) check(current.userId===userId,"变更用户请新建监控。");
  const ruleId=current?.ruleId??randomUUID(), collectorId=current?.collectorId??randomUUID();
  const capabilityId=current?.capabilityId??randomUUID();
  if (!current) await upsertCapability(tx,{id:capabilityId,name:"模拟连接 · "+userId,businessDomain:"monitorbot-synthetic",
    objectType:CONNECTION_TYPE,sourceType:"DATA_SOURCE",sourceRef:SIMULATED_USER_SOURCE_BASE+"/"+userId,scope:{userId},
    tags:["synthetic","connection"],freshnessSeconds:600,status:"ACTIVE"});
  // Re-trial may adopt a newer registration only after a fresh scope check.
  // Enabling an already approved pair never adopts a different version.
  const capVersion = (await tx.query<{version:number}>(
    "SELECT version FROM capabilities WHERE organization_id=$1 AND project_id=$2 AND id=$3 FOR SHARE",
    [...scope(tx), capabilityId],
  )).rows[0]?.version;
  check(capVersion, "采集来源不存在，请确认能力登记。");
  const batch=await verify(tx,capabilityId,userId,capVersion);
  const trial={...batch,outcome:evaluateAttempts(batch.attempts,body).outcome};
  const version=(current?.ruleVersion??0)+1;
  const binding={capabilityId,objectType:CONNECTION_TYPE};
  const rule={version,severity:"HIGH",notificationPolicy:{recoveryNotification:body.recoveryNotification??false},definition:{...binding,userId,minutes,count,recipient:"admin"}};
  const collector={version,cadenceSeconds:300,definition:{...binding,sampleEvents:[],parameters:{}}};
  if (current) {
    check(await createRuleVersion(tx,{ruleId,expectedCurrentVersion:version-1,content:rule}));
    check(await createCollectorVersion(tx,{collectorId,expectedCurrentVersion:version-1,content:collector}));
  } else {
    await createRuleWithVersion(tx,{id:ruleId,name:userId+" 连接失败",summary:"连接提醒 · "+userId,content:rule});
    await createCollectorWithVersion(tx,{id:collectorId,name:userId+" 连接采集",sourceType:"DATA_SOURCE",content:collector});
  }
  const result=await tx.query(`INSERT INTO connection_trials
    (organization_id,project_id,rule_version_id,collector_version_id,capability_id,capability_version,user_ref,window_minutes,threshold,originals,trial)
    SELECT $1,$2,rv.id,cv.id,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb FROM rule_versions rv
      JOIN collector_versions cv ON cv.organization_id=rv.organization_id AND cv.project_id=rv.project_id
      WHERE rv.organization_id=$1 AND rv.project_id=$2 AND rv.rule_id=$10 AND cv.collector_id=$11 AND rv.version=$12 AND cv.version=$12`,
    [...scope(tx),capabilityId,capVersion,userId,minutes,count,original,JSON.stringify(trial),ruleId,collectorId,version]);
  check(result.rowCount);
  return ruleId;
}

async function simulate(tx:StoreTransaction, pair:Pair, requestId:string, capacity:number, recovery:boolean) {
  check(pair.active,"请先验证并启用该版本。");
  if (recovery) {
    check(pair.eventId,"当前版本没有待复评告警。");
    const report=await tx.query(`SELECT id FROM tickets WHERE organization_id=$1 AND project_id=$2
      AND event_id=$3 AND status<>'RESOLVED' AND recovery_reported_at IS NOT NULL FOR UPDATE`,
      [...scope(tx),pair.eventId]);
    check(report.rowCount,"请先报告恢复，再模拟新的成功连接。");
  }
  else if (pair.eventId) return;
  // received_at uses PostgreSQL transaction time, which precedes the handler clock.
  const end=(await tx.query<{time:Date}>("SELECT now() AS time")).rows[0]!.time.getTime();
  const interval=Math.min(120_000,Math.floor(pair.minutes*60_000/(pair.count-1)), Math.floor(540_000/(pair.count-1)));
  const length=recovery?1:pair.count;
  for (let i=0;i<length;i++) {
    await assertSourceEventCapacity(tx,capacity);
    const happenedAt=new Date(end-(length-i-1)*interval);
    const attemptId=requestId+"-"+(i+1);
    const objectRef="sim-user/"+pair.userId+"/"+attemptId;
    const row=await insertSourceEvent(tx,{
      sourceId:pair.capabilityId,capabilityVersion:pair.capabilityVersion,collectorVersionId:pair.collectorVersionId,
      eventKey:pair.collectorVersionId+":"+attemptId,sourceEventId:attemptId,objectRef,happenedAt,
      payload:{objectType:CONNECTION_TYPE,userId:pair.userId,attemptId,happenedAt:happenedAt.toISOString(),
        result:recovery?"success":"failed",synthetic:true,complete:true,...(recovery?{}:{drillId:requestId})},
    });
    if (!row.inserted) continue;
    const op=await createOperation(tx,{operationType:"source.event.evaluate",input:{sourceEventId:row.id}});
    await enqueueJob(tx,{id:randomUUID(),operationId:op.id,kind:"source.event.evaluate",aggregateType:"source_event",
      aggregateId:row.id,dedupeKey:"source.event.evaluate:"+row.id,
      payload:{sourceEventId:row.id,sourceId:pair.capabilityId,objectType:CONNECTION_TYPE,objectRef},priority:20});
  }
}

async function change(tx:StoreTransaction, pair:Pair, body:Input, config:AppConfig) {
  const {ruleId,ruleVersion,collectorId,collectorVersion,collectorVersionId}=pair;
  const {action}=body;
  if (action==="simulate" || action==="simulateRecovery") {
    await simulate(tx,pair,body.requestId,config.maxOutstandingSourceEvents??1000,action==="simulateRecovery");
    return;
  }
  if (action === "sample" || action === "enable" || action === "resume") {
    check((body.sampleRevision ?? 0) === pair.sampleRevision, "首批样本已变化，请刷新核对。");
    check((body.previousBatchId ?? null) === pair.verificationBatchId, "验证批次已变化，请刷新核对。");
    if (action === "sample") {
      check(!pair.active && pair.ruleStatus === "APPROVED" && pair.collectorStatus === "APPROVED" && body.sampleMode,
        "请先分别审核，再选择首批样本。");
      await tx.query(`UPDATE connection_trials SET sample_mode=$4,sample_revision=sample_revision+1
        WHERE organization_id=$1 AND project_id=$2 AND rule_version_id=$3 AND sample_mode<>$4`,
        [...scope(tx), pair.ruleVersionId, body.sampleMode]);
      return;
    }
  }
  if (action==="enable"||action==="resume"||action==="pause") {
    if (action==="pause") check(pair.active,"当前版本未运行。");
    else {
      check(pair.ruleStatus==="APPROVED"&&pair.collectorStatus==="APPROVED"&&!pair.active,"请先分别审核规则和采集方式。");
      check(action!=="resume"||pair.paused,"当前版本未暂停。");
      let verification;
      try {
        const batch = await verify(tx,pair.capabilityId,pair.userId,pair.capabilityVersion,pair.sampleMode);
        verification = { ...batch, revision: pair.sampleRevision };
      } catch (error) {
        if (!(error instanceof Conflict)) throw error;
        const sameFailure = pair.failure === error.message && pair.checkedRevision === pair.sampleRevision;
        if (!sameFailure) {
          const failed = { failure: error.message, at: new Date().toISOString(), batchId: randomUUID(), revision: pair.sampleRevision };
          await tx.query(`UPDATE connection_trials SET verification=$4
            WHERE organization_id=$1 AND project_id=$2 AND rule_version_id=$3`,
            [...scope(tx),pair.ruleVersionId,failed]);
        }
        return error.message;
      }
      await tx.query(`UPDATE connection_trials SET verification=$4,verified_at=now()
        WHERE organization_id=$1 AND project_id=$2 AND rule_version_id=$3`,[...scope(tx),pair.ruleVersionId,verification]);
    }
    const operation=action==="pause"?"pause":"activate";
    check(await setCollectorAction(tx,{collectorId,expectedCurrentVersion:collectorVersion,action:operation}));
    check(await setRuleAction(tx,{ruleId,expectedCurrentVersion:ruleVersion,action:operation,collectorVersionId}));
    if (operation==="activate") await enqueueJob(tx,{id:randomUUID(),kind:"collector.poll",aggregateType:"collector",
      aggregateId:collectorId,dedupeKey:"collector.poll:"+collectorId+":"+collectorVersion+":activation:"+body.requestId,
      payload:{collectorId,collectorVersion},priority:1});
    return;
  }
  check(pair.ruleStatus !== "REJECTED" && pair.collectorStatus !== "REJECTED", "本版已退回，请修改后重新试跑。");
  const decision=action.startsWith("reject")?"reject":"approve";
  const comment=body.comment?.trim()??"";
  check(decision==="approve"||comment,"退回时请填写原因。");
  if (action.endsWith("Rule")) check(await reviewRuleVersion(tx,{ruleId,version:ruleVersion,decision,comment}));
  else check(await reviewCollectorVersion(tx,{collectorId,version:collectorVersion,decision,comment}));
  // 定法 20 stage 4: a reviewed draft ends the plugin's one 等你决定.
  await settleDraftAsks(tx);
}

export async function registerConnectionRoutes(app:FastifyInstance,deps:{config:AppConfig; database:MonitorDatabase}) {
  if ((!deps.config.localFixtureAuth && deps.config.personal!=="previous-demo") || !isLocalSyntheticSourceEnvironment(deps.config.nodeEnv)) return;
  app.get(path,async(req,reply)=>{
    const actor=requestActor(req);
    if (!requireRoles(actor,"admin")) return denyRole(deps.database,actor,reply,{action:"connection.list",objectType:"rule"});
    return deps.database.transaction(storeScope(actor),tx=>pairs(tx));
  });
  app.post<{Body:Input}>(path,{schema:{body:{
    type:"object",additionalProperties:false,required:["action","requestId"],properties:{
      requestId:{type:"string",format:"uuid"},action:{type:"string",enum:actions},
      ruleId:{type:"string",format:"uuid"},version:{type:"integer",minimum:1},collectorVersion:{type:"integer",minimum:1},
      previousBatchId:{type:"string",format:"uuid"},sampleMode:{type:"string",enum:modes},
      sampleRevision:{type:"integer",minimum:0},
      comment:{type:"string",maxLength:1000},userId:{type:"string",enum:["demo-user-01","demo-user-02"]},
      minutes:{type:"integer",minimum:1,maximum:60},count:{type:"integer",minimum:2,maximum:30},
      text:{type:"string",minLength:1,maxLength:2000},recoveryNotification:{type:"boolean"}
    }
  }}},async(req,reply)=>{
    const actor=requestActor(req), body=req.body;
    const action="connection."+body.action;
    if (!requireRoles(actor,"admin")) return denyRole(deps.database,actor,reply,{action,objectType:"rule"});
    try {
      const result=await deps.database.transaction(storeScope(actor),tx=>idempotent(tx,{
        operationType:action, requestId:body.requestId,body,
      },async()=>{
        if (["new","merge","edit"].includes(body.action)) {
          await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",[scope(tx).join(":")+":connection-trial"]);
        }
        const current=body.ruleId?(await pairs(tx,body.ruleId))[0]:undefined;
        if (body.action==="new") check(!body.ruleId);
        else check(current && body.version===current.ruleVersion && body.collectorVersion===current.collectorVersion);
        let ruleId:string;
        let failure:string|undefined;
        if (["new","edit","merge"].includes(body.action)) ruleId=await draft(tx,body,current);
        else {
          check(current);
          ruleId=current.ruleId;
          failure=await change(tx,current,body,deps.config);
        }
        const updated = (await pairs(tx,ruleId))[0]!;
        await appendAudit(tx,actor,{action,objectType:"rule",objectId:ruleId,outcome:failure?"FAILED":"SUCCEEDED",
          details:{requestId:body.requestId,version:updated.ruleVersion,collectorVersion:updated.collectorVersion,
            verificationBatchId:updated.verificationBatchId,sampleMode:updated.sampleMode,sampleRevision:updated.sampleRevision,synthetic:true}});
        if (failure) return {status:409,body:errorBody("VALIDATION_FAILED",failure)};
        return {status:200,body:updated};
      }));
      return response(reply,result);
    } catch (err) {
      if (err instanceof Conflict) return reply.code(409).send(errorBody("CONNECTION_CONFLICT",err.message));
      if (err instanceof SourceEventCapacityExceededError) return reply.code(429).send(errorBody("QUEUE_FULL","队列已满，请稍后重试。"));
      throw err;
    }
  });
}
