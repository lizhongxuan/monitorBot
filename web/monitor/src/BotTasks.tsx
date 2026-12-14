import { useEffect, useRef, useState } from "react";
import { request } from "./api";
import type { BotTask, BotTaskLog, BotTaskPage } from "./bot-task";
import "./bot-tasks.css";

const endpoint = "/api/monitor/chats/bot-tasks";
const time = (at: number) => new Date(at).toLocaleString("zh-CN", {hour12:false});

const toolNames: Record<string,string> = {
  browser_agent_browser_open: "打开网页",
  browser_agent_browser_snapshot: "获取网页快照",
  browser_agent_browser_read: "读取网页",
  ask_user: "询问用户",
};
const describeTool = (tool: string) => Object.hasOwn(toolNames, tool) ? toolNames[tool] : tool;
const shortTime = (at: number) => new Date(at).toLocaleString("zh-CN", {
  month:"2-digit", day:"2-digit", hour:"2-digit", minute:"2-digit", hour12:false,
});

function TaskDetail({ task }: { task: BotTask }) {
  const [log, setLog] = useState<BotTaskLog>();
  const [page, setPage] = useState<{before?: string}>({});
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    const {signal} = controller;
    const suffix = page.before ? "?before=" + encodeURIComponent(page.before) : "";
    setLoading(true);
    setFailed(false);
    request<BotTaskLog>(endpoint + "/" + task.id + suffix, {signal}).then(data => {
      if (!signal.aborted) setLog(prev => page.before && prev
        ? {...data, entries:[...data.entries, ...prev.entries]} : data);
    }).catch(() => {
      if (!signal.aborted) { setFailed(true); setLog(undefined); }
    }).finally(() => { if (!signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [task.id, page]);

  const current = log?.task ?? task;
  const tools = log?.entries.filter(e => e.tool) ?? [];
  return <section className="mb-task-detail">
    <h3>{current.title}</h3>
    <div className="mb-line"><span>{current.bot} · {current.state}</span>
      <button disabled={loading} onClick={() => setPage({})}>{failed ? "重试" : "刷新记录"}</button>
    </div>
    <small>编号 {task.id.slice(0,8)}<br />创建于 {time(current.createdAt)}<br />更新于 {time(current.updatedAt)}</small>
    {loading && <p role="status">正在读取执行记录…</p>}
    {failed && <p role="alert">暂时无法读取任务详情，请重试。</p>}
    {log && <>
      <h3>处理过程</h3>
      {log.before && <button disabled={loading} onClick={() => log.before && setPage({before: log.before})}>加载更早记录</button>}
      <ol>{log.entries.map((entry, i) => <li key={i}>
        <small>{time(entry.at)}</small>
        <div>{entry.tool ? describeTool(entry.tool) + " · " + entry.result : entry.label}</div>
      </li>)}</ol>
      {!log.entries.length && <small>暂无处理记录</small>}
      <h3>工具执行 · {tools.length}{log.before && "（已加载）"}</h3>
      {tools.map((entry, i) => <div className="mb-line mb-tool-record" key={i}>
        <div>{entry.tool}<br /><small>{time(entry.at)}</small></div>
        <strong data-result={entry.result}>{entry.result}</strong>
      </div>)}
      {!tools.length && <small>{log.before ? "本页没有工具调用" : "未记录工具调用"}</small>}
    </>}
  </section>;
}

interface Props {
  revision: string | undefined;
  showList: boolean;
  closeList: () => void;
}

export function BotTasks({ revision, showList, closeList }: Props) {
  const [catalog, setCatalog] = useState<BotTaskPage>();
  const [query, setQuery] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [selected, setSelected] = useState<BotTask>();
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const controller = new AbortController();
    const {signal} = controller;
    let timer: number;
    async function load() {
      try {
        if (document.hidden) return;
        const data = await request<BotTaskPage>(endpoint, {signal});
        if (!signal.aborted) setCatalog(data);
      } catch {
        if (!signal.aborted) setCatalog({items:[], warning:"任务读取失败，请刷新重试"});
      } finally {
        if (!signal.aborted) timer = window.setTimeout(load, 20000);
      }
    }
    void load();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [revision, refresh, showList]);

  useEffect(() => {
    const panel = dialog.current;
    if (!panel) return;
    if (!selected && !showList) { panel.close(); return; }
    if (!panel.open) panel.showModal();
    panel.scrollTop = 0;
  }, [selected, showList]);

  const rows = catalog?.items.filter(t => [t.bot,t.title,t.state,t.id.slice(0,8)].join(" ").toLowerCase().includes(query.toLowerCase().trim()));
  const list = <>
    <div className="mb-line mb-task-head">
      <h2>长任务 {catalog && <small>{catalog.items.length}</small>}</h2>
      <button aria-label="刷新长任务" title="刷新长任务" onClick={() => setRefresh(r => r+1)}>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 10a8 8 0 1 0-.7 6M20 4v6h-6" /></svg>
      </button>
    </div>
    {!!catalog?.items.length && <input type="search" aria-label="搜索任务" placeholder="搜索任务、编号或状态" value={query} onChange={e => setQuery(e.target.value)} />}
    {!catalog && <small role="status">正在读取任务…</small>}
    {catalog?.warning && <small role="status">{catalog.warning}</small>}
    {rows && !rows.length && !catalog?.warning && <small>{query ? "没有匹配的任务" : "暂无任务记录"}</small>}
    <div className="mb-task-rows">
      {rows?.map(t => <button key={t.id} data-task={t.id} onClick={() => setSelected(t)}>
        <span title={t.title}>{t.title} <small>#{t.id.slice(0,8)}</small></span>
        <small className="mb-line"><span>{t.bot} · {t.state}</span><time title={time(t.updatedAt)}>{shortTime(t.updatedAt)}</time></small>
      </button>)}
    </div>
  </>;
  const close = () => { setSelected(undefined); closeList(); };
  return <>
    {!showList && <aside aria-label="长任务" className="mb-task-rail">{list}</aside>}
    <dialog ref={dialog} className="mb-dialog mb-task-panel" aria-label={selected ? "任务执行详情" : "长任务"} onCancel={close}
      onClick={e => { if (e.target === e.currentTarget && e.clientX < e.currentTarget.getBoundingClientRect().left) close(); }}>
      <div className="mb-line mb-dialog-head">
        {selected && showList ? <button onClick={() => setSelected(undefined)}>‹ 返回长任务</button>
          : <h2>{selected ? "任务执行详情" : "任务记录"}</h2>}
        <button aria-label="关闭" onClick={close}>×</button>
      </div>
      {selected ? <TaskDetail key={selected.id} task={selected} /> : showList && list}
    </dialog>
  </>;
}
