// Design (taskPage / taskDetail, 2026-12-17 按 Muse 重做): the 任务 page. Left, the task list (the same groups as the
// chat page's right column, from the same rows and the same pending source; each row's second line is the task's
// newest work item). Right, one task: its status, title and goal, then its work items grouped by who did them
// (moni first, then each sub-Bot), each one line of title, one line of gist, a status and a time, opened in place
// for the whole text, evidence, files and how a card was answered. The card waiting for you sits in the item that
// asks you; moni's answers (with 「不对」) and your pause / resume are items too. At the bottom 打开子会话 and the controls.
import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import type { PendingItem, PendingView } from "./pending-contract";
import { ProxyFix } from "./RoleCards";
import { TaskGroups, TaskListHead, clock, type SessionData } from "./SessionNav";
import { batchLabel, goalBatches, hashGroup, hashTask, rowMeta, taskHash, taskRows, type SubRow } from "./sessions";
import { taskApi } from "./task-api";
import type { TaskView, TaskWorkView, WorkGroup, WorkItem, WorkStatus } from "./task-contract";
import { AcceptanceBlock, TokensBlock } from "./TaskControls";
import { Glyph } from "./Navigation";
import { SubBotRecord } from "./SubBotRecord";

const ENDED = ["DONE", "FAILED", "CANCELLED"];
// A task that has not reached acceptance yet shows no 验收 block (its work items say where it is).
const BEFORE_CHECK = ["QUEUED", "RUNNING", "PAUSING", "PAUSED", "NEEDS_CONFIRM", "UNKNOWN"];
export const beforeAcceptance = (t: TaskView) => t.acceptance === "NONE" && BEFORE_CHECK.includes(t.status) && t.revision <= 1 && !t.archived?.length;
const POLL_MS = 5000;
/** A sub-Bot's steps can run long: past this many items its group shows the newest and folds the rest. */
export const WORK_SHOWN = 6;
const STATUS_TEXT: Record<WorkStatus, string> = { done: "完成", running: "进行中", failed: "失败", ask: "等你决定" };

/** The task's work items from GET /tasks/:id/work, read again when the task moves and every 5 s until it ends. */
function useWork(task: TaskView | undefined) {
  const [work, setWork] = useState<TaskWorkView>();
  const [error, setError] = useState(false);
  const [tick, setTick] = useState(0);
  const id = task?.id, live = !!task && !ENDED.includes(task.status);
  useEffect(() => {
    if (!id) return;
    const controller = new AbortController();
    const load = () => taskApi.work(id, controller.signal).then(w => { setWork(w); setError(false); }, () => { if (!controller.signal.aborted) setError(true); });
    void load();
    const timer = live ? window.setInterval(() => { if (!document.hidden) void load(); }, POLL_MS) : undefined;
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [id, task?.updatedAt, live, tick]);
  return { work: work?.taskId === id ? work : undefined, error, reload: () => setTick(n => n + 1) };
}

function Mark({ status }: { status: WorkStatus }) {
  return <span className="work-state" data-status={status} aria-hidden="true">
    {status === "done" ? <svg viewBox="0 0 24 24"><path d="m5 12 4 4L19 6" /></svg> : status === "failed" ? <svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18" /></svg> : null}
  </span>;
}

function Detail({ item, card, name, exec, reload }: { item: WorkItem; card: ReactNode; name: string; exec: string; reload: () => void }) {
  const d = item.detail ?? {};
  const answered = d.card && d.card.state !== "open";
  return <>
    {card}
    {d.text && <p className="work-text">{d.text}</p>}
    {!!d.checks?.length && <ul className="work-checks">{d.checks.map((c, i) => <li key={i} data-ok={c.ok}>
      <span>{c.ok ? "通过" : "没过"}</span> · {c.name}{c.detail && <small> · {c.detail}</small>}</li>)}</ul>}
    {!!d.files?.length && <dl className="work-files">{d.files.map(f => <div key={f.label + f.path}><dt>{f.label}</dt><dd><code>{f.path}</code></dd></div>)}</dl>}
    {(d.tool || d.target) && <small className="work-tool">{d.tool && <>工具：<code>{d.tool}</code></>}{d.target && <> · <code>{d.target}</code></>}</small>}
    {answered && d.card?.reason && <small>{d.card.reason}</small>}
    {!!d.raw?.length && <details className="work-raw"><summary>看原话</summary><ul>{d.raw.map((r, i) => <li key={i}><code>{r}</code></li>)}</ul></details>}
    {d.selfReported && <small>这是子 Bot 自己说的，做没做好以验收为准。</small>}
    {d.proxyId && <ProxyFix id={d.proxyId} question={item.line} name={name} exec={exec} saved={reload} />}
  </>;
}

const hasDetail = (i: WorkItem) => { const d = i.detail; return !!d && !!(d.text || d.checks?.length || d.files?.length || d.tool || d.target || d.raw?.length || d.proxyId || d.card?.reason); };

function Item({ item, open, toggle, card, name, exec, reload }: {
  item: WorkItem; open: boolean; toggle: () => void; card: ReactNode; name: string; exec: string; reload: () => void;
}) {
  const ask = item.status === "ask";
  const shown = ask || open;
  const can = !ask && hasDetail(item);
  const id = "work-" + item.id.replace(/[^a-zA-Z0-9-]/g, "-");
  const head = <>
    <Mark status={item.status} />
    <span className="work-text-col"><strong>{item.title}</strong>{item.line && <span className="work-line">{item.line}</span>}</span>
    <time dateTime={item.at}>{clock(item.at)}</time><span className="sr-only">，{STATUS_TEXT[item.status]}</span>
  </>;
  return <li className="work-item" data-status={item.status} data-kind={item.kind}>
    {can ? <button type="button" className="work-head" aria-expanded={open} aria-controls={id} onClick={toggle}>{head}</button>
      : <div className="work-head">{head}</div>}
    {(can || ask) && <div className="work-detail" id={id} hidden={!shown}>
      {shown && <Detail item={item} card={card} name={name} exec={exec} reload={reload} />}</div>}
  </li>;
}

function Group({ group, task, cardFor, name, open, toggle, reload, record }: {
  group: WorkGroup; task: TaskView; cardFor: (item: WorkItem) => ReactNode; name: string;
  open: Set<string>; toggle: (id: string) => void; reload: () => void; record: (botId: string, name: string) => void;
}) {
  const [all, setAll] = useState(false);
  useEffect(() => setAll(false), [task.id]);
  const sub = group.actor.kind === "sub";
  const exec = sub ? group.actor.name : name;
  // Only a sub-Bot's steps get long; moni's items are decisions you should see, so they are never folded.
  const fold = sub && !all ? Math.max(0, group.items.length - WORK_SHOWN) : 0;
  const items = group.items.slice(fold);
  const attempts = group.attempts ?? [];
  const many = attempts.length > 1;
  const serverHidden = attempts.reduce((n, a) => n + a.hidden, 0);
  const label = (sub ? "子 Bot · " : "") + group.actor.name;
  const count = group.items.length + serverHidden;
  let shownAttempt: number | undefined;
  return <section className="work-group" aria-label={label + " 做的"}>
    <h3 className="work-actor"><span className={"work-avatar" + (sub ? " sub" : "")} aria-hidden="true">
        <svg viewBox="0 0 24 24"><path d="M10 4Q11 11 18 12Q11 13 10 21Q9 13 2 12Q9 11 10 4ZM19 2v6m-3-3h6M18 16v4m-2-2h4" /></svg></span>
      <span>{label}</span><small>{count} 项</small>
      {sub && group.actor.botId && <button type="button" className="text-link work-record" onClick={() => record(group.actor.botId!, group.actor.name)}>档案与评价</button>}</h3>
    {fold > 0 && <button type="button" className="text-link work-more" onClick={() => setAll(true)}>前面还有 {fold} 项 · 展开</button>}
    {serverHidden > 0 && (all || !fold) && <small className="work-note">更早的 {serverHidden} 步没列在这里，完整记录在子会话。</small>}
    <ol className="work-list">{items.map(item => {
      // Two or more attempts: a line before each attempt's first item, with the step count the sub-session shows.
      const a = many && item.attempt !== undefined && item.attempt !== shownAttempt ? attempts.find(x => x.attempt === item.attempt) : undefined;
      if (item.attempt !== undefined) shownAttempt = item.attempt;
      return <Fragment key={item.id}>
        {a && <li className="work-attempt" aria-hidden="false">第 {a.attempt} 次执行 · {a.steps} 步</li>}
        <Item item={item} open={open.has(item.id)} toggle={() => toggle(item.id)} card={cardFor(item)} name={name} exec={exec} reload={reload} />
      </Fragment>;
    })}</ol>
  </section>;
}

/** The task's work: moni and each sub-Bot, with the waiting card placed in the item that asks you. */
function Work({ task, name, confirmCard, record }: { task: TaskView; name: string; confirmCard: (task: TaskView) => ReactNode; record: (botId: string, name: string) => void }) {
  const { work, error, reload } = useWork(task);
  const [open, setOpen] = useState<Set<string>>(new Set());
  useEffect(() => setOpen(new Set()), [task.id]);
  const card = confirmCard(task);
  // Not read yet (or unreadable): the waiting card is still answerable here.
  if (!work) return <div className="work"><p className="work-loading" role="status">{error ? "工作项暂时读不到，稍后自动重试。" : "正在读取这件任务做了什么…"}</p>
    {card && <div className="work-card">{card}</div>}</div>;
  // The one live card (the same one the main session shows) goes into the open item it belongs to, once.
  const asks = work.groups.flatMap(g => g.items).filter(i => i.status === "ask");
  const home = asks.find(i => i.detail?.card?.confirmationId && i.detail.card.confirmationId === task.confirmation?.id)
    ?? asks.find(i => i.id.startsWith("blocked:") && !!task.toolBlocked) ?? asks[0];
  const toggle = (id: string) => setOpen(s => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  return <div className="work" aria-label="这件任务做了什么">
    {card && !home && <div className="work-card">{card}</div>}
    {work.groups.map(g => <Group key={g.actor.kind + (g.actor.botId ?? "")} group={g} task={task} name={name} open={open} toggle={toggle}
      reload={reload} record={record} cardFor={i => i === home ? card : null} />)}
  </div>;
}

/** 更多信息: what is about the task as a whole and not a step (folder, version, monitor facts; token use and older results have their own blocks). */
function More({ task, row }: { task: TaskView; row: SubRow }) {
  const m = task.monitor;
  const facts: [string, ReactNode][] = [
    ...(m ? [["监控", `每 ${m.everyMinutes} 分钟检查一次`], ["最近检查", m.lastRunAt ? `${clock(m.lastRunAt)} · ${m.lastOk ? "通过" : "没过"}` : "还没检查"],
      ...(m.nextAt ? [["下次检查", clock(m.nextAt)]] : [])] as [string, string][] : []),
    ...(row.folder ? [["文件夹", <code key="f">{row.folder}</code>]] as [string, ReactNode][] : []),
    ...(task.revision > 1 ? [["需求版本", `第 ${task.revision} 版`]] as [string, string][] : []),
  ];
  if (!facts.length) return null;
  return <details className="task-more"><summary>更多信息</summary>
    {!!facts.length && <dl className="rail-facts">{facts.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>}
  </details>;
}

export function TaskPage({ data, pending, name, openSession, openItem, confirmCard, controls, phone, shown, openGoal }: {
  data: SessionData; pending?: PendingView | undefined; name: string; phone: boolean;
  /** PA-21: show only this hand-over in the chat's left list (with 全部暂停). */
  openGoal?: (goalId: string) => void;
  /** Which task is open here (the workspace then reads its last command, as for an open sub-session). */
  shown?: (taskId: string | undefined) => void;
  openSession: (row: SubRow) => void; openItem: (item: PendingItem) => void;
  /** The task's own waiting card, answerable here (the same card as in the main session). */
  confirmCard: (task: TaskView) => ReactNode;
  /** Pause / resume / revise for this task, as the sub-session had them. */
  controls: (task: TaskView) => ReactNode;
}) {
  const [q, setQ] = useState("");
  const [doneOpen, setDoneOpen] = useState(false);
  const [recordOf, setRecordOf] = useState<{ id: string; name: string; duty: string }>();
  const [picked, setPicked] = useState<string | undefined>(() => hashTask(location.hash));
  const list = useRef<HTMLDivElement>(null);
  const detail = useRef<HTMLHeadingElement>(null);
  // An old #tasks/<group> address scrolls to that group once; #tasks/t/<id> opens that task.
  useEffect(() => {
    const read = () => {
      const t = hashTask(location.hash);
      if (t) setPicked(t);
      const g = hashGroup(location.hash);
      if (g) {
        if (g === "done") setDoneOpen(true);
        requestAnimationFrame(() => list.current?.querySelector(`[data-group="${g}"]`)?.scrollIntoView({ block: "start" }));
      }
    };
    read();
    window.addEventListener("hashchange", read);
    return () => window.removeEventListener("hashchange", read);
  }, [data.loaded]);
  const rows = taskRows(data.rows);
  const groupOrder = ["ask", "run", "pause", "done"];
  const ordered = [...rows].sort((a, b) => groupOrder.indexOf(rowMeta(a).group) - groupOrder.indexOf(rowMeta(b).group));
  // A task named in the address that is not listed (yet) is never swapped for another one: its controls would act
  // on the wrong task. Without a named task, wide screens open the first unfinished one; on a phone the list comes first.
  const row = picked ? rows.find(r => r.taskId === picked)
    : phone ? undefined : ordered.find(r => rowMeta(r).group !== "done" && r.taskId) ?? ordered.find(r => r.taskId);
  const task = row?.taskId ? data.tasks.find(t => t.id === row.taskId) : undefined;
  useEffect(() => { shown?.(task?.id); }, [task?.id]);
  const pick = (r: SubRow) => {
    if (!r.taskId) { openSession(r); return; }
    setPicked(r.taskId);
    history.replaceState(null, "", taskHash(r.taskId));
    requestAnimationFrame(() => detail.current?.focus({ preventScroll: phone ? false : true }));
  };
  const back = () => { setPicked(undefined); history.replaceState(null, "", taskHash()); };
  const meta = row && rowMeta(row);
  const batch = row?.goal ? goalBatches(data.rows).find(b => b.id === row.goal?.id) : undefined;
  const aim = row && (row.request || row.brief?.split("\n")[0]?.replace(/^要做什么：/, "") || "");
  return <div className={"task-page" + (row && phone ? " picked" : "")}>
    <aside className="task-list-panel" aria-label="任务列表">
      <TaskListHead q={q} setQ={setQ} heading={<h2 className="task-title">任务</h2>} />
      <div className="task-groups" ref={list}>
        <TaskGroups rows={data.rows} pending={pending} q={q} doneOpen={doneOpen} setDoneOpen={setDoneOpen} currentTask={row?.id}
          openRow={pick} openItem={openItem} pills loaded={data.loaded} />
      </div>
    </aside>
    <article className="task-reader" aria-label="任务详情">
      {phone && row && <button className="task-back" onClick={back}>‹ 返回列表</button>}
      {row && meta ? <>
        <div className="task-detail">
          <div className="task-intro">
            <div className="mb-line task-meta"><span className="pill" data-tone={meta.tone}>{meta.label}</span>{row.receipt && <code>{row.receipt}</code>}
              <span className="task-updated">最近更新 {clock(row.updatedAt) || "—"}</span></div>
            <h1 tabIndex={-1} ref={detail}>{row.title}</h1>
            {aim && aim !== row.title && <p className="task-aim">{aim}</p>}
            {/* PA-21: one of several things handed over together; the left list then shows only that hand-over, with 全部暂停. */}
            {batch && openGoal && <button type="button" className="text-link task-goal" onClick={() => openGoal(batch.id)}>{batchLabel(batch)} · {batch.title} · 在左侧看这组</button>}
          </div>
          {task ? <Work task={task} name={name} confirmCard={confirmCard} record={(id, n) => setRecordOf({ id, name: n, duty: "" })} />
            : <div className="work"><p className="work-loading" role="status">正在读取这件任务…</p></div>}
          {/* 验收 of the current version, one block of its own (each attempt's verdict is also moni's item, folded). */}
          {task && !beforeAcceptance(task) && <div className="task-accept-block"><AcceptanceBlock task={task} /></div>}
          {task?.tokens && <div className="task-accept-block"><TokensBlock task={task} /></div>}
          {task && <More task={task} row={row} />}
        </div>
        <div className="task-dock">
          <button className="mb-primary" onClick={() => openSession(row)}><Glyph name="chat" />打开子会话</button>
          {task && controls(task)}
        </div>
        {recordOf && <SubBotRecord bot={recordOf} main={name} close={() => setRecordOf(undefined)} openSessions={() => { setRecordOf(undefined); openSession(row); }} />}
      </> : <p className="task-empty" role="status">{picked ? (data.loaded ? "正在读取这件任务…（找不到时，它可能已不在你的列表里）" : "正在读取任务…")
        : rows.length ? "选一个任务看详情" : "还没有任务"}</p>}
    </article>
  </div>;
}
