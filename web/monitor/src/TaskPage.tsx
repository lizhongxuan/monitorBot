import { Glyph, paths } from "./Navigation";
import { MarkdownReply } from "./MarkdownReply";
import { workSources } from "./work-sources";
import { SourceDetails } from "./SourceDetails";
// Design (taskPage / taskDetail / workDetailHtml, 2026-12-17 按 Muse 重做): the 任务 page, three layers.
// 1. Left, tasks by update time. Each row shows the title, time, current work and status.
// 2. Right, one task: a head card (标题 · 目标 · 验收 · 待回复; 目标 and 验收 open on click), then its work items
//    grouped by who did them (moni first, then each sub-Bot), one line of title, one line of gist, a status and a time.
//    The card waiting for you sits under the item that asks you, answerable there.
// 3. Clicking an item opens its own layer (#tasks/t/<task>/w/<item>): what was done, the tool with its
//    masked input and output (read on demand), the acceptance evidence, files and how a card was answered. Back
//    returns to the list where it was scrolled. The sub-Bot heading opens the task’s session.
import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { PendingView } from "./pending-contract";
import { ProxyFix } from "./RoleCards";
import { TaskList, TaskListHead, clock, type SessionData } from "./SessionNav";
import { batchLabel, briefView, failedTaskIds, failedTasksAt, followLine, goalBatches, hashGroup, hashTask, hashWork, matchRow, rowMeta, taskHash, taskRows, type SubRow } from "./sessions";
import { getMemoryExposures, type MemoryExposureEntry, type MemoryExposureRecord } from "./api";
import { taskApi } from "./task-api";
import { dailyScheduleText } from "./task-contract";
import type { TaskView, TaskWorkView, WorkGroup, WorkIoPart, WorkIoView, WorkItem, WorkStatus } from "./task-contract";
import { AcceptanceBlock, ReviewRecord, TokensBlock } from "./TaskControls";
import { SubBotRecord } from "./SubBotRecord";

const ENDED = ["DONE", "FAILED", "CANCELLED"];
// A task that has not reached acceptance yet has nothing under 验收 but「还没到验收」.
const BEFORE_CHECK = ["QUEUED", "RUNNING", "PAUSING", "PAUSED", "NEEDS_CONFIRM", "UNKNOWN"];
export const beforeAcceptance = (t: TaskView) => t.acceptance === "NONE" && BEFORE_CHECK.includes(t.status) && t.revision <= 1 && !t.archived?.length;
const POLL_MS = 5000;
/** A sub-Bot's steps can run long: past this many items its group shows the newest and folds the rest. */
export const WORK_SHOWN = 6;
/** A work item's text past this many characters is folded, and the fold says how much is left. */
export const WORK_CUT = 600;
const STATUS_TEXT: Record<WorkStatus, string> = { done: "完成", running: "进行中", waiting: "等待中", failed: "失败", ask: "待回复" };
const CARD_TEXT = { open: "待回复", approved: "你同意了", rejected: "你没同意", expired: "过期没答", voided: "作废了" } as const;
const chevron = (d: string) => <svg viewBox="0 0 24 24" aria-hidden="true" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2"
  strokeLinecap="round" strokeLinejoin="round"><path d={d} /></svg>;

/** The task's work items from GET /tasks/:id/work, read again when the task moves and every 5 s until it ends. */
function useWork(task: TaskView | undefined) {
  const [work, setWork] = useState<TaskWorkView>();
  const [failedTask, setFailedTask] = useState<string>();
  const [tick, setTick] = useState(0);
  const id = task?.id, live = !!task && !ENDED.includes(task.status);
  useEffect(() => {
    if (!id) return;
    const controller = new AbortController();
    let reading = false;
    const load = async () => {
      if (reading) return;
      reading=true;
      try {
        const next = await taskApi.work(id, controller.signal);
        if (!controller.signal.aborted) { setWork(next); setFailedTask(undefined); }
      } catch {
        if (!controller.signal.aborted) setFailedTask(id);
      } finally { reading=false; }
    };
    void load();
    const timer = live ? window.setInterval(() => { if (!document.hidden) void load(); }, POLL_MS) : undefined;
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [id, task?.updatedAt, live, tick]);
  return { work: work?.taskId === id ? work : undefined, error: !!id && failedTask===id, reload: () => setTick(n => n + 1) };
}

function Mark({ status }: { status: WorkStatus }) {
  return <span className="work-state" data-status={status} aria-hidden="true">
    {status === "done" ? <svg viewBox="0 0 24 24"><path d="m5 12 4 4L19 6" /></svg> : status === "failed" ? <svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18" /></svg> : null}
  </span>;
}

const askId = (taskId: string) => "work-ask-" + taskId;

// Status-only rows stay in the timeline. Use the same test for bookmarked steps.
function hasWorkDetail(item: WorkItem) {
  const d = item.detail;
  return item.status !== "ask" && !!(d?.text?.trim() || d?.target || d?.hasCall || d?.checks?.length ||
    d?.files?.length || d?.raw?.length || d?.proxyId || (d?.card && d.card.state !== "open"));
}

function Item({ item, card, taskId, open }: { item: WorkItem; card: ReactNode; taskId: string; open: (id: string) => void }) {
  const head = <>
    <Mark status={item.status} />
    <span className="work-text-col"><strong title={item.title}>{item.title}</strong>{item.line && !(item.status === "ask" && card) && <span className="work-line" title={item.line}>{item.line}</span>}</span>
    <time dateTime={item.at}>{clock(item.at)}</time><span className="sr-only">，{STATUS_TEXT[item.status]}</span>
  </>;
  if (item.status === "ask") return <li className="work-item" data-status="ask" data-work={item.id} id={card ? askId(taskId) : undefined} tabIndex={card ? -1 : undefined}>
    <div className="work-head">{head}</div>{card && <div className="work-detail">{card}</div>}</li>;
  return <li className="work-item" data-status={item.status} data-work={item.id} data-kind={item.kind}>
    {!hasWorkDetail(item) ? <div className="work-head">{head}</div> :
    <button type="button" className="work-head" data-open={item.id} onClick={() => open(item.id)}>{head}<span className="sr-only">，看详情</span>
      <span className="work-go">{chevron("m9 5 7 7-7 7")}</span></button>}</li>;
}

function Group({ group, task, cardFor, open, record, openSession }: {
  group: WorkGroup; task: TaskView; cardFor: (item: WorkItem) => ReactNode; open: (id: string) => void; record: (botId: string, name: string) => void; openSession: () => void;
}) {
  const [all, setAll] = useState(false);
  useEffect(() => setAll(false), [task.id]);
  const sub = group.actor.kind === "sub";
  // Only a sub-Bot's steps get long; moni's items are decisions you should see, so they are never folded.
  const fold = sub && !all ? Math.max(0, group.items.length - WORK_SHOWN) : 0;
  const items = group.items.slice(fold);
  const attempts = group.attempts ?? [];
  const many = attempts.length > 1;
  const serverHidden = attempts.reduce((n, a) => n + a.hidden, 0);
  const current = sub && task.owner.kind === "sub" && group.actor.botId === task.owner.botId;
  const candidate = sub && !current && !attempts.length && group.items.every(i => i.kind === "trial");
  const trialLabel = group.items.every(i => i.status === "failed") ? "未接手" : "试跑";
  const label = (candidate ? trialLabel + " · " : sub ? "子 Bot · " : "") + group.actor.name;
  const count = group.items.length + serverHidden;
  let shownAttempt: number | undefined;
  const actor = <><span className={"work-avatar" + (sub ? " sub" : "")} aria-hidden="true">
        <svg viewBox="0 0 24 24"><path d="M10 4Q11 11 18 12Q11 13 10 21Q9 13 2 12Q9 11 10 4ZM19 2v6m-3-3h6M18 16v4m-2-2h4" /></svg></span>
      <span>{label}</span></>;
  return <section className="work-group" aria-label={label + " 做的"}>
    <h3 className={candidate ? "work-actor candidate" : "work-actor"}>{current && task.sessionId ? <button type="button" className="text-link work-session" onClick={openSession} title="查看这件任务的子会话">{actor}</button> : actor}
      {count > 0 && <small>{count} 项</small>}
      {sub && !candidate && group.actor.botId && <button type="button" className="text-link work-record" onClick={() => record(group.actor.botId!, group.actor.name)}>改进档案</button>}</h3>
    {fold > 0 && <button type="button" className="text-link work-more" onClick={() => setAll(true)}>前面还有 {fold} 项 · 展开</button>}
    {serverHidden > 0 && (all || !fold) && <small className="work-note">更早的 {serverHidden} 步没列在这里，完整记录在子会话。</small>}
    <ol className="work-list">{items.map(item => {
      // Two or more attempts: a line before each attempt's first item, with the step count the sub-session shows.
      const a = many && item.attempt !== undefined && item.attempt !== shownAttempt ? attempts.find(x => x.attempt === item.attempt) : undefined;
      if (item.attempt !== undefined) shownAttempt = item.attempt;
      return <Fragment key={item.id}>
        {a && <li className="work-attempt">第 {a.attempt} 次执行 · {a.steps} 步</li>}
        <Item item={item} card={cardFor(item)} taskId={task.id} open={open} />
      </Fragment>;
    })}
      {group.current && task.status === "RUNNING" && !task.confirmation && <li>
        <div className="work-head" role="status"><Mark status="running" /><strong>{group.current}</strong></div>
      </li>}
    </ol>
  </section>;
}

/** Where the one live card goes: the open item it belongs to (the same card the main session shows), once. */
function cardHome(work: TaskWorkView, task: TaskView) {
  const asks = work.groups.flatMap(g => g.items).filter(i => i.status === "ask");
  return asks.find(i => i.detail?.card?.confirmationId && i.detail.card.confirmationId === task.confirmation?.id)
    ?? asks.find(i => i.id.startsWith("blocked:") && !!task.toolBlocked) ?? asks[0];
}

/** Layer 2: the task's work, moni and each sub-Bot. */
function ReadFailure({ cached, reload }: {cached: boolean; reload: () => void}) {
  return <p className="work-loading" role="alert">任务记录读取失败。{cached && "当前显示上次的记录。"}
    <button className="text-link" onClick={reload}>重新读取</button></p>;
}

function Work({ task, work, error, reload, card, open, record, openSession }: {
  reload: () => void;
  task: TaskView; work: TaskWorkView | undefined; error: boolean; card: ReactNode; open: (id: string) => void; record: (botId: string, name: string) => void; openSession: () => void;
}) {
  // Not read yet (or unreadable): the waiting card is still answerable here.
  const problem=error && <ReadFailure cached={!!work} reload={reload} />;
  if (!work) return <div className="work">{problem || <p className="work-loading" role="status">正在读取这件任务做了什么…</p>}
    {card && <div className="work-card" id={askId(task.id)} tabIndex={-1}>{card}</div>}</div>;
  const home = cardHome(work, task);
  return <div className="work" aria-label="这件任务做了什么">{problem}
    {card && !home && <div className="work-card" id={askId(task.id)} tabIndex={-1}>{card}</div>}
    {work.groups.map(g => <Group key={g.actor.kind + (g.actor.botId ?? "")} group={g} task={task} open={open} record={record} openSession={openSession}
      cardFor={i => i === home ? card : null} />)}
  </div>;
}

/** Long text: the first WORK_CUT characters, the rest folded with how much it is. */
function Long({ text }: { text: string }) {
  if (text.length <= WORK_CUT) return <p className="work-text">{text}</p>;
  return <><p className="work-text">{text.slice(0, WORK_CUT)}…</p>
    <details className="work-rest"><summary>后面还有 {text.length - WORK_CUT} 字 · 展开</summary><p className="work-text">{text.slice(WORK_CUT)}</p></details></>;
}

function IoPart({ label, part }: { label: string; part: WorkIoPart | undefined }) {
  if (!part) return null;
  return <div className="work-io"><b>{label}</b><pre>{part.text || "（空）"}</pre>
    {part.cut > 0 && <small>已截断：后面还有 {part.cut} 字未显示。</small>}
    {part.clipped && <small>执行端只记下了前一部分。</small>}</div>;
}

/** A step's tool input and output, read from the sub-session's record when its layer opens. */
function StepIo({ taskId, itemId }: { taskId: string; itemId: string }) {
  const [attempt,retry]=useState(0);
  const [io, setIo] = useState<WorkIoView | "loading" | "error">("loading");
  useEffect(() => {
    const controller = new AbortController();
    setIo("loading");
    taskApi.workIo(taskId, itemId, controller.signal).then(value=>{if (!controller.signal.aborted) setIo(value);}, () => { if (!controller.signal.aborted) setIo("error"); });
    return () => controller.abort();
  }, [taskId, itemId, attempt]);
  if (io === "loading") return <small role="status">正在读取参数和返回…</small>;
  if (io === "error") return <small role="status">参数和返回暂时读不到。<button className="text-link" onClick={()=>retry(n=>n+1)}>重新读取</button></small>;
  if (!io.available) return <small>{io.reason}</small>;
  const sources = io.sources ?? workSources(io.tool, io.output);
  if (!sources.length) return <Sec title="调用记录">
    {io.tool && <code>{io.tool}</code>}
    <IoPart label="参数（密钥、令牌已打码）" part={io.input} />
    <IoPart label="返回" part={io.output} />
  </Sec>;
  return <Sec title={`搜索结果（${sources.length}）`}>
    <ul className="work-sources">{sources.map((s, i) => <li key={i}>
      <small>{s.domain}{s.date && " · " + s.date}</small>
      <a href={s.href} target="_blank" rel="noopener noreferrer">{s.title}</a>
      {s.snippet && <p>{s.snippet}</p>}
    </li>)}</ul>
  </Sec>;
}

const Sec = ({ title, children }: { title: string; children: ReactNode }) => <section className="work-sec"><h3>{title}</h3>{children}</section>;

const MEMORY_CATEGORY_LABEL: Record<string, string> = {
  fact: "事实",
  preference: "偏好",
  decision: "决定",
  inference: "推断",
};

function mergeExposureEntries(records: MemoryExposureRecord[], key: "candidates" | "injected" | "cited"): MemoryExposureEntry[] {
  const seen = new Set<string>();
  const out: MemoryExposureEntry[] = [];
  for (const record of records) {
    for (const entry of record[key] ?? []) {
      const dedupeKey = `${entry.id}:${entry.version ?? ""}:${entry.topic ?? ""}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      out.push(entry);
    }
  }
  return out;
}

function exposureEntryLabel(entry: MemoryExposureEntry): string {
  const parts: string[] = [entry.topic || entry.id];
  if (entry.category) parts.push(MEMORY_CATEGORY_LABEL[entry.category] ?? entry.category);
  if (entry.project) parts.push("项目 " + entry.project);
  if (entry.reason) parts.push(entry.reason);
  return parts.join(" · ");
}

/** OPT-10: Collapsed-by-default memory exposure audit for the current task attempt. */
function TaskMemoryExposures({ taskId }: { taskId: string }) {
  const [records, setRecords] = useState<MemoryExposureRecord[]>([]);
  useEffect(() => {
    const controller = new AbortController();
    setRecords([]);
    getMemoryExposures("task_attempt", taskId, { signal: controller.signal })
      .then(items => { if (!controller.signal.aborted) setRecords(items); })
      .catch(() => { /* Gracefully no-op when endpoint unavailable or fails */ });
    return () => controller.abort();
  }, [taskId]);
  if (!records.length) return null;
  const candidates = mergeExposureEntries(records, "candidates");
  const injected = mergeExposureEntries(records, "injected");
  const cited = mergeExposureEntries(records, "cited");
  if (!candidates.length && !injected.length && !cited.length) return null;
  return <details className="source-details work-raw">
    <summary><span>这次参考了什么</span><Glyph name="right" /></summary>
    <div className="source-body">
      <p>候选记忆 {candidates.length} 条 · 实际注入 {injected.length} 条 · 结果引用 {cited.length} 条</p>
      {candidates.length > 0 && <div>
        <b>候选记忆（{candidates.length}）</b>
        <ul>{candidates.map((e, i) => <li key={"c-" + e.id + "-" + i}>{exposureEntryLabel(e)}</li>)}</ul>
      </div>}
      {injected.length > 0 && <div>
        <b>实际注入（{injected.length}）</b>
        <ul>{injected.map((e, i) => <li key={"i-" + e.id + "-" + i}>{exposureEntryLabel(e)}</li>)}</ul>
      </div>}
      {cited.length > 0 && <div>
        <b>结果引用（{cited.length}）</b>
        <ul>{cited.map((e, i) => <li key={"r-" + e.id + "-" + i}>{exposureEntryLabel(e)}</li>)}</ul>
      </div>}
    </div>
  </details>;
}

/** Layer 3: one work item. */
function WorkDetail({ task, work, error, itemId, card, name, back, reload }: {
  task: TaskView; work: TaskWorkView | undefined; error: boolean; itemId: string; card: ReactNode; name: string; back: () => void; reload: () => void;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const group = work?.groups.find(g => g.items.some(i => i.id === itemId));
  const item = group?.items.find(i => i.id === itemId);
  useEffect(() => { heading.current?.focus({ preventScroll: true }); }, [itemId, !!item]);
  const backButton = <button type="button" className="text-link work-back" onClick={back}>{chevron("m15 5-7 7 7 7")}返回</button>;
  if (!work || !item || !group) return <div className="work-page">{backButton}
    {error ? <ReadFailure cached={false} reload={reload} /> :
      <p className="work-loading" role="status">{work ? "这一项已不在这件任务里了。" : "正在读取这一项…"}</p>}</div>;
  const d = item.detail ?? {};
  const sub = group.actor.kind === "sub";
  const exec = sub ? group.actor.name : name;
  const gist = d.target || item.line;
  const showGist = gist && !d.text?.trim().startsWith(gist.replace(/…$/, "").trim()) && gist !== item.title;
  return <div className="work-page" data-work={item.id}>
    {backButton}
    {error && <ReadFailure cached reload={reload} />}
    <h1 className="work-title" tabIndex={-1} ref={heading} aria-label={item.title + "，" + STATUS_TEXT[item.status]}>
      <Mark status={item.status} /><span>{item.title}</span>
    </h1>
    {showGist && !d.card?.review && <p className="work-gist">{gist}</p>}
    {item.attempt !== undefined && (item.attempt > 1 || d.outcome || (d.tool && !d.hasCall)) && <dl className="work-facts">
      {item.attempt > 1 && <div><dt>执行</dt><dd>第 {item.attempt} 次</dd></div>}
      {d.tool && !d.hasCall && <div><dt>工具</dt><dd><code>{d.tool}</code></dd></div>}
      {d.outcome && !gist.startsWith("结果：") && <div><dt>调用结果</dt><dd>{d.outcome}</dd></div>}
    </dl>}
    {item.status === "ask" && card && <Sec title="待回复">{card}</Sec>}
    {d.text && ((task.mainQuery || task.publicLookup) && item.kind === "result"
      ? <Sec title="查询结果"><MarkdownReply content={d.text} /></Sec>
      : <Long text={d.text} />)}
    {d.hasCall && <StepIo key={item.id} taskId={task.id} itemId={item.id} />}
    {!!d.checks?.length && <Sec title="验收依据"><ul className="work-checks">{d.checks.slice().sort((a, b) => Number(a.ok) - Number(b.ok)).map((c, i) => <li key={i} data-ok={c.ok}>
      <span>{c.ok ? "通过" : "没过"}</span> · {c.name}{c.detail && <small> · {c.detail}</small>}</li>)}</ul></Sec>}
    {!!d.files?.length && <Sec title="相关文件"><dl className="work-files">{d.files.map(f => <div key={f.label + f.path}><dt>{f.label}</dt><dd><code>{f.path}</code></dd></div>)}</dl></Sec>}
    {d.card?.review ? <ReviewRecord key={d.card.review.id} review={d.card.review} title={task.title} receipt={task.receipt} taskId={task.id} />
      : d.card && d.card.state !== "open" && <Sec title="卡的结果"><p>{CARD_TEXT[d.card.state]}{d.card.reason && " · " + d.card.reason}</p></Sec>}
    {!!d.raw?.length && <SourceDetails className="work-raw" label="看原话"><ul>{d.raw.map((r, i) => <li key={i}><code>{r}</code></li>)}</ul></SourceDetails>}
    <TaskMemoryExposures taskId={task.id} />
    {d.selfReported && <small>这是子 Bot 自己说的，做没做好以验收为准。</small>}
    {d.proxyId && <ProxyFix id={d.proxyId} question={item.line} name={name} exec={exec} saved={reload} />}
  </div>;
}

/** 更多: what is about the task as a whole and not a step (folder, version, monitor facts, token use). */
function moreFacts(task: TaskView, row: SubRow): [string, ReactNode][] {
  const m = task.monitor;
  return [
    ...(m ? [[m.dailyAt ? "定时任务" : "监控", m.dailyAt ? dailyScheduleText(m) : `每 ${m.everyMinutes} 分钟检查一次`],
      [m.dailyAt ? "上次执行" : "最近检查", m.dailyAt
        ? (m.lastRunAt ? clock(m.lastRunAt)+" · "+(m.lastOk ? "已送达" : "未成功") : "还没执行")
        : (m.lastRunAt ? `${clock(m.lastRunAt)} · ${m.lastOk ? "通过" : "没过"}` : "还没检查")],
      ...(m.nextAt ? [[m.dailyAt ? "下次执行" : "下次检查", clock(m.nextAt)]] : [])] as [string, string][] : []),
    ...(row.receipt ? [["编号", <code key="receipt">{row.receipt}</code>]] as [string, ReactNode][] : []),
    ...(row.folder ? [["文件夹", <code key="f">{row.folder}</code>]] as [string, ReactNode][] : []),
    ...(task.revision > 1 ? [["需求版本", `第 ${task.revision} 版`]] as [string, string][] : []),
  ];
}

type Info = "goal" | "accept" | "more";

export function TaskPage({ data, start, pending, name, openSession, confirmCard, controls, phone, shown, openGoal }: {
  start: () => void; data: SessionData; pending?: PendingView | undefined; name: string; phone: boolean;
  /** PA-21: show only this hand-over in the chat's left list (with 全部暂停). */
  openGoal?: (goalId: string) => void;
  /** Which task is open here (the workspace then reads its last command, as for an open sub-session). */
  shown?: (taskId: string | undefined) => void;
  openSession: (row: SubRow) => void;
  /** The task's own waiting card, answerable here (the same card as in the main session). */
  confirmCard: (task: TaskView) => ReactNode;
  controls: (task: TaskView) => { button: ReactNode; feedback: ReactNode };
}) {
  const [q, setQ] = useState("");
  const [failureWindow, setFailureWindow] = useState(() => failedTasksAt(location.hash));
  const [stage, setStage] = useState(failureWindow == null ? "" : "failed");
  const [recordOf, setRecordOf] = useState<{ id: string; name: string; duty: string }>();
  const [picked, setPicked] = useState<string | undefined>(() => hashTask(location.hash));
  const [workId, setWorkId] = useState<string | undefined>(() => hashWork(location.hash));
  const [info, setInfo] = useState<Info>();
  const list = useRef<HTMLDivElement>(null);
  const reader = useRef<HTMLDivElement>(null);
  const detail = useRef<HTMLHeadingElement>(null);
  // Where the work list was scrolled when an item was opened, and which item: back restores both.
  const left = useRef<{ top: number; item: string } | undefined>(undefined);
  // An old #tasks/<group> address scrolls to the first matching row; #tasks/t/<id>[/w/<item>] opens that task (and item).
  useEffect(() => {
    const read = () => {
      const t = hashTask(location.hash);
      if (!location.hash.startsWith("#tasks")) return;
      setPicked(t);
      setWorkId(hashWork(location.hash));
      const at = failedTasksAt(location.hash);
      setFailureWindow(at);
      if (at != null) { setStage("failed"); setQ(""); }
      else if (t || location.hash === "#tasks") { setStage(""); setQ(""); }
      const g = hashGroup(location.hash);
      if (g) {
        requestAnimationFrame(() => list.current?.querySelector(`[data-group="${g}"]`)?.scrollIntoView({ block: "start" }));
      }
    };
    read();
    window.addEventListener("hashchange", read);
    return () => window.removeEventListener("hashchange", read);
  }, [data.loaded]);
  const rows = taskRows(data.taskEntries, pending?.items);
  const failures = stage === "failed" && failureWindow != null ? failedTaskIds(data.tasks, failureWindow) : null;
  const entries = rows.filter(r => (failures ? failures.has(r.taskId!) : !stage || rowMeta(r).group === stage) && matchRow(r, q));
  const onlyFailure = failures && entries.length === 1 && !q ? entries[0]?.taskId : null;
  useEffect(() => {
    if (data.loaded && onlyFailure && failedTasksAt(location.hash) != null) setPicked(onlyFailure);
  }, [data.loaded, onlyFailure]);
  const filtering = !!(stage || q.trim());
  function filterBy(text:string, group:string) {
    setStage(group);
    if (group !== "failed") setFailureWindow(null);
    setQ(text);
    setPicked(undefined);
    setWorkId(undefined);
    if (list.current) list.current.scrollTop=0;
    if (location.hash!==taskHash()) history.replaceState(null,"",taskHash());
  }
  // A deep link must never fall through to a different task while it loads.
  const row = picked ? rows.find(r => r.taskId === picked) : phone ? undefined : entries[0];
  const task = row?.taskId ? data.tasks.find(t => t.id === row.taskId) : undefined;
  // Old bookmarks used the task route for daily monitors and registrations.
  // Resolve only a missing, explicitly linked id. Never select another row.
  const legacyId=picked && !row && data.loaded && !data.warning && hashTask(location.hash)===picked ? picked : undefined;
  const [checked,setChecked]=useState<string>();
  useEffect(()=>{
    if (!legacyId) {setChecked(undefined);return;}
    const controller=new AbortController();
    const {signal}=controller;
    void taskApi.schedules({signal}).then(async ({items})=>{
      if (signal.aborted || hashTask(location.hash)!==legacyId) return;
      if (items.some(s=>s.id===legacyId)) return location.replace("#"+paths.reviews+"/"+legacyId);
      const {monitorRequestId}=await taskApi.get(legacyId);
      if (signal.aborted || hashTask(location.hash)!==legacyId) return;
      if (monitorRequestId) location.replace("#"+paths.requests+"/"+monitorRequestId);
      else setChecked(legacyId);
    }).catch(()=>{if (!signal.aborted) setChecked(legacyId);});
    return ()=>controller.abort();
  },[legacyId]);
  // Keep the task being read stable when another task moves to the top on a poll.
  useEffect(() => {
    if (!picked && row?.taskId && data.loaded && !filtering) setPicked(row.taskId);
  }, [picked, row?.taskId, data.loaded, filtering]);
  useLayoutEffect(() => {
    if (picked && row && !phone && !hashGroup(location.hash)) {
      list.current?.querySelector("[aria-current]")?.scrollIntoView({ block: "nearest" });
    }
  }, [picked, row?.id, phone]);
  const { work, error, reload } = useWork(task);
  useEffect(() => { shown?.(task?.id); }, [task?.id]);
  useLayoutEffect(() => {
    setInfo(undefined);
    if (reader.current) reader.current.scrollTop = 0;
  }, [task?.id]);
  // Back from an item: the list where it was, focus on the item that was opened.
  useLayoutEffect(() => {
    if (workId || !left.current || !reader.current) return;
    const { top, item } = left.current;
    if (!reader.current.querySelector(".work-group")) return;
    reader.current.scrollTop = top;
    reader.current.querySelector<HTMLElement>(`[data-open="${CSS.escape(item)}"]`)?.focus({ preventScroll: true });
    left.current = undefined;
  }, [workId, work]);
  const pick = (r: SubRow) => {
    if (!r.taskId) { openSession(r); return; }
    setPicked(r.taskId); setWorkId(undefined); left.current = undefined;
    history.replaceState(null, "", taskHash(r.taskId));
    requestAnimationFrame(() => detail.current?.focus({ preventScroll: phone ? false : true }));
  };
  const showSession = () => {
    if (!row) return;
    if (row.taskId && !hashTask(location.hash)) history.replaceState(null, "", taskHash(row.taskId));
    openSession(row);
  };
  const openWork = (id: string) => {
    if (!task) return;
    left.current = { top: reader.current?.scrollTop ?? 0, item: id };
    setWorkId(id);
    history.replaceState(null, "", taskHash(task.id, id));
    if (reader.current) reader.current.scrollTop = 0;
  };
  const backToWork = () => { setWorkId(undefined); if (task) history.replaceState(null, "", taskHash(task.id)); };
  useLayoutEffect(() => {
    if (!workId || !work || !task) return;
    const item = work.groups.flatMap(g => g.items).find(i => i.id === workId);
    if (item && !hasWorkDetail(item)) {
      setWorkId(undefined);
      history.replaceState(null, "", taskHash(task.id));
    }
  }, [workId, work, task?.id]);
  const back = () => { setPicked(undefined); setWorkId(undefined); history.replaceState(null, "", taskHash()); };
  const batch = row?.goal ? goalBatches(data.taskEntries).find(b => b.id === row.goal?.id) : undefined;
  const aim = row && (row.brief ? briefView(row).line : task?.objective || row.request);
  const action = task && !task.mainQuery && task.status !== "CANCELLED" &&
    (task.monitor?.watching || !["DONE", "FAILED"].includes(task.status)) ? controls(task) : null;
  const card = task ? confirmCard(task) : null;
  const asking = !!card || !!work?.groups.some(g => g.items.some(i => i.status === "ask"));
  const facts = task && row ? moreFacts(task, row) : [];
  const toAsk = () => {
    const el = task && document.getElementById(askId(task.id));
    if (!el) return;
    const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
    el.scrollIntoView({ block: "center", behavior: still ? "auto" : "smooth" });
    el.focus({ preventScroll: true });
    el.classList.remove("flash"); void el.offsetWidth; el.classList.add("flash");
    window.setTimeout(() => el.classList.remove("flash"), 1300);
  };
  const infoLink = (key: Info, label: string) => <button type="button" className="text-link" aria-expanded={info === key} aria-controls="task-info"
    onClick={() => setInfo(i => i === key ? undefined : key)}>{label}</button>;
  if (data.loaded && !data.warning && !rows.length && !picked) return <section className="panel ux-start" aria-label="任务">
    <span className="ux-mark"><Glyph name="tasks" /></span>
    <h2>还没有任务</h2>
    <p>告诉 {name} 你想办什么。可以在这里看进度、回答问题或暂停任务。</p>
    <button type="button" className="button button-primary" onClick={start}>去对话交代任务</button>
  </section>;
  const missing = picked && data.loaded && !row && !data.warning;
  return <div className={"task-page" + ((row || missing) && phone ? " picked" : "")}>
    <aside className="task-list-panel" aria-label="任务列表">
      <TaskListHead q={q} setQ={value=>filterBy(value,stage)} heading={<>
        <h2 className="task-title">任务</h2>
        <select className="task-stage" aria-label="筛选任务阶段" value={stage} onChange={e=>filterBy(q,e.target.value)}>
          <option value="">全部阶段</option><option value="ask">待回复</option><option value="run">进行中</option>
          <option value="pause">暂停或中断</option><option value="done">已结束</option>
          {failureWindow != null && <option value="failed">近 24 小时失败</option>}
        </select>
      </>} />
      {data.warning && <p className="ux-warning" role="alert">任务列表可能不完整。<button className="text-link" onClick={data.reload}>重新读取</button></p>}
      <div className="task-groups" ref={list}>
        {data.loaded && !entries.length && filtering ? <div className="sub-empty"><p>没有符合条件的任务</p>
          <button className="text-link" onClick={()=>filterBy("","")}>清除筛选</button></div>
          : (!data.warning || entries.length>0) && <TaskList rows={entries} q={q} currentTask={row?.id} openRow={pick} loaded={data.loaded} />}
      </div>
    </aside>
    <article className="task-reader" aria-label="任务详情">
      {phone && row && !(workId && task) && <button className="task-back" onClick={back}>‹ 返回列表</button>}
      {row ? <>
        <div className="task-detail" ref={reader}>
          {task && workId ? <WorkDetail task={task} work={work} error={error} itemId={workId} card={card} name={name} back={backToWork} reload={reload} /> : <>
          <div className="task-card">
            <div className="task-headline"><h1 tabIndex={-1} ref={detail}>{row.title}</h1>
              <span className="task-links">{infoLink("goal", "目标")}{task && !task.mainQuery && !task.publicLookup && !task.monitor?.dailyAt && infoLink("accept", "验收")}
                {action?.button}
                {task && (facts.length > 0 || task.tokens) && infoLink("more", "更多")}
                {asking && <button type="button" className="text-link task-ask-link" onClick={toAsk}>待回复</button>}</span></div>
            {action?.feedback}
            {task?.follow && <p className="task-follow">{followLine(task.follow)}</p>}
            {info && <div className="task-info" id="task-info" role="region" aria-label={{ goal: "目标", accept: "验收", more: "更多" }[info]}>
              {info === "goal" && <>{aim || "（没写目标）"}
                {/* PA-21: one of several things handed over together; the left list then shows only that hand-over. */}
                {batch && openGoal && <div><button type="button" className="text-link task-goal" onClick={() => openGoal(batch.id)}>{batchLabel(batch)} · {batch.title} · 在左侧看这组</button></div>}</>}
              {info === "accept" && task && (beforeAcceptance(task) ? "还没到验收：子 Bot 做完后，moni 按简报里的验收标准逐项查。" : <div className="task-accept-block"><AcceptanceBlock task={task} /></div>)}
              {info === "more" && task && <>{task.tokens && <div className="task-accept-block"><TokensBlock task={task} /></div>}
                {facts.length > 0 && <dl className="rail-facts">{facts.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>}</>}
            </div>}
          </div>
          {task ? <Work task={task} work={work} error={error} reload={reload} card={card} open={openWork} openSession={showSession} record={(id, n) => setRecordOf({ id, name: n, duty: "" })} />
            : <div className="work"><p className="work-loading" role="status">正在读取这件任务…</p></div>}
          </>}
        </div>
        {recordOf && <SubBotRecord bot={recordOf} main={name} close={() => setRecordOf(undefined)} openSessions={() => { setRecordOf(undefined); showSession(); }} />}
      </> : legacyId && checked!==legacyId ? <p className="task-empty" role="status">正在读取…</p>
        : missing ? <div className="ux-start" role="status"><h2>列表中找不到这件任务</h2>
        <p>任务可能已移出当前列表，或链接已失效。</p>
        <button className="text-link" onClick={back}>返回任务列表</button></div>
        : <p className="task-empty" role="status">{!data.loaded ? "正在读取任务…" : data.warning ? "任务暂时无法更新" : entries.length ? "选一个任务看详情" : "调整左侧筛选条件后可查看详情"}</p>}
    </article>
  </div>;
}
