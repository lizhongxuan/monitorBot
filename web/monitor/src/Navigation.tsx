import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import type { Actor } from "./types";

export const sections = {
  reviews: "监控列表", requests: "监控需求", gaps: "监控缺口", capabilities: "能力目录",
  todo: "异常", events: "异常", health: "服务状态", notifications: "通知回执", audit: "操作记录",
  overview: "监控概况",
};
export type View = keyof typeof sections;
export type Destination = View | "chat" | "settings" | "tasks";
export const paths: Record<Destination,string> = {
  // 定法 21: 「我的设置」 is the first column of the settings page (#settings/mine/<block>/<row>).
  settings:"settings/mine",
  // Design: the 任务 page (#tasks, #tasks/<group>, #tasks/t/<task id>).
  tasks:"tasks",
  chat:"chat/main", todo:"desk/todo", events:"desk/events", reviews:"monitors/rules",
  requests:"monitors/requests", gaps:"monitors/gaps", capabilities:"monitors/catalog",
  health:"health/overview", notifications:"health/notifications", audit:"health/audit", overview:"overview",
};
export function locationView(): Destination {
  const path = location.hash.slice(1);
  const name = (Object.keys(paths) as Destination[]).find(k=>path===paths[k] || path.startsWith(paths[k]+"/"));
  return name ?? (Object.hasOwn(sections,path) ? path as View : "chat");
}
export const isDesk = (view: Destination) => view==="todo" || view==="events";
export const isHealth = (view: Destination) => ["health","notifications","audit","overview"].includes(view);
const lines = {
  watchBranch:"M6 9v6M8.5 17c5-1 9.5-2 9.5-8M8.5 6a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0M8.5 18a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0M20.5 6a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0",
  risk:"M10 4a2.3 2.3 0 0 1 4 0l8 14a2 2 0 0 1-2 3H4a2 2 0 0 1-2-3zM12 9v4m0 3v.2",
  search:"M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0M15 15l6 6",
  tasks:"M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v5l3 2",
  computer:"M3 4h18v12H3zM12 16v4m-5 0h10",
  chat:"M21 11.5a9 9 0 0 1-9 9 10 10 0 0 1-4-.9L3 21l1.3-4.8a9 9 0 1 1 16.7-4.7M8 10h8m-8 4h5",
  reviews:"M3 4h18v13H3zM12 17v4M8 21h8M6 11h3l2-4 3 7 2-3h2",
  // Design (icon.risk): the 异常 page is a warning triangle, not an inbox.
  events:"M10.3 4.5a2 2 0 0 1 3.4 0l8 14a1.7 1.7 0 0 1-1.5 2.5H3.8a1.7 1.7 0 0 1-1.5-2.5zM12 9v5m0 3v.2",
  // Design (icon.settings): 设置 is two sliders.
  sliders:"M3 7h4m4 0h10M3 17h10m4 0h4 M11 7a2 2 0 1 1-4 0 2 2 0 1 1 4 0 M17 17a2 2 0 1 1-4 0 2 2 0 1 1 4 0",
  overview:"M3 3h7v9H3zM14 3h7v5h-7zM3 16h7v5H3zM14 12h7v9h-7z",
  requests:"M5 3h10l4 4v14H5zM9 10h6m-6 4h6m-6 4h4",
  capabilities:"M12 3l10 5-10 5L2 8zM2 12l10 5 10-5M2 16l10 5 10-5",
  health:"M2 12h5l3-9 4 18 3-9h5",
  notifications:"M4 17h16l-2-4V9a6 6 0 0 0-12 0v4zM10 20q2 2 4 0",
  refresh:"M20 5v5h-5M4 19v-5h5M20 10a8 8 0 0 0-15-2m-1 6a8 8 0 0 0 15 2",
  plus:"M5 12h14M12 5v14",
  right:"m9 5 7 7-7 7",
  edit:"M4 20h4L19 9l-4-4L4 16zM14 6l4 4",
  plug:"M9 2v6m6-6v6M5 8h14m-1 0v4a6 6 0 0 1-12 0V8m6 10v4",
  wrench:"M21 7a6 6 0 0 1-7.8 6.9l-7.1 7a2.1 2.1 0 0 1-3-3l7-7A6 6 0 0 1 17 3l-4 4 4 4Z",
  heart:"M12 21 3 12a5.5 5.5 0 0 1 9-7 5.5 5.5 0 0 1 9 7Z",
  spark:"M10 3q1 8 8 9-7 1-8 9-1-8-8-9 7-1 8-9ZM19 2v6m-3-3h6m-3 11v5m-2.5-2.5h5",
  gear:"M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z",
};
export function Glyph({name}:{name:keyof typeof lines}) {
  return <svg className="work-icon" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={lines[name]} /></svg>;
}
export function Mark() {
  return <span className="work-mark"><Glyph name="health" /></span>;
}
type Nav = { view: Destination; navigate: (id:Destination)=>void };
export function Header({ actor, view, navigate, logout, pair, canChat, role, busy, search, healthAlert = false, unreadEvents = 0 }: Nav & {
  actor: Actor; logout:()=>void; pair:()=>void; canChat:boolean; role:string; busy:boolean; search:()=>void; healthAlert?:boolean; unreadEvents?:number;
}) {
  const local=actor.authMode==="local";
  const menu = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const close = (event:Event) => {
      if (menu.current?.open && !menu.current.contains(event.target as Node)) menu.current.open = false;
    };
    document.addEventListener("pointerdown",close);
    document.addEventListener("focusin",close);
    return () => {
      document.removeEventListener("pointerdown",close);
      document.removeEventListener("focusin",close);
    };
  },[]);
  const group = view==="chat" ? "chat" : view==="tasks" ? "tasks" : view==="settings" ? "settings" : isDesk(view) ? "events" : isHealth(view) ? "health" : "reviews";
  return <header className="work-header">
    <div className="product">
      {canChat
        ? <button type="button" aria-label="MonitorBot，返回对话" onClick={() => navigate("chat")}><Mark /></button>
        : <span role="img" aria-label="MonitorBot"><Mark /></span>}
      {actor.authMode==="fixture" && <small title="本地模拟数据">演示</small>}
    </div>
    <nav aria-label="主导航">
      {(["chat","tasks","events","reviews","health"] as const).map(id => (id === "chat" || id === "tasks") && !canChat ? null :
        <button key={id} aria-current={group===id ? "page":undefined} aria-description={id==="events" && unreadEvents ? unreadEvents+" 条未查看" : id==="health" && healthAlert ? "有异常" : undefined}
          onClick={()=>navigate(id)}>
          <Glyph name={id==="reviews"?"capabilities":id} />{{chat:"Bot 对话",tasks:"任务",reviews:"监控",events:"异常",health:"系统健康"}[id]}
          {/* The name stays "系统健康"; the dot is announced through the description. */}
          {id==="events" && unreadEvents>0 && <span className="nav-signal" aria-hidden="true" title={unreadEvents+" 条未查看"}/>}
          {id==="health" && healthAlert && <span className="nav-signal" aria-hidden="true" />}
        </button>)}
    </nav>
    <div className="work-user">
      <button className="nav-search" aria-label="搜索" title="搜索 (⌘ K / Ctrl K)" onClick={search}><Glyph name="search"/><span>搜索</span><kbd>⌘ K</kbd></button>
      {/* 定法 21: the header 设置 button (narrow screens keep only the gear, aria-label 设置). */}
      {canChat && <button className="nav-search nav-settings" aria-label="设置" title="设置" aria-current={group==="settings" ? "page" : undefined}
        onClick={()=>navigate("settings")}><Glyph name="sliders"/><span>设置</span></button>}
      {!local && <span className="account-name">{actor.displayName.replace(/^合成/,"")}</span>}
      <details ref={menu} onKeyDown={e=>{if(e.key==="Escape" && menu.current){ menu.current.open=false;menu.current.querySelector("summary")?.focus(); }}}>
        <summary aria-label={local?"这台电脑":"账号菜单"} className={local?"local-device":""}>
          {local?<><Glyph name="computer"/><span>这台电脑</span></>:actor.displayName.replace(/^合成/,"").slice(0,1)}
        </summary>
        <div className="account-sheet">
          {local ? <><strong>这台电脑</strong><span>对话和监控记录保存在本机</span></>
            : <><strong>{actor.displayName}</strong><span>{role}</span></>}
          {local && <button type="button" onClick={()=>{
            menu.current!.open=false;
            menu.current!.querySelector("summary")?.focus();
            pair();
          }}>授权新浏览器</button>}
          <button onClick={()=>{menu.current!.open=false; navigate("overview");}}>监控概况</button>
          {!local && <button type="button" disabled={busy} onClick={logout}>退出</button>}
        </div>
      </details>
    </div>
  </header>;
}
export function SectionTabs({view,navigate,canAudit,count=0}:Nav & {canAudit:boolean;count?:number}) {
  const order: View[] = isHealth(view) ? [...(view==="overview" ? ["overview" as const] : []),"health","notifications",...(canAudit?["audit" as const]:[])]
    : ["reviews","requests","gaps","capabilities"];
  const nav=useRef<HTMLElement>(null);
  useLayoutEffect(()=>{
    const el=nav.current?.querySelector<HTMLElement>("[aria-current]");
    if (el && nav.current && nav.current.scrollWidth>nav.current.clientWidth)
      el.scrollIntoView({inline:"nearest",block:"nearest"});
  },[view,count]);
  return <nav ref={nav} className="section-nav" aria-label="分类">
    {order.map(id=><button key={id} aria-current={id===view?"page":undefined} onClick={()=>navigate(id)}>
      {sections[id]}{id==="gaps" && count>0 && <small aria-label={count + " 条"}>{count}</small>}
    </button>)}
  </nav>;
}

// Native dialogs manage focus, keyboard traversal, Escape and focus restoration.
export function Dialog({title, busy, close, children, side=false, dismissOnBackdrop=false}:{
  title:string;busy:boolean;close:()=>void;children:ReactNode;side?:boolean;dismissOnBackdrop?:boolean;
}) {
  const ref=useRef<HTMLDialogElement>(null);
  useLayoutEffect(()=>{
    const el=ref.current!;
    el.showModal();
    return ()=>el.close();
  },[]);
  return <dialog ref={ref} aria-label={title} className={side?"detail-drawer":"edit-dialog"}
    onCancel={e=>{ e.preventDefault();e.stopPropagation();if(!busy)close(); }}
    onClick={e=>{
      if(!dismissOnBackdrop || busy || e.target!==e.currentTarget)return;
      const r=e.currentTarget.getBoundingClientRect();
      if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)close();
    }}
    onMouseDown={e=>{ if(side && e.target===ref.current && !busy) {
      const r=ref.current!.getBoundingClientRect();
      if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom) close();
    }}}>
    {children}
  </dialog>;
}
