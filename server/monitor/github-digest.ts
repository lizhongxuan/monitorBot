import { commitBrief } from "./managed-bots/commit-brief.ts";
import { redactSecrets } from "../routes/monitor/shared.ts";
import type { MonitorDatabase } from "./store/database.ts";
import type { StoreScope, StoreTransaction } from "./store/types.ts";
import { randomUUID } from "node:crypto";
import { validDailyTime } from "./clock-time.ts";
import { headManifest, validBranch, validRepository, validSha } from "./github-head.ts";
import { check, Conflict, pairs, probeBranch } from "./github-watch.ts";
import { getPlugin, manifestHash, readFailure, type PluginFetch } from "./plugins.ts";
import type { SourceReadFailure } from "./adapters/source/contract.ts";
import { appendAudit } from "./store/repositories.ts";
import { acceptTask, enqueueWatch, type WatchState } from "./tasks.ts";
import type { ChatReference, DigestAlternative, DigestDecision } from "../../web/monitor/src/chat-contract.ts";

type Proposal = Extract<ChatReference,{kind:"digest"}>;
type Target = { repo:string; branch:string; at:string };
export type Digest = Target & { sha?:string; failures?:number };
export class RestrictedRead extends Conflict {
  readonly snapshot?: {sha:string;checkedAt:string};
  readonly failure?: SourceReadFailure;
  constructor(sha?:string, failure?:SourceReadFailure) {
    super("GitHub 暂时限制了公开读取，请稍后再试。");
    if (failure) this.failure=failure;
    if (sha) this.snapshot={sha,checkedAt:new Date().toISOString()};
  }
}
type Edition = { sha:string; body:string; summaryStatus?:Awaited<ReturnType<typeof commitBrief>>["status"] };
type CommitWindow = { sha:string; label:string; commits:{sha:string;title:string}[] };
const DAY = 86_400_000;
const owner = (tx:StoreTransaction) => [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId];
const scoped = "organization_id=$1 AND project_id=$2 AND user_id=$3";

// A wall-clock schedule, independent of the server's timezone and of late or retried jobs.
export function nextDigestAt(at:string, now:number) {
  check(validDailyTime(at));
  const offset = 8 * 3_600_000;
  const time = Date.parse(new Date(now+offset).toISOString().slice(0,10)+"T"+at+":00+08:00");
  return time > now ? time : time+DAY;
}

export async function digestEnabled(tx:StoreTransaction, target:Target) {
  const manifest = headManifest(target.repo,target.branch);
  const plugin = await getPlugin(tx,manifest.id);
  return !plugin || plugin.status==="ACTIVE" && plugin.approvedHash===manifestHash(manifest);
}

// Prove an exact branch before fetching its immutable history. Titles are untrusted
// data. Only an isolated text-only planner may summarize them.
export async function readDigest(target:Target, previous?:string, read:PluginFetch=fetch, now?:number):Promise<CommitWindow> {
  const {repo,branch} = target;
  check(validRepository(repo) && validBranch(branch));
  const {trial} = await probeBranch(repo,branch,read);
  if (trial.githubRestricted) throw new RestrictedRead(undefined,trial.failure);
  const sha = trial.ok && validSha(String(trial.sample[0]?.sha));
  check(sha,trial.reason || "没有读到分支记录。");
  if (previous===sha) return {sha,label:"分支与上次相同，没有新提交。",commits:[]};
  const url = new URL("https://api.github.com/repos/"+repo+"/commits");
  url.searchParams.set("sha",sha);
  url.searchParams.set("per_page","100");
  const incomplete = "没有读到完整的 GitHub 提交记录，请稍后再试。";
  try {
    const res = await read(url.href,{method:"GET",redirect:"error",headers:{accept:"application/json"},signal:AbortSignal.timeout(10_000)});
    if (res.status===403 || res.status===429) {
      await res.body?.cancel().catch(()=>{});
      throw new RestrictedRead(sha,readFailure(res));
    }
    check(res.status===200,incomplete);
    const raw = await res.text();
    check(raw.length<=2_000_000,incomplete);
    const rows:unknown = JSON.parse(raw);
    check(Array.isArray(rows) && rows.length>0 && rows.length<=100 && rows[0]?.sha===sha,incomplete);
    // The head can move while the Git advertisement is in flight. Anchoring
    // the window before that request could discard a just-arrived commit
    // while still marking its SHA as delivered.
    const end=now ?? Date.now();
    const seen = new Set<string>(), commits:CommitWindow["commits"] = [];
    let found = false;
    for (const row of rows) {
      const id = row?.sha, message = row?.commit?.message, date = row?.commit?.committer?.date;
      check(typeof id==="string" && validSha(id) && !seen.has(id) && typeof message==="string" &&
        typeof date==="string" && Number.isFinite(Date.parse(date)),incomplete);
      if (id===previous) { found=true; break; }
      seen.add(id);
      if (!previous && (Date.parse(date)<end-DAY || Date.parse(date)>end)) continue;
      const subject = message.split(/[\r\n]/,1)[0]!.replace(/[\p{Cc}\p{Cf}]/gu,"").trim() || "无标题";
      const chars = [...redactSecrets(subject)];
      commits.push({sha:id,title:chars.slice(0,110).join("")+(chars.length>110 ? "…" : "")});
    }
    const partial = previous ? !found : rows.length===100 || !!res.headers?.get("link")?.includes('rel="next"');
    const period = previous ? partial ? "未找到上次提交，仅列出最近记录" : "自上次简报以来"
      : partial ? "最近 24 小时（仅检查最新 100 条）" : "最近 24 小时";
    const label = !previous && partial && commits.length===100 ? "最近 24 小时 · 仅概括最新 100 条提交"
      : commits.length ? period+" · "+commits.length+" 条提交"
      : period+(partial ? "，已读记录中没有匹配项。" : "没有新提交。");
    return {sha,label,commits};
  } catch (error) {
    if (error instanceof Conflict) throw error;
    throw new Conflict(incomplete);
  }
}

// Never delay or lose delivery when a model is unavailable, out of budget
// or unable to cite a supplied title. The underlying edition remains usable.
export async function prepareDigest(database:MonitorDatabase, user:StoreScope, origin:string|undefined, key:string,
    target:Target, previous?:string, read?:PluginFetch) {
  const {sha,label,commits}=await readDigest(target,previous,read);
  if (!commits.length) return {sha,body:label};
  const brief=origin ? await commitBrief(database,user,origin,key,commits.map(c=>c.title)).catch(()=>undefined) : undefined;
  const points=brief?.status==="summarized" ? brief.points : undefined;
  const summary=points?.map(p=>p.text).join("\n") ?? (brief?.status==="tools_not_isolated"
    ? "当前模型无法关闭工具，未生成摘要。以下为公开提交标题和编号。" : "未生成摘要，可直接查看提交标题。");
  const selected=[...new Set([...(points ?? []).map(p=>p.source-1),...commits.keys()])].slice(0,8);
  const sources=selected.map(i=>commits[i]!.title+" · "+commits[i]!.sha.slice(0,10));
  return {sha,body:label+"\n"+summary+"\n\n"+sources.join("\n"),summaryStatus:brief?.status ?? "unavailable"};
}

async function digestProposal(tx:StoreTransaction, id:string, declining:boolean) {
  const args=[...owner(tx),JSON.stringify([{kind:"digest",id}])];
  // New replies lock chat → turn. Acquire the parent key before locking the
  // turn, since creating a schedule also needs that key for its foreign keys.
  await tx.query(`SELECT id FROM monitor_chats WHERE ${scoped} AND id IN
    (SELECT chat_id FROM monitor_chat_turns WHERE ${scoped} AND refs @> $4::jsonb) FOR KEY SHARE`,args);
  const row = (await tx.query<{id:string;chat_id:string;message:string;version:number;refs:ChatReference[];fresh:boolean}>(`
    SELECT id,chat_id,message,version,refs,created_at>clock_timestamp()-interval '24 hours' AS fresh FROM monitor_chat_turns
    WHERE ${scoped} AND status='READY' AND superseded_by IS NULL AND forgotten_at IS NULL AND refs @> $4::jsonb
    FOR UPDATE`,args)).rows[0];
  const ref = row?.refs.find((r):r is Proposal=>r.kind==="digest" && r.id===id);
  check(row && ref && (row.fresh || ref.taskId),"简报提议已过期，请重新提出。");
  const target = {repo:ref.title,branch:ref.branch,at:ref.at};
  check(validRepository(target.repo) && validBranch(target.branch) && validDailyTime(target.at));
  if (!ref.taskId && !declining) check(await digestEnabled(tx,target),"这个分支的数据源未启用，请先在监控里核对。");
  return {row,ref,target};
}

async function publish(tx:StoreTransaction, taskId:string, revision:number, digest:Digest, body:string, now:number, first:boolean) {
  const day = new Date(now+8*3_600_000).toISOString().slice(0,10);
  const title = day+" · "+digest.repo+" · "+digest.branch+" 提交简报";
  const key = ["digest",taskId,revision,first ? "initial" : day].join(":");
  const saved = await tx.query(`INSERT INTO monitor_reminders (id,organization_id,project_id,user_id,kind,dedupe_key,task_id,task_revision,title,body)
    VALUES ($1,$2,$3,$4,'RESULT',$5,$6,$7,$8,$9) ON CONFLICT (organization_id,project_id,user_id,dedupe_key) DO NOTHING`,
    [randomUUID(),...owner(tx),key,taskId,revision,title.slice(0,300),body]);
  return !!saved.rowCount;
}

async function save(tx:StoreTransaction, taskId:string, state:WatchState, summary:string) {
  await tx.query(`UPDATE monitor_tasks SET watch_state=$5::jsonb,acceptance='PASSED',summary=$6 WHERE ${scoped} AND id=$4`,
    [...owner(tx),taskId,JSON.stringify(state),summary]);
}

// The planner and the confirmation endpoint must agree on what already exists.
// A branch watch is not a digest. Never resume a paused schedule or change its clock here.
async function currentDigest(tx:StoreTransaction, {repo,branch}:Target) {
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",[JSON.stringify([...owner(tx),repo.toLowerCase(),branch])]);
  return (await tx.query<{id:string;title:string;at:string;parent_chat_id:string;status:string;ok:boolean|null}>(`SELECT id,title,status,
    watch_state->'digest'->>'at' AS at,parent_chat_id,watch_state->>'lastOk'='true' AS ok
    FROM monitor_tasks WHERE ${scoped} AND kind='monitor' AND status IN ('DONE','PAUSED')
    AND lower(watch_state->'digest'->>'repo')=lower($4) AND watch_state->'digest'->>'branch'=$5 FOR UPDATE`,
    [...owner(tx),repo,branch])).rows[0];
}

// Keep one actionable proposal in the latest reply. Take the same locks in
// the same order as confirmDigest. Preserve every message and consumed receipt.
export async function offerDigest(tx:StoreTransaction,chat:string,target:Target) {
  const {repo,branch,at}=target;
  const {rows}=await tx.query<{id:string;refs:ChatReference[]}>(`SELECT id,refs FROM monitor_chat_turns
    WHERE ${scoped} AND chat_id=$4 AND status='READY' AND superseded_by IS NULL AND forgotten_at IS NULL
      AND created_at>clock_timestamp()-interval '24 hours' AND refs @> $5::jsonb
    ORDER BY seq DESC FOR UPDATE`,[...owner(tx),chat,JSON.stringify([{kind:"digest",branch,at}])]);
  const active=await currentDigest(tx,target);
  if (active) return {active};
  if (!await digestEnabled(tx,target)) return {};
  let proposal:Proposal|undefined;
  for (const row of rows) {
    const keep=row.refs.filter(ref=>{
      if (ref.kind!=="digest" || ref.taskId || ref.branch!==branch || ref.at!==at ||
          ref.title.toLowerCase()!==repo.toLowerCase()) return true;
      proposal ??= ref;
      return false;
    });
    if (keep.length!==row.refs.length) await tx.query(
      `UPDATE monitor_chat_turns SET refs=$5::jsonb,version=version+1 WHERE ${scoped} AND id=$4`,
      [...owner(tx),row.id,JSON.stringify(keep)]);
  }
  proposal ??= {kind:"digest",id:randomUUID(),title:repo,branch,at};
  return {proposal};
}

// A blocked history read may still have verified the exact branch. If even
// that read was blocked, only use this member’s recent, matching watch.
async function alternative(tx:StoreTransaction, target:Target, blocked:RestrictedRead):Promise<NonNullable<Proposal["limited"]>> {
  if (blocked.snapshot) return {first:"snapshot",...blocked.snapshot};
  const matches=[...(await pairs(tx,{repo:target.repo})).values()].map(p=>p.view)
    .filter(v=>v.active && v.ready && !v.resuming && v.branch===target.branch && v.repo.toLowerCase()===target.repo.toLowerCase());
  const view=matches.length===1 ? matches[0] : undefined;
  if (view?.sha && view.checkedAt && view.checkedAt.getTime()>Date.now()-DAY)
    return {first:"snapshot",sha:view.sha,checkedAt:view.checkedAt.toISOString()};
  return {first:"scheduled"};
}

type ReadRequest = {turn:string;version:number;target:Target};
type Prepared = (ReadRequest & {edition:Edition | RestrictedRead}) | {first:DigestDecision};
export type DigestResult = {taskId:string} | {declined:true} | {alternative:DigestAlternative};

// First phase resolves retries without using GitHub or the model. Fetch outside
// the transaction, then bind the result to the exact same proposal under lock.
export async function confirmDigest(tx:StoreTransaction, id:string, prepared?:Prepared):
    Promise<DigestResult | ReadRequest> {
  const declining=!!prepared && "first" in prepared && prepared.first==="decline";
  const {row,ref,target} = await digestProposal(tx,id,declining);
  if (ref.taskId) return {taskId:ref.taskId};
  const persist=()=>tx.query(`UPDATE monitor_chat_turns SET refs=$5::jsonb,version=version+1 WHERE ${scoped} AND id=$4`,
    [...owner(tx),row.id,JSON.stringify(row.refs)]);
  if (declining) {
    if (!ref.declined) {
      check(ref.limited,"简报选项已变化，请刷新后确认。");
      delete ref.limited;
      ref.declined=true;
      await persist();
    }
    return {declined:true};
  }
  const {repo,branch,at}=target;
  if (prepared && "turn" in prepared) check(row.version===prepared.version && row.id===prepared.turn && repo===prepared.target.repo &&
    branch===prepared.target.branch && at===prepared.target.at);
  const existing = await currentDigest(tx,target);
  const now = new Date();
  if (existing) {
    check(existing.at===at && existing.parent_chat_id===row.chat_id,"已有这个分支的每日简报，请在任务中查看原安排。");
    check(existing.status!=="PAUSED","这份简报已暂停，可在任务中继续。");
    ref.taskId=existing.id;
  } else {
    if (!prepared) return {turn:row.id,version:row.version,target};
    let edition:Edition|undefined;
    let snapshot:string|undefined;
    if ("first" in prepared) {
      // The client selects a mode only. Neither an unverified SHA nor a
      // request for a different fallback may be smuggled into a confirmation.
      const source=ref.limited;
      check(source && source.first===prepared.first,"简报选项已变化，请刷新后确认。");
      if (source.first==="snapshot") {
        check(validSha(source.sha) && Date.parse(source.checkedAt)>now.getTime()-DAY,"分支记录已过期，请重新读取。");
        const when=new Date(Date.parse(source.checkedAt)+8*3_600_000).toISOString().slice(0,16).replace("T"," ");
        snapshot=when+"（北京时间）核实的分支提交编号为 "+source.sha.slice(0,10)+"。GitHub 限制了公开读取，暂时无法核对提交内容。";
      }
    } else if (prepared.edition instanceof RestrictedRead) {
      ref.limited=await alternative(tx,target,prepared.edition);
      delete ref.declined;
      await persist();
      return {alternative:ref.limited.first};
    } else edition=prepared.edition;
    const summary="每天 "+at+"（北京时间）发送提交简报"+
      (edition ? "" : snapshot ? "，首期仅有分支记录" : "，等待首次检查");
    const {task,replayed} = await acceptTask(tx,{requestId:"digest:"+ref.id,kind:"monitor",everyMinutes:1440,
      sessionId:row.chat_id,title:branch+" 每日提交简报",message:row.message},null,undefined,
      {run:{digestTurn:row.id,steps:[]},status:"DONE",summary,createdAt:now,updatedAt:now});
    check(!replayed);
    // Only a complete read advances the history cursor. The first scheduled
    // run must still fetch titles even if the head hasn't moved.
    const digest:Digest = {...target,...(edition && {sha:edition.sha})};
    const next = nextDigestAt(at,now.getTime());
    const body=edition?.body ?? snapshot;
    if (body) check(await publish(tx,task.id,1,digest,body,now.getTime(),true));
    await save(tx,task.id,{runs:edition ? 1 : 0,digest,...(edition && {lastRunAt:now.toISOString(),lastOk:true}),
      nextAt:new Date(next).toISOString()},summary);
    await enqueueWatch(tx,{taskId:task.id,revision:1,attempt:1,holderSeq:0},next-now.getTime());
    await appendAudit(tx,{action:"github.digest.start",objectType:"task",objectId:task.id,outcome:"SUCCEEDED",details:{...target,proposal:ref.id,first:"first" in prepared ? prepared.first : "full",summaryStatus:edition?.summaryStatus}});
    ref.taskId=task.id;
  }
  delete ref.limited;
  delete ref.declined;
  await persist();
  return {taskId:ref.taskId};
}

// Called under the same task lock and lease as the watch job. Keep the last
// successful cursor on failure so the next edition can cover the gap.
export async function settleDigest(tx:StoreTransaction, taskId:string, revision:number, state:WatchState,
    result:Edition | {error:string; failure?:SourceReadFailure}, now:number, jobId?:string) {
  const digest = state.digest!;
  let next = nextDigestAt(digest.at,now);
  const ok = "sha" in result && await digestEnabled(tx,digest);
  const failures = ok ? 0 : (digest.failures ?? 0)+1;
  const sent = ok && await publish(tx,taskId,revision,digest,result.body,now,false);
  const summary = ok ? "每天 "+digest.at+"（北京时间）发送提交简报"
    : ("error" in result ? result.error : "数据源已停用。");
  if (!ok && failures<=2) next = Math.min(next,now+failures*15*60_000);
  const failure="error" in result ? result.failure : undefined;
  if (failure?.retryAt) next=Math.max(next,failure.retryAt);
  await save(tx,taskId,{runs:state.runs+1,digest:{...digest,...(sent && {sha:result.sha}),failures},
    lastRunAt:new Date(now).toISOString(),lastOk:ok,lastDetail:summary,nextAt:new Date(next).toISOString()},summary);
  await appendAudit(tx,{action:"github.digest.check",objectType:"task",objectId:taskId,outcome:ok ? "SUCCEEDED" : "FAILED",
    details:{revision,sent,failures,jobId,due:state.nextAt,runs:state.runs+1,summaryStatus:"sha" in result ? result.summaryStatus : undefined,
      ...(failure ? {failureKind:failure.kind,httpStatus:failure.status,retryAt:new Date(next).toISOString()} : {})}});
  return next;
}
