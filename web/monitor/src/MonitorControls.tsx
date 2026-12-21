import { useId, useRef, useState, type ReactNode } from "react";

// Key the controls by the version shown, so consent never survives a change to the plan.
export function MonitorControls({children, disabled, remove, title, impact}:{
  children:ReactNode; disabled:boolean; remove:(()=>void)|undefined; title:string; impact:string;
}) {
  const [confirm,setConfirm]=useState(false);
  const trigger=useRef<HTMLButtonElement>(null);
  const description=useId();
  function keep() {
    setConfirm(false);
    trigger.current?.focus({preventScroll:true});
  }
  return <>
    <div className="watch-controls">
      {children}
      {remove && <button type="button" className="watch-remove" ref={trigger} title={"删除「"+title+"」"}
        disabled={disabled} aria-expanded={confirm} aria-controls={confirm?description+"-group":undefined}
        onClick={()=>setConfirm(!confirm)}>删除</button>}
    </div>
    {remove && confirm && <div id={description+"-group"} className="watch-removal" role="group" aria-labelledby={description}
      onKeyDown={event=>{if(event.key==="Escape" && !disabled){event.preventDefault();keep();}}}>
      <p id={description}>删除「{title}」？{impact}</p>
      <button autoFocus type="button" className="button button-secondary" disabled={disabled} onClick={keep}>保留</button>
      <button type="button" className="button confirm-remove" disabled={disabled}
        onClick={()=>{if(!disabled){setConfirm(false);remove();}}}>确认删除</button>
    </div>}
  </>;
}
