import { useState } from "react";
import type { ChatAction, ChatDecision } from "./chat-contract";

export function displayArgs(input:string,tool:string) {
  const modeNames:Record<string,string>={selective:"按关键词提取",full:"读取全文",summary:"提取摘要"};
  try {
    const data=JSON.parse(input);
    const labels:Record<string,string>={url:"网址",mode:"模式",query:"搜索词",searchPhrase:"检索词",command:"命令",path:"路径"};
    if(data && typeof data==="object" && !Array.isArray(data) && Object.keys(data).length &&
      Object.keys(data).every(key=>Object.hasOwn(labels,key) && typeof data[key]==="string")){
      return <dl>{Object.entries<string>(data).map(([key,value])=>
        <div key={key}><dt>{labels[key]}</dt><dd dir="auto">{tool==="Fetch URL" && key==="mode" && Object.hasOwn(modeNames,value)
          ? modeNames[value]+" ("+value+")" : value}</dd></div>)}</dl>;
    }
  } catch { /* Plain text tool arguments. */ }
  return <pre>{input}</pre>;
}

// Data supplied by a tool is text, never markup or interactive controls.
export function ChatActionCard({action,locked,respond}:{
  action:ChatAction; locked:boolean; respond:(choice:ChatDecision)=>void;
}){
  const [answer,setAnswer]=useState("");
  const actionId=action.id;
  const permission=action.kind==="permission";
  const title=!permission?"需要你补充信息":action.tool==="Fetch URL"?"允许读取网页？":
    action.tool==="web_search"?"允许搜索网页？":"允许本次操作？";
  return <section className="mb-action" aria-label={permission?"工具确认":"补充信息"}>
    <header>
      <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M12 3 4 6v5q0 6 8 10 8-4 8-10V6Z"/><path d="m9 12 2 2 4-5"/></svg>
      <strong>{title}</strong>
      {permission && <code>{action.tool}</code>}
    </header>
    {permission ? <>
      {action.input && <div className="mb-arguments">{displayArgs(action.input,action.tool)}</div>}
      {!action.canAllow && <p>操作参数不完整，暂时无法允许。</p>}
    </> : <>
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
        onClick={()=>respond({actionId,behavior:"allow"})}>仅允许本次</button>
        : <button className="mb-primary" disabled={locked || !answer.trim() || answer.length>4000}
          onClick={()=>respond({actionId,behavior:"answer",message:answer.trim()})}>提交回答</button>}
    </footer>
  </section>;
}
