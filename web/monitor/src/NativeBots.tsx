import { useState } from "react";
import { Glyph } from "./Navigation";
import { request } from "./api";
import type { BotProfile,BotDirectory } from "./native-contract";
import "./native-bots.css";

export const botPath="/api/monitor/chats/bots";
const levels:Record<string,string>={low:"低",medium:"中",high:"高",xhigh:"超高",max:"最高",ultra:"Ultra"};
interface Props {
  directory:BotDirectory; current:string; choose:(id:string)=>void; reload:()=>Promise<void>;
}
function AssistantInfo({bot,provider,active=false}:{bot:BotProfile;provider:string;active?:boolean}) {
  const service = provider === "Other (OpenAI-compatible)" ? "OpenAI 兼容" : provider;
  const model = bot.model === "agent-default" ? "默认模型" : bot.model;
  return <>
    <span className="native-avatar"><Glyph name="chat"/></span>
    <span className="native-info">
      <span className="native-name"><strong title={bot.name}>{bot.name}</strong>{active && <em>当前</em>}</span>
      <small className="native-meta" title={[provider,bot.model].filter(Boolean).join(" · ")}>
        <span>{service}</span><span>{model}</span>
      </small>
    </span>
  </>;
}

export function NativeBots({directory:d,current,choose,reload}:Props) {
  const [edit,setEdit]=useState<BotProfile>();
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const available=d.engines;
  const engine=available.find(i=>i.id===edit?.instanceId);
  const model=engine?.models.find(m=>m.id===edit?.model);
  async function save(body:Partial<BotProfile>|{bind:string}){
    setBusy(true);setError("");
    try{
      const result=await request<BotProfile>(botPath,{method:"POST",body:JSON.stringify(body),timeoutMs:30000});
      await reload();setEdit(undefined);
      if(!edit?.id||edit.id!==current)choose(result.id);
    }catch(e){setError(e instanceof Error?e.message:"保存失败，请重新加载。")}
    finally{setBusy(false)}
  }
  const first=available[0];
  const providerFor=(bot:BotProfile)=>available.find(i=>i.id===bot.instanceId)?.name || bot.instanceId;
  async function refreshModels() {
    setBusy(true);
    try { await reload(); } finally { setBusy(false); }
  }
  return <section className="native-bots">
    {edit?<form onSubmit={e=>{e.preventDefault();const {id,...fields}=edit;void save(id?{id,...fields}:fields)}}>
      <div className="mb-line"><strong>{edit.id?"编辑助手":"新建助手"}</strong>
        <button type="button" disabled={busy} onClick={()=>{setEdit(undefined);setError("")}}>返回列表</button></div>
      <label>助手名称<input required maxLength={32} value={edit.name} placeholder="例如，研发资料助手" onChange={e=>setEdit({...edit,name:e.target.value})}/></label>
      <label>AI 服务商或本地 AI 工具<select required value={edit.instanceId} onChange={e=>{
        const next=available.find(i=>i.id===e.target.value)!;
        setEdit({...edit,instanceId:next.id,model:next.models[0]!.id,intensity:""});
      }}>{!engine&&<option value={edit.instanceId} disabled>当前服务不可用，请更换</option>}{available.map(i=><option value={i.id} key={i.id}>{i.name}</option>)}</select></label>
      <label>模型<select value={edit.model} onChange={e=>setEdit({...edit,model:e.target.value,intensity:""})}>
        {engine?.models.map(m=><option key={m.id} value={m.id}>{m.label}</option>)}</select></label>
      <label>思考强度<select disabled={!model?.levels.length} value={edit.intensity} onChange={e=>setEdit({...edit,intensity:e.target.value})}>
        <option value="">自动</option>{model?.levels.map(l=><option value={l} key={l}>{levels[l.split(":")[1]!]??l.split(":")[1]}</option>)}</select></label>
      <small>默认启用全部已接入的工具。实际可用范围取决于模型和本机环境，需审批的操作仍按次确认。</small>
      <button className="native-save" disabled={busy||!model||!edit.name.trim()}>{busy?"保存中…":edit.id?"保存设置":"创建并使用"}</button>
    </form>:<>
      <div className="mb-line"><strong>我的助手</strong>
        <button className="native-add" disabled={busy||!first} onClick={()=>first&&setEdit({id:"",name:"",instanceId:first.id,model:first.models[0]!.id,intensity:""})}>
          <Glyph name="plus"/>新建助手
        </button>
      </div>
      {!!d.items.length && <div className="native-list">
        {d.items.map(b=>
          <div className="native-item" key={b.id} data-active={b.id===current}>
            <button className="native-select" disabled={busy} aria-current={b.id===current} onClick={()=>choose(b.id)}>
              <AssistantInfo bot={b} provider={providerFor(b)} active={b.id===current}/>
            </button>
            <button className="native-action" disabled={busy} aria-label={`编辑${b.name}`} onClick={()=>setEdit(b)}>编辑</button>
          </div>)}
      </div>}
      {!!d.candidates.length && <div className="native-list">
        <strong>可绑定的助手</strong>
        {d.candidates.map(b=><div key={b.id} className="native-item">
          <div className="native-select"><AssistantInfo bot={b} provider={providerFor(b)}/></div>
          <button className="native-action" disabled={busy} onClick={()=>void save({bind:b.id})}>绑定并使用</button>
        </div>)}
      </div>}
      {d.items.length > 0 ? <small>切换时恢复上次对话，助手按需调用工具。</small>
        : !d.candidates.length && <small>{first?"还没有助手，点击「新建助手」开始。":"请先连接模型服务，再刷新可用模型。"}</small>}
    </>}
    {error&&<p className="mb-error" role="alert">{error}</p>}
    <div className="native-services">
      <div className="mb-line">
        <strong>模型与工具</strong>
        <button disabled={busy} onClick={()=>void refreshModels()}><Glyph name="refresh"/>刷新可用模型</button>
      </div>
      <small><a href={d.settings} target="_blank" rel="noreferrer">连接设置 ↗</a> 可管理 API Key 和本地工具。</small>
    </div>
  </section>;
}
