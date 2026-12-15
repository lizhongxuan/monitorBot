import { useEffect, useState } from "react";
import { request } from "./api";
import { validateAssistantName } from "./assistant";
import type { BotDirectory } from "./native-contract";

const directoryPath = "/api/monitor/chats/bots";

// Main Bot: name only (a local display preference). Sub-Bots are created and
// managed by the main Bot; the member sees them read-only and cannot pick one.
export function BotSettings({ name, save, nativeBot, subs, pickBot }: {
  name: string; save: (name: string) => Promise<void>; nativeBot: string | undefined;
  subs: { name: string; live: number; total: number }[]; pickBot: (name: string) => void;
}) {
  const [draft, setDraft] = useState(name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const [directory, setDirectory] = useState<BotDirectory>();
  useEffect(() => setDraft(name), [name]);
  useEffect(() => {
    const controller = new AbortController();
    request<BotDirectory>(directoryPath, { signal: controller.signal }).then(setDirectory).catch(() => undefined);
    return () => controller.abort();
  }, []);
  const profile = directory?.items.find(b => b.id === nativeBot);
  const engine = profile && directory?.engines.find(e => e.id === profile.instanceId);
  async function submit() {
    const checked = validateAssistantName(draft, subs.map(s => s.name));
    if (typeof checked !== "string") { setError(checked.error); return; }
    setBusy(true); setError(""); setSaved(false);
    try { await save(checked); setSaved(true); }
    catch (e) { setError(e instanceof Error ? e.message : "保存失败，请重试。"); }
    finally { setBusy(false); }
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
    <dl className="rail-facts">
      <div><dt>模型服务</dt><dd>{engine?.name ?? (profile ? profile.instanceId : "本机默认服务")}</dd></div>
      <div><dt>模型</dt><dd>{profile ? (profile.model === "agent-default" ? "默认模型" : profile.model) : "默认模型"}</dd></div>
    </dl>
    <small>你只和主 Bot 对话，需要时它会自己创建和管理子 Bot。</small>
    <div className="mb-line"><strong>子 Bot</strong><small>由 {name} 管理 · 只读</small></div>
    <small>{name} 按任务派活给子 Bot。每个任务一个子会话，在左侧「子会话」里查看。</small>
    <div className="bot-subs">
      {subs.map(s => <div className="mb-line" key={s.name}><span><b>{s.name}</b><small>{s.live ? s.live + " 个进行中" : "空闲"}</small></span>
        <button className="text-link" onClick={() => pickBot(s.name)}>{s.total} 个子会话</button></div>)}
      {!subs.length && <small>暂无子 Bot。</small>}
    </div>
    {directory?.settings && <small><a href={directory.settings} target="_blank" rel="noreferrer">连接设置 ↗</a> 可管理 API Key 和本地工具。</small>}
  </section>;
}
