import { useEffect, useState } from "react";
import { request } from "./api";
import type { DecisionPatternView, DecisionRecordView, MemoryItemView, MemoryPage, PreferenceView } from "./memory-contract";
import "./memory.css";

const base = "/api/monitor/memory";
const when = (iso: string) => new Date(iso).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
const errorText = (e: unknown) => e instanceof Error ? e.message : "操作失败，请重试。";

// UI P2-3: decision habits are shown in words, never as internal codes or ids.
const ACTION_LABEL: Record<string, string> = {
  "rework.extend": "返工次数用完后，要不要再返工一次",
  "code.merge": "合并代码",
  "question.export-format": "导出格式",
};
const IMPACT_LABEL: Record<string, string> = { "task-folder": "只动任务自己的文件夹" };
export const actionLabel = (action: string) => ACTION_LABEL[action] ?? (/^[a-z0-9_.:-]+$/i.test(action) ? "其他决定" : action);
export const scopeLabel = (project: string) => project === "personal" ? "适用全部任务" : `适用「${project}」这类任务`;
export const impactLabel = (impact: string) => IMPACT_LABEL[impact] ?? (/^[a-z0-9_.:-]+$/i.test(impact) ? "影响范围已记录" : "影响 " + impact);
/** "<task id>:r2" -> "一项任务的第 2 版"; anything else is shown as it is. */
export const itemLabel = (ref: string) => {
  const m = /^[0-9a-f-]{36}:r(\d+)$/i.exec(ref);
  return m ? `一项任务的第 ${m[1]} 版` : ref;
};

// Loading or changing a habit must not interrupt edits to an explicit preference.
function useMemoryData<T>(path: string, active = true) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState("");
  const [readFailed, setReadFailed] = useState(false);
  const [busy, setBusy] = useState(true);
  const [revision, setRevision] = useState(0);
  const retry = () => setRevision(n => n + 1);
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    setError("");
    setReadFailed(false);
    setBusy(true);
    request<T>(base + path, { signal: controller.signal })
      .then(r => { if (!controller.signal.aborted) setData(r); })
      .catch(e => { if (!controller.signal.aborted) { setError(errorText(e)); setReadFailed(true); } })
      .finally(() => { if (!controller.signal.aborted) setBusy(false); });
    return () => controller.abort();
  }, [path, revision, active]);

  async function run(work: () => Promise<void>) {
    setBusy(true);
    setError("");
    try { await work(); retry(); }
    catch (e) { setError(errorText(e)); setBusy(false); }
  }
  const feedback = error ? <p className="mb-error" role="alert">{error} {readFailed && <button className="text-link" onClick={retry}>重试读取</button>}</p>
    : !data ? <small role="status">正在读取…</small> : null;
  return { data, busy: busy || readFailed, run, feedback, error };
}

const itemName = (p: PreferenceView) => p.kind === "name" ? "我的称呼" : p.kind === "focus" ? "关注事项" : p.topic;

export function MemorySettings({ name, revoke, active = true }: { name: string; active?: boolean; revoke: (key: string) => Promise<void> }) {
  const { data, busy, run, feedback } = useMemoryData<MemoryPage>("/items", active);
  const [editing, setEditing] = useState<MemoryItemView | "new">();
  const [draft, setDraft] = useState({ topic: "", value: "", project: "" });
  const [confirmDelete, setConfirmDelete] = useState<string>();
  const [notice, setNotice] = useState("");
  const current = editing === "new" ? undefined : editing;
  const isPreference = !current || current.kind === "preference";
  const startEdit = (p?: MemoryItemView) => {
    setConfirmDelete(undefined);
    setNotice("");
    setEditing(p ?? "new");
    setDraft({ topic: p?.topic ?? "", value: p?.value ?? "", project: p?.project ?? "" });
  };
  const save = () => run(async () => {
    const value = draft.value.trim();
    const fields = isPreference ? { topic: draft.topic.trim(), value, project: draft.project.trim() }
      : current?.kind === "focus" ? { topic: value.slice(0, 100), value } : { value };
    const path = current ? "/preferences/" + current.id : "/preferences";
    const saved = await request<{ preference: PreferenceView }>(base + path,
      { method: current ? "PATCH" : "POST", body: JSON.stringify(fields) });
    setEditing(undefined);
    setNotice("已保存「" + itemName(saved.preference) + "」。");
  });
  const changeStatus = (p: MemoryItemView, action: "forget" | "restore" | "accept" | "dismiss") => run(async () => {
    setNotice("");
    await request(base + "/items/" + p.id + "/" + action, { method: "POST", body: "{}" });
    setConfirmDelete(undefined);
    setNotice(action === "accept" ? "已记下这项关注。" : action === "dismiss" ? "已忽略这条建议。" : action === "forget" ? "已删除，7 天内可在「最近删除」恢复。" : "已恢复「" + itemName(p) + "」。");
  });

  const form = <form className="memory-form" aria-label={current ? "修改偏好" : "新增偏好"}
    onSubmit={e => { e.preventDefault(); void save(); }}>
    {isPreference && <label>名称<input autoFocus name="prefTopic" maxLength={100} value={draft.topic} disabled={busy} placeholder="例如报表格式"
      onChange={e => setDraft({ ...draft, topic: e.target.value })} /></label>}
    <label>{isPreference ? "内容" : current && itemName(current)}<input autoFocus={!isPreference} name="prefValue" maxLength={500}
      value={draft.value} disabled={busy} placeholder={isPreference ? "例如用 CSV，带表头" : undefined}
      onChange={e => setDraft({ ...draft, value: e.target.value })} /></label>
    {isPreference && <details className="memory-scope" open={!!current?.project}>
      <summary>{draft.project.trim() ? "仅用于「" + draft.project.trim() + "」" : "适用于全部项目 · 限定项目"}</summary>
      <label>适用项目<input name="prefProject" maxLength={200} value={draft.project} disabled={busy} placeholder="留空表示全部项目"
      onChange={e => setDraft({ ...draft, project: e.target.value })} /></label></details>}
    <div className="mb-line memory-actions">
      <button className="compact" type="button" onClick={() => setEditing(undefined)} disabled={busy}>取消</button>
      <button className="compact mb-primary" disabled={busy || (isPreference && !draft.topic.trim()) || !draft.value.trim()}>{busy ? "保存中…" : "保存"}</button>
    </div>
  </form>;

  const source = (p: MemoryItemView) => <small>
    {p.source === "chat" ? "来自对话" : p.source === "records" ? "来自任务记录" : "在设置中填写"}
    {p.missingSource && " · 原记录已找不到，记忆仍保留"}{p.quote && <details><summary>查看原话</summary>{p.quote}</details>}
  </small>;
  const renderItem = (p: MemoryItemView) => <li key={p.id} id={"mine-row-pref-" + p.id} tabIndex={-1}>
    {current?.id === p.id ? form : <>
      {p.kind === "preference" ? <span><b>{p.topic}</b><span>{p.value}</span>
        <small>{p.project ? "项目 " + p.project : "全部项目"} · {p.sensitive ? "仅主 Bot 可用" : p.use === "交付" ? "交办任务时可用" : "仅对话使用"} · {when(p.updatedAt)}</small>{source(p)}
      </span> : <span className="memory-personal"><small>{p.kind === "name" ? "称呼" : "关注"}</small><span>{p.value}</span>{source(p)}</span>}
      {confirmDelete === p.id ? <span className="memory-row-actions"><small>删除后不再使用，7 天内可恢复。</small>
        <button className="compact" onClick={() => setConfirmDelete(undefined)} disabled={busy}>取消</button>
        <button className="compact mb-primary" onClick={() => void changeStatus(p, "forget")} disabled={busy}>确认删除</button>
      </span> : <span className="memory-row-actions">
        <button className="text-link" onClick={() => startEdit(p)} disabled={busy || !!editing}>修改</button>
        {p.previousValue && p.previousValue !== p.value && p.kind !== "focus" &&
          <button className="text-link" onClick={() => { setNotice(""); void run(() => revoke(p.key)); }} disabled={busy || !!editing}>撤回上次修改</button>}
        <button className="text-link" onClick={() => { setNotice(""); setConfirmDelete(p.id); }} disabled={busy || !!editing}
          aria-label={"删除偏好 " + itemName(p)}>删除</button>
      </span>}
    </>}
  </li>;

  return <div className="memory-settings mine-prefs">
    <section aria-label="我的偏好">
      <div className="mb-line"><h2>我的偏好</h2>{!!data?.counts.active && <small>共 {data.counts.active} 条记忆生效</small>}
        {!editing && <button className="compact" onClick={() => startEdit()} disabled={busy || !data}>新增偏好</button>}
      </div>
      {feedback || (notice && <p className="mine-note" role="status">{notice}</p>)}
      {editing === "new" && form}
      {data && !data.preferences.length && !editing && <p className="memory-empty">还没有记下偏好。试着告诉 {name}「以后先说结论」。</p>}
      <ul className="memory-list" aria-label="偏好列表">{data?.preferences.map(renderItem)}</ul>
    </section>
    {data && (data.name || data.focus.length > 0) && <section aria-label="称呼与关注">
      <div className="mb-line"><h2>称呼与关注</h2><small>仅对话使用</small></div>
      <ul className="memory-list memory-profile">{data.name && renderItem(data.name)}{data.focus.map(renderItem)}</ul>
    </section>}
    {data && data.candidates.length > 0 && <section aria-label="记忆建议">
      <h2>记忆建议</h2><small>你选择记下后才会生效。</small>
      <ul className="memory-list">{data.candidates.map(p => <li key={p.id}>
        <span><b>{p.topic}</b><span>{p.value}</span>{source(p)}</span>
        <span className="memory-row-actions">
          <button className="text-link" disabled={busy || !!editing} onClick={() => void changeStatus(p, "accept")}>记下</button>
          <button className="text-link" disabled={busy || !!editing} onClick={() => void changeStatus(p, "dismiss")}>不用记</button>
        </span>
      </li>)}</ul>
    </section>}
    <DecisionHabits name={name} active={active} />
    {data && data.forgotten.length > 0 && <details className="memory-group">
      <summary>最近删除（{data.forgotten.length}）</summary>
      <ul className="memory-list">{data.forgotten.map(p => <li key={p.id}>
        <span><b>{itemName(p)}</b><span>{p.value}</span><small>{p.project && "项目 " + p.project + " · "}{p.restoreBy && when(p.restoreBy) + " 前可恢复"}</small></span>
        <button className="text-link" disabled={busy || !!editing} onClick={() => void changeStatus(p, "restore")}>恢复</button>
      </li>)}</ul>
    </details>}
    <small>仅保存在这台电脑</small>
  </div>;
}

function DecisionHabits({ name, active }: { name: string; active: boolean }) {
  const { data, busy, run, feedback, error } = useMemoryData<{ items: DecisionPatternView[] }>("/decisions", active);
  const patterns = data?.items;
  const [confirmForget, setConfirmForget] = useState<string>();
  const [openBasis, setOpenBasis] = useState<string>();
  const forget = (digest: string) => run(async () => {
    await request(base + "/decisions/" + digest + "/forget", { method: "POST", body: "{}" });
    setConfirmForget(undefined);
  });

  const record = (r: DecisionRecordView) => <li key={r.id} className={r.stale ? "is-stale" : ""}>
    <span>{r.source === "delegated" ? "代办" : "你"} · {itemLabel(r.itemRef)} · 选「{r.choice}」<small>{when(r.decidedAt)}{r.stale ? " · 任务已改版，不计入" : ""}</small></span>
    {r.basis && <>
      <button className="text-link" aria-expanded={openBasis === r.id} onClick={() => setOpenBasis(openBasis === r.id ? undefined : r.id)}>依据 {r.basis.length} 项</button>
      {openBasis === r.id && <ol className="memory-basis" aria-label="代办依据">
        {r.basis.map(b => <li key={b.id}>{itemLabel(b.itemRef)} · 你选「{b.choice}」 · {when(b.decidedAt)}</li>)}
      </ol>}
    </>}
  </li>;

  return <details className="memory-group">
    <summary id="mine-row-habits">习惯决定{!!patterns?.length && `（${patterns.length}）`}{!patterns && (error ? " · 读取失败" : " · 正在读取…")}</summary>
    <p className="mine-note">同类事情连续 3 次选择相同，第 4 次起 {name} 会在授权范围内沿用。</p>
    <details className="memory-rules">
      <summary>哪些情况会再问我？</summary>
      <p>换项目、改条件、撤回授权或改变选择后，次数会重新累计。扩权、修改告警标准或接收人、合并代码和生产发布，每次都要你确认。</p>
    </details>
    {feedback}
    {patterns?.length === 0 && <small>还没有可沿用的决定。</small>}
    <ul className="memory-list" aria-label="习惯决定列表">
      {patterns?.map(v => <li key={v.digest} className="memory-pattern">
        <span>
          <b>{actionLabel(v.pattern.action)}</b>
          <small>{scopeLabel(v.pattern.project)} · {impactLabel(v.pattern.impact)}{Object.keys(v.pattern.conditions).length ? " · 带附加条件" : ""}</small>
          <small className={v.streak.ready && !v.alwaysConfirm ? "memory-ready" : ""}>
            {v.alwaysConfirm ? "这类操作每次都由你确认" : v.streak.ready ? `已连续 ${v.streak.count} 次选「${v.streak.choice}」，下次在授权内照办` : v.streak.reason}
          </small>
        </span>
        {v.records.length > 0 && <details className="memory-history">
          <summary>{v.records.length > 6 ? "最近 6 条决定" : `查看记录（${v.records.length}）`}</summary>
          <ul className="memory-records">{v.records.slice(0, 6).map(record)}</ul>
        </details>}
        {confirmForget === v.digest
          ? <span className="memory-row-actions"><small>忘记后不再沿用，也不会从旧记录恢复。</small>
            <button className="compact" onClick={() => setConfirmForget(undefined)} disabled={busy}>取消</button>
            <button className="compact mb-primary" onClick={() => void forget(v.digest)} disabled={busy}>确认忘记</button></span>
          : <button className="text-link" onClick={() => setConfirmForget(v.digest)} disabled={busy} aria-label={"忘记 " + actionLabel(v.pattern.action)}>忘记</button>}
      </li>)}
    </ul>
  </details>;
}
