import { SourceDetails } from "./SourceDetails";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { MonitorApiError, request } from "./api";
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
const rowId = (key: string) => key.replace(/[^a-z0-9_-]/gi, "_");
const byText = (m: ChangeMeta, name: string) => m.by === "moni" ? `${name} 改的` : m.by === "agreed" ? "你同意的" : "你改的";

/** 「设置」 meta line: who, when, the owner's words; or that it was taken back. */
function meta(m: ChangeMeta | null, name: string, tail: string) {
  if (!m) return `没改过 · ${tail}`;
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
  const panelReady = ready || active === "bot";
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
  toMain: () => void;
  botSettings: ReactNode;
  onBotActive: (active: boolean) => void;
}) {
  const [systemRing, setRing] = useState(systemRingOn);
  const [view, setView] = useState<MySettingsView>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [note, setNote] = useState("");
  const [tick, setTick] = useState(0);
  const [confirmOff, setConfirmOff] = useState<{ id: string; monitors: string[] }>();
  const [keys, setKeys] = useState<Record<string, string>>({});
  const [manifest, setManifest] = useState("");
  useEffect(() => {
    const c = new AbortController();
    mineApi.get(c.signal).then(v => { setView(v); setError(""); }, e => { if (!c.signal.aborted) setError(problem(e)); });
    return () => c.abort();
  }, [tick]);
  const { active, select, panel } = useMineTabs(!!view);
  // Defer the Bot directory request until first use, then keep unsaved edits across tab switches.
  const [openedBot, setOpenedBot] = useState(false);
  useEffect(() => {
    if (active !== "bot") return;
    setOpenedBot(true);
    onBotActive(true);
    return () => onBotActive(false);
  }, [active, onBotActive]);
  const run = async (id: string, work: () => Promise<unknown>, done?: (r: unknown) => void) => {
    if (busy) return;
    setBusy(id); setError(""); setNote("");
    try { const r = await work(); done?.(r); } catch (e) { setError(problem(e)); } finally { setBusy(""); setTick(t => t + 1); }
  };
  const undo = (key: string | null | undefined) => key ? <button type="button" className="compact" disabled={!!busy}
    onClick={() => void run(key, () => mineApi.revoke(key), () => toMain())}>撤回</button> : null;
  const change = (text: string) => <button type="button" className="compact ghost" onClick={() => say(text)}>改</button>;
  const waitBadge = (id: string | null) => id ? <span className="mine-wait">待审核</span> : null;

  const SAY: Record<string, string> = { "patrol.interval_seconds": "巡检改成每 ", "notice.quiet_hours": "安静时段改成 ", "model.daily_limit": "模型每天最多 ",
    "task.daily_limit": "一天最多开 ", "triage.per_rule_day": "每条规则每天细查 " };
  const settingRow = (s: SettingRowView) => <div className="mine-row" id={"mine-row-" + rowId(s.key)} tabIndex={-1} key={s.key}>
    <div className="grow"><div className="mine-name"><span>{s.name}</span>{waitBadge(s.waiting)}</div>
      <b className="mine-value">{s.value}{s.isDefault && !s.pushed ? "（默认）" : ""}</b>
      <small className="mine-meta">{s.pushed ? s.range : meta(s.last, name, `默认${/^\d/.test(s.defaultText) ? " " : ""}${s.defaultText}，${s.range}`)}</small></div>
    <div className="mine-acts">{s.pushed ? null : <>{undo(s.last?.changeKey)}{change(SAY[s.key] ?? `${s.name.replace(/多久查一次$/, "")}每 `)}</>}</div>
  </div>;

  const pluginRow = (p: PluginRowView) => {
    const off = p.status === "DISABLED";
    const ask = confirmOff?.id === p.id;
    return <div className="mine-row" id={"mine-row-" + rowId(p.id)} tabIndex={-1} key={p.id}>
      <div className="grow"><div className="mine-name"><span>{p.name} · {p.kind === "channel" ? "通知渠道" : "数据来源"}</span>{waitBadge(p.waiting)}</div>
        <b className="mine-value">{p.statusText}</b>
        <small className="mine-meta">{p.reason ? `${p.reason} · ` : ""}{p.lastReadAt ? `上次读到 ${when(p.lastReadAt)} · ` : ""}
          {p.monitors.length ? `${p.monitors.map(m => `「${m}」`).join("、")}在用它${off ? "，现在显示「数据中断」" : ""} · ` : ""}
          {meta(p.last, name, p.kind === "channel" ? "只有服务端的告知路径能发，子 Bot 发不了" : "只读")}</small>
        {p.status === "TRIAL" && !p.hasKeys && p.needs.length > 0 && <form className="inline-action mine-key" onSubmit={e => {
          e.preventDefault();
          const filled = Object.fromEntries(p.needs.map(n => [n, (keys[p.id + n] ?? "").trim()]));
          if (Object.values(filled).some(v => !v)) { setError(`请先填上 ${p.needs.join("、")}。`); return; }
          void run(p.id, () => mineApi.keys(p.id, filled), r => { const x = r as { ok: boolean; read: number; reason: string | null };
            setNote(x.ok ? `${p.name} 装好了${x.read ? `，试读读到 ${x.read} 条` : ""}。` : `试读没读到：${x.reason}`); setKeys({}); });
        }}>{p.needs.map(n => <label key={n}>{n}<input type="password" autoComplete="off" spellCheck={false} value={keys[p.id + n] ?? ""}
          onChange={e => setKeys(k => ({ ...k, [p.id + n]: e.target.value }))} /></label>)}
          <button className="mb-primary compact" disabled={!!busy}>保存并试读一次</button>
          <small>钥匙只存在这台电脑，{name} 和子 Bot 看不到原文。读到了才算装好。</small></form>}
        {ask && <div className="inline-action mine-confirm" role="group" aria-label="确认停用">
          <p>会有 {confirmOff!.monitors.length} 条监控不再提醒：{confirmOff!.monitors.join("、")}。它们会显示「数据中断」，规则不删，撤回就能接上。你亲手点的就算确认，不再出卡。</p>
          <div className="mb-options"><button className="mb-primary compact" disabled={!!busy}
            onClick={() => void run(p.id, () => mineApi.disable(p.id, true), () => setConfirmOff(undefined))}>确认停用</button>
            <button className="compact" onClick={() => setConfirmOff(undefined)}>先不停用</button></div></div>}
      </div>
      <div className="mine-acts">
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
        {p.status === "NONE" && p.waiting && <button type="button" className="compact" onClick={toMain}>去那张卡</button>}
      </div>
    </div>;
  };

  const toolRow = (t: ToolRowView) => <div className="mine-row" id={"mine-row-" + rowId(t.name)} tabIndex={-1} key={t.name}>
    <div className="grow"><div className="mine-name"><span>{t.label}</span><code>{t.name}</code></div>
      <small className="mine-meta">{t.use}<br />{t.last ? `${t.off ? "关着" : "开着"} · ${byText(t.last, name)} · ${when(t.last.at)}${t.last.words ? ` · 你的原话「${t.last.words}」` : ""}` : "开着 · 没改过"}</small></div>
    <div className="mine-acts">
      <button type="button" className="mine-switch" role="switch" aria-checked={t.off} disabled={!!busy} aria-label={`不让 ${name} 用：${t.label}`}
        aria-describedby={"mine-sub-" + t.name} onClick={() => void run(t.name, () => mineApi.tool(t.name, !t.off))}>不让 {name} 用</button>
      {t.off && undo(t.last?.changeKey)}
      <small className="mine-sub" id={"mine-sub-" + t.name}>它派的子 Bot 也用不了</small>
    </div>
  </div>;

  // Design (mine 「响」是什么): what 响 means is a row of the 设置 list, right after 安静时段, with its own button.
  const ringRow = <div className="mine-row" id="mine-row-ring" tabIndex={-1} key="ring">
    <div className="grow"><div className="mine-name"><span>「响」是什么</span></div>
      <b className="mine-value">标签页标题显示件数{systemRing ? "，并弹系统通知" : ""}</b>
      <small className="mine-meta">你在别的窗口时，新来的事会让标签页标题显示件数：告警、审核和澄清问题、一行告知都算。安静时段里只有告警、审核和澄清问题响，一行告知不响
        {systemRing ? "" : " · 系统通知要你点一次「也弹系统通知」：浏览器会问一次「允许显示通知吗」，你点允许才会弹"}</small></div>
    <div className="mine-acts"><button type="button" className="compact" aria-pressed={systemRing} onClick={() => void setSystemRing(!systemRing).then(setRing)}>
      {systemRing ? "不弹系统通知" : "也弹系统通知"}</button></div>
  </div>;
  const settingRows = (view?.settings ?? []).flatMap(s => s.key === "notice.quiet_hours" ? [settingRow(s), ringRow] : [settingRow(s)]);
  if (view && !view.settings.some(s => s.key === "notice.quiet_hours")) settingRows.push(ringRow);
  return <section className="panel mine-page" aria-label="设置">
    <MineTabs active={active} select={select} />
    <div className="mine-content"><div className="mine-wrap">
    {!view && active !== "bot" && (error
      ? <p className="mb-error" role="alert">{error}<button className="text-link" onClick={() => setTick(t => t + 1)}>重试</button></p>
      : <p role="status">正在读取…</p>)}
    {view && <>
    {active === "settings" && view.quietNow && <p className="mine-note">现在是安静时段，告警、审核和澄清问题仍会提醒。</p>}
    {active !== "bot" && error && <p className="mb-error" role="alert">{error}</p>}
    {active !== "bot" && note && <p className="bot-saved" role="status">{note}</p>}
    <section className="mine-block" {...panel("settings")}>
      <div className="mine-rows">{settingRows}</div></section>
    <section className="mine-block" {...panel("sources")}>
      <p className="mine-note">插件只是一份配置，不带代码。装插件、加通知渠道每次都要你点头。停用只能是你的意思，{name} 和子 Bot 自己停不了。</p>
      <div className="mine-rows">{view.plugins.length ? view.plugins.map(pluginRow) : <p className="mine-note">还没装插件。跟 {name} 说「帮我盯 GitHub 提交」或「告警也发我飞书」，或在下面贴一份插件配置。</p>}</div>
      <details className="mine-install"><summary>贴一份插件配置（manifest）来装</summary>
        <form className="inline-action" onSubmit={e => {
          e.preventDefault();
          let parsed: unknown;
          try { parsed = JSON.parse(manifest); } catch { setError("这不是一份 JSON 配置。"); return; }
          void run("install", () => mineApi.install(parsed), r => { setNote((r as { notice: string }).notice); setManifest(""); });
        }}><label>插件配置<textarea value={manifest} rows={6} spellCheck={false} onChange={e => setManifest(e.target.value)}
          placeholder='{"id":"github","name":"GitHub","version":1,"kind":"source","adapter":"http_poll",…}' /></label>
          <button className="mb-primary compact" disabled={!!busy || !manifest.trim()}>出装插件卡</button>
          <small>只认规定的字段，不跑任何代码。装不装由你在卡上决定。</small></form></details></section>
    <section className="mine-block" {...panel("tools")}>
      <p className="mine-note">只有一种开关：不让 {name} 用。关了以后 {name} 找不到它，它派的子 Bot 也用不了；正在跑的任务用到它会停下来问你。重新开启需要你亲自点审核卡或这里的开关。</p>
      <div className="mine-rows">{view.tools.filter(t => t.main || t.off).map(toolRow)}</div>
      {view.tools.some(t => !t.main && !t.off) && <details className="mine-install mine-more"><summary>其他工具（{view.tools.filter(t => !t.main && !t.off).length} 个）</summary>
        <div className="mine-rows">{view.tools.filter(t => !t.main && !t.off).map(toolRow)}</div></details>}
      <div className="mine-resident"><p className="mine-note">下面这几个 {name} 天天用，不能关：</p>
        <ul>{view.resident.map(r => <li key={r.name}><span>{r.label}</span><small>常用，不能关</small></li>)}</ul></div></section>
    <section className="mine-block" {...panel("prefs")}>
      <MemorySettings name={name} mode="prefs" revoke={key => void run(key, () => mineApi.revoke(key), () => toMain())} /></section>
    </>}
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

export function SettingAskCards({ name, openTask, items, load }: ReturnType<typeof useSettingAsks> & { name: string; openTask: (taskId: string) => void }) {
  const [busy, setBusy] = useState("");
  const [error, setError] = useState<Record<string, string>>({});
  const [told, setTold] = useState<Record<string, string>>({});
  const [keys, setKeys] = useState<Record<string, string>>({});
  const focus = useRef<string>("");
  useEffect(() => { if (focus.current) { (document.querySelector(`[data-ask="${focus.current}"]`) as HTMLElement | null)?.focus(); focus.current = ""; } }, [items]);
  // Keep a short receipt in place after a click, without replaying historical forms on every visit.
  const visible = items.filter(a => a.status === "OPEN" || told[a.id]);
  if (!visible.length) return null;
  const act = async (a: SettingAskView, work: () => Promise<{ notice?: string } | unknown>) => {
    if (busy) return;
    setBusy(a.id); setError(e => ({ ...e, [a.id]: "" }));
    try { const r = await work() as { notice?: string; ok?: boolean; reason?: string | null; read?: number };
      setTold(t => ({ ...t, [a.id]: r.notice ?? (r.ok ? `装好了${r.read ? `，试读读到 ${r.read} 条` : ""}。` : `试读没读到：${r.reason}`) })); }
    catch (e) { setError(x => ({ ...x, [a.id]: problem(e) })); }
    finally { setBusy(""); focus.current = a.id; void load(); pendingChanged(); }
  };
  return <div className="task-confirms mine-cards">{visible.map(a => {
    const open = a.status === "OPEN", keying = open && (a.stage === "key" || a.stage === "fail");
    // Roles review P2-11: the stage title (定法 20: 等你填钥匙 / 试读失败：原因 / 草稿等你审) is the server's, the same everywhere.
    const head = a.title;
    if (!open) return <p key={a.id} className="task-confirm ended" tabIndex={-1} data-ask={a.id} role="status"><strong>{head}</strong><span>{told[a.id]}</span></p>;
    return <section key={a.id} data-ask={a.id} tabIndex={-1} className={"task-confirm mine-card" + (a.kind === "tool.blocked" ? " access-card" : "") + (a.categories.includes("alert.criteria.change") ? " critical" : "")}
      aria-label={"审核 · " + head}>
      <header className="mb-line"><strong>{head}</strong><small>审核 · {new Date(a.createdAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false })}</small></header>
      {a.said && <p className="said">{a.said.replaceAll("moni", name)}</p>}
      {a.lines.map((l, i) => <p key={i} className="mine-line">{l.head && <b>{l.head}</b>}{l.text.replaceAll("moni", name)}</p>)}
      {a.stage === "fail" && a.reason && <div className="notice mine-fail" role="alert">{a.reason}插件留在试用（TRIAL），这件还在等你。</div>}
      {/* 定法 20 stage 3b: still this one thing; the card to answer is the monitor draft's own review card. */}
      {a.stage === "draft" && <p className="mine-line">插件装好了。监控草稿审过，这件就完成。<a className="text-link" href="#monitors/rules">去审监控草稿</a></p>}
      {/* 定法 20 (roles review P1-4): 先不装 / 先不建 ends this one thing at any stage. */}
      {(keying || a.stage === "draft") && <div className="mb-options">
        <button className="compact" disabled={!!busy} onClick={() => void act(a, () => mineApi.answer(a.id, false))}>{a.no}</button></div>}
      {a.stage === "ask" && <div className="mb-options">
        <button className="mb-primary compact" disabled={!!busy} onClick={() => void act(a, () => mineApi.answer(a.id, true))}>{a.yes}</button>
        <button className="compact" disabled={!!busy} onClick={() => void act(a, () => mineApi.answer(a.id, false))}>{a.no}</button>
        {a.taskId && <button className="text-link" onClick={() => openTask(a.taskId!)}>看子会话</button>}</div>}
      {keying && <form className="inline-action mine-key" onSubmit={e => {
        e.preventDefault();
        const filled = Object.fromEntries(a.needs.map(n => [n, (keys[a.id + n] ?? "").trim()]));
        if (Object.values(filled).some(v => !v)) { setError(x => ({ ...x, [a.id]: `请先填上 ${a.needs.join("、")}。` })); return; }
        void act(a, () => mineApi.keys(a.objectKey, filled)).then(() => setKeys({}));
      }}>{a.needs.map(n => <label key={n}>{n}<input type="password" autoComplete="off" spellCheck={false} value={keys[a.id + n] ?? ""}
        onChange={e => setKeys(k => ({ ...k, [a.id + n]: e.target.value }))} /></label>)}
        <button className="mb-primary compact" disabled={!!busy}>{a.stage === "fail" ? "换这把钥匙再试" : "保存并试读一次"}</button>
        <small>试读只读一次，不建监控、不发提醒。读到了才算装好（ACTIVE）。钥匙只存在这台电脑，{name} 看不到原文。</small></form>}
      {told[a.id] && <p className="task-picked" role="status">{told[a.id]}</p>}
      {a.facts.length > 0 && <SourceDetails label="看详情"><dl className="mine-facts">{a.facts.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v.replaceAll("moni", name)}</dd></div>)}</dl>
        {a.manifest != null && <SourceDetails label="看原始 manifest"><pre className="mine-manifest" tabIndex={0} aria-label="原始 manifest">{JSON.stringify(a.manifest, null, 2)}</pre></SourceDetails>}
        {a.kind !== "tool.blocked" && <p><a className="text-link" href={mineHash("sources")}>在设置里看</a></p>}</SourceDetails>}
      {error[a.id] && <p className="mb-error" role="alert">{error[a.id]}</p>}
    </section>;
  })}</div>;
}
