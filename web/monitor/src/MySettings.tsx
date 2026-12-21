import { GeneralSettingRow } from "./GeneralSettingRow";
import { Glyph } from "./Navigation";
import { SourceDetails } from "./SourceDetails";
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { MonitorApiError, monitorApi, request } from "./api";
import { cadence, startAction, watchReceipt, watchState } from "./watch-state";
import { SettingDialog } from "./SettingDialog";
import { ToolDirectory, ToolRecords, toolTitles, type ToolArea } from "./ToolDirectory";
import type { SubBotNavigation } from "./BotSettings";
import { ConnectionsPage, Routines } from "./BotHub";
import { SkillList, TaskPreference } from "./BotConfig";
import { MemorySettings } from "./MemorySettings";
import type { ChangeMeta, MySettingsView, PluginRowView, SettingAskView, SettingRowView, ToolRowView } from "./my-settings-contract";
import { mineHash, SETTINGS_PATH } from "./my-settings-contract";
import { pendingChanged } from "./pending-contract";
import { setSystemRing, systemRingOn } from "./ring";
import "./my-settings.css";

// D10「设置」 (design minePage) and the D8/D9 cards in the main session (design mineCard). Every row: the value,
// who changed it (你 / moni / 你同意的), when, the owner's words; 撤回 opens the one D5 revoke card with that row
// pinned (定法 14). Direct edits share the same checks and approval records as chat.

export const mineApi = {
  get: (signal?: AbortSignal) => request<MySettingsView>("/api/monitor/my-settings", signal ? { signal } : {}),
  asks: (signal?: AbortSignal) => request<{ items: SettingAskView[] }>("/api/monitor/setting-asks", signal ? { signal } : {}),
  answer: (id: string, yes: boolean) => request<{ notice: string; ask: SettingAskView }>(`/api/monitor/setting-asks/${encodeURIComponent(id)}/answer`,
    { method: "POST", body: JSON.stringify({ yes }) }),
  keys: (plugin: string, keys: Record<string, string>) => request<{ ok: boolean; status: string; read: number; reason: string | null }>(
    `/api/monitor/plugins/${encodeURIComponent(plugin)}/credentials`, { method: "POST", body: JSON.stringify({ keys }) }),
  trial: (plugin: string) => request<{ ok: boolean; read: number; reason: string | null }>(
    `/api/monitor/plugins/${encodeURIComponent(plugin)}/trial`, { method: "POST", body: "{}" }),
  install: (manifest: unknown) => request<{ kind: string; notice: string; askId?: string }>("/api/monitor/plugins", { method: "POST", body: JSON.stringify({ manifest }) }),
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
  const suffix = tail ? " · " + tail : "";
  if (m.revoked && !m.changeKey) return `你撤回了（${when(m.at)}）· 原来是「${m.what}」${suffix}`;
  return `${byText(m, name)} · ${when(m.at)}${m.words ? ` · 你的原话「${m.words}」` : ""}${suffix}`;
}

const standardSections = [
  ["settings", "通用", "sliders"], ["sources", "来源与通知", "plug"],
  ["tools", "工具", "wrench"], ["bot", "Bot 设置", "spark"],
] as const;
const personalSections = [
  standardSections[0], standardSections[3], standardSections[2], ["routines", "定时任务", "tasks"],
  ["sources", "来源与通知", "capabilities"],
] as const;
type Section = typeof personalSections[number][0] | "prefs" | "credentials";
const parentTab = (section:Section) => section==="prefs"?"bot":section==="credentials"?"tools":section;

// Read the hash and its history state together. During Back the browser switches
// history entries before hashchange, and a render in between must keep the directory mounted.
const readMineRoute = () => ({ hash: location.hash, fromApps: history.state?.fromApps === true });

function useMineTabs(ready: boolean, personal: boolean) {
  const sections = personal ? personalSections : standardSections;
  const [{ hash, fromApps }, setRoute] = useState(readMineRoute);
  const [, block, target] = hash.slice(1 + SETTINGS_PATH.length).split("/");
  // Keep existing bookmarks and OAuth return links in the same settings tab.
  const legacyApps = personal && block === "apps";
  const active: Section = block === "tools" && target === "endpoints" ? "bot" : legacyApps ? "tools" : block === "prefs" ? "prefs" :
    personal && block === "credentials" ? "credentials" : sections.find(([id]) => id === block)?.[0] ?? "settings";
  const row = legacyApps ? "apps" : target;
  const area: ToolArea | undefined = active !== "tools" || !row ? undefined :
    row === "skills" ? row : row === "apps" ? (personal ? "apps" : undefined) : "builtin";
  const general = active === "settings" || active === "sources" || area === "builtin";
  useEffect(() => {
    const changed = () => setRoute(readMineRoute());
    window.addEventListener("hashchange", changed);
    return () => window.removeEventListener("hashchange", changed);
  }, []);
  const panelReady = ready || !general || row === "builtin";
  const page = area ?? active;
  const positions = useRef<Partial<Record<Section | ToolArea, number>>>({});
  const lastPage = useRef(page);
  useLayoutEffect(() => {
    if (!panelReady) return;
    const panel = document.getElementById("mine-panel-" + active);
    const content = panel?.closest(".mine-content");
    const previous = lastPage.current;
    lastPage.current = page;
    if (content) content.scrollTop = positions.current[page] ?? 0;
    if (active==="tools" && (!area || row===area)) {
      const returning = !area && (previous==="skills" || previous==="apps" || previous==="builtin");
      const focus = returning ? "mine-row-"+previous : area==="apps" && previous==="credentials" ? "tool-vault" : area ? "tool-page-title" : "";
      if (focus) document.getElementById(focus)?.focus({preventScroll:true});
      return;
    }
    // Both the prototype's tool-api_call and the application's api_call identify the same row.
    const key = active === "tools" ? row?.replace(/^tool-/, "") : row;
    const el = key && document.getElementById("mine-row-" + rowId(key));
    if (!el || !panel?.contains(el)) return;
    for (let d = el.closest("details"); d; d = d.parentElement?.closest("details") ?? null) d.open = true;
    const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
    el.focus({ preventScroll: true });
    el.scrollIntoView({ block: "center", behavior: still ? "auto" : "smooth" });
    el.classList.add("role-flash");
    const timer = window.setTimeout(() => el.classList.remove("role-flash"), 1300);
    return () => { window.clearTimeout(timer); el.classList.remove("role-flash"); };
  }, [panelReady, active, row, area, page]);
  const select = (id: Section) => {
    if (id === active && !row) return;
    // Switching a local panel needs no workspace-wide refresh. Back and search still use hashchange.
    const openVault = id === "credentials" && area === "apps";
    history.pushState(openVault ? { fromApps: true } : null, "", mineHash(id));
    setRoute(readMineRoute());
  };
  function setMemoryPage(id: string) {
    history.replaceState(history.state, "", mineHash("prefs", id === "saved" ? undefined : id));
    setRoute(readMineRoute());
  }
  const vaultFromApps = active === "credentials" && fromApps;
  const leaveVault = () => {
    if (vaultFromApps) return history.back();
    // A direct link to the vault may not have a previous settings page.
    history.replaceState(null, "", mineHash("tools", "apps"));
    setRoute(readMineRoute());
  };
  const enterArea = (id: ToolArea) => {
    history.pushState({toolParent:"tools"}, "", mineHash("tools",id));
    setRoute(readMineRoute());
  };
  const leaveArea = () => {
    if (history.state?.toolParent === "tools") return history.back();
    // Bookmarks and search results may have no directory behind them.
    history.replaceState(null, "", mineHash("tools"));
    setRoute(readMineRoute());
  };
  const subBots: SubBotNavigation = {
    page: active === "bot" && (row === "subs" || row === "endpoints") ? row : undefined,
    go(next) {
      const depth = history.state?.botDepth ?? 0;
      const url = mineHash("bot", next);
      if (next === "endpoints" || (next === "subs" && row !== "endpoints")) {
        history.pushState({botDepth: depth + 1}, "", url);
      } else if (depth) {
        return history.go(next ? -1 : -depth);
      } else {
        // Direct links have no sub-Bot list in their history.
        history.replaceState(null, "", url);
      }
      setRoute(readMineRoute());
    },
  };
  const panel = (id: Section) => ({
    role:"tabpanel", id:"mine-panel-" + id, "aria-labelledby":"mine-h-" + parentTab(id), tabIndex:0, hidden:active !== id,
  });
  const rememberScroll = (top: number) => { positions.current[page] = top; };
  return { active, select, panel, rememberScroll, sections, area, row, setMemoryPage, subBots, enterArea, leaveArea, general, vaultFromApps, leaveVault };
}

function MineTabs({ active, select, sections }: Pick<ReturnType<typeof useMineTabs>, "active" | "select" | "sections">) {
  const [vertical, setVertical] = useState(() => matchMedia("(min-width: 860px)").matches);
  useEffect(() => {
    const wide = matchMedia("(min-width: 860px)");
    const sync = () => setVertical(wide.matches);
    wide.addEventListener("change", sync);
    return () => wide.removeEventListener("change", sync);
  }, []);
  const current = parentTab(active);
  return <header className="mine-tabs">
    <h1>设置</h1>
    <div role="tablist" aria-label="设置分类" aria-orientation={vertical ? "vertical" : "horizontal"}>
      {sections.map(([id, label, glyph], index) => <button key={id} type="button" role="tab" id={"mine-h-" + id}
        aria-controls={"mine-panel-" + (current===id?active:id)} aria-selected={current === id} tabIndex={current === id ? 0 : -1}
        onClick={() => select(id)} onKeyDown={e => {
          if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key) &&
              !(vertical && ["ArrowDown", "ArrowUp"].includes(e.key))) return;
          e.preventDefault();
          const next = e.key === "Home" ? 0 : e.key === "End" ? sections.length - 1 :
            (index + (e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : -1) + sections.length) % sections.length;
          const nextId = sections[next]![0];
          select(nextId);
          document.getElementById("mine-h-" + nextId)?.focus();
        }}><Glyph name={glyph} />{label}</button>)}
    </div>
  </header>;
}

export function MySettings({ personal, name, say, toMain, botSettings, onBotActive }: {
  personal:boolean;
  name: string;
  say: (text: string) => void;
  toMain: (askId?: string) => void;
  botSettings: (nav: SubBotNavigation) => ReactNode;
  onBotActive: (active: boolean) => void;
}) {
  const [systemRing, setRing] = useState(systemRingOn);
  const [view, setView] = useState<MySettingsView>();
  const [loadError, setLoadError] = useState("");
  const [busy, setBusy] = useState("");
  const [feedback, setFeedback] = useState<{ tab: Section; id: string; error?: string; note?: string }>();
  useEffect(() => {
    if (!feedback?.note) return;
    const timer = window.setTimeout(() => setFeedback(undefined), 4500);
    return () => window.clearTimeout(timer);
  }, [feedback]);
  const [askingPermission, setAskingPermission] = useState(false);
  const [ringError, setRingError] = useState("");
  const [tick, setTick] = useState(0);
  const [confirmOff, setConfirmOff] = useState<{ id: string; monitors: string[] }>();
  const [retryKeys, setRetryKeys] = useState<Record<string, string>>({});
  const installPanel = useRef<HTMLDetailsElement>(null);
  const submittedAsk = useRef<string | undefined>(undefined);
  const [manifest, setManifest] = useState("");
  const [manifestError, setManifestError] = useState("");
  const { active, select, panel, rememberScroll, sections, area, row, setMemoryPage, subBots, enterArea, leaveArea, general, vaultFromApps, leaveVault } = useMineTabs(!!view,personal);
  const directory = vaultFromApps ? "apps" : area;
  useEffect(() => {
    if (active !== "sources" || !submittedAsk.current || !view) return;
    const card = document.querySelector<HTMLElement>(`#mine-panel-sources [data-ask="${CSS.escape(submittedAsk.current)}"]`);
    if (!card) return;
    submittedAsk.current = undefined;
    if (installPanel.current) installPanel.current.open = false;
    card.focus({preventScroll:true});
    card.scrollIntoView({block:"nearest"});
  }, [active, view]);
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
    if (active !== "sources" && active !== "settings") return () => c.abort();
    const timer = window.setInterval(sync, 10000);
    document.addEventListener("visibilitychange", sync);
    return () => { c.abort(); clearInterval(timer); document.removeEventListener("visibilitychange", sync); };
  }, [tick, general, active, busy]);
  // Load each panel on first visit and keep drafts across tab switches.
  const [openedRoutines, setOpenedRoutines] = useState(false);
  useEffect(() => { if (active === "routines") setOpenedRoutines(true); }, [active]);
  const [openedPrefs, setOpenedPrefs] = useState(false);
  useEffect(() => { if (active === "prefs") setOpenedPrefs(true); }, [active]);
  const [openedBot, setOpenedBot] = useState(false);
  useEffect(() => {
    if (active !== "bot") return;
    setOpenedBot(true);
    onBotActive(true);
    return () => onBotActive(false);
  }, [active, onBotActive]);
  const refresh = () => setTick(t => t + 1);
  const setNote = (id: string, note: string) => setFeedback({ tab: active, id, note });
  const setError = (id: string, error: string) => setFeedback({ tab: active, id, error });
  const result = (id: string) => feedback?.tab === active && feedback.id === id
    ? feedback.error ? <small className="mine-fail" role="alert">{feedback.error}</small>
      : <small className="bot-saved" role="status">{feedback.note}</small> : null;
  const run = async <T,>(id: string, work: () => Promise<T>, done?: (r: T) => void) => {
    if (busy) return;
    setBusy(id); setFeedback(undefined);
    try { const response = await work(); done?.(response); }
    catch (e) { setError(id, problem(e)); }
    finally { setBusy(""); refresh(); }
  };
  const undo = (id: string, key: string | null | undefined) => key ? <button type="button" className="compact" disabled={!!busy}
    onClick={() => void run(id, () => mineApi.revoke(key), () => toMain())}>撤回</button> : null;
  const decision = (ask: SettingAskView) => <SettingAskCards key={ask.id} name={name} items={[ask]} load={async () => refresh()}
    openTask={() => toMain(ask.id)} notify={text => setNote(ask.objectKey, text)} inline />;
  const settingRow = (s: SettingRowView) => {
    const ask = view?.asks.find(a => a.id === s.waiting && a.status === "OPEN");
    return <GeneralSettingRow key={s.key} id={"mine-row-" + rowId(s.key)} row={s}
      meta={meta(s.last, name, s.pushed ? s.range : "")}
      undo={undo(s.key, s.last?.changeKey)} refresh={refresh} feedback={result(s.key)}
      waiting={ask ? decision(ask) : s.waiting ?
        <button className="text-link" onClick={() => toMain(s.waiting!)}>查看待确认的更改</button> : null} />;
  };

  const pluginRow = (p: PluginRowView) => {
    const off = p.status === "DISABLED";
    const ask = confirmOff?.id === p.id;
    const waiting = view?.asks.find(a => a.id === p.waiting && a.status === "OPEN");
    const draft = waiting?.stage === "draft";
    const watch = p.watch;
    const keying = waiting?.stage === "key" || waiting?.stage === "fail";
    const primary = watch && startAction(watch);
    const state = watch && watchState(watch);
    const connection = <small className="mine-meta">{p.reason ? `${p.reason} · ` : ""}
      {p.lastReadAt ? `试读成功于${when(p.lastReadAt)} · ` : ""}
      {!watch && p.monitors.length ? `${p.monitors.map(m => `「${m}」`).join("、")}在用它${off ? "，现在显示「数据中断」" : ""} · ` : ""}
      {meta(p.last, name, p.kind === "channel" ? "仅发送已授权的通知" : "只读")}</small>;
    const controls = <>
        {!ask && !waiting && undo(p.id, p.last?.changeKey)}
        {p.status === "ACTIVE" && !ask && !waiting && <button type="button" className="compact" disabled={!!busy} onClick={() => void run(p.id,
          () => mineApi.disable(p.id, false).catch(e => {
            // 定法 19: the server names the monitors that would stop ("会有 N 条监控不再提醒：a、b。").
            if (e instanceof MonitorApiError && e.status === 409) {
              setConfirmOff({ id: p.id, monitors: (/：(.+)。$/.exec(e.message)?.[1] ?? "").split("、").filter(Boolean) }); return;
            }
            throw e;
          }))}>停用</button>}
        {off && !waiting && <button type="button" className="compact" disabled={!!busy} onClick={() => void run(p.id, () => mineApi.enable(p.id), () => pendingChanged())}>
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
        </> : keying ? (waiting.stage === "key" && <small className="mine-meta">待填写密钥</small>) :
        p.status !== "NONE" && <>
          <b className="mine-value">{p.status === "TRIAL" ? (!p.hasKeys && p.needs.length ? "待填写密钥" : p.reason ? "试读失败" : "试用中")
            : p.status === "ACTIVE" ? (p.kind === "channel" ? "已启用" : draft ? "已连接 · 监控需要确认" : "已连接") : p.statusText}</b>
          {connection}
        </>}
        {waiting && !draft && decision(waiting)}
        {!waiting && p.status === "TRIAL" && <form className="inline-action mine-key" onSubmit={event => {
          event.preventDefault();
          const fields = Object.fromEntries(p.needs.map(n => [n, (retryKeys[keyField(p.id,n)] ?? "").trim()]));
          void run(p.id, () => p.needs.length ? mineApi.keys(p.id, fields) : mineApi.trial(p.id),
            () => setRetryKeys(k => clearKeys(k, p.id, p.needs)));
        }}>
          {p.needs.map(n => <label key={n}>{n}<input type="password" autoComplete="off" required
            value={retryKeys[keyField(p.id,n)] ?? ""} onChange={e => setRetryKeys({...retryKeys, [keyField(p.id,n)]: e.target.value})}/></label>)}
          <button className="compact" disabled={!!busy}>{p.needs.length ? "保存并试读一次" : "重新试读"}</button>
        </form>}
        {!waiting && result(p.id)}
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
              setNote(p.id, watchReceipt[primary.action]);
            });
          }}>{busy === p.id ? "处理中…" : primary.label}</button>}
        {watch && (!primary || loadError) && <a className="text-link" href={"#monitors/rules/" + watch.ruleId}>查看监控</a>}
        {!watch && draft && <a className="text-link" href="#monitors/rules">去确认监控</a>}
        {!watch && controls}
      </div>
    </div>;
  };

  const ringRow = <div className="mine-row mine-tool" id="mine-row-ring" tabIndex={-1}>
    <div className="grow"><div className="mine-name">系统通知</div>
      <small className="mine-meta">在这台电脑上提醒异常、恢复和需要你决定的事。</small>
      {ringError && <small role="alert" className="mine-fail">{ringError}</small>}</div>
    <button type="button" role="switch" className="mine-switch" aria-label="系统通知" aria-checked={systemRing}
      disabled={askingPermission} onClick={async () => {
        setAskingPermission(true);
        const next = await setSystemRing(!systemRing);
        setRing(next);
        setAskingPermission(false);
        setRingError(!systemRing && !next ? "未开启系统通知，请在浏览器里允许本站发送通知后重试。" : "");
      }} />
  </div>;
  const menu = (id: ToolArea, hint: string, icon: "wrench" | "spark" | "plug") =>
    <button type="button" id={"mine-row-" + id} className="tool-heading" aria-label={toolTitles[id]}
      aria-describedby={"tool-hint-" + id} onClick={() => enterArea(id)}>
      <span className="tool-mark"><Glyph name={icon} /></span>
      <span><strong>{toolTitles[id]}</strong><small id={"tool-hint-" + id}>{hint}</small></span>
      <Glyph name="right" />
    </button>;
  const settings = view?.settings ?? [];
  const limits = settings.filter(s => s.control?.kind === "limit");
  const monitors = settings.filter(s => s.key.startsWith("monitor.cadence_seconds:"));
  const regular = settings.filter(s => !s.key.startsWith("monitor.cadence_seconds:") && s.control?.kind !== "limit")
    .sort((a,b) => Number(b.control?.kind === "quiet") - Number(a.control?.kind === "quiet"));
  const loadStatus = <>
    {loadError && <p className="mb-error" role="alert">{loadError}
      <button className="compact" onClick={() => setTick(t => t + 1)}>重试</button></p>}
    {!view && !loadError && <p role="status">正在读取…</p>}
  </>;
  return <section className="panel mine-page" aria-label="设置">
    <MineTabs sections={sections} active={active} select={select} />
    <div className="mine-content" onScroll={event => rememberScroll(event.currentTarget.scrollTop)}><div className="mine-wrap">
    {(active === "settings" || active === "sources") && loadStatus}
    {view && <>
    {active === "settings" && view.quietNow && <p className="mine-note">现在是安静时段，告警、审核和澄清问题仍会提醒。</p>}
    <section className="mine-block" {...panel("settings")}>
      <section className="mine-group"><h2>通知与巡检</h2>
        <div className="mine-rows">{ringRow}{regular.map(settingRow)}</div>
      </section>
      <TaskPreference area="idle" active={active==="settings"}/>
      {!!limits.length && <section className="mine-group"><h2>每日用量上限</h2>
        <div className="mine-rows">{limits.map(settingRow)}</div>
      </section>}
      {!!monitors.length && <section className="mine-group"><h2>监控频率</h2>
        <div className="mine-rows">{monitors.map(settingRow)}</div>
      </section>}
    </section>
    <section className="mine-block" {...panel("sources")}>
      {(["source", "channel"] as const).map(kind => {
        const rows = view.plugins.filter(p => p.kind === kind);
        return <section className="mine-group" key={kind}>
          <div className="mb-line"><h2>{kind === "source" ? "数据来源" : "通知渠道"}</h2>
            {kind === "source" && <button className="compact ghost add-source" onClick={()=>say("帮我关注")}><Glyph name="plus"/>添加监控</button>}
          </div>
          {rows.length ? <div className="mine-rows">{rows.map(pluginRow)}</div>
            : kind === "source" ? <p className="mine-note">告诉 {name} 想关注什么，确认范围后再接入。</p>
              : <p className="mine-note">提醒会发到主会话。暂未连接其他通知渠道。</p>}
        </section>;
      })}
      <details className="mine-install" ref={installPanel}><summary>高级接入 · 插件配置</summary>
        <form className="inline-action" onSubmit={e => {
          e.preventDefault();
          let parsed: unknown;
          try { parsed = JSON.parse(manifest); } catch { setManifestError("这不是一份 JSON 配置。"); return; }
          void run("install", () => mineApi.install(parsed), out => {
            if (out.askId) {
              submittedAsk.current = out.askId;
              setManifest("");
              pendingChanged();
            } else setNote("install", out.notice);
          });
        }}><label>插件配置<textarea value={manifest} rows={6} spellCheck={false} aria-invalid={!!manifestError} disabled={busy === "install"} onChange={e => {
            setManifest(e.target.value);
            setManifestError("");
            if (feedback?.id === "install") setFeedback(undefined);
          }}
          placeholder='{"id":"github","name":"GitHub","version":1,"kind":"source","adapter":"http_poll",…}' /></label>
          {manifestError && <small className="mine-fail" role="alert">{manifestError}</small>}
          <button className="mb-primary compact" disabled={!!busy || !manifest.trim()}>提交审核</button>
          <small>仅接受 JSON 配置，不执行代码。</small>{result("install")}</form></details></section>
    </>}
    <section className="mine-block" {...panel("tools")}>
      {!area && !vaultFromApps && <>
        {menu("builtin", `管理 ${name} 和子 Bot 的权限`, "wrench")}
        {menu("skills", "查看日常协助和监控核验插件", "spark")}
        {personal && menu("apps", "连接应用，管理授权和安全凭证", "plug")}
      </>}
      {directory && <ToolDirectory key={directory === "builtin" ? row : directory} area={directory} back={leaveArea}>
        {term => directory === "skills" ? <div className="bot-config bh-page"><SkillList term={term}/></div>
          : directory === "apps" ? <ConnectionsPage openVault={() => select("credentials")} term={term}/>
          : <>
            {loadStatus}
            {view && <BuiltinTools view={view} name={name} term={term} target={row?.replace(/^tool-/, "") ?? ""}
              busy={!!busy} result={result} toggle={t=>void run(t.name,()=>mineApi.tool(t.name,!t.off))}/>}
          </>}
      </ToolDirectory>}
    </section>
    {personal && <>
      <section className="mine-block" {...panel("credentials")}>
        {active==="credentials" && <ConnectionsPage name={name} back={leaveVault}/>}
      </section>
      <section className="mine-block" {...panel("routines")}>
        {(active==="routines" || openedRoutines) && <div className="bot-config bh-page"><Routines active={active==="routines"} target={active==="routines" ? row : undefined}/></div>}
      </section>
    </>}
    <section className="mine-block" {...panel("prefs")}>
      {(active === "prefs" || openedPrefs) && <MemorySettings name={name} active={active === "prefs"}
        row={active==="prefs" ? row : undefined} navigate={setMemoryPage} back={()=>{
          select("bot");requestAnimationFrame(()=>document.querySelector<HTMLButtonElement>("#mine-panel-bot .bc-memory")?.focus());
        }}
        revoke={async key => { await mineApi.revoke(key); toMain(); }} />}
    </section>
    <section className="mine-block" {...panel("bot")}>
      {(active === "bot" || openedBot) && botSettings(subBots)}
    </section>
  </div></div></section>;
}

type Builtin = ToolRowView | MySettingsView["resident"][number];

function BuiltinTools({view,name,term,target,busy,result,toggle}: {
  view:MySettingsView; name:string; term:string; target:string; busy:boolean;
  result:(id:string)=>ReactNode; toggle:(tool:ToolRowView)=>void;
}) {
  const [selected,select] = useState("");
  const matches = (t:Builtin) => [t.name,t.label,"use" in t ? t.use : ""].join(" ").toLowerCase().includes(term);
  const tools = view.tools.filter(matches);
  const groups = [
    { title: term ? "可调整权限" : "常用工具", rows: term ? tools : tools.filter(t=>t.main) },
    { title: "其他工具", rows: term ? [] : tools.filter(t=>!t.main) },
    { title: "始终可用", rows: view.resident.filter(matches), fixed: true },
  ];
  const items = groups.flatMap<Builtin>(g=>g.rows);
  const adjustable = view.tools.find(t=>t.name===selected);
  const current = adjustable ?? view.resident.find(t=>t.name===selected);
  const row = (t:Builtin) => <li className="mine-tool" key={t.name} id={"mine-row-"+rowId(t.name)} tabIndex={-1}>
    <button type="button" className="tool-open" aria-haspopup="dialog" aria-label={"查看"+t.label} onClick={()=>select(t.name)}>
      <span className="tool-copy"><strong>{t.label}</strong>
        {"use" in t && t.use!==t.label && <small>{t.use}</small>}
      </span><Glyph name="right"/>
    </button>
    {"off" in t && <button type="button" className="mine-switch" role="switch" aria-checked={!t.off} disabled={busy}
      aria-label={"允许使用"+t.label} onClick={()=>toggle(t)}/>}
    {result(t.name)}
  </li>;
  return <div className="bot-config builtin-tools">
    {!items.length && <p className="mine-note" role="status">{term ? "没有匹配的工具。" : "暂无内置工具。"}</p>}
    <ToolRecords key={term} items={items} initialIndex={term ? 0 : items.findIndex(t=>t.name===target)}>
      {page=>groups.map(({title,rows,fixed})=>{
        const visible = rows.filter(t=>page.includes(t));
        return visible.length > 0 && <section key={title} className={"tool-section"+(fixed?" mine-resident":"")}>
          <h3>{title}</h3>
          <ul className="mine-rows">{visible.map(row)}</ul>
        </section>;
      })}
    </ToolRecords>
    {current && <SettingDialog title={current.label} close={()=>select("")}>
      {adjustable && adjustable.use!==current.label && <p className="tool-description">{adjustable.use}</p>}
      <dl className="tool-facts">
        <dt>权限</dt><dd>{adjustable ? adjustable.off ? "已关闭" : "已开启" : "始终可用"}</dd>
        <dt>工具名</dt><dd><code>{current.name}</code></dd>
        {adjustable?.last && <><dt>上次修改</dt><dd>{meta(adjustable.last,name,"")}</dd></>}
      </dl>
      <p className="mine-note">{adjustable
        ? `关闭后，${name} 和子 Bot 都不能使用这项工具。任务需要时会先问你。`
        : "这是基础工具，无需单独开启。"}</p>
    </SettingDialog>}
  </div>;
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

export function SettingAskCards({ name, openTask, items, load, notify, inline }: ReturnType<typeof useSettingAsks> & {
  inline?: boolean; name: string; openTask: (taskId: string) => void; notify: (text: string, ask: SettingAskView) => void;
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
      if (r.notice && r.ask && r.ask.status !== "OPEN" && (inline || r.ask.reason !== r.notice)) notify(r.notice, r.ask);
      setTold(t => ({ ...t, [a.id]: r.notice ?? (r.ok ? `装好了${r.read ? `，试读读到 ${r.read} 条` : ""}。` : `试读没读到：${r.reason}`) })); return true; }
    catch (e) { setError(x => ({ ...x, [a.id]: problem(e) })); }
    finally { setBusy(""); focus.current = a.id; void load(); pendingChanged(); }
  };
  // Keep repository names and request URLs intact when the owner renames moni.
  const assistantText = (text:string) => text.replace(/(?<![a-zA-Z0-9_./-])moni(?![a-zA-Z0-9_./-])/g, () => name);
  return <div className="task-confirms mine-cards">{visible.map(a => {
    const keying = a.stage === "key" || a.stage === "fail";
    // Roles review P2-11: the stage title (定法 20: 等你填钥匙 / 试读失败：原因 / 草稿等你审) is the server's, the same everywhere.
    const head = a.title;
    const budget = inline && a.kind === "budget.raise";
    const summary = <>
      {a.said && <p className="said">{assistantText(a.said)}</p>}
      {a.lines.map((l, i) => <p key={i} className="mine-line">{l.head && <b>{l.head}</b>}{assistantText(l.text)}</p>)}
    </>;
    return <section key={a.id} data-ask={a.id} tabIndex={-1} className={"task-confirm mine-card" + (a.kind === "tool.blocked" ? " access-card" : "") + (a.categories.includes("alert.criteria.change") ? " critical" : "")}
      aria-label={"审核 · " + head}>
      {budget ? <p className="mine-line">{a.words && <>你说「{a.words}」。</>}提高上限可能增加用量和费用。选「{a.no}」会保留当前上限。</p> :
        !(inline && keying) && <>
          <header className="mb-line"><strong>{head}</strong><small>审核 · {new Date(a.createdAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false })}</small></header>
          {summary}
        </>}
      {a.stage === "fail" && a.reason && <div className="mine-fail" role="alert">{inline && a.reason}尚未启用，请核对后再试。</div>}
      {/* 定法 20 stage 3b: still this one thing; the card to answer is the monitor draft's own review card. */}
      {a.stage === "draft" && <p className="mine-line">试读已通过，定时检查尚未开始。<a className="text-link" href="#monitors/rules">确认并开始监控</a></p>}
      {/* 定法 20 (roles review P1-4): 先不装 / 先不建 ends this one thing at any stage. */}
      {a.stage === "draft" && <div className="mb-options">
        <button className="compact" disabled={!!busy} onClick={() => void act(a, () => mineApi.answer(a.id, false))}>{a.no}</button></div>}
      {a.stage === "ask" && <div className="mb-options">
        <button className="mb-primary compact" disabled={!!busy} onClick={() => void act(a, () => mineApi.answer(a.id, true))}>{a.yes}</button>
        <button className="compact" disabled={!!busy} onClick={() => void act(a, () => mineApi.answer(a.id, false))}>{a.no}</button>
        {a.taskId && <button className="text-link" onClick={() => openTask(a.taskId!)}>看子会话</button>}</div>}
      {keying && <form className="inline-action mine-key" onSubmit={e => {
        e.preventDefault();
        const filled = Object.fromEntries(a.needs.map(n => [n, (keys[keyField(a.id,n)] ?? "").trim()]));
        if (Object.values(filled).some(v => !v)) { setError(x => ({ ...x, [a.id]: `请先填上 ${a.needs.join("、")}。` })); return; }
        void act(a, () => a.needs.length ? mineApi.keys(a.objectKey, filled) : mineApi.trial(a.objectKey)).then(ok => { if (ok) setKeys(k=>clearKeys(k,a.id,a.needs)); });
      }}>{a.needs.map(n => <label key={n}>{n}<input type="password" autoComplete="off" spellCheck={false} value={keys[keyField(a.id,n)] ?? ""}
        onChange={e => setKeys(k => ({ ...k, [keyField(a.id,n)]: e.target.value }))} /></label>)}
        <small>{a.needs.length>0 && <>密钥仅保存在本机，{name} 看不到原文。</>}{a.kind === "channel.add" ? "保存后将发送一条测试通知。" : a.gapId && "试读成功后还需确认监控范围。"}</small>
        <div className="mb-options">
          <button className="mb-primary compact" disabled={!!busy}>{busy === a.id ? "正在验证…" : !a.needs.length ? "重新试读" : a.kind === "channel.add" ? "保存并发送测试通知" : a.stage === "fail" ? "更换密钥并重试" : "保存并试读一次"}</button>
          <button type="button" className="compact" disabled={!!busy} onClick={() => void act(a, () => mineApi.answer(a.id, false))}>{a.no}</button>
        </div></form>}
      {!inline && a.stage !== "fail" && told[a.id] && <p className="task-picked" role="status">{told[a.id]}</p>}
      {a.facts.length > 0 && <SourceDetails label="看详情">{inline && (keying || budget) && summary}<dl className="mine-facts">{a.facts.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{assistantText(v)}</dd></div>)}</dl>
        {a.manifest != null && <SourceDetails label="看原始 manifest"><pre className="mine-manifest" tabIndex={0} aria-label="原始 manifest">{JSON.stringify(a.manifest, null, 2)}</pre></SourceDetails>}
        {!inline && a.kind !== "tool.blocked" && <p><a className="text-link" href={mineHash(a.kind === "budget.raise" || a.kind === "cadence.change" ? "settings" : "sources", rowId(a.objectKey))}>在设置里看</a></p>}</SourceDetails>}
      {error[a.id] && <p className="mb-error" role="alert">{error[a.id]}</p>}
    </section>;
  })}</div>;
}
