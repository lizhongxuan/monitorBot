import { Records } from "./Records";
import { useEffect, useState, type ReactNode } from "react";
import { request } from "./api";
import { Dialog, Glyph, SectionTabs, type Destination } from "./Navigation";

export type Entry = {id:string; title:string; compactTitle?:string; detail:string; time?:string; kind:string; target:()=>void};
type Nav = (next:Destination)=>void;
const matches = (r:Entry,q:string) => [r.title,r.id,r.kind,r.detail].join(" ").toLowerCase().includes(q.trim().toLowerCase());

export function Finder({items, close}: {items:Entry[];close:()=>void}) {
  const [query,setQuery] = useState("");
  const results = items.filter(r=>matches(r,query));
  const run = (r:Entry) => {close();r.target();};
  return <Dialog title="工作台搜索" busy={false} close={close}>
    <div className="finder">
      <div className="mb-line"><Glyph name="search"/>
        <input type="search" aria-label="搜索工作台" placeholder="搜索页面、事件、监控或需求" value={query}
          onChange={e=>setQuery(e.target.value)} onKeyDown={e=>{if(e.key==="Enter" && !e.nativeEvent.isComposing && results[0])run(results[0]);}}/>
        <button className="drawer-close" aria-label="关闭搜索" onClick={close}>×</button>
      </div>
      <div>{results.map(r=><button key={r.id} onClick={()=>run(r)}><span>{r.title}</span><small>{r.kind}</small></button>)}
      {!results.length && <p>没有匹配的记录</p>}</div>
    </div>
  </Dialog>;
}

export function Guide({canChat,go,close}: {canChat:boolean;go:Nav;close:()=>void}) {
  const links: [Destination,string,string][] = [
    ["chat","Bot 对话","直接提问，或从右侧任务查看执行记录。需要提醒时选择“设置提醒”。"],
    ["events","处理台","核对告警证据和通知。处理人员可记录跟进情况并复评。"],
    ["reviews","监控","查看监控状态。通过 Bot 对话登记需求，在监控需求发起试跑。"],
    ["health","系统健康","检查采集情况、任务积压和通知回执。"],
  ];
  return <Dialog title="使用指南" busy={false} close={close}>
    <div className="finder"><div className="mb-line"><h2>使用指南</h2><button className="drawer-close" aria-label="关闭指南" onClick={close}>×</button></div>
      <div>{links.filter(([v])=>v!=="chat"||canChat).map(([v,name,hint])=>
        <button key={v} onClick={()=>{close();go(v);}}><span><strong>{name}</strong><small>{hint}</small></span>›</button>)}</div>
    </div>
  </Dialog>;
}

export function Desk({todo,events,mode,canChat,navigate,refresh,detail,problem}:{
  todo:Entry[];events:Entry[];mode:"todo"|"events";canChat:boolean;navigate:Nav;
  refresh:ReactNode;detail:(row:Entry)=>ReactNode;problem:ReactNode;
}) {
  const [search,setSearch]=useState(false);
  const [filter,setFilter]=useState("");
  const [query,setQuery]=useState("");
  const [page,setPage]=useState(0);
  const [picked,setPicked]=useState(()=>location.hash.split("/")[2] ?? "");
  const list = mode==="todo"?todo:events;
  const visible = list.filter(r=>matches(r,query) && (!filter || filter===r.kind));
  const [narrow,setNarrow]=useState(()=>matchMedia("(max-width:760px)").matches);
  // Desktop opens the first row automatically. Keep it selected when polling
  // prepends another alert, so the operator's unsaved note stays on its event.
  const [implicit,setImplicit]=useState("");
  const selectedIndex=visible.findIndex(row=>row.id===(picked || (narrow ? "" : implicit)));
  const selection=visible[selectedIndex];
  const index=selectedIndex>=0 ? Math.floor(selectedIndex/5) : Math.min(page,Math.max(0,Math.ceil(visible.length/5)-1));
  const rows=visible.slice(index*5,index*5+5);
  const current=selection ?? rows[0];
  useEffect(()=>{
    if (!narrow && !picked) setImplicit(current?.id ?? "");
  },[narrow,picked,current?.id]);
  const choose = (id:string) => {
    setImplicit("");
    setPicked(id);
    history.replaceState(null,"","#desk/"+mode+(id?"/"+id:""));
  };
  function reset(){choose("");setPage(0);}
  useEffect(()=>{
    const mq = matchMedia("(max-width:760px)");
    const changed=()=>setNarrow(mq.matches);
    mq.addEventListener("change",changed);
    return ()=>mq.removeEventListener("change",changed);
  },[]);
  useEffect(()=>{
    if (selectedIndex>=0) setPage(index);
  },[index,selectedIndex]);
  return <div className={"desk-split"+(selection?" picked":"")}>
    <aside className="desk-list" aria-label="处理列表">
      <div className="desk-tabs">
        <SectionTabs view={mode} navigate={navigate} count={todo.length} canChat={canChat} canAudit={false}/>
        <button className="refresh-button" aria-label={search?"清除并收起筛选":"搜索与筛选"} onClick={()=>{
          setSearch(!search);setQuery("");setFilter("");reset();
        }}>{search?"×":<Glyph name="search"/>}</button>{refresh}
      </div>
      {search && <div className="desk-search"><input type="search" value={query} placeholder="标题、编号或对象" aria-label="搜索处理列表"
        onChange={e=>{setQuery(e.target.value);reset();}}/>
        <select aria-label="处理分类" value={filter} onChange={e=>{setFilter(e.target.value);reset();}}>
          <option value="">全部</option>{[...new Set([...list.map(r=>r.kind),filter])].filter(Boolean).map(k=><option key={k}>{k}</option>)}
        </select></div>}
      <div className="desk-queue">
        {problem}
        {rows.map(row=><button key={row.id} aria-current={row===current&&(!narrow||selection)?"true":undefined} className="desk-item" onClick={()=>choose(row.id)}>
          <i data-kind={row.kind}><Glyph name={row.kind==="审核"?"requests":row.kind==="权限"?"capabilities":row.kind==="风险"?"risk":"health"}/></i>
          <span title={row.title}><strong>{row.compactTitle ?? row.title}</strong><small>{row.detail}</small></span><time>{row.time}</time>
        </button>)}
        {!rows.length && !problem && <div className="desk-empty">{query||filter?"没有匹配项":mode==="todo"?"待办已清空":"暂无事件"}
          {mode==="todo" && <button className="text-button" onClick={()=>navigate("events")}>查看全部事件</button>}</div>}
      </div>
      {visible.length>5 && <footer><span>{visible.length ? (index*5+1)+"–"+(index*5+rows.length)+" / ":""}共 {visible.length} 条</span>
        {visible.length>5 && <div><button disabled={!index} aria-label="上一页" onClick={()=>{choose("");setPage(index-1);}}>‹</button>
          <button disabled={(index+1)*5>=visible.length} aria-label="下一页" onClick={()=>{choose("");setPage(index+1);}}>›</button></div>}
      </footer>}
    </aside>
    <article className="desk-reader" aria-label="当前详情" key={current?.id}>
      <button className="text-button desk-back" onClick={()=>choose("")}>‹ 返回列表</button>
      {current && (!narrow||selection) ? detail(current) : <div className="desk-empty">{rows.length?"选择一条记录查看详情":"暂无可显示的详情"}</div>}
    </article>
  </div>;
}

interface AuditRow {id:string; actor:string; action:string; outcome:string; occurredAt:string}
const actions: Record<string,string>={
  "collector.poll":"定时采集","request.create":"登记需求","request.trial":"试跑需求","gap.recheck":"复检缺口",
  "rule.review":"审核规则","collector.review":"审核采集方式","capability.create":"登记能力","chat.access":"访问对话",
  "connection.evaluate":"研判连接风险","connection.enable":"验证并启用监控","connection.simulate":"生成示例告警",
  "connection.simulateRecovery":"模拟成功连接","connection.resume":"恢复监控","connection.edit":"修改监控",
  "notification.delivery.delivered":"通知已送达","notification.delivery.started":"开始发送通知","notification.delivery.failed":"通知发送失败",
  "chat.demand":"对话登记需求","chat.submitted":"提交对话","chat.refreshed":"更新对话结果",
  "chat.response.claimed":"受理单次操作","chat.response.checked":"核对操作结果","chat.search":"网页搜索","chat.profile":"助手介绍",
  "chat.send":"发送消息","bot_api.attempt_reserved":"预留助手调用额度",
  "connection.new":"新建连接监控","connection.activate":"启用连接监控","connection.pause":"暂停连接监控",
  "connection.approveRule":"审核连接规则","connection.approveCollector":"审核连接采集方式",
};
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
  const result=rows.filter(r=>[actions[r.action],r.action,r.actor,r.outcome,outcomes[r.outcome]].join(" ").toLowerCase().includes(query.trim().toLowerCase()));
  return <section className="audit">
    <input type="search" placeholder="搜索最近 100 条操作" aria-label="搜索操作记录" value={query} onChange={e=>setQuery(e.target.value)}/>
    <Records items={result} key={query} size={10}>{items=><div className="record-table audit-list">
    <div className="record-head"><span>操作</span><span>执行人</span><span>结果</span><span>时间</span></div>
    {items.map(row=><div className="record-entry" key={row.id}><span>{Object.hasOwn(actions,row.action)?actions[row.action]:row.action}</span>
      <small>{row.actor}</small><span>{outcomes[row.outcome]??row.outcome}</span>
      <time>{new Date(row.occurredAt).toLocaleString("zh-CN")}</time></div>)}
    </div>}</Records>
    {!result.length && <p>暂无匹配的操作记录</p>}
  </section>;
}
