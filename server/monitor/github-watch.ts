import { isDeepStrictEqual } from "node:util";
import { pollOverdue, scheduleCollectorPoll } from "./collector-coverage.ts";
import { HEAD_INTERVAL, HEAD_OBJECT, validSha, headChecks, headRepository, headTarget, headManifest, headScope, branchLabel } from "./github-head.ts";
import { type Manifest, type PluginFetch, getPlugin, manifestHash, readSource, writeApproved, settleTrial } from "./plugins.ts";
import { CADENCE, effectiveCollectorCadence } from "./settings.ts";
import { acceptsPoll } from "./source-profile.ts";
import { validateConnectorParameters, validateInputContract } from "./connector-parameters.ts";
import type { StoreTransaction } from "./store/types.ts";
import { createCollectorVersion, createRuleVersion, reviewCollectorVersion, reviewRuleVersion, setCollectorAction, setRuleAction } from "./store/repositories.ts";
import { endWatchGap } from "./patrol.ts";
import { requestDigest } from "./request-digest.ts";

type Decision = "PENDING" | "APPROVED" | "REJECTED";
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
export async function pairs(tx:StoreTransaction, filter:{rules:string[]} | {sources:string[]} | {repo:string|null}, lock=false) {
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
        AND NOT EXISTS (SELECT 1 FROM collector_versions v WHERE v.organization_id=$1 AND v.project_id=$2
          AND v.collector_id=c.id AND v.version BETWEEN poll.collector_version AND cv.version
          AND v.definition->>'capabilityId' IS DISTINCT FROM cap.id::text)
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
          WHERE history.organization_id=$1 AND history.project_id=$2 AND history.collector_id=c.id AND history.version<=cv.version
          AND NOT EXISTS (SELECT 1 FROM collector_versions v WHERE v.organization_id=$1 AND v.project_id=$2
            AND v.collector_id=c.id AND v.version BETWEEN history.version AND cv.version
            AND v.definition->>'capabilityId' IS DISTINCT FROM cap.id::text))
        AND object_ref=cap.scope->>'description' AND snapshot_sequence IS NOT NULL
      ORDER BY snapshot_sequence DESC LIMIT 1
    ) latest ON true
    WHERE r.organization_id=$1 AND r.project_id=$2 AND r.created_by=$3
      AND ${byRule ? "r.id=ANY($4::uuid[])" : "sources" in filter ? "p.id=ANY($4::text[])" : "($4::text IS NULL OR lower(cap.scope->>'description')=lower($4))"}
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
        WHERE v.organization_id=$1 AND v.project_id=$2 AND v.rule_id<>r.id AND o.status<>'RETIRED' AND v.definition->>'capabilityId'=cap.id::text
        AND v.definition->'requestIds'=rv.definition->'requestIds')
    ` + (lock ? " FOR UPDATE OF r,c,rv,cv FOR SHARE OF cap,p" : ""),
    [tx.scope.organizationId,tx.scope.projectId,tx.scope.userId,byRule ? filter.rules : "sources" in filter ? filter.sources : filter.repo,HEAD_OBJECT,CADENCE])).rows;
  const counts = new Map<string,number>();
  for (const {ruleId} of rows) counts.set(ruleId,(counts.get(ruleId) ?? 0)+1);
  const result = new Map<string, {pair:Pair; view:ReturnType<typeof describe>}>();
  for (const pair of rows) {
    const repo = headTarget(HEAD_OBJECT,pair.scope);
    if (!repo || headRepository(pair.manifest)!==repo || pair.manifest.id!==pair.scope.plugin || pair.shared || counts.get(pair.ruleId)!==1) continue;
    const requestIds=pair.definition.requestIds;
    const common={origin:"github-head",requestIds,objectType:HEAD_OBJECT,capabilityId:pair.capabilityId};
    if (!Array.isArray(requestIds) || !requestIds.length || !isDeepStrictEqual(pair.definition,{...common,checks:headChecks(repo,pair.manifest.provides.branch)})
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
  const overdue=collecting && pollOverdue(p.now,p.checking,nextAt,resuming,p.checkedAt,seconds);
  // A receipt can change during a review. Only a change to the actual plan invalidates consent.
  const revision=requestDigest([p.stamp,p.capabilityId,p.capabilityVersion,p.ruleReview,p.collectorReview,p.ruleState,p.collectorState,repo,seconds,ready]);
  return {repo,branch:p.manifest.provides.branch ?? null,revision,seconds,ready,collecting,active,paused,rule:p.ruleReview,collection:p.collectorReview,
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

export async function retireGithubWatch(tx:StoreTransaction,p:Pair) {
  // pairs() locked the exact owner-bound pair and verified its revision.
  // A paused rule or a draft can still depend on an older collector version.
  const {ruleId,collectorId}=p;
  const project=[tx.scope.organizationId,tx.scope.projectId];
  const shared=await tx.query(`SELECT 1 FROM rules other
    JOIN rule_versions rv ON rv.organization_id=other.organization_id AND rv.project_id=other.project_id
      AND rv.rule_id=other.id AND rv.version=other.current_version
    JOIN collector_versions cv ON cv.organization_id=$1 AND cv.project_id=$2 AND cv.collector_id=$4
      AND cv.id IN (other.running_collector_version_id,rv.reused_collector_version_id)
    WHERE other.organization_id=$1 AND other.project_id=$2 AND other.id<>$3 AND other.status<>'RETIRED'
    LIMIT 1`,[...project,ruleId,collectorId]);
  check(!shared.rowCount,"其他监控还在使用这项检查，未删除。");
  await tx.query(`UPDATE rules SET status='RETIRED',running_version=NULL,running_collector_version_id=NULL,
    updated_at=now() WHERE organization_id=$1 AND project_id=$2 AND id=$3`,[...project,ruleId]);
  await tx.query(`UPDATE collectors SET status='RETIRED',running_version=NULL,updated_at=now()
    WHERE organization_id=$1 AND project_id=$2 AND id=$3`,[...project,collectorId]);
  await tx.query(`UPDATE jobs SET status='DONE',updated_at=now(),version=version+1
    WHERE organization_id=$1 AND project_id=$2 AND aggregate_id=$3 AND aggregate_type='collector'
      AND kind='collector.poll' AND status='QUEUED'`,[...project,collectorId]);
  // Release only this owner's original demand. Keep its history out of any
  // future request group for the same branch, even on a delayed trial retry.
  await tx.query(`UPDATE monitor_requests req
    SET status='CLOSED',group_key=NULL,version=version+1,updated_at=now()
    WHERE req.organization_id=$1 AND req.project_id=$2 AND req.submitted_by=$3
      AND req.id::text=ANY($4::text[]) AND req.scope=$5 AND req.object_type=$6 AND req.status='READY'
      AND NOT EXISTS (
        SELECT 1 FROM rules r JOIN rule_versions v ON v.rule_id=r.id AND v.version=r.current_version
          AND v.organization_id=r.organization_id AND v.project_id=r.project_id
        WHERE r.organization_id=$1 AND r.project_id=$2 AND r.status<>'RETIRED'
          AND v.definition->'requestIds' ? req.id::text)`,
    [...project,tx.scope.userId,p.definition.requestIds,p.scope,HEAD_OBJECT]);
  await endWatchGap(tx,collectorId,"removed");
}

export class Conflict extends Error {}
export function check(value:unknown, message="监控设置已变化，请核对最新状态。"): asserts value {
  if (!value) throw new Conflict(message);
}


// This read-only inventory is also the planner's menu. A proposal refers to
// one version from this menu, never to a model-supplied URL or SQL identifier.
export async function githubWatches(tx:StoreTransaction,repo:string|null=null) {
  return [...(await pairs(tx,{repo})).values()].map(({pair,view})=>({
    id:pair.ruleId,repo:view.repo,branch:view.branch,revision:view.revision,seconds:view.seconds,
    active:view.active,paused:view.paused,ready:view.ready,checkedAt:view.checkedAt,sha:view.sha,failedAt:view.failedAt,overdue:view.overdue,
  }));
}

// Resolve a change through an active owner-bound pair. A stopped connection
// must not be contacted implicitly, even for a trial.
export async function branchProbeTarget(tx:StoreTransaction, id:string, revision:string, branch:string|null) {
  const current=(await pairs(tx,{rules:[id]})).get(id)?.view;
  if (!current?.active || !current.ready || current.revision!==revision || current.branch===branch) return;
  const target=headManifest(current.repo,branch ?? undefined);
  const plugin=await getPlugin(tx,target.id);
  check(!plugin || (plugin.status==="ACTIVE" && plugin.approvedHash===manifestHash(target)
    && isDeepStrictEqual(plugin.manifest,target)), "目标来源未启用或设置有变化，原监控未更改。");
  return current.repo;
}

export async function probeBranch(repo:string,branch:string|null,read?:PluginFetch) {
  const manifest=headManifest(repo,branch ?? undefined);
  return {manifest,trial:await readSource(manifest,{},read)};
}

// Called only by the authenticated owner action. The network probe runs before
// acquiring any locks. Revalidate the exact plan under lock before applying it.
export async function switchGithubBranch(tx:StoreTransaction,ruleId:string,revision:string,branch:string|null,
  probe:Awaited<ReturnType<typeof probeBranch>>|undefined) {
  const watch=(await pairs(tx,{rules:[ruleId]},true)).get(ruleId);
  check(watch && watch.view.revision===revision && watch.view.ready && watch.view.active);
  const {pair:p,view}=watch;
  const {repo}=view;
  check(view.branch!==branch,"已经在检查这个分支。");
  const target=headScope(repo,branch ?? undefined);
  check(probe && isDeepStrictEqual(probe.manifest,headManifest(repo,branch ?? undefined)));
  const {manifest,trial}=probe;
  check(trial.ok && trial.count===1,trial.reason+" 原监控未更改。");

  const owner=[tx.scope.organizationId,tx.scope.projectId,tx.scope.userId];
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",[tx.scope.userId+":"+manifest.id]);
  const requestIds=p.definition.requestIds as string[];
  const conflict=await tx.query(`SELECT 1 FROM monitor_requests WHERE organization_id=$1 AND project_id=$2
    AND submitted_by=$3 AND scope->>'plugin'=$4 AND status<>'CLOSED' LIMIT 1`,[...owner,target.plugin]);
  check(!conflict.rowCount,"这个分支已有监控需求，请查看原记录。");

  let plugin=await getPlugin(tx,manifest.id);
  if (!plugin) {
    await writeApproved(tx,manifest,"owner",true);
    plugin=await settleTrial(tx,manifest.id,trial);
  }
  check(plugin.status==="ACTIVE" && plugin.capabilityId && plugin.approvedHash===manifestHash(manifest)
    && isDeepStrictEqual(plugin.manifest,manifest),"目标来源已停用或设置有变化，原监控未更改。");
  const capabilityId=plugin.capabilityId;
  const {collectorId}=p;
  const ruleVersion=p.ruleVersion+1, collectorVersion=p.collectorVersion+1;
  const group=requestDigest({ruleId,scope:target});
  // Move the demand with its versions. Re-analysing it must resolve to this
  // same rule and collector, not silently recreate the original target.
  const moved=await tx.query(`UPDATE monitor_requests SET scope=$5,group_key=$6,version=version+1,updated_at=now()
    WHERE organization_id=$1 AND project_id=$2 AND submitted_by=$3 AND id=ANY($4::uuid[])
      AND scope=$7 AND object_type=$8 AND status='READY' AND source='chat'`,
    [...owner,requestIds,target,group,p.scope,HEAD_OBJECT]);
  check(moved.rowCount===requestIds.length);
  await tx.query("UPDATE rules SET summary=$5 WHERE organization_id=$1 AND project_id=$2 AND created_by=$3 AND id=$4",
    [...owner,ruleId,"request-group:"+group]);
  await tx.query("UPDATE collectors SET name=$5 WHERE organization_id=$1 AND project_id=$2 AND created_by=$3 AND id=$4",
    [...owner,collectorId,"GitHub · "+repo+" "+branchLabel(branch)+" · "+group.slice(0,12)]);

  const collector=await createCollectorVersion(tx,{collectorId,expectedCurrentVersion:p.collectorVersion,
    content:{version:collectorVersion,cadenceSeconds:p.cadence,definition:{...p.collection,capabilityId}}});
  check(collector && typeof collector.id==="string");
  check(await createRuleVersion(tx,{ruleId,expectedCurrentVersion:p.ruleVersion,
    content:{version:ruleVersion,severity:"INFO",definition:{...p.definition,capabilityId,checks:headChecks(repo,branch ?? undefined)},
      notificationPolicy:{channel:"in-app",mode:"manual-review"}}}));
  check(await reviewCollectorVersion(tx,{collectorId,version:collectorVersion,decision:"approve"}));
  check(await reviewRuleVersion(tx,{ruleId,version:ruleVersion,decision:"approve"}));
  check(await setCollectorAction(tx,{collectorId,expectedCurrentVersion:collectorVersion,action:"activate"}));
  check(await setRuleAction(tx,{ruleId,expectedCurrentVersion:ruleVersion,action:"activate",collectorVersionId:collector.id}));
  await endWatchGap(tx,collectorId);
  await scheduleCollectorPoll(tx,{collectorId,collectorVersion,dedupeKey:"collector.poll:"+collectorId+":"+collectorVersion+":branch"});
  const after=(await pairs(tx,{rules:[ruleId]},true)).get(ruleId)?.view;
  check(after?.active && after.ready && after.branch===branch && after.repo===repo && after.seconds===view.seconds && after.nextAt);
  return {ruleId,collectorId,ruleVersion,collectorVersion,repo,from:view.branch,branch,revision:after.revision};
}
