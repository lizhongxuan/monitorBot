import { taskPhaseSql } from "./task-list-reply.ts";
import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { acceptTask, HANDOVER_CHARS, scheduleWatchEnd, commandTask, createGoal, distinctTitles, getTask, HAND_OVER_STARTER, handoverSpec, ITEM_NUMBER, watchingSql, registrationSql, type HandoverTurn } from "../../monitor/tasks.ts";
import { QUOTE_BACKGROUND, tableLines, trimRequest } from "../../monitor/task-handoff.ts";
import { goalTitle } from "../../monitor/ledger/goals.ts";
import { withRowPolicy, effectiveSelection, groupedSelection, selectionForTask, ungroupedSelection } from "../../monitor/managed-bots/selection-input.ts";
import { handoverPieces, recordSources, taskSources, withHanded, type SourceInput } from "../../monitor/provenance.ts";
import { FOLLOW_PROTOCOL, fixChildren, type SplitItem } from "../../monitor/dispatch-keys.ts";
import { checkedPaths, type FileCheck } from "../../monitor/task-files.ts";
import { independentInput, sameFile, selectedFiles, type DeliveredFile } from "../../monitor/task-inputs.ts";
import { verifiedFiles } from "../../monitor/verified-files-sql.ts";
import { githubWatches } from "../../monitor/github-watch.ts";
import { invalidPlanSql, INVALID_PLAN_NOTICE } from "./planner-output.ts";
import { offerDigest } from "../../monitor/github-digest.ts";
import { branchLabel, HEAD_OBJECT, headManifest, headScope, quotesRepository } from "../../monitor/github-head.ts";
import { requestInstall } from "../../monitor/setting-asks.ts";
import { prepareRequest } from "../../monitor/request-analysis.ts";
import type { StoreTransaction } from "../../monitor/store/types.ts";
import type { Actor } from "../../monitor/domain.ts";
import type { ChatReference, MessageQuote } from "../../../web/monitor/src/chat-contract.ts";
import { registerDemand } from "./requests.ts";
import { redactSecrets, requestDigest, requireRoles, SECRET } from "./shared.ts";
import { taskCards } from "../../monitor/ledger/task-cards.ts";
import { bindWork, monitorContext, type WorkItem } from "./turn-decision.ts";
import { type ReuseWatch, explicitUntil, linkHandOver, untilLabel } from "../../monitor/follow-links.ts";
import { forgottenTurns } from "../../monitor/memory/owner-memory.ts";

export interface Candidate {
  id:string; revision:number; title:string; receipt:string; status:string; summary:string; spec:string;
  linked?:boolean;
  /** R2-test F7: a check still re-running though DONE (concurrent-messages.ts activeTargets); the planner sees WATCHING. */
  watching?:boolean|null;
  dailyAt?:string|null;
  scheduleVersion?:string|null;
  minutes?:number|null;
  confirmation?:string;
  questionVersion?:string;
  hasCards?:boolean;
  existingAccessOnly?:boolean;
  cards?:ReturnType<typeof taskCards>;
}

export async function withQuestions(tx:StoreTransaction, tasks:Candidate[]) {
  for (const task of tasks) {
    if (task.status!=="NEEDS_CONFIRM" && !task.hasCards) continue;
    const current=await getTask(tx,task.id);
    const card=current?.confirmation;
    if (!card || card.revision!==task.revision) continue;
    task.confirmation=card.id;
    task.cards=taskCards(current);
    const first=task.cards[0];
    if (first?.kind==="question" || first?.kind==="native") task.questionVersion=first.version;
  }
  return tasks;
}

// Dates must be copied from the request. Reject calendar rollovers and missing endpoints.
function localTime(value:string) {
  if (!/^\d{4}-\d\d-\d\d(?:[ T]\d\d:\d\d)?$/.test(value)) return;
  const local=value.length===10 ? value+"T00:00" : value.replace(" ","T");
  const ms=Date.parse(local+":00+08:00");
  if (Number.isFinite(ms) && new Date(ms+8*3600000).toISOString().startsWith(local))
    return new Date(ms).toISOString();
}

// The model chooses a delivery, never the old text. Reuse only a single user-authored
// requirement that independently reproduces its frozen check. No briefs, grants, or files.
async function repeatSelection(tx:StoreTransaction, chat:string, file:DeliveredFile) {
  if (file.status!=="DONE" || file.revision!==file.current) return;
  const sources=(await taskSources(tx,file.taskId,file.revision)).filter(s=>s.role==="requirement" && s.speaker==="user");
  const source=sources[0];
  if (sources.length!==1 || !source || source.superseded || source.kind!=="chat_turn") return;
  if ((await forgottenTurns(tx,chat)).includes(source.id)) return;
  const frozen=await tx.query<{checks:unknown[];message:string}>(`SELECT a.checks,h.message FROM monitor_task_acceptance_criteria a
    JOIN monitor_task_revisions r ON r.task_id=a.task_id AND r.revision=a.task_revision
    JOIN monitor_chat_turns h ON h.organization_id=a.organization_id AND h.project_id=a.project_id AND h.user_id=a.user_id
      AND h.chat_id=$7 AND h.id::text=$8 AND h.forgotten_at IS NULL
    WHERE a.organization_id=$1 AND a.project_id=$2 AND a.user_id=$3 AND a.task_id=$4 AND a.task_revision=$5
    AND r.result_id=$6 AND r.file_inputs='[]'::jsonb`,
    [tx.scope.organizationId,tx.scope.projectId,tx.scope.userId,file.taskId,file.revision,file.deliveryId,chat,source.id]);
  const row=frozen.rows[0];
  if (!row || row.message.normalize("NFC").trim()!==source.body) return;
  // Source records trim whitespace. Recover trailing spreadsheet cells from the bound turn.
  const text=trimRequest(row.message).replace(HAND_OVER_STARTER,"");
  const check=selectionForTask(text);
  if (!check || !("rows" in check) || basename(check.path)!==file.name) return;
  if (!row.checks.some(c=>requestDigest(c)===requestDigest(check))) return;
  return {source:{kind:source.kind,id:source.id,version:source.version,speaker:source.speaker,role:source.role,body:source.body},text};
}

// The model chooses the table. Verify that its selected turn belongs to the same
// history snapshot and that the key was supplied by the owner, never by a cell.
type GroupingResult = undefined | false | {unsupported:string[]} | {text:string;pieces:SourceInput[]};
async function resolveGrouping(tx:StoreTransaction, chat:string, item:Extract<WorkItem,{kind:"task"}>, said:string, id:string,
    turns:HandoverTurn[], snapshot:string[]|undefined, clarifying:boolean):Promise<GroupingResult> {
  if (item.rowPolicy) {
    // The model may bind a new paste to an earlier owner's policy. Only
    // the rule line crosses that boundary, never rows or an assistant reply.
    let request=said;
    const pieces:SourceInput[]=[];
    if (item.policyTurn!==undefined) {
      const offset=item.policyTurn-1;
      const origin=snapshot?.[offset], source=turns[offset];
      if (!origin || !source || source.id!==origin || source.said===FORGOTTEN_TURN) return false;
      const rule=source.said.split("\n",1)[0]?.trim();
      if (!rule || SECRET.test(rule) || tableLines(rule).length) return false;
      request=rule+" "+said;
      pieces.push({kind:"chat_turn",id:origin,speaker:"user",role:"requirement",body:rule});
    }
    const text=withRowPolicy(request,item.rowPolicy);
    if (!text) return false;
    pieces.push({kind:"chat_turn",id,speaker:"user",role:"requirement",body:said});
    return {text,pieces};
  }
  const last=turns.at(-1);
  const current=ungroupedSelection(said);
  const prior=clarifying && last?.id && !selectionForTask(said) ? ungroupedSelection(trimRequest(last.said).replace(HAND_OVER_STARTER,"")) : undefined;
  const pending=current ?? prior;
  if (!pending) return item.groupBy ? false : undefined;
  const keys=item.groupBy;
  if (!keys) return false;
  const pieces:SourceInput[]=[];
  const add=(turnId:string,body:string)=>pieces.push({kind:"chat_turn",id:turnId,speaker:"user",role:"requirement",body});
  const answering=!current && !!prior;
  if (item.groupTurn && (answering || !pending.rows.length)) return false;
  if (answering) {
    const unsupported=keys.filter(key=>!said.includes(key));
    if (unsupported.length) return {unsupported};
    if (pending.rows.length && item.tableTurn && snapshot?.[item.tableTurn-1]!==last!.id) return false;
    add(last!.id!,last!.said);
  }
  let rows=pending.rows;
  if (!rows.length) {
    const origin=item.tableTurn && snapshot?.[item.tableTurn-1];
    const table=turns.find(t=>t.id===origin);
    if (!origin || !table || !table.handed?.length || table.said===FORGOTTEN_TURN) return false;
    const source=trimRequest(table.said).replace(HAND_OVER_STARTER,"");
    const previous=effectiveSelection(source)?.simple;
    const partial=ungroupedSelection(source);
    rows=previous ? [previous.header,...previous.lines] : partial?.rows ?? [];
    if (!rows.length) return false;
    if (!answering) {
      // Recreate the prior check from the owner's pasted data. A later correction,
      // another task, a forgotten clarification or a stale version cannot supply a key.
      const original=previous ? source : partial && groupedSelection(partial,keys,rows);
      const check=original && selectionForTask(original);
      if (!check || !("rows" in check) || (previous && previous.terms.group!==keys.join("、"))) return false;
      const {organizationId,projectId,userId}=tx.scope;
      const matches=await tx.query<{task_id:string;revision:number;checks:unknown[]}>(`SELECT a.task_id,t.revision,a.checks
        FROM monitor_task_sources s JOIN monitor_tasks t ON t.id=s.task_id AND s.revision=t.revision
          AND t.organization_id=s.organization_id AND t.project_id=s.project_id AND t.user_id=s.user_id
        JOIN monitor_task_acceptance_criteria a ON a.task_id=t.id AND a.task_revision=t.revision
          AND a.organization_id=t.organization_id AND a.project_id=t.project_id AND a.user_id=t.user_id
        WHERE s.organization_id=$1 AND s.project_id=$2 AND s.user_id=$3 AND t.parent_chat_id=$4
          AND s.source_kind='chat_turn' AND s.source_id=$5 AND s.speaker='user' AND s.role='requirement'
          AND t.status='DONE' AND t.acceptance='PASSED' ORDER BY t.created_at DESC`,[organizationId,projectId,userId,chat,origin]);
      const matched=matches.rows.find(m=>m.checks.some(c=>requestDigest(c)===requestDigest(check)));
      if (!matched) return false;
      if (!previous) {
        const sources=await taskSources(tx,matched.task_id,matched.revision);
        const answer=sources.find(s=>s.kind==="chat_turn" && s.speaker==="user" && s.role==="requirement"
          && !s.superseded && s.id!==origin && keys.every(key=>s.body.includes(key))
          && turns.some(t=>t.id===s.id && t.said!==FORGOTTEN_TURN && t.said.normalize("NFC").trim()===s.body));
        if (!answer) return false;
        add(answer.id,answer.body);
      }
    }
    // Preserve only the owner's grouping excerpt and the table, never the old policy or output path.
    const group=(!answering && previous) ? source.slice(0,source.indexOf(previous.terms.group)+previous.terms.group.length)+"\n" : "";
    pieces.unshift({kind:"chat_turn",id:origin,speaker:"user",role:"requirement",body:group+rows.join("\n")});
  } else if (!answering) {
    // A separate instruction for a new paste must be an unassigned owner turn.
    // Neither an earlier table (including its cells) nor a completed task is evidence.
    const origin=item.groupTurn && snapshot?.[item.groupTurn-1];
    const instruction=turns.find(t=>t.id===origin);
    if (!origin || !instruction || instruction.handed?.length || instruction.said===FORGOTTEN_TURN
        || tableLines(instruction.said).length || SECRET.test(instruction.said)
        || !keys.every(key=>instruction.said.includes(key))) return false;
    add(origin,instruction.said);
  }
  const text=groupedSelection(pending,keys,rows);
  if (!text) return false;
  add(id,said);
  return {text,pieces};
}

export async function planWork(tx:StoreTransaction, actor:Actor, row:{id:string;chat_id:string;message:string;reply_to:MessageQuote|null;
    routing:{watches?:Awaited<ReturnType<typeof githubWatches>>;candidates:Pick<Candidate,"id"|"revision">[];files?:DeliveredFile[];viewedFile?:MessageQuote;tableTurns?:string[];usedTurns?:string[];needsGroup?:true|string[]}},
    items:WorkItem[], botId:string, track?:ReuseWatch) {
  const {messages:history,turnIds}=await recentConversation(tx,row.chat_id,row.id);
  const selected=items.flatMap(item=>item.kind==="task" ? item.contextTurns ?? [] : []);
  if (selected.some(n=>!turnIds[n-1] || row.routing.tableTurns?.[n-1]!==turnIds[n-1] || history[n-1]?.said===FORGOTTEN_TURN)) return;
  const last=history.at(-1);
  const only = items.length===1 ? items[0] : undefined;
  const prior = only?.kind==="monitor" && only.githubRepo && only.prior && quotesRepository(only.prior,only.githubRepo) ? only.prior : undefined;
  const previous = prior
    ? history.findLast(t=>t.said.includes(prior))?.said ??
      (await unfinishedMonitors(tx,row.chat_id)).flatMap(t=>t.要求).find(text=>text===prior)
    : last?.clarifying && items.length===1 ? last.said : undefined;
  if (!bindWork(items,row.message,previous)) return;
  const deadlines=new Map<number,{at:Date;quote:string;label:string}>();
  if (items.some(item=>item.kind==="watch" && item.until)) {
    const {organizationId,projectId,userId}=tx.scope;
    const said=(await tx.query<{created_at:Date}>(`SELECT created_at FROM monitor_chat_turns
      WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND chat_id=$4 AND id=$5`,
      [organizationId,projectId,userId,row.chat_id,row.id])).rows[0]?.created_at;
    if (!said) return;
    for (const [index,item] of items.entries()) {
      if (item.kind!=="watch" || !item.until) continue;
      const deadline=explicitUntil(row.message,item.until,said);
      if (!deadline || deadline.at.getTime()<=Date.now()) return;
      deadlines.set(index,{...deadline,label:untilLabel(deadline.at,said)});
    }
  }
  const monitors=items.filter(i=>i.kind==="monitor");
  if (monitors.length && !requireRoles(actor,"operator","admin"))
    return {answer:"当前账号没有登记监控需求的权限，未执行本次请求。",refs:[],ids:[]};
  const proposals=new Map<typeof monitors[number],NonNullable<typeof row.routing.watches>[number]>();
  const dailyTargets=new Set<string>();
  const matching=new Map<typeof monitors[number],Awaited<ReturnType<typeof githubWatches>>>();
  for (const m of monitors) {
    if (m.githubDailyAt && m.githubRepo) {
      const key=JSON.stringify([m.githubRepo.toLowerCase(),m.githubBranch]);
      if (dailyTargets.has(key)) return;
      dailyTargets.add(key);
    }
    if (m.githubWatch) {
      const selected=row.routing.watches?.[m.githubWatch-1];
      if (!selected || selected.repo!==m.githubRepo || [...proposals.values()].some(w=>w.id===selected.id)) return;
      const current=(await githubWatches(tx,m.githubRepo)).find(w=>w.id===selected.id);
      if (!current || current.revision!==selected.revision) return;
      proposals.set(m,current);
    }
    // Re-plan if a target was dropped. A branch change must not silently
    // become a second registration for a repository already in use.
    if (m.githubRepo && !m.githubWatch && !m.githubDailyAt) {
      const watches=await githubWatches(tx,m.githubRepo);
      const matches=watches.filter(w=>w.branch===(m.githubBranch ?? null));
      if (!m.githubNew && watches.length && !matches.length) return;
      matching.set(m,matches);
    }
    const context=monitorContext(m,previous);
    const description=(context ? context+"\n" : "")+(items.length===1 ? row.message : m.quote);
    if (description.length>20_000 || SECRET.test(description)) return;
    if (m.from || m.to) {
      const from=localTime(m.from ?? ""), to=localTime(m.to ?? "");
      if (!from || !to || from>=to) return;
    }
  }
  // Bind every amendment before accepting any sibling. The model can point
  // only at a numbered candidate, and each revision receives its own excerpt.
  const updates=items.filter(i=>i.kind==="update");
  const targets=new Map<number,Pick<Candidate,"id"|"revision"|"title">>();
  const s=tx.scope;
  const edits=items.filter(i=>i.kind==="edit");
  const fileNumbers=items.flatMap(i=>i.kind==="edit" ? [i.source] : i.kind==="task" ? i.repeatOf ? [i.repeatOf] : i.inputs ?? [] : []);
  const files=await selectedFiles(tx,row.chat_id,row.routing.files,fileNumbers,row.reply_to?.file ?? row.routing.viewedFile?.file);
  if (!files) return;
  const repeat=items.find(i=>i.kind==="task" && i.repeatOf);
  const repeated=repeat?.kind==="task" && repeat.repeatOf && items.length===1 && !repeat.inputs
    ? await repeatSelection(tx,row.chat_id,files.get(repeat.repeatOf)!) : undefined;
  if (repeat && !repeated) return;
  if (row.reply_to?.file && items.some(i=>i.kind==="edit" || i.kind==="task") &&
      ![...files.values()].some(file=>sameFile(file,row.reply_to?.file))) return;
  const changed=new Set<string>();
  for (const item of edits) {
    const file=files.get(item.source)!;
    if (changed.has(file.taskId) || (row.reply_to?.file && !sameFile(file,row.reply_to.file))) return;
    changed.add(file.taskId);
    const task=await tx.query(`SELECT 1 FROM monitor_tasks WHERE organization_id=$1 AND project_id=$2 AND user_id=$3
      AND id=$4 AND revision=$5 AND (parent_chat_id=$6 OR (chat_id=$6 AND owner_kind='sub')) AND kind='task'
      AND status IN ('DONE','FAILED') AND native_run->>'mainTurn' IS NULL FOR UPDATE`,
      [s.organizationId,s.projectId,s.userId,file.taskId,file.current,row.chat_id]);
    if (!task.rowCount) return;
  }
  for (const item of updates) {
    const target=row.routing.candidates[item.target-1];
    if (!target || changed.has(target.id)) return;
    const task=(await tx.query<{title:string}>(`SELECT title FROM monitor_tasks
      WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4 AND revision=$5
        AND (parent_chat_id=$6 OR (chat_id=$6 AND owner_kind='sub')) AND native_run->>'mainTurn' IS NULL
        AND status IN ('QUEUED','RUNNING','CHECKING','NEEDS_CONFIRM') FOR UPDATE`,
      [s.organizationId,s.projectId,s.userId,target.id,target.revision,row.chat_id])).rows[0];
    if (!task) return;
    targets.set(item.target,{...target,title:task.title});
  }
  const key="follow:"+row.id;
  const refs:ChatReference[]=[], lines:string[]=[], ids:string[]=[];
  const tasks=items.length-monitors.length-updates.length-edits.length;
  // R2e item 4 (r17b): "交办：" opened the owner's line, so the row rule there never read and the task ran without its
  // row check. The requirement drops the starter, and an item of a list its number (r19f: the planner copies
  // "1) 按客户分组…"), as splitDelegation does; the recorded source keeps the words as said.
  const words=items.map(item=>items.length===1 && !track ? row.message : item.quote);
  const saids=words.map(w=>{
    const text=trimRequest(w);
    return (items.length>1 ? text.replace(ITEM_NUMBER,"") : text).replace(HAND_OVER_STARTER,"") || w;
  });
  const turns=await withHanded(tx,await sourceTurns(tx,row.chat_id,row.id,turnIds));
  if (turns.length!==turnIds.length || turns.some((t,i)=>t.id!==turnIds[i])) return;
  // An unresolved request is visible for disambiguation. Only pass it to a
  // sub-Bot when selected, or when it is still in the ordinary recent window.
  const defaults=history.flatMap((_,i)=>i>=history.length-6 ? [i+1] : []);
  for (const item of items) if (item.kind==="task" && item.contextTurns?.length) {
    const required=item.contextTurns.map(n=>history[n-1]!);
    if (required.some(h=>h.pendingQuestion) && required.reduce((n,h)=>n+h.said.length+(h.answer?.length ?? 0)+20,0)>HANDOVER_CHARS) return;
  }
  // Resolve all keys before creating a goal, command, task or job.
  const selections=await Promise.all(items.map((item,i)=>item.kind==="task" && !item.repeatOf
    ? resolveGrouping(tx,row.chat_id,item,saids[i]!,row.id,turns,row.routing.tableTurns,!!previous) : undefined));
  const rejected=selections.find(v=>v===false || (v && "unsupported" in v));
  if (rejected!==undefined) {
    row.routing.needsGroup=rejected && "unsupported" in rejected ? rejected.unsupported : true;
    return;
  }
  // R3 P2-4 (r19g S7): the goal was named by the message's first 120 characters (a table in it) and both items by the
  // same first clause. Items get names of their own (as splitDelegation's do) and the goal is named by them.
  // The planner names the outcome using the conversation. A legacy proposal
  // without a title can only display an excerpt, never a guessed objective.
  const titles=distinctTitles(items.map((item,i)=>item.kind==="task" && item.title ? item.title : saids[i]!));
  const goal=tasks>1 ? await createGoal(tx,{requestId:key,chatId:row.chat_id,
    title:goalTitle(items.flatMap((item,i)=>item.kind==="task" || item.kind==="watch" ? [titles[i]!] : []))}) : undefined;
  // R3 P2-4: with more than one item, each receipt line says which item it is.
  const no=(i:number)=>items.length>1 ? `${i+1}. ` : "";
  // P0-13: a split keeps the follow:<turn id>:<i> keys (fixed length, never cut) and fixes which key is which item,
  // so a retry reuses them and the reconciliation links every item back to this turn (monitor_dispatch_children).
  const childKeys=items.length===1 ? [key] : await fixChildren(tx,key,items.map(i=>{
    // Display copy is not part of the action or its idempotency key.
    if (i.kind==="monitor") {
      const {reply:_,...payload}=i;
      return {kind:SPLIT_KIND[i.kind],payload};
    }
    return {kind:SPLIT_KIND[i.kind],payload:i};
  }),FOLLOW_PROTOCOL);
  // R3 P1-3: the same rows in the same order, so a turn that already became a task is named in the brief, not quoted.
  const brief=history.map((h,i)=>turns[i]?.handed ? {...h,handed:turns[i]!.handed} : h);
  // P0-01: a change of an existing task (release's update / edit items) records this turn as the owner's requirement.
  const changedBy=async (taskId:string,revision:number,said:string)=>recordSources(tx,taskId,revision,
    [{kind:"chat_turn",id:row.id,speaker:"user",role:"requirement",body:said}]);
  for (const [i,item] of items.entries()) {
    const requestId=childKeys[i]!;
    const said=saids[i]!;
    if (item.kind==="edit") {
      const file=files.get(item.source)!;
      const result=await commandTask(tx,file.taskId,{requestId,kind:"revise",expectedRevision:file.current,message:words[i]!},
        {sourceChat:row.chat_id,baseFile:file});
      await changedBy(file.taskId,result.command.expectedRevision+1,words[i]!);
      ids.push(file.taskId);
      lines.push(no(i)+`我会在原任务里修改 ${file.name}，以第 ${file.revision} 版为基础，保留原文件。`);
    } else if (item.kind==="update") {
      const target=targets.get(item.target)!;
      const result=await commandTask(tx,target.id,{requestId,kind:"revise",expectedRevision:target.revision,message:words[i]!},{sourceChat:row.chat_id});
      await changedBy(target.id,result.command.expectedRevision+1,words[i]!);
      ids.push(target.id);
      lines.push(no(i)+"已更新「"+target.title+"」的要求。");
    } else if (item.kind==="monitor") {
      const context=monitorContext(item,previous);
      const description=context ? context+"\n"+words[i]! : words[i]!;
      const title=item.reply?.label ?? (description.length<=100 ? description.replace(/\s+/g," ") : item.object.slice(0,100));
      if (item.githubDailyAt && item.githubRepo && item.githubBranch) {
        const target={repo:item.githubRepo,branch:item.githubBranch,at:item.githubDailyAt};
        const name=target.repo+" · "+branchLabel(target.branch);
        const {active,proposal}=await offerDigest(tx,row.chat_id,target);
        if (active) {
          const sameChat=active.parent_chat_id===row.chat_id;
          lines.push(no(i)+name+(active.status==="PAUSED" ? "的简报已暂停，可在监控中恢复。" :
            "已安排每天 "+active.at+"（北京时间）发简报到"+(sameChat?"这里。":"原会话。")+
            (active.ok===null ? "等待首次完整检查。" : active.ok ? "" : "上次读取未成功。"))+(active.at!==target.at ? "原时间未改动。" : ""));
        } else if (!proposal) {
          lines.push(no(i)+name+"的数据源未启用，请先在监控里核对。简报尚未开启。");
        } else {
          refs.push(proposal);
          lines.push(no(i)+name+"每天 "+target.at+"（北京时间）发简报到这里，没有新提交也会告知。首期查看最近 24 小时。模型无法安全生成摘要时，只列公开提交标题和编号。");
        }
        continue;
      }
      const watch=proposals.get(item);
      if (watch) {
        const branch=item.githubBranch ?? null;
        if (!watch.active || !watch.ready) {
          lines.push(no(i)+watch.repo+" 的监控当前不能切换分支。请先在监控页核对状态。");
        } else if (watch.branch===branch) {
          lines.push(no(i)+watch.repo+" 已在监控"+branchLabel(branch)+"。");
        } else {
          refs.push({kind:"branch",id:watch.id,title:watch.repo,revision:watch.revision,branch});
          lines.push(no(i)+watch.repo+" · "+branchLabel(watch.branch)+" → "+branchLabel(branch)+"。确认后先匿名核对分支，首次检查不提醒，之后仍按原间隔在应用内提醒。");
        }
        continue;
      }
      // Resolve the live binding first. A branch switch can leave the original
      // demand pointing at the previous branch. Never register or restart it again.
      if (item.githubRepo) {
        const matches=matching.get(item) ?? [];
        if (matches.length) {
          const live=matches.find(w=>w.active && w.ready);
          const name=item.githubRepo+" · "+branchLabel(item.githubBranch);
          lines.push(no(i)+name+(live ?
            "已在监控，每 "+(live.seconds%60===0 ? live.seconds/60+" 分钟" : live.seconds+" 秒")+"检查一次，有新提交就在应用内提醒。"+
            (live.overdue || live.failedAt ? "最近检查异常，请查看监控记录。" : !live.checkedAt ? "等待首次检查。" : "") :
            matches.some(w=>w.paused) ? "的监控已暂停，可在监控列表恢复。" : "已有监控，请在监控列表核对启用状态。"));
          continue;
        }
      }
      const source = item.githubRepo ? headManifest(item.githubRepo,item.githubBranch) : undefined;
      const scope = item.githubRepo ? headScope(item.githubRepo,item.githubBranch) : undefined;
      // A follow-up addresses the same member's exact source. Neither a generic
      // task nor a similarly named repository is evidence of a running monitor.
      if (source) await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [s.userId+":"+source.id]);
      const existing = scope && (await tx.query<{id:string;title:string;task_id:string|null}>(`
        SELECT r.id,r.title,r.task_id FROM monitor_requests r
        WHERE r.organization_id=$1 AND r.project_id=$2 AND r.submitted_by=$3 AND r.source='chat'
          AND ((r.object_type=$4 AND r.scope=$5::jsonb) OR (r.scope='{}'::jsonb AND EXISTS (
            SELECT 1 FROM monitor_setting_asks a JOIN gaps g
              ON g.organization_id=a.organization_id AND g.project_id=a.project_id AND g.id=a.gap_id
            WHERE a.organization_id=$1 AND a.project_id=$2 AND a.user_id=$3 AND a.kind='plugin.install'
              AND a.object_key=$6 AND a.status='OPEN' AND r.id=ANY(g.related_request_ids))))
        ORDER BY r.created_at LIMIT 1`,
        [s.organizationId,s.projectId,s.userId,HEAD_OBJECT,scope,scope.plugin])).rows[0];
      const saved=existing ?? await registerDemand(tx,actor,{requestId,title,description,
        objectType:source ? HEAD_OBJECT : item.object,scope:scope ?? item.scope ?? {},
        timeWindow:item.from && item.to ? {from:localTime(item.from)!,to:localTime(item.to)!} : {}},"chat");
      if (!saved) throw new Error("REQUEST_NOT_REGISTERED");
      const id=String(saved.id);
      const plan=await prepareRequest(tx,id);
      if (plan.status==="FAILED") throw new Error(plan.reason);
      // The reviewed copy is conditional. Reusing an existing configuration
      // cannot substantiate a new draft, nor can a proposal start a schedule.
      const reply = plan.status==="GAPS" ? item.reply?.blocked :
        plan.newRule || plan.newCollector ? item.reply?.draft : undefined;
      const statusOnly = !source && !reply && only && !track;
      refs.push({kind:"request",id,title:String(saved.title),...(statusOnly && {statusOnly:true as const})});
      // Registration is the completed operation. The monitor itself still
      // requires the existing data-source and approval checks before activation.
      const at=new Date();
      if (existing?.task_id) ids.push(existing.task_id);
      else {
        const {task}=await acceptTask(tx,{requestId,sessionId:row.chat_id,title:"登记监控需求 · "+title,message:description},null,undefined,
          {run:{mainTurn:row.id,monitorRequestId:id,steps:[{at:at.getTime(),label:"登记监控需求",result:"成功"}]},
            status:"DONE",summary:"需求已登记，监控尚未启用",createdAt:at,updatedAt:at});
        ids.push(task.id);
        if (source) await tx.query("UPDATE monitor_requests SET task_id=$5 WHERE organization_id=$1 AND project_id=$2 AND submitted_by=$3 AND id=$4",
          [s.organizationId,s.projectId,s.userId,id,task.id]);
      }
      if (plan.status==="GAPS") {
        if (source && plan.gapIds[0]) {
          const install = await requestInstall(tx,source,{words:description,gapId:plan.gapIds[0],gapTitle:item.githubRepo+" "+branchLabel(item.githubBranch)+"提交监控"});
          lines.push(no(i)+plan.reason+(install.kind==="card" ? "请确认只读接入。试读通过后还需审核启用，当前未监控。" :
            install.kind==="refused" ? install.reason : install.notice));
        } else lines.push(no(i)+(reply ?? plan.receipt));
      } else if (source && plan.rule?.status==="ACTIVE" && plan.rule.runningVersion &&
          plan.collector.status==="ACTIVE" && plan.collector.runningVersion) {
        lines.push(no(i)+item.githubRepo+" "+branchLabel(item.githubBranch)+"的提交监控已启用，采集器和提醒规则都在运行。");
      } else if (source && (plan.rule?.status==="PAUSED" || plan.collector.status==="PAUSED")) {
        lines.push(no(i)+item.githubRepo+" 的提交监控已暂停。请在监控列表确认是否恢复。");
      } else if (plan.newRule || plan.newCollector) {
        lines.push(no(i)+(reply ?? "监控草稿待审核，尚未启用。"));
      } else lines.push(no(i)+"已有相关监控配置，当前状态可在详情中查看。");
    } else {
      const sources=item.kind==="task" ? item.inputs?.map(n=>files.get(n)!) ?? [] : [];
      const background=row.reply_to && !row.reply_to.file ? QUOTE_BACKGROUND+JSON.stringify(row.reply_to) : "";
      const resolved=selections[i];
      const selection=resolved && "text" in resolved ? resolved : undefined;
      const selectedTurns=(item.kind==="task" ? item.contextTurns : undefined) ?? defaults;
      const sourcesForTask=selectedTurns.map(n=>turns[n-1]!);
      const context=selectedTurns.map(n=>brief[n-1]!);
      const message=selection?.text ?? repeated?.text ?? handoverSpec(said,context,"主助手")+background;
      if (SECRET.test(message)) throw new Error("PRIVATE_CONTEXT");
      const {task,replayed}=await acceptTask(tx,{requestId,title:titles[i]!,message,sessionId:row.chat_id,
        ...(item.kind==="watch" ? {kind:"monitor",everyMinutes:item.minutes} : {})},botId,goal,undefined,sources.map(independentInput));
      const deadline=deadlines.get(i);
      if (!replayed && deadline) await scheduleWatchEnd(tx,task.id,deadline);
      // P0-01: this item's own words are the owner's requirement; the earlier turns are context; a quoted message is a
      // snapshot the client sent (never evidence). Another item's words are not this task's.
      if (!replayed && selection) await recordSources(tx,task.id,1,selection.pieces);
      else if (!replayed && repeated) await recordSources(tx,task.id,1,[repeated.source,
        {kind:"chat_turn",id:row.id,speaker:"user",role:"context",body:words[i]!}]);
      else if (!replayed) await recordSources(tx,task.id,1,[...handoverPieces(row.id,words[i]!,sourcesForTask),
        ...(row.reply_to ? [{kind:"quote" as const,id:row.id,speaker:"unknown" as const,role:"quote" as const,body:JSON.stringify(row.reply_to)}] : [])]);
      ids.push(task.id);
      // R3 P2-5: a row rule it cannot read means the task runs on the main Bot's own checks only; the owner hears so now.
      const rows=item.kind==="task" ? selectionForTask(message) : undefined;
      const sourceNote=sources.map(file=>file.name+" 第 "+file.revision+" 版").join("、");
      const ack=item.kind==="task" && item.ack;
      const reply=sourceNote ? `我会用 ${sourceNote}的副本来做「${task.title}」，保留原文件。` :
        item.kind==="watch" ? `我先验证「${task.title}」的检查方式，跑通后${deadline ? "到"+deadline.label+" 为止" : ""}每 ${item.minutes} 分钟检查一次，有变化就提醒你。` :
        ack || `我来做「${task.title}」，做好后把结果放在这里。`;
      lines.push(no(i)+reply+
        (rows && "unread" in rows ? "这件没有逐行核对："+rows.unread+"，做好后请自己核对一下。" : ""));
    }
  }
  // Liveliness v1: one task and one watch with a time the owner wrote: the result depends on the check until then.
  const follow=await linkHandOver(tx,{turnId:row.id,chatId:row.chat_id,items,ids});
  if (follow===false) lines.push("本次没有保存结果与检查的关联，定时检查仍按上述安排执行。");
  if (selected.length) row.routing.usedTurns=[...new Set(selected.map(n=>turnIds[n-1]!))];
  return {answer:lines.join("\n"),refs,ids};
}

// Release's update and edit items change an existing task under the same follow:<turn>:<i> key (its command's request).
const SPLIT_KIND={task:"task",watch:"monitor",monitor:"demand",update:"task",edit:"task"} as const satisfies Record<WorkItem["kind"],SplitItem["kind"]>;

/** The turns previousMessages reads (same rows, oldest first), uncut and with their ids, for recordSources. */
async function sourceTurns(tx:StoreTransaction,chat:string,id:string,ids:string[]):Promise<HandoverTurn[]> {
  if (!ids.length) return [];
  const s=tx.scope;
  // Memory L2: a task's recorded sources never copy a forgotten item either (same rows, same order as the brief).
  const hidden=await masked(tx,chat);
  return (await tx.query<HandoverTurn>(`SELECT message AS said,answer,id,version,true AS settled FROM monitor_chat_turns
    WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND chat_id=$4
      AND seq<(SELECT seq FROM monitor_chat_turns WHERE id=$5 AND chat_id=$4)
      AND superseded_by IS NULL AND message IS NOT NULL AND status='READY'
      AND (routing IS NULL OR routing->>'state'='done') AND id=ANY($6::uuid[]) ORDER BY seq DESC`,
    [s.organizationId,s.projectId,s.userId,chat,id,ids])).rows.reverse()
    .map(t=>t.id && hidden.has(t.id) ? {...t,said:FORGOTTEN_TURN,answer:t.answer && FORGOTTEN_TURN} : t);
}

export async function previousMessages(tx:StoreTransaction,chat:string,id:string,onlyMissing=false) {
  return (await recentConversation(tx,chat,id,onlyMissing)).messages;
}

/** Memory L2 (design §5.2): what a turn that said something now forgotten reads as, wherever a model gets the history. */
export const FORGOTTEN_TURN = "（这句说的事你让我忘了）";
/**
 * The turns of this chat to mask (L1 forgottenTurns). It throws on a database error, and so does the caller: a history
 * that might still carry a forgotten item is never sent (design §11.3, required).
 */
async function masked(tx:StoreTransaction,chat:string) {
  return new Set(await forgottenTurns(tx,chat));
}

export async function recentConversation(tx:StoreTransaction,chat:string,id:string,onlyMissing=false) {
  const s=tx.scope;
  const hidden=await masked(tx,chat);
  const rows=await tx.query<{id:string;said:string;answer:string|null;clarifying:boolean;pending_question:boolean;in_thread:boolean;viewed_file:MessageQuote|null;refs:ChatReference[];invalid_plan:boolean;expired:boolean}>(`
    WITH recent AS (
      SELECT id FROM monitor_chat_turns WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND chat_id=$4
        AND seq<(SELECT seq FROM monitor_chat_turns WHERE id=$5 AND chat_id=$4)
        AND superseded_by IS NULL AND message IS NOT NULL AND status='READY'
        AND (routing IS NULL OR routing->>'state'='done') ORDER BY seq DESC LIMIT 6
    ), questions AS (
      SELECT q.id FROM monitor_chat_turns q WHERE q.organization_id=$1 AND q.project_id=$2 AND q.user_id=$3 AND q.chat_id=$4
        AND q.seq<(SELECT seq FROM monitor_chat_turns WHERE id=$5 AND chat_id=$4) AND q.routing->>'action'='clarifying'
        AND q.superseded_by IS NULL AND NOT (q.id=ANY($6::uuid[]))
        AND NOT EXISTS (SELECT 1 FROM monitor_chat_turns response WHERE response.organization_id=$1 AND response.project_id=$2
          AND response.user_id=$3 AND response.chat_id=$4 AND response.seq>q.seq AND response.routing->'usedTurns' ? q.id::text)
        ORDER BY q.seq DESC LIMIT 4
    )
    SELECT id,message AS said,refs,${invalidPlanSql} AS invalid_plan,created_at<=now()-interval '24 hours' AS expired,
      CASE WHEN routing->>'action' IN ('timeout','unavailable') THEN NULL ELSE answer END AS answer,
      id IN (SELECT id FROM questions) AS pending_question,native_run IS NOT NULL AS in_thread,routing->'viewedFile' AS viewed_file,
      (routing->>'action'='clarifying' AND seq=(
        SELECT max(seq) FROM monitor_chat_turns WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND chat_id=$4
          AND seq<(SELECT seq FROM monitor_chat_turns WHERE id=$5))) AS clarifying FROM monitor_chat_turns
    WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND chat_id=$4
      AND seq<(SELECT seq FROM monitor_chat_turns WHERE id=$5 AND chat_id=$4)
      AND superseded_by IS NULL AND message IS NOT NULL AND status='READY'
      AND id IN (SELECT id FROM recent UNION SELECT id FROM questions) ORDER BY seq DESC`,
    [s.organizationId,s.projectId,s.userId,chat,id,[...hidden]]);
  // Decisions handled locally do not exist in the native model's thread.
  const history=rows.rows.reverse().map(t=>hidden.has(t.id) ? {...t,said:FORGOTTEN_TURN,answer:t.answer && FORGOTTEN_TURN} : t);
  const start=onlyMissing ? history.findLastIndex(t=>t.in_thread)+1 : 0;
  const messages=history.slice(start).map(({id,said,answer,clarifying,pending_question,refs,invalid_plan,expired})=>{
    // A proposal is not an execution receipt. Share only the outcome, never
    // internal identifiers, raw plans or a forgotten turn's metadata.
    const digests=hidden.has(id) ? [] : refs.flatMap(ref=>ref.kind!=="digest" ? [] : [{
      仓库:ref.title,分支:ref.branch,北京时间:ref.at,
      结果:ref.taskId ? "已关联简报任务，当前状态以任务记录为准" :
        ref.declined ? "GitHub 限制公开读取，用户选择暂不开启，未建任务" :
        expired ? "提议已过期，未建任务" :
        ref.limited ? "首次读取受限，原方案不能按要求交付首期，未建任务。本人可在原卡选择替代方案。确认只创建简报任务，无法解除 GitHub 的限制，也不授予读取权限。" : "仅提议，未建任务，需本人在原卡确认",
      ...(ref.limited && !expired && (ref.limited.first==="snapshot"
        ? {已核实:"分支及其提交编号",未取得:"提交详情，无法生成完整首期",原卡选择:["用分支记录开启（首期仅给出提交编号，下次定时再读最近24小时的提交）","暂不开启"]}
        : {未取得:"分支记录和提交详情",原卡选择:["先安排定时读取（下次再核实分支和提交）","暂不开启"]})),
    }]);
    return {
      ...(digests.length ? {每日简报回执:digests} : {}),
      ...(invalid_plan && !hidden.has(id) ? {系统回执:INVALID_PLAN_NOTICE} : {}),
      ...(pending_question ? {pendingQuestion:true} : {}),
      ...(clarifying ? {clarifying:true} : {}),
      said:redactSecrets(said.slice(0,pending_question ? HANDOVER_CHARS : 600)),answer:answer && redactSecrets(answer.slice(0,400))
    };
  });
  // Only an uninterrupted follow-up can reuse the last card. Keep its handle
  // separate from the dialogue shared with the model or a delegated task.
  return {messages,turnIds:history.slice(start).map(t=>t.id),viewedFile:history.at(-1)?.viewed_file};
}

// A failed monitor's generated title may describe a compromise the owner never
// chose. Recover only attributed requirements, never planner prose or questions.
async function unfinishedMonitors(tx:StoreTransaction,chat:string) {
  const s=tx.scope;
  const {rows}=await tx.query<{id:string;revision:number;title:string}>(`SELECT id,revision,title
    FROM monitor_tasks WHERE organization_id=$1 AND project_id=$2 AND user_id=$3
      AND parent_chat_id=$4 AND kind='monitor' AND status='FAILED'
    ORDER BY updated_at DESC,id LIMIT 3`,[s.organizationId,s.projectId,s.userId,chat]);
  const result:{标题:string;要求:string[];补充:string[]}[]=[];
  if (!rows.length) return result;
  const forgotten=new Set(await forgottenTurns(tx,chat));
  for (const row of rows) {
    const sources=await taskSources(tx,row.id,row.revision);
    const inputs=sources.filter(t=>t.role==="requirement" && t.speaker==="user" && !t.superseded);
    if (!inputs.length || sources.some(t=>t.kind==="task_change") ||
        inputs.some(t=>SECRET.test(t.body) || !["chat_turn","card_answer"].includes(t.kind) || forgotten.has(t.id)) ||
        inputs.reduce((sum,t)=>sum+t.body.length,0)>900) continue;
    const turns=inputs.filter(t=>t.kind==="chat_turn");
    if (!turns.length) continue;
    const valid=await tx.query<{id:string;message:string}>(`SELECT id,message FROM monitor_chat_turns WHERE
      organization_id=$1 AND project_id=$2 AND user_id=$3 AND chat_id=$4 AND id::text=ANY($5::text[])
      AND forgotten_at IS NULL AND superseded_by IS NULL AND status='READY'`,
      [s.organizationId,s.projectId,s.userId,chat,turns.map(t=>t.id)]);
    if (!turns.every(t=>valid.rows.some(v=>v.id===t.id && v.message.includes(t.body)))) continue;
    result.push({标题:redactSecrets(row.title),要求:turns.map(t=>t.body),补充:inputs.filter(t=>t.kind==="card_answer").map(t=>t.body)});
  }
  return result;
}

// Chat turns contain the original acceptance, while later receipts belong to
// task revisions. Read the current revision separately, even if the original
// message has scrolled out of the six-turn history. These are not action targets.
export async function conversationTasks(tx:StoreTransaction,chat:string) {
  const s=tx.scope;
  const {rows}=await tx.query<{title:string;status:string;ended:boolean;checks:FileCheck[]|null;total:number;
    daily_at:string|null;reminder:boolean;digest:{repo:string;branch:string;at:string}|null}>(`
    WITH scoped AS (
      -- R2-test F7: a check still re-running is not over though DONE (the planner read it as ended and found nothing to stop).
      SELECT t.id,t.parent_chat_id,t.title,t.status,t.revision,t.updated_at,t.watch_state->'digest' AS digest,t.watch_state->'brief'->>'at' AS daily_at,t.watch_state->'brief' ? 'reminder' AS reminder,
        t.status IN ('DONE','FAILED','CANCELLED') AND NOT ${watchingSql("t")} AS ended,
        ${taskPhaseSql} AS shown
      FROM monitor_tasks t
      WHERE t.organization_id=$1 AND t.project_id=$2 AND t.user_id=$3
        AND (t.parent_chat_id=$4 OR (t.chat_id=$4 AND t.owner_kind='sub'))
        AND NOT ${registrationSql}
    ), ranked AS (
      SELECT *,count(*) OVER (PARTITION BY ended)::int AS total,row_number() OVER (PARTITION BY ended ORDER BY updated_at DESC,id) AS rank FROM scoped
    )
    SELECT t.title,t.shown AS status,t.ended,t.total,t.digest,t.daily_at,t.reminder,files.checks FROM ranked t
    JOIN monitor_task_revisions v ON v.organization_id=$1 AND v.project_id=$2 AND v.user_id=$3
      AND v.task_id=t.id AND v.revision=t.revision
    LEFT JOIN LATERAL (${verifiedFiles}) files ON t.status='DONE'
      AND (v.result_chat_id=$4 OR (t.parent_chat_id=$4 AND v.reply_chat_id IS NULL))
    WHERE t.rank<=CASE WHEN t.ended THEN 6 ELSE 32 END
    ORDER BY t.ended,t.rank`,[s.organizationId,s.projectId,s.userId,chat]);
  const describe=({title,status,checks,digest,daily_at,reminder}:typeof rows[number])=>{
    // Keep only verified basenames, never file contents, workspace paths or worker output.
    const files=checks && checkedPaths(checks).slice(0,5).map(path=>redactSecrets(basename(path)).slice(0,100));
    return {title:redactSecrets(title),status,...(files?.length ? {已验收文件:files} : {}),
      ...(daily_at && {[reminder ? "每日提醒" : "每日公开查询"]:{北京时间:daily_at,送达:"原对话"}}),
      ...(digest && {每日简报:{仓库:digest.repo,分支:digest.branch,北京时间:digest.at}})};
  };
  const active=rows.filter(t=>!t.ended);
  const total=active[0]?.total ?? 0;
  const interrupted=await unfinishedMonitors(tx,chat);
  return {未结束:active.map(describe),...(total>active.length ? {未结束总数:total,未列出:total-active.length} : {}),
    最近结束:rows.filter(t=>t.ended).map(describe),...(interrupted.length ? {失败监控原话:interrupted} : {})};
}
