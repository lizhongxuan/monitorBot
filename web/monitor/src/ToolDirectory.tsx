import { useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { Glyph } from "./Navigation";
import { Records } from "./Records";

export const toolTitles = { builtin: "内置工具", skills: "插件", apps: "连接器" };
export type ToolArea = keyof typeof toolTitles;
const prompts = { builtin: "搜索工具名称或用途", skills: "搜索插件或用途", apps: "搜索应用或用途" };

export function ToolDirectory({ area, back, children }: {
  area: ToolArea;
  back: () => void;
  children: (term: string) => ReactNode;
}) {
  const [query, search] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const label = area === "builtin" ? "搜索工具" : "搜索" + toolTitles[area];
  return <>
    <header className="tool-header">
      <button type="button" className="text-link" aria-label="返回工具" onClick={back}>
        <Glyph name="right"/>工具
      </button>
      <h2 id="tool-page-title" tabIndex={-1}>{toolTitles[area]}</h2>
      <div className="tool-lookup">
        <Glyph name="search"/>
        <input ref={input} type="search" aria-label={label} placeholder={prompts[area]} value={query}
          onChange={e => search(e.target.value)}
          onKeyDown={e => {
            if (e.key === "Escape" && !e.nativeEvent.isComposing) search("");
          }}/>
        {query && <button type="button" aria-label="清除筛选" onClick={() => {
          search("");
          input.current?.focus();
        }}>×</button>}
      </div>
    </header>
    {children(query.trim().toLowerCase())}
  </>;
}

function onResize(update: () => void) {
  window.addEventListener("resize", update);
  return () => window.removeEventListener("resize", update);
}
// Reserve space for the workspace tabs, search, group headings and page controls.
function pageSize() {
  const reserved = window.innerWidth <= 760 ? 372 : 360;
  return Math.max(2, Math.min(10, Math.floor((window.innerHeight - reserved) / 76)));
}

export function ToolRecords<T>({ items, children, initialIndex = 0 }: {
  items: T[];
  children: (page: T[]) => ReactNode;
  initialIndex?: number;
}) {
  const size = useSyncExternalStore(onResize, pageSize);
  return <Records showPage items={items} size={size} initialIndex={initialIndex}>{children}</Records>;
}
