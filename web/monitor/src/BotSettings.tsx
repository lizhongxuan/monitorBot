import { useEffect, useState } from "react";
import { request } from "./api";
import { validateAssistantName } from "./assistant";
import { createMainBot } from "./assistant-status";
import type { BotDirectory } from "./native-contract";
import { botLoad } from "./sessions";

const directoryPath = "/api/monitor/chats/bots";

/** UI P2-2: the executor's English service names, said in Chinese. */
export function engineName(name: string): string {
  if (/openai[\s-]*compatible/i.test(name)) return "OpenAI 兼容接口";
  if (/^other$/i.test(name.trim())) return "其他服务";
  return name;
}

/**
 * R6 P2-11: the main Bot among the bound ones: the recorded one, or the only one.
 * With several bound and none recorded, nothing is guessed (it used to show the first).
 */
export function mainProfile<T extends { id: string }>(items: readonly T[], nativeBot: string | undefined): T | undefined {
  return nativeBot ? items.find(b => b.id === nativeBot) : items.length === 1 ? items[0] : undefined;
}

// Main Bot: name only (a local display preference). Sub-Bots are created and
// managed by the main Bot; the member sees them read-only and cannot pick one.
// UI P0-2: without a main Bot, the owner can create one here.
export function BotSettings({ name, save, nativeBot, subs, pickBot }: {
  name: string; save: (name: string) => Promise<void>; nativeBot: string | undefined;
  subs: { name: string; live: number; paused?: number; total: number }[]; pickBot: (name: string) => void;
}) {
  const [draft, setDraft] = useState(name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const [directory, setDirectory] = useState<BotDirectory>();
  const [unreachable, setUnreachable] = useState(false);
  const [choice, setChoice] = useState("");
  const [creating, setCreating] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => setDraft(name), [name]);
  useEffect(() => {
    const controller = new AbortController();
    request<BotDirectory>(directoryPath, { signal: controller.signal })
      .then(d => { setDirectory(d); setUnreachable(false); })
      .catch(() => { if (!controller.signal.aborted) setUnreachable(true); });
    return () => controller.abort();
  }, [revision]);
  const profile = mainProfile(directory?.items ?? [], nativeBot);
  const engine = profile && directory?.engines.find(e => e.id === profile.instanceId);
  const options = directory?.engines.flatMap(e => e.models.map(m => ({ key: e.id + "\n" + m.id, label: `${engineName(e.name)} · ${m.label}`, instanceId: e.id, model: m.id }))) ?? [];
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
    setCreating(true); setError("");
    try { await createMainBot(picked && { instanceId: picked.instanceId, model: picked.model }); setRevision(n => n + 1); }
    catch (e) { setError(e instanceof Error ? e.message : "创建失败，请重试。"); }
    finally { setCreating(false); }
  }
  return <section className="bot-settings">
    <strong>主 Bot</strong>
    <form onSubmit={e => { e.preventDefault(); void submit(); }}>
      <label>主 Bot 名称<input name="assistantName" maxLength={32} value={draft} placeholder="moni" disabled={busy}
        onChange={e => { setDraft(e.target.value); setSaved(false); }} /></label>
      <small>默认叫 moni，改名后首页、自我介绍、任务记录和通知都会用新名字。</small>
      {error && <p className="mb-error" role="alert">{error}</p>}
      {saved && <p role="status" className="bot-saved">已保存</p>}
      <button className="mb-primary" disabled={busy || draft.trim() === name}>{busy ? "保存中…" : "保存名字"}</button>
    </form>
    {unreachable ? <p className="mb-offline" role="status">本机助手服务连不上，暂时读不到模型。服务启动后再打开这里。</p>
      : directory?.settings && !directory.items.length ? <div className="bot-connect">
        <p>还没有主 Bot。选一个模型，{name} 就能回答和安排事情。</p>
        {options.length ? <>
          <label>模型<select value={choice || options[0]!.key} disabled={creating} onChange={e => setChoice(e.target.value)}>
            {options.map(o => <option key={o.key} value={o.key}>{o.label}</option>)}</select></label>
          <button className="mb-primary" disabled={creating} onClick={() => void create()}>{creating ? "正在创建…" : "创建主 Bot"}</button>
        </> : <small>本机助手服务还没有可用的模型。先在下面的连接设置里添加模型的 API Key。</small>}
      </div>
      : <dl className="rail-facts">
        <div><dt>模型服务</dt><dd>{engine ? engineName(engine.name) : profile ? profile.instanceId : directory?.items.length ? "未识别主 Bot" : "本机默认服务"}</dd></div>
        <div><dt>模型</dt><dd>{profile ? (profile.model === "agent-default" ? "默认模型" : profile.model) : directory?.items.length ? "—" : "默认模型"}</dd></div>
      </dl>}
    <small>你只和主 Bot 对话，需要时它会自己创建和管理子 Bot。</small>
    <div className="mb-line"><strong>子 Bot</strong><small>由 {name} 管理 · 只读</small></div>
    <small>{name} 按任务把事交给子 Bot。每个任务一个子会话，在左侧「子会话」里查看。</small>
    <div className="bot-subs">
      {subs.map(s => <div className="mb-line" key={s.name}><span><b>{s.name}</b><small>{botLoad(s)}</small></span>
        <button className="text-link" onClick={() => pickBot(s.name)}>{s.total} 个子会话</button></div>)}
      {!subs.length && <small>暂无子 Bot。</small>}
    </div>
    {directory?.settings && <small><a href={directory.settings} target="_blank" rel="noreferrer">连接设置 ↗</a> 可管理模型的 API Key 和本地工具。</small>}
  </section>;
}
