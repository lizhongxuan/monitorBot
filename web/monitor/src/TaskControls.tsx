import { taskQuestionId } from "./chat-contract";
import { Glyph } from "./Navigation";
import { SourceDetails } from "./SourceDetails";
import { useRef, useState, type ReactNode } from "react";
import { Questions, displayArgs, type QuestionRows } from "./ChatActionCard";
import { describeAction, rawArgs, reviewToolLabel } from "./action-text";
import { clock } from "./SessionNav";
import type { ReviewContent, ReviewReceipt, TaskCommandKind, TaskCommandView, TaskReview, TaskView } from "./task-contract";
import { taskApi } from "./task-api";
import { NOT_PROVIDED, acceptanceView, archiveReason, taskControls, type CardModel } from "./task-control";

const archivedStatus: Record<string, string> = { DONE: "当时已完成", FAILED: "当时没做成", RUNNING: "当时在做", QUEUED: "当时在排队", PAUSED: "当时已暂停", CHECKING: "当时在验收" };
// Keep the action beside the task title and its receipt or error on a separate line.
export function taskHeaderControls({ task, flying, last, run, error }: {
  task: TaskView; flying: TaskCommandKind | null; last?: TaskCommandView | undefined; error?: ReactNode;
  run: (kind: "pause" | "resume") => void;
}) {
  const { primary, note } = taskControls(task, flying, last);
  const busy = !!flying || task.status === "PAUSING";
  return {
    button: <button className="text-link task-command" type="button" disabled={!primary.enabled} aria-busy={busy}
      data-command={primary.kind} aria-label={primary.label} onClick={() => run(primary.kind)}>
      {busy && <span className="spin" aria-hidden="true" />}{primary.label.replace(/这件$/, "")}
    </button>,
    feedback: error ? <div className="mb-error" role="alert">{error}</div> :
      note && <p className="task-note" data-tone={task.status === "UNKNOWN" ? "amber" : undefined} role="status">{note}</p>,
  };
}

// Acceptance is separate from status: only a passed check of the current
// revision is "已交付". Results of older revisions are archive only.
export function AcceptanceBlock({ task }: { task: TaskView }) {
  const v = acceptanceView(task);
  return <section className="task-accept" aria-label="验收">
    <div className="mb-line"><h4>验收</h4><span className="pill" data-tone={v.tone}>{v.label}</span></div>
    {v.evidence ? <ul className="task-checks">{v.evidence.checks.slice().sort((a, b) => Number(a.ok) - Number(b.ok)).map((c, i) =>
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

// The full scope stays available in the disclosure, including the end of a long path.
function scopePreview(value: string) {
  const chars = Array.from(value);
  return chars.length > 140 ? chars.slice(0, 72).join("") + "…（中间已省略）…" + chars.slice(-48).join("") : value;
}

/** History never mounts an answer form, even if the task is waiting on another card. */
export function ReviewRecord({ review: r, title, receipt, taskId, statusLabel, inList = false }: {
  review: TaskReview | ReviewReceipt; title: string; receipt?: string; taskId?: string; statusLabel?: string; inList?: boolean;
}) {
  const [original, setOriginal] = useState<ReviewContent>();
  const [lookup, setLookup] = useState("");
  // A lookup supplements an older receipt only inside the disclosure. It may
  // finish after the user has closed it, and must never replace the summary.
  const details = original ?? r;
  const loading = "正在核对原始记录…";
  async function showOriginal() {
    if (!taskId || !("lookup" in r && r.lookup) || original || lookup === loading) return;
    setLookup(loading);
    try {
      const result = await taskApi.review(taskId, r.id);
      if ("content" in result) { setOriginal(result.content); setLookup(""); }
      else setLookup(result.reason);
    } catch { setLookup(inList ? "暂时读不到原始记录，请关闭后再打开。" : "暂时读不到原始记录，请收起后重新展开。"); }
  }
  const denied = r.behavior === "deny";
  const issue = r.deliveryIssue;
  const status = issue ?? statusLabel ?? (r.behavior === "answer" ? "已回答" : denied ? (r.question ? "已选择不回答" : "已拒绝")
    : "taskRead" in r && r.taskRead ? "已允许本任务读取"
    : "scopeGrant" in r && r.scopeGrant ? "已同意授权" : "已允许一次");
  const when = (at: string) => new Date(at).toLocaleString("zh-CN", { hour12: false });
  const at = inList ? r.createdAt : r.decidedAt;
  const target = r.target && "scopeGrant" in r && r.scopeGrant ? scopePreview(r.target) : r.target;
  const summary = statusLabel && target ? target : r.tool ? reviewToolLabel(r.tool) : r.headline;
  // Some old receipts store a shortened duplicate of the command in the tool field.
  // Keep the field whenever its value isn't already available in the displayed request.
  const toolText = details.tool?.replace(/…（已截断）$/, "");
  const duplicateTool = inList && toolText?.startsWith("/") && (target?.includes(toolText) || r.headline.includes(toolText));
  const badge = <span className="pill" data-tone={denied || issue || r.note ? "gray" : "green"}>{status}</span>;
  const request = <>
    <strong className="card-title">{r.headline}</strong>
    {target && target !== r.headline && <p>{target}</p>}
    {r.answer && <p className="review-answer">你的回答 · {r.answer}</p>}
    {issue && !r.answer && <small>你选择了{denied ? (r.question ? "不回答" : "拒绝") : "允许一次"}。</small>}
    {r.note && <small>{r.note}</small>}
  </>;
  return <section className="review-record" data-reviewed={r.id} aria-label={status + " · " + (inList ? summary : r.headline)}>
    <div className="card-meta">
      {badge}
      <span title={title}>{title}</span>
      {at && <time dateTime={at} title={(inList ? "提出于 " : "处理于 ") + when(at)}>{clock(at)}</time>}
    </div>
    {inList ? <strong className="card-title">{summary}</strong> : request}
    <SourceDetails label="查看详情" openLabel="收起详情" scrollOnOpen={false} onOpen={showOriginal}>
      {inList && <div className="review-request">
        <div className="card-meta">{badge}<span>{title}</span></div>
        {request}
      </div>}
      <dl className="task-confirm-facts">
        {original && original.headline !== r.headline && <div><dt>原请求</dt><dd>{original.headline}</dd></div>}
        {details.target && details.target !== target && details.target !== details.headline &&
          !details.detail?.includes(details.target) && <div><dt>完整范围</dt><dd>{details.target}</dd></div>}
        {receipt && "revision" in r && <div><dt>任务</dt><dd>{receipt} · 第 {r.revision} 版</dd></div>}
        {details.tool && !duplicateTool && <div><dt>工具</dt><dd><code>{details.tool}</code></dd></div>}
        <div><dt>提出于</dt><dd>{when(r.createdAt)}</dd></div>
        <div><dt>处理于</dt><dd>{r.decidedAt ? when(r.decidedAt) : "未记录"}</dd></div>
        {lookup ? <div><dt>原记录</dt><dd role="status">{lookup}</dd></div> : details.detail &&
          <div><dt>内容</dt><dd>{details.tool && /^(?:bash|shell|execute_bash|run_command|terminal)$/i.test(details.tool)
            ? <div className="mb-arguments">{displayArgs(details.detail, details.tool)}</div> : <p>{details.detail}</p>}</dd></div>}
      </dl>
    </SourceDetails>
    {inList && r.note && <small className="review-note">{r.note}</small>}
  </section>;
}

export type CardDraft = {text?:string; rows?:QuestionRows};
export function TaskConfirmCard({ model, exec, mainName, busy, error, answer, dismiss, openTask, drafts, inList = false }: {
  inList?: boolean;
  model: CardModel; exec: string; mainName: string; busy: boolean; error?: string;
  drafts: Map<string,CardDraft>;
  answer: (allow: boolean, text?: string) => void; dismiss: () => void;
  /** Absent on the task page: its sub-Bot heading opens the session (one way there per screen). */
  openTask?: () => void;
}) {
  const [text, setText] = useState(() => model.kind === "live" ? drafts.get(model.confirmation.id)?.text ?? "" : "");
  const [writing, setWriting] = useState(!!text);
  const box = useRef<HTMLTextAreaElement>(null);
  const otherAnswer = useRef<HTMLButtonElement>(null);
  if (model.kind === "reviewed") return <ReviewRecord {...model} inList={inList} />;
  if (model.kind === "ended") return <p className="task-confirm-detail">
    「{model.title}」的确认{model.label}。{model.reason}
  </p>;
  const { task, confirmation: c, critical, expired, left } = model;
  const a = c.action;
  const question = a.kind === "question";
  const local = question && !a.questions && (!c.category || c.category === "question") &&
    a.id === taskQuestionId(task.id, c.revision, task.attempt);
  const single = question && !a.questions;
  const card = local ? a.card : single ? c.presentation : undefined;
  const note = !single && c.presentation?.context;
  const choices = question ? (a.options.length ? a.options : card?.choices ?? []) : [];
  const direct = single && !choices.length;
  const locked = busy || expired;
  const said = !question ? describeAction(a.tool, a.input, exec) : undefined;
  const check = !critical && !c.explain && said?.checkScript;
  const query = !critical && !question && !c.explain && (a.tool==="data_query" || a.tool==="remote/data_query");
  const headline = question ? card?.title ?? a.title : c.explain?.what ?? (critical ? `允许这次${critical}吗？` : said!.headline + (query && said!.target ? " · "+said!.target : ""));
  const scope = c.category === "expand_scope" && c.target ? scopePreview(c.target) : c.target;
  const sub = single && (local || card?.context) ? card?.context : question ? (a.detail ?? "").split("\n")[0] : c.explain?.why ??
    (check ? `我想核对${/生成.*(?:图片|插画|图像)/.test(task.title) ? "刚生成的图片" : "「"+task.title+"」的结果"}。脚本运行时可能读写文件。`
      : critical && scope ? scope : query ? "" : said!.target);
  const effect = question || c.taskRead ? "" : c.explain?.impact ?? (critical ? "" : said!.after);
  function actionFacts() {
    if (a.kind === "question") return <div><dt>问题</dt><dd>
      <b>{a.title}</b>
      {local && <p className="task-confirm-detail">回答会补充任务要求。涉及权限的操作仍需单独确认。</p>}
      {a.detail && <p className="task-confirm-detail">{a.detail}</p>}
    </dd></div>;
    if (c.explain) return <>
      {expired && <div><dt>影响</dt><dd>{c.explain.impact}</dd></div>}
      <div><dt>如何撤回</dt><dd>{c.explain.rollback}</dd></div>
      {c.target && <div><dt>原始参数</dt><dd><code>{c.target}</code></dd></div>}
    </>;
    // A server request uses its target as input. Keep distinct executor arguments visible.
    if (critical && c.target && a.input === c.target) {
      return scope !== c.target && <div><dt>完整范围</dt><dd>{c.target}</dd></div>;
    }
    return <>
      <div><dt>动作</dt><dd><code>{a.tool}</code>
        {a.input && <div className="mb-arguments">{displayArgs(rawArgs(a.input), a.tool)}</div>}
        {said?.facts.map(f => <p key={f}>{f}</p>)}
      </dd></div>
      {c.taskRead && <div><dt>范围</dt><dd>仅限本版任务的同一助手重复相同读取，最长 {c.taskRead.hours} 小时。
        {c.taskRead.targets.map((target, i) => <p key={i}>{target}</p>)}</dd></div>}
      {c.optionalRead && <div><dt>不想逐次确认</dt><dd>对主 Bot 说「这件事只用已有权限做」。它会跳过未授权的读取，必要的决定仍由你确认。说「恢复询问」即可撤回。</dd></div>}
      {query && effect && <div><dt>权限</dt><dd>{effect}</dd></div>}
      {!query && !c.target?.startsWith(a.tool + "：") && <div><dt>目标</dt><dd>{c.target ?? <span className="task-none">{NOT_PROVIDED}</span>}</dd></div>}
    </>;
  }
  const disclosure = <SourceDetails className="card-raw" label={question ? "看原话" : "查看详情"}
    openLabel={question ? "收起原话" : "收起详情"}>
    {inList && <div className="review-request"><small>{task.title}</small><strong>{headline}</strong></div>}
    <dl className="task-confirm-facts">
      {actionFacts()}
      <div><dt>执行者</dt><dd>{exec}</dd></div>
      <div><dt>任务</dt><dd>{task.receipt} · 第 {c.revision} 版</dd></div>
      <div><dt>{c.taskRead || c.category === "expand_scope" ? "确认期限" : "有效期"}</dt><dd data-expired={expired}>{left}</dd></div>
    </dl>
  </SourceDetails>;
  const at = c.createdAt ?? task.updatedAt;
  const origin = task.owner.kind === "sub" && task.sessionId ? "查看子会话" : "查看任务";
  return <section className={"task-confirm card-unified" + (critical ? " critical" : "")} data-confirm={task.id}
    data-question={single ? local ? "task" : "native" : undefined}
    aria-label={(local ? "提问 · " : question ? "澄清 · " : "审核 · ") + headline}>
    <small className="card-meta">
      <span className="card-dot" aria-hidden="true" />
      {inList ? <span className="pill" data-tone={expired ? "gray" : critical ? "red" : "amber"}>
        {expired ? "已过期" : question ? "待回答" : critical ? "审核 · " + critical : "待审核"}
      </span> : <>{local ? "提问" : question ? "澄清" : critical ? "审核 · " + critical : "审核"} · {clock(at)} · </>}
      {openTask && !expired
        ? <button type="button" className="review-origin" title={origin} aria-label={origin + " · " + task.title}
            onClick={openTask}>{task.title}<Glyph name="right" /></button>
        : <span>{task.title}</span>}
      {!inList && expired && <span className="pill" data-tone="gray">已过期</span>}
      {inList && <time dateTime={at} title={"提出于 " + new Date(at).toLocaleString("zh-CN")}>{clock(at)}</time>}
    </small>
    <strong className="card-title">{headline}</strong>
    {sub && sub !== headline && <p className="card-said">{sub}</p>}
    {effect && !query && !expired && <p className="card-effect">{effect}</p>}
    {note && !expired && note !== sub && note !== effect && <p className="card-purpose"><b>{mainName}</b> · {note}</p>}
    {!question && !a.canAllow && <small>这一步的参数不完整，没法核对，只能拒绝。</small>}
    {expired ? <p>过期的确认不能再用。任务仍在等待，可以在这里告诉 {mainName}，让 {exec} 重新发起。</p>
      : direct ? null : <div className={question ? "card-choices" : "review-decision"}>
        <div className="mb-options card-actions">
          {question ? a.questions ? <Questions key={a.id} questions={a.questions} locked={locked} submit={value=>answer(true,value)}
            initial={drafts.get(c.id)?.rows} onEdit={rows=>drafts.set(c.id,{rows})}/> : <>
            {choices.map((o, i) => <button key={o + i} type="button" disabled={locked}
              data-option={o} onClick={() => answer(true, o)}>{o}</button>)}
            {!writing && <button ref={otherAnswer} type="button" disabled={locked} data-answer="write" className="text-link"
              onClick={() => { setWriting(true); requestAnimationFrame(() => box.current?.focus()); }}>其他回答</button>}
          </> : <>
            <button className={critical ? "mb-danger" : "mb-primary"} disabled={locked || !a.canAllow} data-answer="allow" onClick={() => answer(true)}>{busy ? "正在提交…" : c.taskRead ? "允许本任务读取" : check ? "允许运行一次" : "同意本次"}</button>
            <button disabled={locked} data-answer="deny" onClick={() => answer(false)}>{check ? "拒绝运行" : "拒绝"}</button>
          </>}
        </div>
        {!question && disclosure}
      </div>}
    {question && (direct || writing) && !expired && <div className="card-write">
      <textarea ref={box} rows={2} aria-label={local ? "你的回答" : "自己写回答"} placeholder={card?.placeholder ?? "写下你的回答…"} maxLength={4000} value={text} disabled={locked}
        onFocus={() => { if (direct) setWriting(true); }}
        onChange={e => { setText(e.target.value); if (direct) setWriting(true); drafts.set(c.id,{text:e.target.value}); }} />
      <div className="mb-line card-write-actions">{!direct && <button type="button" onClick={() => { setWriting(false); requestAnimationFrame(() => otherAnswer.current?.focus()); }} disabled={locked}>收起</button>}
        <button className="mb-primary" disabled={locked || !text.trim()} data-answer="allow" onClick={() => answer(true, text)}>{busy ? "正在提交…" : "提交回答"}</button></div>
    </div>}
    {error && <p className="mb-error" role="alert">{error}</p>}
    {expired && <footer><button onClick={dismiss}>知道了</button></footer>}
    {question && !local && !expired ? <div className="card-secondary">
      {disclosure}
      <button type="button" className="text-link" disabled={locked} data-answer="deny" onClick={() => answer(false)}>不回答，让它自己定</button>
    </div> : (expired || question) && disclosure}
  </section>;
}
