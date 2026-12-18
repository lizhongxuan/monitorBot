import { SourceDetails } from "./SourceDetails";
import { useEffect, useRef, useState } from "react";
import { MonitorApiError, request } from "./api";
import type { BotTask, BotTaskLog, BotTaskPage, ChatAnchor, TaskActivity, TaskNode } from "./bot-task";
import { Glyph } from "./Navigation";
import "./bot-tasks.css";

const pageSize = 10;
const endpoint = "/api/monitor/chats/bot-tasks";
const time = (at: number) => new Date(at).toLocaleString("zh-CN", {hour12:false});

const toolNames: Record<string,string> = {
  browser_agent_browser_open: "打开网页",
  browser_agent_browser_snapshot: "获取网页快照",
  browser_agent_browser_read: "读取网页",
  "@browser/agent_browser_open": "打开网页",
  "@browser/agent_browser_read": "读取网页",
  "@browser/agent_browser_snapshot": "获取网页快照",
  "Fetch URL": "获取网页",
  kiro_fetch_url: "获取网页",
  web_search: "搜索网页",
  ask_user: "问你",
};
const describeTool = (tool: string) => Object.hasOwn(toolNames, tool) ? toolNames[tool] : tool;
const shortTime = (at: number) => new Date(at).toLocaleString("zh-CN", {
  month:"2-digit", day:"2-digit", hour:"2-digit", minute:"2-digit", hour12:false,
});

const live = (state:string) => ["已派发","执行中","等你决定","等待协作","进度停滞"].includes(state);
const tone = (state:string) => state.includes("失败") ? "error" : ["已完成","已回复"].includes(state) ? "done" :
  ["等你决定","进度停滞","受阻","已达上限"].includes(state) ? "attention" : live(state) ? "live" : "neutral";
function Status({state}:{state:string}) {
  return <span className="task-state" data-tone={tone(state)}>{state === "等你决定" ? "待回复" : state}</span>;
}

function Timeline({entries}:{entries:TaskActivity[]}) {
  return <ol className="task-timeline">{entries.map(e=><li key={e.id} data-result={e.result}>
    <time title={time(e.at)}>{time(e.at)}</time>
    <div>{e.tool && e.label==="调用工具" ? describeTool(e.tool) : e.label}
      {e.result && <strong>{e.result}</strong>}</div>
    {e.tool && (e.tool!==describeTool(e.tool) || e.label!=="调用工具") && <code>{e.tool}</code>}
    {e.target && <p className="task-target">{e.target}</p>}
    {e.summary && e.summary!==e.target && <p>{e.summary}</p>}
    {(e.input!==undefined || e.output!==undefined) && <SourceDetails className="task-io" label={e.input!==undefined && e.output!==undefined?"输入与输出":e.input!==undefined?"输入参数":"工具输出"}>
      {e.input!==undefined && <><b>输入</b><pre>{e.input||"（空）"}</pre></>}
      {e.output!==undefined && <><b>输出</b><pre>{e.output||"（空）"}</pre></>}
    </SourceDetails>}
    {e.clipped && <small>已截断输出，仅显示已记录的部分。</small>}
  </li>)}</ol>;
}

function TaskTree({nodes,selected,select}:{nodes:TaskNode[];selected?:string|undefined;select:(node:TaskNode)=>void}) {
  function branch(parent?:string) {
    const children=nodes.filter(n=>n.parent===parent);
    if (!children.length) return null;
    return <ul>{children.map(n=><li key={n.id}>
      <button aria-pressed={selected===n.id} onClick={()=>select(n)}>
        <span className="mb-line"><b>{n.parent?"子任务":"主任务"} · {n.bot}</b><Status state={n.state}/></span>
        {n.parent && <span>{n.title}</span>}
      </button>
      {branch(n.id)}
    </li>)}</ul>;
  }
  return <div className="task-tree">{branch()}</div>;
}

function NodeTimes({node:n}:{node:TaskNode}) {
  return <div className="task-times">
    {n.scheduledFor!==undefined && <small>计划执行 {time(n.scheduledFor)}</small>}
    {n.startedAt!==undefined ? <small>实际开始 {time(n.startedAt)}</small> :
      n.scheduledFor!==undefined && <small>未记录实际开始时间</small>}
    {n.finishedAt!==undefined && <small>结束 {time(n.finishedAt)}</small>}
    {n.parent && n.awaited===false && live(n.state) && <small>主任务无需等待</small>}
  </div>;
}

function TaskDetail({task,go}:{task:BotTask;go:(origin:ChatAnchor)=>void}) {
  const [log,setLog]=useState<BotTaskLog>();
  const [page,setPage]=useState<{node?:string;before?:string}>({});
  const [loading,setLoading]=useState(true);
  const [error,setError]=useState("");
  const [origin,setOrigin]=useState<ChatAnchor>();
  const current=log?.task ?? task;
  const selected=page.node ?? log?.nodes[0]?.id;
  const chosen=log?.nodes.find(n=>n.id===selected);
  useEffect(()=>{
    const controller=new AbortController();
    const {signal}=controller;
    let timer:number;
    async function load(automatic=false) {
      const query=new URLSearchParams(page);
      if (automatic) query.delete("before");
      if (!automatic) setLoading(true);
      setError("");
      try {
        const data=await request<BotTaskLog>(endpoint+"/"+task.id+"?"+query,{signal});
        if (signal.aborted) return;
        if (data.origin) setOrigin(data.origin);
        else if (!page.node && !page.before && !automatic) setOrigin(undefined);
        setLog(prev=>{
          if (!prev || (!page.before && !automatic)) return data;
          const byId=new Map(prev.entries.map(e=>[e.id,e]));
          for (const e of data.entries) byId.set(e.id,e);
          const merged={...data,entries:[...byId.values()].sort((a,b)=>a.at-b.at)};
          if (automatic) {
            if (prev.before) merged.before=prev.before;
            else delete merged.before;
          }
          return merged;
        });
        if (live(data.task.state) || data.nodes.some(n=>live(n.state))) {
          timer=window.setTimeout(()=>void load(true),10000);
        }
      } catch(e) {
        if (signal.aborted) return;
        // Retest I P2: one failed automatic refresh (a network blip) keeps what was read and tries again.
        if (automatic && !(e instanceof MonitorApiError && e.status < 500)) { timer=window.setTimeout(()=>void load(true),10000); return; }
        setError(e instanceof MonitorApiError && e.status===400 ? "记录位置已失效，请重新读取" :
          e instanceof MonitorApiError && [401,403,404].includes(e.status) ?
          "任务不存在或当前无权查看" : "暂时无法读取任务详情，请重试");
        setLog(undefined);setOrigin(undefined);
      } finally {if (!signal.aborted) setLoading(false);}
    }
    void load();
    return ()=>{controller.abort();window.clearTimeout(timer);};
  },[task.id,page]);
  if (error) return <section className="mb-task-detail"><p role="alert">{error}</p>
    <button onClick={()=>setPage({})}>重试</button></section>;
  const tree=current.kind==="运行" && (log?.nodes.length ?? 0)>1;
  const steps=current.kind==="线程" || current.kind==="运行";
  return <section className="mb-task-detail">
    <div className="mb-line task-top"><Status state={current.state}/><small>{current.kind==="运行" ? current.bot : current.kind+" · "+current.bot}</small>
      <button disabled={loading} onClick={()=>setPage(page.node?{node:page.node}:{})}>刷新记录</button>
    </div>
    <h3>{current.title}</h3>
    <div className="task-verdict" data-tone={tone(current.state)}>
      <b>{current.state==="等你决定"?"待回复":live(current.state)?"当前进度":current.kind==="线程"?"线程状态":"执行结论"}</b>
      <p>{current.summary}</p>
      {current.kind==="计划" && <small>{current.nextRunAt!==undefined?"下次执行 "+time(current.nextRunAt):"未安排下次执行"}</small>}
      {origin && <button onClick={()=>go(origin)}>回到原对话</button>}
    </div>
    <small>更新于 {time(current.updatedAt)} · 编号 {current.id.slice(-8)}</small>
    {log?.warning && <p role="status">{log.warning}</p>}
    {tree && log && <>
      <h4>任务分工 · {log.nodes.length}</h4>
      <TaskTree nodes={log.nodes} selected={selected} select={n=>{
        if (selected===n.id) return;
        const {before:_,...rest}=log; setLog({...rest,entries:[]});
        setPage({node:n.id});
      }}/>
    </>}
    {current.kind==="计划" && log?.nodes.map(n=><section className="task-receipt" key={n.id}>
      <div className="mb-line"><b>{n.title} · {n.bot}</b><Status state={n.state}/></div>
      <NodeTimes node={n}/><p>{n.result}</p>
    </section>)}
    {chosen && current.kind!=="计划" && <>
      {tree && <h4>{chosen.bot} · {chosen.parent?"子任务":"主任务"}详情</h4>}
      <NodeTimes node={chosen}/>
      {!current.summary.includes(chosen.result) && <p className="task-result">{chosen.result}</p>}
    </>}
    {steps && log && <>
      <h4><span>{current.kind==="线程"?"线程活动":"执行过程"}</span> <small>· {log.entries.length} 步</small></h4>
      {log.before && <button disabled={loading} onClick={()=>log.before && setPage({...page,before:log.before})}>加载更早记录</button>}
      <Timeline entries={log.entries}/>
      {!loading && !log.entries.length && <small>暂无可确认的步骤</small>}
    </>}
    {loading && <p role="status">正在读取执行记录…</p>}
  </section>;
}

interface Props {
  go: (origin:ChatAnchor)=>void;
  revision: string | undefined;
  showList: boolean;
  closeList: () => void;
  fold: () => void;
  // Only the dialog: the workbench shows these upstream runs under "活动与用量".
  dialogOnly?: boolean;
}

export function BotTasks({ revision, showList, closeList, fold, go, dialogOnly = false }: Props) {
  const [catalog, setCatalog] = useState<BotTaskPage>();
  const [searching,setSearching] = useState(false);
  const [query, setQuery] = useState("");
  const [limit,setLimit]=useState(pageSize);
  const [refresh, setRefresh] = useState(0);
  const [selected, setSelected] = useState<BotTask>();
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const controller = new AbortController();
    const {signal} = controller;
    let timer: number;
    if (dialogOnly && !showList) return;
    async function load() {
      try {
        if (document.hidden) return;
        const data = await request<BotTaskPage>(endpoint, {signal});
        if (!signal.aborted) {
          setCatalog(data);
          if (!data.items.length && data.warning==="暂未连接任务服务") setSelected(undefined);
        }
      } catch (e) {
        if (!signal.aborted) {
          if (e instanceof MonitorApiError && [401,403].includes(e.status)) setSelected(undefined);
          // Retest I P2: a failed refresh keeps the list it had and says the list may be old.
          setCatalog(prev => prev?.items.length ? { ...prev, warning: "刷新失败，下面是上次读到的任务" } : { items: [], warning: "任务读取失败，请刷新重试" });
        }
      } finally {
        if (!signal.aborted) timer = window.setTimeout(load, 20000);
      }
    }
    void load();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [revision, refresh, showList, dialogOnly]);

  useEffect(() => {
    const panel = dialog.current;
    if (!panel) return;
    if (!selected && !showList) { panel.close(); return; }
    if (!panel.open) panel.showModal();
    panel.scrollTop = 0;
  }, [selected, showList]);

  const rows = catalog?.items.filter(t => [t.bot,t.title,t.state,t.id,t.kind,t.summary,time(t.updatedAt),shortTime(t.updatedAt)].join(" ").toLowerCase().includes(query.toLowerCase().trim()));
  const list = <>
    {!showList && <div className="mb-line mb-task-head">
      <h2>任务 {catalog && <small>{catalog.items.length}</small>}</h2>
      <button aria-label={searching || query ? "清除任务搜索" : "搜索任务"} aria-expanded={searching || !!query}
        onClick={()=>{setSearching(!searching && !query);setQuery("");setLimit(pageSize);}}>
        {searching || query ? "×" : <Glyph name="search"/>}
      </button>
      <button aria-label="收起任务栏" title="收起任务栏" onClick={fold}>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 4h18v16H3zM15 4v16" /></svg>
      </button>
      <button aria-label="刷新任务" title="刷新任务" onClick={() => setRefresh(r => r+1)}>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 10a8 8 0 1 0-.7 6M20 4v6h-6" /></svg>
      </button>
    </div>}
    {(showList || searching || query) && <input autoFocus={!showList} type="search" aria-label="搜索任务" placeholder="搜索任务、编号或状态" value={query} onChange={e => {setQuery(e.target.value);setLimit(pageSize)}} />}
    {!catalog && <small role="status">正在读取任务…</small>}
    {catalog?.warning && <small role="status">{catalog.warning}</small>}
    {rows && !rows.length && !catalog?.warning && <small>{query ? "没有匹配的任务" : "暂无任务记录"}</small>}
    <div className="mb-task-rows" key={query}>
      {rows?.slice(0,limit).map(t => <button key={t.id} data-task={t.id} onClick={() => setSelected(t)}>
        <span title={t.title}>{t.title}</span>
        <small className="mb-line"><span>{t.bot}{t.kind!=="运行" && " · "+t.kind}</span><time title={time(t.updatedAt)}>{shortTime(t.updatedAt)}</time></small>
        <div className="task-preview"><Status state={t.state}/><span>{t.summary}</span></div>
      </button>)}
      {rows && rows.length>limit && <button className="task-more" onClick={()=>setLimit(n=>n+pageSize)}>更多</button>}
    </div>
  </>;
  const close = () => { setSelected(undefined); closeList(); };
  return <>
    {!showList && !dialogOnly && <aside aria-label="任务" className="mb-task-rail">{list}</aside>}
    <dialog ref={dialog} className="mb-dialog mb-task-panel" aria-label={selected ? "任务执行详情" : "任务"} onCancel={close}
      onClick={e => { if (e.target === e.currentTarget && e.clientX < e.currentTarget.getBoundingClientRect().left) close(); }}>
      <div className="mb-line mb-dialog-head">
        {selected ? <button onClick={() => {setSelected(undefined); if (!showList) closeList();}}>‹ 返回任务列表</button>
          : <h2>{dialogOnly ? "活动与用量" : "任务"} {catalog && <small>{catalog.items.length}</small>}</h2>}
        {!selected && <button className="task-reload" onClick={()=>setRefresh(r=>r+1)}>刷新任务</button>}
        <button aria-label="关闭" onClick={close}>×</button>
      </div>
      {selected ? <TaskDetail key={selected.id} task={selected} go={anchor=>{close();go(anchor);}} /> : showList && list}
    </dialog>
  </>;
}
