import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import type { Actor } from "./types";

export const sections = {
  reviews: "规则与采集器", overview: "运行总览", requests: "监控需求",
  capabilities: "能力目录", health: "系统健康", events: "事件与工单", notifications: "通知记录",
};
export type View = keyof typeof sections;
export type Destination = View | "chat";
export function locationView(): Destination {
  const id = location.hash.slice(1);
  return Object.hasOwn(sections, id) ? id as View : "chat";
}
const lines = {
  chat:"M21 11.5a9 9 0 0 1-9 9 10 10 0 0 1-4-.9L3 21l1.3-4.8a9 9 0 1 1 16.7-4.7M8 10h8m-8 4h5",
  reviews:"M3 4h18v13H3zM12 17v4M8 21h8M6 11h3l2-4 3 7 2-3h2",
  events:"M3 14l3-9h12l3 9v5H3zM3 14h6l1.5 2h3l1.5-2h6",
  overview:"M3 3h7v9H3zM14 3h7v5h-7zM3 16h7v5H3zM14 12h7v9h-7z",
  requests:"M5 3h10l4 4v14H5zM9 10h6m-6 4h6m-6 4h4",
  capabilities:"M12 3l10 5-10 5L2 8zM2 12l10 5 10-5M2 16l10 5 10-5",
  health:"M2 12h5l3-9 4 18 3-9h5",
  notifications:"M4 17h16l-2-4V9a6 6 0 0 0-12 0v4zM10 20q2 2 4 0",
  refresh:"M20 5v5h-5M4 19v-5h5M20 10a8 8 0 0 0-15-2m-1 6a8 8 0 0 0 15 2",
  plus:"M5 12h14M12 5v14",
};
export function Glyph({name}:{name:keyof typeof lines}) {
  return <svg className="work-icon" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={lines[name]} /></svg>;
}
export function Mark() {
  return <span className="work-mark"><Glyph name="health" /></span>;
}
type Nav = { view: Destination; navigate: (id:Destination)=>void };
const inbox = (view:Destination) => view === "events" || view === "notifications";
export function Header({ actor, view, navigate, logout, canChat, count, role, busy }: Nav & {
  actor: Actor; logout:()=>void; canChat:boolean; count:number; role:string; busy:boolean;
}) {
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
  const group = view === "chat" ? "chat" : inbox(view) ? "events" : "reviews";
  return <header className="work-header">
    <div className="product"><Mark /><strong>MonitorBot</strong></div>
    <nav aria-label="主导航">
      {(["chat","reviews","events"] as const).map(id => id === "chat" && !canChat ? null :
        <button key={id} aria-current={group===id ? "page":undefined} onClick={()=>navigate(id)}>
          <Glyph name={id} />{{chat:"对话",reviews:"监控",events:"告警"}[id]}
          {id === "events" && count > 0 && <span className="work-count" aria-hidden="true">{count>99?"99+":count}</span>}
        </button>)}
    </nav>
    <div className="work-user">
      {actor.authMode==="fixture" && <small title="本地模拟数据">演示</small>}
      <details ref={menu} onKeyDown={e=>{if(e.key==="Escape" && menu.current){ menu.current.open=false;menu.current.querySelector("summary")?.focus(); }}}>
        <summary aria-label="账号菜单">{actor.displayName.replace(/^合成/,"").slice(0,1)}</summary>
        <div className="account-sheet">
          <strong>{actor.displayName}</strong><span>{role}</span>
          <button type="button" disabled={busy} onClick={logout}>退出</button>
        </div>
      </details>
    </div>
  </header>;
}
export function SideNav({view,navigate}:Nav) {
  const order: View[] = inbox(view) ? ["events","notifications"] : ["reviews","overview","requests","capabilities","health"];
  return <nav className="section-nav" aria-label={inbox(view)?"告警管理":"监控管理"}>
    {order.map(id=><button key={id} aria-label={sections[id]} aria-current={id===view?"page":undefined} onClick={()=>navigate(id)}>
      <Glyph name={id}/><span>{({reviews:"监控项",overview:"总览",requests:"需求",capabilities:"能力",health:"健康",events:"事件",notifications:"通知"})[id]}</span>
    </button>)}
  </nav>;
}

// Native dialogs manage focus, keyboard traversal, Escape and focus restoration.
export function Dialog({title, busy, close, children, side=false}:{
  title:string;busy:boolean;close:()=>void;children:ReactNode;side?:boolean;
}) {
  const ref=useRef<HTMLDialogElement>(null);
  useLayoutEffect(()=>{
    const el=ref.current!;
    el.showModal();
    return ()=>el.close();
  },[]);
  return <dialog ref={ref} aria-label={title} className={side?"detail-drawer":"edit-dialog"}
    onCancel={e=>{ e.preventDefault();if(!busy)close(); }}
    onMouseDown={e=>{ if(side && e.target===ref.current && !busy) {
      const r=ref.current!.getBoundingClientRect();
      if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom) close();
    }}}>
    {children}
  </dialog>;
}
