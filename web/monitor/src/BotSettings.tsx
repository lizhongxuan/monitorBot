import { useEffect, useState } from "react";
import { Glyph } from "./Navigation";
import { request } from "./api";
import { validateAssistantName } from "./assistant";
import { createMainBot } from "./assistant-status";
import { engineName, levelName, modelLine, modelName } from "./model-labels";
import type { BotDirectory, BotProfile, MainModelBody } from "./native-contract";
import { botLoad } from "./sessions";
import { SubBotRecord } from "./SubBotRecord";
import "./upstream.css";
import { BotConfigPanel, BotSetting, type StyleDraft } from "./BotConfig";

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
type Sub = { name: string; live: number; paused?: number; total: number };
interface BotSettingsProps {
  visible?: boolean;
  styleDraft: {current:StyleDraft | undefined};
  name: string;
  save: (name: string) => Promise<void>;
  nativeBot: string | undefined;
  subs: Sub[];
  pickBot: (name: string) => void;
}

export function BotSettings({ name, save, nativeBot, subs, pickBot, styleDraft, visible=true }: BotSettingsProps) {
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
      <BotConfigPanel styleDraft={styleDraft} botId={profile?.id} name={name} active={visible}
        subBots={subs.length ? <SubBots name={name} subs={subs} pickBot={pickBot} engines={directory?.engines} /> : null}>
        <BotSetting active={visible} profile title="编辑主 Bot" trigger={<>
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
            {directory?.settings && <a className="bc-connection" href={directory.settings} target="_blank" rel="noreferrer">模型连接设置 ↗</a>}
          </div>
        </BotSetting>
      </BotConfigPanel>
    </section>
  );
}

function SubBots({ name, subs, pickBot, engines }: Pick<BotSettingsProps, "name" | "subs" | "pickBot"> & {
  engines: BotDirectory["engines"] | undefined;
}) {
  const [managed, setManaged] = useState<ManagedBot[]>();
  const [failed, setFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  const [recordOf, setRecordOf] = useState<ManagedBot>();
  useEffect(() => {
    const controller = new AbortController();
    setFailed(false);
    request<{ items: ManagedBot[] }>("/api/monitor/managed-bots", { signal: controller.signal })
      .then(r => setManaged(r.items))
      .catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [revision, subs.length]);
  const bots = new Map(managed?.map(b => [b.name, b]));
  return <>
    <small>由 {name} 按任务分派。子 Bot 信息只读。</small>
    {failed && <div className="bc-error" role="alert">暂时无法读取模型和档案。
      <button className="text-link" onClick={() => setRevision(n => n + 1)}>重试</button>
    </div>}
    <div className="bot-subs">
      {subs.map(s => <div className="mb-line" key={s.name}>
        <span><b>{s.name}</b><small>{botLoad(s)}</small>
          {managed && <small className="bot-sub-model">{subModelLine(bots.get(s.name)?.model, engines)}</small>}
          {bots.has(s.name) && <button className="text-link bot-sub-record" onClick={() => setRecordOf(bots.get(s.name))}>改进档案</button>}
        </span>
        {s.total > 0 && <button className="text-link" onClick={() => pickBot(s.name)}>{s.total} 个子会话</button>}
      </div>)}
    </div>
    {recordOf && <SubBotRecord bot={recordOf} main={name} close={() => setRecordOf(undefined)} />}
  </>;
}
