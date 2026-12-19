import type { ReactNode } from "react";
import { Glyph } from "./Navigation";

/** Keep the source outside the message text so copy and quote never include hidden details. */
export function SourceDetails({ label, className = "", children, onOpen }: {
  label: ReactNode;
  className?: string;
  onOpen?: () => void;
  children: ReactNode;
}) {
  return <details className={("source-details " + className).trim()} onToggle={event => {
    const el = event.currentTarget;
    if (el.open) {
      onOpen?.();
      el.scrollIntoView({ block: "nearest" });
    }
  }}>
    <summary><span>{label}</span><Glyph name="right" /></summary>
    <div className="source-body">{children}</div>
  </details>;
}
