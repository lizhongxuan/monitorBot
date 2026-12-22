import { trimRequest } from "../../../server/monitor/task-handoff.ts";
import { FilePanel, FileViewer, type Selection } from "./files/FilePanel";
import { MAX_LOCAL_FILES } from "./local-delivery-contract";
import { LocalDelivery } from "./LocalDelivery";
import { useMergeDemo } from "./MergeDemo";
import type { FileVersion } from "./file-contract";
import { ReviewDetailsMode, SourceDetails } from "./SourceDetails";
import { canAddTable, captureFrame, prepareAttachments } from "./composer-tools";
import { Fragment, type ReactNode, type RefObject, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Growth } from "./Growth";
import { BranchProposal, DigestProposal } from "./GithubWatch";
import { ChatActionCard } from "./ChatActionCard";
import { MarkdownReply, QuotePreview } from "./MarkdownReply";
import { readDraft, saveDraft, beginMessage, finishMessage, clearOutgoing, readOutgoing, readOutbox, saveOutgoing } from "./draft-storage";
import { chatApi, LEGACY_SEND_REJECTED, monitorApi, MonitorApiError } from "./api";
import type { Entry } from "./WorkViews";
import type { MonitorEvent } from "./types";
import { ASSISTANT_NOT_CONNECTED, type ChatAttachment, type ChatDetail, type ChatMessage, type ChatReference, type ChatTask, type MessageQuote, type SendChatBody } from "./chat-contract";
import { reminderTitle } from "./chat-intent";
import { Reminder, useReminders } from "./Reminder";
import "./chat.css";
import "./sessions.css";
import { BotTasks } from "./BotTasks";
import { BotSettings, type SubBotNavigation } from "./BotSettings";
import { UpstreamSessions } from "./UpstreamSessions";
import { SessionSide, TaskRail, clock, useSessionData, useSideUi } from "./SessionNav";
import { TaskPage } from "./TaskPage";
import { appendLine, finderSessions, handoffView, OPEN_MAIN, OPEN_SESSION, OPEN_SESSIONS, rowMeta, sayInMainPrefix, statusMeta, subBots, taskHash, taskRows, TRIAGE_ROW, TRIAGE_TITLE, type FinderSessions, type SubRow } from "./sessions";
import { ProxyAnswers, useTriageCards, TriageLog } from "./RoleCards";
import { createMainBot, refreshAssistantStatus, useAssistantStatus } from "./assistant-status";
import { taskApi } from "./task-api";
import { REVISE_TOO_LONG, type TaskCommandKind, type TaskCommandView, type TaskView } from "./task-contract";
import { ReviewRecord, TaskConfirmCard, taskHeaderControls, type CardDraft } from "./TaskControls";
import { eventLabel, noticeBrief } from "./monitor-notice";
import { MonitorActivity, LocalReminders, ReceiptDetails, useLocalReminders } from "./LocalReminders";
import { pendingApi, pinnedUpdates, placeReminders } from "./local-reminders";
import { ringPending, ringSeen } from "./ring";
import { useUnreadReviews } from "./review-reads";
import { PENDING_CHANGED, PENDING_POLL_MS, reviewCount, type PendingView } from "./pending-contract";
import type { ReminderView } from "./reminder-contract";
import { RevokeCard, revokeApi } from "./RevokeCard";
import { REVOKE_PROMPT, type RevokeCardView } from "./revoke-contract";
import { mineHash } from "./my-settings-contract";
import { mineApi, MySettings, SettingAskCards, useSettingAsks } from "./MySettings";
import {
  commandKey, confirmBody, confirmCards, createCommandRunner, liveCard, stoppedReason, type CardModel, type SeenCard,
} from "./task-control";

import { ChatLine, Icon } from "./ChatLine";

type Destination = "chat" | "tasks" | "reviews" | "health" | "events" | "requests" | "overview" | "capabilities" | "notifications";
type Drawer = "Bot 设置" | "对话工具" | "任务详情" | "会话" | "详情";
export type WorkspaceFinder = FinderSessions & { actions?: Entry[] };
interface Props {
  searching: boolean;
  fileTarget: {id:string;name:string} | undefined;
  clearFileTarget: () => void;
  linkedChat: string | undefined;
  clearLinkedChat: () => void;
  personal: boolean;
  feedback: ReactNode;
  incoming: MonitorEvent | undefined;
  citation: Pick<MonitorEvent, "id" | "title"> | undefined;
  clearCitation: () => void;
  /** D10 「改」: a sentence put in the main session's box for the owner to finish (not sent). */
  prefill?: string | undefined;
  clearPrefill?: () => void;
  assistantName: string;
  saveAssistantName: (name: string) => Promise<void>;
  scope: string;
  target: { kind: string; id: string; version: number } | undefined;
  clearTarget: () => void;
  visible: boolean;
  /** Design: the 任务 page shares this workspace's task data, cards and commands. */
  page?: "chat" | "tasks" | "settings";
  sayFromSettings: (text: string) => void;
  simulator: boolean;
  events: MonitorEvent[];
  unread: Entry[];
  eventProblem: ReactNode;
  openEvent: (id: string) => void;
  openGap: (id: string) => void;
  openRequest: (id: string) => void;
  refresh: () => void;
  navigate: (destination: Destination, target?: { kind: "rules"; id: string; version: number; name: string }) => void;
  /** Design (quickFind): the sub-sessions and sub-Bots for ⌘K, from this workspace's session data. */
  publishFinder?: (found: WorkspaceFinder) => void;
}
const date = (value: string) => new Date(value).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
const statusNames: Record<string, string> = {
  READY: "可继续", SUBMITTING: "提交中", WORKING: "处理中", WAITING_APPROVAL: "待审核", SUBMIT_UNKNOWN: "提交结果未知",
  FAILED: "失败", DONE: "已完成", QUEUED: "已排队", RUNNING: "运行中", COMPLETED: "已完成", CANCELLED: "已取消", STOPPED: "本地已停止",
};
const label = (status: string) => statusNames[status] ?? status;
const errorText = (e: unknown) => e instanceof Error ? e.message : "读取失败，请稍后再试。";
export const WATCH_STARTER = "帮我关注";
export const TASK_STARTER = "帮我安排一件事：";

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

// Keep incremental Markdown renders local to the active bubble. Only history supplies the final message.
function StreamingReply({ id, turn, name, transcript, follow, progress, settled, activity }: {
  activity: string | undefined;
  settled?: RefObject<((turn: string) => void) | undefined>;
  id: string; turn: string; name: string; transcript: RefObject<HTMLDivElement | null>; follow: boolean; progress: string | undefined;
}) {
  const [live, setText] = useState("");
  const text = live || progress;
  useEffect(() => {
    if (typeof EventSource === "undefined") return;
    const source = chatApi.stream(id, turn);
    source.onmessage = event => {
      try {
        const content: unknown = JSON.parse(event.data);
        if (typeof content === "string") setText(content);
      } catch { source.close(); }
    };
    source.addEventListener("settled", () => {
      source.close();
      settled?.current?.(turn);
    });
    // Let EventSource resume on a transient disconnect. The server replays a scoped snapshot
    // or returns 204 to end the subscription when only persisted history remains.
    return () => source.close();
  }, [id, turn, settled]);
  useLayoutEffect(() => {
    const root = transcript.current;
    if (root && follow && text) root.scrollTop = root.scrollHeight;
  }, [text, follow, transcript]);
  if (!text) return <p className="mb-progress" role="status">{activity ?? `等待 ${name} 回复…`}</p>;
  return <ChatLine className="mb-streaming" author={name} aria-busy="true" aria-live="off">
    <MarkdownReply content={text} />
    {activity && <small className="mb-receipt">{activity}</small>}
  </ChatLine>;
}

function useWidth(query: string) {
  const [match, setMatch] = useState(() => matchMedia(query).matches);
  useEffect(() => {
    const mq = matchMedia(query);
    const changed = () => setMatch(mq.matches);
    mq.addEventListener("change", changed);
    return () => mq.removeEventListener("change", changed);
  }, [query]);
  return match;
}

// Only an explicit reply to a current stopped-task report can target that confirmation.
type DraftReply = MessageQuote & { fileRevision?: number; confirmationId?: string; startIssueId?: string };
type DraftTool = { goal?: boolean; attachments?: ChatAttachment[] };
function readReply(key: string): DraftReply | null {
  const saved = readDraft(key + ":reply");
  if (!saved) return null;
  try {
    const r = JSON.parse(saved);
    if (typeof r?.author === "string" && typeof r.text === "string") return r;
  } catch { /* An invalid saved quote must not block the text draft. */ }
  return null;
}

function MessageTools({ content, at, onReply, onEdit, disabled, onError }: {
  content: string; at: string | undefined; onReply: () => void; onEdit: (() => void) | undefined; disabled: boolean; onError: (msg: string) => void;
}) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(timer);
  }, [copied]);
  async function copy() {
    try { await navigator.clipboard.writeText(content); setCopied(true); }
    catch { onError("复制不可用，请选中原文复制。"); }
  }
  return <MessageActions at={at} onReply={onReply} disabled={disabled} copied={copied} onEdit={onEdit}>
    <button type="button" title="复制消息" aria-label="复制消息" onClick={copy}><Icon name="copy" /></button>
  </MessageActions>;
}

type ActionProps = { at: string | undefined; onReply: () => void; disabled: boolean };
function MessageActions({ at, onReply, disabled, children, copied, onEdit }: ActionProps & {
  children: ReactNode; copied?: boolean; onEdit?: (() => void) | undefined;
}) {
  return <div className="message-tools">
    {(at || copied) && <time dateTime={at} title={at && date(at)} aria-live="polite" data-copied={copied || undefined}>{copied ? "已复制" : at && clock(at)}</time>}
    {children}
    <button type="button" title="引用消息" aria-label="引用消息" disabled={disabled} onClick={onReply}><Icon name="quote" /></button>
    {onEdit && <button type="button" title="重新编辑" aria-label="重新编辑" disabled={disabled} onClick={onEdit}><Icon name="edit" /></button>}
  </div>;
}

function DeliveredFile({ id, index, name, version, onOpen, ...actions }: ActionProps & { version:number|undefined; onOpen:()=>void; id: string; index: number; name: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const ext = name.match(/\.([a-z0-9]{1,5})$/i)?.[1]?.toUpperCase() ?? "文件";
  async function download() {
    setBusy(true);
    setError("");
    try {
      const response = await fetch(`/api/monitor/deliveries/${encodeURIComponent(id)}/files/${index}`, { credentials: "same-origin", cache: "no-store" });
      if (response.status === 404) { setError("此版本文件已更改、移走或不可用。"); return; }
      if (!response.ok || !response.headers.get("content-disposition")?.startsWith("attachment")) throw Error();
      const link = document.createElement("a");
      const url = URL.createObjectURL(await response.blob());
      link.href = url;
      link.download = name;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch { setError("下载失败，请重新尝试。"); }
    finally { setBusy(false); }
  }
  return <article className="mb-reply mb-cont file-message" data-delivery={id} aria-label={`文件：${name}`}>
    <button type="button" className="chat-file" onClick={onOpen} aria-label={"打开 "+name+(version?" 第 "+version+" 版":"")}>
      <b aria-hidden="true">{ext}</b><span>{name}</span>{version&&<small>第 {version} 版</small>}
    </button>
    <MessageActions {...actions}>
      <button type="button" className="file-action" disabled={busy} onClick={download} title={`下载 ${name}`}>
        <Icon name="download" />{busy ? "准备中…" : "下载"}
      </button>
    </MessageActions>
    {error && <small role="alert">{error}</small>}
  </article>;
}

export function ChatWorkspace({ scope, personal, feedback, incoming, searching, fileTarget, clearFileTarget, linkedChat, clearLinkedChat, citation, clearCitation, prefill, clearPrefill, assistantName: name, saveAssistantName, target, clearTarget,
  visible, page = "chat", sayFromSettings, simulator, events, unread, eventProblem, refresh, openEvent, openRequest, openGap, navigate, publishFinder }: Props) {
  const [mainId, setMainId] = useState<string | null>(null);
  const [mainResolved, setMainResolved] = useState(false);
  const [mainTried, setMainTried] = useState(false);
  // "main" or the id of a sub-session row.
  const [active, setActive] = useState("main");
  const [pinnedRow, setPinnedRow] = useState<SubRow>();
  const [chat, setChat] = useState<ChatDetail>();
  const [tools, setTools] = useState<Record<string, DraftTool>>({});
  const toolRevision = useRef(0);
  const fileInput = useRef<HTMLInputElement>(null);
  const [preparing, setPreparing] = useState(false);
  const [fileIssue, setFileIssue] = useState("");
  const [texts, setTexts] = useState<Record<string, string>>({});
  const [problem, setProblem] = useState<ReactNode>("");
  const failedAction = (text: string, e: unknown) => <>
    {text}<SourceDetails label="查看详情">{errorText(e)}</SourceDetails>
  </>;
  const [reversing,setReversing] = useState<string>();
  const [notice, setNotice] = useState<{ text: string }>();
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(undefined), 10000);
    return () => window.clearTimeout(timer);
  }, [notice]);
  const [busy, setBusy] = useState("");
  const [drawer, setDrawer] = useState<Drawer>();
  // No stored preference means a single conversation. Persist explicit expansion as well as collapse.
  const [foldSide, setFoldSide] = useState(() => readDraft(scope + "foldSide") !== "0");
  const [foldRail, setFoldRail] = useState(() => readDraft(scope + "foldRail") !== "0");
  const [replies, setReplies] = useState<Record<string, DraftReply | null>>({});
  const [task, setTask] = useState<ChatTask>();
  const [drawerProblem, setDrawerProblem] = useState("");
  const [loading, setLoading] = useState(false);
  const [activity, setActivity] = useState(false);
  const [upstream, setUpstream] = useState(false);
  const [listRevision, setListRevision] = useState(0);
  const [creating, setCreating] = useState(false);
  // PA-03b task controls.
  const [flying, setFlying] = useState<Record<string, TaskCommandKind>>({});
  const [taskNote, setTaskNote] = useState<{ taskId: string; text: ReactNode; error?: boolean }>();
  const [lastCommand, setLastCommand] = useState<Record<string, TaskCommandView>>({});
  const [revising, setRevising] = useState<{ taskId: string; title: string; receipt: string; revision: number } | undefined>(() => {
    try { return JSON.parse(readDraft(scope + "revise")) ?? undefined; } catch { return undefined; }
  });
  const [seen, setSeen] = useState<Map<string, SeenCard>>(() => new Map());
  // The same question can move between the transcript, review list and task page.
  // Keep a draft in this workspace only, keyed by the individual confirmation.
  const [cardDrafts] = useState(() => new Map<string,CardDraft>());
  const [hidden, setHidden] = useState<Set<string>>(() => {
    try { const v = JSON.parse(readDraft(scope + "cardsHidden")); return new Set(Array.isArray(v) ? v.filter(x => typeof x === "string") : []); }
    catch { return new Set(); }
  });
  const [cardBusy, setCardBusy] = useState<Record<string, boolean>>({});
  const [cardError, setCardError] = useState<Record<string, string>>({});
  const [now, setNow] = useState(() => Date.now());
  const runner = useMemo(() => createCommandRunner({ send: taskApi.command, get: taskApi.get, key: id => commandKey(scope, id) }), [scope]);
  const answering = useRef(new Set<string>());
  const wide = useWidth("(min-width:1160px)");
  const phone = useWidth("(max-width:760px)");
  const dialog = useRef<HTMLDialogElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const transcript = useRef<HTMLDivElement>(null);
  const priorBottom = useRef<number | null>(null);
  const toolsButton = useRef<HTMLButtonElement | null>(null);
  const composing = useRef(false);
  const drawerRevision = useRef(0);
  const sessionRevision = useRef(0);
  const [ui, setUi] = useSideUi(scope);
  const assistant = useAssistantStatus(visible);
  const [connecting, setConnecting] = useState(false);
  const autoConnect = useRef(false);
  // UI P0-2: a new install creates its main Bot on first use; the button retries.
  async function connectMain() {
    setConnecting(true);
    try { await createMainBot(); setProblem(""); }
    catch (e) { setProblem(failedAction("没有连上助手，请检查 Bot 设置。", e)); }
    finally { setConnecting(false); }
  }
  useEffect(() => {
    if (!visible || autoConnect.current || assistant.service !== "online" || assistant.mainBot || !assistant.canCreate || assistant.services !== 1) return;
    autoConnect.current = true;
    void connectMain();
  }, [visible, assistant.service, assistant.mainBot, assistant.canCreate]);
  const reminder = useReminders(simulator, visible, refresh, scope, false, events.map(e => e.id + ":" + e.status).join(","));
  const isMain = active === "main";
  // 2026-12-17: one reminder state; each reminder is drawn where it falls in the chat's time line.
  const notes = useLocalReminders(isMain && visible && page === "chat", transcript, chat?.messages);

  function revoke(e: unknown) {
    if (e instanceof MonitorApiError && [401, 403].includes(e.status)) {
      ++sessionRevision.current;
      setBusy("");
      close();
      setChat(undefined);
      setTask(undefined);
      refresh();
    }
  }
  const [botTabActive, setBotTabActive] = useState(false);
  const data = useSessionData(visible || searching || botTabActive, mainId, name, revoke, listRevision);
  const row = isMain ? undefined : data.rows.find(r => r.id === active) ?? (pinnedRow?.id === active ? pinnedRow : undefined);
  const readOnly = !isMain && (row?.readOnly ?? true);
  const textKey = isMain ? (revising ? "revise:" + revising.taskId : "main") : row?.chatId ?? active;
  const taskOf = (id: string | null | undefined) => id ? data.tasks.find(t => t.id === id) : undefined;
  const activeTask = taskOf(row?.taskId);
  // Retest3 P2-1: the task list carries no token meter, so when a sub-Bot task is open fetch its detail
  // (GET /tasks/:id, which does) and merge the figure in; mergeTasks keeps it across list polls. A light
  // refresh keeps the number current while the task spends its budget. The hot list query is left untouched.
  // Design: the 任务 page's open task reads its token meter the same way.
  const [pageTaskId, setPageTaskId] = useState<string>();
  const openTaskId = page === "tasks" ? pageTaskId : isMain ? undefined : row?.taskId ?? undefined;
  // Retest4 P2-a: a task at a terminal state (done, failed, cancelled) spends no more tokens, so fetch once more
  // and stop the 5s poll — no point requesting an unchanging number.
  const metered = taskOf(openTaskId);
  const taskDone = !!metered && (metered.status === "DONE" || metered.status === "FAILED" || metered.status === "CANCELLED");
  useEffect(() => {
    if (!openTaskId) return;
    let stop = false;
    const pull = () => { if (document.visibilityState === "visible") taskApi.get(openTaskId).then(t => { if (!stop) data.apply(t); }, () => undefined); };
    pull();
    if (taskDone) return () => { stop = true; };
    const timer = window.setInterval(pull, 5_000);
    return () => { stop = true; window.clearInterval(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openTaskId, taskDone]);
  const cardKey = (m: CardModel) => m.kind === "reviewed" ? m.review.id : m.kind === "live" ? m.confirmation.id : m.confirmation?.id ?? m.taskId + "@ended";
  // Both tabs share the same scope. A missing session ID never links two unrelated tasks.
  const reviewTasks = isMain ? data.tasks : data.tasks.filter(t =>
    t.id === row?.taskId || (!!row?.chatId && t.parentSessionId === row.chatId));
  const cards = !readOnly ? confirmCards(reviewTasks, seen, now).filter(m => m.kind === "reviewed" || !hidden.has(cardKey(m))) : [];
  const stopped = isMain ? data.tasks.flatMap(t => {
    const reason = t.status === "NEEDS_CONFIRM" && stoppedReason(t.confirmation);
    return reason ? [{ id: t.id, title: t.title, reason, note: t.confirmation?.presentation?.context, confirmationId: t.confirmation?.id, createdAt: t.confirmation?.createdAt ?? t.updatedAt }] : [];
  }) : [];
  const taskCardCount = cards.filter(m => m.kind === "live" && !m.expired).length;
  const [revokeCards, setRevokeCards] = useState<RevokeCardView[]>([]);
  const recentEdit = isMain ? chat?.messages.findLast(m => !!m.configChange)?.configChange : undefined;
  const editReversed = !!recentEdit && revokeCards.some(card =>
    card.items.some(item => item.key === recentEdit && (item.revokedAt || item.gone)));
  useEffect(() => {
    if (recentEdit) window.dispatchEvent(new Event("monitor-idle-days"));
  }, [recentEdit, editReversed]);
  const { items: settings, load: loadSettings } = useSettingAsks(isMain || page === "tasks", chat?.messages.at(-1)?.id);
  const settingsCount = settings.filter(a => a.status === "OPEN").length;
  const inlineAsks = isMain ? settings.filter(a => a.kind === "tool.blocked" || (a.kind === "cadence.change" && a.turnId)) : [];
  const inlineAccess = new Map(inlineAsks.filter(a => a.turnId && a.status !== "SUPERSEDED").map(a => [a.turnId + "-reply", a]));
  const unplacedAccess = inlineAsks.filter(a => a.status === "OPEN" && !chat?.messages.some(m => inlineAccess.get(m.id) === a));
  const [pendingTick, setPendingTick] = useState(0);
  const triageCards = useTriageCards({ enabled: isMain, openEvent: viewEvent, openRecord: openTriage, changed: () => setPendingTick(n => n + 1) });
  const triageCount = triageCards.filter(t => t.pending).length;
  const [pending, setPending] = useState<PendingView>();
  const [reviewOpen, setReviewOpen] = useState(false);
  const [reviewTargetId, setReviewTargetId] = useState<string>();
  const [onlyPending, setOnlyPending] = useState(false);
  useEffect(()=>setOnlyPending(false),[active]);
  const reviewPane = useRef<HTMLDivElement>(null);
  const reviewSelected = !readOnly && reviewOpen;
  // Only a visible rail owns an open decision. Folding it returns the form to the transcript.
  const reviewing = reviewSelected && (phone ? drawer === "详情" : !foldRail);
  const waitingCount = reviewCount({tasks: taskCardCount, settings: settingsCount, triage: triageCount,
    action: !!chat?.pending, revocations: revokeCards});
  // D1: 等你决定 from its one source; read again whenever the cards here change, and at once when one is answered.
  const staleLists = [data.warning?.tasks && "任务", data.warning?.sessions && "子会话", isMain && notes.failed && "提醒"].filter(Boolean).join("、");
  function retryReads() {
    data.reload();
    if (isMain) notes.reload();
    setPendingTick(n => n + 1);
  }
  const pendingSeen = useRef<PendingView["items"] | undefined>(undefined);
  useEffect(() => {
    const changed = () => setPendingTick(n => n + 1);
    const seen = () => { if (document.visibilityState === "visible") ringSeen(); };
    window.addEventListener(PENDING_CHANGED, changed);
    document.addEventListener("visibilitychange", seen);
    return () => { window.removeEventListener(PENDING_CHANGED, changed); document.removeEventListener("visibilitychange", seen); };
  }, []);
  // Design: the right column (task list) and the main entry show it on every session and on the task page.
  const pendingTasks = data.tasks.filter(t => t.status === "NEEDS_CONFIRM" || t.confirmation).map(t => t.id + "@" + t.status).join();
  useEffect(() => {
    // Keep the decision index alive on other pages too. An investigation or
    // changed file has exactly one notification source, even away from the chat.
    const controller = new AbortController();
    let loading = false;
    const load = () => {
      if (loading) return;
      loading = true;
      void pendingApi.get(controller.signal).then(next => {
        if (controller.signal.aborted) return;
        ringPending(pendingSeen.current, next.items);
        pendingSeen.current = next.items;
        // Keep an idle conversation from rerendering on every empty foreground poll.
        setPending(prev => prev?.total === 0 && next.total === 0 ? prev : next);
      }, () => undefined).finally(() => { loading = false; });
    };
    load();
    let tick = 0;
    const timer = window.setInterval(() => { if ((visible && !document.hidden) || ++tick % 8 === 0) load(); }, PENDING_POLL_MS);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [visible, waitingCount, pendingTick, pendingTasks]);
  const cardIds = (kind: PendingView["items"][number]["kind"]) => pending?.items?.filter(i => i.kind === kind).map(i => i.id).join();
  const taskCards = pending?.items?.filter(i => i.kind === "task").map(i => i.id + "@" + i.updatedAt + ":" + (i.decisionKeys ?? []).join()).join();
  useEffect(() => { if (taskCards !== undefined) data.poke(); }, [taskCards]);
  const askCardIds = cardIds("ask");
  useEffect(() => { if (askCardIds !== undefined) void loadSettings(); }, [askCardIds, loadSettings]);
  // Design (back-latest): 「回到最新」 shows once the conversation is scrolled away from its newest message.
  const [atBottom, setAtBottom] = useState(true);
  useEffect(() => {
    const root = transcript.current;
    if (!root || !visible || page !== "chat") return;
    const check = () => setAtBottom(root.scrollHeight - root.scrollTop - root.clientHeight < 160);
    check();
    root.addEventListener("scroll", check, { passive: true });
    return () => root.removeEventListener("scroll", check);
  }, [active, page, visible]);
  function toLatest() {
    const root = transcript.current;
    if (!root) return;
    const still = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    root.scrollTo({ top: root.scrollHeight, behavior: still ? "auto" : "smooth" });
  }
  const text = texts[textKey] ?? readDraft(scope + "input:" + textKey);
  const inputKey = scope + "input:" + textKey;
  const reply = useMemo(() => inputKey in replies ? replies[inputKey] : readReply(inputKey), [inputKey, replies]);
  function saveReply(key: string, value: DraftReply | null) {
    setReplies(current => ({ ...current, [key]: value }));
    saveDraft(key + ":pending");
    if (!saveDraft(key + ":reply", value ? JSON.stringify(value) : ""))
      setProblem("浏览器无法保存引用，请在此页完成输入。");
  }
  const quoteKey = scope + "input:main:event";
  const [eventId, setEventId] = useState(() => readDraft(quoteKey));
  const currentQuote = useRef(eventId);
  const [savedQuote,setSavedQuote]=useState<Pick<MonitorEvent,"id"|"title">>();
  const listed=isMain && !revising && eventId ? events.find(e=>e.id===eventId) : undefined;
  const quoted=listed ?? (savedQuote?.id===eventId ? savedQuote : undefined);
  useEffect(()=>{
    if (!isMain || revising || !eventId || listed || quoted) return;
    const controller=new AbortController();
    void monitorApi.eventDetails(eventId,{signal:controller.signal}).then(({event})=>{
      if (!controller.signal.aborted) setSavedQuote({id:event.id,title:event.title});
    }).catch(()=>{ /* The draft keeps its link and can be inspected or removed. */ });
    return ()=>controller.abort();
  },[isMain,revising,eventId,listed,quoted]);
  function quoteEvent(id: string) {
    if (id) saveReply(scope + "input:main", null);
    if (id !== eventId) saveDraft(scope + "input:main:pending");
    currentQuote.current = id;
    setEventId(id);
    if (!saveDraft(quoteKey,id)) setProblem("浏览器无法保存异常引用，请在此页完成输入。");
  }
  const [, redrawOutgoing] = useState(0);
  const sending = useRef(new Set<string>());
  const uploadTail = useRef<Promise<void> | undefined>(undefined);
  const [sendError, setSendError] = useState<{ key: string; requestId: string; message: ReactNode; checkConnection: boolean }>();
  const acknowledged = (id: string) => chat?.acceptedRequestId === id || chat?.acceptedRequestIds?.includes(id);
  const outbound = readOutbox(inputKey).filter(body => !acknowledged(body.requestId));
  // A completed request can appear in another send's response before its own HTTP response arrives.
  useEffect(() => {
    for (const body of readOutbox(inputKey)) {
      if (acknowledged(body.requestId)) {
        clearOutgoing(inputKey, body.requestId);
        setSendError(error => error?.requestId === body.requestId ? undefined : error);
      }
    }
  }, [inputKey, chat?.acceptedRequestId, chat?.acceptedRequestIds]);
  const setTextFor = (key: string, value: string) => {
    setTexts(current => ({ ...current, [key]: value }));
    const storageKey = scope + "input:" + key;
    if (trimRequest(readDraft(storageKey)) !== trimRequest(value)) saveDraft(storageKey + ":pending");
    if (!saveDraft(storageKey, value)) setProblem("浏览器无法保存草稿，请在此页完成输入。");
  };
  const setText = (value: string) => setTextFor(textKey, value);
  const active_ = reminder.selected || reminder.draft;
  const showReminder = isMain && active_;
  // A 「+」 session starts on the same welcome as the main session.
  // Preview only while the event has no notification. Consult unfiltered
  // history too, so acknowledging a commit never restores a warning.
  const previewEvent = isMain && incoming &&
    !chat?.messages.some(m => m.noticeKind && m.references?.some(ref => ref.kind === "event" && ref.id === incoming.id)) &&
    !notes.hasUpdate(incoming.id) && !notes.shown.some(item => item.eventId === incoming.id) ? incoming : undefined;
  const empty = !(isMain && (notes.shown.length || previewEvent)) && !unplacedAccess.length && !chat?.pending && !stopped.length && (isMain ? mainResolved : !!row?.direct) && !notes.feed.length && !chat?.nextCursor && !showReminder && !outbound.length && !busy && !reminder.error && !cards.some(m => !(m.kind === "ended" && m.unseen)) && !revising;
  const blocked = chat && !["READY", "FAILED"].includes(chat.status);
  const paused = chat?.status === "WAITING_APPROVAL";
  const activeStreams = new Map((readOnly?[]:chat?.streams??[]).map(x=>[x.id,x]));
  const streaming = chat?.status === "WORKING" && !readOnly ? chat.liveTurn : undefined;
  const autoWaiting = !!chat?.routing?.length || chat?.status === "WORKING" || chat?.status === "SUBMITTING";
  const waiting = chat?.status === "WORKING" || chat?.status === "WAITING_APPROVAL";
  // The composer can mount before the initial session effect. Allow typing,
  // but never create an unrelated chat by sending without the main id.
  const locked = !!busy || reminder.busy || preparing || (isMain && !mainResolved);
  const tool = tools[textKey];
  const attached = tool?.attachments ?? [];
  const hasFiles = attached.length > 0;
  const multipleFiles = personal && isMain;
  // A new personal main session is bound on the first send.
  const canUseTools = !readOnly && (!!chat?.nativeBot ||
    !!(personal && isMain && chat && assistant.service === "online" && assistant.mainBot));
  const hasContext = !!(reply || ((isMain || readOnly) && (eventId || revising)));
  const canAttach = canUseTools && !locked && !blocked && !hasContext && !tool?.goal &&
    (!hasFiles || (multipleFiles && canAddTable(attached)));
  useEffect(() => setFileIssue(""), [inputKey, tool, reply, eventId, revising]);
  const editingLocked = !isMain && busy === "读取对话…";
  const subs = subBots(data.rows);
  // Rows are rebuilt each render; publish only when what ⌘K shows changed.
  const finderKey = JSON.stringify(finderSessions(data.rows,taskRows(data.taskEntries,pending?.items)));
  const upTarget = isMain ? (chat?.id ? { chat: chat.id } : undefined)
    : row?.taskId ? { task: row.taskId } : row?.chatId ? { chat: row.chatId } : undefined;
  // Session-specific actions only belong to search while this conversation is open.
  const searchingChat = searching && visible && page === "chat";
  const exportSource = searchingChat ? chat : undefined;
  useEffect(() => {
    const found: WorkspaceFinder = JSON.parse(finderKey);
    if (searchingChat) {
      const actions: Entry[] = [];
      if (upTarget) actions.push({ id:"open:upstream", title:"上游会话", kind:"操作", detail:"当前会话", target:()=>setUpstream(true) });
      actions.push({ id:"open:activity", title:"活动与用量", kind:"操作", detail:"执行记录", target:()=>setActivity(true) });
      if (exportSource?.messages.length) actions.push({ id:"open:export", title:"导出会话", kind:"操作", detail:"当前会话中已加载的消息", target:exportChat });
      found.actions = actions;
    }
    publishFinder?.(found);
  }, [publishFinder, finderKey, searchingChat, !!upTarget, exportSource, name, active, row?.title, row?.exec]);
  const navHandlers = useRef({ rows: data.rows, openSub, toMain, showList });
  navHandlers.current = { rows: data.rows, openSub, toMain, showList };
  // ⌘K picked a sub-session or the main session (the app has switched to the chat page first).
  useEffect(() => {
    const sub = (e: Event) => { const r = navHandlers.current.rows.find(x => x.id === (e as CustomEvent<string>).detail); if (r) void navHandlers.current.openSub(r); };
    const main = () => void navHandlers.current.toMain();
    const sessions = () => { setUi({ goal: "" }); navHandlers.current.showList(); };
    window.addEventListener(OPEN_SESSIONS, sessions);
    window.addEventListener(OPEN_SESSION, sub);
    window.addEventListener(OPEN_MAIN, main);
    return () => {
      window.removeEventListener(OPEN_SESSIONS, sessions);
      window.removeEventListener(OPEN_SESSION, sub);
      window.removeEventListener(OPEN_MAIN, main);
    };
  }, []);

  function updateTool(value: DraftTool) {
    ++toolRevision.current;
    saveDraft(inputKey + ":pending");
    setTools(prev => ({ ...prev, [textKey]: value }));
    field.current?.focus();
  }
  // The picker, drag and paste share one local preview. No transfer starts a chat turn.
  async function attach(files?: FileList) {
    if (!canUseTools) { setFileIssue("连接本机 Bot 后可附加文件。"); return; }
    if (attached.length >= MAX_LOCAL_FILES) { setFileIssue(`一条消息最多附加 ${MAX_LOCAL_FILES} 个文件。原草稿已保留。`); return; }
    if (!canAttach || (!files && hasFiles)) {
      setFileIssue(hasContext || tool?.goal || hasFiles
        ? "已有附件、引用或其他操作，请先移除。原草稿已保留。"
        : "暂时无法附加文件，请稍后再试。");
      return;
    }
    close();
    setPreparing(true);
    setFileIssue("");
    const rev = sessionRevision.current;
    const draft = ++toolRevision.current;
    try {
      const attachments = files ? await prepareAttachments(Array.from(files), attached, multipleFiles) : [await captureFrame()];
      if (rev === sessionRevision.current && draft === toolRevision.current) updateTool({ attachments });
    } catch (e) {
      if (rev === sessionRevision.current && !(e instanceof DOMException && e.name === "NotAllowedError"))
        setFileIssue(e instanceof Error ? e.message : "无法准备附件。");
    } finally { setPreparing(false); }
  }

  function close() {
    ++drawerRevision.current;
    setDrawer(undefined);
    setLoading(false);
    dialog.current?.close();
  }
  function open(next: Drawer) {
    ++drawerRevision.current;
    setDrawer(next);
    dialog.current?.scrollTo(0, 0);
    setDrawerProblem("");
    setLoading(false);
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

  const [digestRevision, setDigestRevision] = useState(0);
  function refs(links: ChatReference[] = [], inline = false) {
    const multipleRequests = links.filter(ref => ref.kind === "request").length > 1;
    return links.length > 0 && <div className="mb-refs">{links.map((ref) =>
      ref.kind === "digest" ? <DigestProposal key={ref.id+(ref.limited?.first ?? (ref.declined ? "declined" : ""))} proposal={ref} done={()=>{ refresh(); setDigestRevision(n=>n+1); }}/> :
      ref.kind === "branch" ? <BranchProposal key={ref.id+ref.revision} proposal={ref}/> :
      ref.kind === "gap" ? <button key={ref.kind + ref.id} onClick={() => openGap(ref.id)}>查看问题详情</button> :
      ref.kind === "request" ? <button key={ref.kind + ref.id} onClick={() => openRequest(ref.id)}>
        查看监控详情{multipleRequests && " · " + ref.title}
      </button> :
      ref.kind === "news" ? <a className="mb-headline" key={ref.id} href={ref.url} target="_blank" rel="noopener noreferrer">
        <span>{ref.title} ↗</span>
        <small>{ref.source} · {new Date(ref.publishedAt).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })}</small>
      </a> :
      inline && ref.kind === "event" ? <a className="text-link" key={ref.id} href={"#desk/events/"+ref.id}
        onClick={e=>{e.preventDefault();viewEvent(ref.id);}}>{ref.title}</a> :
      <button key={ref.kind + ref.id} onClick={() => ref.kind === "task" ? viewTask(ref.id) : viewEvent(ref.id)}>
        {ref.kind === "task" ? "任务详情 · " + ref.title : "查看异常 · " + ref.title}
      </button>)}</div>;
  }

  // Keep the address bar on the open session so a reload or a shared link
  // returns to it. Old #chat/<id> links open that chat as a sub-session.
  function mark(id: string | null) {
    if (location.hash && !location.hash.startsWith("#chat")) return;
    const next = "#chat/" + (id ?? "main");
    if (location.hash !== next) history.replaceState(null, "", next);
  }

  const [anchor, setAnchor] = useState<string>();
  async function load(id: string, turnId?: string, draft = id) {
    const pending = readOutgoing(scope + "input:" + draft);
    let value = await chatApi.history(id, undefined, pending?.requestId);
    const seen = new Set<string>();
    while (turnId && !value.messages.some(m => m.id === turnId) && value.nextCursor && !seen.has(value.nextCursor)) {
      seen.add(value.nextCursor);
      const older = await chatApi.history(id, value.nextCursor);
      const { nextCursor: _, ...rest } = value;
      value = { ...rest, messages: [...older.messages, ...value.messages], ...(older.nextCursor ? { nextCursor: older.nextCursor } : {}) };
    }
    return value;
  }
  function begin(keepDrawer = false) {
    if (!keepDrawer) close();
    const rev = ++sessionRevision.current;
    setAnchor(undefined);
    setAtBottom(true);
    priorBottom.current = null;
    setProblem("");
    return rev;
  }

  // The main session is resolved once: the server's main session, created on
  // first use (POST /sessions/main moves the alert pin to it).
  async function resolveMain(): Promise<string | null> {
    try {
      return (await taskApi.sessions()).main?.id ?? (await taskApi.ensureMain()).id;
    } catch (e) {
      if (!(e instanceof MonitorApiError && [404, 405].includes(e.status))) throw e;
      // shortcut: a server without the session routes keeps the chat that
      // receives notifications (the legacy pin) as main; drop with old servers.
      return (await chatApi.pin()).chatId;
    }
  }
  async function toMain(turnId?: string, keepDrawer = false) {
    if (reminder.busy) return;
    const rev = begin(keepDrawer);
    const focusBefore = document.activeElement;
    if (!isMain || turnId) setReviewOpen(false);
    // Never render or reuse the previous conversation under the main tab,
    // even if loading the main history fails.
    if (!isMain) setChat(undefined);
    setActive("main");
    mark(null);
    reminder.switchDraft("new");
    setBusy("读取对话…");
    try {
      let id = mainId;
      if (!mainResolved) {
        id = await resolveMain();
        if (rev !== sessionRevision.current) return;
        setMainId(id);
        setMainResolved(true);
      }
      const value = id ? await load(id, turnId, "main") : undefined;
      if (rev !== sessionRevision.current) return;
      if (turnId && value?.messages.some(m => m.id === turnId)) setAnchor(turnId);
      setChat(value);
    } catch (e) { if (rev === sessionRevision.current) { revoke(e); setProblem(failedAction("暂时打不开主会话。", e)); } }
    finally {
      if (rev === sessionRevision.current) {
        setBusy("");
        if (document.activeElement === focusBefore || document.activeElement === document.body)
          field.current?.focus({ preventScroll: true });
      }
    }
  }
  async function openSub(target: SubRow, turnId?: string) {
    if (reminder.busy) return;
    if (target.chatId && target.chatId === mainId) { void toMain(turnId); return; }
    const rev = begin();
    setReviewOpen(false);
    setActive(target.id);
    setPinnedRow(target);
    setChat(undefined);
    mark(target.chatId);
    if (!target.chatId) return;
    reminder.switchDraft(target.chatId);
    setBusy("读取对话…");
    try {
      const value = await load(target.chatId, turnId);
      if (rev !== sessionRevision.current) return;
      if (turnId && value.messages.some(m => m.id === turnId)) setAnchor(turnId);
      else if (turnId) setProblem("已打开原对话，发起消息已不可用。");
      setChat(value);
    } catch (e) {
      if (rev === sessionRevision.current) {
        revoke(e);
        // R8: a link to an id this computer has no record of is not an "old chat that is done".
        const stub = !data.rows.some(r => r.chatId === target.chatId);
        setProblem(e instanceof MonitorApiError && e.status === 404
          ? stub ? "找不到这个对话，链接可能已失效。回主会话继续就好。" : "这个子会话还没有可查看的内容。" : failedAction("暂时打不开这个子会话。", e));
      }
    } finally { if (rev === sessionRevision.current) setBusy(""); }
  }
  // A chat id from a link, a notification or a task log.
  function openChat(id: string, turnId?: string) {
    if (id === "main" || id === mainId) { void toMain(turnId); return; }
    const known = data.rows.find(r => r.chatId === id);
    // Not in the list yet (an old chat, or a link from elsewhere): its state is unknown until it loads.
    void openSub(known ?? { id, chatId: id, taskId: null, receipt: null, title: "链接里的对话", exec: "旧对话", ownerKind: "legacy",
      status: "UNKNOWN", summary: "", updatedAt: "", readOnly: true }, turnId);
  }

  async function exchange(operation: Promise<ChatDetail>, activity: string, before = false, sent?: SendChatBody) {
    const rev = ++sessionRevision.current;
    const draft = toolRevision.current;
    const key = inputKey, sentKey = textKey, main = isMain;
    const sentId = sent?.requestId;
    const parallel = !readOnly && !!sent?.chatId && !sent.mode && !sent.attachment;
    if (!parallel) setBusy(activity);
    setProblem("");
    setSendError(undefined);
    try {
      const next = await operation;
      if (sentId) clearOutgoing(key, sentId);
      if (main && !mainId) { setMainId(next.id); setMainResolved(true); }
      if (sentId && main) { setListRevision(n => n + 1); void refreshAssistantStatus(); }
      // A 「+」 session is named by its first message: reread the list so the row shows the new name.
      else if (sentId) setListRevision(n => n + 1);
      if (rev !== sessionRevision.current) {
        // Never replace a newer snapshot with a late response. If this was the last
        // outstanding send, reload once in case the server accepted them out of order.
        if (parallel && sentId && sending.current.size > 1) {
          // The next request is still in flight. Keep the first message visible.
          setChat(current => current === chat && current?.id === next.id ? mergeRecent(current, next) : current);
        } else if (parallel && sentId) {
          const latest = sessionRevision.current;
          void chatApi.history(next.id).then(fresh => {
            if (latest === sessionRevision.current && fresh.acceptedRequestIds?.includes(sentId))
              setChat(current => current?.id === fresh.id ? mergeRecent(current, fresh) : current);
          }).catch(() => { /* The regular history poll will retry. */ });
        }
        return;
      }
      if (before && chat) {
        if (transcript.current) priorBottom.current = transcript.current.scrollHeight - transcript.current.scrollTop;
        setChat({ ...next, messages: [...next.messages, ...chat.messages] });
      } else {
        if (sent?.mode || sent?.attachment) setTools(prev => { const copy = { ...prev }; delete copy[sentKey]; return copy; });
        setChat(mergeRecent(chat, next));
        if (sentId && next.messages.findLast(m => m.role !== "NOTICE")?.references?.some(r => r.kind === "request")) refresh();
      }
    } catch (e) {
      if (sentId) {
        // A receipt in history is authoritative even if this request timed out.
        if (!readOutbox(key).some(body => body.requestId === sentId)) return;
        const unknown = !(e instanceof MonitorApiError) || e.status === 408 || e.status >= 500;
        if (rev === sessionRevision.current && draft === toolRevision.current &&
            !readDraft(key) && !readDraft(key + ":reply") && !currentQuote.current) {
          if (!unknown) {
            clearOutgoing(key, sentId);
            setTextFor(sentKey, sent.message);
            if (sent.attachments) setTools(prev => ({ ...prev, [sentKey]: { attachments: sent.attachments! } }));
          }
          if (sent.replyTo) saveReply(key, reply ?? sent.replyTo);
          if (sent.eventId) quoteEvent(sent.eventId);
        }
        if (rev === sessionRevision.current) {
          revoke(e);
          const refresh = !unknown && e.status === 409 && e.message === LEGACY_SEND_REJECTED;
          const checkConnection = !unknown && e.status === 409 && e.message === ASSISTANT_NOT_CONNECTED;
          const message = unknown ? "还没确认发出去。重试会沿用原请求。" :
            refresh ? LEGACY_SEND_REJECTED :
            checkConnection ? "本机助手服务未连接，消息没发出。" :
            e.status === 429 ? "消息没发出，原话已保留。" + e.message :
            failedAction("这条消息没发出，请检查后再试。", e);
          setSendError({ key, requestId: sentId, checkConnection, message });
        }
        void refreshAssistantStatus();
      } else if (rev === sessionRevision.current) {
        revoke(e);
        setProblem(failedAction("暂时无法更新对话。", e));
      }
    } finally {
      if (sentId) {
        sending.current.delete(sentId);
        redrawOutgoing(n => n + 1);
      }
      if (!parallel && rev === sessionRevision.current) setBusy("");
    }
  }

  function check() {
    if (!chat || busy) return;
    void exchange(waiting && !readOnly ? chatApi.refresh(chat.id) : chatApi.history(chat.id), "正在刷新回复…");
  }
  function fill(example: string) {
    close();
    if (text.trim()) { field.current?.focus(); return; }
    setText(example);
    requestAnimationFrame(() => {
      const el = field.current;
      if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); }
    });
  }
  function showList() {
    close();
    if (!wide) { open("会话"); return; }
    if (foldSide) toggleSide();
    requestAnimationFrame(() => {
      const first = document.querySelector<HTMLElement>(".mb-side .mb-sub-row") ?? document.querySelector<HTMLElement>(".mb-side .mb-main-entry");
      first?.focus();
    });
  }
  function sayInMain() {
    if (!row) return;
    const key = "main";
    const current = texts[key] ?? readDraft(scope + "input:" + key);
    setTextFor(key, appendLine(current, sayInMainPrefix(row.title)));
    void toMain().then(() => requestAnimationFrame(() => {
      const el = field.current;
      if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); }
    }));
  }

  function postMessage(body: SendChatBody, retry = false) {
    if (busy || sending.current.has(body.requestId)) return;
    setAtBottom(true);
    sending.current.add(body.requestId);
    if (!retry) {
      saveOutgoing(inputKey, body);
      if (trimRequest(text) === body.message) setText("");
      // A group is a single ordinary turn. Do not attach it again to an immediate follow-up.
      if (body.attachments) setTools(prev => ({ ...prev, [textKey]: {} }));
    }
    // Detach context now. A later response must never clear the next quote or draft.
    if (reply && (!retry || (body.replyTo?.text === reply.text && body.replyTo.author === reply.author &&
        body.replyTo.file?.deliveryId === reply.file?.deliveryId && body.replyTo.file?.index === reply.file?.index)))
      saveReply(inputKey, null);
    if (body.eventId && body.eventId === eventId) quoteEvent("");
    if (!retry) field.current?.focus({preventScroll:true});
    redrawOutgoing(n => n + 1);
    // A short follow-up can overtake a large request on another HTTP connection.
    // Keep the editor live and the turns distinct, but wait for the preceding
    // main-chat upload's receipt (not the model response) before dispatching.
    const prior = isMain ? uploadTail.current : undefined;
    const operation = prior ? prior.then(() => {
      // A receipt from history or a sign-out can retire the queued request.
      if (!readOutbox(inputKey).some(b => b.requestId === body.requestId)) throw new Error("消息已不在发件箱。");
      return chatApi.send(body);
    }) : chatApi.send(body);
    const sent = exchange(operation, "正在发送…", false, body);
    if (isMain && (body.attachments || prior)) {
      uploadTail.current = sent;
      void sent.then(() => { if (uploadTail.current === sent) uploadTail.current = undefined; });
    }
  }

  function sendText(message: string) {
    const chatId = isMain ? mainId ?? chat?.id : chat?.id;
    postMessage({ ...(chatId ? { chatId } : {}), message, requestId: beginMessage(inputKey, message, false) });
  }
  function send(raw = text) {
    const message = trimRequest(raw);
    if (!message || readOnly) return;
    if (locked) {
      if (isMain) setNotice({ text: "消息还没发出。等发送按钮可用后，请再按回车。" });
      return;
    }
    setNotice(undefined);
    if (!isMain && !chat) { setProblem("这个子会话还没开始，稍后再试。"); return; }
    if (reply && raw === text) {
      if (hasFiles || tool?.goal) { setProblem("请先移除附件或退出「做到完成」再回复。"); return; }
      const { author, text: excerpt, file } = reply;
      const requestId = beginMessage(inputKey, message, false);
      const chatId = chat?.id ?? mainId;
      postMessage({ ...(chatId ? {chatId} : {}), message, replyTo: {author, text: excerpt, ...(file ? {file} : {})}, requestId });
      return;
    }
    if (isMain && !revising && eventId && raw===text) {
      if (hasFiles || tool?.goal) { setProblem("请先移除附件或退出「做到完成」再引用异常。"); return; }
      if (!mainId) { setProblem("主会话暂不可用，引用和草稿已保留。"); return; }
      const requestId = beginMessage(inputKey, message, false);
      postMessage({ chatId: mainId, eventId, requestId, message });
      return;
    }
    if (hasFiles || tool?.goal) {
      if (!canUseTools || blocked) { setProblem("当前会话暂不能使用该工具。"); return; }
      const requestId = beginMessage(inputKey, message, false);
      postMessage({
        chatId: chat!.id, requestId, message,
        ...(tool?.goal ? { mode: "goal" } : attached.length === 1 ? { attachment: attached[0]! } : { attachments: attached }),
      });
      return;
    }
    // Test case K9 (X19): the server takes 20 000 characters; past that, say the limit and the way out. The box has no
    // maxLength, so a long paste is never cut off without a word.
    if (message.length > 20_000) { setProblem("这段太长了（超过 2 万字）。存成文件发给我，或者分两次说。"); return; }
    if (isMain && revising) { void submitRevise(message); return; }
    sendText(message);
  }

  // 2026-12-17 (left 「+」): a new session with the main Bot. It only joins the 子会话 list; the main session's
  // messages, tasks, counts and upstream thread are not touched. The request ID survives a lost answer, so a retry is one session.
  async function newSession() {
    if (creating || reminder.busy) return;
    const key = scope + "new-session";
    const requestId = readDraft(key) || "session-" + crypto.randomUUID();
    saveDraft(key, requestId);
    setCreating(true);
    setProblem("");
    try {
      const s = await taskApi.createSession(requestId);
      saveDraft(key);
      setListRevision(n => n + 1);
      await openSub({ id: s.id, chatId: s.id, taskId: null, receipt: null, title: s.title, exec: name, ownerKind: "main", status: s.status,
        summary: "", updatedAt: s.updatedAt, readOnly: false, direct: true });
      requestAnimationFrame(() => field.current?.focus());
    } catch (e) { revoke(e); setProblem(failedAction("没能创建子会话，请稍后重试。", e)); }
    finally { setCreating(false); }
  }

  // ---- PA-03b: pause / resume / revise and confirmation cards ----------
  const doneText = (kind: TaskCommandKind, t: TaskView) => kind === "pause"
    ? (t.status === "PAUSED" ? "停了，已有产物保留。其他任务不变。" : "暂停中，停下了告诉你。其他任务不变。")
    : kind === "resume" ? "已继续，接着做了。其他任务不变。" : `已提交修改，现在是第 ${t.revision} 版需求，旧版本结果仅归档。`;
  async function command(task: Pick<TaskView, "id" | "revision">, kind: TaskCommandKind, message?: string) {
    if (runner.busy(task.id)) return undefined;
    setFlying(f => ({ ...f, [task.id]: kind }));
    setTaskNote(undefined);
    const out = await runner.run(task, kind, message);
    setFlying(f => { const copy = { ...f }; delete copy[task.id]; return copy; });
    if (out.ok) {
      data.apply(out.task);
      setLastCommand(l => ({ ...l, [task.id]: out.command }));
      setTaskNote({ taskId: task.id, text: doneText(kind, out.task) });
    } else if (!out.skipped) {
      if (out.task) data.apply(out.task);
      setTaskNote({ taskId: task.id, text: commandFeedback(out), error: true });
    }
    data.poke();
    return out;
  }
  function commandFeedback(out: {text: string; detail?: string}) {
    return out.detail ? <>{out.text}<SourceDetails label="查看详情">{out.detail}</SourceDetails></> : out.text;
  }
  const focusEnd = () => requestAnimationFrame(() => {
    const el = field.current;
    if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); }
  });
  // Older versions may still have an unsent revision draft. Keep it recoverable.
  function stopRevise() {
    setRevising(undefined);
    saveDraft(scope + "revise");
    focusEnd();
  }
  async function submitRevise(message: string) {
    const r = revising!;
    const key = "revise:" + r.taskId;
    setProblem("");
    const out = await command({ id: r.taskId, revision: r.revision }, "revise", message);
    if (!out || out.ok === false && out.skipped) return;
    if (out.ok) {
      setTextFor(key, "");
      setRevising(undefined);
      saveDraft(scope + "revise");
      setNotice({ text: `${r.receipt}「${r.title}」：${doneText("revise", out.task)}` });
      return;
    }
    // X20 (S4): the requirement is already near the cap; the direct route can't consolidate. Re-send the same text
    // through the main Bot, which consolidates and says only "好，加上了。". Clear the pin and the error note — no process talk.
    if (!out.conflict && out.detail === REVISE_TOO_LONG) {
      setTextFor(key, "");
      setRevising(undefined);
      saveDraft(scope + "revise");
      setTaskNote(undefined);
      sendText(message);
      return;
    }
    // A 409 refreshed the task: the user reads the new state, then may send
    // again deliberately against the current revision.
    if (out.conflict && out.task) {
      const next = { ...r, revision: out.task.revision };
      setRevising(next);
      saveDraft(scope + "revise", JSON.stringify(next));
    }
    setProblem(commandFeedback(out));
  }
  function openTaskSession(taskId: string) {
    const r = data.rows.find(x => x.taskId === taskId);
    if (r) void openSub(r); else if (data.tasks.find(t => t.id === taskId)?.triage) openTriage(); else location.hash = taskHash(taskId);
  }
  // D2 定法 8: 看细查记录 opens the one standing sub-session of all triages.
  function openTriage() {
    void openSub(data.rows.find(x => x.id === TRIAGE_ROW) ?? { id: TRIAGE_ROW, chatId: null, taskId: null, receipt: null, title: TRIAGE_TITLE,
      exec: "核查助手", ownerKind: "sub", status: "DONE", summary: "", updatedAt: "", readOnly: true, triage: true });
  }
  // Typed answers waiting for 「你想回复哪一项？」 (two or more cards matched or waiting).
  async function answerCard(m: Extract<CardModel, { kind: "live" }>, allow: boolean, answer?: string) {
    const c = m.confirmation, t = m.task;
    // One answer per card: a second click while the first is in flight is dropped.
    if (answering.current.has(c.id) || m.expired) return;
    answering.current.add(c.id);
    setCardBusy(b => ({ ...b, [t.id]: true }));
    setCardError(x => { const copy = { ...x }; delete copy[t.id]; return copy; });
    try {
      const next = await taskApi.confirm(t.id, c.id, confirmBody(c, allow, answer));
      cardDrafts.delete(c.id);
      // The returned task contains the recorded decision, including answers from another tab.
      data.apply(next);
    } catch (e) {
      revoke(e);
      const conflict = e instanceof MonitorApiError && e.status === 409;
      if (conflict) { const latest = await taskApi.get(t.id).catch(() => undefined); if (latest) data.apply(latest); }
      setCardError(x => ({ ...x, [t.id]: conflict
        ? "这张确认已失效、已使用或已过期，已刷新到最新状态。" + (e instanceof Error && e.message ? "（" + e.message + "）" : "")
        : errorText(e) }));
    } finally {
      answering.current.delete(c.id);
      setCardBusy(b => { const copy = { ...b }; delete copy[t.id]; return copy; });
      data.poke();
    }
  }
  function dismissCard(m: CardModel) {
    const id = cardKey(m);
    setSeen(prev => { const copy = new Map(prev); copy.delete(id); return copy; });
    setHidden(prev => {
      // shortcut: keeps the latest 200 dismissals; older ones may show again.
      const next = new Set([...prev, id].slice(-200));
      saveDraft(scope + "cardsHidden", JSON.stringify([...next]));
      return next;
    });
  }

  function exportChat() {
    const lines = [isMain ? "主会话 · " + name : (row?.title ?? "子会话") + " · " + (row?.exec ?? ""),
      ...(chat?.messages ?? []).map(m => (m.role === "USER" ? "我" : m.role === "NOTICE" ? "通知" : name) + "：" + m.content)];
    const a = document.createElement("a");
    a.download = "monitorbot-" + (chat?.id ?? "main") + ".txt";
    a.href = URL.createObjectURL(new Blob([lines.join("\n\n")], { type: "text/plain" }));
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  // Remember each card shown, so one that disappears can say why.
  useEffect(() => {
    for (const id of cardDrafts.keys()) {
      if (!data.tasks.some(t=>t.confirmation?.id===id || t.confirmations?.some(c=>c.id===id))) cardDrafts.delete(id);
    }
    setSeen(prev => {
      const next = new Map(prev);
      for (const t of data.tasks) {
        for (const review of t.reviews ?? []) next.delete(review.id);
        if (!liveCard(t)) continue;
        for (const c of t.confirmations ?? (t.confirmation ? [t.confirmation] : [])) {
          if (stoppedReason(c) || next.has(c.id) || hidden.has(c.id)) continue;
          next.set(c.id, { taskId: t.id, title: t.title, receipt: t.receipt, revision: t.revision, confirmation: c });
        }
      }
      return next;
    });
  }, [data.tasks, hidden]);
  // Tick at the next expiry (and every 30 s for the countdown).
  const liveCards = cards.filter((m): m is Extract<CardModel, { kind: "live" }> => m.kind === "live" && !m.expired);
  useEffect(() => {
    if (!liveCards.length) return;
    const soon = Math.min(...liveCards.map(m => Date.parse(m.confirmation.expiresAt) || Infinity)) - Date.now();
    const timer = window.setTimeout(() => setNow(Date.now()), Math.max(50, Math.min(soon + 50, 30_000)));
    return () => window.clearTimeout(timer);
  }, [now, liveCards.map(m => m.confirmation.id).join()]);
  const liveIds = liveCards.map(cardKey).join();
  useLayoutEffect(() => {
    const root = transcript.current;
    if (root && visible && atBottom && !anchor && priorBottom.current === null)
      root.scrollTop = root.scrollHeight;
  }, [liveIds, incoming?.id, sendError, notes.shown[0]?.id, notes.feed.at(-1)?.reminder?.id]);
  // D5: revoke cards hang under the reply of the "不对" turn that opened them.
  const [revokeTick, setRevokeTick] = useState(0);
  const revokeChat = isMain ? chat?.id : undefined;
  const revokeTurns = chat?.messages.filter(m => m.role === "ASSISTANT" && m.content === REVOKE_PROMPT).length ?? 0;
  useEffect(() => {
    if (!revokeChat || !revokeTurns) { setRevokeCards([]); return; }
    let live = true;
    revokeApi.list(revokeChat).then(r => { if (live) setRevokeCards(r.items); }, () => { if (live) setRevokeCards([]); });
    return () => { live = false; };
  }, [revokeChat, revokeTurns, revokeTick, cardIds("revoke")]);
  // The last command explains an UNKNOWN ("未确认是否已停止") and shows its result.
  // On the 任务 page it is the task open there (its dock has the controls).
  const shownTask = page === "tasks" ? taskOf(pageTaskId) : activeTask;
  useEffect(() => {
    const id = shownTask?.id;
    if (!visible || !id) return;
    const controller = new AbortController();
    taskApi.commands(id, controller.signal).then(r => {
      const top = r.items[0];
      if (top) setLastCommand(l => ({ ...l, [id]: top }));
    }).catch(() => undefined);
    return () => controller.abort();
  }, [visible, shownTask?.id, shownTask?.status, shownTask?.revision]);

  const entered = useRef(false);
  useEffect(() => {
    if (!visible) { entered.current = false; return; }
    if (entered.current || reminder.busy) return;
    entered.current = true;
    if (!linkedChat) {
      // Coming back to the tab keeps the open session and rereads it once.
      // Resolving the initial chat can finish after the owner has opened settings.
      if (!mainResolved) void toMain(undefined, true);
      else if (chat && !busy) void exchange(chatApi.history(chat.id), "");
      return;
    }
    // Resolve the main id first so a #chat/<main id> link opens the main session.
    void (async () => {
      try {
        if (!mainResolved) { const id = await resolveMain(); setMainId(id); setMainResolved(true); }
      } catch (e) { revoke(e); }
      finally { setMainTried(true); }
    })();
  }, [visible, linkedChat, target, reminder.busy]);
  useEffect(() => {
    if (visible && linkedChat && !reminder.busy && (mainResolved || mainTried)) {
      openChat(linkedChat);
      clearLinkedChat();
    }
  }, [visible, linkedChat, reminder.busy, mainResolved, mainTried]);
  // A citation is part of the main draft. Only the user's explicit send creates a turn.
  useEffect(() => {
    if (!visible || page!=="chat" || !citation || !mainResolved || busy || reminder.busy) return;
    if (!isMain) { void toMain(); return; }
    if (revising) stopRevise();
    setReviewOpen(false);
    setSavedQuote(citation);
    quoteEvent(citation.id);
    clearCitation();
    requestAnimationFrame(focusEnd);
  }, [visible, page, citation, mainResolved, busy, reminder.busy, isMain]);
  // D10 「改」: the sentence goes in the main session's box; words already typed there are never replaced.
  useEffect(() => {
    if (!visible || page !== "chat" || !prefill || !mainResolved || reminder.busy) return;
    if (!isMain) { void toMain(); return; }
    setReviewOpen(false);
    clearPrefill?.();
    if (!text.trim() && !reply && !hasFiles && !tool?.goal && !eventId && !revising && !showReminder) setText(prefill);
    else setNotice({ text: "已保留原草稿。处理完后可再从「" + prefill.trim() + "」开始。" });
    window.setTimeout(() => { const el = field.current; if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); } }, 0);
  }, [visible, page, prefill, mainResolved, isMain, reminder.busy]);
  useEffect(() => { if (!visible) { close(); setActivity(false); } }, [visible]);
  useEffect(() => {
    if (!visible || !target) return;
    if (!isMain) void toMain();
    setReviewOpen(false);
    void reminder.reload(target);
    clearTarget();
  }, [visible, target]);
  const missingDelivery = notes.deliveries.some(d => !chat?.messages.some(m => m.id === d.deliveryId));
  // A terminal task receipt can arrive after the last turn and the task status poll.
  useEffect(() => {
    if (!visible || !chat || autoWaiting || busy) return;
    const live = !readOnly || (row && statusMeta[row.status].group !== "done");
    if (!live && !paused) return;
    const deliveries = new Map(chat.messages.filter(m => m.localDelivery).map(m => [m.id, m.localDelivery]));
    const following = [...deliveries.values()].some(d => d?.watch &&
      ["new", "pending", "active"].includes(d.watch.state));
    const rev = sessionRevision.current;
    let cancelled = false;
    const pollHistory = async () => {
      if (document.hidden) return;
      try {
        const next = await chatApi.history(chat.id);
        if (cancelled || rev !== sessionRevision.current) return;
        if (digestRevision) setDigestRevision(0);
        // Checks and file revisions can update the original card without a new turn.
        const changed = next.messages.some(m => JSON.stringify(m.localDelivery) !== JSON.stringify(deliveries.get(m.id)));
        if (changed || JSON.stringify(next.streams)!==JSON.stringify(chat.streams) || next.updatedAt !== chat.updatedAt || next.lookingUp !== chat.lookingUp || next.toolsUnavailable !== chat.toolsUnavailable || next.status !== chat.status || next.pending?.id !== chat.pending?.id || next.messages.at(-1)?.id !== chat.messages.at(-1)?.id || next.messages.some(m => m.files && !chat.messages.some(old => old.id === m.id))) setChat(mergeRecent(chat, next));
      } catch (e) { if (!cancelled) revoke(e); }
    };
    if (missingDelivery || digestRevision) void pollHistory();
    const timer = setInterval(pollHistory, paused ? 500 : chat.lookingUp ? 800 : following ? 1500 : isMain ? 12000 : 5000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [visible, chat, autoWaiting, busy, paused, isMain, readOnly, row?.status, outbound.length, missingDelivery,digestRevision]);
  const onSettled = useRef<((turn: string) => void) | undefined>(undefined);
  const polledTurn = useRef<string | undefined>(undefined);
  useEffect(() => {
    const hydrate = paused && chat?.nativeBot && !chat.pending;
    if (!visible || !chat || (!autoWaiting && !hydrate) || busy || problem) return;
    const rev = sessionRevision.current;
    let cancelled = false;
    // Catch a local reply promptly, then return to normal polling during generation.
    const latest = chat.routing?.at(-1);
    let delay = readOnly ? 5000 : latest && latest !== polledTurn.current ? 120 : chat.nativeBot ? 450 : 3000;
    async function poll(current: ChatDetail) {
      if (cancelled || rev !== sessionRevision.current) return;
      polledTurn.current = latest;
      try {
        const next = !readOnly && !current.nativeBot && current.status === "WORKING"
          ? await chatApi.refresh(current.id) : await chatApi.history(current.id);
        if (cancelled || rev !== sessionRevision.current) return;
        if (current.routing?.some(id => !next.routing?.includes(id))) setListRevision(n => n + 1);
        if (!current.routing?.length && hydrate && next.status === "WAITING_APPROVAL" && !next.pending &&
          next.messages.at(-1)?.content === current.messages.at(-1)?.content) return;
        if (current.routing?.length || current.nativeBot || next.pending || next.status !== current.status || next.messages.at(-1)?.id !== current.messages.at(-1)?.id) {
          setChat(mergeRecent(current, next));
          return;
        }
        if (readOnly || !current.nativeBot) delay = Math.min(delay * 2, 12000);
      } catch (e) {
        if (cancelled || rev !== sessionRevision.current) return;
        if (!(e instanceof MonitorApiError && e.status === 429)) { revoke(e); setProblem(failedAction("暂时查不到最新进度。", e)); return; }
        delay = 15000;
      }
      timer = setTimeout(() => void poll(current), delay);
    }
    let timer = setTimeout(() => void poll(chat), delay);
    onSettled.current = turn => {
      if (turn !== chat.liveTurn || cancelled || readOnly) return;
      cancelled = true;
      clearTimeout(timer);
      // The final patch can beat the job's idle transition or join an older background read.
      // Recheck that exact live turn once, then let normal polling recover a stalled engine.
      const active = () => rev === sessionRevision.current && onSettled.current === settle;
      const settle = onSettled.current;
      const refresh = async (retry: boolean) => {
        try {
          const next = await chatApi.refresh(chat.id);
          if (!active()) return;
          if (retry && next.liveTurn === turn && next.status === "WORKING") {
            timer = setTimeout(() => void refresh(false), 60);
            return;
          }
          setChat(current => current === chat ? mergeRecent(chat, next) : current);
        } catch {
          if (active()) setChat(current => current === chat ? {...chat} : current);
        }
      };
      void refresh(true);
    };
    return () => { cancelled = true; clearTimeout(timer); onSettled.current = undefined; };
  }, [chat, visible, busy, problem, autoWaiting, paused, readOnly, outbound.length]);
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
  // The sessions dialog is only for narrow screens.
  useEffect(() => { if (wide && drawer === "会话") close(); }, [wide]);
  useEffect(() => {
    const element = transcript.current;
    if (!element || element.hidden || !visible || page !== "chat" || busy === "读取中…") return;
    if (anchor && !busy && element.querySelector(".task-anchor")) {
      element.querySelector(".task-anchor")?.scrollIntoView({ block: "center" });
      return;
    }
    // A background refresh or another finished turn must not pull the reader
    // away from older messages. Prepending a page restores its previous anchor.
    if (!atBottom && priorBottom.current === null) return;
    element.scrollTop = element.scrollHeight - (priorBottom.current ?? 0);
    priorBottom.current = null;
  }, [chat?.pending?.id, chat?.messages.at(-1)?.id, inlineAccess.get(chat?.messages.at(-1)?.id ?? "")?.id, reminder.draft, reminder.draft && reminder.loaded,
    reminder.selected?.ruleId, reminder.selected?.ruleVersion, reminder.selected?.active, reminder.selected?.eventId,
    busy, visible, page, problem, sendError, outbound.length, reminder.note, reminder.justApproved, reminder.error, active, streaming]);
  useEffect(() => {
    if (!field.current) return;
    field.current.style.height = "auto";
    field.current.style.height = field.current.scrollHeight + "px";
  }, [text, visible]);
  useEffect(() => {
    if (!anchor) return;
    const timer = window.setTimeout(() => setAnchor(undefined), 4800);
    return () => window.clearTimeout(timer);
  }, [anchor]);

  const toggleSide = () => {
    if (!wide) { open("会话"); return; }
    setFoldSide(!foldSide);
    saveDraft(scope + "foldSide", foldSide ? "0" : "1");
  };
  const toggleRail = () => {
    if (phone) { open("详情"); return; }
    setFoldRail(!foldRail);
    saveDraft(scope + "foldRail", foldRail ? "0" : "1");
  };
  // PA-21: one hand-over of several things in the left list, and pausing all of it.
  function showGoal(goalId: string) {
    setUi({ goal: goalId, filter: "all", q: "" });
    showList();
  }
  async function stopGoal(goalId: string): Promise<string> {
    try {
      const r = await taskApi.stopGoal(goalId, { requestId: "goal-stop-" + crypto.randomUUID() });
      data.poke();
      return r.paused.length ? `已暂停 ${r.paused.length} 件${r.skipped.length ? `，${r.skipped.length} 件已结束或正在确认，没动` : ""}。` : "这组没有能暂停的事。";
    } catch (e) { revoke(e); return errorText(e); }
  }
  // The rail and the task page open the same task detail.
  function openTaskRow(r: SubRow) {
    close();
    if (r.taskId) location.hash = taskHash(r.taskId);
    else void openSub(r);
  }
  const taskPanel = (t: TaskView) => taskHeaderControls({
    task: t, flying: flying[t.id] ?? null, last: lastCommand[t.id],
    run: kind => void command(t, kind),
    error: taskNote?.taskId === t.id && taskNote.error ? taskNote.text : undefined,
  });
  // The task page's 等你决定 section: the same card the main session shows, answered on the spot.
  const taskCard = (t: TaskView) => {
    const permission = t.toolBlocked && settings.find(a => a.id === t.toolBlocked?.askId && a.status === "OPEN");
    if (permission) return askCards([permission]);
    const m = confirmCards(data.tasks, seen, now).find(c => c.kind === "live" && c.task.id === t.id);
    if (!m || m.kind !== "live") return null;
    return <TaskConfirmCard key={cardKey(m)} drafts={cardDrafts} model={m} exec={t.owner.kind === "main" ? name : t.owner.name} mainName={name} busy={!!cardBusy[t.id]}
      {...(cardError[t.id] ? { error: cardError[t.id] } : {})} answer={(allow, answer) => void answerCard(m, allow, answer)}
      dismiss={() => dismissCard(m)} />;
  };
  // From the task page back to the chat page (pushState, so no hash link reopens the main session over it).
  function toChat() { if (page === "tasks") navigate("chat"); }
  const meta = row && rowMeta(row);
  const side = <SessionSide data={data} ui={ui} setUi={setUi} mainName={name} mainCurrent={isMain} currentId={isMain ? undefined : active}
    onMain={() => { close(); void toMain(); }} open={r => { close(); void openSub(r); }} locked={reminder.busy} stopGoal={stopGoal} waiting={pending?.total ?? 0}
    onNew={() => { close(); void newSession(); }} creating={creating} />;
  const liveCount = isMain ? waitingCount : taskCardCount + Number(!!chat?.pending);
  const newestRevoke = revokeCards.find(c => c.status === "OPEN")?.id;
  useEffect(() => {
    if (!isMain || !newestRevoke || chat?.messages.at(-1)?.content !== REVOKE_PROMPT) return;
    openReviews(true);
    requestAnimationFrame(() => reviewPane.current?.querySelector<HTMLElement>(`[data-revoke="${CSS.escape(newestRevoke)}"]`)?.scrollIntoView({block:"start"}));
  }, [newestRevoke, isMain, chat?.messages.at(-1)?.id]);
  const openTarget = (t: NonNullable<ReminderView["target"]>) =>
    t.type === "chat" ? openChat(t.id) : t.type === "bot" ? open("Bot 设置")
    : t.type === "setting" ? void (location.hash = mineHash("settings", t.id.replace(/[^a-z0-9_-]/gi, "_")))
    : t.type === "plugin" ? void (location.hash = mineHash("sources", t.id))
    : t.type === "tool" ? void (location.hash = mineHash("tools", t.id)) : go("reviews");
  function quoteMessage(content: string, author: string, mine = false, context: Omit<DraftReply,"author"|"text"> = {}) {
    const main = isMain || readOnly;
    if (main && revising) stopRevise();
    if (main && eventId) quoteEvent("");
    const chars = Array.from(content);
    saveReply(main ? scope + "input:main" : inputKey, {
      ...context,
      author: mine ? "我" : author, text: chars.length > 4000 ? chars.slice(0, 3999).join("") + "…" : content,
    });
    if (readOnly) void toMain().then(focusEnd);
    else focusEnd();
  }
  function messageTools(content: string, at?: string, author = name, mine = false, confirmationId?: string, startIssueId?: string) {
    const onReply = () => quoteMessage(content, author, mine, {
      ...(confirmationId ? {confirmationId} : {}), ...(startIssueId ? {startIssueId} : {}),
    });
    return <MessageTools content={content} at={at} onReply={onReply} disabled={locked}
      onEdit={mine && !readOnly && !text.trim() && content.length <= 4000 ? () => fill(content) : undefined} onError={setProblem} />;
  }
  const [filesTab, setFilesTab] = useState<string>();
  const [preview, setPreview] = useState<{ key: string; file: Selection }>();
  const [filesRevision, refreshFiles] = useState(0);
  const mergeDemo = useMergeDemo(multipleFiles && !readOnly ? mainId ?? chat?.id : undefined,
    chat?.messages.at(-1)?.id ?? "", openFile, () => refreshFiles(n => n + 1));
  const [expandedFiles,expandFiles]=useState<Record<string,boolean>>({});
  const railToggle = useRef<HTMLButtonElement>(null);
  const fileTrigger = useRef<HTMLElement|null>(null);
  const fileKey = scope + ":" + active;
  const selection = preview?.key === fileKey ? preview.file : undefined;
  const fileChat = isMain ? undefined : row?.chatId ?? chat?.id;
  useEffect(() => {
    if (page !== "chat" || (preview && preview.key !== fileKey)) setPreview(undefined);
  }, [page, preview, fileKey]);
  const [railWidth, setRailWidth] = useState<number>();
  const railBox = useRef<HTMLElement>(null);
  function resizeRail(width: number) {
    const available = (railBox.current?.parentElement?.clientWidth ?? innerWidth) -
      (railBox.current?.parentElement?.querySelector<HTMLElement>(".mb-side")?.offsetWidth ?? 0) - 390;
    setRailWidth(Math.max(288, Math.min(available, Math.round(width))));
  }
  useEffect(() => { if (!phone && drawer === "详情") close(); }, [phone, drawer]);
  function openFile(file: Selection) {
    if (!selection) fileTrigger.current = document.activeElement as HTMLElement | null;
    setPreview({ key: fileKey, file });
  }
  // Search covers the owner's unarchived files across chats. Open them in the main library,
  // never under the last sub-session's narrower file scope.
  useEffect(()=>{
    if (!fileTarget || !visible || page!=="chat" || reminder.busy) return;
    if (!isMain) { void toMain(); return; }
    clearFileTarget();
    setReviewOpen(false);
    openFile(fileTarget);
  },[fileTarget,visible,page,isMain,reminder.busy]);
  function closeFiles(restore = true) {
    if (!selection) return;
    setPreview(undefined);
    if (!restore && drawer === "详情") close();
    if (restore) requestAnimationFrame(() => {
      // A native dialog normally restores focus itself. Do not take it back
      // if the user has already moved to another control.
      if (document.activeElement && document.activeElement !== document.body) return;
      const trigger = fileTrigger.current;
      if (trigger?.isConnected && trigger.offsetWidth) trigger.focus({ preventScroll: true });
      else (dialog.current?.querySelector<HTMLElement>('[role=tab][aria-selected=true]') ??
        railBox.current?.querySelector<HTMLElement>('[role=tab][aria-selected=true]') ?? railToggle.current)?.focus({ preventScroll: true });
    });
  }
  function previewDraft(a:ChatAttachment){
    if(a.savedId)return openFile({id:"a-"+a.savedId,name:a.name});
    const bytes=Uint8Array.from(atob(a.data),c=>c.charCodeAt(0));
    openFile(new File([bytes],a.name,{type:a.mime}));
  }
  function checkComposer(){
    if(locked||blocked||preparing)throw Error("当前正在处理消息，稍后再试。");
    if(hasContext||tool?.goal||hasFiles)throw Error("输入框已有引用、附件或其他操作，请先完成或移除。草稿已保留。");
  }
  function quoteFile(file:{deliveryId:string;index:number},original:string,author:string,version?:number){
    checkComposer();
    closeFiles(false);
    quoteMessage("文件："+original,author,false,{file,...(version?{fileRevision:version}:{})});
  }
  async function locateFile(f:FileVersion,choice:boolean){
    const rev=sessionRevision.current;
    const selector=choice?'[data-file-task="'+f.taskId+'"]':'[data-message-id="'+f.messageId+'"]';
    if(!choice&&chat&&f.messageId&&!chat.messages.some(m=>m.id===f.messageId)){
      const history=await load(chat.id,f.messageId,textKey);
      if(rev!==sessionRevision.current)return;
      if(!history.messages.some(m=>m.id===f.messageId))throw Error("原消息已经不可用。");
      setChat(history);
      await new Promise(requestAnimationFrame);
    }
    if(rev!==sessionRevision.current)return;
    const target=transcript.current?.querySelector<HTMLElement>(selector);
    if(!target)throw Error(choice?"原选择卡已更新，请重新打开文件核对。":"原消息已经不可用。");
    setReviewOpen(false);closeFiles(false);
    requestAnimationFrame(()=>{
      target.tabIndex=-1;target.focus({preventScroll:true});target.scrollIntoView({block:"center"});
      target.classList.add("fp-located");window.setTimeout(()=>target.classList.remove("fp-located"),2300);
    });
  }
  const viewer = page === "chat" && selection && (isMain || fileChat) && <FileViewer
    name={name} chat={fileChat} selection={selection} select={openFile} close={() => closeFiles()} locate={locateFile}
    changed={() => refreshFiles(n => n + 1)} quote={f => quoteFile(f.delivery!, f.name, name, f.version)}
    attach={attachment => {
      checkComposer();
      if (!canUseTools) throw Error("连接本机 Bot 后可附加文件。");
      closeFiles(false);
      updateTool({ attachments: [attachment] });
      requestAnimationFrame(() => field.current?.focus());
    }} />;
  const reminderLinks = { openFile:(result:string,name:string)=>openFile({result,name}), messageTools, openTask: openTaskSession, openEvent: viewEvent, openGoal: showGoal, openTarget, openTriage };
  // The task and its report remain visible when the first follow-up arrives.
  // Do not mutate the chat cache or repeat records above each page of history.
  const feedMessages: ChatMessage[] = [];
  const workerReportId = activeTask && activeTask.id + "-report";
  const authorOf = (m: ChatMessage) => m.id === workerReportId ? row?.exec ?? name : name;
  const handoff = !chat?.nextCursor && row?.ownerKind === "sub" && activeTask
    ? handoffView(activeTask, chat?.messages.find(m => m.files?.length)?.files) : null;
  if (handoff && activeTask) {
    const t = activeTask;
    feedMessages.push({ id: t.id, role: "USER", content: handoff.content, createdAt: t.createdAt });
    const result = t.report?.summary || t.report?.why || (["DONE", "FAILED", "CANCELLED"].includes(t.status) ? t.summary : "");
    if (!t.resultSessionId && result && workerReportId) feedMessages.push({ id: workerReportId, role: "ASSISTANT", content: result, createdAt: t.report?.at || t.updatedAt });
  }
  feedMessages.push(...notes.feed);
  const latestInput=feedMessages.findLast(m=>m.role==="USER")?.id;
  // Place a decision at the time it was asked. A refresh or an answer must
  // neither move it below unrelated turns nor create a second active form.
  const renderConfirmation = (m: CardModel, inList = false) => {
    const id = m.kind === "live" ? m.task.id : m.taskId;
    const t = taskOf(id);
    return <TaskConfirmCard key={cardKey(m)} inList={inList} drafts={cardDrafts} model={m} exec={t?.owner.kind === "main" ? name : t?.owner.name ?? "子 Bot"} mainName={name}
      busy={!!cardBusy[id]} {...(cardError[id] ? { error: cardError[id] } : {})}
      answer={(allow, answer) => { if (m.kind === "live") void answerCard(m, allow, answer); }}
      dismiss={() => dismissCard(m)} {...(id === row?.taskId ? {} : {openTask: () => openTaskSession(id)})} />;
  };
  const requestedAt = (m: CardModel) => m.kind === "reviewed" ? m.review.createdAt : m.kind === "live" ? m.confirmation.createdAt ?? m.task.updatedAt
    : m.confirmation?.createdAt ?? taskOf(m.taskId)?.updatedAt;
  const decisions = cards.flatMap(m => {
    if (reviewing && m.kind === "live") return [];
    if (m.kind === "ended" && m.unseen) return [];
    // Routine one-off tool approvals remain in the review rail. Keep questions,
    // denials, scope changes and unacknowledged decisions in the conversation.
    if (m.kind==="reviewed" && m.review.behavior==="allow" && m.review.tool &&
        !m.review.scopeGrant && !m.review.taskRead && !m.review.deliveryIssue && !m.review.note) return [];
    const createdAt = requestedAt(m);
    return createdAt ? [{createdAt, model:m}] : [];
  });
  const chatReview = (review: NonNullable<ChatMessage["reviews"]>[number], inList = false) =>
    <ReviewRecord inList={inList} key={review.id} review={review} title={isMain ? name : row?.title ?? name} />;
  const settingReview = (a: typeof settings[number], inList = false) => {
    const approved = a.status === "APPROVED";
    return <ReviewRecord inList={inList} key={a.id} title={a.taskId ? taskOf(a.taskId)?.title ?? "工具权限" : "设置"}
      statusLabel={a.reason === "换个做法" ? "已选择" : approved ? "已同意" : "已拒绝"}
      review={{ id: a.id, createdAt: a.createdAt, decidedAt: a.resolvedAt, behavior: approved ? "allow" : "deny",
        headline: a.title, target: a.reason ?? (approved ? a.yes : a.no),
        detail: [a.said, ...a.lines.map(l => l.head + l.text)].filter(Boolean).join("\n").replaceAll("moni", name) }} />;
  };
  const report = (item: typeof stopped[number]) => <ChatLine key={item.id} author={name} data-stopped={item.id}
    tools={messageTools("「" + item.title + "」没完成。" + item.reason, item.createdAt, name, false, item.confirmationId)}>
    「{item.title}」没完成。{item.reason}
    {item.note && item.note !== item.reason && <p className="card-purpose">{item.note}</p>}
  </ChatLine>;
  // A legacy result notification may have the old retry-limit text. Use the corrected outcome
  // only for the exact same task revision, never for a newer attempt or a merged batch.
  const reminders = notes.shown.map(item => {
    if (item.kind !== "RESULT" || !item.task || item.goal || !/^(主 Bot )?6 次都没排出能执行的安排/.test(item.body)) return item;
    const task = data.tasks.find(task => task.id === item.task?.id && task.revision === item.task.revision);
    return task?.status === "FAILED" && task.summary ? { ...item, body: task.summary } : item;
  });
  // Sort all insertions together, including the gap after the last message.
  // A decision or a report also breaks a run of adjacent branch changes.
  const placed = placeReminders(feedMessages, [
    ...decisions,
    ...stopped.map(item => ({createdAt: item.createdAt, stopped: item})),
    ...reminders.map(item => ({createdAt: item.createdAt, reminder: item})),
  ]);
  const insertions = (rows: typeof placed.after) => {
    const nodes: ReactNode[] = [];
    let run: ReminderView[] = [];
    const flush = () => {
      if (!run.length) return;
      nodes.push(<LocalReminders key={"notes-" + run[0]!.id} state={notes} items={run} {...reminderLinks} />);
      run = [];
    };
    for (const row of rows) {
      if ("reminder" in row) run.push(row.reminder);
      else {
        flush();
        nodes.push("model" in row ? renderConfirmation(row.model) : report(row.stopped));
      }
    }
    flush();
    return nodes;
  };
  const continuesReply = (i: number) => {
    const previous = feedMessages[i - 1];
    return previous?.role === "ASSISTANT" && previous.id !== workerReportId && !placed.at[i]?.length;
  };
  const updates = pinnedUpdates(feedMessages, notes.receipts, i => !!placed.at[i]?.length);
  const chatFeedback = <>
    {feedback}
    {problem ? <div role="alert" className="mb-error">{problem}
      {isMain && !mainResolved && !busy && <button className="text-link" onClick={() => void toMain()}>重新读取主会话</button>}
    </div> : sendError?.key === inputKey && <div role="alert" className="mb-error">{sendError.message}
      {sendError.checkConnection && !data.warning?.offline && !readOnly &&
        <a className="text-link" href={mineHash("bot")}>检查 Bot 设置</a>}
    </div>}
  </>;
  const tasksPage = page === "tasks" && <main className="main-area task-main" aria-label="任务">
    <TaskPage data={data} pending={pending} name={name} phone={phone} start={() => sayFromSettings?.(TASK_STARTER)} confirmCard={taskCard} controls={taskPanel} shown={setPageTaskId}
      openGoal={id => { toChat(); showGoal(id); }}
      openSession={r => { toChat(); if (r.triage) openTriage(); else void openSub(r); }} />
  </main>;
  const askCards = (items: typeof settings) =>
    <SettingAskCards items={items} load={loadSettings} name={name} openTask={openTaskSession}
      notify={(text, ask) => {
        if (isMain && page === "chat" && ask.kind === "cadence.change" && ask.turnId && ask.status === "APPROVED") {
          notes.reload();
        } else setNotice({ text });
      }} />;
  const assistantReply = (message: ChatMessage, content: string) => {
    const live = inlineAccess.get(message.id);
    if (!message.decision && live?.status === "OPEN") return reviewing ? live.title : askCards([live]);
    const decision = message.decision ?? live;
    if (!decision) return <MarkdownReply content={content} />;
    const approved = decision.status === "APPROVED";
    const label = decision.reason === "换个做法" ? "已选择其他做法" : approved ? "已同意" : "已拒绝";
    return <>{decision.title}
      <SourceDetails label={label} openLabel={label + " · 收起详情"}>
        <p>{decision.said}</p>
        {decision.lines.map((line, i) => <p key={i}>{line.head}{line.text}</p>)}
        <p>{decision.reason ?? (approved ? decision.yes : decision.no)}
          {decision.resolvedAt && <> · <time dateTime={decision.resolvedAt}>{new Date(decision.resolvedAt).toLocaleString("zh-CN")}</time></>}</p>
      </SourceDetails>
    </>;
  };
  // A pending question can move between the conversation and the rail without losing an unsent answer.
  const actionDraft = useMemo<CardDraft>(() => ({}), [chat?.id, chat?.pending?.id]);
  const pendingAction = chat?.pending && !readOnly && <ChatActionCard draft={actionDraft} action={chat.pending} key={chat.pending.id} locked={locked} who={name}
            respond={choice => {
              if (locked) return;
              const operation = chatApi.respond(chat.id, choice).catch(async error => {
                // A second tab or a lost reply can invalidate the card. Only
                // read the current state, never replay an approval.
                if (error instanceof MonitorApiError && [401, 403].includes(error.status)) throw error;
                const next = await chatApi.history(chat.id);
                if (next.pending?.id === choice.actionId) throw error;
                return next;
              });
              void exchange(operation, "正在提交…");
            }} />;
  // Use the original request and a stable key, even when the form becomes a receipt.
  // Keep open settings, triage and revoke forms mounted while switching to the conversation.
  const reviews: { key: string; at: string; card: ReactNode; pending?: boolean }[] = [];
  if (isMain) {
    reviews.push(...triageCards);
    for (const c of revokeCards) reviews.push({ key: "revoke:" + c.id, at: c.createdAt, pending: c.status === "OPEN",
      card: <RevokeCard card={c} name={name} changed={() => setRevokeTick(t => t + 1)} /> });
    for (const a of settings) {
      const open = a.status === "OPEN";
      if (open || (reviewing && (a.status === "APPROVED" || a.status === "DECLINED"))) {
        reviews.push({ key: "setting:" + a.id, at: a.createdAt, pending: open,
          card: !open ? settingReview(a, true) : reviewing || !inlineAsks.includes(a) ? askCards([a]) : null });
      }
    }
  }
  if (chat?.pending && !readOnly) {
    const at = chat.pending.createdAt ?? chat.updatedAt;
    reviews.push({ key: "chat:" + chat.pending.id, at, pending: true, card: reviewing && <>
      <time dateTime={at} className="review-time">{clock(at)}</time>{pendingAction}</> });
  }
  for (const m of cards) {
    const pending = m.kind === "live" && !m.expired;
    if (reviewing || pending) reviews.push({ key: "task:" + cardKey(m), at: requestedAt(m) ?? "", pending,
      card: reviewing && <div className="task-confirms">{renderConfirmation(m, true)}</div> });
  }
  if (reviewing) {
    for (const m of feedMessages) for (const r of m.reviews ?? []) {
      reviews.push({ key: "chat:" + r.id, at: r.createdAt, card: chatReview(r, true) });
    }
    reviews.sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0) || a.key.localeCompare(b.key));
  }
  const unreadReviews = useUnreadReviews(scope, reviewPane, reviewing && visible && page === "chat" && (!drawer || drawer === "详情"), reviews);
  const pendingReviews = reviews.filter(item => item.pending).length;
  const railLabel = readOnly ? "任务、异常与文件" : "任务、异常、审核与文件";
  const unreadHint = (phone || foldRail) && unreadReviews.size > 0 ? `审核有 ${unreadReviews.size} 条未读` : undefined;
  const sideVisible = wide && !foldSide;
  const sessionTitle = isMain ? name : row?.title ?? "子会话";
  function openReviews(direct = false) {
    if (direct) setOnlyPending(false);
    if (reviewing) return;
    setFilesTab(undefined);
    setReviewOpen(true);
    if (phone) {
      if (drawer !== "详情") open("详情");
    } else if (foldRail) setFoldRail(false);
    if (direct) return;
    // Jump only on explicit entry. Never move a card while the user is reading or writing.
    requestAnimationFrame(() => {
      const pane = reviewPane.current;
      if (!pane || pane.hidden) return;
      const target = pane.querySelector("[data-unread-review]") ?? pane.querySelector("li[data-pending]");
      target?.scrollIntoView({ block: "nearest" });
    });
  }
  const rail = <TaskRail key={fileKey} data={data} ui={ui} setUi={setUi} pending={pending} currentTask={isMain ? undefined : active}
    openRow={openTaskRow} unread={unread} eventProblem={eventProblem} openEvent={viewEvent}
    showList={() => { setReviewOpen(false); setFilesTab(undefined); }}
    reviews={{ available: !readOnly, selected: reviewSelected, unread: unreadReviews.size, open: () => openReviews(),
      content: !readOnly && <div className="review-pane" id="chat-reviews" role="tabpanel" hidden={!reviewSelected} ref={reviewPane} tabIndex={0} aria-label="审核">
        {(onlyPending || (pendingReviews > 0 && pendingReviews < reviews.length)) && <div className="review-filter">
          <label><input type="checkbox" checked={onlyPending} onChange={e=>{setOnlyPending(e.target.checked);reviewPane.current?.scrollTo(0,0);}}/>
            只看待回复（{pendingReviews}）</label>
        </div>}
        {onlyPending && reviews.length>0 && !pendingReviews && <p className="review-empty">没有待回复的事项</p>}
        <ReviewDetailsMode.Provider value={reviewing && visible && page === "chat"}>
        {reviews.length ? <ol className="review-list" aria-label="按提出时间从新到旧">
          {reviews.map(item => item.card && <li key={item.key} hidden={onlyPending && !item.pending} data-requested-at={item.at} data-pending={item.pending || undefined}
            data-unread-review={unreadReviews.has(item.key) ? item.key : undefined}>{item.card}</li>)}
        </ol> : <p className="review-empty">暂时没有需要回复的事项</p>}
        </ReviewDetailsMode.Provider>
      </div> }}
    files={{
      selected: filesTab === fileKey && (isMain || !!fileChat),
      disabled: !isMain && !fileChat,
      open: () => { setReviewOpen(false); setFilesTab(fileKey); },
      content: (query,clearQuery) => <FilePanel name={name} chat={fileChat} query={query} clearQuery={clearQuery}
        select={openFile} refresh={(chat?.messages.at(-1)?.id ?? "") + ":" + filesRevision} />
    }} />;
  // A direct settings link may have a session summary but no open conversation.
  const styleDraft = useRef<import("./BotConfig").StyleDraft | undefined>(undefined);
  const botSettings = (navigation?: SubBotNavigation) => <BotSettings navigation={navigation} openMemory={()=>{close();location.hash=mineHash("prefs");}} styleDraft={styleDraft} visible={botTabActive || drawer==="Bot 设置"} name={name} save={saveAssistantName} subs={subs}
    nativeBot={(isMain ? chat?.nativeBot : undefined) ?? data.mainNativeBot} />;
  useEffect(()=>{
    if (!reviewTargetId || !isMain || page!=="chat" || !visible) return;
    if (!reviewing) { setReviewTargetId(undefined); return; }
    const card=reviewPane.current?.querySelector<HTMLElement>(`[data-ask="${CSS.escape(reviewTargetId)}"]`);
    if (!card) {
      const timer=window.setTimeout(()=>setReviewTargetId(undefined),3000);
      return ()=>window.clearTimeout(timer);
    } else {
      card.tabIndex=-1;
      card.focus({preventScroll:true});
      card.scrollIntoView({block:"nearest"});
    }
    setReviewTargetId(undefined);
  },[reviewTargetId,isMain,page,visible,reviewing,settings]);
  const settingsPage = page === "settings" && <main className="main-area tab-page mine-main" aria-label="设置">
    <MySettings personal={personal} name={name} say={sayFromSettings} toMain={id=>{
      setReviewTargetId(id);
      navigate("chat");
      if (!isMain) void toMain();
      if (id) { openReviews(true); void loadSettings(); }
    }}
      botSettings={botSettings} onBotActive={setBotTabActive} />
  </main>;
  return <>{tasksPage}{settingsPage}<div hidden={page !== "chat"}
    style={railWidth && !phone && !foldRail ? { "--custom-rail": railWidth + "px" } as React.CSSProperties : undefined}
    className={"mb-workspace" + (railWidth && !phone && !foldRail ? " resized-rail" : "") + (foldSide ? " fold-side" : "") + (foldRail ? " fold-rail" : "")}>
    <aside className="mb-side" aria-label="会话">{wide && side}</aside>
    {/* UI P2-10: the chat is the page's main landmark and has a heading for screen readers. */}
    <main className={"mb-chat" + (empty ? " mb-empty" : "")} aria-label={sessionTitle}>
      <h1 className="sr-only">{isMain ? "主会话 · " + name : "子会话 · " + (row?.title ?? "")}</h1>
      <header className="mb-line mb-chat-head">
        <span className="mb-line grow" role="group" aria-label={isMain ? "主会话视图" : "子会话视图"}>
          <button className="side-toggle" aria-label={wide ? (foldSide ? "展开会话栏" : "收起会话栏") : "查看会话"} title={wide ? (foldSide ? "展开会话栏" : "收起会话栏") : "查看会话"}
            aria-expanded={wide ? !foldSide : undefined} aria-haspopup={wide ? undefined : "dialog"} onClick={toggleSide}><Icon name="menu" /></button>
          {!isMain && (readOnly || !sideVisible) &&
            <button className="back-main" aria-label="主会话" title="主会话" onClick={() => void toMain()}>
              <Icon name="left" />主会话
            </button>}
          {!isMain && <span className="sub-heading" title={sessionTitle}>{sessionTitle}</span>}
          {readOnly && meta && !row?.direct && <span className="pill" data-tone={meta.tone}>{meta.label}</span>}
        </span>
        <span className="mb-line">
          {personal && isMain && page === "chat" && <Growth key={scope} name={name} />}
          <button ref={railToggle} className="rail-toggle" aria-label={phone ? "查看详情" : foldRail ? "展开详情栏" : "收起详情栏"}
            aria-description={unreadHint} data-unread={unreadHint ? true : undefined} title={unreadHint ?? (phone || foldRail ? railLabel : "收起详情栏")}
            aria-expanded={phone ? undefined : !foldRail} aria-haspopup={phone ? "dialog" : undefined} onClick={toggleRail}><Icon name="rail" /></button>
        </span>
      </header>
      <div id="chat-feed" className="mb-transcript" ref={transcript} tabIndex={0} aria-label="对话消息" aria-live="polite">
        {empty ? <div className="mb-welcome">
          <span className="mb-bot"><Icon name="bot" /></span>
          <h2>今天要我帮你做点什么？</h2>
          <small>{name} · 你的个人助理</small>
        </div> : <div className="mb-stream">
          {/* D2 定法 8: the standing 核查助手 · 细查记录, one section per triage. */}
          {!isMain && row?.triage && <TriageLog openEvent={viewEvent} openSession={id => openChat(id)} />}
          {/* Proxy answers keep their source. Pending requests use the same inline cards as the main feed. */}
          {!isMain && row?.taskId && <ProxyAnswers taskId={row.taskId} name={name} exec={row.exec} revision={row.revision ?? 0} />}
          {chat?.nextCursor && <button className="history-load" disabled={locked} onClick={() => exchange(chatApi.history(chat.id, chat.nextCursor), "读取中…", true)}>加载更早消息</button>}
          {feedMessages.map((m, i, all) => <Fragment key={m.id}>
            {insertions(placed.at[i]!)}
            {m.responseFailure ? <div data-message-id={m.id} className="mb-progress" role="status">
              <span>{m.content}</span>{" "}
              {m.retryVersion && isMain && chat && !readOnly && m.responseFailure[0]===latestInput ?
                <button className="text-link" type="button" disabled={locked}
                  onClick={()=>void exchange(chatApi.retryPlan(chat.id,m.responseFailure![0]!,m.retryVersion!),"正在重新处理…")}>重新处理</button>
                : (!m.invalidPlan || m.responseFailure.at(-1)===latestInput) && !!m.responseFailure.length && !text && !readOnly && !reply && !revising && !eventId && !hasFiles && !tool?.goal &&
                m.responseFailure.every(id=>all.some(input=>input.role==="USER" && input.id===id)) &&
                <button className="text-link" type="button" onClick={()=>{
                  const source=all.find(input=>input.id===m.responseFailure![0])?.quotedEvent;
                  if (source) { setSavedQuote(source); quoteEvent(source.id); }
                  setText(m.responseFailure!.map(id=>all.find(input=>input.id===id)!.content).join("\n"));
                  field.current?.focus({preventScroll:true});
                }}>放回输入框</button>}{" "}
              {!m.invalidPlan && <a className="text-link" href={mineHash("bot")}>检查 Bot 设置</a>}
            </div> : m.reminder ?
              <LocalReminders state={notes} items={[notes.receipts.get(m.id) ?? m.reminder]}
                continued={m.reminder.kind === "NOTICE" && !m.reminder.problem && continuesReply(i)} {...reminderLinks} />
            : m.role === "NOTICE" ?
              updates.folded.has(m.id) ? null : m.noticeKind ?
                <MonitorActivity kind={m.noticeKind} update={m.update} earlier={updates.earlier.get(m.id)} at={m.createdAt} content={m.content}
                  item={notes.receipts.get(m.id)} links={reminderLinks} read={notes.read}
                  eventId={m.references?.find(ref => ref.kind === "event")?.id}
                  eventTitle={m.references?.find(ref => ref.kind === "event")?.title} />
                : <div data-message-id={m.id} className="mb-progress" role="status">{m.content}
                    {refs(m.references?.filter(ref=>ref.kind==="request"),true)}
                  </div>
            : <ChatLine data-message-id={m.id} data-reminder={m.configChange ? notes.receipts.get(m.id)?.id : undefined} author={authorOf(m)} mine={m.role === "USER"}
                className={m.role === "USER" && anchor === m.id ? "task-anchor" : ""}
                continued={m.role === "ASSISTANT" && continuesReply(i)}
                tools={messageTools(m.content, m.createdAt, authorOf(m), m.role === "USER" && m.id !== activeTask?.id, undefined, m.startIssue ? m.id : undefined)}>
                {m.lookupFor && activeStreams.has(m.lookupFor) && <span className="lookup-running" role="status" aria-label="正在查询" />}
                {m.replyTo && <span className="sent-quote">{m.replyTo.author} · <QuotePreview {...m.replyTo} /></span>}
                {m.quotedEvent && <button className="text-link event-quote-link" onClick={() => viewEvent(m.quotedEvent!.id)}>引用记录 · {eventLabel(m.quotedEvent.title)}</button>}
                {handoff && activeTask && m.id === activeTask.id ? <div className="handoff">
                  <div className="handoff-source">
                    {activeTask.parentSessionId && <>来自 <button type="button" className="text-link"
                      onClick={() => openChat(activeTask.parentSessionId!)}>
                      {activeTask.parentSessionId === mainId ? "主会话" : "原会话"}</button> · </>}
                    {name} 交办
                  </div>
                  <div>{handoff.goal}</div>
                  {handoff.output && <p>交付 · {handoff.output}</p>}
                  {!!activeTask.handoffMismatch?.length && <p>这次交办与实际验收条件不一致，展开可核对。</p>}
                  {handoff.details.length > 0 && <details>
                    <summary>交办详情</summary>
                    {handoff.details.map((line, index) => <p key={index}>{line}</p>)}
                  </details>}
                </div> : m.startIssue ? <div className="model-err">
                  <div>{m.content.split(/(kiro-cli login|「重试」|连接设置)/g).map((part, i) =>
                    part === "kiro-cli login" ? <code className="model-cmd" key={i}>{part}</code>
                    : part === "连接设置" ? <a href={mineHash("bot")} key={i}>{part}</a>
                    : part === "「重试」" ? <span className="retry-word" key={i}>{part}</span> : part)}</div>
                  <SourceDetails label="错误详情"><code>{m.startIssue.detail}</code></SourceDetails>
                </div> : m.digestTask ? <section className={m.publicBrief ? "public-edition" : "github-edition"} data-reminder={m.id}>
                    <strong>{m.content.split("\n")[0]}</strong>
                    {m.publicBrief ? <MarkdownReply content={m.content.slice(m.content.indexOf("\n")+1)} /> : <p>{m.content.split("\n")[1]}</p>}
                    {m.digestSources?.length ? <ul>{m.content.split("\n").slice(2).map((line,i)=><li key={i}>{line}</li>)}</ul> : null}
                    {m.digestSources?.length ? <SourceDetails label="查看提交" openLabel="收起提交" onOpen={()=>{
                      const item=notes.receipts.get(m.id);
                      if (item) void notes.read(item);
                    }}><ol>{m.digestSources.map((source,i)=><li key={i}>{source}</li>)}</ol></SourceDetails> : null}
                    {!m.digestEnded && <a href={"#monitors/rules/"+m.digestTask} onClick={()=>{
                      const item=notes.receipts.get(m.id);
                      if (item) void notes.read(item);
                    }}>查看监控</a>}
                  </section> : m.role === "ASSISTANT" ? <>{assistantReply(m,
                    // Single-memory receipts include the plain-text action for non-interactive clients.
                    m.configChange?.startsWith("preference:") && m.content.endsWith(" · 撤回")
                      ? m.content.slice(0, -" · 撤回".length) : m.content)}
                    {m.localDelivery && <><LocalDelivery value={m.localDelivery} open={openFile} />
                      {mergeDemo.suggestion(m.localDelivery)}</>}
                    {m.configChange && <ReceiptDetails item={notes.receipts.get(m.id)} read={notes.read} openTarget={openTarget} reply={m.content} />}
                    {m.configChange && m.configChange === recentEdit && !editReversed && <div className="bc-receipt">
                      {m.configChange.startsWith("preference:") ? <a className="text-link" href={mineHash("prefs")}>管理记忆</a>
                        : m.configChange.startsWith("tool:") ? <a className="text-link" href={mineHash("tools", "builtin")}>管理工具</a>
                        : <button className="text-link" onClick={()=>open("Bot 设置")}>编辑设置</button>}
                      <button className="text-link" disabled={!!reversing} onClick={async()=>{
                        setReversing(m.id);
                        try {
                          await mineApi.revoke(m.configChange!);
                          await toMain();
                        } catch(e){setNotice({text:e instanceof Error?e.message:"暂时无法读取这次修改。"})}
                        finally{setReversing(undefined)}
                      }}>{reversing===m.id?"正在核对…":"撤回"}</button>
                    </div>}
                  </> : <>
                  {(m.attachment || m.attachments) && <div className="source-files">
                    {(m.attachments ?? [m.attachment!]).map(file =>
                      <button key={file.id} className="chat-file" onClick={()=>openFile({id:file.id,name:file.name})}>
                        <Icon name="paperclip"/><span>{file.name}</span>{file.missing&&<small>仅有记录</small>}
                      </button>)}
                  </div>}
                  {m.attachment ? m.content.replace("附件 · "+m.attachment.name+"\n","") : m.content}
                </>}{refs(m.references, true)}
                {m.filePreview && <div className="mb-markdown"><pre tabIndex={0}>{m.filePreview}</pre></div>}
                {m.id === chat?.toolsUnavailable && <small className="mb-receipt" role="status">
                  <button className="text-link" onClick={() => navigate("tasks")}>打开任务列表</button>
                </small>}
                {m.receipts?.some((_,i)=>!m.reviews?.some(r=>r.receiptIndex===i)) &&
                  <details className="mb-receipt"><summary>工具记录</summary>
                    {m.receipts.map((receipt,i)=>!m.reviews?.some(r=>r.receiptIndex===i) && <div key={i}>{receipt}</div>)}
                  </details>}
            </ChatLine>}
            {m.reviews?.filter(r=>r.behavior!=="allow" || !r.tool || r.deliveryIssue || r.note).map(r=>chatReview(r))}
            {m.files?.slice(0,expandedFiles[m.id]?undefined:3).map((file,index)=><DeliveredFile key={index} id={m.id} index={index}
              name={file} version={m.fileRevision} at={m.createdAt} disabled={locked}
              onOpen={()=>openFile({deliveryId:m.id,index,name:file})}
              onReply={()=>{try{quoteFile({deliveryId:m.id,index},file,authorOf(m),m.fileRevision)}
                catch(e){setProblem((e as Error).message)}}}/>)}
            {m.files&&m.files.length>3&&<button className="text-link" onClick={()=>expandFiles(prev=>({...prev,[m.id]:!prev[m.id]}))}>
              {expandedFiles[m.id]?"收起文件":"再看 "+(m.files.length-3)+" 个文件"}</button>}
          </Fragment>)}
          {insertions(placed.after)}
          {isMain && <LocalReminders state={notes} items={[]} status {...reminderLinks} />}
          {outbound.map(body => <article key={body.requestId} className="mb-mine" role="status"><div>
            {body.attachments && <div className="source-files">{body.attachments.map((file,i) =>
              <button key={i} className="chat-file" onClick={()=>previewDraft(file)}><Icon name="paperclip"/><span>{file.name}</span></button>
            )}</div>}{body.message}
            <small className="mb-receipt">{sending.current.has(body.requestId) ? "发送中…" : "还没确认发出"}</small>
            {!sending.current.has(body.requestId) && <><button onClick={() => postMessage(body, true)}>重试原消息</button>
              <button onClick={() => { clearOutgoing(inputKey, body.requestId); setSendError(undefined); redrawOutgoing(n => n + 1); }}>不再重试</button></>}
          </div></article>)}
          {chat && [...new Set([...activeStreams.keys(),...(streaming ? [streaming] : [])])].map(id => {
            const live=activeStreams.get(id);
            if (live?.research && !live.uncertain) {
              if (live.announced) return null;
              return live.progress
                ? <ChatLine key={id} author={name} aria-busy="true"><MarkdownReply content={live.progress}/></ChatLine>
                : <p key={id} className="mb-progress" role="status">{live.queued ? "资料助手已排队…" : "资料助手正在查询公开资料…"}</p>;
            }
            return live?.uncertain || live?.queued
              ? <p key={id} className="mb-progress" role="status">{live.uncertain ? "正在核对发送结果…" : "已接收，等待执行…"}</p>
              : <StreamingReply key={id} id={chat.id} turn={id} name={name} progress={live?.progress??(id===streaming?chat.liveProgress:undefined)}
                  activity={id===streaming ? chat.liveTool : undefined} settled={onSettled} transcript={transcript} follow={atBottom} />;
          })}
          {!busy && chat?.routing?.some(id=>!activeStreams.has(id)) && <p className="mb-progress" role="status">{name} 正在回复…</p>}
          {busy && !outbound.length && <p className="mb-progress" role="status">{busy}</p>}
          {!reviewing && unplacedAccess.length > 0 && askCards(unplacedAccess)}
          {!reviewing && pendingAction}
          {blocked && (!streaming && !activeStreams.size || problem) && !chat.superseded && !busy && (!chat.pending || readOnly) && <div className="mb-progress" role="status">
            {readOnly ? <span>{chat.status === "WAITING_APPROVAL" ? "请在主会话审核。" : "正在执行，进度会自动更新。"}</span>
              : autoWaiting && !problem ? <span>{chat.nativeBot ? name + " 正在执行，进度会自动更新。" : "正在等待回复，收到后会自动显示。"}</span>
              : paused ? <><span>正在等待任务更新</span><button onClick={check}>重新核对</button></>
              : chat.status === "SUBMIT_UNKNOWN" ? <span>还没确认这条消息是否送达，请先别重复发送。</span>
              : <button onClick={check}>重新获取回复</button>}
          </div>}
          {(showReminder || (isMain && reminder.error)) && <Reminder scope={scope + "new"} state={reminder} openEvent={viewEvent} answer={send} review={() => go("reviews")} />}
        </div>}
        <div className="chat-feedback">
          {previewEvent && <div role="status" className="event-preview">
            {noticeBrief("ALERT", previewEvent.title)}{" "}
            <button type="button" className="text-link" onClick={()=>viewEvent(previewEvent.id)}>查看异常</button>
          </div>}
          {chatFeedback}
        </div>
      </div>
      <div className="mb-compose">
        {notice && isMain && <p className="mb-notice" role="status"><span>{notice.text}</span>
        </p>}
        {empty && chatFeedback}
        {staleLists && <p className="mb-offline" role="status">
          <span>{data.warning?.offline ? "连不上这台电脑上的 MonitorBot。请确认应用已启动，页面会自动重连。"
            : `${staleLists}暂时无法更新，稍后会自动重试。`}</span>
          <button type="button" className="text-link" onClick={retryReads}>立即重试</button>
        </p>}
        {!data.warning?.offline && assistant.service === "offline" && !readOnly && <p className="mb-offline" role="status">
          <span>暂时连不上本机助手。已受理的任务会在恢复后继续。</span>
          <button className="text-link" onClick={() => go("health")}>查看连接</button></p>}
        {assistant.service === "online" && !assistant.mainBot && assistant.canCreate && isMain && <p className="mb-offline" role="status">
          <span>{connecting ? "正在创建主 Bot…" : `还没有主 Bot。${name} 需要一个模型才能回答和安排事情。`}</span>
          {!connecting && ((assistant.services ?? 0) > 1
            ? <button className="text-link" onClick={() => open("Bot 设置")}>选模型</button>
            : <button className="text-link" onClick={() => void connectMain()}>现在创建</button>)}</p>}
        {!atBottom && <div className="mb-dock">
          <button type="button" className="mb-latest" onClick={toLatest}>↓ 回到最新</button>
        </div>}
        {!isMain && !row ? <div role="status">读取对话…</div> : readOnly ? <div className="sub-readonly" role="note">
          <p>{row?.triage ? "这里汇总了历次核查记录。" : "这是旧版的对话，只读。"}</p>
          {/* R9: while a decision waits, 去主会话决定 is the one primary button on the page. */}
          <button className={activeTask && liveCard(activeTask) ? "mb-secondary" : "mb-primary"} onClick={sayInMain}><Icon name="chat" />在主会话里说</button>
        </div> : <>
          {mergeDemo.panel}
          <input hidden ref={fileInput} type="file" multiple={multipleFiles} aria-label="选择附件" onChange={e => {
            if (e.target.files?.length) void attach(e.target.files);
            e.target.value = "";
          }} />
          {fileIssue && <p className="mb-error" role="alert">{fileIssue}</p>}
          {preparing && <p className="mb-notice" role="status">正在准备附件…</p>}
          {isMain && !revising && eventId && <div className="composer-choice event-quote">
            <Icon name="quote" /><span>引用记录 · {quoted ? eventLabel(quoted.title) : "查看引用记录"}</span>
            <button aria-label="查看引用的异常" onClick={()=>viewEvent(eventId)}><Icon name="doc" /></button>
            <button disabled={locked} aria-label="移除异常引用" onClick={()=>{quoteEvent("");focusEnd();}}><Icon name="close" /></button>
          </div>}
          {isMain && revising && <div className="composer-choice revise-choice" role="note">
            <Icon name="edit" /><span>修改 {revising.receipt}「{revising.title}」 · 基于第 {revising.revision} 版</span>
            <button aria-label="取消修改" onClick={stopRevise}><Icon name="close" /></button>
          </div>}
          {tool?.goal && <div className="composer-choice">
            <Icon name="target" /><span>做到完成</span>
            <button disabled={locked} aria-label="移除对话工具" onClick={() => updateTool({})}><Icon name="close" /></button>
          </div>}
          {hasFiles && <div className="draft-files" role="group" aria-label="待发送附件">
            {attached.map((file,i) => <div className="composer-choice" key={i}>
              {file.mime.startsWith("image/") ?
                <img src={`data:${file.mime};base64,${file.data}`} alt="待发送图片预览" /> :
                <Icon name="paperclip" />}
              <span><button type="button" className="fp-draft" title={file.name}
                onClick={()=>previewDraft(file)}>{file.name}</button></span>
              <button disabled={locked} aria-label={attached.length === 1 ? "移除对话工具" : "移除 "+file.name}
                onClick={() => updateTool({ attachments: attached.filter((_,index) => index !== i) })}><Icon name="close" /></button>
            </div>)}
          </div>}
          <form onSubmit={(e) => { e.preventDefault(); send(); }}
            onDragOver={e => {
              if (!e.dataTransfer.types.includes("Files")) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = "copy";
              e.currentTarget.classList.add("drag-file");
            }}
            onDragLeave={e => {
              if (!(e.relatedTarget instanceof Node) || !e.currentTarget.contains(e.relatedTarget)) e.currentTarget.classList.remove("drag-file");
            }}
            onDrop={e => {
              e.currentTarget.classList.remove("drag-file");
              if (!e.dataTransfer.types.includes("Files")) return;
              e.preventDefault();
              void attach(e.dataTransfer.files);
            }}
            onPaste={e => {
              if (!e.clipboardData.files.length || e.clipboardData.getData("text/plain")) return;
              e.preventDefault();
              void attach(e.clipboardData.files);
            }}>
            <button type="button" ref={toolsButton} aria-haspopup="dialog" aria-label="对话工具" title="对话工具" onClick={() => open("对话工具")}><Icon name="plus" /></button>
            <textarea ref={field} aria-label={"给 " + name + " 发消息"} rows={1}
              placeholder={reply ? "输入回复…"
                : isMain && revising ? "写下要怎么改，例如：加一列客户名称"
                : isMain && eventId ? "想了解这次检查的什么情况？"
                : tool?.goal ? "描述要完成的目标…"
                : hasFiles ? "说明要对附件做什么…"
                : isMain && liveCount > 0 ? "输入消息…"
                : showReminder && reminder.draft ? "补充或修改提醒条件…"
                : !empty ? "输入消息…"
                : canAttach && !phone ? "交代任务、提问，或拖入文件…" : "交代任务或提问…"}
              value={text} onChange={(e) => {
                if (fileIssue) setFileIssue("");
                setText(e.target.value);
                // A rejection belongs to the old draft. Missing receipts still need reconciliation.
                if (sendError?.key === inputKey && !outbound.some(body => body.requestId === sendError.requestId))
                  setSendError(undefined);
              }} readOnly={editingLocked}
              onCompositionStart={() => { composing.current = true; }}
              onCompositionEnd={() => { setTimeout(() => { composing.current = false; }, 0); }}
              onKeyDown={(e) => {
                // Safari fires keydown(Enter) after compositionend; the ref covers it.
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229 && !composing.current) {
                  e.preventDefault(); send();
                }
              }} />
            <button className="mb-primary" type="submit" aria-label={isMain && revising ? "提交修改" : "发送"}
              title={isMain && revising ? "提交修改 · Enter" : "发送 · Enter（Shift + Enter 换行）"}
              disabled={!text.trim() || locked || !!(revising && isMain && flying[revising.taskId])}>{isMain && revising ? "提交修改" : "发送"}</button>
            {reply && <div className="reply-strip" role="note">
              <div><b>正在回复 {reply.author}{reply.fileRevision?" · 第 "+reply.fileRevision+" 版":""}</b><span><QuotePreview {...reply} /></span></div>
              <button type="button" title="取消引用" aria-label="取消引用" disabled={locked}
                onClick={() => { saveReply(inputKey, null); focusEnd(); }}><Icon name="close" /></button>
            </div>}
          </form>
        </>}
      </div>
    </main>
    <aside className="mb-rail" ref={railBox} aria-label={railLabel}>
      {!phone && <>
        <div className="rail-splitter" role="separator" aria-label="调整详情栏宽度" aria-orientation="vertical"
          tabIndex={0} aria-valuemin={288} aria-valuenow={railWidth ?? railBox.current?.offsetWidth ?? 288}
          onPointerDown={e => e.currentTarget.setPointerCapture(e.pointerId)}
          onPointerMove={e => {
            if (e.currentTarget.hasPointerCapture(e.pointerId) && railBox.current)
              resizeRail(railBox.current.getBoundingClientRect().right - e.clientX);
          }}
          onDoubleClick={() => setRailWidth(undefined)}
          onKeyDown={e => {
            if (e.key === "Home") setRailWidth(undefined);
            else if (e.key === "ArrowLeft" || e.key === "ArrowRight")
              resizeRail((railBox.current?.offsetWidth ?? 288) + (e.key === "ArrowLeft" ? 24 : -24));
            else return;
            e.preventDefault();
          }} />
        {rail}
      </>}
    </aside>
    {visible && <BotTasks dialogOnly go={({ chatId, turnId }) => openChat(chatId, turnId)} fold={() => undefined}
      revision={chat?.updatedAt} showList={activity} closeList={() => setActivity(false)} />}
    {visible && <UpstreamSessions target={upstream ? upTarget : undefined} close={() => setUpstream(false)}
      heading={isMain ? name + " 的主会话" : "子会话「" + (row?.title ?? "") + "」"} />}
    {viewer}
    <dialog ref={dialog} className="mb-dialog" aria-label={drawer} data-view={drawer} onCancel={close} onClose={e => { if (!e.currentTarget.open) setDrawer(undefined); }}
      onClick={event => {
        if (event.target !== event.currentTarget) return;
        const box = event.currentTarget.getBoundingClientRect();
        if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) close();
      }}>
      {drawer !== "对话工具" && <div className="mb-line mb-dialog-head">
        <h2>{drawer === "Bot 设置" ? "主 Bot 设置" : drawer}</h2>
        <button aria-label="关闭" onClick={close}><Icon name="close" /></button>
      </div>}
      {drawer === "Bot 设置" ? botSettings()
      : drawer === "会话" ? <div className="mb-session-dialog">{side}</div>
      : drawer === "详情" ? <div className="mb-rail-dialog">{rail}</div>
      : drawer === "对话工具" ? <div className="mb-list">
        <button disabled={!canAttach} onClick={() => { close(); fileInput.current?.click(); }}><Icon name="paperclip" />附加文件</button>
        <button disabled={!canUseTools || locked || !!blocked || hasFiles || hasContext} aria-pressed={!!tool?.goal}
          onClick={() => { close(); updateTool({ goal: !tool?.goal }); }}><Icon name="target" />做到完成</button>
        <button disabled={!canAttach || hasFiles} onClick={() => void attach()}><Icon name="point" />截屏说明</button>
        {mergeDemo.menu && <button disabled={!canUseTools || locked || !!blocked || hasContext || !!tool?.goal}
          onClick={() => { close(); mergeDemo.menu?.(); }}><Icon name="doc" />示范一次合表</button>}
        {chat?.context && <small>上下文已用 {chat.context.tokens.toLocaleString("zh-CN")}
          {chat.context.window ? " / "+chat.context.window.toLocaleString("zh-CN") : ""} tokens</small>}
        {!canUseTools ? <small>附件和做到完成需要连接本机 Bot 后使用。</small>
          : blocked ? <small>当前任务结束后可使用工具。</small>
          : attached.length === MAX_LOCAL_FILES ? <small>一条消息最多附加 {MAX_LOCAL_FILES} 个文件。</small>
          : hasContext || (hasFiles && !canAttach) ? <small>请先移除附件、引用或取消修改。</small>
          : hasFiles ? <small>可以继续附加 CSV、TSV、XLSX 或 JSON，合计不超过 8 MB。</small>
          : tool?.goal ? <small>做到完成仅支持文字目标。</small> : null}
      </div>
      : drawer === "任务详情" ? <>
        {task && <div className="mb-job">
          <strong>{task.goal ? "目标核验 · " + label(task.status) : task.title}</strong>
          {!task.goal && <p>{task.summary || label(task.status)}</p>}
          {task.goal && <p>{task.goal.answer || task.goal.target}</p>}
          <small>创建于 {date(task.createdAt)} · 最近更新 {date(task.updatedAt)}</small>
          {task.references.length > 0 && <details open>
            <summary>查看结果与证据</summary>
            {refs(task.references)}
          </details>}
          <SourceDetails label={`执行记录 · ${task.steps.length} 步`}>
            {task.steps.map((step, i) => <div className="mb-line" key={i}>{step.title}<small>{label(step.status)} · {date(step.updatedAt)}</small></div>)}
            {!task.steps.length && <p>暂无可核对的执行步骤。</p>}
            <small>任务编号 · {task.id}</small>
          </SourceDetails>
        </div>}
      </> : null}
      {loading && <p role="status">读取中…</p>}
      {drawerProblem && <p className="mb-error" role="alert">{drawerProblem}</p>}
    </dialog>
  </div></>;
}
