import { useMemo, useState } from "react";
import { ombApi } from "./omb-api";
import type { OmbInboxItem } from "./omb-types";

function relativeTime(ts?: string | number): string {
  if (!ts) return "";
  const ms = typeof ts === "number" ? ts : Date.parse(ts);
  if (Number.isNaN(ms)) return "";
  const diffMin = Math.max(0, Math.floor((Date.now() - ms) / 60_000));
  if (diffMin < 1) return "刚刚";
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr} 小时前`;
  return `${Math.floor(diffHr / 24)} 天前`;
}

export function OmbInboxPanel({
  items,
  onSelectThread,
  onRefresh,
  onClose,
}: {
  items: OmbInboxItem[];
  onSelectThread: (botId: string, threadId?: string) => void;
  onRefresh: () => Promise<void>;
  onClose: () => void;
}) {
  const [tab, setTab] = useState<"all" | "my_work">("all");
  const [showEarlier, setShowEarlier] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState(false);

  const activeItems = useMemo(() => items.filter(i => !i.done && i.unread !== false), [items]);
  const earlierItems = useMemo(() => items.filter(i => i.done || i.unread === false), [items]);
  const myWorkItems = useMemo(() => activeItems.filter(i => i.mine || i.category === "my_work"), [activeItems]);

  const visibleActive = tab === "my_work" ? (myWorkItems.length ? myWorkItems : activeItems) : activeItems;

  const handleMarkAllRead = async () => {
    setBusy(true);
    try {
      await ombApi.markAllInboxRead();
      await onRefresh();
    } finally {
      setBusy(false);
    }
  };

  const handleOpenItem = async (item: OmbInboxItem) => {
    if (item.botId) onSelectThread(item.botId, item.threadId);
    const lineId = item.lineId || item.id;
    if (lineId && item.unread !== false) {
      void ombApi.markInboxLine(lineId, "read").then(() => onRefresh()).catch(() => undefined);
    }
  };

  return (
    <aside className={`omb-inbox-panel${expanded ? " expanded" : ""}`} aria-label="收件箱">
      <div className="omb-inbox-head">
        <h2>{activeItems.length > 0 ? `${activeItems.length} 项需要你处理` : "收件箱"}</h2>
        <div className="omb-row-gap">
          <button
            type="button"
            className="omb-icon-btn"
            title={expanded ? "收起宽度" : "展开宽度"}
            aria-label={expanded ? "收起宽度" : "展开宽度"}
            onClick={() => setExpanded(v => !v)}
          >
            {expanded ? "⇤" : "⇥"}
          </button>
          <button type="button" className="omb-icon-btn" title="关闭收件箱" aria-label="关闭收件箱" onClick={onClose}>
            ✕
          </button>
        </div>
      </div>

      <div className="omb-inbox-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={tab === "all"}
          className={tab === "all" ? "active" : ""}
          onClick={() => setTab("all")}
        >
          全部 <span>{activeItems.length}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "my_work"}
          className={tab === "my_work" ? "active" : ""}
          onClick={() => setTab("my_work")}
        >
          我的工作 <span>{myWorkItems.length || activeItems.length}</span>
        </button>
      </div>

      <p className="omb-inbox-hint">点开任意一项，即可在对应机器人会话中直接处理。</p>

      <div className="omb-inbox-list">
        {visibleActive.length === 0 ? (
          <div className="omb-empty small">目前没有待你处理的事项。</div>
        ) : (
          visibleActive.map(item => (
            <button
              key={item.lineId || item.id}
              type="button"
              className={`omb-inbox-card${item.unread !== false ? " unread" : ""}`}
              onClick={() => void handleOpenItem(item)}
            >
              <div className="omb-inbox-card-top">
                <span className="omb-inbox-dot" aria-hidden="true" />
                <strong>{item.title || "问过你"}</strong>
                <span className="omb-inbox-time">{relativeTime(item.createdAt ?? item.ts)}</span>
              </div>
              <div className="omb-inbox-meta">
                {item.botName || "Bot"}{item.threadTitle ? ` · ${item.threadTitle}` : ""}
              </div>
              {item.summary && <div className="omb-inbox-summary">{item.summary}</div>}
            </button>
          ))
        )}
      </div>

      <div className="omb-inbox-foot">
        <button type="button" className="omb-text-toggle" onClick={() => setShowEarlier(v => !v)}>
          {showEarlier ? "▾" : "▸"} 查看更早记录 ({earlierItems.length})
        </button>
        {activeItems.length > 0 && (
          <button type="button" className="omb-link-btn" disabled={busy} onClick={() => void handleMarkAllRead()}>
            全部标为已读
          </button>
        )}
      </div>

      {showEarlier && earlierItems.length > 0 && (
        <div className="omb-inbox-earlier">
          {earlierItems.slice(0, 20).map(item => (
            <button
              key={item.lineId || item.id}
              type="button"
              className="omb-inbox-card earlier"
              onClick={() => void handleOpenItem(item)}
            >
              <div className="omb-inbox-card-top">
                <strong>{item.title || item.botName || "记录"}</strong>
                <span className="omb-inbox-time">{relativeTime(item.createdAt ?? item.ts)}</span>
              </div>
              {item.summary && <div className="omb-inbox-summary">{item.summary}</div>}
            </button>
          ))}
        </div>
      )}
    </aside>
  );
}
