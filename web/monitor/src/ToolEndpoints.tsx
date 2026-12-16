import { useEffect, useState } from "react";
import { request } from "./api";

// Design 5 (api_call): the read-only endpoints a sub-Bot may call, registered by the owner here (never by a Bot).
// Routes: GET/POST /api/monitor/tool-endpoints, POST /api/monitor/tool-endpoints/:id/revoke (tool-admin.ts).

export interface ToolEndpoint { id: string; name: string; url: string; params: string[]; perMinute: number; createdAt: string }
const NAME = /^[a-z][a-z0-9_-]{1,39}$/;
const PARAM = /^[A-Za-z0-9_.-]{1,40}$/;

/** Problems with a draft, in the owner's words; empty when it can be saved. */
export function endpointProblems(d: { name: string; url: string; params: string; perMinute: string }): string[] {
  const out: string[] = [];
  if (!NAME.test(d.name.trim())) out.push("名字用小写字母开头，2–40 位小写字母、数字、- 或 _");
  const url = URL.parse(d.url.trim());
  if (!url || !/^https?:$/.test(url.protocol)) out.push("地址要以 http:// 或 https:// 开头");
  else if (url.username || url.password || url.search || url.hash) out.push("地址不能带账号、密码、? 后的参数或 #；参数写在下面");
  const params = splitParams(d.params);
  if (params.length > 20) out.push("参数最多 20 个");
  if (params.some(p => !PARAM.test(p))) out.push("参数名只能是字母、数字、. - _");
  const n = Number(d.perMinute);
  if (!Number.isInteger(n) || n < 1 || n > 60) out.push("每分钟次数填 1 到 60");
  return out;
}
export const splitParams = (s: string) => [...new Set(s.split(/[\s,，]+/).map(x => x.trim()).filter(Boolean))];

const empty = { name: "", url: "", params: "", perMinute: "10" };

export function ToolEndpoints() {
  const [items, setItems] = useState<ToolEndpoint[]>();
  const [error, setError] = useState("");
  const [draft, setDraft] = useState(empty);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    request<{ items: ToolEndpoint[] }>("/api/monitor/tool-endpoints", { signal: controller.signal })
      .then(r => { setItems(r.items); setError(""); })
      .catch(e => { if (!controller.signal.aborted) setError(e instanceof Error && e.message ? e.message : "读不到已登记的接口"); });
    return () => controller.abort();
  }, [revision]);
  const problems = endpointProblems(draft);
  const touched = draft.name || draft.url;
  async function save() {
    if (busy || problems.length) return;
    setBusy(true); setNote(""); setError("");
    try {
      await request("/api/monitor/tool-endpoints", { method: "POST", body: JSON.stringify({ name: draft.name.trim(), url: draft.url.trim(),
        params: splitParams(draft.params), perMinute: Number(draft.perMinute) }) });
      setNote(`已登记「${draft.name.trim()}」。子 Bot 有 api_call 工具时就能按名字调用它。`);
      setDraft(empty);
      setRevision(n => n + 1);
    } catch (e) { setError(e instanceof Error && e.message ? e.message : "没有登记上，稍后再试"); }
    finally { setBusy(false); }
  }
  async function revoke(e: ToolEndpoint) {
    if (busy) return;
    setBusy(true); setNote(""); setError("");
    try {
      await request(`/api/monitor/tool-endpoints/${e.id}/revoke`, { method: "POST", body: "{}" });
      setNote(`已收回「${e.name}」，之后的调用会被拒绝。`);
      setRevision(n => n + 1);
    } catch (err) { setError(err instanceof Error && err.message ? err.message : "没有收回，稍后再试"); }
    finally { setBusy(false); }
  }
  return <section className="tool-endpoints" aria-labelledby="tool-endpoints-title">
    <div className="mb-line"><strong id="tool-endpoints-title">子 Bot 可调的接口</strong><small>只发 GET · 你登记的才能调</small></div>
    <small>子 Bot 用 api_call 按名字调这里的接口，只能带你列出的参数，每分钟有上限，返回最多 4 KB。</small>
    {items === undefined && !error ? <small role="status">正在读取…</small>
      : items?.length ? <ul className="tool-endpoint-list">
        {items.map(e => <li key={e.id} className="mb-line">
          <span className="grow"><b>{e.name}</b><code>{e.url}</code>
            <small>{e.params.length ? "参数：" + e.params.join("、") : "不带参数"} · 每分钟最多 {e.perMinute} 次</small></span>
          <button className="text-link" disabled={busy} aria-label={`收回接口 ${e.name}`} onClick={() => void revoke(e)}>收回</button>
        </li>)}
      </ul> : items && <small>还没有登记接口。</small>}
    <form className="tool-endpoint-form" onSubmit={e => { e.preventDefault(); void save(); }}>
      <label>名字<input name="endpointName" value={draft.name} maxLength={40} placeholder="release-status" disabled={busy}
        onChange={e => setDraft({ ...draft, name: e.target.value })} /></label>
      <label>地址<input name="endpointUrl" value={draft.url} maxLength={500} placeholder="https://ci.example.com/api/status" disabled={busy}
        inputMode="url" onChange={e => setDraft({ ...draft, url: e.target.value })} /></label>
      <label>允许的参数<input name="endpointParams" value={draft.params} placeholder="env, branch（逗号或空格分隔，可不填）" disabled={busy}
        onChange={e => setDraft({ ...draft, params: e.target.value })} /></label>
      <label>每分钟最多<input name="endpointPerMinute" type="number" min={1} max={60} value={draft.perMinute} disabled={busy}
        onChange={e => setDraft({ ...draft, perMinute: e.target.value })} /></label>
      {touched && problems.length > 0 && <ul className="mb-error" role="alert">{problems.map(p => <li key={p}>{p}</li>)}</ul>}
      <button className="mb-primary" disabled={busy || !!problems.length}>{busy ? "正在保存…" : "登记接口"}</button>
      <small>同名的接口会被替换。地址里不要放密码或令牌。</small>
    </form>
    {error && <p className="mb-error" role="alert">{error}</p>}
    {note && <p className="bot-saved" role="status">{note}</p>}
  </section>;
}
