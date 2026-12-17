import { Fragment, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { chatApi, MonitorApiError } from "./api";
import type { ChatSummary } from "./chat-contract";
import { readDraft, saveDraft } from "./draft-storage";
import { pendingPlace, type PendingItem, type PendingView } from "./pending-contract";
import type { SessionList, SessionView, TaskCounts, TaskStepView, TaskView } from "./task-contract";
import { taskApi } from "./task-api";
import { batchLabel, buildSubRows, doneHead, countTasks, goalBatches, groupRows, mergeTasks, recentRows, rowBot, rowMeta, shiftCounts, stepLine, taskRows, taskStage, taskStepText, NO_SESSIONS, NO_TASKS, SUB_GROUPS, TASK_STAGES, type SubFilter, type SubGroup, type SubRow } from "./sessions";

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

/** Design (railPanel / taskPage head): 「任务」 and a magnifier; the search box opens on it and Esc closes it. */
export function TaskListHead({ q, setQ, heading }: { q: string; setQ: (q: string) => void; heading: ReactNode }) {
  const [searching, setSearching] = useState(!!q);
  const box = useRef<HTMLInputElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (searching) box.current?.focus(); }, [searching]);
  const close = () => { setSearching(false); if (q) setQ(""); requestAnimationFrame(() => toggle.current?.focus()); };
  return <>
    <div className="mb-line rail-title task-head">{heading}
      <button ref={toggle} type="button" className="icon-button task-search-toggle" aria-label={searching ? "收起搜索" : "搜索任务"} aria-expanded={searching}
        onClick={() => searching ? close() : setSearching(true)}><svg aria-hidden="true" viewBox="0 0 24 24">{searching ? cross : magnifier}</svg></button>
    </div>
    {searching && <div className="task-search">
      <input ref={box} type="search" placeholder="搜索任务、子 Bot 或状态（Esc 收起）" aria-label="搜索任务" value={q} maxLength={80}
        onChange={e => setQ(e.target.value)}
        onKeyDown={e => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); } }} />
    </div>}
  </>;
}

/**
 * Design (taskGroupsHtml): the task list, shared by the right column and the task page. 等你决定 lists every waiting
 * thing (the one pending source, so its count is the one number); 进行中, 已暂停 and 已完成 (folded) list the tasks.
 */
export function TaskGroups({ rows, pending, q, doneOpen, setDoneOpen, currentTask, openRow, openItem, pills = false, loaded = true }: {
  rows: readonly SubRow[]; pending?: PendingView | undefined; q: string; doneOpen: boolean; setDoneOpen: (open: boolean) => void;
  currentTask?: string | undefined; openRow: (row: SubRow) => void; openItem: (item: PendingItem) => void; pills?: boolean; loaded?: boolean;
}) {
  const list = taskRows(rows);
  const groups = groupRows([...list], q, "all");
  const needle = q.trim().toLowerCase();
  const items = (pending?.items ?? []).filter(i => !needle || (i.title + " " + pendingPlace(i)).toLowerCase().includes(needle));
  if (!loaded) return <small role="status" className="sub-loading">正在读取任务…</small>;
  const forced = !!needle || groups.done.some(r => r.id === currentTask);
  const part = (key: SubGroup, label: string) => {
    if (key === "ask") {
      if (!pending?.total) return null;
      return <section className="sub-group" data-group="ask" aria-label={label}><h4>{label} <span className="count">{items.length}</span></h4>
        <div className="sub-rows">{items.map(i => <button key={i.part + i.kind + i.id} type="button" className="task-row decision-row" data-item={i.kind + ":" + i.id}
          onClick={() => openItem(i)}><span className="sub-dot" data-tone="amber" aria-hidden="true" />
          <span className="sub-text"><strong>{i.title}</strong><span className="sub-meta">{pendingPlace(i)}</span></span></button>)}
          {!items.length && <small className="task-none">没有符合的</small>}</div></section>;
    }
    const shown = groups[key];
    if (!shown.length) return null;
    const finished = key === "done" ? doneHead(shown) : undefined;
    const head = <>{label} <span className="count">{finished ? finished.done : shown.length}</span>{finished?.note && <small className="sub-group-note">{finished.note}</small>}</>;
    const body = <div className="sub-rows">{shown.map(r => { const meta = rowMeta(r); return <button key={r.id} type="button" className="task-row" data-row={r.id}
      aria-current={r.id === currentTask ? "true" : undefined} title="打开这件任务的详情" onClick={() => openRow(r)}>
      <span className="sub-dot" data-tone={meta.tone} aria-hidden="true" />
      <span className="sub-text"><span className="task-row-head"><strong>{r.title}</strong>{clock(r.updatedAt) && <time>{clock(r.updatedAt)}</time>}</span>
        <span className="sub-meta">{r.exec} · {taskStepText(r)}</span></span>
      {pills && <span className="pill" data-tone={meta.tone}>{meta.label}</span>}</button>; })}</div>;
    if (key !== "done") return <section className="sub-group" data-group={key} aria-label={label}><h4>{head}</h4>{body}</section>;
    // Controlled open state: the native toggle event is async, so persist on click. 已完成 is folded by default.
    return <details className="sub-group" data-group={key} open={doneOpen || forced}>
      <summary onClick={e => { e.preventDefault(); if (!forced) setDoneOpen(!doneOpen); }}>{head}</summary>{body}</details>;
  };
  const any = SUB_GROUPS.some(([k]) => k === "ask" ? !!pending?.total : groups[k].length > 0);
  if (!any) return <div className="sub-empty"><p>{needle ? "没有符合条件的任务" : NO_TASKS}</p></div>;
  return <>{SUB_GROUPS.map(([k, l]) => <Fragment key={k}>{part(k, l)}</Fragment>)}</>;
}

/** Design (railPanel): the right column is the task list, on the main session and on every sub-session. */
export function TaskRail({ data, ui, setUi, pending, currentTask, openRow, openItem }: {
  data: SessionData; ui: SideUi; setUi: (change: Partial<SideUi>) => void; pending?: PendingView | undefined;
  currentTask?: string | undefined; openRow: (row: SubRow) => void; openItem: (item: PendingItem) => void;
}) {
  return <section className="rail-group rail-tasks" aria-label="任务列表">
    <TaskListHead q={ui.q} setQ={q => setUi({ q })} heading={<h3>任务</h3>} />
    {data.warning && <small className="sub-warning" role="status">{data.warning}<button onClick={data.reload}>重试</button></small>}
    <div className="task-groups rail-groups">
      <TaskGroups rows={data.rows} pending={pending} q={ui.q} doneOpen={ui.doneOpen} setDoneOpen={doneOpen => setUi({ doneOpen })}
        currentTask={currentTask} openRow={openRow} openItem={openItem} loaded={data.loaded} />
    </div>
  </section>;
}

export function SessionSide({ data, ui, setUi, mainName, onMain, mainCurrent, currentId, open, tools, settings, locked, stopGoal, waiting = 0, onNew, creating = false }: {
  data: SessionData; ui: SideUi; setUi: (change: Partial<SideUi>) => void; mainName: string; mainCurrent: boolean;
  currentId: string | undefined; onMain: () => void; open: (row: SubRow) => void; tools: () => void; settings: () => void; locked: boolean;
  /** 2026-12-17: the 「+」 that opens a new session with the main Bot (only in the 子会话 list). */
  onNew?: () => void; creating?: boolean;
  stopGoal?: (goalId: string) => Promise<string>;
  /** D1: the one 等你决定 number, on the main entry. */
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
  // Design (botMenu): the main entry carries the one 等你决定 number.
  const label = "主会话 · " + mainName + (waiting ? ` · ${waiting} 件等你决定` : "");
  return <div className="mb-session-nav" onKeyDown={keys} ref={nav}>
    <div className="mb-session-scroll">
      <button className="mb-main-entry" disabled={locked} aria-current={mainCurrent ? "page" : undefined} aria-label={label} onClick={onMain}>
        <span className="mb-bot"><svg aria-hidden="true" viewBox="0 0 24 24"><path d="M10 4Q11 11 18 12Q11 13 10 21Q9 13 2 12Q9 11 10 4ZM19 2v6m-3-3h6M18 16v4m-2-2h4" /></svg></span>
        <span className="grow"><b>{mainName}</b></span>
        {waiting > 0 && <span className="count amber entry-count" title={waiting + " 件等你决定"} aria-hidden="true">{waiting}</span>}
      </button>
      {data.warning && <small className="sub-warning" role="status">{data.warning}<button onClick={data.reload}>重试</button></small>}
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
      {/* Design (subGroups): one list, newest first, no groups and no filter; the task groups live in the right column. */}
      <div className="sub-groups">
        {!data.loaded ? <small role="status" className="sub-loading">正在读取子会话…</small>
          : !shown.length ? <div className="sub-empty"><p>{NO_SESSIONS}</p><small>交给 {mainName} 的事会在这里出现。{onNew && `点上面的 + 可以和 ${mainName} 另开一个会话。`}</small></div>
          : <div className="sub-rows" aria-label="子会话">{shown.map(r => <Row key={r.id} row={r} current={r.id === currentId} open={open} mainName={mainName} />)}</div>}
      </div>
    </div>
    <div className="mb-session-tools">
      <button onClick={tools}><svg aria-hidden="true" viewBox="0 0 24 24"><path d="M12 3l10 5-10 5L2 8zM2 12l10 5 10-5M2 16l10 5 10-5" /></svg>工具</button>
      <button onClick={settings}><svg aria-hidden="true" viewBox="0 0 24 24"><path d="M4 7h5m4 0h7M4 17h9m4 0h3M13 7a2 2 0 1 1-4 0 2 2 0 1 1 4 0M17 17a2 2 0 1 1-4 0 2 2 0 1 1 4 0" /></svg>Bot 设置</button>
    </div>
  </div>;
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

/** What used to be the sub-session's 任务详情 column, now one section of the task page (the right column is the task list). */
export function TaskFacts({ row, mainName }: { row: SubRow; mainName: string }) {
  const m = row.monitor;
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
  return <div className="task-facts">
    {m && !m.lastOk && m.lastDetail && <p className="rail-note" data-tone="red">{m.lastDetail}</p>}
    {row.taskId && <StageTrack row={row} />}
    <dl className="rail-facts">{facts.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>
  </div>;
}
