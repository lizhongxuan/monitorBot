import { Fragment, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { chatApi, MonitorApiError } from "./api";
import type { ChatSummary } from "./chat-contract";
import { readDraft, saveDraft } from "./draft-storage";
import { pendingLabel, type PendingSplit } from "./pending-contract";
import type { SessionList, SessionView, TaskCounts, TaskStepView, TaskView } from "./task-contract";
import { taskApi } from "./task-api";
import { batchLabel, botLoad, buildSubRows, doneHead, emptyRail, reportLine, countTasks, goalBatches, groupRows, mergeTasks, rowMeta, shiftCounts, stepLine, subBots, taskStage, hashGroup, NO_TASKS, SUB_GROUPS, TASK_STAGES, type SubFilter, type SubGroup, type SubRow } from "./sessions";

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
  tasks: TaskView[];
  counts: TaskCounts;
  main: SessionView | null;
  loaded: boolean;
  warning: string;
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
  const [warning, setWarning] = useState("");
  const [tick, setTick] = useState(0);
  const cursor = useRef<string | undefined>(undefined);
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
    const fail = (e: unknown, text: string) => {
      if (signal.aborted) return;
      revoke(e);
      setWarning(e instanceof MonitorApiError && [401, 403].includes(e.status) ? "" : text);
    };
    async function full() {
      const [t, s, l] = await Promise.allSettled([taskApi.changes(undefined, signal), readSessions(signal), readLegacy()]);
      if (signal.aborted) return;
      if (t.status === "fulfilled") {
        cursor.current = t.value.cursor;
        setTasks(t.value.items);
        setCounts(t.value.counts);
      }
      if (s.status === "fulfilled") {
        setSessions(s.value);
        known.current = new Set(s.value.items.map(i => i.id));
      }
      if (l.status === "fulfilled") setLegacy(l.value);
      const failed = [t, s, l].find(r => r.status === "rejected") as PromiseRejectedResult | undefined;
      if (failed) fail(failed.reason, "部分子会话暂时读不到，稍后会自动重试。");
      else setWarning("");
      setLoaded(true);
    }
    let running = false, wanted = false;
    async function poll() {
      if (signal.aborted) return;
      running = true;
      try {
        if (document.hidden) return;
        // Every sixth round rereads everything; otherwise only task changes.
        if (++round % 6 === 0 && !tasksRef.current.some(t => t.status === "PAUSING") || !cursor.current) { await full(); return; }
        const next = await taskApi.changes(cursor.current, signal);
        if (signal.aborted) return;
        cursor.current = next.cursor;
        if (next.items.length) setTasks(current => mergeTasks(current, next.items));
        setCounts(next.counts);
        if (next.items.some(t => t.sessionId && !known.current.has(t.sessionId))) {
          const s = await readSessions(signal);
          if (signal.aborted) return;
          setSessions(s);
          known.current = new Set(s.items.map(i => i.id));
        }
      } catch (e) { fail(e, "子会话状态暂时读不到，稍后会自动重试。"); }
      finally {
        running = false;
        if (!signal.aborted) timer = window.setTimeout(() => void poll(), wanted ? 0 : next());
        wanted = false;
      }
    }
    const next = () => tasksRef.current.some(t => t.status === "PAUSING") ? fastPollMs : pollMs;
    pokeRef.current = () => {
      if (signal.aborted || !cursor.current) return;
      if (running) { wanted = true; return; }
      window.clearTimeout(timer);
      timer = window.setTimeout(() => void poll(), 0);
    };
    void full().catch(e => fail(e, "子会话暂时读不到。")).finally(() => {
      if (!signal.aborted) timer = window.setTimeout(() => void poll(), pollMs);
    });
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [visible, tick, revision]);

  const rows = buildSubRows({ tasks, sessions: sessions.items, legacy, mainId: mainId ?? sessions.main?.id ?? null, mainName });
  const apply = (task: TaskView) => {
    const before = tasksRef.current.find(t => t.id === task.id);
    if (before && (Date.parse(before.updatedAt) || 0) > (Date.parse(task.updatedAt) || 0)) return;
    tasksRef.current = mergeTasks(tasksRef.current, [task]);
    setTasks(tasksRef.current);
    setCounts(c => c && shiftCounts(c, before, task));
  };
  return { rows, tasks, counts: counts ?? countTasks(tasks), main: sessions.main, loaded, warning, reload: () => setTick(n => n + 1),
    apply, poke: () => pokeRef.current() };
}

// goal: PA-21, only this hand-over's sub-sessions ("" = all).
export interface SideUi { q: string; filter: SubFilter; doneOpen: boolean; goal: string }
export function useSideUi(scope: string) {
  const key = scope + "side";
  const [ui, setUi] = useState<SideUi>(() => {
    try {
      const saved = JSON.parse(readDraft(key)) as Partial<SideUi>;
      return { q: typeof saved.q === "string" ? saved.q.slice(0, 80) : "",
        // P1-7: filter is only "which group to scroll to" now; a reload starts at the top.
        filter: "all", doneOpen: saved.doneOpen === true,
        // Review P2-4: "only this hand-over" is for this visit; a reload opens the whole list.
        goal: "" };
    } catch { return { q: "", filter: "all", doneOpen: false, goal: "" }; }
  });
  const update = (change: Partial<SideUi>) => setUi(current => {
    const next = { ...current, ...change };
    const { goal: _goal, ...kept } = next;
    saveDraft(key, JSON.stringify(kept));
    return next;
  });
  return [ui, update] as const;
}

/** P1-7: what waits elsewhere (the 等你决定 head's 「另 N 件在别处 ›」), from the one pending source. */
export interface Elsewhere { pending?: PendingSplit; anomalies: () => void; monitors: () => void; main: () => void }

function Row({ row, current, open }: { row: SubRow; current: boolean; open: (row: SubRow) => void }) {
  const meta = rowMeta(row);
  return <button className="mb-sub-row" data-row={row.id} aria-current={current ? "page" : undefined} title={row.title} onClick={() => open(row)}>
    <span className="sub-dot" data-tone={meta.tone} aria-hidden="true" />
    <span className="sub-text">
      <strong>{row.title}</strong>
      <span className="sub-meta"><span>{row.exec}{clock(row.updatedAt) && " · " + clock(row.updatedAt)}</span>
        <span className="sub-state" data-tone={meta.tone}>{meta.label}</span></span>
    </span>
  </button>;
}

export function SessionSide({ data, ui, setUi, mainName, onMain, mainCurrent, currentId, open, tools, settings, locked, stopGoal, elsewhere }: {
  data: SessionData; ui: SideUi; setUi: (change: Partial<SideUi>) => void; mainName: string; mainCurrent: boolean;
  currentId: string | undefined; onMain: () => void; open: (row: SubRow) => void; tools: () => void; settings: () => void; locked: boolean;
  stopGoal?: (goalId: string) => Promise<string>; elsewhere?: Elsewhere;
}) {
  const { rows } = data;
  // A goal no longer listed (or a single task) shows the whole list.
  const batch = ui.goal ? goalBatches(rows).find(b => b.id === ui.goal) : undefined;
  // Roles review P1-7 (design: no filter tabs): every group is shown; a status picked elsewhere scrolls to its group.
  const groups = groupRows(rows, ui.q, "all", batch?.id ?? "");
  const [searching, setSearching] = useState(!!ui.q);
  const [otherOpen, setOtherOpen] = useState(false);
  const searchBox = useRef<HTMLInputElement>(null);
  useEffect(() => { if (searching) searchBox.current?.focus(); }, [searching]);
  const nav = useRef<HTMLDivElement>(null);
  const [scrollTo, setScrollTo] = useState<SubGroup | undefined>(() => typeof location !== "undefined" ? hashGroup(location.hash) : undefined);
  useEffect(() => {
    const changed = () => { const g = hashGroup(location.hash); if (g) setScrollTo(g); };
    window.addEventListener("hashchange", changed);
    return () => window.removeEventListener("hashchange", changed);
  }, []);
  useEffect(() => { if (ui.filter !== "all") { setScrollTo(ui.filter); setUi({ filter: "all" }); } }, [ui.filter]);
  useEffect(() => {
    if (!scrollTo || !data.loaded) return;
    if (scrollTo === "done" && !ui.doneOpen) setUi({ doneOpen: true });
    const still = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    requestAnimationFrame(() => nav.current?.querySelector<HTMLElement>(`[data-group="${scrollTo}"]`)?.scrollIntoView({ block: "start", behavior: still ? "auto" : "smooth" }));
    setScrollTo(undefined);
  }, [scrollTo, data.loaded]);
  const p = elsewhere?.pending;
  // The 等你决定 group's own count is the tasks part of the one number; the rest waits elsewhere.
  const away = p ? p.total - p.tasks : 0;
  const empty = emptyRail(rows.length, away);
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
  const doneOpen = ui.doneOpen || !!ui.q.trim() || !!batch || groups.done.some(r => r.id === currentId);
  const closeSearch = () => { setSearching(false); if (ui.q) setUi({ q: "" }); };
  // ↑ ↓ move between entries, like the design's sidebar.
  function keys(e: KeyboardEvent<HTMLDivElement>) {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const items = [...e.currentTarget.querySelectorAll<HTMLElement>(".mb-main-entry,.mb-sub-row")].filter(el => el.offsetParent);
    const at = items.indexOf(document.activeElement as HTMLElement);
    if (at < 0) return;
    e.preventDefault();
    items[Math.max(0, Math.min(items.length - 1, at + (e.key === "ArrowDown" ? 1 : -1)))]?.focus();
  }
  // P1-7: 「另 N 件在别处 ›」: opened, it lists 异常, 监控 and moni 要你定的, each a link, and how they add up.
  const otherParts: [string, string, number, () => void][] = p && elsewhere ? ([["anomaly", "异常", p.anomalies, elsewhere.anomalies],
    ["monitor", "监控", p.monitors, elsewhere.monitors], ["main", `${mainName} 要你定的`, p.main, elsewhere.main]] as [string, string, number, () => void][])
    .filter(x => x[2] > 0) : [];
  const other = away > 0 && <button type="button" className="text-link task-other-toggle" aria-expanded={otherOpen} aria-controls="sub-other"
    onClick={() => setOtherOpen(o => !o)}>另 {away} 件在别处 ›</button>;
  const otherPanel = otherOpen && away > 0 && p && <div id="sub-other" className="task-other" role="region" aria-label="在别处等你决定的">
    {otherParts.map(([k, l, v, go]) => <span key={k} data-part={k}><button type="button" className="text-link" onClick={go}>{l} {v} 件</button></span>)}
    <small>加上这里的任务 {p.tasks} 件，一共 {p.total} 件</small></div>;
  const part = (key: SubGroup, label: string) => {
    const list = groups[key];
    if (!list.length && !(key === "ask" && away > 0)) return null;
    // Final verify P2-4: 已完成 counts as 这次交办 does; what the sub-Bot said it could not do (and failures) are said apart.
    const finished = key === "done" ? doneHead(list) : undefined;
    const head = <>{label} <span className="count">{finished ? finished.done : list.length}</span>{finished?.note && <small className="sub-group-note">{finished.note}</small>}</>;
    const body = <div className="sub-rows">{list.map(r => <Row key={r.id} row={r} current={r.id === currentId} open={open} />)}</div>;
    if (key === "ask") return <section className="sub-group" data-group={key} aria-label={label}><h4 className="mb-line">{head}{other}</h4>{otherPanel}{body}</section>;
    if (key !== "done") return <section className="sub-group" data-group={key} aria-label={label}><h4>{head}</h4>{body}</section>;
    // Controlled open state: the native toggle event is async, so persist on click. 已完成 is folded by default.
    const forced = !!ui.q.trim() || !!batch;
    return <details className="sub-group" data-group={key} open={doneOpen}>
      <summary onClick={e => { e.preventDefault(); if (!forced) setUi({ doneOpen: !doneOpen }); }}>{head}</summary>{body}</details>;
  };
  return <div className="mb-session-nav" onKeyDown={keys} ref={nav}>
    <div className="mb-session-scroll">
      <button className="mb-main-entry" disabled={locked} aria-current={mainCurrent ? "page" : undefined} aria-label={"主会话 · " + mainName} onClick={onMain}>
        <span className="mb-bot"><svg aria-hidden="true" viewBox="0 0 24 24"><path d="M10 4Q11 11 18 12Q11 13 10 21Q9 13 2 12Q9 11 10 4ZM19 2v6m-3-3h6M18 16v4m-2-2h4" /></svg></span>
        <span className="grow"><b>{mainName}</b><small>主会话</small></span>
      </button>
      {/* P1-7 (design): the top is only 「任务 N」 and a magnifier; the search box opens on it and Esc closes it. */}
      <div className="sub-head">
        <h3>任务 <span className="count">{rows.length}</span></h3>
        <button type="button" className="icon-button sub-search-toggle" aria-label={searching ? "收起搜索" : "搜索任务"} aria-expanded={searching}
          onClick={() => searching ? closeSearch() : setSearching(true)}>
          <svg aria-hidden="true" viewBox="0 0 24 24">{searching ? <path d="M6 6l12 12M18 6L6 18" /> : <path d="M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0M15 15l6 6" />}</svg></button>
      </div>
      {searching && <div className="sub-tools">
        <input ref={searchBox} type="search" placeholder="搜索任务、子 Bot 或状态（Esc 收起）" aria-label="搜索任务" value={ui.q} maxLength={80}
          onChange={e => setUi({ q: e.target.value })}
          onKeyDown={e => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeSearch(); } }} />
      </div>}
      {data.warning && <small className="sub-warning" role="status">{data.warning}<button onClick={data.reload}>重试</button></small>}
      {batch && <div className="batch-bar" role="group" aria-label={"这次交办：" + batch.title}>
        <span className="grow" title={batch.title}>{batchLabel(batch)}</span>
        {batch.live > 0 && stopGoal && <button disabled={stopping} onClick={() => void stop(batch.id)}>{stopping ? "正在暂停…" : "全部暂停"}</button>}
        <button onClick={() => setUi({ goal: "" })}>看全部</button>
        {stopNote && <small role="status">{stopNote}</small>}
      </div>}
      <div className="sub-groups">
        {!data.loaded ? <small role="status" className="sub-loading">正在读取子会话…</small>
          : empty ? <>{empty.askHead && part("ask", "等你决定")}
            <div className="sub-empty"><p>{NO_TASKS}</p><small>交给 {mainName} 的事需要单独执行时，会在这里出现。</small></div></>
          : !groups.shown && !away ? <div className="sub-empty"><p>没有符合条件的任务</p><button className="text-link" onClick={() => { closeSearch(); setUi({ goal: "" }); }}>清除搜索</button></div>
          : <>{SUB_GROUPS.map(([k, l]) => <Fragment key={k}>{part(k, l)}</Fragment>)}</>}
      </div>
    </div>
    <div className="mb-session-tools">
      <button onClick={tools}><svg aria-hidden="true" viewBox="0 0 24 24"><path d="M12 3l10 5-10 5L2 8zM2 12l10 5 10-5M2 16l10 5 10-5" /></svg>工具</button>
      <button onClick={settings}><svg aria-hidden="true" viewBox="0 0 24 24"><path d="M4 7h5m4 0h7M4 17h9m4 0h3M13 7a2 2 0 1 1-4 0 2 2 0 1 1 4 0M17 17a2 2 0 1 1-4 0 2 2 0 1 1 4 0" /></svg>Bot 设置</button>
    </div>
  </div>;
}

export function MainRail({ data, mainName, filter, pickBot, settings, pickGoal, pending }: {
  data: SessionData; mainName: string; filter: (f: SubFilter) => void; pickBot: (name: string) => void; settings: () => void;
  pickGoal?: (goalId: string) => void;
  /** D1: the one 等你决定 number and its split (GET /api/monitor/pending). */
  pending?: PendingSplit;
}) {
  // PA-21: the latest three hand-overs of two or more things, unfinished first.
  const batches = goalBatches(data.rows).slice(0, 3);
  // Final verify P2-4: 已完成 is counted the same way as the left list's 已完成 head.
  const finished = doneHead(data.rows.filter(r => rowMeta(r).group === "done"));
  const n = (g: "ask" | "run" | "done") => g === "done" ? finished.done : data.rows.filter(r => rowMeta(r).group === g).length;
  const c = data.counts;
  const bots = subBots(data.rows);
  const parts: [string, number][] = [["运行", c.running], ["排队", c.queued], ["待核对", c.unknown], ["等你决定", n("ask")], ["暂停", c.paused],
    ...(c.checking ? [["验收中", c.checking] as [string, number]] : [])];
  return <>
    <section className="rail-group">
      <div className="mb-line rail-title"><h3>进度</h3><small>{data.rows.length} 个子会话</small></div>
      <div className="rail-stats">
        {([["ask", "等你决定", "amber"], ["run", "进行中", "green"], ["done", "已完成", "gray"]] as const).map(([k, l, tone]) =>
          <button key={k} className="stat" aria-label={`${l} ${n(k)} 个，在列表中查看`} onClick={() => filter(k)}>
            <span className="mb-line"><span className="sub-dot" data-tone={tone} aria-hidden="true" /><b>{n(k)}</b></span><small>{l}</small>
            {k === "done" && finished.note && <small className="stat-note">另 {finished.note.slice(3)}</small>}
          </button>)}
      </div>
      {pickGoal && batches.length > 0 && <div className="rail-batches">
        {batches.map(b => <button key={b.id} className="rail-batch" aria-label={`${batchLabel(b)}，${b.title}，在列表中查看`} onClick={() => pickGoal(b.id)}>
          <b>{batchLabel(b)}</b><small>{b.title}</small>
        </button>)}
      </div>}
      {pending && pending.total > 0 && <p className="rail-split" data-total={pending.total}>{pendingLabel(pending, mainName)}</p>}
      <p className="rail-counts" aria-label="任务计数">{parts.map(([l, v]) => <span key={l}>{l} <b>{v}</b></span>)}</p>
      <p className="rail-note">单独执行的事都有自己的子会话。点数字在左侧列表里筛出来。</p>
    </section>
    <section className="rail-group">
      <div className="mb-line rail-title"><h3>子 Bot</h3><button className="text-link" onClick={settings}>Bot 设置</button></div>
      <div className="rail-items">
        {bots.map(b => <button key={b.name} className="rail-bot" onClick={() => pickBot(b.name)}>
          <span className="grow"><strong>{b.name}</strong><small>{botLoad(b)} · 共 {b.total} 个子会话</small></span>
          <span aria-hidden="true">›</span>
        </button>)}
        {!bots.length && <small>暂无子 Bot。{mainName} 需要时会自己创建。</small>}
      </div>
    </section>
  </>;
}

/** R7: 已受理 → 安排执行者 → 执行中 → 验收 → 完成, with the current stage marked. */
export function StageTrack({ row }: { row: SubRow }) {
  const { at, failed } = taskStage(row);
  return <ol className="stage-track" aria-label={`进度：${TASK_STAGES[at]}${failed ? "，没有完成" : ""}`}>
    {TASK_STAGES.map((s, i) => <li key={s} data-state={i < at || (i === at && s === "完成") ? "done" : i === at ? (failed ? "failed" : "now") : "next"}
      aria-current={i === at ? "step" : undefined}>{s}</li>)}
  </ol>;
}

/** R7: the executor's steps, oldest first, with time and what each was about. */
export function StepList({ steps }: { steps: readonly TaskStepView[] }) {
  return <ol className="step-list">{steps.map((s, i) => <li key={s.at + ":" + i} data-failed={s.result === "失败" || undefined}>
    <time>{clock(new Date(s.at).toISOString())}</time><span>{stepLine(s)}</span></li>)}</ol>;
}

export function SubRail({ row, mainName, children }: { row: SubRow; mainName: string; children?: ReactNode }) {
  const meta = rowMeta(row);
  const m = row.monitor;
  const report = reportLine(row);
  const facts: [string, string][] = [
    ...(m ? [["监控", `每 ${m.everyMinutes} 分钟检查一次`] as [string, string],
      ["最近检查", m.lastRunAt ? `${clock(m.lastRunAt)} · ${m.lastOk ? "通过" : "未通过"}` : "还没检查"] as [string, string],
      ...(m.nextAt ? [["下次检查", clock(m.nextAt)] as [string, string]] : [])] : []),
    ["执行者", row.exec], ["交代人", row.ownerKind === "legacy" ? "—" : mainName], ["编号", row.receipt ?? row.taskId?.slice(-8) ?? row.id.slice(-8)],
    ["最近更新", clock(row.updatedAt) || "—"],
    ...(row.folder ? [["文件夹", row.folder] as [string, string]] : []),
    ...(row.attempt !== undefined ? [["执行次数", row.attempt ? "第 " + row.attempt + " 次" : "尚未开始"] as [string, string]] : []),
    ...(row.revision !== undefined && row.revision > 1 ? [["需求版本", "第 " + row.revision + " 版"] as [string, string]] : []),
  ];
  return <section className="rail-group">
    <div className="mb-line rail-title"><h3>任务详情</h3><span className="pill" data-tone={meta.tone}>{meta.label}</span></div>
    <b className="rail-task">{row.title}</b>
    {row.summary && <p className="rail-note">{row.summary}</p>}
    {m && !m.lastOk && m.lastDetail && <p className="rail-note" data-tone="red">{m.lastDetail}</p>}
    {report && <div className="rail-report" data-tone={report.tone} aria-label="子 Bot 的汇报">
      <p>{report.text}</p>
      {!!row.report && Object.keys(row.report.artifacts).length > 0 && <ul aria-label="子 Bot 说的产物">
        {Object.entries(row.report.artifacts).map(([k, v]) => <li key={k}>{k}：<code>{v}</code></li>)}</ul>}
      <small>这是子 Bot 自己说的，完成与否以独立验收为准。</small>
    </div>}
    {row.taskId && <StageTrack row={row} />}
    <dl className="rail-facts">{facts.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>
    {!!row.steps?.length && <>
      <h4 className="rail-sub">执行过程 · {row.stepCount ?? row.steps.length} 步</h4>
      <StepList steps={row.steps.slice(-8)} />
    </>}
    {row.ownerKind === "legacy" && <p className="rail-note">这是旧版客户端的对话，现在只读保留。</p>}
    {/* R9: no way back here; the header's "‹ 主会话" and the read-only bar's "在主会话里说" are the two ways out. */}
    {children}
  </section>;
}
