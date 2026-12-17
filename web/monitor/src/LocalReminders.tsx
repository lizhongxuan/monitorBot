// Line B2 (PA-15): local reminders in the main session, styled like the design's
// "监控通知 · 标题 · 摘要" lines. The text is shown as plain text and nothing here sends it on.
// 2026-12-17: each reminder sits in the chat at the time it was made (placeReminders), so it scrolls with the
// conversation and never comes back under the newest message. useLocalReminders keeps one state for all of them.
import { Component, useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import type { ReminderView } from "./reminder-contract";
import { NOTICE_TARGET_LINK, REMINDER_KIND_LABEL, REMINDER_STATE_LABEL, reminderApi, remindersToMarkShown, visibleReminders } from "./local-reminders";
import { TRIAGE_REASON } from "./RoleCards";
import { ring, ringSeen, toRing } from "./ring";
import "./local-reminders.css";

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
  openTask: (taskId: string) => void; openEvent: (eventId: string) => void; openGoal?: (goalId: string) => void;
  /** D1: a NOTICE line about a rule, collector, chat or sub-Bot opens it here. */
  openTarget?: (target: NonNullable<ReminderView["target"]>) => void;
  /** D2: an alert raised after a triage links to the standing 细查记录 (看细查记录). */
  openTriage?: () => void;
}
export type LocalReminderState = ReturnType<typeof useLocalReminders>;

/** The main session's reminders: read (and rung) in the background, marked shown once the chat is on screen. */
export function useLocalReminders(on: boolean, view: RefObject<HTMLElement | null>) {
  const [items, setItems] = useState<ReminderView[]>([]);
  const [failed, setFailed] = useState(false);
  const [readProblem, setReadProblem] = useState("");
  const sent = useRef(new Set<string>());
  // Roles review P1-8: what rang already; the first read only learns what is there (nothing old rings).
  const bell = useRef<{ rung: Set<string>; ready: boolean }>({ rung: new Set(), ready: false });
  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const next = (await reminderApi.list(signal)).items;
      const b = bell.current;
      if (!b.ready) { b.ready = true; for (const i of next) b.rung.add(i.id); }
      else ring(toRing(next, b.rung), b.rung);
      setItems(next); setFailed(false);
    }
    catch { if (!signal?.aborted) setFailed(true); }
  }, []);
  useEffect(() => {
    if (!on) return;
    const seen = () => { if (document.visibilityState === "visible") ringSeen(); };
    document.addEventListener("visibilitychange", seen);
    return () => document.removeEventListener("visibilitychange", seen);
  }, [on]);

  useEffect(() => {
    if (!on) return;
    const controller = new AbortController();
    void load(controller.signal);
    // Read in the background too: that is when a ring is needed (P1-8). Marking "shown" still waits for a visible page.
    const timer = window.setInterval(() => void load(controller.signal), POLL_MS);
    const wake = () => { if (document.visibilityState === "visible") void load(controller.signal); };
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("focus", wake);
    return () => { controller.abort(); window.clearInterval(timer); document.removeEventListener("visibilitychange", wake); window.removeEventListener("focus", wake); };
  }, [load, on]);

  const { shown, more } = visibleReminders(on ? items : []);
  // Report "shown" only after the list stayed on screen for a second in a visible,
  // focused window; a flash during loading or a collapsed window reports nothing.
  useEffect(() => {
    let timer = 0;
    const report = () => {
      const onScreen = !!view.current?.querySelector("[data-reminder]")?.getClientRects().length;
      const ids = remindersToMarkShown(onScreen ? shown : [], { visible: document.visibilityState === "visible", focused: document.hasFocus() }, sent.current);
      for (const reminderId of ids) {
        sent.current.add(reminderId);
        void reminderApi.shown(reminderId).then((next) => setItems((old) => old.map((item) => item.id === next.id ? next : item)))
          .catch(() => sent.current.delete(reminderId));
      }
    };
    const later = () => { window.clearTimeout(timer); timer = window.setTimeout(report, SHOWN_AFTER_MS); };
    later();
    document.addEventListener("visibilitychange", later);
    window.addEventListener("focus", later);
    return () => { window.clearTimeout(timer); document.removeEventListener("visibilitychange", later); window.removeEventListener("focus", later); };
  });

  const displayFailed = () => {
    for (const item of shown) if (item.state === "GENERATED") void reminderApi.showFailed(item.id, "RENDER_FAILED").catch(() => undefined);
  };
  const read = async (item: ReminderView) => {
    if (item.state === "UNKNOWN") return;
    setReadProblem("");
    try { const next = await reminderApi.read(item.id); setItems((old) => old.map((x) => x.id === next.id ? next : x)); }
    catch { setReadProblem("没能标为已读，请稍后再点一次。"); } // retest I P2: it failed silently
  };
  return { shown, more, failed, readProblem, read, displayFailed };
}

/** Some of the reminders, where they fall in the chat. status: the list's own lines (read failures, 还有 N 条), shown once. */
export function LocalReminders({ state, items, status = false, openTask, openEvent, openGoal, openTarget, openTriage }: ReminderLinks & {
  state: LocalReminderState; items: readonly ReminderView[]; status?: boolean;
}) {
  const { read } = state;
  const lines = status && (state.failed || state.readProblem || state.more > 0);
  if (!items.length && !lines) return null;
  return <section className="mb-reminders" aria-label="本机提醒">
    {status && state.failed && <p className="mb-reminder-failed" role="status">提醒暂时读取失败，稍后自动重试。</p>}
    {status && state.readProblem && <p className="mb-reminder-failed" role="alert">{state.readProblem}</p>}
    <DisplayGuard onFail={state.displayFailed} version={items.map((item) => item.id + item.state).join(",")}>
      {items.map((item) => item.goal ? <article key={item.id} data-reminder className="mb-chat-notice mb-goal-result" data-state={item.state}>
        {/* PA-21: several things handed over together report once, as a notice in the main session. */}
        <small>这次交办的结果 · {time(item.createdAt)}</small>
        <strong>{item.title}</strong>
        {item.body && <p>{item.body}</p>}
        <footer>
          {openGoal && <button className="text-link" onClick={() => { void read(item); openGoal(item.goal!.id); }}>在左侧看这组</button>}
          {item.state === "UNKNOWN" ? <span className="mb-reminder-note">送达未确认，正在核对原记录</span>
            : <button className="text-link" onClick={() => void read(item)}>标为已读</button>}
        </footer>
      </article> : item.kind === "NOTICE" && item.target ? <article key={item.id} data-reminder className="mb-reminder mb-notice-line" data-state={item.state}>
        {/* D1 一行告知: one plain line, details folded, the link to what it is about always shown. */}
        <p className="mb-notice-text"><span className="mb-reminder-kind">{REMINDER_KIND_LABEL.NOTICE}</span><strong>{item.title}</strong>
          <small>{time(item.createdAt)}</small></p>
        {(item.body || item.quiet) && <details><summary>看详情</summary>{item.body && <p>{item.body}</p>}
          {/* 定法 18: in quiet hours it is still told at once, only without sound, and not sent to 飞书 (never sent later). */}
          {item.quiet && <p>这是安静时段里来的：照样当场告诉你，只是不响，也不发到通知渠道。事后不补发。</p>}</details>}
        <footer>
          {item.target.type === "event" ? <button onClick={() => { void read(item); openEvent(item.target!.id); }}>{NOTICE_TARGET_LINK.event}</button>
            : item.target.type === "task" ? <button onClick={() => { void read(item); openTask(item.target!.id); }}>{NOTICE_TARGET_LINK.task}</button>
            : openTarget && <button onClick={() => { void read(item); openTarget(item.target!); }}>{NOTICE_TARGET_LINK[item.target.type]}</button>}
          <button onClick={() => void read(item)}>标为已读</button>
        </footer>
      </article> : <article key={item.id} data-reminder className={"mb-reminder is-" + item.kind.toLowerCase()} data-state={item.state}>
        <header>
          <span className="mb-reminder-kind">{REMINDER_KIND_LABEL[item.kind]}</span>
          <strong>{item.title}</strong>
          <small>{time(item.createdAt)} · {REMINDER_STATE_LABEL[item.state]}</small>
        </header>
        {item.body && <p>{item.body}</p>}
        <footer>
          {item.task && <button onClick={() => { void read(item); openTask(item.task!.id); }}>原任务 {item.task.receipt ?? ""}</button>}
          {item.eventId && <button onClick={() => { void read(item); openEvent(item.eventId!); }}>查看证据</button>}
          {openTriage && triaged(item) && <button onClick={() => { void read(item); openTriage(); }}>看细查记录</button>}
          {item.state === "UNKNOWN" ? <span className="mb-reminder-note">送达未确认，正在核对原记录</span>
            : <button onClick={() => void read(item)}>标为已读</button>}
        </footer>
      </article>)}
      {status && state.more > 0 && <p className="mb-reminder-more">还有 {state.more} 条未读提醒，可在“运行概览 · 通知回执”查看。</p>}
    </DisplayGuard>
  </section>;
}
