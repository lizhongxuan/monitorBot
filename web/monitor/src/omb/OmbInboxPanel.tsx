import { useMemo, useState } from "react";
import { ombApi } from "./omb-api";
import type { OmbInboxRow, OmbNeedsYouItem } from "./omb-types";

function relativeTime(ms?: number): string {
  if (!ms) return "";
  const diffMin = Math.max(0, Math.floor((Date.now() - ms) / 60_000));
  if (diffMin < 1) return "刚刚";
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr} 小时前`;
  return `${Math.floor(diffHr / 24)} 天前`;
}

export function OmbInboxPanel({
  rows,
  needsYou,
  onSelectThread,
  onRefresh,
  onClose,
}: {
  rows: OmbInboxRow[];
  needsYou: OmbNeedsYouItem[];
  onSelectThread: (botId: string, threadId?: string) => void;
  onRefresh: () => Promise<void>;
  onClose: () => void;
}) {
  const [tab, setTab] = useState<"all" | "my_work">("all");
  const [showEarlier, setShowEarlier] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState(false);

  const activeRows = useMemo(() => rows.filter(r => r.tab === "needs-you"), [rows]);
  const earlierRows = useMemo(() => rows.filter(r => r.tab !== "needs-you"), [rows]);
  const myWorkRows = useMemo(
    () => activeRows.filter(r => r.kind === "ask" || Boolean(r.connector || r.card || r.secret || r.signIn)),
    [activeRows],
  );

  const totalCount = activeRows.length + needsYou.length;
  const visibleRows = tab === "my_work" ? myWorkRows : activeRows;

  const handleMarkAllRead = async () => {
    setBusy(true);
    try {
      await ombApi.markAllInboxRead();
      await onRefresh();
    } finally {
      setBusy(false);
    }
  };

  const openRow = (row: OmbInboxRow) => {
    const botId = row.origin?.botId || row.via?.botId || row.from.botId;
    if (botId) onSelectThread(botId, row.origin?.threadId);
    if (row.unread) {
      void ombApi.markInboxLine(row.id, "read").then(() => onRefresh()).catch(() => undefined);
    }
  };

  const openNeedsYou = (item: OmbNeedsYouItem) => {
    const botId = item.botId || item.botIds?.[0];
    if (botId) onSelectThread(botId, item.threadId);
  };

  return (
    <aside className={`omb-inbox-panel${expanded ? " expanded" : ""}`} aria-label="收件箱">
      <div className="omb-inbox-head">
        <h2>{totalCount > 0 ? `${totalCount} 项需要你处理` : "收件箱"}</h2>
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
        <button type="button" role="tab" aria-selected={tab === "all"} className={tab === "all" ? "active" : ""} onClick={() => setTab("all")}>
          全部 <span>{totalCount}</span>
        </button>
        <button type="button" role="tab" aria-selected={tab === "my_work"} className={tab === "my_work" ? "active" : ""} onClick={() => setTab("my_work")}>
          我的工作 <span>{myWorkRows.length + needsYou.length}</span>
        </button>
      </div>

      <p className="omb-inbox-hint">点开任意一项，即可在对应机器人会话中直接回复或完成安全连接。</p>

      <div className="omb-inbox-list">
        {needsYou.map(item => (
          <button key={`ny-${item.id}`} type="button" className="omb-inbox-card unread" onClick={() => openNeedsYou(item)}>
            <div className="omb-inbox-card-top">
              <span className="omb-inbox-dot" aria-hidden="true" />
              <strong>{item.kind === "connection" ? `连接 ${item.app || "应用"}` : item.kind === "question" ? "问过你" : "需要处理"}</strong>
              <span className="omb-inbox-time">{relativeTime(item.at)}</span>
            </div>
            {item.text && <div className="omb-inbox-summary">{item.text}</div>}
          </button>
        ))}

        {visibleRows.map(row => (
          <button
            key={row.id}
            type="button"
            className={`omb-inbox-card${row.unread ? " unread" : ""}`}
            onClick={() => openRow(row)}
          >
            <div className="omb-inbox-card-top">
              {row.unread && <span className="omb-inbox-dot" aria-hidden="true" />}
              <strong>{row.connector ? `连接 ${row.connector.label}` : row.kind === "ask" ? "问过你" : row.from.name}</strong>
              <span className="omb-inbox-time">{relativeTime(row.at)}</span>
            </div>
            <div className="omb-inbox-meta">
              {row.from.name}{row.origin?.title ? ` 在 ${row.origin.title}` : ""}
            </div>
            {row.text && <div className="omb-inbox-summary">{row.text}</div>}
          </button>
        ))}

        {totalCount === 0 && <div className="omb-empty small">目前没有待你处理的事项。</div>}
      </div>

      <div className="omb-inbox-foot">
        <button type="button" className="omb-text-toggle" onClick={() => setShowEarlier(v => !v)}>
          {showEarlier ? "▾" : "▸"} 查看更早记录 ({earlierRows.length})
        </button>
        {totalCount > 0 && (
          <button type="button" className="omb-link-btn" disabled={busy} onClick={() => void handleMarkAllRead()}>
            全部标为已读
          </button>
        )}
      </div>

      {showEarlier && earlierRows.length > 0 && (
        <div className="omb-inbox-earlier">
          {earlierRows.slice(0, 20).map(row => (
            <button key={row.id} type="button" className="omb-inbox-card earlier" onClick={() => openRow(row)}>
              <div className="omb-inbox-card-top">
                <strong>{row.from.name}</strong>
                <span className="omb-inbox-time">{relativeTime(row.at)}</span>
              </div>
              <div className="omb-inbox-summary">{row.text}</div>
            </button>
          ))}
        </div>
      )}
    </aside>
  );
}
