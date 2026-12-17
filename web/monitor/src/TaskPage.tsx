// Design (taskPage / taskDetail): the 任务 page. Left, the task list (the same groups as the chat page's right
// column, from the same rows and the same pending source); right, one task with everything about it on one page:
// 目标, 现在在哪一步, 谁在做, 验收, 等你决定, 改动和撤回, and at the bottom 打开子会话 and pause / resume.
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { PendingItem, PendingView } from "./pending-contract";
import { ProxyAnswers } from "./RoleCards";
import { StepList, TaskFacts, TaskGroups, TaskListHead, clock, type SessionData } from "./SessionNav";
import { batchLabel, goalBatches, hashGroup, hashTask, reportLine, rowMeta, TASK_STAGES, taskHash, taskRows, taskStage, taskStepText, type SubRow } from "./sessions";
import { taskApi } from "./task-api";
import type { TaskCommandView, TaskView } from "./task-contract";
import { AcceptanceBlock, TokensBlock } from "./TaskControls";
import { Glyph } from "./Navigation";
import { SubBotRecord } from "./SubBotRecord";

// Design (taskDetail 验收): a task that has not reached acceptance yet says so in one line.
const BEFORE_CHECK = ["QUEUED", "RUNNING", "PAUSING", "PAUSED", "NEEDS_CONFIRM", "UNKNOWN"];
export const beforeAcceptance = (t: TaskView) => t.acceptance === "NONE" && BEFORE_CHECK.includes(t.status) && t.revision <= 1 && !t.archived?.length;

const commandText: Record<TaskCommandView["kind"], string> = { pause: "你暂停了这件", resume: "你让这件继续", revise: "你改了要求" };
const commandState: Record<TaskCommandView["status"], string> = {
  ACCEPTED: "等执行端确认", APPLIED: "已生效", REJECTED: "没执行", UNKNOWN: "没确认结果", SUPERSEDED: "被后来的修改取代",
};

function Section({ title, children }: { title: string; children: ReactNode }) {
  return <section className="task-section"><h3>{title}</h3>{children}</section>;
}

/** 改动和撤回: what moni answered for the sub-Bot (with 「不对」) and the pause / resume / revise you sent. */
function Changes({ task, name, exec }: { task: TaskView; name: string; exec: string }) {
  const [items, setItems] = useState<TaskCommandView[]>([]);
  const [answers, setAnswers] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    taskApi.commands(task.id, controller.signal).then(r => setItems(r.items), () => setItems([]));
    return () => controller.abort();
  }, [task.id, task.status, task.revision]);
  return <>
    <ProxyAnswers taskId={task.id} name={name} exec={exec} revision={task.revision} count={setAnswers} />
    {items.length > 0 && <ol className="step-list task-commands">{[...items].reverse().map(c => <li key={c.id}>
      <time>{clock(c.ackedAt ?? c.requestedAt)}</time><span>{commandText[c.kind]} · {commandState[c.status]}</span></li>)}</ol>}
    {!items.length && !answers && <p className="task-muted">没有改动。</p>}
  </>;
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
  // Wide screens open the first unfinished task; on a phone the list comes first.
  // A task named in the address that is not listed (yet) is never swapped for another one: its controls would act
  // on the wrong task. Without a named task, wide screens open the first unfinished one.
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
  const report = row && reportLine(row);
  const batch = row?.goal ? goalBatches(data.rows).find(b => b.id === row.goal?.id) : undefined;
  const card = task && confirmCard(task);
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
            {/* PA-21: one of several things handed over together; the left list then shows only that hand-over, with 全部暂停. */}
            {batch && openGoal && <button type="button" className="text-link task-goal" onClick={() => openGoal(batch.id)}>{batchLabel(batch)} · {batch.title} · 在左侧看这组</button>}
          </div>
          <Section title="目标"><p>{row.request || row.brief?.split("\n")[0]?.replace(/^要做什么：/, "") || row.title}</p></Section>
          <Section title="现在在哪一步">
            {/* Design (taskDetail): a running task shows how far along it is, as a bar over the five stages. */}
            {row.status === "RUNNING" && <progress className="job-progress" aria-label="进度" max={TASK_STAGES.length - 1} value={taskStage(row).at} />}
            <p className="task-now">{taskStepText(row)}</p>
            {!!row.steps?.length && <details className="task-steps"><summary>看全部 {row.stepCount ?? row.steps.length} 步</summary><StepList steps={row.steps} /></details>}
            {task && <TokensBlock task={task} />}
          </Section>
          <Section title="谁在做"><p>{row.ownerKind === "sub" ? `${row.exec}（子 Bot）` : row.exec}
            {/* Design (taskDetail 谁在做): the sub-Bot's 档案与评价 opens from here too, not only from Bot 设置. */}
            {task?.owner.kind === "sub" && task.owner.botId && <button type="button" className="text-link task-record"
              onClick={() => setRecordOf({ id: task.owner.botId!, name: task.owner.name, duty: "" })}>档案与评价</button>}</p>
            {report && <div className="rail-report" data-tone={report.tone} aria-label="子 Bot 的汇报"><p>{report.text}</p>
              {!!row.report && Object.keys(row.report.artifacts).length > 0 && <ul aria-label="子 Bot 说的产物">
                {Object.entries(row.report.artifacts).map(([k, v]) => <li key={k}>{k}：<code>{v}</code></li>)}</ul>}
              <small>这是子 Bot 自己说的，完成与否以独立验收为准。</small></div>}
          </Section>
          <Section title="验收">{task && !beforeAcceptance(task) ? <AcceptanceBlock task={task} /> : <p className="task-muted">还没到验收</p>}</Section>
          <Section title="等你决定">{card || <p className="task-muted">没有要你决定的事。</p>}</Section>
          <Section title="改动和撤回">{task ? <Changes task={task} name={name} exec={row.exec} /> : <p className="task-muted">没有改动。</p>}</Section>
          <details className="task-more"><summary>更多信息</summary><TaskFacts row={row} mainName={name} /></details>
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
