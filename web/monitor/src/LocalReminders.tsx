import type { ChatMessage } from "./chat-contract";
import { noticeBrief, type MonitorNoticeKind } from "./monitor-notice";
import { SourceDetails } from "./SourceDetails";
// Line B2 (PA-15): local reminders in the main session, styled like the design's
// "监控通知 · 标题 · 摘要" lines. The text is shown as plain text and nothing here sends it on.
// 2026-12-17: each reminder sits in the chat at the time it was made (placeReminders), so it scrolls with the
// conversation and never comes back under the newest message. useLocalReminders keeps one state for all of them.
import { Component, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import type { ReminderKind, ReminderView } from "./reminder-contract";
import { groupUpdates, NOTICE_TARGET_LINK, REMINDER_KIND_LABEL, mergeReceipt, reminderApi, remindersToMarkShown, reminderTimeline } from "./local-reminders";
import { TRIAGE_REASON } from "./RoleCards";
import { ring, toRing } from "./ring";
import { taskHash } from "./sessions";
import { taskApi } from "./task-api";

const POLL_MS = 15_000;
/** D2: the server starts a triaged verdict's reason with this (investigations.ts), and the alert's body carries the reason. */
const triaged = (item: ReminderView) => item.kind === "ALERT" && (item.body ?? "").includes(TRIAGE_REASON);
const SHOWN_AFTER_MS = 1_000;

// Retest I P2: the guard tries again when the reminders change (it said "稍后会重新显示" and never did).
class DisplayGuard extends Component<{ onFail: () => void; version: string; children: ReactNode }, { failed: boolean; version: string }> {
  state = { failed: false, version: this.props.version };
  static getDerivedStateFromError() { return { failed: true }; }
  static getDerivedStateFromProps(props: { version: string }, state: { failed: boolean; version: string }) {
    return props.version !== state.version ? { failed: false, version: props.version } : null;
  }
  componentDidCatch() { this.props.onFail(); }
  render() { return this.state.failed ? <p className="mb-reminder-failed" role="status">提醒暂时无法显示，有新提醒时会再试。</p> : this.props.children; }
}

// Retest I P2: this computer's time zone, as everywhere else.
function time(value: string) {
  return new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit" }).format(new Date(value));
}

export interface ReminderLinks {
  openFile?: (href:string,name:string)=>void;
  messageTools?: (content: string) => ReactNode;
  openTask: (taskId: string) => void; openEvent: (eventId: string) => void; openGoal?: (goalId: string) => void;
  /** D1: a NOTICE line about a rule, collector, chat or sub-Bot opens it here. */
  openTarget?: (target: NonNullable<ReminderView["target"]>) => void;
  /** D2: an alert raised after a triage links to the standing 细查记录 (看细查记录). */
  openTriage?: () => void;
}
export type LocalReminderState = ReturnType<typeof useLocalReminders>;

/** The main session's reminders: read (and rung) in the background, marked shown once the chat is on screen. */
export function useLocalReminders(on: boolean, view: RefObject<HTMLElement | null>, messages: readonly ChatMessage[] | undefined) {
  const [items, setItems] = useState<ReminderView[]>([]);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const results = useResultChoices(() => setRetry(n=>n+1));
  const [readProblem, setReadProblem] = useState("");
  const sent = useRef(new Set<string>());
  // Roles review P1-8: what rang already; the first read only learns what is there (nothing old rings).
  const bell = useRef<{ rung: Set<string>; ready: boolean }>({ rung: new Set(), ready: false });
  // Poll across sessions. Only the main transcript can display or acknowledge a reminder.
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let loading = false;
    async function load() {
      if (loading || signal.aborted) return;
      loading = true;
      try {
        const next = (await reminderApi.list(signal)).items;
        if (signal.aborted) return;
        const b = bell.current;
        if (!b.ready) { b.ready = true; for (const i of next) b.rung.add(i.id); }
        else ring(toRing(next, b.rung), b.rung);
        setItems(old => {
          const previous = new Map(old.map(item => [item.id, item]));
          return next.map(item => mergeReceipt(previous.get(item.id), item));
        });
        setFailed(false);
      } catch { if (!signal.aborted) setFailed(true); }
      finally { loading = false; }
    }
    void load();
    // Read in the background too: that is when a ring is needed (P1-8). Marking "shown" still waits for a visible page.
    const timer = window.setInterval(() => void load(), POLL_MS);
    const wake = () => { if (document.visibilityState === "visible") void load(); };
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("focus", wake);
    return () => { controller.abort(); window.clearInterval(timer); document.removeEventListener("visibilitychange", wake); window.removeEventListener("focus", wake); };
  }, [retry]);

  // File results already have a persistent message. Keep the notification bell,
  // but never draw a second, transient link to the worker conversation.
  const deliveries = on ? items.filter(item => item.deliveryId && item.state !== "READ") : [];
  const { feed, shown, more, receipts } = reminderTimeline(messages ?? [], on ? items : [], sent.current);
  // A previously displayed update can still be in the event poll. Do not
  // replace the dismissed line with a second preview of the same event.
  const hasUpdate = (eventId: string) => items.some(i => i.eventId === eventId && i.update);
  // Report "shown" only after the list stayed on screen for a second in a visible,
  // focused window; a flash during loading or a collapsed window reports nothing.
  useEffect(() => {
    if (!on) { sent.current.clear(); return; }
    let timer = 0;
    const report = () => {
      const root = view.current;
      if (!root) return;
      const bounds = root.getBoundingClientRect();
      const rendered = new Set([...root.querySelectorAll<HTMLElement>("[data-reminder]")].filter(el => {
        const rect = el.getBoundingClientRect();
        return rect.height && rect.bottom > Math.max(0, bounds.top) && rect.top < Math.min(innerHeight, bounds.bottom);
      }).map(el => el.dataset.reminder));
      const ids = remindersToMarkShown(items.filter(item => rendered.has(item.id)), { visible: document.visibilityState === "visible", focused: document.hasFocus() }, sent.current);
      for (const reminderId of ids) {
        sent.current.add(reminderId);
        void reminderApi.shown(reminderId).then((next) => setItems((old) => old.map((item) => item.id === next.id ? mergeReceipt(item, next) : item)))
          .catch(() => sent.current.delete(reminderId));
      }
    };
    const later = () => { window.clearTimeout(timer); timer = window.setTimeout(report, SHOWN_AFTER_MS); };
    later();
    const root = view.current;
    root?.addEventListener("scroll", later);
    document.addEventListener("visibilitychange", later);
    window.addEventListener("focus", later);
    return () => { window.clearTimeout(timer); root?.removeEventListener("scroll", later); document.removeEventListener("visibilitychange", later); window.removeEventListener("focus", later); };
  });

  const displayFailed = () => {
    for (const item of shown) if (item.state === "GENERATED") void reminderApi.showFailed(item.id, "RENDER_FAILED").catch(() => undefined);
  };
  const read = async (item: ReminderView) => {
    if (item.state === "UNKNOWN" || item.state === "READ") return;
    setReadProblem("");
    try { const next = await reminderApi.read(item.id); setItems((old) => old.map((x) => x.id === next.id ? mergeReceipt(x, next) : x)); }
    catch { setReadProblem("没能标为已读，请稍后再点一次。"); } // retest I P2: it failed silently
  };
  useEffect(() => {
    if (!on || !view.current || !deliveries.length) return;
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting || document.hidden) continue;
        const item = deliveries.find(i => i.deliveryId === entry.target.getAttribute("data-delivery"));
        if (item) {
          observer.unobserve(entry.target);
          void read(item);
        }
      }
    }, { root: view.current });
    view.current.querySelectorAll("[data-delivery]").forEach(el => observer.observe(el));
    return () => observer.disconnect();
  }, [on, items, view, messages]);
  return { results, feed, hasUpdate, shown, more, receipts, deliveries, failed, reload: () => setRetry(n => n + 1), readProblem, read, displayFailed };
}

// A single compact row for both in-app notifications and local reminders.
export function ActivityLine({kind, at, state, reminderId, children, className, tools, update = false, problem = false}: {
  kind: ReminderKind; at: string; state?: ReminderView["state"]; reminderId?: string | undefined; children: ReactNode; className: string; tools: ReactNode; update?: boolean; problem?: boolean;
}) {
  // Liveliness v1 (decision 1): a local check's failure looks like an alert and is called 异常.
  const tone = update && !problem ? "update" : kind === "ALERT" || problem ? "alert" : kind === "RECOVERY" ? "restored" : "info";
  return <article className={"activity-line " + className} data-kind={tone} data-reminder={reminderId} data-state={state}>
    <svg viewBox="0 0 24 24" role="img" aria-label={tone === "update" ? "GitHub 更新" : problem ? "异常" : REMINDER_KIND_LABEL[kind]}>
      {tone === "update" ? <><path d="M2 12h5m10 0h5"/><circle cx="12" cy="12" r="5"/></> :
        tone === "alert" ? <path d="M10.3 4.5a2 2 0 0 1 3.4 0l8 14a1.7 1.7 0 0 1-1.5 2.5H3.8a1.7 1.7 0 0 1-1.5-2.5zM12 9v5m0 3v.2"/> :
        <><circle cx="12" cy="12" r="9"/><path d={tone === "restored" ? "m8 12 3 3 5-6" : "M12 7v5l3 2"}/></>}
    </svg>
    <div>{children}{state === "UNKNOWN" && <small>送达未确认，正在核对原记录</small>}</div>
    <time dateTime={at} title={new Date(at).toLocaleString("zh-CN")}>{time(at)}</time>
    {tools}
  </article>;
}

/** One presentation for a notification before and after history loads. */
export function MonitorActivity({kind, at, item, eventId, eventTitle, content, links, read, update = item?.update, earlier}: {
  update?: ReminderView["update"]; earlier?: readonly ReminderView[] | undefined;
  kind: MonitorNoticeKind; at: string; item: ReminderView | undefined;
  eventId: string | undefined; eventTitle?: string | undefined; content: string;
  links: ReminderLinks; read: LocalReminderState["read"];
}) {
  const title = item?.title ?? (kind === "ALERT" && eventTitle ? eventTitle : content);
  const commit = kind === "ALERT" && !item?.problem && !(item && triaged(item)) ? update : undefined;
  const brief = commit ? commit.repository + " · " + (commit.branch ? commit.branch + " 分支" : "默认分支") + "有新提交"
    : noticeBrief(kind, title, eventTitle);
  const detail = item ? [item.title, item.body !== item.title && item.body].filter(Boolean).join("\n") : content;
  const see = () => { if (item) void read(item); };
  const triage = item && triaged(item) ? links.openTriage : undefined;
  return <ActivityLine className="mb-chat-notice" kind={kind} at={at}
    {...(item && {state:item.state,reminderId:item.id})} update={!!commit}
    tools={links.messageTools?.(commit ? brief + " " + commit.sha.slice(0, 7) : brief)}>
    <strong>{eventId ? <a href={"#desk/events/" + eventId} title={commit ? "查看这次提交变化" : "打开异常记录"} onClick={e => {
      e.preventDefault();
      see();
      links.openEvent(eventId);
    }}>{brief}</a> : brief}</strong>
    {commit && <code title={commit.sha}>{commit.sha.slice(0, 7)}</code>}
    {!!earlier?.length && <SourceDetails label={"之前 " + earlier.length + " 次更新"} openLabel="收起更新" className="commit-history">
      {earlier.map(previous => {
        const id = previous.eventId ?? (previous.target?.type === "event" ? previous.target.id : undefined);
        const hash = <code title={previous.update!.sha}>{previous.update!.sha.slice(0, 7)}</code>;
        return <div key={previous.id}>
          {id ? <a href={"#desk/events/" + id} onClick={e => {
            e.preventDefault();
            void read(previous);
            links.openEvent(id);
          }}>{hash}</a> : hash}
          <time dateTime={previous.createdAt}>{new Date(previous.createdAt).toLocaleString("zh-CN", {
            month:"numeric", day:"numeric", hour:"2-digit", minute:"2-digit"
          })}</time>
        </div>;
      })}
    </SourceDetails>}
    {/* Reading a standalone reminder removes it. Keep its details open until
        the user navigates away. Pinned history survives a read receipt. */}
    {!commit && (detail !== brief || triage) && <SourceDetails label="查看详情" openLabel="收起详情" onOpen={() => { if (eventTitle) see(); }}>
      {detail !== brief && <p>{detail}</p>}
      {triage && <button type="button" className="text-link" onClick={triage}>细查记录</button>}
    </SourceDetails>}
  </ActivityLine>;
}

/**
 * R3 P2-3 (design 验收后被改过): the result's file changed after the pass, so moni asks which one to use. The pick is
 * the owner's click (no Bot answers it); afterwards the card says what was picked and the task is done again.
 */
const RESULT_USE = ["passed", "current"] as const;
// History can arrive after the card and move it to another message. The pending
// request and its receipt belong to the task revision, independent of placement.
type ChoiceState = { busy: true } | { picked: string } | { problem: string };
function useResultChoices(refresh: () => void) {
  const [states,setStates] = useState<Record<string,ChoiceState>>({});
  const pick = async (taskId:string, choice: NonNullable<ReminderView["choice"]>, index:number) => {
    const key = taskId + ":" + choice.revision;
    const prior = states[key];
    const use = RESULT_USE[index];
    const label = choice.options[index];
    if (!use || !label || (prior && !("problem" in prior))) return;
    setStates(all=>({...all,[key]:{busy:true}}));
    try {
      await taskApi.chooseResult(taskId, { revision: choice.revision, use });
      setStates(all=>({...all,[key]:{picked:label}}));
      refresh();
    } catch (e) {
      const problem = e instanceof Error ? e.message : "没选上，稍后再试。";
      setStates(all=>({...all,[key]:{problem}}));
      refresh();
    }
  };
  return { states, pick };
}

function ResultChoice({ item, results }: { item: ReminderView; results: ReturnType<typeof useResultChoices> }) {
  const {task,choice,chosen} = item;
  if (!task) return null;
  const state = choice && results.states[task.id + ":" + choice.revision];
  const picked = chosen ?? (state && "picked" in state ? state.picked : undefined);
  if (picked) return <p className="picked" role="status">你选了：{picked}</p>;
  if (!choice) return null;
  return <div className="row tight" role="group" data-file-task={task.id} aria-label="要用哪份">
    {choice.options.slice(0, 2).map((label, i) => <button key={label} type="button" className={i ? "compact" : "mb-primary compact"} disabled={!!state && "busy" in state}
      onClick={() => void results.pick(task.id, choice, i)}>{label}</button>)}
    {state && "problem" in state && <small role="alert">{state.problem}</small>}
  </div>;
}

/** Some of the reminders, where they fall in the chat. List refresh errors share the workspace retry. */
export function LocalReminders(props: ReminderLinks & {
  state: LocalReminderState; items: readonly ReminderView[]; status?: boolean;
}) {
  const { state, items, messageTools, openFile, status = false, openTask, openEvent, openGoal, openTarget } = props;
  const { read } = state;
  // The title opens the source. No separate row of actions under a notification.
  function title(item: ReminderView) {
    const target = item.target;
    const eventId = item.eventId ?? (target?.type === "event" ? target.id : undefined);
    const taskId = item.task?.id ?? (target?.type === "task" ? target.id : undefined);
    const open = item.goal && openGoal ? () => openGoal(item.goal!.id)
      : eventId ? () => openEvent(eventId) : taskId ? () => openTask(taskId)
      : target && openTarget ? () => openTarget(target) : undefined;
    const href = eventId ? "#desk/events/" + eventId : taskId ? "#tasks/t/" + taskId : item.goal ? "#tasks/all" : "#chat/main";
    return <strong>{open ? <a href={href} title={target ? NOTICE_TARGET_LINK[target.type] : item.goal ? "查看这组任务" : "查看详情"}
      onClick={e => { e.preventDefault(); void read(item); open(); }}>{item.title}</a> : item.title}</strong>;
  }
  const tools = (item: ReminderView) => messageTools?.([item.title, item.body].filter(Boolean).join("\n"));
  const lines = status && (state.readProblem || state.more > 0);
  if (!items.length && !lines) return null;
  return <section className="mb-reminders activity-log" aria-label="本机提醒">
    {items.some(item => !item.update) && <h4>动态</h4>}
    {status && state.readProblem && <p className="mb-reminder-failed" role="alert">{state.readProblem}</p>}
    <DisplayGuard onFail={state.displayFailed} version={items.map((item) => item.id + item.state).join(",")}>
      {groupUpdates(items).map(({item, earlier}) => item.kind === "ALERT" || item.kind === "RECOVERY"
        ? <MonitorActivity key={item.id} item={item} earlier={earlier} at={item.createdAt} kind={item.kind} content={item.body}
            eventId={item.eventId ?? (item.target?.type === "event" ? item.target.id : undefined)} links={props} read={read} />
        : <ActivityLine key={item.id} reminderId={item.id} kind={item.kind} at={item.createdAt} state={item.state} tools={tools(item)} problem={!!item.problem}
        className={"mb-reminder is-" + item.kind.toLowerCase() + (item.goal ? " mb-goal-result" : "") + (item.problem ? " is-problem" : "")}>
        {item.goal && <small>这次交办的结果</small>}
        {item.problem && <small className="mb-problem">异常</small>}
        {title(item)}
        {(item.problem || item.patrol || (item.kind === "NOTICE" && item.target)) && (item.body || item.quiet)
          ? <SourceDetails label="看详情">{item.body && <p>{item.body}</p>}
            {item.quiet && <p>安静时段内仅在这里显示，未响铃或外发。</p>}</SourceDetails>
          : item.body && item.body !== item.title && <p>{item.body}</p>}
        {/* Liveliness v1: this member's own line, computed when read; the title and body above are everyone's. */}
        {item.impact && <p className="mb-impact">{item.impact}</p>}
        {/* 查看任务 opens the check's task page (its follow-up and checks); the title above still opens its sub-session. */}
        {item.problem && item.task && <a href={taskHash(item.task.id)} onClick={() => void read(item)}>查看任务</a>}
        {/* Keep the original download link available outside the chat viewer. */}
        {item.files?.map(f => <a key={f.href} className="mb-result-file" href={f.href} target="_blank" rel="noopener"
          onClick={e=>{void read(item);if(openFile&&!e.metaKey&&!e.ctrlKey&&!e.shiftKey){e.preventDefault();openFile(f.href,f.name)}}}>打开 {f.name}</a>)}
        {(item.choice || item.chosen) && item.task && <ResultChoice item={item} results={state.results} />}
      </ActivityLine>)}
      {status && state.more > 0 && <p className="mb-reminder-more">还有 {state.more} 条未读提醒，可在“系统健康 · 通知回执”查看。</p>}
    </DisplayGuard>
  </section>;
}
