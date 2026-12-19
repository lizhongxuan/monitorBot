import type { ReactNode } from "react";
import { Glyph } from "./Navigation";

/** Keep the source outside the message text so copy and quote never include hidden details. */
export function SourceDetails({ label, openLabel, className = "", children, onOpen, scrollOnOpen = true }: {
  label: ReactNode;
  openLabel?: string;
  className?: string;
  onOpen?: () => void;
  scrollOnOpen?: boolean;
  children: ReactNode;
}) {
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
