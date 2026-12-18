import { useEffect, useRef, useState, type FormEvent } from "react";
import { request } from "./api";
import { Dialog, Mark } from "./Navigation";
import "./browser-pairing.css";

type Pairing = {id:string; code:string; expiresAt:number};
type Status = "pending" | "paired" | "expired";
const endpoint="/api/monitor/session/pairing";
const createCode=()=>request<Pairing>(endpoint,{method:"POST"});
const errorText=(error:unknown)=>error instanceof Error ? error.message : "暂时无法连接，请稍后再试。";

export function PairingDialog({close}:{close:()=>void}) {
  const [pair,setPair]=useState<Pairing>();
  const [status,setStatus]=useState<Status>("pending");
  const [busy,setBusy]=useState(true);
  const [error,setError]=useState("");
  const [now,setNow]=useState(Date.now);
  const first=useRef<Promise<Pairing>|null>(null);

  async function generate(promise:Promise<Pairing>) {
    setBusy(true);
    setError("");
    setPair(undefined);
    try {
      const value=await promise;
      setNow(Date.now());
      setPair(value);
      setStatus("pending");
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  }
  useEffect(()=>{ void generate(first.current ??= createCode()); },[]);
  useEffect(()=>{
    if (!pair || status!=="pending") return;
    let active=true;
    let checking=false;
    const timer=window.setInterval(async()=>{
      setNow(Date.now());
      if (checking) return;
      checking=true;
      try {
        const result=await request<{status:Status}>(endpoint+"/"+pair.id);
        if (active) setStatus(result.status);
      } catch {
        if (active && Date.now()>=pair.expiresAt) setStatus("expired");
      } finally { checking=false; }
    },1000);
    return ()=>{active=false;window.clearInterval(timer);};
  },[pair,status]);

  async function dismiss() {
    if (busy) return;
    if (pair && status==="pending") {
      setBusy(true);
      try { await request(endpoint+"/"+pair.id,{method:"DELETE"}); }
      catch { setError("未能撤销配对码。它会在原定时间失效。"); setStatus("expired"); setBusy(false); return; }
    }
    close();
  }

  const left=pair ? Math.max(0,Math.ceil((pair.expiresAt-now)/1000)) : 0;
  return <Dialog title="授权新浏览器" busy={busy} close={()=>void dismiss()}>
    <div className="browser-pair">
      <h2>授权新浏览器</h2>
      {status==="paired" ? <p role="status">配对成功，新浏览器已获授权。此配对码已失效。</p> : <>
        <p>在这台电脑的新浏览器中打开 <strong>{location.host}</strong>，输入以下配对码。</p>
        {pair && status==="pending" && left>0 ? <>
          <output aria-label="配对码" className="pair-digits">{pair.code.slice(0,4)} {pair.code.slice(4)}</output>
          <small>仅可使用一次 · {Math.floor(left/60)}:{String(left%60).padStart(2,"0")} 后失效</small>
        </> : !error && <p role="status">{busy ? "正在生成配对码…" : "配对码已失效，请重新生成。"}</p>}
        <p>配对后，该浏览器可以查看记录、发送消息和确认操作。请勿把配对码发给别人。</p>
      </>}
      {error && <p role="alert">{error}</p>}
      <div className="pair-actions">
        {status!=="paired" && <button disabled={busy} onClick={()=>void generate(createCode())}>重新生成</button>}
        <button className="pair-submit" disabled={busy} onClick={()=>void dismiss()}>
          {status==="paired" ? "完成" : pair && status==="pending" ? "取消配对" : "关闭"}
        </button>
      </div>
    </div>
  </Dialog>;
}

export function PairingPage() {
  const [code,setCode]=useState("");
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  async function submit(e:FormEvent) {
    e.preventDefault();
    if (busy || code.length!==8) return;
    setBusy(true);
    setError("");
    try {
      await request("/api/monitor/session/claim",{method:"POST",body:JSON.stringify({code})});
      location.reload();
    } catch (err) { setError(errorText(err)); setBusy(false); }
  }
  return <main className="pair-page">
    <form className="browser-pair" onSubmit={submit}>
      <Mark/>
      <h1>连接这台电脑</h1>
      <p>还没确认是本机浏览器。请在已授权的 MonitorBot 中打开右上角的「这台电脑」，选择「授权新浏览器」。</p>
      <label htmlFor="pair-code">配对码</label>
      <input id="pair-code" type="text" autoComplete="one-time-code" inputMode="numeric" value={code}
        placeholder="输入 8 位配对码" readOnly={busy} aria-invalid={!!error}
        onChange={e=>{setError("");setCode(e.target.value.replace(/\D/g,"").slice(0,8));}}/>
      {error && <p role="alert">{error}</p>}
      <button className="pair-submit" disabled={busy || code.length!==8}>{busy?"正在连接…":"配对并进入"}</button>
      <details><summary>没有已授权的浏览器？</summary>
        <p>在项目目录运行 <code>npm run desktop:start</code>，用自动打开的浏览器生成配对码。</p>
      </details>
    </form>
  </main>;
}
