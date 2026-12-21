import type { ReactNode } from "react";
import { Dialog } from "./Navigation";

// The settings page and the Bot panel share native modal focus, Escape and backdrop handling.
export function SettingDialog({title, close, busy=false, children}: {
  title:string; close:()=>void; busy?:boolean; children:ReactNode;
}) {
  return <Dialog title={title} busy={busy} close={close} dismissOnBackdrop>
    <header className="bc-dialog-head">
      <h2>{title}</h2>
      <button type="button" aria-label="关闭" disabled={busy} onClick={close}>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" /></svg>
      </button>
    </header>
    <div className="bc-dialog-body">{children}</div>
  </Dialog>;
}
