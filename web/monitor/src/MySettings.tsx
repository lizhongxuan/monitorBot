import { SourceDetails } from "./SourceDetails";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { MonitorApiError, monitorApi, request } from "./api";
import { cadence, startAction, watchReceipt, watchState } from "./watch-state";
import { ToolEndpoints } from "./ToolEndpoints";
import { MemorySettings } from "./MemorySettings";
import type { ChangeMeta, MySettingsView, PluginRowView, SettingAskView, SettingRowView, ToolRowView } from "./my-settings-contract";
import { mineHash, SETTINGS_PATH } from "./my-settings-contract";
import { pendingChanged } from "./pending-contract";
import { setSystemRing, systemRingOn } from "./ring";
import "./my-settings.css";

// D10「设置」 (design minePage) and the D8/D9 cards in the main session (design mineCard). Every row: the value,
// who changed it (你 / moni / 你同意的), when, the owner's words; 撤回 opens the one D5 revoke card with that row
// pinned (定法 14). 改 goes back to the main session with a sentence to finish: flexibility comes from talking.

export const mineApi = {
  get: (signal?: AbortSignal) => request<MySettingsView>("/api/monitor/my-settings", signal ? { signal } : {}),
  asks: (signal?: AbortSignal) => request<{ items: SettingAskView[] }>("/api/monitor/setting-asks", signal ? { signal } : {}),
  answer: (id: string, yes: boolean) => request<{ notice: string; ask: SettingAskView }>(`/api/monitor/setting-asks/${encodeURIComponent(id)}/answer`,
    { method: "POST", body: JSON.stringify({ yes }) }),
  keys: (plugin: string, keys: Record<string, string>) => request<{ ok: boolean; status: string; read: number; reason: string | null }>(
    `/api/monitor/plugins/${encodeURIComponent(plugin)}/credentials`, { method: "POST", body: JSON.stringify({ keys }) }),
  trial: (plugin: string) => request<{ ok: boolean; read: number; reason: string | null }>(
    `/api/monitor/plugins/${encodeURIComponent(plugin)}/trial`, { method: "POST", body: "{}" }),
  install: (manifest: unknown) => request<{ kind: string; notice: string }>("/api/monitor/plugins", { method: "POST", body: JSON.stringify({ manifest }) }),
  disable: (plugin: string, confirm: boolean) => request<{ what: string }>(`/api/monitor/plugins/${encodeURIComponent(plugin)}/disable`,
    { method: "POST", body: JSON.stringify(confirm ? { confirm } : {}) }),
  enable: (plugin: string) => request<{ ok?: boolean; reason?: string | null; notice?: string }>(`/api/monitor/plugins/${encodeURIComponent(plugin)}/enable`, { method: "POST", body: "{}" }),
  tool: (name: string, off: boolean) => request<{ what: string }>(`/api/monitor/tools/${encodeURIComponent(name)}/switch`, { method: "POST", body: JSON.stringify({ off }) }),
  revoke: (key: string) => request<{ chatId: string; cardId: string }>("/api/monitor/my-settings/revoke", { method: "POST", body: JSON.stringify({ key }) }),
};

const problem = (e: unknown) => e instanceof MonitorApiError || e instanceof Error ? e.message : "没有成功，请再试一次。";
const when = (iso: string) => {
  const d = new Date(iso), today = new Date().toDateString() === d.toDateString();
  return (today ? "今天 " : `${d.getMonth() + 1}/${d.getDate()} `) + d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
};
// Multiple connections can ask for similarly named fields in the same form list.
const keyField = (id: string, field: string) => JSON.stringify([id, field]);
function clearKeys(keys: Record<string,string>, id: string, fields: string[]) {
  const remaining = { ...keys };
  for (const field of fields) delete remaining[keyField(id,field)];
  return remaining;
}

const rowId = (key: string) => key.replace(/[^a-z0-9_-]/gi, "_");
const byText = (m: ChangeMeta, name: string) => m.by === "moni" ? `${name} 改的` : m.by === "agreed" ? "你同意的" : "你改的";

/** 「设置」 meta line: who, when, the owner's words; or that it was taken back. */
function meta(m: ChangeMeta | null, name: string, tail: string) {
  if (!m) return tail;
  if (m.revoked && !m.changeKey) return `你撤回了（${when(m.at)}）· 原来是「${m.what}」 · ${tail}`;
  return `${byText(m, name)} · ${when(m.at)}${m.words ? ` · 你的原话「${m.words}」` : ""} · ${tail}`;
}

const sections = [
  ["settings", "通用"], ["sources", "数据来源和通知渠道"], ["tools", "工具"], ["prefs", "偏好"], ["bot", "Bot 设置"],
] as const;
type Section = typeof sections[number][0];

function useMineTabs(ready: boolean) {
  const [hash, setHash] = useState(() => location.hash);
  const [, block, row] = hash.slice(1 + SETTINGS_PATH.length).split("/");
  const active = sections.find(([id]) => id === block)?.[0] ?? "settings";
  useEffect(() => {
    const changed = () => setHash(location.hash);
    window.addEventListener("hashchange", changed);
    return () => window.removeEventListener("hashchange", changed);
  }, []);
  const panelReady = ready || active === "bot" || active === "prefs";
  useEffect(() => {
    if (!panelReady) return;
    const panel = document.getElementById("mine-panel-" + active);
    const content = panel?.closest(".mine-content");
    if (content) content.scrollTop = 0;
    // Both the prototype's tool-api_call and the application's api_call identify the same row.
    const key = active === "tools" ? row?.replace(/^tool-/, "") : row;
    const el = key && document.getElementById("mine-row-" + rowId(key));
    if (!el || !panel?.contains(el)) {
      document.getElementById("mine-h-" + active)?.focus({preventScroll:true});
      return;
    }
    const more = el.closest("details");
    if (more) more.open = true;
    const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
    el.focus({ preventScroll: true });
    el.scrollIntoView({ block: "center", behavior: still ? "auto" : "smooth" });
    el.classList.add("role-flash");
    const timer = window.setTimeout(() => el.classList.remove("role-flash"), 1300);
    return () => { window.clearTimeout(timer); el.classList.remove("role-flash"); };
  }, [panelReady, active, row]);
  const select = (id: Section) => {
    if (id === active && !row) return;
    // Switching a local panel needs no workspace-wide refresh. Back and search still use hashchange.
    history.pushState(null, "", mineHash(id));
    setHash(location.hash);
  };
  const panel = (id: Section) => ({
    role:"tabpanel", id:"mine-panel-" + id, "aria-labelledby":"mine-h-" + id, tabIndex:0, hidden:active !== id,
  });
  return { active, select, panel };
}

function MineTabs({ active, select }: Pick<ReturnType<typeof useMineTabs>, "active" | "select">) {
  return <header className="mine-tabs">
    <h1 className="sr-only">设置</h1>
    <div role="tablist" aria-label="设置分类">
      {sections.map(([id, label], index) => <button key={id} type="button" role="tab" id={"mine-h-" + id}
        aria-controls={"mine-panel-" + id} aria-selected={active === id} tabIndex={active === id ? 0 : -1}
        onClick={() => select(id)} onKeyDown={e => {
          if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
          e.preventDefault();
          const next = e.key === "Home" ? 0 : e.key === "End" ? sections.length - 1 :
            (index + (e.key === "ArrowRight" ? 1 : -1) + sections.length) % sections.length;
          select(sections[next]![0]);
        }}>{label}</button>)}
    </div>
  </header>;
}

export function MySettings({ name, say, toMain, botSettings, onBotActive }: {
  name: string;
  say: (text: string) => void;
  toMain: (askId?: string) => void;
  botSettings: ReactNode;
  onBotActive: (active: boolean) => void;
}) {
  const [systemRing, setRing] = useState(systemRingOn);
  const [view, setView] = useState<MySettingsView>();
  const [loadError, setLoadError] = useState("");
  const [busy, setBusy] = useState("");
  const [feedback, setFeedback] = useState<{ tab: Section; error?: string; note?: string }>();
  const [ringError, setRingError] = useState("");
  const [openedEndpoints, setOpenedEndpoints] = useState(false);
  const [tick, setTick] = useState(0);
  const [confirmOff, setConfirmOff] = useState<{ id: string; monitors: string[] }>();
  const [keys, setKeys] = useState<Record<string, string>>({});
  const [manifest, setManifest] = useState("");
  const [toolQuery, setToolQuery] = useState("");
  const [manifestError, setManifestError] = useState("");
  const { active, select, panel } = useMineTabs(!!view);
  useEffect(()=>{
    const reset=()=>{if(location.hash.startsWith(mineHash("tools")+"/"))setToolQuery("");};
    window.addEventListener("hashchange",reset);
    return ()=>window.removeEventListener("hashchange",reset);
  },[]);
  const general = active !== "bot" && active !== "prefs";
  useEffect(() => {
    if (!general || busy) return;
    const c = new AbortController();
    let loading = false;
    const load = async () => {
      if (loading || c.signal.aborted) return;
      loading = true;
      try {
        const next = await mineApi.get(c.signal);
        if (!c.signal.aborted) { setView(next); setLoadError(""); }
      } catch (e) {
        if (!c.signal.aborted) setLoadError(problem(e));
      } finally { loading = false; }
    };
    void load();
    const sync = () => { if (!document.hidden) void load(); };
    if (active !== "sources") return () => c.abort();
    const timer = window.setInterval(sync, 10000);
    document.addEventListener("visibilitychange", sync);
    return () => { c.abort(); clearInterval(timer); document.removeEventListener("visibilitychange", sync); };
  }, [tick, general, active, busy]);
  // Load each panel on first visit and keep drafts across tab switches.
  const [openedPrefs, setOpenedPrefs] = useState(false);
  useEffect(() => { if (active === "prefs") setOpenedPrefs(true); }, [active]);
  const [openedBot, setOpenedBot] = useState(false);
  useEffect(() => {
    if (active !== "bot") return;
    setOpenedBot(true);
    onBotActive(true);
    return () => onBotActive(false);
  }, [active, onBotActive]);
  const setError = (error: string) => setFeedback({ tab: active, error });
  const setNote = (note: string) => setFeedback({ tab: active, note });
  const run = async (id: string, work: () => Promise<unknown>, done?: (r: unknown) => void) => {
    if (busy) return;
    setBusy(id); setFeedback(undefined);
    try { const r = await work(); done?.(r); } catch (e) { setError(problem(e)); } finally { setBusy(""); setTick(t => t + 1); }
  };
  const undo = (key: string | null | undefined) => key ? <button type="button" className="compact" disabled={!!busy}
    onClick={() => void run(key, () => mineApi.revoke(key), () => toMain())}>撤回</button> : null;
  const change = (text: string) => <button type="button" className="compact ghost" onClick={() => say(text)}>修改</button>;
  const waitBadge = (id: string | null) => id ? <button type="button" className="text-link" onClick={()=>toMain(id)}>查看待确认的更改</button> : null;

  const SAY: Record<string, string> = { "patrol.interval_seconds": "巡检改成每 ", "notice.quiet_hours": "安静时段改成 ", "model.daily_limit": "模型每天最多 ",
    "task.daily_limit": "一天最多开 ", "triage.per_rule_day": "每条规则每天细查 " };
  const settingRow = (s: SettingRowView) => <div className="mine-row" id={"mine-row-" + rowId(s.key)} tabIndex={-1} key={s.key}>
    <div className="grow"><div className="mine-name"><span>{s.name}</span>{waitBadge(s.waiting)}</div>
      <b className="mine-value">{s.value}{s.isDefault && !s.pushed ? "（默认）" : ""}</b>
      <small className="mine-meta">{s.pushed ? s.range : meta(s.last, name, s.isDefault ? s.range : `默认 ${s.defaultText}，${s.range}`)}</small></div>
    <div className="mine-acts">{s.pushed || s.waiting ? null : <>{undo(s.last?.changeKey)}{change(SAY[s.key] ?? `${s.name.replace(/多久查一次$/, "")}每 `)}</>}</div>
  </div>;

  const pluginRow = (p: PluginRowView) => {
    const off = p.status === "DISABLED";
    const ask = confirmOff?.id === p.id;
    const waiting = view?.asks.find(a => a.id === p.waiting && a.status === "OPEN");
    const draft = waiting?.stage === "draft";
    const watch = p.watch;
    const primary = watch && startAction(watch);
    const state = watch && watchState(watch);
    const connection = <small className="mine-meta">{p.reason ? `${p.reason} · ` : ""}
      {p.lastReadAt ? `试读成功于${when(p.lastReadAt)} · ` : ""}
      {!watch && p.monitors.length ? `${p.monitors.map(m => `「${m}」`).join("、")}在用它${off ? "，现在显示「数据中断」" : ""} · ` : ""}
      {meta(p.last, name, p.kind === "channel" ? "仅发送已授权的通知" : "只读")}</small>;
    const controls = <>
        {undo(p.last?.changeKey)}
        {p.status === "ACTIVE" && !ask && <button type="button" className="compact" disabled={!!busy} onClick={() => void run(p.id,
          () => mineApi.disable(p.id, false).catch(e => {
            // 定法 19: the server names the monitors that would stop ("会有 N 条监控不再提醒：a、b。").
            if (e instanceof MonitorApiError && e.status === 409) {
              setConfirmOff({ id: p.id, monitors: (/：(.+)。$/.exec(e.message)?.[1] ?? "").split("、").filter(Boolean) }); return;
            }
            throw e;
          }))}>停用</button>}
        {off && <button type="button" className="compact" disabled={!!busy} onClick={() => void run(p.id, () => mineApi.enable(p.id),
          r => { const x = r as { notice?: string; ok?: boolean; reason?: string | null }; setNote(x.notice ?? (x.ok ? `${p.name} 重新接上了。` : `试读没读到：${x.reason}`)); })}>
          {p.kind === "channel" ? `再发到${p.name}` : "重新启用"}</button>}
    </>;
    return <div className="mine-row" id={"mine-row-" + rowId(p.id)} tabIndex={-1} key={p.id}>
      <div className="grow">
        <div className="mine-name"><span>{watch ? "GitHub · "+watch.repo : p.name}</span></div>
        {watch && state ? <>
          <b className="mine-value">{loadError ? "暂时无法确认监控状态" :
            `已连接 · ${state.title === "尚未开始" ? "监控未开启" : state.title}`}</b>
          {!loadError && <>
            {watch.rule === "PENDING" && <span className="mine-meta">先确认提醒条件，再决定是否允许定时采集。</span>}
            {watch.collection === "PENDING" && watch.rule === "APPROVED" && <span className="mine-meta">试读成功，尚未允许定时采集。</span>}
            <span className="mine-meta">{cadence(watch.seconds)}匿名读取{watch.branch ? watch.branch+" 分支" : "默认分支"}的最新提交编号。首次只记录，变化时在应用内提醒。</span>
            {watch.checkedAt && <span className="mine-meta">上次检查成功于{when(watch.checkedAt)}{watch.sha && ` · ${watch.sha.slice(0,10)}`}</span>}
            {state.tone==="error" && <span className="mine-meta">{state.note}</span>}
          </>}
          <details className="mine-connection">
            <summary>连接详情</summary>
            {connection}
            <div className="mine-acts">{controls}</div>
          </details>
        </> : <>
          <b className="mine-value">{p.status === "TRIAL" ? (!p.hasKeys && p.needs.length ? "待填写密钥" : p.reason ? "试读失败" : "试用中")
            : p.status === "ACTIVE" ? (p.kind === "channel" ? "已启用" : draft ? "已连接 · 监控需要确认" : "已连接") : p.statusText}</b>
          {connection}
        </>}
        {p.status === "TRIAL" && !p.hasKeys && p.needs.length > 0 && <form className="inline-action mine-key" onSubmit={e => {
          e.preventDefault();
          const filled = Object.fromEntries(p.needs.map(n => [n, (keys[keyField(p.id,n)] ?? "").trim()]));
          if (Object.values(filled).some(v => !v)) { setError(`请先填上 ${p.needs.join("、")}。`); return; }
          void run(p.id, () => mineApi.keys(p.id, filled), r => { const x = r as { ok: boolean; read: number; reason: string | null };
            setNote(x.ok ? `${p.name} 装好了${x.read ? `，试读读到 ${x.read} 条` : ""}。` : `试读没读到：${x.reason}`); setKeys(k=>clearKeys(k,p.id,p.needs)); });
        }}>{p.needs.map(n => <label key={n}>{n}<input type="password" autoComplete="off" spellCheck={false} value={keys[keyField(p.id,n)] ?? ""}
          onChange={e => setKeys(k => ({ ...k, [keyField(p.id,n)]: e.target.value }))} /></label>)}
          <button className="mb-primary compact" disabled={!!busy}>保存并试读一次</button>
          <small>密钥仅保存在本机，Bot 无法查看原文。</small></form>}
        {ask && <div className="inline-action mine-confirm" role="group" aria-label="确认停用">
          <p>会有 {confirmOff!.monitors.length} 条监控不再提醒：{confirmOff!.monitors.join("、")}。它们会显示「数据中断」，规则不删，撤回就能接上。</p>
          <div className="mb-options"><button className="mb-primary compact" disabled={!!busy}
            onClick={() => void run(p.id, () => mineApi.disable(p.id, true), () => setConfirmOff(undefined))}>确认停用</button>
            <button className="compact" onClick={() => setConfirmOff(undefined)}>先不停用</button></div></div>}
      </div>
      <div className="mine-acts">
        {watch && primary && !loadError && !ask && <button type="button" className="mb-primary compact"
          key={primary.action} disabled={!!busy} onClick={event=>{
            if (event.detail > 1) return;
            void run(p.id, () => monitorApi.watchAction(watch.ruleId,watch.revision,primary.action), () => {
              pendingChanged();
              setNote(watchReceipt[primary.action]);
            });
          }}>{busy === p.id ? "处理中…" : primary.label}</button>}
        {watch && (!primary || loadError) && <a className="text-link" href={"#monitors/rules/" + watch.ruleId}>查看监控</a>}
        {!watch && draft && <a className="text-link" href="#monitors/rules">去确认监控</a>}
        {waiting && (waiting.stage === "ask" || waiting.stage === "fail" || (waiting.stage === "key" && !p.needs.length)) && <button type="button" className="compact" onClick={()=>toMain(waiting.id)}>查看待确认事项</button>}
        {!watch && controls}
      </div>
    </div>;
  };

  const toolRow = (t: ToolRowView) => <div className="mine-row mine-tool" id={"mine-row-" + rowId(t.name)} tabIndex={-1} key={t.name}>
    <div className="grow"><div className="mine-name">{t.label}</div>
      {t.use && t.use !== t.label && <small className="mine-meta">{t.use}</small>}
      {t.last && <small className="mine-meta">{byText(t.last, name)} · {when(t.last.at)}{t.last.words && ` · 你的原话「${t.last.words}」`}</small>}
    </div>
    <div className="mine-acts">
      {t.off && undo(t.last?.changeKey)}
      <button type="button" className="mine-switch" role="switch" aria-checked={!t.off} disabled={!!busy} aria-label={`允许使用${t.label}`}
        onClick={() => void run(t.name, () => mineApi.tool(t.name, !t.off))}>{t.off ? "已关闭" : "已开启"}</button>
    </div>
  </div>;

  const ringRow = <div className="mine-row" id="mine-row-ring" tabIndex={-1} key="ring">
    <div className="grow"><div className="mine-name">通知方式</div>
      <b className="mine-value">{systemRing ? "标签页计数和系统通知" : "仅标签页计数"}</b>
      <small className="mine-meta">系统通知只提醒监控异常、恢复和需要你决定的事。安静时段仅提醒异常和待决定事项。</small>
      {ringError && <small role="alert" className="mine-fail">{ringError}</small>}</div>
    <div className="mine-acts"><button type="button" className="compact" onClick={async () => {
      const next = await setSystemRing(!systemRing);
      setRing(next);
      setRingError(!systemRing && !next ? "未开启系统通知，请检查浏览器的通知权限。" : "");
    }}>{systemRing ? "关闭系统通知" : "开启系统通知"}</button></div>
  </div>;
  const term=toolQuery.trim().toLowerCase();
  const visibleTools = view?.tools.filter(t => term ? [t.name,t.label,t.use].join(" ").toLowerCase().includes(term) : t.main || t.off) ?? [];
  const otherTools = term ? [] : view?.tools.filter(t => !t.main && !t.off) ?? [];
  const settingRows = (view?.settings ?? []).flatMap(s => s.key === "notice.quiet_hours" ? [settingRow(s), ringRow] : [settingRow(s)]);
  if (view && !view.settings.some(s => s.key === "notice.quiet_hours")) settingRows.push(ringRow);
  return <section className="panel mine-page" aria-label="设置">
    <MineTabs active={active} select={select} />
    <div className="mine-content"><div className="mine-wrap">
    {general && loadError && <p className="mb-error" role="alert">{loadError}
      <button className="compact" onClick={() => setTick(t => t + 1)}>重试</button></p>}
    {general && !view && !loadError && <p role="status">正在读取…</p>}
    {feedback?.tab === active && feedback.error && <p className="mb-error" role="alert">{feedback.error}</p>}
    {feedback?.tab === active && feedback.note && <p className="bot-saved" role="status">{feedback.note}</p>}
    {view && <>
    {active === "settings" && view.quietNow && <p className="mine-note">现在是安静时段，告警、审核和澄清问题仍会提醒。</p>}
    <section className="mine-block" {...panel("settings")}>
      <div className="mine-rows">{settingRows}</div></section>
    <section className="mine-block" {...panel("sources")}>
      {(["source", "channel"] as const).map(kind => {
        const rows = view.plugins.filter(p => p.kind === kind);
        return <section className="mine-group" key={kind}>
          <h2>{kind === "source" ? "数据来源" : "通知渠道"}</h2>
          {rows.length ? <div className="mine-rows">{rows.map(pluginRow)}</div>
            : kind === "source" ? <p className="mine-note">还没有数据来源。告诉 {name} 想关注什么，确认范围后再接入。{" "}
              <button className="text-link" onClick={()=>say("帮我关注")}>添加监控</button></p>
              : <p className="mine-note">还没有额外的通知渠道，提醒显示在主会话。</p>}
        </section>;
      })}
      <details className="mine-install"><summary>通过插件配置添加</summary>
        <form className="inline-action" onSubmit={e => {
          e.preventDefault();
          let parsed: unknown;
          try { parsed = JSON.parse(manifest); } catch { setManifestError("这不是一份 JSON 配置。"); return; }
          void run("install", () => mineApi.install(parsed), r => { setNote((r as { notice: string }).notice); setManifest(""); });
        }}><label>插件配置<textarea value={manifest} rows={6} spellCheck={false} aria-invalid={!!manifestError} onChange={e => { setManifest(e.target.value); setManifestError(""); }}
          placeholder='{"id":"github","name":"GitHub","version":1,"kind":"source","adapter":"http_poll",…}' /></label>
          {manifestError && <small className="mine-fail" role="alert">{manifestError}</small>}
          <button className="mb-primary compact" disabled={!!busy || !manifest.trim()}>提交审核</button>
          <small>仅接受 JSON 配置，不执行代码。</small></form></details></section>
    <section className="mine-block" {...panel("tools")}>
      <p className="mine-note">关闭后，{name} 和子 Bot 都不能使用该工具。进行中的任务需要时会停下来问你。</p>
      <div className="tool-lookup">
        <input type="search" aria-label="搜索可开关的工具" placeholder="搜索工具名称或用途" value={toolQuery}
          onChange={e=>setToolQuery(e.target.value)} onKeyDown={e=>{if(e.key==="Escape")setToolQuery("");}}/>
        {term && <button className="text-link" onClick={()=>setToolQuery("")}>清除筛选</button>}
      </div>
      {term && !visibleTools.length && <p className="mine-note" role="status">没有匹配的可开关工具。</p>}
      {!!visibleTools.length && <div className="mine-rows">{visibleTools.map(toolRow)}</div>}
      {!!otherTools.length && <details className="mine-install mine-more"><summary>其他工具（{otherTools.length}）</summary>
        <div className="mine-rows">{otherTools.map(toolRow)}</div></details>}
      <details className="mine-install mine-resident"><summary>始终可用（{view.resident.length}）</summary>
        <ul>{view.resident.map(r => <li key={r.name}>{r.label}</li>)}</ul></details>
      <details className="mine-install" onToggle={e => { if (e.currentTarget.open) setOpenedEndpoints(true); }}>
        <summary id="mine-row-endpoints">子 Bot 可调的接口</summary>
        {openedEndpoints && <ToolEndpoints />}
      </details>
    </section>
    </>}
    <section className="mine-block" {...panel("prefs")}>
      {(active === "prefs" || openedPrefs) && <MemorySettings name={name} active={active === "prefs"}
        revoke={async key => { await mineApi.revoke(key); toMain(); }} />}
    </section>
    <section className="mine-block" {...panel("bot")}>
      {(active === "bot" || openedBot) && botSettings}
    </section>
  </div></div></section>;
}

// The conversation and the review list share one snapshot, including while a card is being answered.
export function useSettingAsks(enabled: boolean, lastMessage?: string) {
  const [items, setItems] = useState<SettingAskView[]>([]);
  const revision = useRef(0);
  const load = useCallback(async (signal?: AbortSignal) => {
    const current = ++revision.current;
    try {
      const result = await mineApi.asks(signal);
      if (!signal?.aborted && current === revision.current) setItems(result.items);
    } catch { /* keep the most recent snapshot */ }
  }, []);
  useEffect(() => {
    if (!enabled) return;
    const c = new AbortController();
    void load(c.signal);
    const timer = window.setInterval(() => { if (document.visibilityState === "visible") void load(c.signal); }, 15_000);
    return () => { c.abort(); window.clearInterval(timer); };
  }, [enabled, lastMessage, load]);
  return {items, load};
}

export function SettingAskCards({ name, openTask, items, load, notify }: ReturnType<typeof useSettingAsks> & {
  name: string; openTask: (taskId: string) => void; notify: (text: string) => void;
}) {
  const [busy, setBusy] = useState("");
  const [error, setError] = useState<Record<string, string>>({});
  const [told, setTold] = useState<Record<string, string>>({});
  const [keys, setKeys] = useState<Record<string, string>>({});
  const focus = useRef<string>("");
  useEffect(() => { if (focus.current) { (document.querySelector(`[data-ask="${focus.current}"]`) as HTMLElement | null)?.focus(); focus.current = ""; } }, [items]);
  // Only open stages keep a form. The workspace lists the final decision with all other receipts.
  const visible = items.filter(a => a.status === "OPEN");
  if (!visible.length) return null;
  const act = async (a: SettingAskView, work: () => Promise<{ notice?: string } | unknown>) => {
    if (busy) return;
    setBusy(a.id); setError(e => ({ ...e, [a.id]: "" }));
    try { const r = await work() as { notice?: string; ok?: boolean; reason?: string | null; read?: number; ask?: SettingAskView };
      if (r.notice && r.ask && r.ask.status !== "OPEN" && r.ask.reason !== r.notice) notify(r.notice);
      setTold(t => ({ ...t, [a.id]: r.notice ?? (r.ok ? `装好了${r.read ? `，试读读到 ${r.read} 条` : ""}。` : `试读没读到：${r.reason}`) })); }
    catch (e) { setError(x => ({ ...x, [a.id]: problem(e) })); }
    finally { setBusy(""); focus.current = a.id; void load(); pendingChanged(); }
  };
  // Keep repository names and request URLs intact when the owner renames moni.
  const assistantText = (text:string) => text.replace(/(?<![a-zA-Z0-9_./-])moni(?![a-zA-Z0-9_./-])/g, () => name);
  return <div className="task-confirms mine-cards">{visible.map(a => {
    const keying = a.stage === "key" || a.stage === "fail";
    // Roles review P2-11: the stage title (定法 20: 等你填钥匙 / 试读失败：原因 / 草稿等你审) is the server's, the same everywhere.
    const head = a.title;
    return <section key={a.id} data-ask={a.id} tabIndex={-1} className={"task-confirm mine-card" + (a.kind === "tool.blocked" ? " access-card" : "") + (a.categories.includes("alert.criteria.change") ? " critical" : "")}
      aria-label={"审核 · " + head}>
      <header className="mb-line"><strong>{head}</strong><small>审核 · {new Date(a.createdAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false })}</small></header>
      {a.said && <p className="said">{assistantText(a.said)}</p>}
      {a.lines.map((l, i) => <p key={i} className="mine-line">{l.head && <b>{l.head}</b>}{assistantText(l.text)}</p>)}
      {a.stage === "fail" && a.reason && <div className="notice mine-fail" role="alert">{a.reason}数据源尚未启用，请核对后再试。</div>}
      {/* 定法 20 stage 3b: still this one thing; the card to answer is the monitor draft's own review card. */}
      {a.stage === "draft" && <p className="mine-line">试读已通过，定时检查尚未开始。<a className="text-link" href="#monitors/rules">确认并开始监控</a></p>}
      {/* 定法 20 (roles review P1-4): 先不装 / 先不建 ends this one thing at any stage. */}
      {(keying || a.stage === "draft") && <div className="mb-options">
        <button className="compact" disabled={!!busy} onClick={() => void act(a, () => mineApi.answer(a.id, false))}>{a.no}</button></div>}
      {a.stage === "ask" && <div className="mb-options">
        <button className="mb-primary compact" disabled={!!busy} onClick={() => void act(a, () => mineApi.answer(a.id, true))}>{a.yes}</button>
        <button className="compact" disabled={!!busy} onClick={() => void act(a, () => mineApi.answer(a.id, false))}>{a.no}</button>
        {a.taskId && <button className="text-link" onClick={() => openTask(a.taskId!)}>看子会话</button>}</div>}
      {keying && <form className="inline-action mine-key" onSubmit={e => {
        e.preventDefault();
        const filled = Object.fromEntries(a.needs.map(n => [n, (keys[keyField(a.id,n)] ?? "").trim()]));
        if (Object.values(filled).some(v => !v)) { setError(x => ({ ...x, [a.id]: `请先填上 ${a.needs.join("、")}。` })); return; }
        void act(a, () => a.needs.length ? mineApi.keys(a.objectKey, filled) : mineApi.trial(a.objectKey)).then(() => setKeys(k=>clearKeys(k,a.id,a.needs)));
      }}>{a.needs.map(n => <label key={n}>{n}<input type="password" autoComplete="off" spellCheck={false} value={keys[keyField(a.id,n)] ?? ""}
        onChange={e => setKeys(k => ({ ...k, [keyField(a.id,n)]: e.target.value }))} /></label>)}
        <button className="mb-primary compact" disabled={!!busy}>{!a.needs.length ? "重新试读" : a.stage === "fail" ? "换这把钥匙再试" : "保存并试读一次"}</button>
        <small>试读成功后仍需审核才能启用监控。{a.needs.length>0 && <>钥匙只存在这台电脑，{name} 看不到原文。</>}</small></form>}
      {told[a.id] && <p className="task-picked" role="status">{told[a.id]}</p>}
      {a.facts.length > 0 && <SourceDetails label="看详情"><dl className="mine-facts">{a.facts.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{assistantText(v)}</dd></div>)}</dl>
        {a.manifest != null && <SourceDetails label="看原始 manifest"><pre className="mine-manifest" tabIndex={0} aria-label="原始 manifest">{JSON.stringify(a.manifest, null, 2)}</pre></SourceDetails>}
        {a.kind !== "tool.blocked" && <p><a className="text-link" href={mineHash("sources")}>在设置里看</a></p>}</SourceDetails>}
      {error[a.id] && <p className="mb-error" role="alert">{error[a.id]}</p>}
    </section>;
  })}</div>;
}
