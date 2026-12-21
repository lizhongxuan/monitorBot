import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { emptyEndpoint, ToolEndpoints } from "./ToolEndpoints";
import { Dialog, Glyph } from "./Navigation";
import { request } from "./api";
import { validateAssistantName } from "./assistant";
import { createMainBot } from "./assistant-status";
import { engineName, levelName, modelLine, modelName } from "./model-labels";
import type { BotDirectory, BotProfile, MainModelBody } from "./native-contract";
import { botLoad } from "./sessions";
import { SubBotRecordBody } from "./SubBotRecord";
import "./upstream.css";
import "./sub-bots.css";
import { BotAccess, BotConfigPanel, BotSetting, type StyleDraft } from "./BotConfig";

const directoryPath = "/api/monitor/chats/bots";

export { engineName };

/**
 * R6 P2-11: the main Bot among the bound ones: the recorded one, or the only one.
 * With several bound and none recorded, nothing is guessed (it used to show the first).
 */
export function mainProfile<T extends { id: string }>(items: readonly T[], nativeBot: string | undefined): T | undefined {
  return nativeBot ? items.find(b => b.id === nativeBot) : items.length === 1 ? items[0] : undefined;
}

/** A sub-Bot as /api/monitor/managed-bots lists it: only what Bot 设置 shows. */
interface ManagedBot { id: string; capability?: string; name: string; duty: string; model?: { instanceId: string; model: string; intensity: string } }

/**
 * The draft after the owner picks a service or a model: a model the service
 * does not offer falls back to its first one, a level the model does not offer to 默认.
 */
export function nextDraft(engines: BotDirectory["engines"], draft: MainModelBody): MainModelBody {
  const engine = engines.find(e => e.id === draft.instanceId);
  if (!engine) return draft;
  const model = engine.models.find(m => m.id === draft.model) ?? engine.models[0];
  if (!model) return { ...draft, model: "", intensity: "" };
  return { instanceId: engine.id, model: model.id, intensity: model.levels.includes(draft.intensity) ? draft.intensity : "" };
}

/** "Kiro · claude-sonnet-5.5 · 高" for a sub-Bot's model, with the service named as the directory names it. */
export function subModelLine(m: ManagedBot["model"], engines: BotDirectory["engines"] | undefined): string {
  if (!m) return "模型未记录";
  const engine = engines?.find(e => e.id === m.instanceId);
  const label = engine?.models.find(x => x.id === m.model)?.label;
  // Keep the full model and thinking level in the detail view.
  return [engineName(engine?.name ?? m.instanceId), modelName(m.model, label), "思考 " + levelName(m.intensity)].join(" · ");
}

// Main Bot: name (a local display preference), model and thinking level.
// Sub-Bots are created and managed by the main Bot; the member sees them, and
// what they run on, read-only. UI P0-2: without a main Bot, the owner creates one here.
type Sub = { name: string; live: number; paused?: number; total: number };
export interface SubBotNavigation {
  page: "subs" | "endpoints" | undefined;
  go: (page: SubBotNavigation["page"]) => void;
}
interface BotSettingsProps {
  navigation?: SubBotNavigation | undefined;
  visible?: boolean;
  openMemory: () => void;
  styleDraft: {current:StyleDraft | undefined};
  name: string;
  save: (name: string) => Promise<void>;
  nativeBot: string | undefined;
  subs: Sub[];
}

export function BotSettings({ name, save, nativeBot, subs, styleDraft, openMemory, navigation, visible=true }: BotSettingsProps) {
  // The chat drawer uses the same screens without changing the conversation URL.
  const [drawerPage, showDrawerPage] = useState<SubBotNavigation["page"]>();
  const nav = navigation ?? { page: drawerPage, go: showDrawerPage };
  const [endpoint, setEndpoint] = useState(emptyEndpoint);
  const [draft, setDraft] = useState(name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const [directory, setDirectory] = useState<BotDirectory>();
  const [unreachable, setUnreachable] = useState(false);
  const [choice, setChoice] = useState("");
  const [creating, setCreating] = useState(false);
  const [revision, setRevision] = useState(0);
  const [refresh, setRefresh] = useState(false);
  const [model, setModel] = useState<MainModelBody>();
  const [modelState, setModelState] = useState<{ busy?: boolean; error?: string; saved?: boolean }>({});
  const [createError, setCreateError] = useState("");
  useEffect(() => setDraft(name), [name]);
  useEffect(() => {
    if (!visible) return;
    const controller = new AbortController();
    let timer: number | undefined;
    request<BotDirectory>(directoryPath + (refresh ? "?refresh=1" : ""), { signal: controller.signal, timeoutMs: refresh ? 60000 : 15000 })
      .then(d => {
        setDirectory(d); setUnreachable(false);
        // Kiro's list is still being read: look again shortly (at most a few times, see the revision cap).
        if (d.engines.some(e => e.pending) && revision < 12) timer = window.setTimeout(() => setRevision(n => n + 1), 5000);
      })
      .catch(() => { if (!controller.signal.aborted) setUnreachable(true); })
      .finally(() => { if (!controller.signal.aborted) setRefresh(false); });
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [revision, visible]);
  const profile = mainProfile(directory?.items ?? [], nativeBot);
  // The draft starts from what the main Bot runs on now, and follows it after a save.
  useEffect(() => { if (profile) setModel({ instanceId: profile.instanceId, model: profile.model, intensity: profile.intensity }); },
    [profile?.instanceId, profile?.model, profile?.intensity]);
  const engine = profile && directory?.engines.find(e => e.id === profile.instanceId);
  const options = directory?.engines.flatMap(e => e.models.map(m => ({ key: e.id + "\n" + m.id, label: `${engineName(e.name)} · ${modelName(m.id, m.label)}`, instanceId: e.id, model: m.id }))) ?? [];
  async function submit() {
    const checked = validateAssistantName(draft, subs.map(s => s.name));
    if (typeof checked !== "string") { setError(checked.error); return; }
    setBusy(true); setError(""); setSaved(false);
    try { await save(checked); setSaved(true); }
    catch (e) { setError(e instanceof Error ? e.message : "保存失败，请重试。"); }
    finally { setBusy(false); }
  }
  async function create() {
    const picked = options.find(o => o.key === choice) ?? options[0];
    // Retest I P2: the create error shows under its own button, not under the name field.
    setCreating(true); setCreateError("");
    try { await createMainBot(picked && { instanceId: picked.instanceId, model: picked.model }); setRevision(n => n + 1); }
    catch (e) { setCreateError(e instanceof Error ? e.message : "创建失败，请重试。"); }
    finally { setCreating(false); }
  }
  async function saveModel() {
    if (!model) return;
    setModelState({ busy: true });
    try {
      await request<BotProfile>(directoryPath + "/main/model", { method: "POST", body: JSON.stringify(model) });
      setModelState({ saved: true });
      setRevision(n => n + 1);
    } catch (e) { setModelState({ error: e instanceof Error ? e.message : "保存失败，请重试。" }); }
  }
  const engines = directory?.engines ?? [];
  const draftEngine = model && engines.find(e => e.id === model.instanceId);
  const draftModel = model && draftEngine?.models.find(m => m.id === model.model);
  const chooseEngine = engines.length > 1 || (!engine && engines.length > 0);
  const chooseModel = !!draftEngine && (draftEngine.models.length > 1 || (!draftModel && draftEngine.models.length > 0));
  const chooseEffort = !!draftModel?.levels.length;
  const changed = !!profile && !!model && (model.instanceId !== profile.instanceId || model.model !== profile.model || model.intensity !== profile.intensity);
  const pick = (next: MainModelBody) => { setModel(nextDraft(engines, next)); setModelState({}); };
  const reload = () => { setRefresh(true); setRevision(n => n + 1); };
  const summary = profile
    ? modelLine(engine?.name ?? profile.instanceId, profile.model, profile.intensity, engine?.models.find(m => m.id === profile.model)?.label)
    : unreachable ? "模型服务未连接" : !directory ? "正在读取模型…" : directory.items.length ? "未识别主 Bot" : directory.settings ? "未配置主 Bot" : "本机默认服务";
  return (
    <section className="bot-settings" aria-label="主 Bot">
      <BotConfigPanel openMemory={openMemory} styleDraft={styleDraft} name={name} active={visible}
        openSubBots={() => nav.go("subs")}
        subBots={visible && nav.page && <SubBots nav={nav} name={name} subs={subs} engines={directory?.engines}
          endpoint={endpoint} setEndpoint={setEndpoint}/>}>
        {personal => <BotSetting active={visible} profile title="编辑主 Bot" trigger={<>
            <span className="bc-avatar" aria-hidden="true">
              <Glyph name="spark" />
            </span>
            <span className="bc-label"><strong>{name}</strong><small>{summary}</small></span>
            <span className="bc-action">
              <Glyph name="edit" />
              编辑<span className="sr-only">名称与模型</span>
            </span>
        </>}>
          <div className="bc-editor">
            <form className="bot-name" onSubmit={e => { e.preventDefault(); void submit(); }}>
              <label>主 Bot 名称<input name="assistantName" maxLength={32} value={draft} placeholder="moni" disabled={busy}
                onChange={e => { setDraft(e.target.value); setSaved(false); }} /></label>
              <button className="mb-primary" disabled={busy || draft.trim() === name}>{busy ? "保存中…" : "保存名字"}</button>
              <small>改名后，对话、任务记录和通知都会使用新名字。</small>
              {error && <p className="mb-error" role="alert">{error}</p>}
              {saved && <p role="status" className="bot-saved">已保存</p>}
            </form>
            {unreachable ? <p className="mb-offline" role="status">暂时无法更换模型。
              <button className="text-link" disabled={refresh} onClick={reload}>{refresh ? "正在连接…" : "重新连接"}</button></p>
              : directory?.settings && !directory.items.length ? <div className="bot-connect">
                <p>还没有主 Bot。选一个模型，{name} 就能回答和安排事情。</p>
                {options.length ? <>
                  <label>模型<select value={choice || options[0]!.key} disabled={creating} onChange={e => setChoice(e.target.value)}>
                    {options.map(o => <option key={o.key} value={o.key}>{o.label}</option>)}</select></label>
                  <button className="mb-primary" disabled={creating} onClick={() => void create()}>{creating ? "正在创建…" : "创建主 Bot"}</button>
                  {createError && <p className="mb-error" role="alert">{createError}</p>}
                </> : <small>先在模型连接设置中添加可用模型。</small>}
              </div>
              : profile && model ? <div className="bot-model">
                <div className="bot-model-fields">
                  {chooseEngine && <label>模型服务<select name="botEngine" value={model.instanceId} disabled={modelState.busy}
                    onChange={e => pick({ instanceId: e.target.value, model: "", intensity: "" })}>
                    {!engine && <option value={profile.instanceId}>{profile.instanceId}（现在连不上）</option>}
                    {engines.map(e => <option key={e.id} value={e.id}>{engineName(e.name)}</option>)}</select></label>}
                  {chooseModel ? <label>{chooseEngine ? "模型" : engineName(draftEngine.name) + " 模型"}<select name="botModel" value={model.model} disabled={modelState.busy}
                    onChange={e => pick({ ...model, model: e.target.value })}>
                    {!draftModel && <option value={model.model}>{modelName(model.model)}</option>}
                    {draftEngine?.models.map(m => <option key={m.id} value={m.id}>{modelName(m.id, m.label)}</option>)}</select></label> :
                    <div className="bot-fixed-model"><small>模型</small>
                      {model.model ? modelLine(chooseEngine ? "" : draftEngine?.name ?? model.instanceId, model.model, "", draftModel?.label) : "暂无可选模型"}
                    </div>}
                  {chooseEffort && <label>思考强度<select name="botEffort" value={model.intensity} disabled={modelState.busy}
                    onChange={e => pick({ ...model, intensity: e.target.value })}>
                    <option value="">默认</option>
                    {draftModel?.levels.map(l => <option key={l} value={l}>{levelName(l)}</option>)}</select></label>}
                </div>
                {draftEngine?.note && <small role="status">{draftEngine.note}</small>}
                {/* A known executor race (kiro driver + kiro-cli 3.11, fresh process), handled for good by native-run levelFallback. */}
                {model.instanceId === "kiro" && model.intensity && <small>Kiro 刚启动时可能设不上思考强度。这时那一轮会改用默认强度重发一次，并在对话里告诉你；之后的轮次仍按你选的强度。</small>}
                <div className="mb-line">
                  {changed && <button className="mb-primary" disabled={modelState.busy || !draftModel} onClick={() => void saveModel()}>{modelState.busy ? "保存中…" : "保存模型"}</button>}
                  <button className="text-link" disabled={refresh} onClick={reload}>{refresh ? "正在刷新…" : "刷新模型"}</button>
                </div>
                {changed && !modelState.saved && <small>模型从下一轮对话生效。{name} 正在做事时不能更换。</small>}
                {modelState.error && <p className="mb-error" role="alert">{modelState.error}</p>}
                {modelState.saved && <p role="status" className="bot-saved">已保存，下一轮生效</p>}
              </div>
              : null}
            {personal && profile && <BotAccess/>}
            {directory?.settings && <a className="bc-connection" href={directory.settings} target="_blank" rel="noreferrer">模型连接设置 ↗</a>}
          </div>
        </BotSetting>}
      </BotConfigPanel>
    </section>
  );
}

// Icons describe the saved capability, independent of the user-visible Bot name.
const marks = {
  "monitor-incident": ["indigo", "M2 12h5l3-8 4 16 3-8h5"],
  "csv-export": ["mint", "M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2ZM3 9h18M3 15h18M10 9v12"],
  "web-page": ["blue", "M21.5 12a9.5 9.5 0 1 1-19 0 9.5 9.5 0 0 1 19 0ZM2.5 12h19M12 2.5c6 5 6 14 0 19-6-5-6-14 0-19Z"],
  "text-note": ["amber", "M13 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-7M9 14l1-4 8-8 3 3-8 8-4 1ZM9 17h6"],
  "github-watch": ["slate", "M6 3v12M9 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0ZM21 6a3 3 0 1 1-6 0 3 3 0 0 1 6 0ZM18 9q0 9-9 9"],
  assistant: ["orchid", "M10 3q1 8 8 9-7 1-8 9-1-8-8-9 7-1 8-9ZM19 2v6m-3-3h6m-3 11v5m-2.5-2.5h5"],
} as const;

function SubBotMark({ capability }: { capability: string | undefined }) {
  const key = capability === "github-monitor" ? "github-watch" : capability;
  const [tone, path] = key && Object.hasOwn(marks, key) ? marks[key as keyof typeof marks] : marks.assistant;
  return <span className="sb-mark" data-tone={tone} aria-hidden="true">
    <svg viewBox="0 0 24 24"><path d={path} /></svg>
  </span>;
}

function SubBots({ name, subs, engines, nav, endpoint, setEndpoint }: Pick<BotSettingsProps, "name" | "subs"> & {
  engines: BotDirectory["engines"] | undefined;
  nav: SubBotNavigation;
  endpoint: typeof emptyEndpoint;
  setEndpoint: (value: typeof emptyEndpoint) => void;
}) {
  const endpoints = nav.page === "endpoints";
  const [managed, setManaged] = useState<ManagedBot[]>();
  const [failed, setFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  const [query, search] = useState("");
  const [recordOf, setRecordOf] = useState<ManagedBot>();
  const returnTo = useRef<HTMLButtonElement | null>(null);
  const back = useRef<HTMLButtonElement>(null);
  const interfaces = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (endpoints) returnTo.current = interfaces.current;
    if (recordOf || endpoints) back.current?.focus({ preventScroll: true });
    else if (returnTo.current) {
      returnTo.current.focus({ preventScroll: true });
      returnTo.current = null;
    }
  }, [recordOf, endpoints]);
  useEffect(() => {
    if (!subs.length) return;
    const controller = new AbortController();
    setFailed(false);
    request<{ items: ManagedBot[] }>("/api/monitor/managed-bots", { signal: controller.signal })
      .then(r => { if (!controller.signal.aborted) setManaged(r.items); })
      .catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [revision, subs.length]);
  const bots = new Map(managed?.map(b => [b.name, b]));
  const searchable = subs.length > 5;
  const needle = searchable ? query.trim().toLowerCase() : "";
  const visible = subs.filter(s => !needle || [s.name, bots.get(s.name)?.duty].join(" ").toLowerCase().includes(needle));
  const goBack = () => endpoints ? nav.go("subs") : setRecordOf(undefined);
  const close = () => nav.go(undefined);
  const closeButton = <button className="sb-close" type="button" aria-label="关闭" onClick={close}>
    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" /></svg>
  </button>;
  const current = subs.find(s => s.name === recordOf?.name);
  const detail = !!recordOf || endpoints;
  return <Dialog title={endpoints ? "子 Bot 可调的接口" : recordOf ? "子 Bot · " + recordOf.name : "子 Bot"} busy={false}
    close={detail ? goBack : close} dismissOnBackdrop>
    <header hidden={detail} className="sb-head">
      <div className="sb-heading">
        <h2 tabIndex={-1}>子 Bot <span>{subs.length}</span></h2>
        <p>{subs.length ? `由 ${name} 自动分派任务 · 分工只读` : "暂无子 Bot"}</p>
      </div>
      <button type="button" className="text-link sb-endpoints" ref={interfaces} onClick={() => nav.go("endpoints")}>
        子 Bot 可调的接口<Glyph name="right"/>
      </button>
      {searchable && <div className="sb-search">
        <Glyph name="search" />
        <input type="search" placeholder="搜索名称或分工" aria-label="搜索子 Bot"
          value={query} onChange={e => search(e.target.value)}
          onKeyDown={e => {
            if (e.key === "Escape" && query && !e.nativeEvent.isComposing) {
              e.preventDefault();
              search("");
            }
          }}/>
      </div>}
      {closeButton}
    </header>
    <div hidden={detail || !subs.length} className="sb-body" style={{ height: subs.length * 84 + 16 }}>
      {failed && <div className="bc-error" role="alert">暂时无法读取分工和档案。
        <button className="text-link" onClick={() => setRevision(n => n + 1)}>重试</button>
      </div>}
      {!visible.length && <div className="sb-empty" role="status">
        <Glyph name="search" />
        {managed || failed ? "没有匹配的子 Bot。" : "正在读取分工…"}
      </div>}
      <ul className="sb-list" aria-label="子 Bot 分工">
        {visible.map(s => {
          const bot = bots.get(s.name);
          const status = botLoad(s);
          const loading = !managed && !failed;
          const intro = <>
            <SubBotMark capability={bot?.capability} />
            <span className="sb-info">
              <span className="sb-name">
                <strong>{s.name}</strong>
                {(s.live > 0 || !!s.paused) && <span className="sb-state" data-active={s.live > 0}>{status}</span>}
              </span>
              <span className="sb-duty">{bot?.duty || (loading ? "正在读取分工…" : bot ? "查看改进档案" : "暂无分工说明")}</span>
            </span>
          </>;
          return <li key={s.name}>
            {bot ? <>
              <button type="button" className="sb-profile"
                aria-label={s.name + " · 改进档案"}
                aria-description={[status,bot.duty].filter(Boolean).join("。")}
                title="查看完整分工与改进档案"
                onClick={e => {
                  returnTo.current = e.currentTarget;
                  setRecordOf(bot);
                }}>{intro}</button>
              <span className="sb-arrow" aria-hidden="true"><Glyph name="right"/></span>
            </> : <div className="sb-profile">{intro}</div>}
          </li>;
        })}
      </ul>
    </div>
    {detail && <header className="sb-head sb-detail">
        <button type="button" className="sb-back" aria-label="返回子 Bot 列表" ref={back} onClick={goBack}><Glyph name="right"/></button>
        <h2>{endpoints ? "子 Bot 可调的接口" : "改进档案"}</h2>
        {closeButton}
      </header>}
    {endpoints && <div className="bc-dialog-body mine-install">
      <ToolEndpoints draft={endpoint} setDraft={setEndpoint}/>
    </div>}
    {recordOf && !endpoints && <SubBotRecordBody key={recordOf.id} bot={recordOf} main={name}
        summary={<div className="sb-summary">
          <SubBotMark capability={recordOf.capability}/>
          <div><strong>{recordOf.name}</strong><span>{subModelLine(recordOf.model, engines)}</span></div>
          {current && botLoad(current) && <small>{botLoad(current)}</small>}
        </div>} />}
  </Dialog>;
}
