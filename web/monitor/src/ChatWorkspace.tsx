import { isWebSearch, searchPrefix } from "./web-search";
import { useEffect, useRef, useState } from "react";
import { readDraft, saveDraft, beginMessage, finishMessage } from "./draft-storage";
import { chatApi, MonitorApiError } from "./api";
import type { MonitorEvent } from "./types";
import type { ChatDetail, ChatPage, ChatReference, ChatSummary, ChatTask } from "./chat-contract";
import { isReminder, reminderExample, reminderTitle } from "./chat-intent";
import { phase, Reminder, useReminders } from "./Reminder";
import { GoalStart, GoalTask } from "./GoalTask";
import { goalApi } from "./goal-api";
import { finishGoalDraft } from "./goal-draft";
import "./chat.css";

const paths = {
  up: "M12 20V4m-7 7 7-7 7 7",
  copy: "M8 8h12v13H8z M15 5V3H4v12h2",
  quote: "M4 6h6v7l-4 5m-2-5h6 M14 6h6v7l-4 5m-2-5h6",
  edit: "M16 4l4 4M3 21l5-1L21 7l-4-4L4 16z",
  globe: "M22 12A10 10 0 1 1 2 12a10 10 0 1 1 20 0M2 12h20M12 2Q4 12 12 22Q20 12 12 2",
  target: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M16 12a4 4 0 1 1-8 0 4 4 0 1 1 8 0",
  help: "M22 12A10 10 0 1 1 2 12a10 10 0 1 1 20 0M9 9a3 3 0 1 1 4 3c-1 .5-1 1-1 2m0 3v.2",
  close: "M6 6l12 12M18 6 6 18",
  chat: "M5 18 3 21l.8-5A9 9 0 1 1 8 20H5z M8 10h8m-8 4h5",
  inbox: "M4 4h16l2 11v5H2v-5L4 4z M2 14h6l1 3h6l1-3h6",
  health: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M5 12h4l2-5 3 10 2-5h3",
  bot: "M16 7a4 4 0 1 0-3-3M10 3q1 8 8 9-7 1-8 9-1-8-8-9 7-1 8-9Z",
  plus: "M5 12h14M12 5v14",
  search: "M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0M15 15l6 6",
  clock: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M12 6v6l4 2",
  menu: "M3 4h18v16H3z M9 4v16",
};
function Icon({ name }: { name: keyof typeof paths }) {
  return <svg aria-hidden="true" viewBox="0 0 24 24"><path d={paths[name]} /></svg>;
}

type Destination = "chat" | "reviews" | "health" | "events" | "requests" | "overview" | "capabilities" | "notifications";

type Drawer = "使用指南" | "消息操作" | "待处理" | "长任务" | "持续监控" | "历史对话" | "对话工具" | "任务详情" | "目标任务";
interface Props {
  scope: string;
  target: { kind: string; id: string; version: number } | undefined;
  clearTarget: () => void;
  visible: boolean;
  simulator: boolean;
  pending: number;
  events: MonitorEvent[];
  openEvent: (id: string) => void;
  refresh: () => void;
  navigate: (destination: Destination, target?: {kind:"rules"; id:string; version:number; name:string}) => void;
}
const date = (value: string) => new Date(value).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
const statusNames: Record<string, string> = {
  READY: "可继续", SUBMITTING: "提交中", WORKING: "处理中", WAITING_APPROVAL: "待原应用授权", SUBMIT_UNKNOWN: "提交结果未知",
  FAILED: "失败", DONE: "已完成", QUEUED: "已排队", RUNNING: "运行中", COMPLETED: "已完成", CANCELLED: "已取消", STOPPED: "本地已停止",
};
const label = (status: string) => statusNames[status] ?? status;
// Keep model output escaped. Links are inert until clicked, and show their destination.
function replyText(content: string) {
  return content.split(/(\*\*[^*\n]+\*\*|https?:\/\/[^\s<>。，“”！？、【】（）\]]+)/gi).map((value, i) => {
    if (!(i % 2)) return value;
    if (value.startsWith("**")) return <strong key={i}>{value.slice(2, -2)}</strong>;
    const href = value.replace(/[),.;!?]+$/, "");
    const url = URL.parse(href);
    if (!url || !["http:","https:"].includes(url.protocol) || url.username || url.password) return value;
    return <span key={i}><a href={url.href} target="_blank" rel="noopener noreferrer">{href}</a>{value.slice(href.length)}</span>;
  });
}

const errorText = (e: unknown) => e instanceof Error ? e.message : "读取失败，请稍后再试。";
function appendPage<T extends { id: string }>(current: ChatPage<T>, next: ChatPage<T>): ChatPage<T> {
  return { ...next, items: [...new Map([...current.items, ...next.items].map((v) => [v.id, v])).values()] };
}

// Polling or sending returns only the latest page. Keep older messages that
// the user explicitly loaded, replacing the overlap with the latest replies.
function mergeRecent(current: ChatDetail | undefined, next: ChatDetail): ChatDetail {
  if (!current || current.id !== next.id || !next.nextCursor) return next;
  const overlap = current.messages.findIndex(message => message.id === next.nextCursor);
  if (overlap <= 0) return next;
  const { nextCursor, ...rest } = next;
  return { ...rest, messages: [...current.messages.slice(0, overlap), ...next.messages],
    ...(current.nextCursor ? { nextCursor: current.nextCursor } : {}) };
}

export function ChatWorkspace({ scope, target, clearTarget, visible, simulator, pending, events, refresh, openEvent, navigate }: Props) {
  const [history, setHistory] = useState<ChatPage<ChatSummary>>({ items: [] });
  const [chat, setChat] = useState<ChatDetail>();
  const [texts, setTexts] = useState<Record<string, string>>({ new: readDraft(scope + "input:new") });
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState("");
  const [drawer, setDrawer] = useState<Drawer>();
  const [filter, setFilter] = useState("");
  const [tab, setTab] = useState("全部");
  const [tasks, setTasks] = useState<ChatPage<ChatTask>>({ items: [] });
  const [goalBusy, setGoalBusy] = useState(false);
  const [goalRevision, setGoalRevision] = useState(0);
  const [pendingGoalCount, setPendingGoalCount] = useState(0);
  const [pendingGoals, setPendingGoals] = useState<ChatPage<ChatTask>>({ items: [] });
  const writingGoal = useRef(false);
  const [chosen, setChosen] = useState("");
  const [copied, setCopied] = useState(false);
  const [task, setTask] = useState<ChatTask>();
  const [drawerProblem, setDrawerProblem] = useState("");
  const [loading, setLoading] = useState(false);
  const [historyProblem, setHistoryProblem] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const transcript = useRef<HTMLDivElement>(null);
  const priorBottom = useRef<number | null>(null);
  const toolsButton = useRef<HTMLButtonElement>(null);
  const taskOrigin = useRef<{ drawer: "长任务" | "待处理"; tab: string; filter: string } | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const drawerRevision = useRef(0);
  const historyRevision = useRef(0);
  const sessionRevision = useRef(0);
  const reminder = useReminders(simulator, visible, refresh, scope, false, events.map(e=>e.id + ":" + e.status).join(","));
  const textKey = chat?.id ?? "new";
  const goalKey = scope + "goal:" + textKey;
  const text = texts[textKey] ?? "";
  const inputKey = scope + "input:" + textKey;
  const setText = (value: string) => {
    setTexts((current) => ({ ...current, [textKey]: value }));
    if (text.trim() !== value.trim()) saveDraft(inputKey + ":pending");
    if (!saveDraft(inputKey, value)) setProblem("浏览器无法保存草稿，请在此页完成输入。");
  };
  const risks = events.filter((e) => !["CLOSED", "RESOLVED", "RECOVERED"].includes(e.status) && e.verdict !== "PASS");
  const active = reminder.selected || reminder.draft;
  const empty = !chat && !active && !busy && !reminder.error;
  const blocked = chat && !["READY", "FAILED"].includes(chat.status);
  const autoWaiting = chat?.status === "WORKING" || chat?.status === "SUBMITTING";
  const waiting = chat?.status === "WORKING" || chat?.status === "WAITING_APPROVAL";
  const locked = !!busy || reminder.busy;
  const editingLocked = busy === "正在发送…" || busy === "读取对话…";

  function revoke(e: unknown) {
    if (e instanceof MonitorApiError && [401,403].includes(e.status)) {
      ++sessionRevision.current;
      ++historyRevision.current;
      setBusy("");
      setHistoryLoading(false);
      close();
      setHistory({ items: [] });
      setPendingGoalCount(0);
      setTasks({ items: [] });
      setChat(undefined);
      setTask(undefined);
      setPendingGoals({ items: [] });
      refresh();
    }
  }

  async function loadHistory(before?: string) {
    const rev = ++historyRevision.current;
    setHistoryLoading(true);
    try {
      const next = await chatApi.list(before);
      if (rev !== historyRevision.current) return;
      setPendingGoalCount(next.pendingGoals ?? 0);
      setHistory((prev) => before ? appendPage(prev, next) : next);
      setHistoryProblem("");
    } catch (e) { if (rev === historyRevision.current) { revoke(e); setHistoryProblem(errorText(e)); } }
    finally { if (rev === historyRevision.current) setHistoryLoading(false); }
  }

  function close() {
    ++drawerRevision.current;
    setDrawer(undefined);
    setLoading(false);
    dialog.current?.close();
  }

  function open(target: Drawer, selectedTab = "全部", selectedFilter = "") {
    ++drawerRevision.current;
    setFilter(selectedFilter);
    setTab(selectedTab);
    setDrawer(target);
    dialog.current?.scrollTo(0, 0);
    setDrawerProblem("");
    setLoading(false);
    if (target !== "任务详情") taskOrigin.current = null;
    if (target === "历史对话") void loadHistory();
    if (target === "长任务") { setTasks({ items: [] }); void loadTasks(undefined, selectedTab); }
    if (target === "待处理") {
      void loadHistory();
      setPendingGoals({ items: [] });
      void loadPendingGoals();
    }
    if (target === "待处理" || target === "持续监控") { refresh(); void reminder.reload(); }
  }

  async function loadPendingGoals(before?: string) {
    const rev = ++drawerRevision.current;
    try {
      setLoading(true);
      const next = await goalApi.list({ attention: true, ...(before ? { before } : {}) });
      if (rev !== drawerRevision.current) return;
      setPendingGoals(prev => before ? appendPage(prev, next) : next);
      setDrawerProblem("");
    } catch (e) {
      if (rev === drawerRevision.current) { revoke(e); setDrawerProblem(errorText(e)); }
    } finally {
      if (rev === drawerRevision.current) setLoading(false);
    }
  }

  async function loadTasks(before?: string, selection = tab) {
    const rev = ++drawerRevision.current;
    setLoading(true);
    try {
      const next = selection === "目标任务" || selection === "本对话"
        ? await goalApi.list({ ...(selection === "本对话" && chat ? {chatId: chat.id} : {}), ...(before ? {before} : {}) })
        : await chatApi.tasks(before, selection === "进行中" ? "active" : selection === "已结束" ? "ended" : undefined);
      if (rev !== drawerRevision.current) return;
      setTasks((prev) => before ? appendPage(prev, next) : next);
      setDrawerProblem("");
    } catch (e) {
      if (rev === drawerRevision.current) { revoke(e); setDrawerProblem(errorText(e)); }
    } finally {
      if (rev === drawerRevision.current) setLoading(false);
    }
  }

  async function viewTask(id: string) {
    if (drawer === "长任务" || drawer === "待处理") taskOrigin.current = { drawer, tab, filter };
    open("任务详情");
    const rev = ++drawerRevision.current;
    setLoading(true);
    setTask(undefined);
    try {
      const detail = await chatApi.task(id);
      if (rev === drawerRevision.current) setTask(detail);
    } catch (e) {
      if (rev === drawerRevision.current) { revoke(e); setDrawerProblem(errorText(e)); }
    } finally {
      if (rev === drawerRevision.current) setLoading(false);
    }
  }

  function backToTasks() {
    const previous = taskOrigin.current;
    open(previous?.drawer ?? "长任务", previous?.tab, previous?.filter);
  }

  async function updateGoal(action: () => Promise<ChatTask>, draftId?: string) {
    if (writingGoal.current) return;
    const rev = ++drawerRevision.current;
    const session = sessionRevision.current;
    writingGoal.current = true;
    setGoalBusy(true);
    setDrawerProblem("");
    try {
      const updated = await action();
      void loadHistory();
      if (draftId) {
        finishGoalDraft(goalKey, draftId);
        setGoalRevision(value => value + 1);
        // Never redirect a user who has already moved to another conversation.
        if (rev === drawerRevision.current && session === sessionRevision.current && updated.goal &&
            (chat ? updated.goal.chatId === chat.id : !text && !active)) {
          void exchange(chatApi.history(updated.goal.chatId), "读取对话…");
        }
      }
      if (rev !== drawerRevision.current) return;
      setTask(updated);
      open("任务详情");
    } catch (e) {
      if (rev !== drawerRevision.current) return;
      revoke(e);
      setDrawerProblem(errorText(e));
    } finally {
      writingGoal.current = false;
      setGoalBusy(false);
    }
  }

  function viewEvent(id: string) { close(); openEvent(id); }
  function go(to: Destination) {
    close();
    const item = reminder.selected;
    navigate(to, to === "reviews" && item
      ? { kind: "rules", id: item.ruleId, version: item.ruleVersion, name: reminderTitle(item) }
      : undefined);
  }

  function refs(links: ChatReference[] = [], inline = false) {
    return links.length > 0 && <div className="mb-refs">{links.map((ref) =>
      ref.kind === "news" ? <a className="mb-headline" key={ref.id} href={ref.url} target="_blank" rel="noopener noreferrer">
        <span>{ref.title} ↗</span>
        <small>{ref.source} · {new Date(ref.publishedAt).toLocaleString("zh-CN", {timeZone:"Asia/Shanghai",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit"})}</small>
      </a> :
      <button key={ref.kind + ref.id} onClick={() => ref.kind === "task" ? viewTask(ref.id) : viewEvent(ref.id)}>
        {ref.kind === "task" ? "任务详情 · " + ref.title : !inline ? "查看事件 · " + ref.title : links.length===1 ? "查看证据" : "查看第 " + (links.indexOf(ref)+1) + " 条证据"}
      </button>)}</div>;
  }

  async function switchTo(id?: string) {
    if (reminder.busy) return;
    close();
    const rev = ++sessionRevision.current;
    reminder.switchDraft("new");
    setChat(undefined);
    priorBottom.current = null;
    setProblem("");
    setBusy(id ? "读取对话…" : "");
    if (!id) { field.current?.focus(); return; }
    try {
      const value = await chatApi.history(id);
      if (rev === sessionRevision.current) {
        const input = readDraft(scope + "input:" + id);
        setTexts((current) => ({ ...current, [id]: current[id] ?? input }));
        reminder.switchDraft(id);
        setChat(value);
      }
    } catch (e) { if (rev === sessionRevision.current) { revoke(e); setProblem(errorText(e)); } }
    finally { if (rev === sessionRevision.current) setBusy(""); }
  }

  async function exchange(operation: Promise<ChatDetail>, activity: string, before = false, sentId?: string) {
    const rev = ++sessionRevision.current;
    setBusy(activity);
    setProblem("");
    try {
      const next = await operation;
      // A late reply from another conversation may clear only the exact draft it sent.
      if (sentId && finishMessage(inputKey, sentId, text)) {
        setTexts(current => current[textKey] === text ? { ...current, [textKey]: "" } : current);
      }
      if (rev !== sessionRevision.current) return;
      if (before && chat) {
        if (transcript.current) priorBottom.current = transcript.current.scrollHeight - transcript.current.scrollTop;
        setChat({ ...next, messages: [...next.messages, ...chat.messages] });
      }
      else {
        if (!chat) reminder.switchDraft(next.id, true);
        setChat(mergeRecent(chat, next));
      }
    } catch (e) {
      if (rev === sessionRevision.current) { revoke(e); setProblem(errorText(e)); }
    } finally {
      if (rev === sessionRevision.current) setBusy("");
      if (!before) void loadHistory();
    }
  }

  function check() {
    if (!chat || busy) return;
    void exchange(waiting ? chatApi.refresh(chat.id) : chatApi.history(chat.id), "正在刷新回复…");
  }

  async function copyMessage() {
    try {
      await navigator.clipboard.writeText(chosen);
      setCopied(true);
    } catch { setDrawerProblem("复制不可用，请选中原文复制。"); }
  }

  function fill(example: string) {
    close();
    if (text.trim()) { field.current?.focus(); return; }
    setText(example);
    field.current?.focus();
  }

  function send(raw = text) {
    const message = raw.trim();
    if (!message || message === searchPrefix || locked) return;
    if (message.length > 4000) { setProblem("消息过长，请分段发送。"); return; }
    if (reminder.draft && /^(取消|算了|不用监控|不想监控|不要监控)[。！!]*$/.test(message)) {
      reminder.select(); setText(""); return;
    }
    if (!blocked && simulator && isReminder(message, Boolean(reminder.draft))) {
      reminder.describe(message);
      if (raw === text) setText("");
      return;
    }
    const requestId = beginMessage(inputKey, message, !!blocked);
    void exchange(chatApi.send({
      ...(blocked ? {localOnly: true} : {}),
      ...(chat ? { chatId: chat.id } : {}), requestId, message,
    }), "正在发送…", false, requestId);
  }

  useEffect(() => { if (visible) void loadHistory(); else close(); }, [visible]);
  useEffect(() => {
    if (!visible || !target) return;
    void reminder.reload(target);
    clearTarget();
  }, [visible, target]);
  useEffect(() => {
    if (!visible || !chat || !autoWaiting || busy || problem) return;
    const rev = sessionRevision.current;
    let cancelled = false;
    let delay = 3000;
    async function poll(current: ChatDetail) {
      if (cancelled || rev !== sessionRevision.current) return;
      try {
        const next = current.status === "WORKING" ? await chatApi.refresh(current.id) : await chatApi.history(current.id);
        if (cancelled || rev !== sessionRevision.current) return;
        if (next.status !== current.status || next.messages.at(-1)?.id !== current.messages.at(-1)?.id) {
          setChat(mergeRecent(current, next));
          void loadHistory();
          return;
        }
        delay = Math.min(delay * 2, 12000);
      } catch (e) {
        if (cancelled || rev !== sessionRevision.current) return;
        if (!(e instanceof MonitorApiError && e.status === 429)) {
          revoke(e); setProblem(errorText(e)); return;
        }
        delay = 15000;
      }
      timer = setTimeout(() => void poll(current), delay);
    }
    let timer = setTimeout(() => void poll(chat), delay);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [chat, visible, busy, problem, autoWaiting]);
  useEffect(() => {
    const panel = dialog.current;
    if (!drawer || !panel) return;
    if (!panel.open) panel.showModal();
    const place = () => {
      const anchor = toolsButton.current?.getBoundingClientRect();
      if (!anchor) return;
      panel.style.setProperty("--tool-left", Math.min(anchor.left, window.innerWidth - panel.offsetWidth - 10) + "px");
      const bottom = Math.min(window.innerHeight - 224, window.innerHeight - anchor.top + 10);
      panel.style.setProperty("--tool-bottom", Math.max(8, bottom) + "px");
    };
    if (drawer === "对话工具") {
      place();
      window.addEventListener("resize", place);
      return () => window.removeEventListener("resize", place);
    }
  }, [drawer]);
  useEffect(() => {
    const element = transcript.current;
    if (!element || !visible || busy === "读取中…") return;
    element.scrollTop = element.scrollHeight - (priorBottom.current ?? 0);
    priorBottom.current = null;
    // The duplicate check inserts the trial buttons after the draft first renders.
  }, [chat?.messages.at(-1)?.id, reminder.draft, reminder.draft && reminder.loaded,
    reminder.selected?.ruleId, reminder.selected?.ruleVersion, reminder.selected?.active, reminder.selected?.eventId,
    busy, visible, problem, reminder.note, reminder.justApproved, reminder.error]);
  useEffect(() => {
    if (!field.current) return;
    field.current.style.height = "auto";
    field.current.style.height = field.current.scrollHeight + "px";
  }, [text, visible]);

  const match = (...values: string[]) => values.join(" ").toLowerCase().includes(filter.trim().toLowerCase());
  const threads = history.items.filter((row) => match(row.title, row.id));
  const recent = (rows: ChatSummary[]) => <>
    {historyProblem && <div className="mb-error">{historyProblem} <button onClick={() => loadHistory()}>重试</button></div>}
    {rows.map((row) => <button className="mb-thread" key={row.id} disabled={reminder.busy}
      aria-current={chat?.id === row.id ? "page" : undefined} onClick={() => switchTo(row.id)}>
      <span title={row.title}>{texts[row.id] && "草稿 · "}{row.title}</span>
      {row.status !== "READY" ? <small>{label(row.status)}</small>
        : drawer === "历史对话" && <small>{date(row.updatedAt)}</small>}
    </button>)}
    {!historyProblem && !rows.length && !historyLoading && <small>{filter ? "未找到匹配的对话" : "暂无对话"}</small>}
    {historyLoading && !rows.length && <small role="status">正在加载…</small>}
  </>;

  const filteredJobs = tasks.items.filter((job) => match(job.id, job.title, job.summary, job.goal?.target ?? ""));
  const goalAttention = pendingGoals.items.filter(job =>
    ["WAITING_APPROVAL", "SUBMIT_UNKNOWN"].includes(job.status) && match(job.id, job.title, job.goal?.target ?? ""));
  const taskLine = (job: ChatTask) => <button key={job.id} onClick={() => viewTask(job.id)}>
    <span>{job.goal?.target ?? job.title}</span>
    <small>{label(job.status)} · {date(job.updatedAt)}</small>
  </button>;
  const waitingRows = reminder.list.filter((row) => !row.active && !(row.paused && row.runningVersion === row.ruleVersion));
  const pendingCount = pending + risks.length + waitingRows.length + pendingGoalCount;
  const shownRule = (row: (typeof reminder.list)[number]) =>
    drawer === "持续监控" && row.runningVersion && row.runningVersion !== row.ruleVersion
      ? { ...row, minutes: row.runningMinutes ?? row.minutes, count: row.runningCount ?? row.count }
      : row;
  const filteredRules = (drawer === "持续监控" ? reminder.list.filter((row) => row.active || row.paused || row.runningVersion) : waitingRows)
    .filter((row) => match(row.ruleId, reminderTitle(shownRule(row)))
      && (drawer !== "持续监控" || tab === "全部" || tab === (row.paused ? "已暂停" : "运行中")));
  const tabs = drawer === "长任务" ? ["全部", "进行中", "已结束", "目标任务", ...(chat ? ["本对话"] : [])] : drawer === "待处理" ? ["全部", "风险", "审核", ...(pendingGoalCount || pendingGoals.items.length ? ["任务"] : [])] :
    drawer === "持续监控" ? ["全部", "运行中", "已暂停"] : [];
  const eventRows = risks.filter((e) => match(e.title, e.id));
  const showGoals = drawer === "待处理" && (tab === "全部" || tab === "任务");
  const showEvents = drawer === "待处理" && (tab === "全部" || tab === "风险");
  const showReviews = drawer === "待处理" && (tab === "全部" || tab === "审核");
  const reviewQueue = showReviews && pending > 0 && match("规则与采集器", "审核");
  const noPending = !(showGoals && goalAttention.length || showEvents && eventRows.length
    || showReviews && filteredRules.length || reviewQueue);
  const grouped = drawer === "待处理" || drawer === "长任务" || drawer === "持续监控";
  const searchHint = drawer === "历史对话" ? "搜索已加载的对话" : drawer === "长任务" ? "搜索已加载的任务" : "按名称筛选";
  const quote = (text ? text + "\n" : "") + "> " + chosen.replaceAll("\n", "\n> ") + "\n";

  return <div className="mb-workspace">
    <aside className="mb-side">
      <button className="mb-start" disabled={reminder.busy} onClick={() => switchTo()}><Icon name="plus" />新对话</button>
      <div className="mb-line"><small>最近对话</small><button aria-label="历史对话" title="搜索历史对话" onClick={() => open("历史对话")}><Icon name="search" /></button></div>
      <div className="mb-threads">{recent(history.items.slice(0, 15))}</div>
      {simulator && <button className="mb-side-foot" onClick={() => open("持续监控")}><Icon name="health" />持续监控</button>}
      <button className="mb-side-foot" onClick={() => open("使用指南")}><Icon name="help" />使用指南</button>
    </aside>
    <section className={"mb-chat" + (empty ? " mb-empty" : "")}>
      <header className="mb-line">
        <button className="mb-mobile" onClick={() => open("历史对话")} aria-label="历史对话"><Icon name="menu" /></button>
        <h1 title={chat?.title} aria-label={chat ? undefined : "新对话"}>{chat?.title}</h1>
        <button onClick={() => open("待处理")}><Icon name="inbox" />待处理{pendingCount > 0 && <b>{pendingCount}</b>}</button>
        <button onClick={() => open("长任务")}><Icon name="clock" />长任务</button>
        <button className="mb-mobile" aria-label="新对话" title="新对话" onClick={() => switchTo()} disabled={reminder.busy}><Icon name="plus" /></button>
      </header>
      <div className="mb-transcript" ref={transcript} tabIndex={0} aria-label="对话消息" aria-live="polite">
        {empty ? <div className="mb-welcome">
          <span className="mb-bot"><Icon name="bot" /></span>
          <h2>今天想聊点什么？</h2>
        </div> : <div className="mb-stream">
          {chat?.nextCursor && <button disabled={locked} onClick={() => exchange(chatApi.history(chat.id, chat.nextCursor), "读取中…", true)}>加载更早消息</button>}
          {chat?.messages.map((m) => <article className={m.role === "USER" ? "mb-mine" : "mb-reply"} key={m.id}>
            {m.role === "ASSISTANT" && <span className="mb-bot"><Icon name="bot" /></span>}
            <div>{m.role === "ASSISTANT" ? replyText(m.content) : m.content}{refs(m.references,true)}</div>
            <button className="mb-more" aria-label="消息操作" onClick={() => {
              setChosen(m.content); setCopied(false); open("消息操作");
            }}>⋯</button>
          </article>)}
          {busy && <p className="mb-progress" role="status">{busy === "正在发送…" && isWebSearch(text) ? "正在搜索网页并核对来源…" : busy}</p>}
          {blocked && !busy && <div className="mb-progress" role="status">
            {autoWaiting && !problem ? <span>正在等待回复，收到后会自动显示。</span>
              : chat.status === "WAITING_APPROVAL" ? <>
                <span>请在原应用完成授权，再刷新回复。</span>
                <button onClick={check}>刷新回复</button>
              </> : chat.status === "SUBMIT_UNKNOWN" ? <>
                <span>消息是否送达尚未确认，请勿重复发送。</span>
                <button onClick={() => switchTo()}>另开对话</button>
              </> : <button onClick={check}>重新获取回复</button>}
          </div>}
          {(active || reminder.error) && <Reminder scope={scope + textKey} state={reminder} openEvent={viewEvent} answer={send} review={() => go("reviews")} />}
        </div>}
      </div>
      <div className="mb-compose">
        {problem && <p role="alert" className="mb-error">{problem}</p>}
        <form onSubmit={(e) => { e.preventDefault(); send(); }}>
          <button ref={toolsButton} type="button" aria-haspopup="dialog" aria-label="对话工具" title="对话工具" onClick={() => open("对话工具")}><Icon name="plus" /></button>
          <textarea ref={field} aria-label="给 Bot 发消息" rows={1} maxLength={4000}
            placeholder={blocked ? "可先查告警、任务或监控…" : reminder.draft ? "补充或修改提醒条件…" : "发消息给 MonitorBot…"}
            value={busy === "读取对话…" ? "" : text} onChange={(e) => setText(e.target.value)} readOnly={editingLocked}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                e.preventDefault(); send();
              }
            }} />
          <button className="mb-primary" type="submit" aria-label={blocked ? "查询" : "发送"} title={blocked ? "查询" : "发送"}
            disabled={!text.trim() || text.trim() === searchPrefix || locked}>{blocked ? <Icon name="search" /> : <Icon name="up" />}</button>
        </form>
        {empty && <div className="mb-starters" style={{ visibility: text.trim() ? "hidden" : "visible" }}>
          <button onClick={() => fill("连接超时和连接被拒绝有什么区别？")}><Icon name="chat" />问个问题</button>
          <button onClick={() => fill("现在有哪些未关闭的告警？")}><Icon name="search" />查告警</button>
          <button onClick={() => simulator ? fill(reminderExample) : go("requests")}><Icon name="health" />设置提醒</button>
        </div>}
      </div>
    </section>
    <dialog ref={dialog} className="mb-dialog" aria-label={drawer} data-view={drawer} onCancel={close}
      onClick={event => {
        if (event.target !== event.currentTarget) return;
        const box = event.currentTarget.getBoundingClientRect();
        if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) close();
      }}>
      <div className="mb-line mb-dialog-head">
        {grouped ? <nav className="mb-tabs">
          {(["待处理", "长任务", "持续监控"] as const).map(name =>
            (name !== "持续监控" || simulator) && <button key={name} aria-pressed={drawer === name} onClick={() => open(name)}>{name}</button>)}
        </nav> : <h2>{drawer}</h2>}
        <button aria-label="关闭" onClick={close}><Icon name="close" /></button>
      </div>
      {drawer === "目标任务" ? <GoalStart key={goalKey + goalRevision} storageKey={goalKey}
        message={text} disabled={goalBusy} cancel={close} tasks={() => open("长任务")}
        submit={(id, target) => updateGoal(() => goalApi.start(id, target, chat?.id), id)} />
        : drawer === "使用指南" ? <div className="mb-job">
        <strong>普通对话</strong>
        <p>直接提问，或从“＋”选择网页搜索。搜索时只输入公开信息。</p>
        <strong>查看告警</strong>
        <p>试问“现在有哪些未关闭的告警？”，再问“第一条为什么告警？”</p>
        <strong>一次性核验</strong>
        <p>从“＋”选择目标任务，写明要核对的内容。在长任务中查看进度与结果。</p>
        {simulator && <>
          <strong>持续监控</strong>
          <p>{reminderExample}</p>
          <p>确认试跑后，分别审核规则与采集方式。验证通过并启用后，监控才会开始。</p>
          {active ? <button onClick={close}>继续当前提醒</button> :
            <button disabled={!!text.trim() || !!blocked || locked} onClick={() => fill(reminderExample)}>填入示例，先不发送</button>}
        </>}
      </div> : drawer === "消息操作" ? <div className="mb-list">
        <button onClick={copyMessage}><Icon name="copy" />{copied ? "已复制" : "复制消息"}</button>
        <button disabled={editingLocked || quote.length > 4000} onClick={() => { close(); setText(quote); field.current?.focus(); }}><Icon name="quote" />引用</button>
        <button disabled={editingLocked || !!text.trim() || chosen.length > 4000} onClick={() => fill(chosen)}><Icon name="edit" />重新编辑</button>
        {quote.length > 4000 && <small>引用后会超过 4000 字，请复制需要的部分。</small>}
      </div> : drawer === "对话工具" ? <div className="mb-list">
        <button disabled={locked} onClick={() => open("目标任务")}><Icon name="target" />目标任务</button>
        <button disabled={locked || !!text.trim() || !!blocked} onClick={() => fill(searchPrefix)}><Icon name="globe" />网页搜索</button>
        <button disabled={locked || !!text.trim()} onClick={() => fill("现在有哪些未关闭的告警？")}><Icon name="search" />查当前告警</button>
        {text.trim() && <small>请先发送或清空输入框。</small>}
      </div> : drawer === "任务详情" ? <>
        {task && <div className="mb-job">
          <strong>{task.goal ? "目标核验 · " + label(task.status) : task.title}</strong>
          {!task.goal && <p>{task.summary || label(task.status)}</p>}
          {task.goal && <GoalTask key={task.id + ":" + task.goal.version} task={task} label={label} disabled={goalBusy}
            resume={id => switchTo(id)}
            change={action => updateGoal(() => action === "stop" ? goalApi.stop(task.id, task.goal!.version) : goalApi.refresh(task.id))} />}
          <small>创建于 {date(task.createdAt)} · 最近更新 {date(task.updatedAt)}</small>
          {task.references.length > 0 && <details open>
            <summary>查看结果与证据</summary>
            {refs(task.references)}
          </details>}
          <details>
            <summary>执行记录 · {task.steps.length} 步</summary>
            {task.steps.map((step, i) => <div className="mb-line" key={i}>{step.title}<small>{label(step.status)} · {date(step.updatedAt)}</small></div>)}
            {!task.steps.length && <p>暂无可核对的执行步骤。</p>}
            <small>任务编号 · {task.id}</small>
          </details>
          {!["DONE", "FAILED", "STOPPED"].includes(task.status) && (!task.goal?.canRefresh || drawerProblem) &&
            <button disabled={goalBusy} onClick={() => viewTask(task.id)}>刷新进度</button>}
        </div>}
        <button onClick={backToTasks}>{taskOrigin.current?.drawer === "待处理" ? "返回待处理" : "返回长任务"}</button>
      </> : <>
        <input type="search" aria-label={searchHint} value={filter} placeholder={searchHint} onChange={(e) => setFilter(e.target.value)} />
        <div className="mb-filters">
        {tabs.map((name) => <button key={name} aria-pressed={tab === name} onClick={() => {
          if (drawer === "长任务") {
            setTasks({items: []});
            setDrawerProblem("");
            void loadTasks(undefined, name);
          }
          setTab(name);
        }}>{name}</button>)}
        </div>
        <div className="mb-list">
          {drawer === "历史对话" ? <>
            {recent(threads)}
            {history.nextCursor && <button disabled={historyLoading} onClick={() => loadHistory(history.nextCursor)}>加载更早对话</button>}
            <button className="mb-mobile" onClick={() => open("使用指南")}><Icon name="help" />使用指南</button>
          </> : drawer === "长任务" ? <>
            {!loading && !drawerProblem && !filteredJobs.length && <small>没有匹配的长任务</small>}
            {filteredJobs.map(taskLine)}
            {tasks.nextCursor && <button disabled={loading} onClick={() => loadTasks(tasks.nextCursor)}>加载更多任务</button>}
          </> : <>
            {showGoals && <>
              {goalAttention.map(taskLine)}
              {pendingGoals.nextCursor && <button disabled={loading} onClick={() => loadPendingGoals(pendingGoals.nextCursor)}>加载更多待核实任务</button>}
            </>}
            {showEvents && eventRows.map((event) =>
              <button key={event.id} onClick={() => viewEvent(event.id)}>{event.title}<small>{date(event.observedAt)} · {event.verdict === "RISK" ? "风险" : "待确认"}</small></button>)}
            {reminder.error && <p role="alert" className="mb-error">{reminder.error}</p>}
            {(drawer === "持续监控" || showReviews) && filteredRules.map((row) =>
              <button key={row.ruleId} disabled={reminder.busy} onClick={() => { reminder.select(row); close(); }}>
                <span>{reminderTitle(shownRule(row))}</span>
                <small>{row.runningVersion && row.runningVersion !== row.ruleVersion &&
                  <>v{row.runningVersion} · {row.paused ? "已暂停" : "运行中"} · </>}v{row.ruleVersion} · {phase(row)}</small>
              </button>)}
            {drawer === "持续监控" && !filteredRules.length && !reminder.error && simulator && <small>暂无匹配的连接监控</small>}
            {drawer === "待处理" && !loading && !drawerProblem && !reminder.error && noPending &&
              <small>{filter ? "未找到匹配的事项" : "暂无待处理事项"}</small>}
            {(reviewQueue || drawer === "持续监控") &&
              <button onClick={() => { close(); navigate("reviews"); }}>{reviewQueue ? "待审核规则与采集器 · " + pending : "全部规则与采集器"}</button>}
          </>}
        </div>
      </>}
      {loading && <p role="status">读取中…</p>}
      {goalBusy && <p role="status">正在核对目标任务，可关闭后在长任务中找回。</p>}
      {drawerProblem && <p className="mb-error" role="alert">{drawerProblem}
        {grouped && <button onClick={() => drawer === "长任务" ? loadTasks() : loadPendingGoals()}>重试</button>}
      </p>}
    </dialog>
  </div>;
}
