import { SourceDetails } from "./SourceDetails";
import { useEffect, useRef, useState, type ReactNode } from "react";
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

function staleFailure(item: Connection) {
  return Boolean(item.failure && "checkedRevision" in item && item.checkedRevision !== item.sampleRevision);
}

export function phase(item: Connection) {
  if (item.paused && item.runningVersion === item.ruleVersion) return "已暂停";
  if (isLive(item)) return "运行中";
  if ([item.ruleStatus, item.collectorStatus].includes("REJECTED")) return "已退回";
  if (![item.ruleStatus, item.collectorStatus].every(state => state === "DRAFT" || state === "APPROVED")) return "状态待核实";
  if (item.ruleStatus !== "APPROVED") return "待审核规则";
  if (item.collectorStatus !== "APPROVED") return "待审核采集方式";
  return item.failure && !staleFailure(item) ? "验证失败" : "待验证并启用";
}

function loadReminder(key: string) {
  try {
    const saved = JSON.parse(readDraft(key)) as ReminderDraft;
    if (!saved || typeof saved.text !== "string" || !/^demo-user-0[12]$/.test(saved.userId)) return;
    if (saved.count !== undefined && !Number.isInteger(saved.count)) return;
    if (saved.minutes !== undefined && !Number.isInteger(saved.minutes)) return;
    if (saved.recoveryNotification !== undefined && typeof saved.recoveryNotification !== "boolean") return;
    if (saved.error !== undefined && typeof saved.error !== "string") return;
    return saved;
  } catch { return; }
}

export function useReminders(enabled: boolean, visible: boolean, refresh: () => void, scope: string, panel = false, refreshRevision: number | string = 0, target?: ReviewTarget) {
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

  async function reload(target?: ReviewTarget, afterConflict = "", retainSelection = true) {
    if (!enabled || writing.current) return;
    const rev = ++revision.current;
    if (target) setLoaded(false);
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
      } else if (selected && retainSelection) {
        const latest = next.find((row) => row.ruleId === selected.ruleId);
        if (!latest || reviewKey(scope, latest) !== reviewKey(scope, selected)) {
          setSelected(undefined);
          setWaiting(false);
          setError(panel ? "监控版本已变更，请重新选择连接监控。" : "监控版本已变更。请到监控页重新选择。");
        } else {
          setSelected(latest);
          if (latest.ruleStatus !== selected.ruleStatus || latest.collectorStatus !== selected.collectorStatus || afterConflict) {
            setJustApproved(needsContinue(latest));
          }
          if (latest.failure && latest.failure === afterConflict) setError("");
          if (latest.eventId || !isLive(latest)) setWaiting(false);
          if (latest.eventId) {
            setNote("");
            if (waiting) refresh();
          }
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
    if (visible && enabled) void reload(target);
    else {
      setLoaded(false);
      if (selected) setJustApproved(needsContinue(selected));
    }
    return () => { ++revision.current; };
  }, [visible, enabled, target?.kind, target?.id, target?.version]);

  const lastRefresh = useRef(refreshRevision);
  useEffect(() => {
    if (refreshRevision === lastRefresh.current) return;
    lastRefresh.current = refreshRevision;
    if (visible && enabled && !writing.current && !waiting) void reload(selected ? undefined : target);
  }, [refreshRevision]);

  useEffect(() => {
    if (!visible || !waiting || !enabled) return;
    let fetching = false;
    const timer = window.setInterval(async () => {
      if (fetching) return;
      fetching = true;
      try { await reload(); } finally { fetching = false; }
    }, 2500);
    const stop = window.setTimeout(() => {
      window.clearInterval(timer);
      setWaiting(false);
      setNote("尚未收到告警，请稍后刷新或查看系统健康。");
    }, 30000);
    return () => { window.clearInterval(timer); window.clearTimeout(stop); };
  }, [visible, waiting, selected?.ruleId, enabled]);

  // Re-read the actual job result after the scheduled run, even without an alert.
  useEffect(() => {
    if (!visible || !enabled || !selected?.active || waiting || busy || !loaded) return;
    const due = selected.nextPollAt ? Date.parse(selected.nextPollAt) : 0;
    const delay = due > Date.now() ? due - Date.now() + 1500 : selected.lastPollAt ? 30000 : 4000;
    const timer = window.setTimeout(() => { if (!document.hidden) void reload(); }, Math.min(delay, 310000));
    const resume = () => { if (!document.hidden) void reload(); };
    document.addEventListener("visibilitychange",resume);
    return () => { clearTimeout(timer); document.removeEventListener("visibilitychange",resume); };
  },[visible, enabled, selected, waiting, busy, loaded]);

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
    ++revision.current;
    const updated = parseReminder(text, draft);
    setError("");
    remember(updated);
    setSelected(undefined);
    setJustApproved(false);
    setWaiting(false);
    setNote("");
    if (asInput(updated)) {
      setLoaded(false);
      // The previous selection is not part of this new draft. Never restore it
      // from the async read or show its actions next to the trial controls.
      void reload(undefined, "", false);
    }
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
          ? "当前身份或权限已变化，已停止提交。请刷新页面后重试。" : detail);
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
  const key = row ? [reviewKey(scope, row), row.ruleStatus, row.collectorStatus, row.sampleRevision, row.verificationBatchId, row.failure, row.paused, row.active, row.runningVersion].join(":") : scope;
  return <Decision key={key} {...props} scope={scope} />;
}

const pollTime = (value:string) => new Date(value).toLocaleString("zh-CN", {
  month:"2-digit", day:"2-digit", hour:"2-digit", minute:"2-digit", second:"2-digit", hour12:false,
});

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
  const live = status === "运行中";
  const paused = status === "已暂停";
  const previousFailure = item && staleFailure(item);
  const title = live ? "监控已启用" : paused ? "监控已暂停" : previousFailure ? "待重新验证" : next === "approveCollector" ? "待审核采集方式" : status;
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

  return <div className="mb-decision" aria-busy={busy}>
    {state.error && <p className="mb-error" role="alert">{state.error} <button onClick={() => state.reload()}>重新读取</button></p>}
    {state.note && <p role="status" className="mb-notice">{state.note}</p>}
    {draft && <>
      {!loaded && input && !state.error && <small role="status">正在核对已有监控…</small>}
      {draft.error ? <p role="alert" className="mb-error">{draft.error}</p> : !input ? <>
        <strong>{!draft.count ? "连续失败几次时提醒？" : "在多长时间内连续失败才提醒？"}</strong>
        <div>{(!draft.count ? ["连续 3 次", "连续 5 次"] : ["5 分钟内", "10 分钟内"]).map((choice) =>
          <button disabled={busy} key={choice} onClick={() => answer?.(choice)}>{choice}</button>)}</div>
      </> : <>
        <strong>{reminderTitle(input)}时，提醒我。</strong>
        <small>每 5 分钟检查一次，告警发到站内。试跑不会发送通知。</small>
        {!/demo-user-0[12]/.test(draft.text) && <label>模拟用户 <select aria-label="模拟用户" disabled={pending} value={draft.userId}
          onChange={e=>{ setChange(undefined); state.remember({...draft,userId:e.target.value}); }}>
          <option>demo-user-01</option><option>demo-user-02</option>
        </select></label>}
        <label><input type="checkbox" checked={!!input.recoveryNotification}
          onChange={(event) => state.remember({ ...draft, recoveryNotification: event.target.checked })} disabled={pending} /> 风险恢复时通知我</label>
        {loaded && (same ? <>
          <p>已有相同监控 · v{same.ruleVersion} · {phase(same)}。合并仅追加描述。</p>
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
      <div className="mb-review-foot">
        {draft.text && <SourceDetails label="需求原话"><p>{draft.text}</p></SourceDetails>}
        <button disabled={busy} onClick={() => select()}>取消</button>
      </div>
    </>}
    {item && <>
      <div className="mb-monitor-summary">
        <strong>{reminderTitle(item)}</strong>
        <span className={"mb-monitor-state " + (live ? "is-live" : (item.failure && !previousFailure) || status === "已退回" ? "is-issue" : "")}>
          {title} · v{item.ruleVersion}
        </span>
      </div>
      {live && <small>
        {item.lastPollAt ? "最近采集 " + pollTime(item.lastPollAt) : "等待首次采集"}
        {item.nextPollAt && Date.parse(item.nextPollAt)>Date.now() && " · 下次计划 " + pollTime(item.nextPollAt)}
        {!panel && " · 关闭网页后仍会运行"}
      </small>}
      {item.recoveryNotification && <small>恢复时也会通知我</small>}
      {item.runningVersion != null && item.runningVersion !== item.ruleVersion &&
        <p>原版本 v{item.runningVersion}（{item.runningMinutes} 分钟内 {item.runningCount} 次）{item.paused ? "已暂停" : "仍在运行"}。本版尚未启用。</p>}
      {item.failure && <>
        {!previousFailure && <>
          <p className="mb-error" role="alert">验证失败 · {item.failure}</p>
          {item.verificationBatchId && <small>失败批次 · {item.verificationBatchId}</small>}
          <small>核对来源后再验证。授权或范围有变化时，请重新试跑。</small>
        </>}
        {samples}
      </>}
      {status === "已退回" ? <p>{item.comment || "请核对审核意见并修改条件。"}</p> :
       live || paused ? <>
        {confirm ? <div>确认{item.paused ? "恢复" : "暂停"}这条监控？
          <button className="mb-primary" disabled={pending || changedSample} onClick={() => {
            setConfirm(false);
            void apply(() => connectionApi.action(item, item.paused ? "resume" : "pause"));
          }}>确认</button>
          <button onClick={() => setConfirm(false)}>取消</button></div> :
          <div>
            {item.eventId ? openEvent && <button className="mb-primary" onClick={() => openEvent(item.eventId!)}>查看告警</button>
              : !item.paused && <button disabled={pending}
                  onClick={() => apply(() => connectionApi.action(item, "simulate"), "", true)}>
                {waiting ? "正在生成告警…" : "生成示例告警"}</button>}
            <button disabled={pending || changedSample} onClick={() => setConfirm(true)}>{item.paused ? "恢复监控" : "暂停监控"}</button>
            {!panel && <button onClick={() => state.reload()} disabled={pending}>刷新状态</button>}
          </div>}
      </> : canVerify ? <>
        {!item.failure && <p>首批数据验证通过后启用新版本。</p>}
        <div><button disabled={pending || changedSample} className="mb-primary" onClick={() => apply(() => connectionApi.action(item, "enable"))}>
          {item.failure ? "重新验证并启用" : "验证并启用"}</button></div>
      </> : justApproved ? <>
        <p>{next === "approveRule" ? "采集方式已批准。下一项请核对连续失败条件和通知对象。" : "规则已批准。下一项请核对采集对象、频率和只读范围。"}</p>
        <div><button className="mb-primary" disabled={pending} onClick={event => { if (event.detail < 2) state.advance(); }}>继续审核下一项</button></div>
      </> : next && <ReviewStep key={next} reasonKey={key + ":return:" + next}
          item={item} next={next} pending={pending} apply={apply} />}
      <div className="mb-review-foot">
        <SourceDetails label="审核详情">
          {previousFailure && <p>上一批验证失败 · {item.failure} · {item.verificationBatchId}</p>}
          {!item.recoveryNotification && <p>未开启恢复通知</p>}
          <p>规则 v{item.ruleVersion} · {reviewLabel(item.ruleStatus)} · {item.ruleId}</p>
          <p>采集器 v{item.collectorVersion} · {reviewLabel(item.collectorStatus)} · {item.collectorId}</p>
          {item.ruleStatus === "DRAFT" && item.collectorStatus === "DRAFT" &&
            <button disabled={pending} onClick={() => {
              setCollectorFirst(!collectorFirst);
              saveDraft(key + ":order", collectorFirst ? "" : "collector");
            }}>{collectorFirst ? "先审核规则" : "先审核采集方式"}</button>}
          {!item.failure && samples}
          {!item.failure && item.verificationBatchId && <p>验证批次 · {item.verificationBatchId}{item.verifiedAt ? " · " + new Date(item.verifiedAt).toLocaleString("zh-CN") : ""}</p>}
          {!panel && review && <button onClick={review}>查看规则与采集器</button>}
        </SourceDetails>
        {!confirm && <div>
          {(status === "已退回" || item.failure) && <button disabled={pending} onClick={() => apply(() => connectionApi.trial(item, "edit", item))}>重新试跑</button>}
          {!panel && <button disabled={pending} onClick={() => state.edit(item)}>修改监控</button>}
          {!panel && (live || paused) && <button disabled={busy} onClick={()=>select()}>收起</button>}
          {panel && review && <button aria-label="在对话中查看连接监控" disabled={pending} onClick={review}>在对话中打开</button>}
        </div>}
      </div>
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
    <p>{rule ? "中途连接成功会重新计数，达到条件后提醒我。"
      : "每 5 分钟只读一次 " + item.userId + " 的模拟连接记录，包括请求编号、时间和结果。"}</p>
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
      <input autoFocus aria-label="退回原因" disabled={pending} placeholder="请填写退回原因" value={reason} maxLength={1000}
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

export interface ConnectionRows {
  ids:string[];
  ready:boolean;
  render:(page:Set<string>)=>ReactNode;
}
export function ConnectionReviewPanel({ query, statusFilter, children, focus, scope, visible = true, refresh, target, openChat, openEvent, revision }: {
  children:(connections:ConnectionRows)=>ReactNode; query:string; statusFilter:string; focus:string; revision?: number; scope: string; visible?: boolean; refresh: () => void; target?: ReviewTarget | undefined;
  openChat?: (target: { kind: "rules"; id: string; version: number; name: string }) => void;
  openEvent?: (id: string) => void;
}) {
  const state = useReminders(true, visible, refresh, scope + "review-panel:", true, revision, target);
  const item = state.selected;

  const [expanded,setExpanded]=useState("");
  const selectedId=expanded || focus;
  useEffect(()=>{setExpanded(focus || target?.id || "");},[focus,target]);
  const rows=state.list.filter(row=>{
    const status=phase(row);
    const matches=!statusFilter || status.startsWith(statusFilter) || (statusFilter==="待启用" && ["验证失败","待验证并启用"].includes(status))
      || (statusFilter==="运行中" && !!row.runningVersion && !row.paused);
    return matches && (!focus || [row.ruleId,row.collectorId].includes(focus)) &&
      [row.userId,row.text,row.ruleId,row.collectorId,status,reminderTitle(row)].join(" ").toLowerCase().includes(query.trim().toLowerCase());
  });
  if (!visible) return null;
  const open=item && (selectedId===item.ruleId || selectedId===item.collectorId);
  return children({ids:rows.map(r=>"connection:"+r.ruleId),ready:state.loaded && !state.error,render:page=>{
    const pageRows=rows.filter(r=>page.has("connection:"+r.ruleId));
    if (state.loaded && !pageRows.length && !state.error) return null;
    return <section aria-label="连接监控审核" className="mb-review-panel">
    {!state.loaded && !state.error && <p role="status">正在读取连接监控…</p>}
    {!!pageRows.length && <div className="monitor-grid">
      <div className="grid-head"><span>监控 / 范围</span><span>触发条件</span><span>采集方式</span><span>状态</span><span>操作</span></div>
      {pageRows.map(row=>{
        const active=open && item.ruleId===row.ruleId;
        return <div className="grid-record" key={row.ruleId}>
          <div className="grid-row">
            <strong>模拟用户连接失败<small>{row.userId}</small></strong>
            <span>{row.minutes} 分钟内连续失败 ≥ {row.count} 次<small>v{row.ruleVersion}</small></span>
            <span>每 5 分钟</span>
            <span><b className="monitor-state" data-phase={phase(row)}>{phase(row)}</b></span>
            <button className="text-button" aria-expanded={!!active} disabled={!state.loaded||state.busy}
              onClick={()=>{if(active){setExpanded("closed");return;}state.select(row);setExpanded(row.ruleId);}}>
              {active?"收起":"管理"}
            </button>
          </div>
          {active && <Reminder panel state={state} scope={scope} openEvent={openEvent}
            review={openChat ? () => openChat({ kind: "rules", id: row.ruleId, version: row.ruleVersion, name: reminderTitle(row) }) : undefined} />}
        </div>;
      })}
    </div>}
    {state.error && (!open || !pageRows.includes(item)) && <p role="alert">{state.error}</p>}
  </section>;
  }});
}
