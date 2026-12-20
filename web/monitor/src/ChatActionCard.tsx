import {answerSet,type Question} from "./question-set";
import { SourceDetails } from "./SourceDetails";
import { useState } from "react";
import type { ChatAction, ChatDecision } from "./chat-contract";
import { describeAction, rawArgs } from "./action-text";

export function displayArgs(input:string,tool:string) {
  const modeNames:Record<string,string>={selective:"按关键词提取",full:"读取全文",summary:"提取摘要"};
  try {
    const data=JSON.parse(input);
    const labels:Record<string,string>={source:"数据源",objectRef:"监控对象",eventKey:"事件",from:"起始时间",to:"截止时间",limit:"最多条数",url:"网址",mode:"模式",query:"搜索词",searchPhrase:"检索词",command:"命令",path:"路径",cwd:"运行位置",workdir:"运行位置",working_directory:"运行位置"};
    if(data && typeof data==="object" && !Array.isArray(data) && Object.keys(data).length &&
      Object.keys(data).every(key=>Object.hasOwn(labels,key) && (typeof data[key]==="string" || (key==="limit" && Number.isInteger(data[key]))))){
      return <dl>{Object.entries<string>(data).map(([key,value])=>
        <div key={key}><dt>{labels[key]}</dt><dd dir="auto">{tool==="Fetch URL" && key==="mode" && Object.hasOwn(modeNames,value)
          ? modeNames[value]+" ("+value+")" : value}</dd></div>)}</dl>;
    }
  } catch { /* Plain text tool arguments. */ }
  return <pre>{input}</pre>;
}

/**
 * R7: a permission request in plain words (who, what, which file or scope, why, what allowing does),
 * with the raw arguments folded and cut. Shared by the chat card and the task confirmation card.
 */
export function ActionSummary({tool,input,who,why}:{tool:string; input:string; who:string; why:string}){
  const d=describeAction(tool,input,who);
  return <div className="mb-action-text">
    <p className="mb-action-head">{d.headline}{d.target && <>：<b dir="auto">{d.target}</b></>}</p>
    <ul>{d.facts.map((f,i)=><li key={i} dir="auto">{f}</li>)}<li>为什么：{why}</li></ul>
    {d.after && <p className="mb-action-after">{d.after}</p>}
    {input && <SourceDetails className="mb-arguments-fold" reviewLabel="查看原始参数" label={<>查看原始参数 · {tool}</>}>
      <div className="mb-arguments">{displayArgs(rawArgs(input),tool)}</div></SourceDetails>}
  </div>;
}

export type QuestionRows = {picked:string[];other:string}[];
export function Questions({questions,locked,submit,initial,onEdit}:{questions:Question[];locked:boolean;submit:(value:string)=>void;
  initial?:QuestionRows|undefined;onEdit?:(rows:QuestionRows)=>void}){
  const [rows,setRows]=useState(()=>initial ?? questions.map(()=>({picked:[] as string[],other:""})));
  const value=JSON.stringify(rows.map(({picked,other})=>other.trim()?[...picked,other.trim()]:picked));
  return <div className="mb-questions">
    {questions.map((q,i)=>{
      const row=rows[i]!;
      const change=(picked:string[],other:string)=>{
        const next=rows.map((r,j)=>j===i?{picked,other}:r);
        setRows(next);
        onEdit?.(next);
      };
      return <fieldset key={i} disabled={locked}>
        <legend>{q.question}{q.multiSelect?"（可多选）":""}{q.optional?"（选填）":""}</legend>
        <div className="mb-options">{q.options.map(({label,description})=>{
          const on=row.picked.includes(label);
          return <button key={label} type="button" aria-pressed={on} onClick={()=>change(
            on?row.picked.filter(x=>x!==label):q.multiSelect?[...row.picked,label]:[label],q.multiSelect?row.other:"")}>
            {label}{description && <small>{description}</small>}</button>;
        })}</div>
        {q.custom && <textarea rows={2} aria-label={`第 ${i+1} 题补充回答`} placeholder="输入回答…" maxLength={2000}
          value={row.other} onChange={e=>change(q.multiSelect?row.picked:[],e.target.value)}/>}
      </fieldset>;
    })}
    <button type="button" className="mb-primary" disabled={locked||!answerSet(questions,value)} onClick={()=>submit(value)}>提交回答</button>
  </div>;
}

// Data supplied by a tool is text, never markup or interactive controls.
export function ChatActionCard({action,locked,respond,draft,who="助手",why="为了处理你刚才这条消息"}:{
  action:ChatAction; draft?:{text?:string;rows?:QuestionRows}; locked:boolean; respond:(choice:ChatDecision)=>void; who?:string; why?:string;
}){
  const [answer,updateAnswer]=useState(draft?.text ?? "");
  const setAnswer=(text:string)=>{ updateAnswer(text); if(draft)draft.text=text; };
  const actionId=action.id;
  const permission=action.kind==="permission";
  const title=!permission?"需要你补充信息":"需要你决定一步操作";
  return <section className="mb-action" aria-label={permission?"工具确认":"补充信息"}>
    <header>
      <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M12 3 4 6v5q0 6 8 10 8-4 8-10V6Z"/><path d="m9 12 2 2 4-5"/></svg>
      <strong>{title}</strong>
    </header>
    {permission ? <>
      <ActionSummary tool={action.tool} input={action.input} who={who} why={why}/>
      {/* The server answers a card it cannot check by itself (R7); an old one left over can only be declined. */}
      {!action.canAllow && <p>这一步的参数不完整，没法核对，只能拒绝。拒绝后它会换个做法或说明做不了。</p>}
    </> : action.questions ? <Questions key={actionId} questions={action.questions} locked={locked}
      initial={draft?.rows} onEdit={rows=>{ if(draft)draft.rows=rows; }}
      submit={message=>respond({actionId,behavior:"answer",message})}/> : <>
      <strong>{action.title}</strong>
      {action.detail && <p>{action.detail}</p>}
      {!!action.options.length && <div className="mb-options">{action.options.map((option,i)=>
        <button key={i} disabled={locked} aria-pressed={answer===option} onClick={()=>setAnswer(option)}>{option}</button>
      )}</div>}
      <textarea rows={2} aria-label="补充回答" placeholder="输入回答…" maxLength={4000}
        value={answer} disabled={locked} onChange={e=>setAnswer(e.target.value)}/>
    </>}
    <footer>
      <button disabled={locked} onClick={()=>respond({actionId,behavior:"deny"})}>{permission?"拒绝":"不回答"}</button>
      {permission ? action.canAllow && <button className="mb-primary" disabled={locked}
        onClick={()=>respond({actionId,behavior:"allow"})}>同意本次</button>
        : !action.questions && <button className="mb-primary" disabled={locked || !answer.trim() || answer.length>4000}
          onClick={()=>respond({actionId,behavior:"answer",message:answer.trim()})}>提交回答</button>}
    </footer>
  </section>;
}
