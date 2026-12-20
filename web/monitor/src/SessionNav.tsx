import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { DeskItem, matchesEntry, type Entry } from "./WorkViews";
import { request, chatApi, MonitorApiError, MonitorConnectionError } from "./api";
import type { ChatSummary } from "./chat-contract";
import { readDraft, saveDraft } from "./draft-storage";
import type { PendingView } from "./pending-contract";
import type { SessionList, SessionView, TaskCounts, TaskView } from "./task-contract";
import { taskApi } from "./task-api";
import { batchLabel, buildSubRows, conversationRows, countTasks, goalBatches, mergeTasks, matchRow, recentRows, rowBot, rowLine, rowMeta, shiftCounts, taskRows, taskStepText, NO_SESSIONS, NO_TASKS, type SubFilter, type SubRow } from "./sessions";

const pollMs = 5000;
// While a pause waits for its receipt, read changes faster so the button and
// counters follow the executor within a couple of seconds.
const fastPollMs = 1500;
// shortcut: lists are read up to these page counts (100 sessions, 50 legacy
// chats); add incremental paging when a member has more.
const sessionPages = 10, legacyPages = 5;

export const clock = (value: string) => {
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) return "";
  const today = new Date().toDateString() === at.toDateString();
  return at.toLocaleString("zh-CN", today ? { hour: "2-digit", minute: "2-digit", hour12: false }
    : { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
};

export interface SessionData {
  rows: SubRow[];
  taskEntries: SubRow[];
  tasks: TaskView[];
  counts: TaskCounts;
  main: SessionView | null;
  mainNativeBot: string | undefined;
  loaded: boolean;
  warning: { tasks: boolean; sessions: boolean; offline: boolean } | null;
  reload: () => void;
  // A command or confirmation answer returned this task: show it now.
  apply: (task: TaskView) => void;
  // Read GET /tasks?since= right away instead of waiting for the next round.
  poke: () => void;
}

export function useSessionData(visible: boolean, mainId: string | null, mainName: string, revoke: (e: unknown) => void, revision: unknown): SessionData {
  const [tasks, setTasks] = useState<TaskView[]>([]);
  const [counts, setCounts] = useState<TaskCounts>();
  const [sessions, setSessions] = useState<SessionList>({ main: null, items: [] });
  const [legacy, setLegacy] = useState<ChatSummary[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [warning, setWarning] = useState<SessionData["warning"]>(null);
  const [tick, setTick] = useState(0);
  const known = useRef(new Set<string>());
  const tasksRef = useRef<TaskView[]>([]);
  tasksRef.current = tasks;
  const pokeRef = useRef<() => void>(() => undefined);

  async function readSessions(signal: AbortSignal) {
    let page = await taskApi.sessions(undefined, signal);
    const items = [...page.items];
    for (let i = 1; page.nextCursor && i < sessionPages; i++) {
      page = await taskApi.sessions(page.nextCursor, signal);
      items.push(...page.items);
    }
    return { main: page.main, items };
  }
  async function readLegacy() {
    let page = await chatApi.list();
    const items = [...page.items];
    for (let i = 1; page.nextCursor && i < legacyPages; i++) {
      page = await chatApi.list(page.nextCursor);
      items.push(...page.items);
    }
    return items;
  }

  useEffect(() => {
    if (!visible) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number;
    let round = 0;
    let cursor: string | undefined;
    const fail = (errors: unknown[], issue: NonNullable<SessionData["warning"]>) => {
      if (signal.aborted) return;
      // A successful delta cannot prove a failed session list is current. Retry all sources next round.
      cursor = undefined;
      const auth = errors.find(e => e instanceof MonitorApiError && [401, 403].includes(e.status));
      if (auth) { revoke(auth); setWarning(null); return; }
      setWarning(issue);
    };
    async function full() {
      const [t, s, l] = await Promise.allSettled([taskApi.changes(undefined, signal), readSessions(signal), readLegacy()]);
      if (signal.aborted) return;
      if (t.status === "fulfilled") {
        cursor = t.value.cursor;
        setTasks(t.value.items);
        setCounts(t.value.counts);
      }
      if (s.status === "fulfilled") {
        setSessions(s.value);
        known.current = new Set(s.value.items.map(i => i.id));
      }
      if (l.status === "fulfilled") setLegacy(l.value);
      const errors = [t, s, l].flatMap(r => r.status === "rejected" ? [r.reason] : []);
      if (errors.length) fail(errors, {
        tasks: t.status === "rejected", sessions: s.status === "rejected" || l.status === "rejected",
        offline: errors.length === 3 && errors.every(e => e instanceof MonitorConnectionError),
      });
      else setWarning(null);
      setLoaded(true);
    }
    let running = false, wanted = false;
    async function poll(initial = false) {
      if (signal.aborted) return;
      running = true;
      let readingSessions = false;
      try {
        if (!initial && document.hidden) return;
        // Every sixth round rereads everything; otherwise only task changes.
        if (!cursor || (++round % 6 === 0 && !tasksRef.current.some(t => t.status === "PAUSING"))) { await full(); return; }
        const next = await taskApi.changes(cursor, signal);
        if (signal.aborted) return;
        cursor = next.cursor;
        if (next.items.length) setTasks(current => mergeTasks(current, next.items));
        setCounts(next.counts);
        if (next.items.some(t => t.sessionId && !known.current.has(t.sessionId))) {
          readingSessions = true;
          const s = await readSessions(signal);
          if (signal.aborted) return;
          setSessions(s);
          known.current = new Set(s.items.map(i => i.id));
        }
      } catch (e) {
        fail([e], { tasks: !readingSessions, sessions: readingSessions, offline: !readingSessions && e instanceof MonitorConnectionError });
      }
      finally {
        running = false;
        if (!signal.aborted) timer = window.setTimeout(() => void poll(), wanted ? 0 : next());
        wanted = false;
      }
    }
    const next = () => tasksRef.current.some(t => t.status === "PAUSING") ? fastPollMs : pollMs;
    const requestPoll = () => {
      if (signal.aborted) return;
      if (running) { wanted = true; return; }
      window.clearTimeout(timer);
      timer = window.setTimeout(() => void poll(), 0);
    };
    pokeRef.current = () => { if (cursor) requestPoll(); };
    const wake = () => { if (!document.hidden && !cursor && !running) requestPoll(); };
    document.addEventListener("visibilitychange", wake);
    void poll(true);
    return () => { controller.abort(); window.clearTimeout(timer); document.removeEventListener("visibilitychange", wake); };
  }, [visible, tick, revision]);

  const currentMainId = mainId ?? sessions.main?.id ?? null;
  const mainNativeBot = legacy.find(c => c.id === currentMainId)?.nativeBot;
  const taskEntries = buildSubRows({ tasks, sessions: sessions.items, legacy, mainId: currentMainId, mainName });
  const apply = (task: TaskView) => {
    const before = tasksRef.current.find(t => t.id === task.id);
    if (before && (Date.parse(before.updatedAt) || 0) > (Date.parse(task.updatedAt) || 0)) return;
    tasksRef.current = mergeTasks(tasksRef.current, [task]);
    setTasks(tasksRef.current);
    setCounts(c => c && shiftCounts(c, before, task));
  };
  return { rows: conversationRows(taskEntries), taskEntries, tasks, counts: counts ?? countTasks(tasks), main: sessions.main, mainNativeBot, loaded, warning, reload: () => setTick(n => n + 1),
    apply, poke: () => pokeRef.current() };
}

// goal: PA-21, only this hand-over's sub-sessions ("" = all).
export interface SideUi { alerts?: boolean; q: string; filter: SubFilter; goal: string }
export function useSideUi(scope: string) {
  const key = scope + "side";
  const [ui, setUi] = useState<SideUi>(() => {
    try {
      const saved = JSON.parse(readDraft(key)) as Partial<SideUi>;
      return { alerts: saved.alerts === true, q: typeof saved.q === "string" ? saved.q.slice(0, 80) : "",
        // P1-7: filter is only "which group to scroll to" now; a reload starts at the top.
        filter: "all",
        // Review P2-4: "only this hand-over" is for this visit; a reload opens the whole list.
        goal: "" };
    } catch { return { q: "", filter: "all", goal: "" }; }
  });
  const update = (change: Partial<SideUi>) => setUi(current => {
    const next = { ...current, ...change };
    const { goal: _goal, ...kept } = next;
    saveDraft(key, JSON.stringify(kept));
    return next;
  });
  return [ui, update] as const;
}

/** Design (subRow): a sub-session in the left column shows three things: its name, its time and the Bot it belongs to. */
function Row({ row, current, open, mainName }: { row: SubRow; current: boolean; open: (row: SubRow) => void; mainName: string }) {
  const meta = rowMeta(row), bot = rowBot(row, mainName), at = clock(row.updatedAt);
  return <button className="mb-sub-row" data-row={row.id} data-state={meta.label} aria-current={current ? "page" : undefined} title={row.title}
    aria-label={[row.title, bot, at].filter(Boolean).join(" · ")} onClick={() => open(row)}>
    <span className="sub-dot" data-tone={meta.tone} aria-hidden="true" />
    <span className="sub-text">
      <span className="sub-row-head"><strong>{row.title}</strong>{at && <time>{at}</time>}</span>
      <span className="sub-meta"><span>{bot}</span></span>
    </span>
  </button>;
}

const magnifier = <path d="M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0M15 15l6 6" />;
const cross = <path d="M6 6l12 12M18 6L6 18" />;

/** The magnifier searches the active list. Esc clears the search and returns focus. */
export function TaskListHead({ q, setQ, heading, alerts = false, files = false, reviewing = false, onSearch }: {
  alerts?: boolean; files?: boolean; reviewing?: boolean; onSearch?: () => void; q: string; setQ: (q: string) => void; heading: ReactNode
}) {
  const label = files ? "搜索文件" : alerts ? "搜索异常" : "搜索任务";
  const [searching, setSearching] = useState(!!q);
  const box = useRef<HTMLInputElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const previous = useRef(label);
  useEffect(() => {
    if (previous.current !== label) {
      previous.current = label;
      setSearching(!!q);
    }
  }, [label, q]);
  useEffect(() => { if (searching) box.current?.focus(); }, [searching]);
  const close = () => { setSearching(false); if (q) setQ(""); requestAnimationFrame(() => toggle.current?.focus()); };
  return <>
    <div className="mb-line rail-title task-head">{heading}
      {!reviewing && <button ref={toggle} type="button" className="icon-button task-search-toggle" aria-label={searching ? "收起搜索" : label} aria-expanded={searching}
        onClick={() => { if (searching) close(); else { onSearch?.(); setSearching(true); } }}><svg aria-hidden="true" viewBox="0 0 24 24">{searching ? cross : magnifier}</svg></button>}
    </div>
    {!reviewing && searching && <div className="task-search">
      <input ref={box} type="search" placeholder={files ? "搜索文件名、显示名或任务" : alerts ? "搜索未查看的异常（Esc 收起）" : "搜索任务、子 Bot 或状态（Esc 收起）"} aria-label={label} value={q} maxLength={80}
        onChange={e => setQ(e.target.value)}
        onKeyDown={e => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); } }} />
    </div>}
  </>;
}

/** One list for the task page and the main and sub-session rails. */
function useIdleMark() {
  const [days, setDays] = useState(0);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    let controller: AbortController | undefined;
    const refresh = () => {
      if (document.hidden) return;
      setNow(Date.now());
      controller?.abort();
      controller = new AbortController();
      const { signal } = controller;
      request<{ days: number }>("/api/monitor/bot-config/idle", { signal })
        .then(result => { if (!signal.aborted) setDays(result.days); })
        .catch(() => { if (!signal.aborted) setDays(0); });
    };
    refresh();
    const timer = setInterval(refresh, 60_000);
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("monitor-idle-days", refresh);
    return () => {
      controller?.abort();
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("monitor-idle-days", refresh);
    };
  }, []);
  return (row: SubRow) => days > 0 && !row.stopped && (row.status === "NEEDS_CONFIRM" || row.status === "QUEUED")
    && !!row.progressAt && now - Date.parse(row.progressAt) >= days * 86400000;
}

export function TaskList({ rows, q, currentTask, openRow, loaded }: {
  rows: readonly SubRow[]; q: string; loaded: boolean;
  currentTask?: string | undefined; openRow: (row: SubRow) => void;
}) {
  const idle = useIdleMark();
  if (!loaded) return <small role="status" className="sub-loading">正在读取任务…</small>;
  if (!rows.length) return <div className="sub-empty"><p>{q.trim() ? "没有符合条件的任务" : NO_TASKS}</p></div>;
  return rows.map(row => {
    const meta = rowMeta(row), line = (idle(row) ? "长期无活动 · " : "") + rowLine(row), time = clock(row.updatedAt);
    return <button key={row.id} type="button" className="task-row" data-group={meta.group} data-row={row.id}
      aria-current={row.id === currentTask ? "true" : undefined} title={row.title} onClick={() => openRow(row)}>
      <span className="sub-text"><span className="task-row-head"><strong>{row.title}</strong>
        <time dateTime={time ? row.updatedAt : undefined} title="更新时间">{time || "时间未知"}</time></span>
        <span className="task-row-head"><span className="sub-meta task-now-line" title={line}>{line}</span>
          <span className="pill" data-tone={meta.tone}>{meta.label}</span></span></span>
    </button>;
  });
}

/** Counts come from the unfiltered rows, including while searching. */
export function TaskRail({ data, ui, setUi, pending, currentTask, openRow, unread, eventProblem, openEvent, showList, reviews, files }: {
  data: SessionData; ui: SideUi; setUi: (change: Partial<SideUi>) => void; pending?: PendingView | undefined;
  currentTask?: string | undefined; openRow: (row: SubRow) => void;
  unread: readonly Entry[]; eventProblem: ReactNode; openEvent: (id: string) => void;
  showList: () => void;
  reviews: { available: boolean; selected: boolean; unread: number; open: () => void; content: ReactNode };
  files: { selected: boolean; disabled: boolean; open: () => void; content: (q: string, clear:()=>void) => ReactNode };
}) {
  const panel = useId();
  const [fileQuery, setFileQuery] = useState("");
  const tasks = taskRows(data.taskEntries, pending?.items);
  const running = data.loaded && !data.warning ? tasks.filter(r => rowMeta(r).running).length : null;
  const alerts = !reviews.selected && !files.selected && !!ui.alerts;
  const entries = alerts ? unread.filter(r => matchesEntry(r, ui.q)) : [];
  function tab(isAlerts: boolean, title: string, hint: string, count: number | null) {
    const selected = !reviews.selected && !files.selected && alerts === isAlerts;
    const description = hint + " " + (count ?? "未知");
    return <button type="button" role="tab" aria-selected={selected} aria-controls={selected ? panel : undefined} tabIndex={selected ? 0 : -1}
      title={description} aria-label={title + "，" + description}
      onClick={() => {
        if (selected) return;
        if (files.selected || reviews.selected) showList();
        if (isAlerts !== !!ui.alerts) setUi({ alerts: isAlerts, q: "" });
      }}>
      {title}<span className="count">{count ?? "—"}</span>
    </button>;
  }
  function moveTab(e: KeyboardEvent<HTMLDivElement>) {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
    e.preventDefault();
    const buttons = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>("button:enabled"));
    const current = buttons.indexOf(e.target as HTMLButtonElement);
    const next = buttons[e.key === "Home" ? 0 : e.key === "End" ? buttons.length - 1 :
      (current + (e.key === "ArrowRight" ? 1 : -1) + buttons.length) % buttons.length];
    next?.focus();
    next?.click();
  }
  const heading = <div className="rail-tabs" role="tablist" aria-label={reviews.available ? "任务、异常、审核与文件" : "任务、异常与文件"} onKeyDown={moveTab}>
    {tab(false, "任务", "运行中", running)}
    {tab(true, "异常", "未查看", eventProblem ? null : unread.length)}
    {reviews.available && <button type="button" role="tab" className="review-tab" aria-selected={reviews.selected}
      aria-controls="chat-reviews" tabIndex={reviews.selected ? 0 : -1} onClick={reviews.open}>
      审核{reviews.unread > 0 && <span className="count" aria-live="polite" title={reviews.unread + " 条未读"}>
        {reviews.unread}<span className="sr-only"> 条未读</span></span>}
    </button>}
    <button type="button" role="tab" aria-selected={files.selected} aria-controls={files.selected ? panel : undefined} tabIndex={files.selected ? 0 : -1}
      disabled={files.disabled} onClick={files.open}>文件</button>
  </div>;
  return <section className="rail-group rail-tasks">
    <TaskListHead q={files.selected ? fileQuery : ui.q} setQ={q => files.selected ? setFileQuery(q) : setUi({ q })}
      heading={heading} alerts={alerts} files={files.selected} reviewing={reviews.selected} onSearch={() => { if (files.selected) files.open(); }} />
    {reviews.content}
    {reviews.selected ? null : files.selected ? <div id={panel} role="tabpanel" aria-label="对话文件" className="file-panel">
      {files.content(fileQuery,()=>setFileQuery(""))}
    </div> : <div id={panel} role="tabpanel" aria-label={alerts ? "未查看的异常" : "任务列表"} className="task-groups rail-groups">
      {alerts ? eventProblem || (entries.length
        ? entries.map(row => <DeskItem key={row.id} row={row} open={openEvent} rail />)
        : <div className="sub-empty"><p>{ui.q.trim() ? "没有符合条件的异常" : "没有未查看的异常"}</p></div>)
        : <TaskList rows={tasks.filter(r => matchRow(r, ui.q))} q={ui.q}
            currentTask={currentTask} openRow={openRow} loaded={data.loaded && (!data.warning || tasks.length > 0)} />}
    </div>}
  </section>;
}

export function SessionSide({ data, ui, setUi, mainName, onMain, mainCurrent, currentId, open, settings, records, locked, stopGoal, waiting = 0, onNew, creating = false }: {
  data: SessionData; ui: SideUi; setUi: (change: Partial<SideUi>) => void; mainName: string; mainCurrent: boolean;
  currentId: string | undefined; onMain: () => void; open: (row: SubRow) => void; settings: () => void; records: ReactNode; locked: boolean;
  /** 2026-12-17: the 「+」 that opens a new session with the main Bot (only in the 子会话 list). */
  onNew?: () => void; creating?: boolean;
  stopGoal?: (goalId: string) => Promise<string>;
  /** D1: the one 待回复 number, on the main entry. */
  waiting?: number;
}) {
  const { rows } = data;
  // PA-21: a 这次交办 link (from its result line) shows only that hand-over; a goal no longer listed shows the whole list.
  const batch = ui.goal ? goalBatches(rows).find(b => b.id === ui.goal) : undefined;
  const shown = recentRows(batch ? rows.filter(r => r.goal?.id === batch.id) : rows);
  const nav = useRef<HTMLDivElement>(null);
  const [stopping, setStopping] = useState(false);
  const inFlight = useRef(false);
  const [stopNote, setStopNote] = useState("");
  useEffect(() => setStopNote(""), [ui.goal]);
  async function stop(id: string) {
    // A double click sends one stop (the ref is set before React re-renders).
    if (!stopGoal || inFlight.current) return;
    inFlight.current = true;
    setStopping(true);
    try { setStopNote(await stopGoal(id)); } finally { inFlight.current = false; setStopping(false); }
  }
  // ↑ ↓ move between entries, like the design's sidebar.
  function keys(e: KeyboardEvent<HTMLDivElement>) {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const items = [...e.currentTarget.querySelectorAll<HTMLElement>(".mb-main-entry,.mb-sub-row")].filter(el => el.offsetParent);
    const at = items.indexOf(document.activeElement as HTMLElement);
    if (at < 0) return;
    e.preventDefault();
    items[Math.max(0, Math.min(items.length - 1, at + (e.key === "ArrowDown" ? 1 : -1)))]?.focus();
  }
  // Design (botMenu): the main entry carries the one 待回复 number.
  const label = "主会话 · " + mainName + (waiting ? ` · ${waiting} 件待回复` : "");
  return <div className="mb-session-nav" onKeyDown={keys} ref={nav}>
    <div className="mb-session-scroll">
      <button className="mb-main-entry" disabled={locked} aria-current={mainCurrent ? "page" : undefined} aria-label={label} onClick={onMain}>
        <span className="mb-bot"><svg aria-hidden="true" viewBox="0 0 24 24"><path d="M10 4Q11 11 18 12Q11 13 10 21Q9 13 2 12Q9 11 10 4ZM19 2v6m-3-3h6M18 16v4m-2-2h4" /></svg></span>
        <span className="grow"><b>{mainName}</b></span>
        {waiting > 0 && <span className="count amber entry-count" title={waiting + " 件待回复"} aria-hidden="true">{waiting}</span>}
      </button>
      {batch && <div className="batch-bar" role="group" aria-label={"这次交办：" + batch.title}>
        <span className="grow" title={batch.title}>{batchLabel(batch)}</span>
        {batch.live > 0 && stopGoal && <button disabled={stopping} onClick={() => void stop(batch.id)}>{stopping ? "正在暂停…" : "全部暂停"}</button>}
        <button onClick={() => setUi({ goal: "" })}>看全部</button>
        {stopNote && <small role="status">{stopNote}</small>}
      </div>}
      {/* 2026-12-17 design (botMenu): 「子会话」 and one 「+」 that opens a new session with the main Bot. */}
      <div className="mb-line sub-head"><h3>子会话</h3>
        {onNew && <button type="button" className="sub-search-toggle sub-new" disabled={locked || creating} aria-label={`新建 ${mainName} 会话`} title={`新建 ${mainName} 会话`}
          onClick={onNew}><svg aria-hidden="true" viewBox="0 0 24 24"><path d="M12 5v14M5 12h14" /></svg></button>}
      </div>
      {/* Design (subGroups): one list, newest first, no groups and no filter. */}
      <div className="sub-groups">
        {!data.loaded || (data.warning && !shown.length) ? <small role="status" className="sub-loading">正在读取子会话…</small>
          : !shown.length ? <div className="sub-empty"><p>{NO_SESSIONS}</p><small>{onNew && `点上面的 + 可以和 ${mainName} 另开一个会话。`}</small></div>
          : <div className="sub-rows" aria-label="子会话">{shown.map(r => <Row key={r.id} row={r} current={r.id === currentId} open={open} mainName={mainName} />)}</div>}
      </div>
    </div>
    <div className="mb-session-tools">
      <details className="session-records"><summary>会话记录</summary>{records}</details>
      <button onClick={settings}><svg aria-hidden="true" viewBox="0 0 24 24"><path d="M4 7h5m4 0h7M4 17h9m4 0h3M13 7a2 2 0 1 1-4 0 2 2 0 1 1 4 0M17 17a2 2 0 1 1-4 0 2 2 0 1 1 4 0" /></svg>Bot 设置</button>
    </div>
  </div>;
}
