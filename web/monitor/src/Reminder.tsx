import { useEffect, useRef, useState } from "react";
import { MonitorApiError } from "./api";
import { readDraft, saveDraft } from "./draft-storage";
import { asInput, parseReminder, reminderTitle, type ReminderDraft } from "./chat-intent";
import { connectionApi, type Connection } from "./connection-api";

export const isLive = (item: Connection) => item.active && (item.runningVersion ?? item.ruleVersion) === item.ruleVersion;
export function phase(item: Connection) {
  if (item.paused && item.runningVersion === item.ruleVersion) return "已暂停";
  if (isLive(item)) return "运行中";
  if ([item.ruleStatus, item.collectorStatus].includes("REJECTED")) return "已退回";
  if (item.ruleStatus !== "APPROVED") return "待审核规则";
  if (item.collectorStatus !== "APPROVED") return "待审核采集方式";
  return "待验证并启用";
}

function loadReminder(key: string) {
  try {
    const saved = JSON.parse(readDraft(key)) as ReminderDraft;
    if (!saved || typeof saved.text !== "string" || !/^demo-user-0[12]$/.test(saved.userId)) return;
    if (saved.count !== undefined && !Number.isInteger(saved.count)) return;
    if (saved.minutes !== undefined && !Number.isInteger(saved.minutes)) return;
    if (saved.error !== undefined && typeof saved.error !== "string") return;
    return saved;
  } catch { return; }
}

export function useReminders(enabled: boolean, visible: boolean, refresh: () => void, scope: string) {
  const [list, setList] = useState<Connection[]>([]);
  const [draft, setDraft] = useState<ReminderDraft | undefined>(() => enabled ? loadReminder(scope + "reminder:new") : undefined);
  const draftId = useRef(scope + "reminder:new");

  function switchDraft(id: string, continuing = false) {
    if (!enabled) return;
    if (continuing) saveDraft(draftId.current);
    draftId.current = scope + "reminder:" + id;
    if (!continuing) {
      setSelected(undefined);
      setDraft(loadReminder(draftId.current));
      setWaiting(false); setJustApproved(false); setNote(""); setError("");
    } else if (draft) saveDraft(draftId.current, JSON.stringify(draft));
  }
  function remember(value?: ReminderDraft) {
    if (!enabled) return;
    setDraft(value);
    if (!saveDraft(draftId.current, value && JSON.stringify(value))) setError("无法保存设置草稿，请保持页面开启。");
  }
  const [selected, setSelected] = useState<Connection>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [justApproved, setJustApproved] = useState(false);
  const [note, setNote] = useState("");
  const [loaded, setLoaded] = useState(false);
  const revision = useRef(0);
  const writing = useRef(false);

  function revoke(e: unknown) {
    if (e instanceof MonitorApiError && [401,403].includes(e.status)) {
      setLoaded(false);
      setList([]);
      setSelected(undefined);
      setWaiting(false);
      refresh();
    }
  }

  async function reload(target?: { kind: string; id: string; version: number }) {
    if (!enabled || writing.current) return;
    const rev = ++revision.current;
    try {
      const next = await connectionApi.list();
      if (rev !== revision.current) return;
      setList(next);
      setLoaded(true);
      setError("");
      if (target) {
        const row = next.find((r) => target.kind === "rules"
          ? r.ruleId === target.id && r.ruleVersion === target.version
          : r.collectorId === target.id && r.collectorVersion === target.version);
        select(row);
        if (!row) setError("目标版本已变化，请回到审核列表重新核对。");
      } else if (selected) {
        const latest = next.find((row) => row.ruleId === selected.ruleId);
        if (!latest || latest.ruleVersion !== selected.ruleVersion || latest.collectorVersion !== selected.collectorVersion) {
          setSelected(undefined);
          setWaiting(false);
          setError("监控版本已变更。请在待处理或持续监控中重新选择。");
        } else {
          setSelected(latest);
          if (latest.eventId) setWaiting(false);
        }
      }
    } catch (e) {
      if (rev === revision.current) {
        setLoaded(false);
        revoke(e);
        setError(e instanceof Error ? e.message : "无法读取监控。");
      }
    }
  }

  useEffect(() => {
    if (visible && enabled) void reload();
    return () => { ++revision.current; };
  }, [visible, enabled]);

  useEffect(() => {
    if (!visible || !waiting || !enabled) return;
    const timer = window.setInterval(() => void reload(), 2500);
    const stop = window.setTimeout(() => {
      window.clearInterval(timer);
      setWaiting(false);
      setNote("尚未收到告警。请检查 Worker 状态，再刷新查询。");
    }, 30000);
    return () => { window.clearInterval(timer); window.clearTimeout(stop); };
  }, [visible, waiting, selected?.ruleId, enabled]);

  function select(row?: Connection) {
    ++revision.current;
    setSelected(row);
    remember();
    setWaiting(false);
    setJustApproved(false);
    setNote("");
    setError("");
  }

  function describe(text: string) {
    const updated = parseReminder(text, draft);
    remember(updated);
    setSelected(undefined);
    setJustApproved(false);
    setWaiting(false);
    setNote("");
    if (!updated.error && asInput(updated)) void reload();
  }

  async function apply(change: () => Promise<Connection>, message = "", approve = false, simulate = false) {
    if (writing.current || !enabled || !loaded) return;
    writing.current = true;
    ++revision.current;
    setBusy(true);
    setError("");
    try {
      const result = await change();
      setList((rows) => [result, ...rows.filter((row) => row.ruleId !== result.ruleId)]);
      select(result);
      setNote(message);
      setJustApproved(approve);
      setWaiting(simulate && !result.eventId);
      refresh();
    } catch (e) {
      revoke(e);
      setError(e instanceof Error ? e.message : "操作未完成，请核对监控状态。");
    } finally {
      writing.current = false;
      setBusy(false);
    }
  }
  return { draft, remember, switchDraft, list, selected, loaded, error, busy, waiting, justApproved, note, select, describe, reload, apply,
    edit: (row: Connection) => { select(); remember({ userId: row.userId, count: row.count, minutes: row.minutes, text: row.text, recoveryNotification: !!row.recoveryNotification }); },
    advance: () => setJustApproved(false),
  };
}

type State = ReturnType<typeof useReminders>;
export function Reminder({ state, openEvent, answer, review, scope }: {
  scope: string;
  state: State; openEvent: (id: string) => void; answer: (text: string) => void; review: () => void;
}) {
  const { selected: item, draft, list, apply, select, loaded, justApproved, busy, waiting } = state;
  const [reason, setReason] = useState("");
  const [returning, setReturning] = useState(false);
  const [change, setChange] = useState<Connection>();
  const [confirm, setConfirm] = useState(false);
  const [collectorFirst, setCollectorFirst] = useState(false);
  const input = draft && asInput(draft);
  const related = input ? list.filter((r) => r.userId === input.userId) : [];
  const same = input && related.find((r) => r.count === input.count && r.minutes === input.minutes && !!r.recoveryNotification === !!input.recoveryNotification);
  const pending = busy || waiting || !loaded;
  const next = item && (item.collectorStatus !== "APPROVED" && (item.ruleStatus === "APPROVED" || collectorFirst) ? "approveCollector" : "approveRule");
  const status = item && phase(item);
  const reasonKey = scope + ":return:" + JSON.stringify([item?.ruleId, item?.ruleVersion, item?.collectorId, item?.collectorVersion, next]);
  useEffect(() => {
    const value = readDraft(reasonKey);
    setReturning(!!value); setReason(value);
  }, [reasonKey]);
  useEffect(() => { setConfirm(false); setCollectorFirst(false); setChange(undefined); }, [item?.ruleId, draft]);

  return <div className="mb-decision">
    {state.error && <p className="mb-error" role="alert">{state.error} <button onClick={() => state.reload()}>重新读取</button></p>}
    {state.note && <p role="status">{state.note}</p>}
    {draft && <>
      {draft.text && <details><summary>需求原话</summary><p>{draft.text}</p></details>}
      {draft.error ? <p role="alert" className="mb-error">{draft.error}</p> : !input ? <>
        <strong>{!draft.count ? "连续失败几次时提醒？" : "在多长时间内连续失败才提醒？"}</strong>
        <div>{(!draft.count ? ["连续 3 次", "连续 5 次"] : ["5 分钟内", "10 分钟内"]).map((choice) =>
          <button disabled={busy} key={choice} onClick={() => answer(choice)}>{choice}</button>)}</div>
      </> : <>
        <strong>{reminderTitle(input)}时，提醒管理员。</strong>
        <small>按用户和请求编号核对模拟连接记录，每 5 分钟读取一次。试跑不发送通知。</small>
        <label><input type="checkbox" checked={!!input.recoveryNotification}
          onChange={(event) => state.remember({ ...draft, recoveryNotification: event.target.checked })} disabled={pending} /> 风险恢复时通知管理员</label>
        {loaded && (same ? <>
          <p>已有相同监控 · v{same.ruleVersion} · {phase(same)}。合并只追加本次描述。</p>
          <div><button onClick={() => select(same)} disabled={busy}>查看原记录</button>
            <button className="mb-primary" disabled={busy} onClick={() => apply(() => connectionApi.trial(input, "merge", same), "已合并到原监控。")}>确认合并</button></div>
        </> : change ? <>
          <p>修改前 · {reminderTitle(change)} · v{change.ruleVersion} · 恢复通知{change.recoveryNotification ? "开启" : "关闭"}</p>
          <p>修改后 · {reminderTitle(input)}。新版本需要重新审核和验证。</p>
          <div><button className="mb-primary" disabled={busy} onClick={() => apply(() => connectionApi.trial(input, "edit", change))}>确认并试跑</button>
            <button disabled={busy} onClick={() => setChange(undefined)}>返回</button></div>
        </> : <>
          <div><button className="mb-primary" disabled={busy} onClick={() => apply(() => connectionApi.trial(input, "new"))}>{related.length ? "新建并试跑" : "确认并试跑"}</button></div>
          {related.map((row) => <div key={row.ruleId}>已有 · {reminderTitle(row)} · v{row.ruleVersion} · 恢复通知{row.recoveryNotification ? "开启" : "关闭"}
            <button disabled={busy} onClick={() => setChange(row)}>修改已有监控</button></div>)}
        </>)}
      </>}
      <button disabled={busy} onClick={() => select()}>取消</button>
    </>}
    {item && <>
      <strong>{reminderTitle(item)} · v{item.ruleVersion}</strong>
      <small>风险恢复通知{item.recoveryNotification ? "已开启" : "已关闭"}</small>
      {item.runningVersion != null && item.runningVersion !== item.ruleVersion &&
        <p>原版本 v{item.runningVersion}（{item.runningMinutes} 分钟内 {item.runningCount} 次）{item.paused ? "已暂停" : "仍在运行"}。本版尚未启用。</p>}
      {item.failure && <p className="mb-error">验证失败 · {item.failure}</p>}
      {status === "已退回" ? <p>已退回 · {item.comment || "请核对审核意见并修改条件。"}</p> :
       status === "运行中" || status === "已暂停" ? <>
        <p>{item.paused ? "监控已暂停" : "监控已启用"} · v{item.ruleVersion}</p>
        {confirm ? <div>确认{item.paused ? "恢复" : "暂停"}这条监控？
          <button className="mb-primary" disabled={pending} onClick={() => {
            setConfirm(false);
            void apply(() => connectionApi.action(item, item.paused ? "resume" : "pause"));
          }}>确认</button>
          <button onClick={() => setConfirm(false)}>取消</button></div> :
          <div>
            {item.eventId ? <button className="mb-primary" onClick={() => openEvent(item.eventId!)}>查看告警</button>
              : !item.paused && <button disabled={pending} className="mb-primary"
                  onClick={() => apply(() => connectionApi.action(item, "simulate"), "", false, true)}>
                {waiting ? "等待 Worker 完成…" : "生成示例告警"}</button>}
            <button disabled={pending} onClick={() => setConfirm(true)}>{item.paused ? "恢复监控" : "暂停监控"}</button>
            <button onClick={() => state.reload()} disabled={busy}>刷新状态</button>
          </div>}
      </> : status === "待验证并启用" ? <>
        <p>审核通过，尚未启用。验证首批数据通过后再切换运行版本。</p>
        <div><button disabled={pending} className="mb-primary" onClick={() => apply(() => connectionApi.action(item, "enable"))}>验证并启用</button></div>
      </> : justApproved ? <>
        <p>已批准一项，请继续核对剩余配置。</p>
        <div><button className="mb-primary" onClick={state.advance}>继续审核下一项</button></div>
      </> : next && <>
        <p>{next === "approveRule" ? "同一用户在窗口内连续连接失败，中途成功则重新计数。命中后提醒管理员。" : "每 5 分钟只读一次该用户的模拟连接记录，包括请求编号、时间和结果。"}</p>
        <div><button className="mb-primary" disabled={pending || returning} onClick={() => apply(() => connectionApi.action(item, next), "", true)}>
          {next === "approveRule" ? "批准规则" : "批准采集方式"}</button>
          <button disabled={pending} onClick={() => setReturning(!returning)}>{returning ? "取消退回" : "退回"}</button></div>
        {returning && <div><input aria-label="退回原因" placeholder="请填写退回原因" value={reason} maxLength={1000} onChange={(event) => { setReason(event.target.value); saveDraft(reasonKey, event.target.value); }} />
          <button disabled={pending || !reason.trim()} onClick={() => apply(async () => { const result = await connectionApi.action(item, next === "approveRule" ? "rejectRule" : "rejectCollector", reason.trim()); saveDraft(reasonKey); return result; })}>确认退回</button>
        </div>}
      </>}
      <div>
        <button disabled={pending} onClick={() => state.edit(item)}>修改监控</button>
        {(status === "已退回" || item.failure) && <button disabled={pending} onClick={() => apply(() => connectionApi.trial(item, "edit", item))}>重新试跑</button>}
      </div>
      <details><summary>审核详情</summary>
        <p>规则 v{item.ruleVersion} · {item.ruleStatus} · {item.ruleId}</p>
        <p>采集器 v{item.collectorVersion} · {item.collectorStatus} · {item.collectorId}</p>
        {item.ruleStatus === "DRAFT" && item.collectorStatus === "DRAFT" &&
          <button disabled={pending} onClick={() => setCollectorFirst(!collectorFirst)}>{collectorFirst ? "先审核规则" : "先审核采集方式"}</button>}
        <button onClick={review}>查看规则与采集器</button>
      </details>
    </>}
  </div>;
}
