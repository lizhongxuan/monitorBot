import { useEffect, useRef, useState } from "react";
import { MonitorApiError, request } from "./api";
import { MarkdownReply } from "./MarkdownReply";
import type { UpstreamEntry, UpstreamSession, UpstreamSessionList, UpstreamTranscript } from "./upstream-contract";
import "./bot-tasks.css";
import "./upstream.css";

const endpoint = "/api/monitor/chats/upstream";
const time = (at: number) => new Date(at).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });

// What a tool call did, from the executor's step kind, else its own name.
const ACTIVITY: Record<string, string> = { write: "写文件", edit: "改文件", read: "读文件", shell: "运行命令", web: "搜索网页", fetch: "打开网页", browser: "操作浏览器", search: "搜索" };
const NAMES: Record<string, string> = { "Tool Load": "加载工具", web_search: "搜索网页", "Fetch URL": "打开网页", "Write File": "写文件", "Read File": "读文件", ask_user: "询问用户" };
export const toolLabel = (e: Extract<UpstreamEntry, { kind: "tool" }>) => (e.activity && ACTIVITY[e.activity]) || NAMES[e.name] || e.name;
export function cardLabel(e: Extract<UpstreamEntry, { kind: "card" }>): string {
  const answer = { allow: "已允许", deny: "已拒绝", dismissed: "已关闭", open: "等待确认" }[e.answer];
  return `${e.permission ? "授权" : "确认"} · ${e.title} · ${answer}${e.by === "monitorbot" ? "（MonitorBot 回复）" : e.by === "person" ? "（在助手服务里回复）" : ""}`;
}

function Entry({ e, bot }: { e: UpstreamEntry; bot: string }) {
  const at = <time>{time(e.at)}</time>;
  switch (e.kind) {
    case "sent": return <li className="up-sent">{at}<b>MonitorBot 发给 {bot}</b>
      {e.text.length > 600 ? <details><summary>{e.text.slice(0, 160)}…</summary><pre>{e.text}</pre></details> : <pre>{e.text}</pre>}</li>;
    case "reply": return <li className="up-reply" data-failed={e.failed || undefined}>{at}<b>{bot}{e.final ? " · 回复" : " · 过程"}{e.failed ? "（没成功）" : ""}</b>
      <div className="up-text"><MarkdownReply content={e.text} /></div></li>;
    case "tool": return <li className="up-tool" data-ok={e.ok === undefined ? undefined : String(e.ok)}>{at}
      <b>{toolLabel(e)}{e.ok === false ? " · 失败" : e.ok ? " · 成功" : ""}</b>
      {e.target && <code className="up-target">{e.target}</code>}
      {(e.input !== undefined || e.output !== undefined) && <details><summary>{toolLabel(e) !== e.name ? e.name + " · " : ""}输入与输出</summary>
        {e.input !== undefined && <><small>输入</small><pre>{e.input || "（空）"}</pre></>}
        {e.output !== undefined && <><small>输出</small><pre>{e.output || "（空）"}</pre></>}
        {e.clipped && <small>内容太长，只显示前一部分。</small>}
      </details>}</li>;
    case "card": return <li className="up-card" data-answer={e.answer}>{at}<b>{cardLabel(e)}</b></li>;
    case "note": return <li className="up-note">{at}<span>{e.text}</span></li>;
  }
}

function Transcript({ session }: { session: UpstreamSession }) {
  const [data, setData] = useState<UpstreamTranscript>();
  const [older, setOlder] = useState<UpstreamEntry[]>([]);
  const [cursor, setCursor] = useState<string>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    const controller = new AbortController();
    let timer: number;
    async function load() {
      try {
        const next = await request<UpstreamTranscript>(`${endpoint}/${session.id}`, { signal: controller.signal });
        if (controller.signal.aborted) return;
        setData(next); setError("");
        setCursor(c => c ?? next.before);
        // A running thread is read again every few seconds.
        if (next.session.live) timer = window.setTimeout(() => void load(), 4000);
      } catch (e) {
        if (controller.signal.aborted) return;
        setError(e instanceof MonitorApiError && e.status < 500 ? e.message : "暂时读不到这个上游会话，请稍后重试。");
      } finally { if (!controller.signal.aborted) setLoading(false); }
    }
    void load();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [session.id]);
  async function more() {
    if (!cursor) return;
    setLoading(true);
    try {
      const page = await request<UpstreamTranscript>(`${endpoint}/${session.id}?before=${cursor}`);
      setOlder(o => [...page.entries, ...o]);
      setCursor(page.before);
    } catch { setError("更早的记录读不到了，请关闭后重新打开。"); }
    finally { setLoading(false); }
  }
  const live = data?.session.live ?? session.live;
  const seen = new Set<string>();
  const entries = [...older, ...(data?.entries ?? [])].filter(e => !seen.has(e.id) && !!seen.add(e.id));
  return <section className="up-transcript" aria-label={"上游会话 · " + session.bot}>
    <div className="mb-line up-facts"><span><b>{session.bot}</b> · {session.role}</span>
      {session.model && <small>模型 {session.model}</small>}
      <span className="task-state" data-tone={live ? "live" : "neutral"}>{live ? "正在运行" : "空闲"}</span></div>
    {cursor && <button disabled={loading} onClick={() => void more()}>加载更早记录</button>}
    {error && <p className="mb-error" role="alert">{error}</p>}
    {entries.length ? <ol className="up-entries">{entries.map(e => <Entry key={e.id} e={e} bot={session.bot} />)}</ol>
      : !loading && !error && <p>这个会话还没有记录。</p>}
    {loading && <p role="status">正在读取…</p>}
  </section>;
}

/**
 * The upstream sessions behind the open MonitorBot session (main or sub), and
 * one of them in full: what MonitorBot sent, each reply, tool call and card result.
 */
export function UpstreamSessions({ target, heading, close }: {
  target: { chat: string } | { task: string } | undefined; heading: string; close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [list, setList] = useState<UpstreamSessionList>();
  const [error, setError] = useState("");
  const [picked, setPicked] = useState<UpstreamSession>();
  const query = target ? new URLSearchParams(target as Record<string, string>).toString() : "";
  useEffect(() => {
    const panel = dialog.current;
    if (!panel) return;
    if (!target) { panel.close(); return; }
    if (!panel.open) panel.showModal();
  }, [query]);
  useEffect(() => {
    if (!query) return;
    const controller = new AbortController();
    setList(undefined); setError(""); setPicked(undefined);
    request<UpstreamSessionList>(`${endpoint}?${query}`, { signal: controller.signal })
      .then(l => { setList(l); if (l.items.length === 1) setPicked(l.items[0]); })
      .catch(e => { if (!controller.signal.aborted) setError(e instanceof MonitorApiError && e.status < 500 ? e.message : "本机助手服务连不上，暂时读不到上游会话。"); });
    return () => controller.abort();
  }, [query]);
  const back = list && list.items.length > 1 && picked;
  return <dialog ref={dialog} className="mb-dialog up-dialog" aria-label="上游会话" onCancel={close} onClose={() => target && close()}>
    <div className="mb-line mb-dialog-head">
      {back ? <button onClick={() => setPicked(undefined)}>‹ 返回列表</button> : <h2>上游会话</h2>}
      <button aria-label="关闭" onClick={close}>×</button>
    </div>
    {!picked && <>
      <p className="mb-dialog-note">{heading} 在本机助手服务里实际跑的会话：每条消息、工具调用和确认结果。只读。</p>
      {error && <p className="mb-error" role="alert">{error}</p>}
      {!list && !error && <p role="status">正在读取…</p>}
      {list?.warning && <p role="status">{list.warning}</p>}
      {list && !list.items.length && !error && <p>{list.missing ? `用过的 ${list.missing} 个上游会话已不在助手服务里。` : "还没有上游会话。发出第一条消息或开始执行后，这里就能看到。"}</p>}
      <div className="up-list">{list?.items.map(s => <button key={s.id} onClick={() => setPicked(s)}>
        <span className="mb-line"><b>{s.role} · {s.bot}</b><span className="task-state" data-tone={s.live ? "live" : "neutral"}>{s.live ? "运行中" : "空闲"}</span></span>
        <small>{s.title}{s.model ? " · " + s.model : ""} · {time(s.updatedAt)}</small>
      </button>)}</div>
      {!!list?.missing && !!list.items.length && <small>另有 {list.missing} 个用过的上游会话已不在助手服务里。</small>}
    </>}
    {picked && <Transcript key={picked.id} session={picked} />}
  </dialog>;
}
