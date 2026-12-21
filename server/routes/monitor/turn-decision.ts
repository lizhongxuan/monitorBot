import { readAdvisorAnswer } from "../../monitor/advisor-session.ts";
import type { DevTradeoffReport } from "../../monitor/dev-expert.ts";
import { parseLocal, type LocalChoice } from "./local-intent.ts";
import { parseConfig, type ConfigChoice } from "./conversation-settings.ts";
import { readQuestionCard } from "../../monitor/ledger/question-card.ts";
import type { QuestionCard } from "../../../web/monitor/src/chat-contract.ts";
import { validRowPolicy, type RowPolicy } from "../../monitor/managed-bots/selection-input.ts";
import { validDeadline, type Deadline, type FollowUse, type ReuseWatch } from "../../monitor/follow-links.ts";
import { validDailyTime } from "../../monitor/clock-time.ts";
import { quotesRepository, validRepository, validBranch } from "../../monitor/github-head.ts";
import { canSwitch } from "../../monitor/tool-prefs.ts";
import { UNREAD_FILE } from "./native-run.ts";
import { redactSecrets, SECRET } from "./shared.ts";
import type { TimelineOrder } from "./timeline.ts";
import type { MemoryItem } from "../../monitor/memory/owner-memory.ts";
import { CONTACT_READINGS, SENSITIVITIES, type Sensitivity } from "../../monitor/memory/preferences.ts";
import {
  OWNER_CONSTRAINT_KINDS,
  OWNER_CONSTRAINT_SCOPE_TYPES,
  type OwnerConstraintKind,
  type OwnerConstraintScopeType,
} from "../../monitor/owner-constraints.ts";

// Both alternatives are reviewed with the proposal. Neither is evidence that
// a source was found, a rule approved or a schedule started.
interface MonitorReply { label:string; blocked:string; draft:string }
export type WorkItem =
  | { kind:"task"; quote:string; contextTurns?:number[]; rowPolicy?:RowPolicy; policyTurn?:number; inputs?:number[]; repeatOf?:number; groupBy?:string[]; tableTurn?:number; groupTurn?:number; title?:string; ack?:string }
  | { kind:"edit"; quote:string; source:number }
  | { kind:"update"; quote:string; target:number }
  | { kind:"watch"; quote:string; minutes:number; depends?:boolean; until?:Deadline|null }
  | { kind:"monitor"; quote:string; object:string; reply?:MonitorReply; githubRepo?:string; githubBranch?:string; githubDailyAt?:string; githubWatch?:number; githubNew?:true; githubDefault?:true; prior?:string; scope?:string; from?:string; to?:string };

const string = (v:unknown, max:number): v is string =>
  typeof v==="string" && !!v.trim() && v.length<=max && !v.includes("\0");

// Plain display fields cannot carry links, paths, markup blocks or credentials.
const copy = (v:unknown, max:number) => string(v,max) && !SECRET.test(v) && !/[\r\n`{}]|https?:|[\/\\]/i.test(v) ? v.trim() : "";
function monitorReply(value:unknown):MonitorReply|undefined {
  if (!value || typeof value!=="object" || Array.isArray(value) || Object.keys(value).length!==3) return;
  const fields=value as Record<string,unknown>;
  const label=copy(fields.label,24), blocked=copy(fields.blocked,120), draft=copy(fields.draft,120);
  if (label && blocked && draft) return {label,blocked,draft};
}

function workItem(raw:unknown): WorkItem | undefined {
  if (!raw || typeof raw!=="object" || Array.isArray(raw)) return;
  const {kind,quote,target,minutes,until,depends,contextTurns,rowPolicy,policyTurn,object,scope,from,to,prior,githubRepo,githubBranch,githubDailyAt,githubWatch,githubNew,githubDefault,inputs,source,title,ack,repeatOf,groupBy,tableTurn,groupTurn}=raw as Record<string,unknown>;
  if (!string(quote,20000)) return;
  const size=Object.values(raw).filter(v=>v!=null).length;
  if (kind==="task" && size===2+Number(rowPolicy!=null)+Number(policyTurn!=null)+Number(contextTurns!=null)+Number(inputs!=null)+Number(title!=null)+Number(ack!=null)+Number(repeatOf!=null)+Number(groupBy!=null)+Number(tableTurn!=null)+Number(groupTurn!=null)) {
    if (rowPolicy!=null && (!validRowPolicy(rowPolicy) || groupBy!=null || inputs!=null || repeatOf!=null || tableTurn!=null || groupTurn!=null)) return;
    if (policyTurn!=null && (!rowPolicy || typeof policyTurn!=="number" || !Number.isSafeInteger(policyTurn) || policyTurn<1)) return;
    if (contextTurns!=null && (!Array.isArray(contextTurns) || contextTurns.length>20 ||
        !contextTurns.every((n,i)=>Number.isSafeInteger(n) && n>0 && (!i || n>contextTurns[i-1])))) return;
    if (tableTurn!=null && groupTurn!=null) return;
    const sourceTurn=tableTurn ?? groupTurn;
    if (sourceTurn!=null && (groupBy==null || typeof sourceTurn!=="number" || !Number.isSafeInteger(sourceTurn) || sourceTurn<1)) return;
    if (groupBy!=null && (inputs!=null || repeatOf!=null || !Array.isArray(groupBy) || !groupBy.length
        || !groupBy.every(k=>string(k,120) && k===k.trim() && !/[\n\r\t|、，。]/u.test(k)) || new Set(groupBy).size!==groupBy.length)) return;
    if (repeatOf!=null && (inputs!=null || typeof repeatOf!=="number" || !Number.isSafeInteger(repeatOf) || repeatOf<1)) return;
    if (inputs!=null && !(Array.isArray(inputs) && inputs.length>0 && inputs.length<=16 &&
        inputs.every(i=>Number.isSafeInteger(i) && i>0) && new Set(inputs).size===inputs.length)) return;
    // Optional presentation only. Never put a paraphrase in quote, sources or the execution spec.
    const name=copy(title,24), receipt=copy(ack,100);
    return {kind,quote,...(rowPolicy ? {rowPolicy}:{}),...(typeof policyTurn==="number" ? {policyTurn}:{}),...(contextTurns ? {contextTurns}:{}),...(inputs ? {inputs} : {}),...(repeatOf ? {repeatOf} : {}),...(groupBy ? {groupBy} : {}),
      ...(typeof tableTurn==="number" ? {tableTurn} : {}),...(typeof groupTurn==="number" ? {groupTurn} : {}),...(name ? {title:name} : {}),...(receipt ? {ack:receipt} : {})};
  }
  if (kind==="edit" && size===3 && typeof source==="number" && Number.isSafeInteger(source) && source>0)
    return {kind,quote,source};
  if (kind==="update" && size===3 && typeof target==="number" && Number.isSafeInteger(target) && target>0)
    return {kind,quote,target};
  if (kind==="watch" && (depends===undefined || typeof depends==="boolean") && (until===null && !depends || validDeadline(until)) && Object.keys(raw).length===4+Number(depends!==undefined) && typeof minutes==="number" && Number.isInteger(minutes) && minutes>=1 && minutes<=1440)
    return {kind,quote,minutes,until,...(depends===true ? {depends:true} : {})};
  const display=(raw as Record<string,unknown>).reply;
  if (kind!=="monitor" || !string(object,150) || size!==3+Number(display!=null)+Number(githubRepo!=null)+Number(githubBranch!=null)+Number(githubDailyAt!=null)+Number(githubWatch!=null)+Number(githubNew!=null)+Number(githubDefault!=null)+Number(prior!=null)+Number(scope!=null)+Number(from!=null)+Number(to!=null)) return;
  const reply=monitorReply(display);
  if (display!==undefined && (!reply || githubRepo!=null)) return;
  if (prior!=null && !string(prior,600)) return;
  if (scope!=null && !string(scope,240)) return;
  if (githubRepo==null && (githubWatch!=null || githubBranch!=null || githubNew!=null || githubDefault!=null)) return;
  if (githubDailyAt!=null && (typeof githubDailyAt!=="string" || !validDailyTime(githubDailyAt) ||
      !githubRepo || !githubBranch || githubNew!=null || githubDefault!=null || githubWatch!=null || object!==githubRepo)) return;
  if (githubNew!=null && (githubNew!==true || githubWatch!=null)) return;
  if (githubDefault!=null && (githubDefault!==true || githubBranch!=null || githubWatch==null)) return;
  if (githubWatch!=null && githubBranch==null && githubDefault!==true) return;
  if (githubRepo!=null) {
    if (githubBranch!=null && !validBranch(githubBranch)) return;
    if (githubWatch!=null && (typeof githubWatch!=="number" || !Number.isSafeInteger(githubWatch) || githubWatch<1 || object!==githubRepo)) return;
    if (!validRepository(githubRepo) || from!=null || to!=null || (scope!=null && scope!==githubRepo)) return;
    return { kind,quote,object,githubRepo,...(githubDailyAt ? {githubDailyAt} : {}),...(githubBranch ? {githubBranch} : {}),...(githubWatch ? {githubWatch} : {}),
      ...(githubNew ? {githubNew} : {}),...(githubDefault ? {githubDefault} : {}),...(prior ? {prior} : {}) };
  }
  const fields={...(prior ? {prior} : {}),...(scope ? {scope} : {}),...(reply ? {reply} : {})};
  if (from!=null || to!=null) {
    if (!string(from,16) || !string(to,16)) return;
    return {kind,quote,object,...fields,from,to};
  }
  return {kind,quote,object,...fields};
}

export interface ForgetPart { memory?:number; topic?:string; quote:string }
/** {quote, topic?} and nothing else (a work item's kind:"forget" aside). */
function forgetPart(raw:unknown, kind?:"forget"): ForgetPart | undefined {
  if (!raw || typeof raw!=="object" || Array.isArray(raw)) return;
  const {topic,quote,memory}=raw as Record<string,unknown>;
  const size=Object.values(raw).filter(v=>v!=null).length-(kind ? 1 : 0);
  if (memory!=null && (typeof memory!=="number" || !Number.isSafeInteger(memory) || memory<1)) return;
  if (!string(quote,300) || (topic!=null && !string(topic,100)) || size!==1+Number(topic!=null)+Number(memory!=null)) return;
  return {quote:quote.trim(),...(typeof memory==="number" ? {memory} : {}),...(typeof topic==="string" ? {topic:topic.trim()} : {})};
}
/**
 * Memory L2 (l2-probes r1, r2): a message that asks to forget and to do something was answered as work with a forget item,
 * as work with a forget object, and as forget with items. All three are work plus its forget part; forget alone is forget.
 */
function workOrForget(rawItems:unknown[], extra:unknown[]): Choice | undefined {
  const items:WorkItem[]=[], forget:ForgetPart[]=[];
  for (const raw of rawItems) {
    const isForget=!!raw && typeof raw==="object" && (raw as Record<string,unknown>).kind==="forget";
    const part=isForget ? forgetPart(raw,"forget") : workItem(raw);
    if (!part) return;
    if (isForget) forget.push(part as ForgetPart); else items.push(part as WorkItem);
  }
  for (const raw of extra) { const part=forgetPart(raw); if (!part) return; forget.push(part); }
  if (!items.length) return forget.length===1 ? {action:"forget",...forget[0]!} : undefined;
  return {action:"work",items,...(forget.length ? {forget} : {})};
}

const LABELS: ReadonlySet<unknown> = new Set<Sensitivity>(SENSITIVITIES);
const CONTACTS: ReadonlySet<unknown> = new Set(CONTACT_READINGS);
const CONSTRAINT_KINDS: ReadonlySet<unknown> = new Set<OwnerConstraintKind>(OWNER_CONSTRAINT_KINDS);
const CONSTRAINT_SCOPE_TYPES: ReadonlySet<unknown> = new Set<OwnerConstraintScopeType>(OWNER_CONSTRAINT_SCOPE_TYPES);

export interface PlannedConstraint {
  kind: OwnerConstraintKind;
  scopeType: OwnerConstraintScopeType;
  scopeRef?: string;
  subject: string;
  quote: string;
  expiresAt?: string;
}

function constraintItem(raw: unknown): PlannedConstraint | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const { kind, scopeType, scopeRef, subject, quote, expiresAt } = raw as Record<string, unknown>;
  const size = Object.values(raw).filter(v => v != null).length;
  if (!CONSTRAINT_KINDS.has(kind) || !CONSTRAINT_SCOPE_TYPES.has(scopeType)) return;
  if (!string(subject, 240) || !string(quote, 240)) return;
  if (scopeRef != null && (typeof scopeRef !== "string" || scopeRef.length > 200 || scopeRef.includes("\0"))) return;
  if (expiresAt != null && (typeof expiresAt !== "string" || !expiresAt.trim() || expiresAt.length > 64 || expiresAt.includes("\0") || Number.isNaN(Date.parse(expiresAt)))) return;
  if (size !== 4 + Number(scopeRef != null) + Number(expiresAt != null)) return;
  return {
    kind: kind as OwnerConstraintKind,
    scopeType: scopeType as OwnerConstraintScopeType,
    ...(typeof scopeRef === "string" && scopeRef.trim() ? { scopeRef: scopeRef.trim() } : {}),
    subject: subject.trim(),
    quote: quote.trim(),
    ...(typeof expiresAt === "string" ? { expiresAt: expiresAt.trim() } : {}),
  };
}
/** Older planners may omit contact. Only an explicit 自己 permits saving a contact. */
export type PlannedItem = Omit<MemoryItem, "contact"> & Partial<Pick<MemoryItem, "contact">>;
// Memory L2: one remember item, its kind always named (L1 no longer guesses a name from the topic). The server checks the
// quote against the owner's message and the do-not-remember list (L1).
function memoryItem(raw:unknown): PlannedItem | undefined {
  if (!raw || typeof raw!=="object" || Array.isArray(raw)) return;
  const {kind,topic,value,quote,project,sensitive,contact,explicitKeep}=raw as Record<string,unknown>;
  const size=Object.values(raw).filter(v=>v!=null).length;
  if ((kind!=="name" && kind!=="preference" && kind!=="focus") || !string(topic,100) || !string(value,500) || !string(quote,300)) return;
  if (project!=null && (typeof project!=="string" || project.length>200 || project.includes("\0"))) return;
  if (sensitive!=null && !LABELS.has(sensitive)) return;
  if (contact!=null && !CONTACTS.has(contact)) return;
  if (explicitKeep!=null && typeof explicitKeep!=="boolean") return;
  if (size!==4+Number(project!=null)+Number(sensitive!=null)+Number(contact!=null)+Number(explicitKeep!=null)) return;
  return {kind,topic:topic.trim(),value:value.trim(),quote:quote.trim(),...(typeof project==="string" && project.trim() ? {project:project.trim()} : {}),
    ...(sensitive!=null ? {sensitive:sensitive as Sensitivity} : {}),...(contact!=null ? {contact:contact as MemoryItem["contact"]} : {}),
    ...(explicitKeep!=null ? {explicitKeep} : {})};
}

// A clarification or a verified GitHub follow-up can supply earlier fields.
export function monitorContext(item:Extract<WorkItem,{kind:"monitor"}>, previous?:string) {
  const missing=[...(item.githubWatch ? [] : [item.object,item.githubRepo]),item.githubBranch,item.scope,item.from,item.to].filter((v):v is string=>!!v && !item.quote.includes(v));
  if (!item.prior && !missing.length) return "";
  if (!previous || (item.prior && !previous.includes(item.prior)) || missing.some(v=>!previous.includes(v))) return;
  return previous;
}

// Bind each proposal to ordered excerpts of the user's own words.
export function bindWork(items:WorkItem[], message:string, previous?:string) {
  let offset=0;
  const updates=new Set<number>();
  for (const item of items) {
    const start=message.indexOf(item.quote,offset);
    if (start<0) return false;
    offset=start+item.quote.length;
    if (item.kind==="update") {
      if (items.length===1 || updates.has(item.target)) return false;
      updates.add(item.target);
    }
    if (item.kind==="monitor") {
      const context = monitorContext(item,previous);
      if (context===undefined) return false;
      if (item.githubRepo && !item.githubWatch && !quotesRepository(context || message, item.githubRepo)) return false;
    }
  }
  return true;
}

// Examples, machine validation and the model's correction prompt share the same fields.
// Only structured model output reaches these validators. Never infer a time from user prose.
export const clockField = "使用北京时间的 24 小时制字符串 HH:mm，小时和分钟各两位，值里只写数字与半角冒号，不写时区、日期或单位。";
export const dailyExample = {
  action:"daily_lookup", at:"08:30", title:"每日天气", query:"查询当天北京的公开天气预报并附来源",
  quote:"每天早上八点半告诉我北京今天的天气，附来源", ack:"每天早上八点半，我会把北京当天的天气预报和来源发到这里。"
} satisfies Extract<Choice,{action:"daily_lookup"}>;
const dailyFields = {
  at: {valid:validDailyTime, help:clockField},
  title: {valid:(v:unknown)=>string(v,80),help:"填不超过 80 字的简短任务名。"},
  text: {valid:(v:unknown)=>string(v,400),help:"填每天直接显示的提醒正文，最多 400 字。"},
  query: {valid:(v:unknown)=>string(v,800),help:"填不超过 800 字、每次独立执行的公开查询要求。"},
  quote: {valid:(v:unknown)=>string(v,20000),help:"完整逐字复制本轮原话。"},
  ack: {valid:(v:unknown)=>string(v,400),help:"填保存成功后才发给用户的简短回执，不超过 400 字。"},
};
const dailyKeys=["at","title","query","quote","ack"] as const;
const reminderKeys=["at","title","text","quote","ack"] as const;
function dailyIssue(record:Record<string,unknown>) {
  const keys=record.action==="daily_reminder" ? reminderKeys : dailyKeys;
  return keys.find(k=>!dailyFields[k].valid(record[k]));
}

export type Choice = Decision & {follow?: FollowUse};
export type TurnChoice = Choice;
type Decision =
  | { action:"daily_lookup"; at:string; title:string; query:string; quote:string; ack:string; questionTurn?:number }
  | { action:"daily_reminder"; at:string; title:string; text:string; quote:string; ack:string; questionTurn?:number }
  | { action:"reschedule"; target:number; at:string; quote:string; state?:"pause"|"resume" }
  | LocalChoice
  | { action:"superseded"; by:number }
  | { action:"file"; view:"preview" | "columns" | "count"; source?:number; start?:number; limit?:number }
  // Memory L2 (7.1, l2-probes): the forget part of a message that also hands work over; the server does it next to the work.
  | { action:"work"; items:WorkItem[]; track?:ReuseWatch; invalidTrack?:true; forget?:ForgetPart[] }
  | { action:"chat" | "inspect" | "preference" | "revoke" | "retry" | "recall" }
  | ConfigChoice
  | { action:"dev_advice" }
  | { action:"triage"; items:("archived"|"candidate"|"linked")[] }
  | { action:"attention" }
  | { action:"collection_history"; target:number; member:number }
  | { action:"list"; next?:true }
  // Memory L2 (design §5.1): the planner names what to remember or forget; the server does it (memory-shortcuts.ts).
  | { action:"remember"; items:PlannedItem[] }
  | { action:"forget"; memory?:number; topic?:string; quote:string }
  // OPT-01: explicit owner prohibitions and one-off exceptions (strict structural JSON only).
  | { action:"constrain"; constraints:PlannedConstraint[]; ack?:string }
  | { action:"allow_once"; subject:string; scopeRef?:string; exceptionRef?:string; ack?:string }
  | { action:"access"; tool:string }
  | { action:"pause" | "resume" | "cancel"; target:number; evidence:string; forget?:ForgetPart[] }
  | { action:"task_access"; target:number; mode:"existing"|"ask"; evidence:string; ack:string }
  | { action:"task_card_edit"; target:number; slot?:number; card:QuestionCard }
  | { action:"github_cadence"; target:number; seconds:number; quote:string; questionTurn?:number }
  | { action:"clarify"; target:number; option?:number }
  | { action:"lookup"; order?:TimelineOrder; ack?:string }
  | { action:"refine"; order?:TimelineOrder }
  | { action:"new" | "amend" }
  // X20 (S4): when a revise would push the task's accumulated requirement past the cap, the model also returns
  // `consolidated` — the whole requirement rewritten to fit, losing nothing. The server replaces the spec with it.
  | { action:"update"; target:number; delta:string; consolidated?:string }
  | { action:"same"; target:number; evidence?:string }
  | { action:"progress"; target:number; text?:string }
  | { action:"ask" | "answer"; text:string; report?:DevTradeoffReport; unverifiedFile?:true };

// Keep extraction identical for dispatch, diagnostics and safe correction hints.
function decisionEnvelope(raw:string) {
  const warning=raw.startsWith(UNREAD_FILE) ? UNREAD_FILE : "";
  const source=raw.slice(warning.length).trim().replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/gi,"");
  let record:Record<string,unknown>|undefined;
  if (source.startsWith("{") && !source.includes("\x60\x60\x60")) {
    try {
      const value:unknown=JSON.parse(source.slice(0,source.lastIndexOf("}")+1));
      if (value && typeof value==="object" && !Array.isArray(value)) record=value as Record<string,unknown>;
    } catch { /* Invalid data never authorizes dispatch. */ }
  }
  return {warning,source,record};
}

// A successful native search is already a completed answer. Decode only
// the optional text envelope, never pass retrieved content to dispatch.
export function readWebAnswer(raw:string):Choice|undefined {
  const {source,record}=decisionEnvelope(raw);
  let text=raw.trim();
  if (source.startsWith("{")) {
    if (record?.action!=="answer" || typeof record.text!=="string" || Object.keys(record).length!==2) return;
    text=record.text.trim();
  }
  if (text && !text.includes("\0")) return {action:"answer",text:redactSecrets(text)};
}

// Model output cannot specify a command, tool, task ID, version, authorization or replacement spec.
export function readChoice(raw: string): Choice | undefined {
  const {warning,source,record}=decisionEnvelope(raw);
  if (!record) return;
  if (record.action==="social") {
    // Decode a greeting that was already in flight before the upgrade.
    if (warning || !source.endsWith("}") || Object.keys(record).length!==2 ||
        !string(record.text,4000) || SECRET.test(record.text)) return;
    return {action:"answer",text:redactSecrets(record.text.trim())};
  }
  if(record.action==="local_files")return parseLocal(record);
  if(["configure","source_off","tool_off","config_read"].includes(String(record.action)))return parseConfig(record);
  // A decision has its own protocol action. Publish its response in the same
  // transaction as the quoted change, using the normal answer path.
  if (record.action==="choose" || record.action==="detach") {
    const {action,target,quote,input,text}=record;
    if (Object.keys(record).some(k=>!["action","target","quote","input","text"].includes(k)) ||
        typeof target!=="number" || !Number.isSafeInteger(target) || target<1 || !string(quote,240) ||
        (input!=null && (typeof input!=="number" || !Number.isSafeInteger(input) || input<1))) return;
    const answer=readDecision({action:"answer",text},warning);
    if (answer?.action!=="answer") return;
    return {...answer,follow:{target,...(action==="choose" ? {choice:quote} : {detach:quote}),...(input ? {input}:{})}};
  }
  if (record.action==="daily_reminder" || record.action==="daily_lookup") {
    const {action,at,title,quote,ack,questionTurn}=record;
    if (questionTurn!==undefined && (typeof questionTurn!=="number" || !Number.isSafeInteger(questionTurn) || questionTurn<1)) return;
    const keys=action==="daily_reminder" ? reminderKeys : dailyKeys;
    if (warning || !source.endsWith("}") || Object.keys(record).length!==1+keys.length+Number(questionTurn!==undefined) || dailyIssue(record) ||
        keys.some(k=>SECRET.test(String(record[k])))) return;
    const common={...(questionTurn ? {questionTurn} : {}),at:String(at),title:String(title).trim(),quote:String(quote),ack:String(ack).trim()};
    return action==="daily_reminder" ? {action,...common,text:String(record.text).trim()} :
      {action,...common,query:String(record.query).trim()};
  }
  if (record.action==="reschedule") {
    const {target,at,quote,state}=record;
    if (warning || !source.endsWith("}") || typeof target!=="number" || !Number.isSafeInteger(target) || target<1 ||
        !validDailyTime(at) || !string(quote,20000) || SECRET.test(quote) ||
        (state!==undefined && state!=="pause" && state!=="resume") ||
        Object.keys(record).length!==4+Number(state!==undefined)) return;
    return {action:"reschedule",target,at,quote,...(state ? {state} : {})};
  }
  if (record.action==="github_cadence") {
    const {target,seconds,quote,questionTurn}=record;
    if (questionTurn!==undefined && (typeof questionTurn!=="number" || !Number.isSafeInteger(questionTurn) || questionTurn<1)) return;
    if (Object.keys(record).length!==4+Number(questionTurn!==undefined) || typeof target!=="number" || !Number.isSafeInteger(target) || target<1 ||
        typeof seconds!=="number" || !Number.isSafeInteger(seconds) || seconds<1 || !string(quote,20000)) return;
    return {action:"github_cadence",target,seconds,quote,...(questionTurn ? {questionTurn} : {})};
  }
  const {follow,track,...rawDecision}=record;
  if (track!=null && rawDecision.action!=="work") return;
  if (follow!=null && !["answer","chat","work"].includes(String(rawDecision.action))) return;
  const decision=readDecision(rawDecision,warning);
  if (track!=null && decision?.action==="work") {
    // Never run two competing schedules or retry a model to repair optional metadata.
    const invalid = {...decision,invalidTrack:true as const};
    if (!track || typeof track!=="object" || Array.isArray(track) || Object.keys(track).length!==3 ||
        decision.items.length!==1 || decision.items[0]?.kind!=="task" || decision.forget || follow!=null) return invalid;
    const {target,quote,until}=track as Record<string,unknown>;
    if (typeof target!=="number" || !Number.isSafeInteger(target) || target<1 || !string(quote,500) || !validDeadline(until)) return invalid;
    return {...decision,track:{target,quote,until}};
  }
  if (!decision || !["answer","chat","work"].includes(decision.action) ||
      !follow || typeof follow!=="object" || Array.isArray(follow)) return decision;
  const {target,choice,detach,input}=follow as Record<string,unknown>;
  // Invalid optional metadata never causes an extra routing call.
  if (typeof target!=="number" || !Number.isSafeInteger(target) || target<1 ||
      (input!=null && (typeof input!=="number" || !Number.isSafeInteger(input) || input<1)) ||
      (choice!=null && !string(choice,240)) || (detach!=null && (!string(detach,240) || choice!=null || decision.action!=="answer")) ||
      Object.keys(follow).some(k=>!["target","input","choice","detach"].includes(k))) return decision;
  return {...decision, follow:{target,...(choice ? {choice}:{}),...(detach ? {detach}:{}),...(input ? {input}:{})}};
}

function readDecision(value:Record<string,unknown>,warning:string):Choice|undefined {
  const {action,target,text,delta,evidence,order,items,option,tool,view,start,limit,source:fileSource,consolidated}=value as Record<string,unknown>;
  // Some models include unused optional fields as null.
  const size=Object.values(value).filter(v=>v!=null).length;
  if (action==="superseded" && size===2) {
    const by=(value as Record<string,unknown>).by;
    if (typeof by==="number" && Number.isSafeInteger(by) && by>0) return {action,by};
    return;
  }
  if (action==="file") {
    if (fileSource!=null && (typeof fileSource!=="number" || !Number.isSafeInteger(fileSource) || fileSource<1)) return;
    const selection=fileSource ? {source:fileSource} : {};
    const fields=2+Number(fileSource!=null);
    if (size===fields && (view==="columns" || view==="count")) return {action,view,...selection};
    if (view!=="preview" || size!==fields+Number(start!=null)+Number(limit!=null)) return;
    if (start!=null && (typeof start!=="number" || !Number.isSafeInteger(start) || start<1)) return;
    if (limit!=null && (typeof limit!=="number" || !Number.isSafeInteger(limit) || limit<1)) return;
    return {action,view,...selection,...(start ? {start} : {}),...(limit ? {limit} : {})};
  }
  // Review #5/B (real base, DeepSeek adds a reason/explanation field): a parameterless action carries no binding, so
  // extra irrelevant fields are ignored, not failed. preference accepts only the extra fields below;
  // work/update/pause/cancel/clarify/access keep exact-size 逐字绑定 (信任关口 below), unchanged.
  if (action==="new" || action==="amend" || action==="chat" || action==="inspect" ||
      action==="revoke" || action==="retry") return {action};
  if (action==="collection_history" && size===3 && typeof value.target==="number" &&
      Number.isInteger(value.target) && value.target>=1 && value.target<=4 &&
      typeof value.member==="number" && Number.isInteger(value.member) && value.member>=1 && value.member<=32)
    return {action,target:value.target,member:value.member};
  if (action==="dev_advice" && size===1) return {action};
  if (action==="triage" && size===2 && Array.isArray(value.items) && value.items.length && value.items.length<=20 &&
      value.items.every(k=>k==="archived" || k==="candidate" || k==="linked")) return {action,items:value.items};
  if (action==="attention" && size===1) return {action};
  if (action==="list") {
    const {next}=value as Record<string,unknown>;
    if (next==null || next===false) return {action};
    if (next===true) return {action,next};
    return;
  }
  if (size===1 && action==="recall") return {action};
  if (size===2 && action==="remember" && Array.isArray(items) && items.length>0 && items.length<=3) {
    const kept=items.map(memoryItem);
    if (kept.every((entry):entry is PlannedItem=>!!entry)) return {action,items:kept};
    return;
  }
  if (size===2+Number(value.ack!=null) && (value.ack==null || string(value.ack,240)) && action==="constrain" && Array.isArray(value.constraints) && value.constraints.length>0 && value.constraints.length<=5) {
    const parsed=value.constraints.map(constraintItem);
    if (parsed.every((entry):entry is PlannedConstraint=>!!entry)) return {action,constraints:parsed,...(typeof value.ack==="string"?{ack:value.ack.trim()}:{})};
    return;
  }
  if (action==="allow_once") {
    const {subject,scopeRef,exceptionRef}=value as Record<string,unknown>;
    if (!string(subject,240)) return;
    if (scopeRef!=null && (typeof scopeRef!=="string" || scopeRef.length>200 || scopeRef.includes("\0"))) return;
    if (exceptionRef!=null && !string(exceptionRef,200)) return;
    if (value.ack!=null && !string(value.ack,240)) return;
    if (size!==2+Number(scopeRef!=null)+Number(exceptionRef!=null)+Number(value.ack!=null)) return;
    return {
      action,
      ...(typeof value.ack==="string"?{ack:value.ack.trim()}:{}),
      subject:subject.trim(),
      ...(typeof scopeRef==="string" && scopeRef.trim() ? {scopeRef:scopeRef.trim()} : {}),
      ...(typeof exceptionRef==="string" ? {exceptionRef:exceptionRef.trim()} : {}),
    };
  }
  if (action==="forget") {
    const {action:_a,items:withItems,...part}=value as Record<string,unknown>;
    if (withItems==null) { const only=forgetPart(part); return only && {action,...only}; }
    return Array.isArray(withItems) && withItems.length>0 && withItems.length<=12 ? workOrForget(withItems,[part]) : undefined;
  }
  // Memory L0 ① (R0a seg8, 9 of 28 dropped): the planner often sends a preference with its own words in text (sometimes
  // reply). They are not the owner's words and are never shown; the main Bot saves from the message itself. Drop them,
  // and (L0 review 7.8, design: extra fields are ignored) its own topic and value too.
  if (action==="preference" && Object.entries(value).every(([k,v])=>k==="action" || v==null ||
      (["text","reply","topic","value"].includes(k) && typeof v==="string" && v.length<=4000 && !v.includes("\0")))) return {action};
  const {forget:forgetField}=value as Record<string,unknown>;
  if (action==="work" && Array.isArray(items) && items.length>0 && items.length<=12 && size===2+Number(forgetField!=null))
    return workOrForget(items,forgetField==null ? [] : [forgetField]);
  if (size===2 && action==="access" && typeof tool==="string" && canSwitch(tool)) return {action,tool};
  if (action==="lookup" || action==="refine") {
    const ack=value.ack;
    if (size!==1+Number(order!=null)+Number(ack!=null)) return;
    if (order!=null && order!=="asc" && order!=="desc") return;
    if (ack!=null && (action!=="lookup" || !string(ack,140) || SECRET.test(ack))) return;
    return {action,...(order==="asc" || order==="desc" ? {order} : {}),...(ack ? {ack} : {})};
  }
  if (typeof target==="number" && Number.isSafeInteger(target) && target>=1) {
    if (size===4 && action==="cancel" && string(evidence,2000)) {
      const part=forgetPart(forgetField);
      if (part) return {action,target,evidence,forget:[part]};
    }
    if (size===3 && (action==="pause" || action==="resume" || action==="cancel") && string(evidence,2000))
      return {action,target,evidence};
    if (action==="task_access" && size===5 && (value.mode==="existing" || value.mode==="ask") &&
        string(evidence,2000) && string(value.ack,240))
      return {action,target,mode:value.mode,evidence,ack:value.ack};
    if (action==="task_card_edit") {
      const slot=value.slot;
      if (size!==3+Number(slot!=null) || (slot!=null && (typeof slot!=="number" || !Number.isSafeInteger(slot) || slot<1))) return;
      const card=readQuestionCard(value.card);
      return card ? {action,target,card,...(typeof slot==="number" && {slot})} : undefined;
    }
    if (action==="clarify") {
      if (size===2) return {action,target};
      if (size===3 && typeof option==="number" && Number.isSafeInteger(option) && option>0) return {action,target,option};
      return;
    }
    if (size===3 && action==="progress" && string(text,1200)) return {action,target,text:text.trim()};
    if (size===2 && (action==="same" || action==="progress")) return {action,target};
    if (size===3 && action==="same" && typeof evidence==="string" && evidence.trim())
      return {action,target,evidence:evidence.trim()};
    if (size===3 && action==="update" && typeof delta==="string" && delta.trim() && delta.length<=500) {
      return {action,target,delta:delta.trim()};
    }
    // X20 (S4): an overflowing revise also carries the rewritten whole requirement (<=40,000, the spec cap). The
    // server re-checks it is non-empty and within the cap before using it; an invalid one is treated as a model failure.
    if (size===4 && action==="update" && typeof delta==="string" && delta.trim() && delta.length<=500 &&
        typeof consolidated==="string" && consolidated.trim() && consolidated.length<=40_000 && !consolidated.includes("\0")) {
      return {action,target,delta:delta.trim(),consolidated:consolidated.trim()};
    }
  }
  if ("report" in value) {
    const report=readAdvisorAnswer(value.report);
    if (size!==3 || action!=="answer" || !string(text,4000) || SECRET.test(JSON.stringify(value)) ||
        !report) return;
    return {action,text:text.trim(),report};
  }
  // Review #5/B: ask / answer carry only text; extra irrelevant fields are ignored, not failed.
  if ((action==="ask" || action==="answer") && typeof text==="string" && text.trim() && text.length<=4000 && !text.includes("\0"))
    return {action,text:redactSecrets(text.trim()),
      ...(action==="answer" && "unverifiedFile" in value && value.unverifiedFile===true ? {unverifiedFile:true as const} : {})};
}

// The fields each action may carry (besides action), to say which one was extra (design §9).
const FIELDS: Record<string, readonly string[]> = {
  social:["text"],
  local_files:["method","options","target","ack","track","roster","noRemind","ownerNotice","deadlinePlan","graceMinutes"],
  daily_lookup:[...dailyKeys,"questionTurn"], daily_reminder:[...reminderKeys,"questionTurn"],
  reschedule:["target","at","quote","state"],
  github_cadence:["target","seconds","quote","questionTurn"],
  configure:["patch","quote","ack"],config_read:[],source_off:["source","quote"],tool_off:["tool","quote","ack"],
  choose:["target","quote","text","input"], detach:["target","quote","text","input"],
  superseded:["by"], file:["view","source","start","limit"], work:["items","forget","track","follow"], chat:["follow"], inspect:[], revoke:[], list:["next"], dev_advice:[], triage:["items"], attention:[], collection_history:["target","member"], retry:[], recall:[], new:[], amend:[],
  preference:["text","reply","topic","value"], access:["tool"], pause:["target","evidence"], resume:["target","evidence"],
  cancel:["target","evidence"], task_access:["target","mode","evidence","ack"], clarify:["target","option"], task_card_edit:["target","slot","card"], lookup:["order","ack"], refine:["order"], update:["target","delta","consolidated"],
  same:["target","evidence"], progress:["target","text"], ask:["text"], answer:["text","unverifiedFile","follow","report"], remember:["items"], forget:["memory","topic","quote","items"],
  constrain:["constraints","ack"], allow_once:["subject","scopeRef","exceptionRef","ack"],
};
/**
 * Memory L2 (design §9): why readChoice did not take an output, kept with the raw output on the turn. ok when it did;
 * otherwise not_json, several_actions, unknown_action, extra_field:<name> or bad_field (a field of the wrong shape).
 */
export function verdictOf(raw: string, choice: Choice | undefined) {
  if (choice) return choice.action==="work" && choice.invalidTrack ? "invalid_track" : "ok";
  return formatReason(decisionEnvelope(raw));
}

function formatReason({source,record}:ReturnType<typeof decisionEnvelope>) {
  if ((source.match(/"action"\s*:/g) ?? []).length>1) return "several_actions";
  if (!record) return "not_json";
  const action=record.action;
  const allowed=typeof action==="string" && Object.hasOwn(FIELDS,action) ? FIELDS[action] : undefined;
  if (!allowed) return "unknown_action";
  const extra=Object.entries(record).find(([k,v])=>k!=="action" && v!=null && !allowed.includes(k))?.[0];
  return extra ? "extra_field:"+extra.slice(0,40) : "bad_field";
}

// Never echo invalid values or arbitrary keys into an instruction. Give the model
// a field path only if the name comes from our protocol. Rebuild from current input.
export function correctionFor(raw:string) {
  const envelope=decisionEnvelope(raw);
  const reason=formatReason(envelope);
  const base="上次输出未通过格式校验，未执行。依据当前原话重新提出一个完整动作，不改变用户要求，不解释内部错误。";
  if (reason==="not_json") return base+"只返回合法 JSON 对象，正确转义双引号与换行。";
  if (reason==="several_actions") return base+"只允许一个 action。多个工作项放在同一个 work 的 items 内。";
  if (reason==="unknown_action") return base+"action 必须是本轮列出的动作。";
  const obj=envelope.record;
  if (!obj) return base;
  const action=obj.action;
  if (typeof action!=="string" || !Object.hasOwn(FIELDS,action)) return base;
  if (action==="clarify") return base+"clarify 只回答任务卡的现有问题，必填 target，可选 option，不得附加 text。回答对话里的追问时，根据原要求和新补充选择实际动作。";
  if (action==="github_cadence") return base+"github_cadence 需要 GitHub 监控序号 target、间隔整秒数 seconds 和完整新原话 quote。回答间隔追问时另附轮次 questionTurn。";
  if (action==="reschedule" && !validDailyTime(obj.at)) return base+"reschedule.at 不合要求。"+clockField;
  if (action==="daily_lookup" || action==="daily_reminder") {
    const field=dailyIssue(obj);
    if (field) return base+"上次 "+action+"."+field+" 不合要求。"+dailyFields[field].help;
  }
  if (action==="work") {
    if (!Array.isArray(obj.items) || !obj.items.length) return base+"work.items 必须是非空工作项数组。";
    for (const item of obj.items) {
      if (item?.kind==="monitor" && item.minutes!=null)
        return base+"work.items[].monitor 不接受 minutes。调整已有 GitHub 检查间隔用 github_cadence；每天定点交付按内容选简报动作，不能用间隔检查替代。";
      if (item?.kind==="monitor" && item.githubDailyAt!=null && !validDailyTime(item.githubDailyAt))
        return base+"work.items[].githubDailyAt 不合要求。"+clockField;
      if (item?.kind==="monitor" && item.reply!==undefined && (item.githubRepo!=null || !monitorReply(item.reply)))
        return base+"只有普通监控填写 reply，只含 label（24 字内）、blocked 和 draft（各 120 字内），用单行纯文本，不带链接或凭证。";
      if (!workItem(item)) return base+"work.items 中有无效工作项。逐项核对 kind 所需字段、取值类型、范围及原文。";
    }
  }
  return base+"上次 "+action+" 的字段不合要求。除 action 外只允许这些字段："+(FIELDS[action]!.join("、") || "无")+"。请按动作说明核对必填项、值和类型。";
}

// A separate inspection sees the two user requests without the first proposal.
// Disagreement must never replace an existing result.
export function reviewLookup(raw:string, order?:TimelineOrder):Choice | undefined {
  let review:unknown;
  try { review=JSON.parse(raw.trim().replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/gi,"")); } catch { return; }
  if (!review || typeof review!=="object" || Object.keys(review).length!==1 || !("relation" in review)) return;
  if (review.relation==="same") return {action:"refine",...(order ? {order} : {})};
  if (review.relation==="independent") return {action:"lookup",...(order ? {order} : {})};
  if (review.relation==="ambiguous") return {action:"ask",text:"你想修改正在查的内容，还是另外查一份？"};
}
