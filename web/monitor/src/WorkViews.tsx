import { displayName, type FilePage } from "./file-contract";
import { Records } from "./Records";
import { useEffect, useState, type KeyboardEvent, type ReactNode } from "react";
import { request } from "./api";
import { Dialog, Glyph, type Destination } from "./Navigation";
import { auditLabel } from "./audit-labels";

export type Entry = {id:string; unread?:boolean; title:string; compactTitle?:string; detail:string; time?:string; kind:string; target:(query?:string)=>void};
type Nav = (next:Destination)=>void;
export const matchesEntry = (r:Entry,q:string) => [r.title,r.id,r.kind,r.detail].join(" ").toLowerCase().includes(q.trim().toLowerCase());

export function Finder({items, close, openFile}: {
  items:Entry[]; close:()=>void; openFile:((file:{id:string;name:string})=>void)|undefined;
}) {
  const [query,setQuery] = useState("");
  const [files,setFiles]=useState<{query:string;page?:FilePage}>();
  const term=openFile ? query.trim() : "";
  useEffect(()=>{
    if (!term) return;
    const controller=new AbortController();
    const {signal}=controller;
    const timer=window.setTimeout(()=>{
      request<FilePage>("/api/monitor/files?"+new URLSearchParams({view:"recent",q:term}),{signal})
        .then(page=>{if(!signal.aborted)setFiles({query:term,page});})
        .catch(()=>{if(!signal.aborted)setFiles({query:term});});
    },180);
    return ()=>{clearTimeout(timer);controller.abort();};
  },[term]);
  const current=term && files?.query===term ? files : undefined;
  const results = items.filter(r=>matchesEntry(r,query));
  for(const f of current?.page?.items ?? []) {
    const title=displayName(f);
    results.push({id:"file:"+f.id,title,kind:"文件",detail:"文件 · "+(f.task ?? "我添加的"),
      target:()=>openFile?.({id:f.id,name:title})});
  }
  // Exact matches lead. Preserve the existing order for tied matches.
  const exact=(entry:Entry)=>entry.title.toLowerCase()===query.trim().toLowerCase();
  results.sort((a,b)=>Number(exact(b))-Number(exact(a)));
  const run = (r:Entry) => {close();r.target(query.trim());};
  // The dialog focuses its first button (×) when it opens; the cursor belongs in the search box.
  useEffect(()=>{ document.querySelector<HTMLInputElement>(".finder input")?.focus(); },[]);
  // Design (quickFind): a titled dialog, one row per item (title, one line under it, ›), ↑ ↓ to move, Enter to open.
  const move = (e:KeyboardEvent<HTMLElement>) => {
    if (e.nativeEvent.isComposing || (e.key!=="ArrowDown" && e.key!=="ArrowUp")) return;
    e.preventDefault();
    const box=e.currentTarget.closest(".finder")!;
    const rows=[...box.querySelectorAll<HTMLElement>(".finder-results button")];
    const at=rows.indexOf(document.activeElement as HTMLElement);
    const next=at+(e.key==="ArrowDown"?1:-1);
    (next<0 ? box.querySelector<HTMLElement>("input") : rows[Math.min(rows.length-1,next)])?.focus();
  };
  return <Dialog title="查找事项与操作" busy={false} close={close}>
    <div className="finder" onKeyDown={move}>
      <header className="finder-head"><h2>查找事项与操作</h2>
        <button className="drawer-close" aria-label="关闭搜索" onClick={close}>×</button></header>
      <input type="search" aria-label="搜索工作台" maxLength={200} placeholder={openFile?"搜索任务、文件、监控或设置":"搜索异常、监控或页面"} value={query}
        onChange={e=>setQuery(e.target.value)} onKeyDown={e=>{if(e.key==="Enter" && !e.nativeEvent.isComposing && results[0])run(results[0]);}}/>
      <div className="finder-results">{results.map(r=><button key={r.kind+":"+r.id} onClick={()=>run(r)}>
        <span><b>{r.title}</b><small>{r.detail || r.kind}</small></span><Glyph name="right"/></button>)}
      {term && !current ? <p role="status">正在查找文件…</p>
        : current && !current.page ? <p role="alert">文件暂时无法搜索，其他结果仍可打开。</p>
        : !results.length ? <p role="status">没有匹配的记录</p>
        : current?.page?.next && <p>只列出了部分文件，请再输入几个字缩小范围。</p>}</div>
      <small className="finder-keys" aria-hidden="true">↑ ↓ 选择　Enter 打开　Esc 关闭</small>
    </div>
  </Dialog>;
}

export function DeskItem({row,selected,open,rail}:{row:Entry;rail?:boolean;selected?:boolean;open:(id:string)=>void}) {
  return <button type="button" aria-current={selected?"true":undefined} className="desk-item" data-unread={row.unread} onClick={()=>open(row.id)}>
    <i data-kind={row.kind}><Glyph name={row.kind==="风险"?"risk":row.kind==="判不了"?"tasks":"health"}/></i>
    <span title={row.title}><strong>{row.compactTitle ?? row.title}</strong><small>{rail ? row.kind : row.detail}</small></span><time>{row.time}</time>
  </button>;
}

export function Desk({unread,events,mode,navigate,refresh,detail,problem}:{
  unread:Entry[];events:Entry[];mode:"todo"|"events";navigate:Nav;
  refresh:ReactNode;detail:(id:string)=>ReactNode;problem:ReactNode;
}) {
  const [search,setSearch]=useState(false);
  const [filter,setFilter]=useState("");
  const [query,setQuery]=useState("");
  const [page,setPage]=useState(0);
  const [picked,setPicked]=useState(()=>location.hash.split("/")[2] ?? "");
  const list = mode==="todo"?unread:events;
  useEffect(()=>{
    const read = () => {
      setPicked(location.hash.split("/")[2] ?? "");
      setPage(0);
    };
    read();
    window.addEventListener("hashchange",read);
    return ()=>window.removeEventListener("hashchange",read);
  },[mode]);
  const visible = list.filter(r=>matchesEntry(r,query) && (!filter || filter===r.kind));
  // Keep the detail open when the receipt removes its row from the unread list.
  const current=events.find(row=>row.id===picked);
  // An older check or an event beyond the current page still has a real URL.
  const canOpen=!!current || /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(picked);
  const noEvents=!problem && !events.length && !picked && !query && !filter && mode==="events";
  const selectedIndex=visible.findIndex(row=>row.id===picked);
  const index=selectedIndex>=0 ? Math.floor(selectedIndex/5) : Math.min(page,Math.max(0,Math.ceil(visible.length/5)-1));
  const rows=visible.slice(index*5,index*5+5);
  const choose = (id:string) => {
    setPicked(id);
    history.replaceState(null,"","#desk/"+mode+(id?"/"+id:""));
  };
  function reset(){choose("");setPage(0);}
  useEffect(()=>{
    if (selectedIndex>=0) setPage(index);
  },[index,selectedIndex]);
  return <div className={"desk-split"+(canOpen || (picked && !problem)?" picked":"")+(noEvents?" ux-desk-empty":"")}>
    <aside className="desk-list" aria-label="异常列表">
      <div className="desk-tabs">
        <h2>异常</h2>
        <label><input type="checkbox" checked={mode==="todo"} aria-label="只看未查看"
          onChange={e=>navigate(e.target.checked?"todo":"events")}/>只看未查看
          {!problem && <span aria-label={unread.length+" 条未查看"}>{unread.length}</span>}</label>
        <button className="refresh-button" aria-label={search?"清除并收起筛选":"搜索与筛选"} onClick={()=>{
          setSearch(!search);setQuery("");setFilter("");reset();
        }}>{search?"×":<Glyph name="search"/>}</button>{refresh}
      </div>
      {search && <div className="desk-search"><input autoFocus type="search" value={query} placeholder="标题、编号或对象" aria-label="搜索异常"
        onChange={e=>{setQuery(e.target.value);reset();}}/>
        <select aria-label="异常分类" value={filter} onChange={e=>{setFilter(e.target.value);reset();}}>
          <option value="">全部</option>{[...new Set([...list.map(r=>r.kind),filter])].filter(Boolean).map(k=><option key={k}>{k}</option>)}
        </select></div>}
      <div className="desk-queue">
        {problem}
        {rows.map(row=><DeskItem key={row.id} row={row} selected={row===current} open={choose}/>)}
        {!rows.length && !problem && <div className="ux-start">
          <span className="ux-mark"><Glyph name={query||filter?"search":"events"} /></span>
          <h2>{query||filter?"没有匹配项":mode==="todo"?"没有未查看的异常":"还没有异常"}</h2>
          {query||filter ? <button className="text-link" onClick={()=>{setQuery("");setFilter("");reset();}}>清除筛选</button>
            : mode==="todo" ? <button className="text-link" onClick={()=>navigate("events")}>查看全部异常</button>
            : <><p>有异常时会在这里提醒你。日常检查结果可在监控里查看。</p>
              <button className="text-link" onClick={()=>navigate("reviews")}>查看监控</button></>}
        </div>}
      </div>
      {visible.length>5 && <footer><span>{visible.length ? (index*5+1)+"–"+(index*5+rows.length)+" / ":""}共 {visible.length} 条</span>
        {visible.length>5 && <div><button disabled={!index} aria-label="上一页" onClick={()=>{choose("");setPage(index-1);}}>‹</button>
          <button disabled={(index+1)*5>=visible.length} aria-label="下一页" onClick={()=>{choose("");setPage(index+1);}}>›</button></div>}
      </footer>}
    </aside>
    <article className="desk-reader" aria-label="当前详情" key={picked}>
      {canOpen && <button className={"text-button desk-back"+(!current?" history-back":"")} onClick={()=>choose("")}>‹ 返回列表</button>}
      {canOpen ? detail(picked) : !problem && (rows.length>0 || picked) && <div className="desk-empty">
        {picked ? <div role="status">列表中找不到这条异常。<button className="text-link" onClick={()=>choose("")}>返回列表</button></div>
          : "选择一条异常查看详情"}</div>}
    </article>
  </div>;
}

interface AuditRow {id:string; actor:string; action:string; outcome:string; occurredAt:string}
export function Audit({revision}:{revision:number}){
  const [rows,setRows]=useState<AuditRow[]>();
  const [failed,setFailed]=useState(false);
  const [query,setQuery]=useState("");
  useEffect(()=>{
    const controller=new AbortController();
    setFailed(false);
    request<{items:AuditRow[]}>("/api/monitor/health/audit",{signal:controller.signal}).then(data=>{
      if(!controller.signal.aborted)setRows(data.items);
    }).catch(()=>{if(!controller.signal.aborted){setRows(undefined);setFailed(true);}});
    return ()=>controller.abort();
  },[revision]);
  if(failed)return <p role="alert">操作记录读取失败，请刷新重试。</p>;
  if(!rows)return <p role="status">正在读取操作记录…</p>;
  const outcomes:Record<string,string>={ALLOWED:"已允许",DENIED:"已拒绝",FAILED:"失败",SUCCEEDED:"成功"};
  const result=rows.filter(r=>[auditLabel(r.action),r.action,r.actor,r.outcome,outcomes[r.outcome]].join(" ").toLowerCase().includes(query.trim().toLowerCase()));
  return <section className="audit">
    <input type="search" placeholder="搜索最近 100 条操作" aria-label="搜索操作记录" value={query} onChange={e=>setQuery(e.target.value)}/>
    <Records items={result} key={query} size={10}>{items=><div className="record-table audit-list">
    <div className="record-head"><span>操作</span><span>执行人</span><span>结果</span><span>时间</span></div>
    {items.map(row=><div className="record-entry" key={row.id}><span>{auditLabel(row.action)}</span>
      <small>{row.actor}</small><span>{outcomes[row.outcome]??row.outcome}</span>
      <time>{new Date(row.occurredAt).toLocaleString("zh-CN")}</time></div>)}
    </div>}</Records>
    {!result.length && <p>{query.trim() ? "没有匹配的操作记录" : "暂无操作记录"}</p>}
  </section>;
}
