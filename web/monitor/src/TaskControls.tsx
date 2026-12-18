import { useRef, useState } from "react";
import { ActionSummary, displayArgs } from "./ChatActionCard";
import { describeAction, rawArgs } from "./action-text";
import { clock } from "./SessionNav";
import type { TaskCommandKind, TaskCommandView, TaskView } from "./task-contract";
import { NOT_PROVIDED, acceptanceView, archiveReason, taskControls, type CardModel } from "./task-control";
import { isChoiceCard, plainFallback } from "./ledger-contract";

const commandName: Record<TaskCommandKind, string> = { pause: "暂停", resume: "继续", revise: "修改" };
const archivedStatus: Record<string, string> = { DONE: "当时已完成", FAILED: "当时没做成", RUNNING: "当时在做", QUEUED: "当时在排队", PAUSED: "当时已暂停", CHECKING: "当时在验收" };
const commandState: Record<TaskCommandView["status"], string> = {
  ACCEPTED: "正在停下", APPLIED: "已生效", REJECTED: "未执行", UNKNOWN: "未确认结果", SUPERSEDED: "已被后来的修改取代",
};

// Pause / resume / revise for one task. Commands go through
// POST /tasks/:id/commands; the user still talks only to the main Bot.
export function TaskControlBar({ task, flying, last, run, revise, compact }: {
  task: TaskView; flying: TaskCommandKind | null; last?: TaskCommandView | undefined; compact?: boolean;
  run: (kind: "pause" | "resume") => void; revise: () => void;
}) {
  const c = taskControls(task, flying, last);
  // UI P2-7: a finished task has nothing to pause; only "修改" stays.
  const ended = (task.status === "DONE" || task.status === "FAILED") && !task.monitor?.watching;
  return <div className={"task-controls" + (compact ? " compact" : "")} role="group" aria-label="任务操作">
    <div className="mb-line task-buttons">
      {!ended && <button className={c.primary.kind === "resume" ? "mb-primary" : ""} disabled={!c.primary.enabled} aria-busy={!!flying || task.status === "PAUSING"}
        data-command={c.primary.kind} onClick={() => run(c.primary.kind)}>
        {(flying === c.primary.kind || task.status === "PAUSING") && <span className="spin" aria-hidden="true" />}{c.primary.label}</button>}
      <button disabled={!c.revise.enabled} data-command="revise" title="回主会话写下要怎么改" onClick={revise}>{c.revise.label}</button>
    </div>
    {c.note && <p className="task-note" data-tone={task.status === "UNKNOWN" ? "amber" : undefined} role="status">{c.note}</p>}
    {last && !compact && <small className="task-last">最近操作：{commandName[last.kind]} · {commandState[last.status]} · {clock(last.ackedAt ?? last.requestedAt)}</small>}
  </div>;
}

// Acceptance is separate from status: only a passed check of the current
// revision is "已交付". Results of older revisions are archive only.
export function AcceptanceBlock({ task }: { task: TaskView }) {
  const v = acceptanceView(task);
  return <section className="task-accept" aria-label="验收">
    <div className="mb-line"><h4>验收</h4><span className="pill" data-tone={v.tone}>{v.label}</span></div>
    {v.evidence ? <ul className="task-checks">{v.evidence.checks.map((c, i) =>
      <li key={i} data-ok={c.ok}><span aria-label={c.ok ? "通过" : "未通过"}>{c.ok ? "✓" : "✕"}</span>{c.name}{c.detail && <small>{c.detail}</small>}</li>)}
      <small>第 {v.evidence.revision} 版 · {clock(v.evidence.checkedAt)}</small></ul>
      : <small className="task-none">{task.acceptance === "NONE" ? "还没有验收证据。" : "验收证据" + NOT_PROVIDED + "。"}</small>}
    {(v.staleEvidence || task.archived?.length) ? <details className="task-archive">
      <summary>旧版本，仅归档</summary>
      {v.staleEvidence && <p>第 {v.staleEvidence.revision} 版验收：{v.staleEvidence.verdict === "PASSED" ? "通过" : "未通过"} · {clock(v.staleEvidence.checkedAt)}</p>}
      {/* R8: the summary already says "仅归档"; an old attempt's raw status reads as a word. */}
      {task.archived?.map((a, i) => <p key={i}>
        第 {a.revision} 版 · 第 {a.attempt} 次 · {archiveReason[a.reason]}{a.summary ? "：" + (archivedStatus[a.summary] ?? a.summary) : ""} · {clock(a.at)}</p>)}
    </details> : task.revision > 1 && <small className="task-none">旧版本结果{NOT_PROVIDED}。</small>}
  </section>;
}

// Retest2 P2-1: how much of its token budget a sub-Bot task has spent. When the number is the gateway's per-call
// estimate (kiro, or mid-turn before the executor's ledger catches up), it is labelled 估算, not shown as measured.
export function TokensBlock({ task }: { task: TaskView }) {
  const t = task.tokens;
  if (!t) return null;
  const n = (v: number) => v.toLocaleString("zh-CN");
  const pct = t.budget > 0 ? Math.min(100, Math.round((t.used / t.budget) * 100)) : 0;
  return <section className="task-tokens" aria-label="Token 用量">
    <div className="mb-line"><h4>Token 用量</h4>{t.estimated && <span className="task-estimate">估算</span>}</div>
    <div className="task-tokens-bar" role="img" aria-label={`已用 ${n(t.used)}，预算 ${n(t.budget)}`}>
      <span style={{ width: pct + "%" }} data-full={t.left === 0 || undefined} /></div>
    <small>已用 {n(t.used)} / 预算 {n(t.budget)}（剩 {n(t.left)}）{t.estimated ? "，为估算值" : ""}</small>
  </section>;
}

const shield = <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M12 3 4 6v5q0 6 8 10 8-4 8-10V6Z" /><path d="m9 12 2 2 4-5" /></svg>;

export function TaskConfirmCard({ model, exec, mainName, busy, error, answer, dismiss, openTask }: {
  model: CardModel; exec: string; mainName: string; busy: boolean; error?: string;
  answer: (allow: boolean, text?: string) => void; dismiss: () => void;
  /** Absent on the task page: its dock already has 打开子会话 (one way there per screen). */
  openTask?: () => void;
}) {
  const [text, setText] = useState("");
  const [writing, setWriting] = useState(false);
  const box = useRef<HTMLTextAreaElement>(null);
  if (model.kind === "ended") return <section className={"task-confirm ended" + (model.critical ? " critical" : "")} data-confirm={model.taskId} aria-label={"确认" + model.label}>
    <header className="mb-line">{shield}<strong>{model.critical ? "要你在本机决定 · " + model.critical : model.label.startsWith("你答了") ? "已回答" : "等你决定"}</strong><span className="pill" data-tone="gray">{model.label}</span></header>
    <small className="task-confirm-of">{model.receipt} · {model.title}</small>
    {model.reason && <p>{model.reason}</p>}
    <footer>{openTask && <button onClick={openTask}>打开子会话</button>}<button onClick={dismiss}>知道了</button></footer>
  </section>;
  const { task, confirmation: c, critical, expired, left } = model;
  const a = c.action;
  const question = a.kind === "question";
  // PA-21 review P0-2: a rework card ("子 Bot 说做不下去" or over budget) is a choice between its options only:
  // no free text (it would not reach anyone) and no 拒绝 (按现状结束 is that choice).
  const choiceOnly = question && isChoiceCard(a.id);
  const locked = busy || expired;
  // Design round 11 (blocked card): one plain line in view, two choices and 查看子会话; the sub-Bot's own words,
  // the failed check and the rules are folded under 看原话.
  if (choiceOnly) {
    const blocked = a.title === "子 Bot 说做不下去";
    // The line moni wrote when the card was made (or the first sentence of the sub-Bot's words, when moni could not).
    const plain = blocked ? a.plain || plainFallback(/^子 Bot 说：(.+)$/m.exec(a.detail ?? "")?.[1] ?? "")
      : (a.detail ?? "").split("\n")[0] ?? "";
    return <section className="task-confirm choice-only card-unified" data-confirm={task.id} data-mark="amber" aria-label="等你决定 · 停下了">
      <small className="card-meta"><span className="card-dot" aria-hidden="true" />等你决定 · {clock(task.updatedAt)} · {task.title}</small>
      <strong className="card-title">{blocked ? "这件做不下去，我停在这里了" : a.title}</strong>
      {plain && <p className="card-said">{plain}</p>}
      {expired ? <p>过期的确认不能再用。任务仍在等待，可以在这里告诉 {mainName}，让 {exec} 重新发起。</p>
        : <div className="mb-options card-actions">{a.options.map((o, i) =>
          <button key={i} disabled={locked} className={i === 0 ? "mb-primary" : undefined} onClick={() => answer(true, o)}>{o}</button>)}
          {openTask && <button type="button" className="text-link" onClick={openTask}>查看子会话</button>}</div>}
      {error && <p className="mb-error" role="alert">{error}</p>}
      {expired && <footer><button onClick={dismiss}>知道了</button></footer>}
      <details className="card-raw"><summary>看原话</summary>
        <p className="task-confirm-detail">{a.detail}</p>
        <small>{task.receipt} · {exec} · 有效期 {left} · 仅第 {c.revision} 版、仅一次</small>
        <small className="task-choice-note">只能二选一。要换做法，在主会话里说「修改」。</small>
      </details>
    </section>;
  }
  // Design round 11 (roleCard): one title line, the options, 查看子会话; what exactly runs, the target and how long the
  // card is valid are folded under 看原话. A question keeps its free answer as one more option, 「自己写」.
  const said = !question ? describeAction(a.tool, a.input, exec) : undefined;
  const headline = question ? a.title : c.explain?.what ?? said!.headline;
  const sub = question ? (a.detail ?? "").split("\n")[0] : c.explain?.why ?? said!.target;
  const facts = c.explain ? <dl className="task-confirm-facts" data-explained="">
      {/* Tool final audit P1-4 (design 9.1): what, why, effect, undo in plain words; the exact call is folded away. */}
      <div><dt>做什么</dt><dd><b>{c.explain.what}</b></dd></div>
      <div><dt>为什么</dt><dd>{c.explain.why}</dd></div>
      <div><dt>影响</dt><dd>{c.explain.impact}</dd></div>
      <div><dt>怎么回滚</dt><dd>{c.explain.rollback}</dd></div>
      <div><dt>有效期</dt><dd data-expired={expired}>{left} · 仅这一次</dd></div>
      {c.target && <details className="task-confirm-raw"><summary>原始参数</summary><code>{c.target}</code></details>}
    </dl> : <dl className="task-confirm-facts">
      <div><dt>{choiceOnly ? "情况" : "动作"}</dt><dd>{question ? <><b>{a.title}</b>{a.detail && <p className="task-confirm-detail">{a.detail}</p>}</>
        : critical || c.category !== "permission" ? <><code>{a.tool}</code>{a.input && <div className="mb-arguments">{displayArgs(rawArgs(a.input), a.tool)}</div>}</>
        : <ActionSummary tool={a.tool} input={a.input} who={exec} why={`为了完成「${task.title}」`} />}</dd></div>
      {/* Review P2-A: a question's "target" is the question again; only operations show one. */}
      {!question && <div><dt>目标</dt><dd>{c.target ?? <span className="task-none">{NOT_PROVIDED}</span>}</dd></div>}
      <div><dt>有效期</dt><dd data-expired={expired}>{left} · 仅第 {c.revision} 版、仅一次</dd></div>
    </dl>;
  return <section className={"task-confirm card-unified" + (critical ? " critical" : "")} data-confirm={task.id}
    aria-label={critical ? "要你在本机决定：" + critical : "等你决定：" + headline}>
    <small className="card-meta"><span className="card-dot" aria-hidden="true" />{critical ? "要你在本机决定 · " + critical : "等你决定"} · {clock(task.updatedAt)} · {task.receipt} · {task.title} · {exec}
      {expired ? <span className="pill" data-tone="gray">已过期</span> : critical && <span className="pill" data-tone="red">每次都要确认</span>}</small>
    <strong className="card-title">{headline}</strong>
    {sub && sub !== headline && <p className="card-said">{sub}</p>}
    {critical && !expired && <p className="task-critical-note">这类操作每次都要你本人确认，不会自动放行。</p>}
    {expired ? <p>过期的确认不能再用。任务仍在等待，可以在这里告诉 {mainName}，让 {exec} 重新发起。</p>
      : <div className="mb-options card-actions">
        {question ? <>
          {a.options.map((o, i) => <button key={i} disabled={locked} className={i === 0 ? "mb-primary" : undefined} data-option={o} onClick={() => answer(true, o)}>{o}</button>)}
          {/* The free answer stays: 「自己写」 opens the box on the card. */}
          <button type="button" disabled={locked} aria-expanded={writing} data-answer="write" className={a.options.length ? undefined : "mb-primary"}
            onClick={() => { setWriting(w => !w); requestAnimationFrame(() => box.current?.focus()); }}>自己写</button>
        </> : <>
          <button className={critical ? "mb-danger" : "mb-primary"} disabled={locked || !a.canAllow} data-answer="allow" onClick={() => answer(true)}>{busy ? "正在提交…" : "同意本次"}</button>
          <button disabled={locked} data-answer="deny" onClick={() => answer(false)}>拒绝</button>
        </>}
        {openTask && <button type="button" className="text-link" onClick={openTask}>查看子会话</button>}
        {/* Final review P2-8: on a question, "deny" tells the sub-Bot to decide by itself (NO_ANSWER), so it says so. */}
        {question && <button type="button" className="text-link" disabled={locked} data-answer="deny" onClick={() => answer(false)}>不回答，让它自己定</button>}
      </div>}
    {question && writing && !expired && <div className="card-write">
      <textarea ref={box} rows={2} aria-label="自己写回答" placeholder="写下你的回答…" maxLength={4000} value={text} disabled={locked} onChange={e => setText(e.target.value)} />
      <div className="mb-line card-write-actions"><button type="button" onClick={() => setWriting(false)} disabled={locked}>收起</button>
        <button className="mb-primary" disabled={locked || !text.trim()} data-answer="allow" onClick={() => answer(true, text)}>{busy ? "正在提交…" : "提交回答"}</button></div>
    </div>}
    {error && <p className="mb-error" role="alert">{error}</p>}
    {expired && <footer><button onClick={dismiss}>知道了</button></footer>}
    {!question && !a.canAllow && <small>这一步的参数不完整，没法核对，只能拒绝。</small>}
    <details className="card-raw"><summary>看原话</summary>{facts}</details>
  </section>;
}
