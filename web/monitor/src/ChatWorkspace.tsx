import { requestIntent, requestPrompt } from "./request-intent";
import { captureFrame, prepareAttachment } from "./composer-tools";
import { NativeBots, botPath } from "./NativeBots";
import type { BotDirectory } from "./native-contract";
import { useEffect, useRef, useState } from "react";
import { ChatActionCard } from "./ChatActionCard";
import { MarkdownReply } from "./MarkdownReply";
import { readDraft, saveDraft, beginMessage, finishMessage } from "./draft-storage";
import { request, chatApi, MonitorApiError } from "./api";
import type { MonitorEvent } from "./types";
import type { ChatAttachment, ChatDetail, ChatPage, ChatReference, ChatSummary, ChatTask } from "./chat-contract";
import { isReminder, reminderExample, reminderTitle } from "./chat-intent";
import { Reminder, useReminders } from "./Reminder";
import "./chat.css";
import { BotTasks } from "./BotTasks";

const paths = {
  pin: "M8 3h8l-1 8 4 4H5l4-4zM12 15v7",
  up: "M12 20V4m-7 7 7-7 7 7",
  copy: "M8 8h12v13H8z M15 5V3H4v12h2",
  quote: "M4 6h6v7l-4 5m-2-5h6 M14 6h6v7l-4 5m-2-5h6",
  edit: "M16 4l4 4M3 21l5-1L21 7l-4-4L4 16z",
  paperclip: "M21 11 12 20a6 6 0 0 1-8-9l9-9a4 4 0 0 1 6 6L9 18a2 2 0 1 1-3-3l9-9",
  point: "M10 10l11 5-5 1-1 5zM6 6 3 3M10 5V2M5 10H2M13 6l2-2M6 13l-2 2",
  compose: "M12 4H5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2v-7M18 3l3 3-10 10-4 1 1-4z",
  target: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M16 12a4 4 0 1 1-8 0 4 4 0 1 1 8 0",
  help: "M22 12A10 10 0 1 1 2 12a10 10 0 1 1 20 0M9 9a3 3 0 1 1 4 3c-1 .5-1 1-1 2m0 3v.2",
  close: "M6 6l12 12M18 6 6 18",
  chat: "M5 18 3 21l.8-5A9 9 0 1 1 8 20H5z M8 10h8m-8 4h5",
  inbox: "M4 4h16l2 11v5H2v-5L4 4z M2 14h6l1 3h6l1-3h6",
  health: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M5 12h4l2-5 3 10 2-5h3",
  bot: "M10 4Q11 11 18 12Q11 13 10 21Q9 13 2 12Q9 11 10 4ZM19 2v6m-3-3h6M18 16v4m-2-2h4",
  plus: "M5 12h14M12 5v14",
  search: "M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0M15 15l6 6",
  clock: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M12 6v6l4 2",
  sliders: "M4 7h5m4 0h7M4 17h9m4 0h3M13 7a2 2 0 1 1-4 0 2 2 0 1 1 4 0M17 17a2 2 0 1 1-4 0 2 2 0 1 1 4 0",
  menu: "M3 4h18v16H3z M9 4v16",
};
function Icon({ name }: { name: keyof typeof paths }) {
  return <svg aria-hidden="true" viewBox="0 0 24 24"><path d={paths[name]} /></svg>;
}

type Destination = "chat" | "reviews" | "health" | "events" | "requests" | "overview" | "capabilities" | "notifications";

type Drawer = "Bot 设置" | "消息操作" | "历史对话" | "对话工具" | "任务详情";
interface Props {
  linkedChat: string|undefined;
  clearLinkedChat:()=>void;
  scope: string;
  target: { kind: string; id: string; version: number } | undefined;
  clearTarget: () => void;
  visible: boolean;
  simulator: boolean;
  events: MonitorEvent[];
  openEvent: (id: string) => void;
  openGap: (id:string) => void;
  openRequest: (id: string) => void;
  refresh: () => void;
  navigate: (destination: Destination, target?: {kind:"rules"; id:string; version:number; name:string}) => void;
}
const date = (value: string) => new Date(value).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
const statusNames: Record<string, string> = {
  READY: "可继续", SUBMITTING: "提交中", WORKING: "处理中", WAITING_APPROVAL: "待确认", SUBMIT_UNKNOWN: "提交结果未知",
  FAILED: "失败", DONE: "已完成", QUEUED: "已排队", RUNNING: "运行中", COMPLETED: "已完成", CANCELLED: "已取消", STOPPED: "本地已停止",
};
const label = (status: string) => statusNames[status] ?? status;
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

export function ChatWorkspace({ scope, linkedChat, clearLinkedChat, target, clearTarget, visible, simulator, events, refresh, openEvent, openRequest, openGap, navigate }: Props) {
  const [history, setHistory] = useState<ChatPage<ChatSummary>>({ items: [] });
  const [chat, setChat] = useState<ChatDetail>();
  const [directory,setDirectory]=useState<BotDirectory>();
  const [botError,setBotError]=useState("");
  const [selected,setSelected]=useState(()=>readDraft(scope+"selectedBot"));
  const currentBot=chat ? chat.nativeBot??"" : selected==="restricted"?"":selected||directory?.items[0]?.id||"";
  const assistant=directory?.items.find(b=>b.id===currentBot);
  async function reloadBots(){
    try{setDirectory(await request<BotDirectory>(botPath));setBotError("");}
    catch{setBotError("助手配置暂不可用，请刷新。");}
  }
  useEffect(()=>{if(visible)void reloadBots()},[visible]);
  function remember(bot:string,chatId?:string) {
    const key=bot||"restricted";
    setSelected(key);
    saveDraft(scope+"selectedBot",key);
    if(chatId) saveDraft(scope+"lastChat:"+key,chatId);
  }
  function chooseBot(id:string) {
    if(locked)return;
    if(id===currentBot && chat){close();return;}
    void switchTo(undefined,undefined,id);
  }
  const [tools,setTools]=useState<Record<string,{goal?:boolean;attachment?:ChatAttachment}>>({});
  const fileInput=useRef<HTMLInputElement>(null);
  const [preparing,setPreparing]=useState(false);
  const [texts, setTexts] = useState<Record<string, string>>({ new: readDraft(scope + "input:new") });
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState("");
  const [drawer, setDrawer] = useState<Drawer>();
  const [searchHistory,setSearchHistory] = useState(false);
  const [filter, setFilter] = useState("");
  const [foldHistory,setFoldHistory]=useState(false);
  const [foldTasks,setFoldTasks]=useState(false);
  const [showTasks, setShowTasks] = useState(false);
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
  const toolsButton = useRef<HTMLButtonElement | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const drawerRevision = useRef(0);
  const historyRevision = useRef(0);
  const sessionRevision = useRef(0);
  const reminder = useReminders(simulator, visible, refresh, scope, false, events.map(e=>e.id + ":" + e.status).join(","));
  const textKey = chat?.id ?? (currentBot?"new:"+currentBot:"new");
  const text = texts[textKey] ?? readDraft(scope+"input:"+textKey);
  const inputKey = scope + "input:" + textKey;
  const setText = (value: string) => {
    setTexts((current) => ({ ...current, [textKey]: value }));
    if (text.trim() !== value.trim()) saveDraft(inputKey + ":pending");
    if (!saveDraft(inputKey, value)) setProblem("浏览器无法保存草稿，请在此页完成输入。");
  };
  const active = reminder.selected || reminder.draft;
  const empty = !chat && !active && !busy && !reminder.error;
  const blocked = chat && !["READY", "FAILED"].includes(chat.status);
  const paused = chat?.status==="WAITING_APPROVAL";
  const autoWaiting = chat?.status === "WORKING" || chat?.status === "SUBMITTING";
  const waiting = chat?.status === "WORKING" || chat?.status === "WAITING_APPROVAL";
  const locked = !!busy || reminder.busy || preparing;
  const tool=tools[textKey];
  function updateTool(value:{goal?:boolean;attachment?:ChatAttachment}) {
    saveDraft(inputKey+":pending");
    setTools(prev=>({...prev,[textKey]:value}));
    field.current?.focus();
  }
  async function attach(file?:File) {
    if(locked || blocked || !assistant)return;
    close();
    setPreparing(true);
    setProblem("");
    const rev=sessionRevision.current;
    try {
      const attachment=await (file ? prepareAttachment(file) : captureFrame());
      if(rev===sessionRevision.current)updateTool({attachment});
    } catch(e) {
      if(rev===sessionRevision.current && !(e instanceof DOMException && e.name==="NotAllowedError"))
        setProblem(e instanceof Error ? e.message : "无法准备附件。");
    } finally { setPreparing(false); }
  }
  const editingLocked = busy === "正在发送…" || busy === "读取对话…";

  function revoke(e: unknown) {
    if (e instanceof MonitorApiError && [401,403].includes(e.status)) {
      ++sessionRevision.current;
      ++historyRevision.current;
      setBusy("");
      setHistoryLoading(false);
      close();
      setHistory({ items: [] });
      setChat(undefined);
      setTask(undefined);
      refresh();
    }
  }

  async function loadHistory(before?: string) {
    const rev = ++historyRevision.current;
    setHistoryLoading(true);
    try {
      const next = await chatApi.list(before);
      if (rev !== historyRevision.current) return;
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

  function open(target: Drawer) {
    ++drawerRevision.current;
    setDrawer(target);
    dialog.current?.scrollTo(0, 0);
    setDrawerProblem("");
    setLoading(false);
    if (target === "历史对话") {
      setFilter("");
      void loadHistory();
    }
  }

  async function viewTask(id: string) {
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
      ref.kind === "gap" ? <button key={ref.id} onClick={() => openGap(ref.id)}>查看 AI 述求</button> :
      ref.kind === "request" ? <button key={ref.id} onClick={() => openRequest(ref.id)}>查看需求 · {ref.title}</button> :
      ref.kind === "news" ? <a className="mb-headline" key={ref.id} href={ref.url} target="_blank" rel="noopener noreferrer">
        <span>{ref.title} ↗</span>
        <small>{ref.source} · {new Date(ref.publishedAt).toLocaleString("zh-CN", {timeZone:"Asia/Shanghai",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit"})}</small>
      </a> :
      <button key={ref.kind + ref.id} onClick={() => ref.kind === "task" ? viewTask(ref.id) : viewEvent(ref.id)}>
        {ref.kind === "task" ? "任务详情 · " + ref.title : !inline ? "查看事件 · " + ref.title : links.length===1 ? "查看证据" : "查看第 " + (links.indexOf(ref)+1) + " 条证据"}
      </button>)}</div>;
  }

  const [anchor,setAnchor]=useState<string>();
  async function switchTo(id?: string, turnId?:string, resumeBot?:string, pin = false) {
    if (reminder.busy) return;
    close();
    setFilter("");
    const rev = ++sessionRevision.current;
    setAnchor(undefined);
    priorBottom.current = null;
    setProblem("");
    if (pin) document.querySelector(".mb-threads")?.scrollTo(0,0);
    if (!pin && !id && resumeBot===undefined) {
      remember(currentBot);
      reminder.switchDraft("new");
      setChat(undefined);
      setBusy("");
      field.current?.focus();
      return;
    }
    setBusy("读取对话…");
    try {
      if (pin) {
        const saved = await chatApi.pin(id);
        if (rev !== sessionRevision.current) return;
        void loadHistory();
        if (saved.chatId) id = saved.chatId;
        else resumeBot = currentBot;
      }
      let value:ChatDetail;
      if(resumeBot!==undefined){
        const preferred=readDraft(scope+"lastChat:"+(resumeBot||"restricted"));
        const result=await chatApi.resume(resumeBot,preferred);
        if (rev!==sessionRevision.current)return;
        if (!result.chat) {
          remember(resumeBot);
          reminder.switchDraft("new");
          setChat(undefined);
          return;
        }
        value=result.chat;
        if((value.nativeBot??"")!==resumeBot)throw new Error("无法确认原对话的助手。");
      } else value=await chatApi.history(id!);
      const chatId=value.id;
      const seen = new Set<string>();
      while (turnId && !value.messages.some(m=>m.id===turnId) && value.nextCursor && !seen.has(value.nextCursor)) {
        if (rev !== sessionRevision.current) return;
        seen.add(value.nextCursor);
        const older = await chatApi.history(chatId,value.nextCursor);
        const {nextCursor:_,...rest}=value;
        value={...rest,messages:[...older.messages,...value.messages],...(older.nextCursor?{nextCursor:older.nextCursor}:{})};
      }
      if (rev === sessionRevision.current) {
        remember(value.nativeBot??"",chatId);
        const input = readDraft(scope + "input:" + chatId);
        setTexts((current) => ({ ...current, [chatId]: current[chatId] ?? input }));
        reminder.switchDraft(chatId);
        if (turnId && value.messages.some(m=>m.id===turnId)) setAnchor(turnId);
        else if (turnId) setProblem("已打开原对话，发起消息已不可用。");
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
        remember(next.nativeBot??"",next.id);
        if(sentId) setTools(prev=>{const copy={...prev};delete copy[textKey];return copy;});
        setChat(mergeRecent(chat, next));
        if (sentId && next.messages.findLast(m=>m.role!=="NOTICE")?.references?.some(r=>r.kind==="request")) refresh();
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
    if (!message || locked) return;
    if(tool?.attachment || tool?.goal) {
      if(!assistant || blocked){setProblem("请在可发送的原生助手对话中使用该工具。");return;}
      const requestId=beginMessage(inputKey,message,false);
      void exchange(chatApi.send({
        ...(chat ? {chatId:chat.id} : {nativeBot:currentBot}), requestId, message,
        ...(tool.goal ? {mode:"goal"} : {}), ...(tool.attachment ? {attachment:tool.attachment} : {}),
      }),"正在发送…",false,requestId);
      return;
    }
    if(!chat&&!directory&&!botError){setProblem("正在读取助手配置，请稍后再发送。");return;}
    if(!chat && currentBot && !assistant){setProblem("上次选择的助手暂不可用，请在 Bot 设置中刷新或切换助手。");return;}
    if (message.length > 4000) { setProblem("消息过长，请分段发送。"); return; }
    if (/^(?:请|帮我|请帮我)?(?:查看|查一下|查询|查|列出|有哪些|我的|发起|新建|开始)?(?:全部|所有|我的)?(?:长任务|目标任务|任务)(?:有哪些|列表|进度|详情)?[？?。！!]*$/.test(message)) {
      setShowTasks(true);
      if (raw === text) setText("");
      return;
    }
    if (reminder.draft && /^(取消|算了|不用监控|不想监控|不要监控)[。！!]*$/.test(message)) {
      reminder.select(); setText(""); return;
    }
    const registering = requestIntent(message)?.explicit || chat?.messages.findLast(m=>m.role!=="NOTICE")?.content === requestPrompt;
    if (!blocked && simulator && !registering && isReminder(message, Boolean(reminder.draft))) {
      reminder.describe(message);
      if (raw === text) setText("");
      return;
    }
    const requestId = beginMessage(inputKey, message, !!blocked);
    void exchange(chatApi.send({
      ...(blocked ? {localOnly: true} : {}),
      ...(chat ? { chatId: chat.id } : currentBot?{nativeBot:currentBot}:{}), requestId, message,
    }), "正在发送…", false, requestId);
  }

  const entered = useRef(false);
  useEffect(()=>{
    if (!visible) { entered.current=false; return; }
    if (entered.current) return;
    if (linkedChat || target) { entered.current=true; void loadHistory(); return; }
    if ((!directory && !botError) || reminder.busy) return;
    entered.current=true;
    void switchTo(undefined,undefined,undefined,true);
  },[visible,directory,linkedChat,target,reminder.busy,botError]);

  useEffect(() => {
    if (!visible || (!chat?.pinned && !paused) || autoWaiting || busy) return;
    const rev = sessionRevision.current;
    let cancelled = false;
    const timer = setInterval(async () => {
      if (document.hidden) return;
      try {
        const next = paused ? await chatApi.refresh(chat.id) : await chatApi.history(chat.id);
        if (cancelled || rev !== sessionRevision.current) return;
        if (next.status!==chat.status || next.pinned!==chat.pinned) void loadHistory();
        if (next.status!==chat.status || next.pinned!==chat.pinned || next.pending?.id!==chat.pending?.id || next.messages.at(-1)?.id !== chat.messages.at(-1)?.id) setChat(mergeRecent(chat,next));
      } catch (e) { if (!cancelled) revoke(e); }
    },12000);
    return () => { cancelled=true; clearInterval(timer); };
  },[visible,chat,autoWaiting,busy,paused]);

  useEffect(()=>{
    if (visible && linkedChat && !reminder.busy) {
      void switchTo(linkedChat);
      clearLinkedChat();
    }
  },[visible,linkedChat,reminder.busy]);
  useEffect(() => { if (!visible) { close(); setShowTasks(false); } }, [visible]);
  useEffect(() => {
    if (!visible || !target) return;
    void reminder.reload(target);
    clearTarget();
  }, [visible, target]);
  useEffect(() => {
    const hydrate=paused && chat?.nativeBot && !chat.pending;
    if (!visible || !chat || (!autoWaiting && !hydrate) || busy || problem) return;
    const rev = sessionRevision.current;
    let cancelled = false;
    let delay = paused ? 500 : chat.nativeBot ? 1200 : 3000;
    async function poll(current: ChatDetail) {
      if (cancelled || rev !== sessionRevision.current) return;
      try {
        const next = current.status === "WORKING" || current.status==="WAITING_APPROVAL" ? await chatApi.refresh(current.id) : await chatApi.history(current.id);
        if (cancelled || rev !== sessionRevision.current) return;
        if (hydrate && next.status==="WAITING_APPROVAL" && !next.pending &&
            next.messages.at(-1)?.content===current.messages.at(-1)?.content) return;
        if (current.nativeBot || next.pending || next.status !== current.status || next.messages.at(-1)?.id !== current.messages.at(-1)?.id) {
          setChat(mergeRecent(current, next));
          if(next.status!==current.status)void loadHistory();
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
  }, [chat, visible, busy, problem, autoWaiting, paused]);
  useEffect(() => {
    const panel = dialog.current;
    if (!drawer || !panel) return;
    if (!panel.open) panel.showModal();
    const place = () => {
      const anchor = toolsButton.current?.getBoundingClientRect();
      if (!anchor) return;
      panel.style.setProperty("--tool-left", Math.min(anchor.left, window.innerWidth - panel.offsetWidth - 10) + "px");
      const bottom = Math.min(window.innerHeight - panel.scrollHeight - 12, window.innerHeight - anchor.top + 10);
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
    if (anchor && !busy && element.querySelector(".task-anchor")) {
      element.querySelector(".task-anchor")?.scrollIntoView({block:"center"});
      return;
    }
    element.scrollTop = element.scrollHeight - (priorBottom.current ?? 0);
    priorBottom.current = null;
    // The duplicate check inserts the trial buttons after the draft first renders.
  }, [chat?.pending?.id, chat?.messages.at(-1)?.id, reminder.draft, reminder.draft && reminder.loaded,
    reminder.selected?.ruleId, reminder.selected?.ruleVersion, reminder.selected?.active, reminder.selected?.eventId,
    busy, visible, problem, reminder.note, reminder.justApproved, reminder.error]);
  useEffect(() => {
    if (!field.current) return;
    field.current.style.height = "auto";
    field.current.style.height = field.current.scrollHeight + "px";
  }, [text, visible]);

  useEffect(()=>{
    if (!anchor) return;
    const timer=window.setTimeout(()=>setAnchor(undefined),4800);
    return ()=>window.clearTimeout(timer);
  },[anchor]);

  const match = (...values: string[]) => values.join(" ").toLowerCase().includes(filter.trim().toLowerCase());
  const threads = history.items.filter((row) => match(row.title, row.id));
  const historyList = (compact: boolean) => <>
    {(!compact || searchHistory || filter) && <input type="search" autoFocus={compact} placeholder="搜索已加载的对话" aria-label="搜索已加载的对话" value={filter} onChange={e => setFilter(e.target.value)} />}
    <div className={compact ? "mb-threads" : "mb-list"}>
      {historyProblem && <div className="mb-error">{historyProblem} <button onClick={() => loadHistory()}>重试</button></div>}
      {threads.map((row) => <div className="mb-history-row" key={row.id}>
        <button className="mb-thread" disabled={reminder.busy}
          aria-current={chat?.id === row.id ? "page" : undefined} onClick={() => switchTo(row.id)}>
          <Icon name="chat"/><span title={row.title}>{texts[row.id] && "草稿 · "}{row.title}
            {row.pinned && <small>置顶 · {row.nativeBot ? directory?.items.find(b=>b.id===row.nativeBot)?.name ?? "原助手" : "对话助手"}</small>}
          </span>
          {row.status !== "READY" ? <small>{label(row.status)}</small>
            : !compact && !row.pinned && <small>{date(row.updatedAt)}</small>}
        </button>
        <button className="mb-pin" aria-label={"置顶会话 · "+row.title} aria-pressed={!!row.pinned}
          title={row.pinned ? "默认打开此会话并接收监控通知" : "置顶并在此会话接收监控通知"}
          disabled={locked || row.pinned} onClick={()=>switchTo(row.id,undefined,undefined,true)}><Icon name="pin"/></button>
      </div>)}
      {!historyProblem && !threads.length && !historyLoading && <small>{filter ? "未找到匹配的对话" : "暂无对话"}</small>}
      {historyLoading && !threads.length && <small role="status">正在加载…</small>}
      {history.nextCursor && <button disabled={historyLoading} onClick={() => loadHistory(history.nextCursor)} className="mb-history-more">更多</button>}
    </div>
  </>;

  const quote = (text ? text + "\n" : "") + "> " + chosen.replaceAll("\n", "\n> ") + "\n";

  return <div className={"mb-workspace"+(foldHistory?" fold-history":"")+(foldTasks?" fold-tasks":"")}>
    <aside className="mb-side" aria-label="历史对话">
      <div className="mb-line history-title">
        <h2>历史对话</h2>
        <button aria-expanded={searchHistory || !!filter} aria-label={searchHistory || filter ? "清除历史搜索" : "搜索历史对话"}
          onClick={()=>{setSearchHistory(!searchHistory && !filter);setFilter("");}}>
          {searchHistory || filter ? "×" : <Icon name="search"/>}
        </button>
      </div>
      {!foldHistory && historyList(true)}
    </aside>
    <section className={"mb-chat" + (empty ? " mb-empty" : "")} aria-label={chat?.title || "新对话"}>
      <header className="mb-line">
        <button className="history-fold" aria-expanded={!foldHistory} aria-label={foldHistory?"展开会话栏":"收起会话栏"} title={foldHistory ? "展开历史对话" : "收起历史对话"} onClick={()=>setFoldHistory(!foldHistory)}><Icon name="menu"/></button>
        <button className="mb-mobile" onClick={() => open("历史对话")} aria-label="历史对话" title="历史对话" aria-haspopup="dialog"><Icon name="menu" /></button>
        <button className="native-picker" disabled={locked} title={assistant?assistant.model+" · 全部工具 · 需要审批时会提示你":"选择助手和模型"} aria-label="切换助手与 Bot 设置" aria-haspopup="dialog" onClick={()=>open("Bot 设置")}>
          <span>{assistant?.name||(currentBot?"原助手":"对话助手")}</span>
        </button>
        <span className="new-thread"><button disabled={locked} aria-label="新对话" title="新对话" onClick={()=>switchTo()}><Icon name="compose"/></button></span>
        {foldTasks && <button className="tasks-fold" aria-label="展开任务栏" title="展开任务栏" onClick={() => setFoldTasks(false)}><Icon name="menu" /></button>}
        <button className="phone-tasks" aria-label="查看任务记录" title="查看任务" aria-haspopup="dialog" onClick={() => setShowTasks(true)}><Icon name="menu" /></button>
      </header>
      <div className="mb-transcript" ref={transcript} tabIndex={0} aria-label="对话消息" aria-live="polite">
        {empty ? <div className="mb-welcome">
          <span className="mb-bot"><Icon name="bot" /></span>
          <h2>今天想聊点什么？</h2>

        </div> : <div className="mb-stream">
          {chat?.nextCursor && <button disabled={locked} onClick={() => exchange(chatApi.history(chat.id, chat.nextCursor), "读取中…", true)}>加载更早消息</button>}
          {chat?.messages.map((m) => m.role==="NOTICE" ?
            <article key={m.id} className="mb-chat-notice">
              <small>监控通知 · {date(m.createdAt)}</small>
              <div>{m.content}{refs(m.references,true)}</div>
            </article> : <article className={m.role === "USER" ? (anchor===m.id?"mb-mine task-anchor":"mb-mine") : "mb-reply"} key={m.id}>
            {m.role === "ASSISTANT" && <span className="mb-bot"><Icon name="bot" /></span>}
            <div>{m.role === "ASSISTANT" ? <MarkdownReply content={m.content} /> : m.content}{refs(m.references,true)}
              {m.receipts?.map((receipt,i)=><small className="mb-receipt" key={i}>{receipt}</small>)}
            </div>
            <button className="mb-more" aria-label="消息操作" onClick={() => {
              setChosen(m.content); setCopied(false); open("消息操作");
            }}>⋯</button>
          </article>)}
          {busy && <p className="mb-progress" role="status">{busy}</p>}
          {chat?.pending && <ChatActionCard action={chat.pending} key={chat.pending.id} locked={locked}
            respond={choice=>{
              if(locked)return;
              const operation=chatApi.respond(chat.id,choice).catch(async error=>{
                // A second tab or a lost reply can invalidate the card. Only
                // read the current state, never replay an approval.
                if(error instanceof MonitorApiError && [401,403].includes(error.status))throw error;
                const next=await chatApi.history(chat.id);
                if(next.pending?.id===choice.actionId)throw error;
                return next;
              });
              void exchange(operation,"正在提交…");
            }} />}
          {blocked && !busy && !chat.pending && <div className="mb-progress" role="status">
            {autoWaiting && !problem ? <span>{chat.nativeBot?"助手正在执行，进度会自动更新。":"正在等待回复，收到后会自动显示。"}</span>
              : paused ? <>
                <span>正在等待任务更新</span>
                <button onClick={check}>重新核对</button>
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
        <input hidden ref={fileInput} type="file" aria-label="选择附件" onChange={e=>{
          const file=e.target.files?.[0];e.target.value="";
          if(file)void attach(file);
        }}/>
        {(tool?.goal || tool?.attachment) && <div className="composer-choice">
          {tool.attachment?.mime.startsWith("image/") ?
            <img src={`data:${tool.attachment.mime};base64,${tool.attachment.data}`} alt="待发送图片预览"/> :
            <Icon name={tool.goal?"target":"paperclip"}/>}
          <span>{tool.goal?"做到完成":tool.attachment?.name}</span>
          <button disabled={locked} aria-label="移除对话工具" onClick={()=>updateTool({})}><Icon name="close"/></button>
        </div>}
        <form onSubmit={(e) => { e.preventDefault(); send(); }}>
          <button type="button" ref={toolsButton} aria-haspopup="dialog" aria-label="对话工具" title="对话工具" onClick={() => open("对话工具")}><Icon name="plus" /></button>
          <textarea ref={field} aria-label="给 Bot 发消息" rows={1} maxLength={4000}
            placeholder={tool?.goal?"描述要完成的目标…":tool?.attachment?"说明要对附件做什么…":blocked ? "可先查告警、任务或监控…" : reminder.draft ? "补充或修改提醒条件…" : "直接提问，或查询已有记录…"}
            value={busy === "读取对话…" ? "" : text} onChange={(e) => setText(e.target.value)} readOnly={editingLocked}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                e.preventDefault(); send();
              }
            }} />
          <button className="mb-primary" type="submit" aria-label={blocked ? "查询" : "发送"} title={blocked ? "查询" : "发送"}
            disabled={!text.trim() || locked}>{blocked ? "查询" : "发送"}</button>
        </form>
        {empty && <div className="mb-starters" style={{ visibility: text.trim() || tool?.goal || tool?.attachment ? "hidden" : "visible" }}>
          <button onClick={() => fill("连接超时和连接被拒绝有什么区别？")}><Icon name="chat" />问个问题</button>
          <button onClick={() => fill("现在有哪些未关闭的告警？")}><Icon name="search" />查告警</button>
          <button onClick={() => simulator ? fill(reminderExample) : go("requests")}><Icon name="health" />设置提醒</button>
        </div>}
      </div>
    </section>
    {visible && <BotTasks go={({chatId,turnId})=>void switchTo(chatId,turnId)} fold={()=>setFoldTasks(true)} revision={chat?.nativeBot && autoWaiting ? chat.id : chat?.updatedAt} showList={showTasks} closeList={() => setShowTasks(false)} />}
    <dialog ref={dialog} className="mb-dialog" aria-label={drawer} data-view={drawer} onCancel={close}
      onClick={event => {
        if (event.target !== event.currentTarget) return;
        const box = event.currentTarget.getBoundingClientRect();
        if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) close();
      }}>
      {drawer!=="对话工具" && <div className="mb-line mb-dialog-head">
        <h2>{drawer}</h2>
        <button aria-label="关闭" onClick={close}><Icon name="close" /></button>
      </div>}
      {drawer === "Bot 设置" ? <div className="mb-job">
        {botError&&<div className="mb-error">{botError}<button onClick={()=>void reloadBots()}>重试</button></div>}
        {directory?.settings?<NativeBots directory={directory} current={currentBot} choose={chooseBot} reload={reloadBots}/>:!botError&&<small>{directory?"暂未连接助手服务。你可以先查本机告警、登记监控需求。":"正在读取助手配置…"}</small>}
      </div> : drawer === "消息操作" ? <div className="mb-list">
        <button onClick={copyMessage}><Icon name="copy" />{copied ? "已复制" : "复制消息"}</button>
        <button disabled={editingLocked || quote.length > 4000} onClick={() => { close(); setText(quote); field.current?.focus(); }}><Icon name="quote" />引用</button>
        <button disabled={editingLocked || !!text.trim() || chosen.length > 4000} onClick={() => fill(chosen)}><Icon name="edit" />重新编辑</button>
        {quote.length > 4000 && <small>引用后会超过 4000 字，请复制需要的部分。</small>}
      </div> : drawer === "对话工具" ? <div className="mb-list">
        <button disabled={!assistant || locked || !!blocked || !!tool?.goal} onClick={()=>{close();fileInput.current?.click();}}><Icon name="paperclip"/>附加文件</button>
        <button disabled={!assistant || locked || !!blocked || !!tool?.attachment} aria-pressed={!!tool?.goal}
          onClick={()=>{close();updateTool({goal:!tool?.goal});}}><Icon name="target"/>做到完成</button>
        <button disabled={!assistant || locked || !!blocked || !!tool?.goal} onClick={()=>void attach()}><Icon name="point"/>Show and tell</button>
        {!assistant ? <small>请先在顶部选择已连接的助手。</small>
          : blocked ? <small>当前任务结束后可使用工具。</small>
          : tool?.goal || tool?.attachment ? <small>做到完成仅支持文字目标。</small> : null}
      </div> : drawer === "任务详情" ? <>
        {task && <div className="mb-job">
          <strong>{task.goal ? "目标核验 · " + label(task.status) : task.title}</strong>
          {!task.goal && <p>{task.summary || label(task.status)}</p>}
          {task.goal && <p>{task.goal.answer || task.goal.target}</p>}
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
        </div>}
      </> : drawer === "历史对话" && historyList(false)}
      {loading && <p role="status">读取中…</p>}
      {drawerProblem && <p className="mb-error" role="alert">{drawerProblem}</p>}
    </dialog>
  </div>;
}
