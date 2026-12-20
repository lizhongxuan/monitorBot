import { useEffect, useId, useState } from "react";
import { request } from "./api";
import { validateAssistantName } from "./assistant";
import { createMainBot } from "./assistant-status";
import { engineName, levelName, modelName } from "./model-labels";
import type { BotDirectory, BotProfile, MainModelBody } from "./native-contract";
import { botLoad } from "./sessions";
import { SubBotRecord } from "./SubBotRecord";
import "./upstream.css";
import { BotConfigPanel, type StyleDraft } from "./BotConfig";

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
interface ManagedBot { id: string; name: string; duty: string; model?: { instanceId: string; model: string; intensity: string } }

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
  // Bot 设置 always names the level ("思考 默认" too), as the design draft's sub-Bot rows do.
  return [engineName(engine?.name ?? m.instanceId), modelName(m.model, label), "思考 " + levelName(m.intensity)].join(" · ");
}

// Main Bot: name (a local display preference), model and thinking level.
// Sub-Bots are created and managed by the main Bot; the member sees them, and
// what they run on, read-only. UI P0-2: without a main Bot, the owner creates one here.
const botTabs = [["main", "主 Bot"], ["sub", "子 Bot"]] as const;

export function BotSettings({ name, save, nativeBot, subs, pickBot, styleDraft, visible=true, onLeave=()=>{} }: {
  visible?:boolean; onLeave?:()=>void;
  styleDraft: {current:StyleDraft | undefined};
  name: string; save: (name: string) => Promise<void>; nativeBot: string | undefined;
  subs: { name: string; live: number; paused?: number; total: number }[]; pickBot: (name: string) => void;
}) {
  const prefix = useId();
  const [active, setActive] = useState<typeof botTabs[number][0]>("main");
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
  const [managed, setManaged] = useState<ManagedBot[]>();
  const [managedFailed, setManagedFailed] = useState(false);
  const [createError, setCreateError] = useState("");
  const [recordOf, setRecordOf] = useState<ManagedBot>();
  useEffect(() => setDraft(name), [name]);
  useEffect(() => {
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
  }, [revision]);
  useEffect(() => {
    const controller = new AbortController();
    request<{ items: ManagedBot[] }>("/api/monitor/managed-bots", { signal: controller.signal })
      // Retest I P2: a failed read is said as such, never as "模型未记录" on every sub-Bot.
      .then(r => setManaged(r.items)).catch(() => { if (!controller.signal.aborted) setManagedFailed(true); });
    return () => controller.abort();
  }, []);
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
  const changed = !!profile && !!model && (model.instanceId !== profile.instanceId || model.model !== profile.model || model.intensity !== profile.intensity);
  const pick = (next: MainModelBody) => { setModel(nextDraft(engines, next)); setModelState({}); };
  const reload = () => { setRefresh(true); setRevision(n => n + 1); };
  const subModels = new Map((managed ?? []).map(b => [b.name, b.model]));
  const subBots = new Map((managed ?? []).map(b => [b.name, b]));
  return <>
    <div className="bot-tabs" role="tablist" aria-label="Bot 分类">
      {botTabs.map(([key, label]) => <button type="button" key={key} role="tab" id={prefix + key}
        aria-selected={active === key} aria-controls={prefix + key + "-panel"} tabIndex={active === key ? 0 : -1}
        onClick={() => setActive(key)} onKeyDown={event => {
          if (!["Home", "End", "ArrowLeft", "ArrowRight"].includes(event.key)) return;
          event.preventDefault();
          const next = event.key === "Home" ? "main" : event.key === "End" ? "sub" : key === "main" ? "sub" : "main";
          setActive(next);
          document.getElementById(prefix + next)?.focus();
        }}>{label}</button>)}
    </div>
    <section className="bot-settings" role="tabpanel" id={prefix + "main-panel"} aria-labelledby={prefix + "main"}
      tabIndex={0} hidden={active !== "main"}>
      <BotConfigPanel styleDraft={styleDraft} botId={profile?.id} name={name} active={visible && active==="main"} onLeave={onLeave}>
      <details className="bc-identity" open={!profile || unreachable}>
        <summary className="bc-profile"><span className="bc-avatar" aria-hidden="true">
          <svg viewBox="0 0 24 24"><path d="M10 3q1 8 8 9-7 1-8 9-1-8-8-9ZM19 2v6m-3-3h6m-3 11v5m-2.5-2.5h5"/></svg>
        </span><span className="bc-label"><strong>{name}</strong>
          <small>{profile ? engineName(engine?.name??profile.instanceId)+" · "+modelName(profile.model,engine?.models.find(m=>m.id===profile.model)?.label) : unreachable?"暂时读不到模型":directory?"未配置主 Bot":"读取中"}</small>
        </span><span className="bc-action">改名与模型
          {directory?.settings && <a href={directory.settings} target="_blank" rel="noreferrer" title="管理模型服务和密钥">模型连接设置 ↗</a>}
        </span></summary>
        <div className="bc-editor">
      <form className="bot-name" onSubmit={e => { e.preventDefault(); void submit(); }}>
        <label>主 Bot 名称<input name="assistantName" maxLength={32} value={draft} placeholder="moni" disabled={busy}
          onChange={e => { setDraft(e.target.value); setSaved(false); }} /></label>
        <button className="mb-primary" disabled={busy || draft.trim() === name}>{busy ? "保存中…" : "保存名字"}</button>
        <small>改名后，对话、任务记录和通知都会使用新名字。</small>
        {error && <p className="mb-error" role="alert">{error}</p>}
        {saved && <p role="status" className="bot-saved">已保存</p>}
      </form>
      {unreachable ? <p className="mb-offline" role="status">本机助手服务连不上，暂时读不到模型，也不能换模型。服务启动后再打开这里。</p>
        : directory?.settings && !directory.items.length ? <div className="bot-connect">
          <p>还没有主 Bot。选一个模型，{name} 就能回答和安排事情。</p>
          {options.length ? <>
            <label>模型<select value={choice || options[0]!.key} disabled={creating} onChange={e => setChoice(e.target.value)}>
              {options.map(o => <option key={o.key} value={o.key}>{o.label}</option>)}</select></label>
            <button className="mb-primary" disabled={creating} onClick={() => void create()}>{creating ? "正在创建…" : "创建主 Bot"}</button>
            {createError && <p className="mb-error" role="alert">{createError}</p>}
          </> : <small>本机助手服务还没有可用的模型。先在顶部的模型连接设置里添加模型的 API Key。</small>}
        </div>
        : profile && model ? <div className="bot-model">
          <div className="bot-model-fields">
            <label>模型服务<select name="botEngine" value={model.instanceId} disabled={modelState.busy}
              onChange={e => pick({ instanceId: e.target.value, model: "", intensity: "" })}>
              {!engine && <option value={profile.instanceId}>{profile.instanceId}（现在连不上）</option>}
              {engines.map(e => <option key={e.id} value={e.id}>{engineName(e.name)}</option>)}</select></label>
            <label>模型<select name="botModel" value={model.model} disabled={modelState.busy || !draftEngine}
              onChange={e => pick({ ...model, model: e.target.value })}>
              {!draftModel && <option value={model.model}>{modelName(model.model)}</option>}
              {draftEngine?.models.map(m => <option key={m.id} value={m.id}>{modelName(m.id, m.label)}</option>)}</select></label>
            <label>思考强度<select name="botEffort" value={model.intensity} disabled={modelState.busy || !draftModel?.levels.length}
              onChange={e => pick({ ...model, intensity: e.target.value })}>
              <option value="">默认</option>
              {draftModel?.levels.map(l => <option key={l} value={l}>{levelName(l)}</option>)}</select></label>
          </div>
          {draftEngine?.note && <small role="status">{draftEngine.note}</small>}
          {draftModel && !draftModel.levels.length && model.model !== "agent-default" && <small>这个模型没有可选的思考强度，按默认运行。</small>}
          {/* A known executor race (kiro driver + kiro-cli 3.11, fresh process), handled for good by native-run levelFallback. */}
          {model.instanceId === "kiro" && model.intensity && <small>Kiro 刚启动时可能设不上思考强度。这时那一轮会改用默认强度重发一次，并在对话里告诉你；之后的轮次仍按你选的强度。</small>}
          <div className="mb-line">
            <button className="mb-primary" disabled={!changed || modelState.busy || !draftModel} onClick={() => void saveModel()}>{modelState.busy ? "保存中…" : "保存模型"}</button>
            <button className="text-link" disabled={refresh} onClick={reload}>{refresh ? "正在刷新…" : "刷新模型"}</button>
          </div>
          {!modelState.saved && <small>模型从下一轮对话生效。{name} 正在做事时不能更换。</small>}
          {modelState.error && <p className="mb-error" role="alert">{modelState.error}</p>}
          {modelState.saved && <p role="status" className="bot-saved">已保存，下一轮生效</p>}
        </div>
        : <dl className="rail-facts">
          <div><dt>模型服务</dt><dd>{directory?.items.length ? "未识别主 Bot" : "本机默认服务"}</dd></div>
          <div><dt>模型</dt><dd>{directory?.items.length ? "—" : "默认模型"}</dd></div>
        </dl>}
        </div>
      </details>
      </BotConfigPanel>
    </section>
    <section className="bot-settings" role="tabpanel" id={prefix + "sub-panel"} aria-labelledby={prefix + "sub"}
      tabIndex={0} hidden={active !== "sub"}>
      <small>由 {name} 按任务分派并选择模型和思考强度。子 Bot 信息只读，可查看会话和档案。</small>
      <div className="bot-subs">
        {subs.map(s => <div className="mb-line" key={s.name}><span><b>{s.name}</b><small>{botLoad(s)}</small>
          {managed ? <small className="bot-sub-model">{subModelLine(subModels.get(s.name), directory?.engines)}</small>
            : managedFailed && <small className="bot-sub-model">模型暂时读不到</small>}
          {subBots.get(s.name) && <button className="text-link bot-sub-record" onClick={() => setRecordOf(subBots.get(s.name))}>改进档案</button>}</span>
          <button className="text-link" onClick={() => pickBot(s.name)}>{s.total} 个子会话</button></div>)}
        {!subs.length && <small>暂无子 Bot。</small>}
      </div>
      {/* Mounted only while open, so the settings dialog never holds a second (hidden) 关闭 button. */}
      {recordOf && <SubBotRecord bot={recordOf} main={name} close={() => setRecordOf(undefined)} openSessions={pickBot} />}
    </section>
  </>;
}
