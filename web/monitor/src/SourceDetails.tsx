import { createContext, useContext, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Dialog, Glyph } from "./Navigation";

// Keep the original disclosure everywhere outside the review rail, including nested source data.
export const ReviewDetailsMode = createContext(false);

function ReviewDetails({label, children, onOpen}: {
  label: ReactNode; children: ReactNode; onOpen: (() => void) | undefined;
}) {
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  return <>
    <button type="button" className="review-more" aria-haspopup="dialog" onClick={() => {
      setOpen(true);
      onOpen?.();
    }}>{label}<Glyph name="right" /></button>
    {open && createPortal(
      <Dialog title="审核详情" busy={false} close={close} dismissOnBackdrop>
        <header className="review-dialog-head">
          <h2>审核详情</h2>
          <button type="button" className="drawer-close" aria-label="关闭审核详情" onClick={close}>×</button>
        </header>
        <div className="review-dialog-body" onClick={e => {
          if (e.target instanceof Element && e.target.closest("a[href],button.text-link")) close();
        }}>
          <ReviewDetailsMode.Provider value={false}>{children}</ReviewDetailsMode.Provider>
        </div>
      </Dialog>, document.body)}
  </>;
}

/** Keep the source outside the message text so copy and quote never include hidden details. */
export function SourceDetails({ label, openLabel, reviewLabel, className = "", children, onOpen, scrollOnOpen = true }: {
  label: ReactNode;
  openLabel?: string;
  reviewLabel?: string;
  className?: string;
  onOpen?: () => void;
  scrollOnOpen?: boolean;
  children: ReactNode;
}) {
  const inReviewRail = useContext(ReviewDetailsMode);
  if (inReviewRail) {
    return <ReviewDetails label={reviewLabel ?? label} onOpen={onOpen}>
      {reviewLabel && <strong>{label}</strong>}
      {children}
    </ReviewDetails>;
  }
  return <details className={("source-details " + className).trim()} onToggle={event => {
    const el = event.currentTarget;
    if (el.open) {
      onOpen?.();
      if (scrollOnOpen) el.scrollIntoView({ block: "nearest" });
    }
  }}>
    <summary>
      <span className={openLabel ? "when-closed" : undefined}>{label}</span>
      {openLabel && <span className="when-open">{openLabel}</span>}
      <Glyph name="right" />
    </summary>
    <div className="source-body">{children}</div>
  </details>;
}
