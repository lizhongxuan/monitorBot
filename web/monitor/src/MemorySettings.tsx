import { useCallback, useEffect, useState } from "react";
import { request } from "./api";
import type { DecisionPatternView, DecisionRecordView, PreferenceView } from "./memory-contract";
import "./memory.css";

const base = "/api/monitor/memory";
const when = (iso: string) => new Date(iso).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
const errorText = (e: unknown) => e instanceof Error ? e.message : "操作失败，请重试。";

// UI P2-3: decision habits are shown in words, never as internal codes or ids.
const ACTION_LABEL: Record<string, string> = { "rework.extend": "返工次数用完后，要不要再返工一次" };
const IMPACT_LABEL: Record<string, string> = { "task-folder": "只动任务自己的文件夹" };
export const actionLabel = (action: string) => ACTION_LABEL[action] ?? (/^[a-z0-9_.:-]+$/i.test(action) ? "其他决定" : action);
export const scopeLabel = (project: string) => project === "personal" ? "适用全部任务" : `适用「${project}」这类任务`;
export const impactLabel = (impact: string) => IMPACT_LABEL[impact] ?? (/^[a-z0-9_.:-]+$/i.test(impact) ? "影响范围已记录" : "影响 " + impact);
/** "<task id>:r2" -> "一项任务的第 2 版"; anything else is shown as it is. */
export const itemLabel = (ref: string) => {
  const m = /^[0-9a-f-]{36}:r(\d+)$/i.exec(ref);
  return m ? `一项任务的第 ${m[1]} 版` : ref;
};

// PA-08, inside Bot 设置: what moni remembers. Preferences can be added,
// changed and deleted; decision habits show the current streak, every
// delegation with its three bases, and can be forgotten.
// 定法 23: preferences have one home, 「我的设置 · 偏好」 (mode "prefs"); the Bot 设置 dialog (mode "memory") keeps the
// decision habits and only links there.
export function MemorySettings({ name, mode = "memory", openPrefs, revoke }: { name: string; mode?: "memory" | "prefs"; openPrefs?: () => void;
  revoke?: (key: string) => void }) {
  const [prefs, setPrefs] = useState<PreferenceView[]>();
  const [patterns, setPatterns] = useState<DecisionPatternView[]>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<string>();
  const [draft, setDraft] = useState({ topic: "", value: "", project: "" });
  const [confirmForget, setConfirmForget] = useState<string>();
  const [confirmDelete, setConfirmDelete] = useState<string>();
  const [openBasis, setOpenBasis] = useState<string>();

  const load = useCallback(async (signal?: AbortSignal) => {
    const [p, d] = await Promise.all([
      request<{ items: PreferenceView[] }>(base + "/preferences", signal ? { signal } : {}),
      request<{ items: DecisionPatternView[] }>(base + "/decisions", signal ? { signal } : {}),
    ]);
    setPrefs(p.items); setPatterns(d.items);
  }, []);
  // Retest I P2: a failed first read said 正在读取… for good, with no way to try again.
  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const retry = () => { setLoadFailed(false); setError(""); setAttempt(n => n + 1); };
  useEffect(() => {
    const controller = new AbortController();
    load(controller.signal).catch(e => { if (!controller.signal.aborted) { setError(errorText(e)); setLoadFailed(true); } });
    return () => controller.abort();
  }, [load, attempt]);

  async function run(work: () => Promise<unknown>) {
    setBusy(true); setError("");
    try { await work(); await load(); } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  const startEdit = (p?: PreferenceView) => {
    setEditing(p?.id ?? "new");
    setDraft({ topic: p?.topic ?? "", value: p?.value ?? "", project: p?.project ?? "" });
  };
  const save = () => run(async () => {
    const body = JSON.stringify({ topic: draft.topic.trim(), value: draft.value.trim(), project: draft.project.trim() });
    if (editing === "new") await request(base + "/preferences", { method: "POST", body });
    else await request(base + "/preferences/" + editing, { method: "PATCH", body });
    setEditing(undefined);
  });
  const remove = (id: string) => run(async () => {
    await request(base + "/preferences/" + id + "/delete", { method: "POST", body: "{}" });
    setConfirmDelete(undefined);
  });
  const forget = (digest: string) => run(async () => {
    await request(base + "/decisions/" + digest + "/forget", { method: "POST", body: "{}" });
    setConfirmForget(undefined);
  });

  const form = <form className="memory-form" aria-label={editing === "new" ? "新增偏好" : "修改偏好"} onSubmit={e => { e.preventDefault(); void save(); }}>
    <label>名称<input name="prefTopic" maxLength={100} value={draft.topic} disabled={busy} placeholder="例如：报表格式"
      onChange={e => setDraft({ ...draft, topic: e.target.value })} /></label>
    <label>内容<input name="prefValue" maxLength={500} value={draft.value} disabled={busy} placeholder="例如：CSV，带表头"
      onChange={e => setDraft({ ...draft, value: e.target.value })} /></label>
    <label>适用项目<input name="prefProject" maxLength={200} value={draft.project} disabled={busy} placeholder="留空表示全部项目"
      onChange={e => setDraft({ ...draft, project: e.target.value })} /></label>
    <div className="mb-line memory-actions">
      <button type="button" onClick={() => setEditing(undefined)} disabled={busy}>取消</button>
      <button className="mb-primary" disabled={busy || !draft.topic.trim() || !draft.value.trim()}>{busy ? "保存中…" : "保存"}</button>
    </div>
  </form>;

  const record = (r: DecisionRecordView) => <li key={r.id} className={r.stale ? "is-stale" : ""}>
    <span>{r.source === "delegated" ? "代办" : "你"} · {itemLabel(r.itemRef)} · 选「{r.choice}」<small>{when(r.decidedAt)}{r.stale ? " · 任务已改版，不计入" : ""}</small></span>
    {r.basis && <>
      <button className="text-link" aria-expanded={openBasis === r.id} onClick={() => setOpenBasis(openBasis === r.id ? undefined : r.id)}>依据 {r.basis.length} 项</button>
      {openBasis === r.id && <ol className="memory-basis" aria-label="代办依据">
        {r.basis.map(b => <li key={b.id}>{itemLabel(b.itemRef)} · 你选「{b.choice}」 · {when(b.decidedAt)}</li>)}
      </ol>}
    </>}
  </li>;

  const prefList = <>
    <div className="mb-line">{mode === "memory" && <strong>偏好</strong>}{editing !== "new" && <button className="text-link" onClick={() => startEdit()} disabled={busy}>新增</button>}</div>
    {editing === "new" && form}
    {!prefs ? (loadFailed ? <small>读不到偏好。<button className="text-link" onClick={retry}>重试</button></small> : <small>正在读取…</small>) : !prefs.length && editing !== "new" ? <small>还没有记下偏好。你说「以后先说结论」这类话时，{name} 会记在这里。</small> : null}
    <ul className="memory-list" aria-label="偏好列表">
      {prefs?.map(p => editing === p.id ? <li key={p.id}>{form}</li> : <li key={p.id} id={"mine-row-pref-" + p.id} tabIndex={-1}>
        <span><b>{p.topic}</b>{p.value}<small>{p.project ? "项目 " + p.project : "全部项目"} · {when(p.updatedAt)}</small></span>
        {/* UI P2-5: deleting asks once, like "忘记" does. */}
        {confirmDelete === p.id ? <span className="memory-row-actions"><small>删除后 {name} 不再照这条做。</small>
          <button onClick={() => setConfirmDelete(undefined)} disabled={busy}>取消</button>
          <button className="mb-primary" onClick={() => void remove(p.id)} disabled={busy}>确认删除</button></span>
        : <span className="memory-row-actions">
          <button className="text-link" onClick={() => startEdit(p)} disabled={busy}>修改</button>
          {revoke && <button className="text-link" onClick={() => revoke(`preference:${p.id}:${Date.parse(p.updatedAt)}`)} disabled={busy}
            aria-label={"撤回偏好 " + p.topic}>撤回</button>}
          <button className="text-link" onClick={() => setConfirmDelete(p.id)} disabled={busy} aria-label={"删除偏好 " + p.topic}>删除</button>
        </span>}
      </li>)}
    </ul>
  </>;

  if (mode === "prefs") return <section className="memory-settings mine-prefs" aria-label="偏好">
    {error && <p className="mb-error" role="alert">{error}</p>}
    {prefList}
  </section>;

  return <section className="bot-settings memory-settings" aria-label="记忆与偏好">
    <div className="mb-line"><strong>记忆与偏好</strong><small>只存在这台电脑</small></div>
    <small>你明确说过的偏好，{name} 记一次就照做。同类事你连续 3 次做同样决定，第 4 次起 {name} 在已授权范围内照办，并留下依据。扩权、改告警标准或接收人、代码合并、生产发布始终逐次问你。</small>
    {error && <p className="mb-error" role="alert">{error}</p>}
    {/* 定法 23: one place to change preferences, so they are never changed twice. */}
    <p className="mine-pref-link">偏好在「我的设置」里改。{openPrefs && <button className="text-link" onClick={openPrefs}>去「我的设置 · 偏好」</button>}</p>

    <div className="mb-line"><strong>习惯决定</strong><small>换项目、改条件、撤权或你改主意即重新累计</small></div>
    {!patterns ? (loadFailed ? <small>读不到习惯决定。</small> : <small>正在读取…</small>) : !patterns.length ? <small>还没有可沿用的决定。</small> : null}
    <ul className="memory-list" aria-label="习惯决定列表">
      {patterns?.map(v => <li key={v.digest} className="memory-pattern">
        <span>
          <b>{actionLabel(v.pattern.action)}</b>
          <small>{scopeLabel(v.pattern.project)} · {impactLabel(v.pattern.impact)}{Object.keys(v.pattern.conditions).length ? " · 带附加条件" : ""}</small>
          <small className={v.streak.ready && !v.alwaysConfirm ? "memory-ready" : ""}>
            {v.alwaysConfirm ? "这类操作每次都由你确认" : v.streak.ready ? `已连续 ${v.streak.count} 次选「${v.streak.choice}」，下次在授权内照办` : v.streak.reason}
          </small>
        </span>
        <ul className="memory-records">{v.records.slice(0, 6).map(record)}</ul>
        {confirmForget === v.digest
          ? <span className="memory-row-actions"><small>忘记后不再沿用，也不会从旧记录恢复。</small>
            <button onClick={() => setConfirmForget(undefined)} disabled={busy}>取消</button>
            <button className="mb-primary" onClick={() => void forget(v.digest)} disabled={busy}>确认忘记</button></span>
          : <button className="text-link" onClick={() => setConfirmForget(v.digest)} disabled={busy} aria-label={"忘记 " + actionLabel(v.pattern.action)}>忘记</button>}
      </li>)}
    </ul>
  </section>;
}
