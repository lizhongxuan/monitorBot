import { useState } from "react";
import type { ChatTask } from "./chat-contract";
import { editGoalDraft, loadGoalDraft, saveGoalDraft } from "./goal-draft";

interface StartProps {
  storageKey: string;
  message: string;
  disabled: boolean;
  cancel: () => void;
  submit: (id: string, target: string) => void;
  tasks: () => void;
}

export function GoalStart({ storageKey, message, disabled, cancel, submit, tasks }: StartProps) {
  const [draft, setDraft] = useState(() => loadGoalDraft(storageKey));
  const [stored, setStored] = useState(true);
  function update(text: string) {
    const next = editGoalDraft(draft, text);
    setDraft(next);
    setStored(saveGoalDraft(storageKey, next));
  }
  return <form className="mb-job mb-goal" onSubmit={event => {
    event.preventDefault();
    if (disabled || !draft.text.trim()) return;
    const pending = { ...draft, submitted: true };
    setStored(saveGoalDraft(storageKey, pending));
    setDraft(pending);
    submit(pending.requestId, pending.text.trim());
  }}>
    <label htmlFor="mb-goal-target">任务目标</label>
    <textarea id="mb-goal-target" placeholder="例如，核对以下三次连接记录是否满足提醒条件，并列出依据。" rows={5}
      maxLength={2000} value={draft.text} onChange={event => update(event.currentTarget.value)} disabled={disabled} />
    <div className="mb-line">
      {message.trim() && message.length <= 2000 && !draft.text
        ? <button type="button" disabled={disabled} onClick={() => update(message)}>复制输入框内容</button>
        : <span />}
      <small>{draft.text.length} / 2000</small>
    </div>
    <p>仅发送任务目标和核验指令给 OpenMausBot。请使用可分享的内容。不会附带聊天记录或项目数据，也不会创建持续监控。</p>
    {!stored && <p className="mb-error" role="alert">草稿无法保存，请留在本页完成提交。</p>}
    {draft.submitted && !disabled && <p>上次提交未确认，请先从<button type="button" onClick={tasks}>长任务</button>核对。原样重试会沿用上次请求编号。</p>}
    <div className="mb-actions">
      <button className="mb-primary" disabled={disabled || !draft.text.trim()} type="submit">
        {disabled ? "正在提交…" : draft.submitted ? "重试原请求" : "开始目标任务"}
      </button>
      <button type="button" onClick={cancel}>返回</button>
    </div>
  </form>;
}

interface DetailProps {
  task: ChatTask;
  disabled: boolean;
  label: (status: string) => string;
  change: (action: "refresh" | "stop") => void;
  resume: (chatId: string) => void;
}

export function GoalTask({ task, disabled, label, change, resume }: DetailProps) {
  const [confirming, setConfirming] = useState(false);
  const goal = task.goal;
  if (!goal) return null;
  return <div className="mb-goal">
    <p>{goal.target}</p>
    {goal.upstreamStatus === "DONE" && goal.answer
      ? <>
          <small>模型分析 · 仅供参考，实际告警以监控规则和采集证据为准。</small>
          <div className="mb-result">{goal.answer}</div>
        </>
      : <p>{task.summary}</p>}
    {task.status === "STOPPED" && goal.upstreamStatus === "DONE" && goal.answer &&
      <small>本地已停止，以上为 OpenMausBot 返回的结果。</small>}
    {goal.upstreamStatus === "FAILED" && goal.answer && <p className="mb-error">{goal.answer}</p>}
    <details>
      <summary>核验配置与原线程</summary>
      <small>Bot · {goal.botId}</small>
      <small>配置版本 · {goal.configVersion}</small>
      <small>发起会话 · {goal.chatId}</small>
      <small>原线程 · {goal.thread ?? "未取得线程编号"}</small>
      <small>上游状态 · {label(goal.upstreamStatus)}</small>
    </details>
    {confirming ? <div className="mb-stop">
      <strong>停止本地任务？</strong>
      <p>保留已有结果和对话。已提交的请求可能继续在 OpenMausBot 执行，持续监控不受影响。</p>
      <div className="mb-actions">
        <button type="button" disabled={disabled} onClick={() => setConfirming(false)}>返回</button>
        <button type="button" className="mb-primary" disabled={disabled}
          onClick={() => { setConfirming(false); change("stop"); }}>确认停止本地任务</button>
      </div>
    </div> : <div className="mb-actions">
      {goal.canRefresh && <button type="button" className="mb-primary" disabled={disabled}
        onClick={() => change("refresh")}>刷新结果</button>}
      <button type="button" disabled={disabled} onClick={() => resume(goal.chatId)}>返回发起对话</button>
      {goal.canStop && <button type="button" disabled={disabled} onClick={() => setConfirming(true)}>停止本地任务</button>}
    </div>}
  </div>;
}
