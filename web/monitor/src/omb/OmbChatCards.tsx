import { useEffect, useState } from "react";
import { ombApi } from "./omb-api";
import type {
  OmbBriefingCard,
  OmbConnectorCard,
  OmbRequestCard,
  OmbToolInfo,
} from "./omb-types";

export function OmbToolActivityCard({
  tool,
  threadId,
  messageId,
}: {
  tool: OmbToolInfo;
  threadId?: string;
  messageId?: string;
}) {
  const [open, setOpen] = useState(false);
  const [fullOutput, setFullOutput] = useState<string | null>(null);
  const [loadingFull, setLoadingFull] = useState(false);

  const loadFull = async () => {
    if (!threadId || !messageId || fullOutput !== null || loadingFull) return;
    setLoadingFull(true);
    try {
      const res = await ombApi.getToolOutput(threadId, messageId);
      setFullOutput(res.output ?? res.text ?? "");
    } catch {
      setFullOutput("无法加载完整输出");
    } finally {
      setLoadingFull(false);
    }
  };

  const statusTone = tool.status === "running" ? "running" : tool.ok === false || tool.status === "error" ? "error" : "done";
  const statusGlyph = statusTone === "running" ? "◌" : statusTone === "error" ? "✕" : "✓";

  return (
    <details
      className={`omb-tool-card ${statusTone}`}
      open={open}
      onToggle={e => setOpen((e.currentTarget as HTMLDetailsElement).open)}
    >
      <summary className="omb-tool-summary">
        <span className={`omb-tool-dot ${statusTone}`} aria-hidden="true">{statusGlyph}</span>
        <span className="omb-tool-name">{tool.title || tool.name}</span>
        {tool.summary && <span className="omb-tool-brief">{tool.summary}</span>}
      </summary>
      <div className="omb-tool-body">
        {tool.input !== undefined && (
          <div className="omb-tool-block">
            <div className="omb-tool-label">参数</div>
            <pre>{typeof tool.input === "string" ? tool.input : JSON.stringify(tool.input, null, 2)}</pre>
          </div>
        )}
        {(fullOutput !== null || tool.output) && (
          <div className="omb-tool-block">
            <div className="omb-tool-label">返回</div>
            <pre>{fullOutput ?? tool.output}</pre>
          </div>
        )}
        {tool.clipped && fullOutput === null && threadId && messageId && (
          <button type="button" className="omb-btn-ghost small" disabled={loadingFull} onClick={() => void loadFull()}>
            {loadingFull ? "加载完整输出…" : "查看完整输出"}
          </button>
        )}
      </div>
    </details>
  );
}

export function OmbConnectorCardView({
  card,
  botId,
  threadId,
  messageId,
  onConnected,
}: {
  card: OmbConnectorCard;
  botId: string;
  threadId: string;
  messageId: string;
  onConnected?: () => void;
}) {
  const [status, setStatus] = useState(card.connected ? "connected" : card.status || "pending");
  const [polling, setPolling] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    if (!polling || status === "connected" || status === "dismissed") return;
    let cancelled = false;

    const check = async () => {
      try {
        const res = await ombApi.getConnectorCardStatus(botId, messageId, threadId);
        if (cancelled) return;
        if (res.connected || res.status === "connected") {
          setStatus("connected");
          setPolling(false);
          await ombApi.resumeConnectorCard(botId, messageId, threadId).catch(() => undefined);
          onConnected?.();
        } else if (res.status === "expired") {
          setStatus("expired");
          setPolling(false);
        }
      } catch {
        // Keep polling on transient network errors
      }
    };

    const timer = setInterval(() => void check(), 4000);
    const onFocus = () => void check();
    window.addEventListener("focus", onFocus);
    return () => {
      cancelled = true;
      clearInterval(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, [polling, status, botId, messageId, threadId, onConnected]);

  if (status === "dismissed") return null;

  const handleAuthorize = async () => {
    setBusy(true);
    setErr(null);
    try {
      const res = await ombApi.authorizeConnectorCard(botId, messageId, threadId);
      const url = res.url || res.redirectUrl || res.authorizeUrl || card.authorizeUrl;
      if (url) {
        window.open(url, "_blank", "noopener,noreferrer");
        setPolling(true);
      } else if (res.ok) {
        setStatus("connected");
        onConnected?.();
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : "发起安全连接失败");
    } finally {
      setBusy(false);
    }
  };

  const handleDismiss = async () => {
    setBusy(true);
    try {
      await ombApi.dismissConnectorCard(botId, messageId, threadId);
      setStatus("dismissed");
    } catch {
      setStatus("dismissed");
    } finally {
      setBusy(false);
    }
  };

  const title = card.name || card.slug;

  return (
    <div className="omb-connector-card" role="region" aria-label={`安全连接 ${title}`}>
      <div className="omb-connector-head">
        <div className="omb-connector-title">
          <span className="omb-connector-plug" aria-hidden="true">⚡</span>
          <strong>{title}</strong>
          {status === "connected" && <span className="omb-badge-success">已连接</span>}
          {status === "expired" && <span className="omb-badge-warn">已过期</span>}
        </div>
        {status !== "connected" && (
          <button type="button" className="omb-icon-btn" aria-label="关闭卡片" disabled={busy} onClick={() => void handleDismiss()}>
            ✕
          </button>
        )}
      </div>

      {card.description && <p className="omb-connector-desc">{card.description}</p>}

      <p className="omb-connector-security">
        请在安全连接页面登录或输入应用密钥——绝不要在聊天里输入。
      </p>

      {card.related && card.related.length > 0 && (
        <div className="omb-connector-related">
          <span>也有用</span>
          {card.related.map(rel => (
            <span key={rel.slug} className="omb-chip">{rel.name}</span>
          ))}
        </div>
      )}

      {err && <div className="omb-inline-error">{err}</div>}

      <div className="omb-connector-foot">
        <span className="omb-muted">{card.requestedBy || "由你的机器人请求"}</span>
        {status === "connected" ? (
          <span className="omb-connected-text">✓ 已完成安全连接，机器人正在继续处理</span>
        ) : (
          <button
            type="button"
            className="omb-btn-dark"
            disabled={busy}
            onClick={() => void handleAuthorize()}
          >
            ⚡ {polling ? "等待完成连接…" : busy ? "打开中…" : "安全连接"}
          </button>
        )}
      </div>
    </div>
  );
}

export function OmbRequestCardView({
  request,
  botId,
  threadId,
}: {
  request: OmbRequestCard;
  botId: string;
  threadId: string;
}) {
  const [busy, setBusy] = useState(false);
  const [answerText, setAnswerText] = useState("");
  const [resolved, setResolved] = useState(request.resolved ?? false);
  const [err, setErr] = useState<string | null>(null);

  const respond = async (behavior: "allow" | "deny" | "answer", opts?: { message?: string; always?: boolean }) => {
    setBusy(true);
    setErr(null);
    try {
      await ombApi.respondRequest(botId, {
        threadId,
        requestId: request.requestId,
        behavior,
        ...(opts?.message ? { message: opts.message } : {}),
        ...(opts?.always ? { always: true } : {}),
      });
      setResolved(true);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "提交回复失败");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={`omb-request-card${resolved ? " resolved" : ""}`} role="region" aria-label="需要你决定">
      <div className="omb-request-head">
        <span className="omb-badge-accent">{request.requestType === "question" ? "机器人提问" : "需要授权"}</span>
        {request.tool && <code className="omb-code-pill">{request.tool}</code>}
        {resolved && <span className="omb-badge-success">已处理</span>}
      </div>
      {request.summary && <p className="omb-request-summary">{request.summary}</p>}
      {err && <div className="omb-inline-error">{err}</div>}
      {!resolved && (
        <div className="omb-request-actions">
          {request.choices && request.choices.length > 0 ? (
            request.choices.map((ch, idx) => (
              <button
                key={ch.id || ch.label || idx}
                type="button"
                className={idx === 0 ? "omb-btn-primary small" : "omb-btn-secondary small"}
                disabled={busy}
                onClick={() => void respond("answer", { message: ch.value || ch.label })}
              >
                {ch.label}
              </button>
            ))
          ) : request.requestType === "question" ? (
            <div className="omb-request-answer-row">
              <input
                value={answerText}
                onChange={e => setAnswerText(e.target.value)}
                placeholder="输入回复…"
                onKeyDown={e => {
                  if (e.key === "Enter" && answerText.trim() && !busy) {
                    void respond("answer", { message: answerText.trim() });
                  }
                }}
              />
              <button
                type="button"
                className="omb-btn-primary small"
                disabled={busy || !answerText.trim()}
                onClick={() => void respond("answer", { message: answerText.trim() })}
              >
                回复
              </button>
            </div>
          ) : (
            <>
              <button type="button" className="omb-btn-primary small" disabled={busy} onClick={() => void respond("allow")}>
                允许一次
              </button>
              <button type="button" className="omb-btn-secondary small" disabled={busy} onClick={() => void respond("allow", { always: true })}>
                始终允许
              </button>
              <button type="button" className="omb-btn-ghost small" disabled={busy} onClick={() => void respond("deny")}>
                拒绝
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}

export function OmbBriefingCardView({
  briefing,
  onOpen,
}: {
  briefing: OmbBriefingCard;
  onOpen?: () => void;
}) {
  return (
    <div className="omb-briefing-card">
      <div className="omb-briefing-head">
        <strong>{briefing.title || "你的简报"}</strong>
        {onOpen && (
          <button type="button" className="omb-btn-secondary small" onClick={onOpen}>
            打开
          </button>
        )}
      </div>
      {briefing.summary && <p className="omb-muted">{briefing.summary}</p>}
      {briefing.items && briefing.items.length > 0 && (
        <ul className="omb-briefing-list">
          {briefing.items.slice(0, 5).map((item, idx) => (
            <li key={idx}>
              {item.url ? (
                <a href={item.url} target="_blank" rel="noopener noreferrer">{item.title}</a>
              ) : (
                <span>{item.title}</span>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
