import { useEffect, useState, useSyncExternalStore } from "react";
import { TaskPreference } from "./BotConfig";
import { Glyph } from "./Navigation";
import { Records } from "./Records";
import { listOwnerConstraints, request, revokeOwnerConstraint, type OwnerConstraintItem, type OwnerConstraintKind } from "./api";
import type { DecisionPatternView, DecisionRecordView, MemoryItemView, MemoryPage, MemoryUse, PreferenceView } from "./memory-contract";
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
const CONSTRAINT_KIND_LABEL: Record<OwnerConstraintKind, string> = {
  no_remind: "不再提醒",
  no_suggest: "不再建议",
  no_execute: "不执行",
  stop_check: "已停查",
  stop_follow: "停止跟进",
  no_store_category: "不记录该类信息",
};
function constraintScopeLabel(c: OwnerConstraintItem): string {
  if (c.scopeType === "global") return "适用全部范围";
  if (c.scopeType === "project") return c.scopeRef ? `项目「${c.scopeRef}」` : "指定项目";
  if (c.scopeType === "task") return c.scopeRef ? `任务 ${c.scopeRef}` : "指定任务";
  if (c.scopeType === "local_case") return c.scopeRef ? `本地事件 ${c.scopeRef}` : "指定事件";
  if (c.scopeType === "topic") return c.scopeRef ? `主题「${c.scopeRef}」` : "指定主题";
  return c.scopeRef || "已限定范围";
}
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
  return { data, busy: busy || readFailed, run, feedback, error, retry };
}

const itemName = (p: PreferenceView) => p.kind === "name" ? "我的称呼" : p.kind === "focus" ? "关注事项" : p.topic;

function watchWindow(update:()=>void) {
  window.addEventListener("resize",update);
  return ()=>window.removeEventListener("resize",update);
}
function memoryPageSize() {
  const rowHeight = window.innerWidth <= 640 ? 158 : 112;
  return Math.min(8,Math.max(2,Math.floor((window.innerHeight-410)/rowHeight)));
}

type MemoryTab = "saved" | "habits" | "suggestions" | "deleted";
const emptyDraft = { topic: "", value: "", project: "", use: "说话" as MemoryUse };
const contains = (query: string, ...fields: (string | undefined)[]) =>
  fields.join(" ").toLowerCase().includes(query.trim().toLowerCase());

export function MemorySettings({ name, revoke, active, row, back, navigate }: {
  name: string; active: boolean; row: string | undefined; back: () => void;
  navigate: (tab: MemoryTab) => void; revoke: (key: string) => Promise<void>;
}) {
  const size = useSyncExternalStore(watchWindow,memoryPageSize);
  const { data, busy, run, feedback, retry } = useMemoryData<MemoryPage>("/items", active);
  const habits = useMemoryData<{ items: DecisionPatternView[] }>("/decisions",active);
  const tab: MemoryTab = row === "habits" || row === "deleted" || row === "suggestions" ? row : "saved";
  const [editing, setEditing] = useState<MemoryItemView | "new" | "name">();
  const [draft, setDraft] = useState(emptyDraft);
  const [handle, setHandle] = useState("");
  const [confirmDelete, setConfirmDelete] = useState<string>();
  const [notice, setNotice] = useState("");
  const [undoId, setUndoId] = useState("");
  const [query, setQuery] = useState("");
  const [highlight, setHighlight] = useState("");
  const [constraints, setConstraints] = useState<OwnerConstraintItem[]>([]);
  const [revokingConstraintId, setRevokingConstraintId] = useState<string>();
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    listOwnerConstraints({ signal: controller.signal })
      .then(items => {
        if (!controller.signal.aborted) {
          setConstraints(items.filter(c => c.status === "active"));
        }
      })
      .catch(() => {
        // Ignore 404/network errors gracefully (e.g. older server or unit tests)
      });
    return () => controller.abort();
  }, [active]);
  const visibleConstraints = constraints.filter(c =>
    contains(query, CONSTRAINT_KIND_LABEL[c.kind], constraintScopeLabel(c), c.subject, c.scopeRef, c.quote),
  );
  async function handleRevokeConstraint(item: OwnerConstraintItem) {
    setNotice("");
    setRevokingConstraintId(item.id);
    try {
      await revokeOwnerConstraint(item.id);
      setConstraints(prev => prev.filter(c => c.id !== item.id));
      setNotice("已撤回边界限制「" + (item.subject || CONSTRAINT_KIND_LABEL[item.kind]) + "」。");
    } catch (e) {
      setNotice(errorText(e));
    } finally {
      setRevokingConstraintId(undefined);
    }
  }
  const undoItem = data?.forgotten.find(item=>item.id===undoId);
  const current = typeof editing === "object" ? editing : undefined;
  const isPreference = current ? current.kind === "preference" : editing !== "name";
  const remembered = data ? [...(data.name ? [data.name] : []), ...data.focus, ...data.preferences] : [];
  const rows = tab === "deleted" ? data?.forgotten : tab === "suggestions" ? data?.candidates : remembered;
  const visible = (rows ?? []).filter(p=>contains(query,itemName(p),p.topic,p.value,p.project,p.quote));
  const target = row?.startsWith("pref-") ? row.slice(5) : highlight;
  const initialIndex = visible.findIndex(p=>p.id===target);
  const tabs: [MemoryTab, string, number | undefined][] = [
    ["saved","已记住",data?.counts.active], ["habits","习惯决定",habits.data?.items.length],
    ["suggestions","记忆建议",data?.candidates.length], ["deleted","最近删除",data?.forgotten.length],
  ];
  function switchTab(next:MemoryTab) {
    if (tab === next) return;
    setQuery(""); setNotice(""); setConfirmDelete(undefined); setUndoId(""); setHighlight("");
    navigate(next);
  }
  const startEdit = (p?: MemoryItemView) => {
    setConfirmDelete(undefined);
    setNotice("");
    setUndoId("");
    setEditing(p ?? "new");
    setHandle("");
    setDraft({ topic: p?.topic ?? "", value: p?.value ?? "", project: p?.project ?? "", use: p?.use ?? "说话" });
  };
  const save = () => run(async () => {
    const value = (editing==="name" ? handle : draft.value).trim();
    const fields = editing === "name" ? {kind:"name", topic:"称呼", value}
      : isPreference ? { topic: draft.topic.trim(), value, project: draft.project.trim(), use:draft.use }
      : current?.kind === "focus" ? { topic: value.slice(0, 100), value } : { value };
    const path = current ? "/preferences/" + current.id : "/preferences";
    const saved = await request<{ preference: PreferenceView }>(base + path,
      { method: current ? "PATCH" : "POST", body: JSON.stringify(fields) });
    setEditing(undefined);
    setQuery("");
    setHighlight(saved.preference.id);
    setNotice("已保存「" + itemName(saved.preference) + "」。");
  });
  const changeStatus = (p: MemoryItemView, action: "forget" | "restore" | "accept" | "dismiss") => run(async () => {
    setNotice("");
    await request(base + "/items/" + p.id + "/" + action, { method: "POST", body: "{}" });
    setConfirmDelete(undefined);
    if (action === "restore" || action === "accept") {
      switchTab("saved"); setHighlight(p.id); setQuery("");
    }
    setUndoId(action==="forget"?p.id:"");
    setNotice(action === "accept" ? "已记下这项关注。" : action === "dismiss" ? "已忽略这条建议。" : action === "forget" ? "已删除，7 天内可在「最近删除」恢复。" : "已恢复「" + itemName(p) + "」。");
  });

  const form = <form className="memory-form" aria-label={current ? "修改记忆" : "新增记忆"}
    onSubmit={e => { e.preventDefault(); void save(); }}>
    {!current && !data?.name && <div className="memory-kind" role="group" aria-label="记忆类型">
      <button type="button" disabled={busy} aria-pressed={isPreference} onClick={()=>setEditing("new")}>偏好</button>
      <button type="button" disabled={busy} aria-pressed={!isPreference} onClick={()=>setEditing("name")}>我的称呼</button>
    </div>}
    {isPreference && <label>名称<input autoFocus name="prefTopic" maxLength={100} value={draft.topic} disabled={busy} placeholder="例如报表格式"
      onChange={e => setDraft({ ...draft, topic: e.target.value })} /></label>}
    <label>{isPreference ? "内容" : current ? itemName(current) : "我的称呼"}<input autoFocus={!isPreference} name="prefValue" maxLength={editing==="name" || current?.kind==="name" ? 20 : 500}
      value={editing==="name"?handle:draft.value} disabled={busy} placeholder={isPreference ? "例如用 CSV，带表头" : undefined}
      onChange={e => editing==="name" ? setHandle(e.target.value) : setDraft({ ...draft, value: e.target.value })} /></label>
    {isPreference && !current?.sensitive && <div className="memory-kind" role="group" aria-label="使用范围">
      <button type="button" disabled={busy} aria-pressed={draft.use !== "交付"}
        onClick={()=>setDraft({...draft,use:current?.use==="生活"?"生活":"说话"})}>仅对话使用</button>
      <button type="button" disabled={busy} aria-pressed={draft.use === "交付"}
        onClick={()=>setDraft({...draft,use:"交付"})}>交办任务时也可用</button>
    </div>}
    {isPreference && <details className="memory-scope" open={!!current?.project}>
      <summary>{draft.project.trim() ? "仅用于「" + draft.project.trim() + "」" : "适用于全部项目 · 限定项目"}</summary>
      <label>适用项目<input name="prefProject" maxLength={200} value={draft.project} disabled={busy} placeholder="留空表示全部项目"
      onChange={e => setDraft({ ...draft, project: e.target.value })} /></label></details>}
    <div className="mb-line memory-actions">
      <button className="compact" type="button" onClick={() => setEditing(undefined)} disabled={busy}>取消</button>
      <button className="compact mb-primary" disabled={busy || (isPreference && !draft.topic.trim()) || !(editing==="name"?handle:draft.value).trim()}>{busy ? "保存中…" : "保存"}</button>
    </div>
  </form>;

  const source = (p: MemoryItemView) => <div className="memory-source">
    {p.status==="active" && <small>
      {p.kind==="preference" && (p.project ? "项目 " + p.project : "全部项目")}{p.kind==="preference" && " · "}
      {p.sensitive ? "仅主 Bot 可用" : p.kind==="preference" && p.use === "交付" ? "交办任务时可用" : "仅对话使用"} · {when(p.updatedAt)}
    </small>}
    {p.source === "chat" ? "来自对话" : p.source === "records" ? "来自任务记录" : "在设置中填写"}
    {p.missingSource && " · 原记录已找不到，记忆仍保留"}{p.quote && <details><summary>查看原话</summary>{p.quote}</details>}
  </div>;
  const renderItem = (p: MemoryItemView) => <li key={p.id} id={"mine-row-pref-" + p.id} tabIndex={-1}>
      <div className="memory-copy"><b>{itemName(p)}</b><span>{p.value}</span>{source(p)}</div>
      {confirmDelete === p.id ? <span className="memory-row-actions"><small>删除后不再使用，7 天内可恢复。</small>
        <button className="compact" onClick={() => setConfirmDelete(undefined)} disabled={busy}>取消</button>
        <button className="compact mb-primary" onClick={() => void changeStatus(p, "forget")} disabled={busy}>确认删除</button>
      </span> : <span className="memory-row-actions">
        <button className="text-link" onClick={() => startEdit(p)} disabled={busy || !!editing}>修改</button>
        {p.previousValue && p.previousValue !== p.value && p.kind !== "focus" &&
          <button className="text-link" onClick={() => { setNotice(""); void run(() => revoke(p.key)); }} disabled={busy || !!editing}>撤回上次修改</button>}
        <button className="text-link" onClick={() => { setNotice(""); setConfirmDelete(p.id); }} disabled={busy || !!editing}
          aria-label={(p.kind==="preference"?"删除偏好 ":"删除 ") + itemName(p)}>删除</button>
      </span>}
  </li>;

  return <div className="memory-settings mine-prefs">
    <header className="tool-header memory-head">
      <button className="text-link" type="button" onClick={back} aria-label="返回 Bot 设置"><Glyph name="right"/>Bot 设置</button>
      <h2>记忆</h2>
      {active && <TaskPreference area="plan" active refreshMemory={retry}/>}
    </header>
    <nav className="memory-tabs" aria-label="记忆分类">
      {tabs.map(([id,title,total])=>id==="suggestions" && !total && tab!==id ? null :
        <button type="button" key={id} id={"mine-row-"+id} aria-pressed={tab===id}
          onClick={()=>switchTab(id)}>{title}{!!total && <span>{total}</span>}</button>)}
    </nav>
    <div className="memory-tools">
      <label className="memory-search">
        <Glyph name="search"/>
        <input type="search" className="bh-search" aria-label="搜索记忆" value={query}
          disabled={tab==="saved" && !!editing}
          placeholder={tab==="habits"?"搜索决定、项目或选择":"搜索名称、内容或项目"}
          onChange={e=>{setQuery(e.target.value);setConfirmDelete(undefined);setHighlight("");}}/>
      </label>
      {tab==="saved" && !editing && <button className="compact mb-primary" onClick={()=>startEdit()} disabled={busy || !data}>
        <Glyph name="plus"/>新增记忆</button>}
    </div>
    {tab==="habits" ? <DecisionHabits name={name} query={query} habits={habits}/> : <>
      {editing && tab!=="saved" && <p className="mine-note">有未保存的记忆。<button className="text-link" onClick={()=>switchTab("saved")}>继续编辑</button></p>}
      {feedback || (notice && <p className="mine-note" role="status">{notice}
        {undoItem && <button className="text-link" disabled={busy} onClick={()=>void changeStatus(undoItem,"restore")}>撤回删除</button>}
      </p>)}
      {tab==="saved" && editing && form}
      {tab==="suggestions" && !!data?.candidates.length && <p className="mine-note">你选择记下后才会生效。</p>}
      {tab==="deleted" && !!data?.forgotten.length && <p className="mine-note">已删除的记忆不再使用，7 天内可以恢复。</p>}
      {data && !visible.length && !(tab==="saved" && visibleConstraints.length > 0) && !(tab==="saved" && editing) && <div className="memory-empty">
        <Glyph name={query ? "search" : "heart"}/>
        {query ? <><strong>没有匹配的记忆</strong><button className="text-link" onClick={()=>setQuery("")}>清除搜索</button></> :
          tab==="deleted" ? <strong>最近 7 天没有删除的记忆</strong> :
          tab==="suggestions" ? <strong>暂无记忆建议</strong> :
          <><strong>还没有保存的记忆</strong><span>可以在这里新增，也可以告诉 {name}「以后先说结论」。</span></>}
      </div>}
      {data && !(tab==="saved" && editing) && <Records key={JSON.stringify([tab,query,target,initialIndex])} items={visible} initialIndex={initialIndex}
        size={size} showPage hideSingle onPageChange={()=>setConfirmDelete(undefined)}>{page=>
        tab==="saved" ? <>
          {page.some(p=>p.kind!=="preference") && <ul className="memory-list" aria-label="称呼与关注">
            {page.filter(p=>p.kind!=="preference").map(renderItem)}</ul>}
          <ul className="memory-list" aria-label="偏好列表">{page.filter(p=>p.kind==="preference").map(renderItem)}</ul>
        </> : <ul className="memory-list" aria-label={tab==="suggestions"?"记忆建议列表":"最近删除列表"}>
          {page.map(p=><li key={p.id}>
            <div className="memory-copy"><b>{tab==="suggestions" ? p.topic : itemName(p)}</b><span>{p.value}</span>
              {tab==="suggestions" ? source(p) : <small>{p.project && "项目 " + p.project + " · "}{p.restoreBy && when(p.restoreBy) + " 前可恢复"}</small>}</div>
            {tab==="suggestions" ? <span className="memory-row-actions">
              <button className="text-link" disabled={busy || !!editing} onClick={()=>void changeStatus(p,"accept")}>记下</button>
              <button className="text-link" disabled={busy} onClick={()=>void changeStatus(p,"dismiss")}>不用记</button>
            </span> : <button className="text-link" disabled={busy || !!editing} onClick={()=>void changeStatus(p,"restore")}>恢复</button>}
          </li>)}
        </ul>}
      </Records>}
      {tab==="saved" && !editing && visibleConstraints.length > 0 && <details className="memory-rules" open>
        <summary>我的边界限制（{visibleConstraints.length}）</summary>
        <ul className="memory-list" aria-label="我的边界限制">
          {visibleConstraints.map(c => <li key={c.id}>
            <div className="memory-copy">
              <b>{CONSTRAINT_KIND_LABEL[c.kind] ?? c.kind} · {c.subject || "未指定对象"}</b>
              <div className="memory-source">
                <small>
                  {constraintScopeLabel(c)}
                  {c.expiresAt && " · " + when(c.expiresAt) + " 前有效"}
                  {" · "}{when(c.updatedAt)}
                </small>
                {c.quote && <details><summary>查看原话</summary>{c.quote}</details>}
              </div>
            </div>
            <span className="memory-row-actions">
              <button
                type="button"
                className="text-link"
                disabled={busy || revokingConstraintId === c.id}
                onClick={() => void handleRevokeConstraint(c)}
                aria-label={"撤回边界限制 " + (c.subject || CONSTRAINT_KIND_LABEL[c.kind])}
              >
                {revokingConstraintId === c.id ? "撤回中…" : "撤回"}
              </button>
            </span>
          </li>)}
        </ul>
      </details>}
    </>}
    <small className="memory-local">仅保存在这台电脑</small>
  </div>;
}

function DecisionHabits({ name, query, habits }: { name: string; query:string; habits:ReturnType<typeof useMemoryData<{items:DecisionPatternView[]}>> }) {
  const { data, busy, run, feedback } = habits;
  const patterns = data?.items.filter(v=>contains(query,actionLabel(v.pattern.action),scopeLabel(v.pattern.project),
    impactLabel(v.pattern.impact),v.streak.choice,...v.records.map(r=>r.choice)));
  const size = useSyncExternalStore(watchWindow,memoryPageSize);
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

  return <section className="memory-group" aria-label="习惯决定">
    <p className="mine-note">同类事情连续 3 次选择相同，第 4 次起 {name} 会在授权范围内沿用。</p>
    <details className="memory-rules">
      <summary>哪些情况会再问我？</summary>
      <p>换项目、改条件、撤回授权或改变选择后，次数会重新累计。扩权、修改告警标准或接收人、合并代码和生产发布，每次都要你确认。</p>
    </details>
    {feedback}
    {patterns?.length === 0 && <div className="memory-empty">{query ? "没有匹配的决定。" : "还没有可沿用的决定。"}</div>}
    <Records key={query} items={patterns ?? []} size={size} showPage hideSingle>{page=>
    <ul className="memory-list" aria-label="习惯决定列表">
      {page.map(v => <li key={v.digest} className="memory-pattern">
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
    </ul>}</Records>
  </section>;
}
