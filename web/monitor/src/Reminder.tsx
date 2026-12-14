import { useEffect, useRef, useState } from "react";
import { MonitorApiError } from "./api";
import { readDraft, saveDraft } from "./draft-storage";
import { asInput, parseReminder, reminderTitle, type ReminderDraft } from "./chat-intent";
import { connectionApi, type Connection, type SampleMode } from "./connection-api";
import { matchReview, nextReview, needsContinue, reviewKey, type ReviewTarget } from "./reminder-review";
import "./reminder-review.css";

export const isLive = (item: Connection) => item.active && (item.runningVersion ?? item.ruleVersion) === item.ruleVersion;
function reviewLabel(status: string) {
  return ({ DRAFT: "待审核", REJECTED: "已退回", APPROVED: "已批准" } as Record<string, string>)[status] ?? status;
}

export function phase(item: Connection) {
  if (item.paused && item.runningVersion === item.ruleVersion) return "已暂停";
  if (isLive(item)) return "运行中";
  if ([item.ruleStatus, item.collectorStatus].includes("REJECTED")) return "已退回";
  if (item.ruleStatus !== "APPROVED") return "待审核规则";
  if (item.collectorStatus !== "APPROVED") return "待审核采集方式";
  return item.failure ? "验证失败" : "待验证并启用";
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

export function useReminders(enabled: boolean, visible: boolean, refresh: () => void, scope: string, panel = false) {
  const [list, setList] = useState<Connection[]>([]);
  const [draft, setDraft] = useState<ReminderDraft | undefined>(() => enabled ? loadReminder(scope + "reminder:new") : undefined);
  const draftId = useRef(scope + "reminder:new");

  function switchDraft(id: string, continuing = false) {
    if (!enabled) return;
    if (continuing) saveDraft(draftId.current);
    draftId.current = scope + "reminder:" + id;
    if (!continuing) {
      if (selected) ++revision.current;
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

  async function reload(target?: ReviewTarget, afterConflict = "") {
    if (!enabled || writing.current) return;
    const rev = ++revision.current;
    try {
      const next = await connectionApi.list();
      if (rev !== revision.current) return;
      setList(next);
      setLoaded(true);
      setError(afterConflict);
      if (target) {
        const row = next.find((r) => matchReview(r, target));
        if (row) select(row);
        else {
          setSelected(undefined);
          setWaiting(false);
          setError("目标版本已变化，请回到审核列表重新核对。");
        }
      } else if (selected) {
        const latest = next.find((row) => row.ruleId === selected.ruleId);
        if (!latest || latest.ruleVersion !== selected.ruleVersion || latest.collectorVersion !== selected.collectorVersion) {
          setSelected(undefined);
          setWaiting(false);
          setError(panel ? "监控版本已变更，请重新选择连接监控。" : "监控版本已变更。请在待处理或持续监控中重新选择。");
        } else {
          setSelected(latest);
          if (latest.ruleStatus !== selected.ruleStatus || latest.collectorStatus !== selected.collectorStatus || afterConflict) {
            setJustApproved(needsContinue(latest));
          }
          if (latest.failure && latest.failure === afterConflict) setError("");
          if (latest.eventId) setWaiting(false);
        }
      } else if (panel) {
        const pinned = readDraft(scope + "focus");
        const candidate = next.find((row) => reviewKey(scope, row) === pinned)
          ?? next.find((row) => !row.active && !(row.paused && row.runningVersion === row.ruleVersion))
          ?? next[0];
        if (candidate) select(candidate);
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
    else {
      setLoaded(false);
      if (selected) setJustApproved(needsContinue(selected));
    }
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
    if (panel) saveDraft(scope + "focus", row ? reviewKey(scope, row) : "");
    remember();
    setWaiting(false);
    setJustApproved(row ? needsContinue(row) : false);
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

  async function apply(change: () => Promise<Connection>, message = "", simulate = false) {
    if (writing.current || !enabled || !loaded || !visible) return;
    writing.current = true;
    ++revision.current;
    setBusy(true);
    setError("");
    setNote("");
    try {
      const result = await change();
      setList((rows) => [result, ...rows.filter((row) => row.ruleId !== result.ruleId)]);
      select(result);
      setNote(message);
      setWaiting(simulate && !result.eventId);
      refresh();
    } catch (e) {
      const detail = e instanceof Error ? e.message : "操作未完成，请核对监控状态。";
      if (e instanceof MonitorApiError && e.status === 409) {
        // Failed checks are persisted by the server. Re-read the authoritative batch,
        // or block further writes when the pair has moved to another version.
        setLoaded(false);
        writing.current = false;
        await reload(undefined, detail);
        refresh();
      } else {
        revoke(e);
        setLoaded(false);
        setError(e instanceof MonitorApiError && [401,403].includes(e.status)
          ? "当前身份或权限已变化，已停止提交。请重新登录并核对权限。" : detail);
      }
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
type DecisionProps = {
  scope: string;
  state: State;
  openEvent?: ((id: string) => void) | undefined;
  answer?: (text: string) => void;
  review?: (() => void) | undefined;
  panel?: boolean;
};

export function Reminder(props: DecisionProps) {
  const row = props.state.selected;
  const scope = props.scope + (props.panel ? ":reviews" : ":chat");
  // Reset the input synchronously when identity, version or review stage changes.
  const key = row ? [reviewKey(scope, row), row.ruleStatus, row.collectorStatus, row.sampleRevision, row.verificationBatchId, row.failure].join(":") : scope;
  return <Decision key={key} {...props} scope={scope} />;
}

function Decision({ state, openEvent, answer, review, scope, panel }: DecisionProps) {
  const { selected: item, draft, list, apply, select, loaded, justApproved, busy, waiting } = state;
  const [change, setChange] = useState<Connection>();
  const [confirm, setConfirm] = useState(false);
  const key = item && reviewKey(scope, item);
  const [collectorFirst, setCollectorFirst] = useState(() => Boolean(key && readDraft(key + ":order") === "collector"));
  const [sample, setSample] = useState<SampleMode>(item?.sampleMode ?? "live");
  const changedSample = sample !== (item?.sampleMode ?? "live");
  const input = draft && asInput(draft);
  const related = input ? list.filter((r) => r.userId === input.userId) : [];
  const same = input && related.find((r) => r.count === input.count && r.minutes === input.minutes && !!r.recoveryNotification === !!input.recoveryNotification);
  const pending = busy || waiting || !loaded;
  const next = item && nextReview(item, collectorFirst);
  const status = item && phase(item);
  const canVerify = status === "待验证并启用" || status === "验证失败";
  const samples = item && (canVerify || status === "已暂停") && <div className="mb-sample">
    <label htmlFor={panel ? "sample-review" : "sample-chat"}>首批模拟样本</label>
    <select id={panel ? "sample-review" : "sample-chat"} value={sample} disabled={pending}
      onChange={event => setSample(event.currentTarget.value as SampleMode)}>
      <option value="live">按当前来源采集</option>
      <option value="expired">样本已过期</option>
      <option value="missing">关联键缺失</option>
    </select>
    <button disabled={pending || !changedSample} onClick={() => apply(
      () => connectionApi.sample(item, sample), "已切换模拟来源，尚未验证。")}>应用样本</button>
    {changedSample && <small>应用样本后才能验证，切换样本不会启用监控。</small>}
  </div>;
  useEffect(() => { setChange(undefined); }, [draft]);
  useEffect(() => {
    if (change && !list.some(row => reviewKey(scope, row) === reviewKey(scope, change))) setChange(undefined);
  }, [change, list, scope]);

  return <div className="mb-decision">
    {state.error && <p className="mb-error" role="alert">{state.error} <button onClick={() => state.reload()}>重新读取</button></p>}
    {state.note && <p role="status">{state.note}</p>}
    {draft && <>
      {draft.text && <details><summary>需求原话</summary><p>{draft.text}</p></details>}
      {draft.error ? <p role="alert" className="mb-error">{draft.error}</p> : !input ? <>
        <strong>{!draft.count ? "连续失败几次时提醒？" : "在多长时间内连续失败才提醒？"}</strong>
        <div>{(!draft.count ? ["连续 3 次", "连续 5 次"] : ["5 分钟内", "10 分钟内"]).map((choice) =>
          <button disabled={busy} key={choice} onClick={() => answer?.(choice)}>{choice}</button>)}</div>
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
      {item.failure && <>
        <p className="mb-error" role="alert">验证失败 · {item.failure}</p>
        {item.verificationBatchId && <small>失败批次 · {item.verificationBatchId}</small>}
        <p>{item.runningVersion == null ? "当前还没有启用的版本。" : ""}
          请核对模拟来源后重新验证。如授权或范围发生变化，请重新试跑并审核。</p>
        {samples}
      </>}
      {status === "已退回" ? <p>已退回 · {item.comment || "请核对审核意见并修改条件。"}</p> :
       status === "运行中" || status === "已暂停" ? <>
        <p>{item.paused ? "监控已暂停" : "监控已启用"} · v{item.ruleVersion}</p>
        {confirm ? <div>确认{item.paused ? "恢复" : "暂停"}这条监控？
          <button className="mb-primary" disabled={pending || changedSample} onClick={() => {
            setConfirm(false);
            void apply(() => connectionApi.action(item, item.paused ? "resume" : "pause"));
          }}>确认</button>
          <button onClick={() => setConfirm(false)}>取消</button></div> :
          <div>
            {item.eventId ? openEvent && <button className="mb-primary" onClick={() => openEvent(item.eventId!)}>查看告警</button>
              : !item.paused && <button disabled={pending} className="mb-primary"
                  onClick={() => apply(() => connectionApi.action(item, "simulate"), "", true)}>
                {waiting ? "等待 Worker 完成…" : "生成示例告警"}</button>}
            <button disabled={pending || changedSample} onClick={() => setConfirm(true)}>{item.paused ? "恢复监控" : "暂停监控"}</button>
            <button onClick={() => state.reload()} disabled={busy}>刷新状态</button>
          </div>}
      </> : canVerify ? <>
        {!item.failure && <p>审核通过，尚未启用。验证首批数据通过后再切换运行版本。</p>}
        <div><button disabled={pending || changedSample} className="mb-primary" onClick={() => apply(() => connectionApi.action(item, "enable"))}>
          {item.failure ? "重新验证并启用" : "验证并启用"}</button></div>
      </> : justApproved ? <>
        <p>{next === "approveRule" ? "采集方式已批准。下一项请核对连续失败条件和通知对象。" : "规则已批准。下一项请核对采集对象、频率和只读范围。"}</p>
        <div><button className="mb-primary" disabled={pending} onClick={event => { if (event.detail < 2) state.advance(); }}>继续审核下一项</button></div>
      </> : next && <ReviewStep key={next} reasonKey={key + ":return:" + next}
          item={item} next={next} pending={pending} apply={apply} />}
      <div>
        {!panel && <button disabled={pending} onClick={() => state.edit(item)}>修改监控</button>}
        {panel && review && <button disabled={pending} onClick={review}>在对话中查看连接监控</button>}
        {(status === "已退回" || item.failure) && <button disabled={pending} onClick={() => apply(() => connectionApi.trial(item, "edit", item))}>重新试跑</button>}
      </div>
      <details><summary>审核详情</summary>
        <p>规则 v{item.ruleVersion} · {reviewLabel(item.ruleStatus)} · {item.ruleId}</p>
        <p>采集器 v{item.collectorVersion} · {reviewLabel(item.collectorStatus)} · {item.collectorId}</p>
        {item.ruleStatus === "DRAFT" && item.collectorStatus === "DRAFT" &&
          <button disabled={pending} onClick={() => {
            setCollectorFirst(!collectorFirst);
            saveDraft(key + ":order", collectorFirst ? "" : "collector");
          }}>{collectorFirst ? "先审核规则" : "先审核采集方式"}</button>}
        {!item.failure && samples}
        {!item.failure && item.verificationBatchId && <p>验证批次 · {item.verificationBatchId}{item.verifiedAt ? " · " + new Date(item.verifiedAt).toLocaleString("zh-CN") : ""}</p>}
        {!panel && <button onClick={review}>查看规则与采集器</button>}
      </details>
    </>}
  </div>;
}

function ReviewStep({ item, next, reasonKey, pending, apply }: {
  item: Connection; next: "approveRule" | "approveCollector"; reasonKey: string; pending: boolean; apply: State["apply"];
}) {
  const [reason, setReason] = useState(() => readDraft(reasonKey));
  const [returning, setReturning] = useState(Boolean(reason));
  const [stored, setStored] = useState(true);
  const rule = next === "approveRule";
  function updateReason(value: string) {
    setReason(value);
    setStored(saveDraft(reasonKey, value));
  }
  return <>
    <p>{rule ? "这样提醒可以吗？同一用户在窗口内连续连接失败，中途成功则重新计数。命中后提醒管理员。"
      : "可以这样读取数据吗？每 5 分钟只读一次 " + item.userId + " 的模拟连接记录，包括请求编号、时间和结果。"}</p>
    <div>
      <button className="mb-primary" disabled={pending || returning} onClick={event => {
        if (event.detail < 2) void apply(() => connectionApi.action(item, next));
      }}>
        {rule ? "批准规则" : "批准采集方式"}</button>
      <button disabled={pending} onClick={() => {
        if (returning) updateReason("");
        setReturning(!returning);
      }}>{returning ? "取消退回" : "退回"}</button>
    </div>
    {returning && <div>
      <input aria-label="退回原因" disabled={pending} placeholder="请填写退回原因" value={reason} maxLength={1000}
        onChange={event => updateReason(event.currentTarget.value)} />
      {!stored && <small role="alert">浏览器无法保存原因，请在此页完成退回。</small>}
      <button disabled={pending || !reason.trim()} onClick={() => apply(async () => {
        const result = await connectionApi.action(item, rule ? "rejectRule" : "rejectCollector", reason.trim());
        saveDraft(reasonKey);
        return result;
      })}>确认退回</button>
    </div>}
  </>;
}

export function ConnectionReviewPanel({ scope, visible = true, refresh, target, openChat, openEvent }: {
  scope: string; visible?: boolean; refresh: () => void; target?: ReviewTarget | undefined;
  openChat?: (target: { kind: "rules"; id: string; version: number; name: string }) => void;
  openEvent?: (id: string) => void;
}) {
  const state = useReminders(true, visible, refresh, scope + "review-panel:", true);
  const item = state.selected;
  useEffect(() => {
    if (visible && target) void state.reload(target);
  }, [visible, target?.kind, target?.id, target?.version]);

  if (!visible || (!state.list.length && !state.error)) return null;
  return <section aria-label="连接监控审核" className="mb-review-panel">
    <header>
      <strong>连接监控</strong>
      <select aria-label="选择连接监控" value={item?.ruleId ?? ""} disabled={!state.loaded || state.busy}
        onChange={event => state.select(state.list.find(row => row.ruleId === event.currentTarget.value))}>
        {!item && <option value="">请选择监控</option>}
        {state.list.map(row => <option key={row.ruleId} value={row.ruleId}>
          {reminderTitle(row)} · v{row.ruleVersion} · {phase(row)} · 恢复通知{row.recoveryNotification ? "开启" : "关闭"}
        </option>)}
      </select>
      <button disabled={state.busy} onClick={() => state.reload()}>刷新审核状态</button>
    </header>
    {(item || state.error) && <Reminder panel state={state} scope={scope} openEvent={openEvent}
      review={openChat && item ? () => openChat({ kind: "rules", id: item.ruleId, version: item.ruleVersion, name: reminderTitle(item) }) : undefined} />}
  </section>;
}
