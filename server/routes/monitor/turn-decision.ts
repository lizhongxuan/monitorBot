import { canSwitch } from "../../monitor/tool-prefs.ts";
import { UNREAD_FILE } from "./native-run.ts";
import { redactSecrets, SECRET } from "./shared.ts";
import type { TimelineOrder } from "./timeline.ts";

export type WorkItem =
  | { kind:"task"; quote:string; inputs?:number[]; title?:string; ack?:string }
  | { kind:"edit"; quote:string; source:number }
  | { kind:"update"; quote:string; target:number }
  | { kind:"watch"; quote:string; minutes:number }
  | { kind:"monitor"; quote:string; object:string; prior?:string; scope?:string; from?:string; to?:string };

const string = (v:unknown, max:number): v is string =>
  typeof v==="string" && !!v.trim() && v.length<=max && !v.includes("\0");

function workItem(raw:unknown): WorkItem | undefined {
  if (!raw || typeof raw!=="object" || Array.isArray(raw)) return;
  const {kind,quote,target,minutes,object,scope,from,to,prior,inputs,source,title,ack}=raw as Record<string,unknown>;
  if (!string(quote,20000)) return;
  const size=Object.values(raw).filter(v=>v!=null).length;
  if (kind==="task" && size===2+Number(inputs!=null)+Number(title!=null)+Number(ack!=null)) {
    if (inputs!=null && !(Array.isArray(inputs) && inputs.length>0 && inputs.length<=16 &&
        inputs.every(i=>Number.isSafeInteger(i) && i>0) && new Set(inputs).size===inputs.length)) return;
    // Optional presentation only. Never put a paraphrase in quote, sources or the execution spec.
    const copy = (v:unknown, max:number) => string(v,max) && !SECRET.test(v) && !/[\r\n`{}]|https?:|[\/\\]/i.test(v) ? v.trim() : "";
    const name=copy(title,24), receipt=copy(ack,100);
    return {kind,quote,...(inputs ? {inputs} : {}),...(name ? {title:name} : {}),...(receipt ? {ack:receipt} : {})};
  }
  if (kind==="edit" && size===3 && typeof source==="number" && Number.isSafeInteger(source) && source>0)
    return {kind,quote,source};
  if (kind==="update" && size===3 && typeof target==="number" && Number.isSafeInteger(target) && target>0)
    return {kind,quote,target};
  if (kind==="watch" && size===3 && typeof minutes==="number" && Number.isInteger(minutes) && minutes>=1 && minutes<=1440)
    return {kind,quote,minutes};
  if (kind!=="monitor" || !string(object,120) || size!==3+Number(prior!=null)+Number(scope!=null)+Number(from!=null)+Number(to!=null)) return;
  if (prior!=null && !string(prior,600)) return;
  if (scope!=null && !string(scope,240)) return;
  if (from!=null || to!=null) {
    if (!string(from,16) || !string(to,16)) return;
    return {kind,quote,object,...(prior ? {prior} : {}),...(scope ? {scope} : {}),from,to};
  }
  return {kind,quote,object,...(prior ? {prior} : {}),...(scope ? {scope} : {})};
}

// Only an immediately preceding unanswered clarification can provide missing monitor fields.
export function monitorContext(item:Extract<WorkItem,{kind:"monitor"}>, previous?:string) {
  const missing=[item.object,item.scope,item.from,item.to].filter((v):v is string=>!!v && !item.quote.includes(v));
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
    if (item.kind==="monitor" && monitorContext(item,previous)===undefined) return false;
  }
  return true;
}

export type Choice =
  | { action:"file"; view:"preview" | "columns" | "count"; source?:number; start?:number; limit?:number }
  | { action:"work"; items:WorkItem[] }
  | { action:"chat" | "inspect" | "preference" | "revoke" | "list" | "retry" }
  | { action:"access"; tool:string }
  | { action:"pause" | "resume" | "cancel"; target:number; evidence:string }
  | { action:"clarify"; target:number; option?:number }
  | { action:"lookup" | "refine"; order?:TimelineOrder }
  | { action:"new" | "amend" }
  // X20 (S4): when a revise would push the task's accumulated requirement past the cap, the model also returns
  // `consolidated` — the whole requirement rewritten to fit, losing nothing. The server replaces the spec with it.
  | { action:"update"; target:number; delta:string; consolidated?:string }
  | { action:"same"; target:number; evidence?:string }
  | { action:"progress"; target:number }
  | { action:"ask" | "answer"; text:string };

// Model output cannot specify a command, tool, task ID, version, authorization or replacement spec.
export function readChoice(raw: string): Choice | undefined {
  // Allow a trailing explanation, but never pick one of several proposed actions.
  const warning=raw.startsWith(UNREAD_FILE) ? UNREAD_FILE : "";
  const source=raw.slice(warning.length).trim().replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/gi,"");
  if (!source.startsWith("{") || source.includes("\x60\x60\x60")) return;
  let value:unknown;
  try { value=JSON.parse(source.slice(0,source.lastIndexOf("}")+1)); } catch { return; }
  if (!value || typeof value!=="object" || Array.isArray(value)) return;
  const {action,target,text,delta,evidence,order,items,option,tool,view,start,limit,source:fileSource,consolidated}=value as Record<string,unknown>;
  // Some models include unused optional fields as null.
  const size=Object.values(value).filter(v=>v!=null).length;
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
      action==="revoke" || action==="list" || action==="retry") return {action};
  // Memory L0 ① (R0a seg8, 9 of 28 dropped): the planner often sends a preference with its own words in text (sometimes
  // reply). They are not the owner's words and are never shown; the main Bot saves from the message itself. Drop them,
  // and (L0 review 7.8, design: extra fields are ignored) its own topic and value too.
  if (action==="preference" && Object.entries(value).every(([k,v])=>k==="action" || v==null ||
      (["text","reply","topic","value"].includes(k) && typeof v==="string" && v.length<=4000 && !v.includes("\0")))) return {action};
  if (size===2 && action==="work" && Array.isArray(items) && items.length>0 && items.length<=12) {
    const plan=items.map(workItem);
    if (plan.every((entry):entry is WorkItem=>!!entry)) return {action,items:plan};
    return;
  }
  if (size===2 && action==="access" && typeof tool==="string" && canSwitch(tool)) return {action,tool};
  if (action==="lookup" || action==="refine") {
    if (size===1) return {action};
    if (size===2 && (order==="asc" || order==="desc")) return {action,order};
    return;
  }
  if (typeof target==="number" && Number.isSafeInteger(target) && target>=1) {
    if (size===3 && (action==="pause" || action==="resume" || action==="cancel") && string(evidence,2000))
      return {action,target,evidence};
    if (action==="clarify") {
      if (size===2) return {action,target};
      if (size===3 && typeof option==="number" && Number.isSafeInteger(option) && option>0) return {action,target,option};
      return;
    }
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
  // Review #5/B: ask / answer carry only text; extra irrelevant fields are ignored, not failed.
  if ((action==="ask" || action==="answer") && typeof text==="string" && text.trim() && text.length<=4000 && !text.includes("\0"))
    return {action,text:(action==="answer" ? warning : "")+redactSecrets(text.trim())};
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
