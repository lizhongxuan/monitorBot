import { useEffect, useState } from "react";
import { ombApi } from "./omb-api";
import type {
  LiveRequestItem,
  LiveToolItem,
  OmbCompaction,
  OmbConnectorCard,
  OmbGoalRunCard,
  OmbOptionCard,
  OmbRoutineRunCard,
  OmbSecretCard,
  OmbSignInCard,
  OmbWidgetNode,
  OmbWidgetPayload,
  OmbWireTool,
} from "./omb-types";

export function OmbToolActivityCard({
  tool,
  threadId,
  messageId,
}: {
  tool: OmbWireTool | LiveToolItem;
  threadId?: string;
  messageId?: string;
}) {
  const [open, setOpen] = useState(false);
  const [fullOutput, setFullOutput] = useState<string | null>(null);
  const [loadingFull, setLoadingFull] = useState(false);

  const isLive = "status" in tool;
  const statusTone = isLive
    ? tool.status
    : tool.partial
      ? "running"
      : tool.ok === false
        ? "error"
        : "done";
  const statusGlyph = statusTone === "running" ? "◌" : statusTone === "error" ? "✕" : "✓";
  const displayName = (!isLive && tool.label) || tool.name;
  const clipped = !isLive && Boolean(tool.clipped);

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

  return (
    <details
      className={`omb-tool-card ${statusTone}`}
      open={open}
      onToggle={e => setOpen((e.currentTarget as HTMLDetailsElement).open)}
    >
      <summary className="omb-tool-summary">
        <span className={`omb-tool-dot ${statusTone}`} aria-hidden="true">{statusGlyph}</span>
        <span className="omb-tool-name">{displayName}</span>
        {tool.summary && <span className="omb-tool-brief">{tool.summary}</span>}
      </summary>
      <div className="omb-tool-body">
        {tool.input && (
          <div className="omb-tool-block">
            <div className="omb-tool-label">参数</div>
            <pre>{tool.input}</pre>
          </div>
        )}
        {(fullOutput !== null || tool.output) && (
          <div className="omb-tool-block">
            <div className="omb-tool-label">返回</div>
            <pre>{fullOutput ?? tool.output}</pre>
          </div>
        )}
        {clipped && fullOutput === null && threadId && messageId && (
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
  const [status, setStatus] = useState<OmbConnectorCard["status"]>(card.status);
  const [dismissed, setDismissed] = useState(Boolean(card.dismissed));
  const [polling, setPolling] = useState(card.status === "authorizing");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(card.error ?? null);

  useEffect(() => {
    setStatus(card.status);
    if (card.status === "authorizing") setPolling(true);
    if (card.status === "connected") setPolling(false);
  }, [card.status]);

  useEffect(() => {
    if (!polling || status === "connected" || dismissed) return;
    let cancelled = false;

    const check = async () => {
      try {
        const res = await ombApi.getConnectorCardStatus(botId, messageId, threadId);
        if (cancelled) return;
        if (res.connected || res.status === "connected" || res.status === "active") {
          setStatus("connected");
          setPolling(false);
          await ombApi.resumeConnectorCard(botId, messageId, threadId).catch(() => undefined);
          onConnected?.();
        } else if (res.status === "failed") {
          setStatus("failed");
          setPolling(false);
        }
      } catch {
        // Keep polling on transient error
      }
    };

    const timer = setInterval(() => void check(), 4000);
    const onFocus = () => void check();
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    return () => {
      cancelled = true;
      clearInterval(timer);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
    };
  }, [polling, status, dismissed, botId, messageId, threadId, onConnected]);

  if (dismissed || card.superseded) return null;

  const handleAuthorize = async () => {
    setBusy(true);
    setErr(null);
    try {
      const res = await ombApi.authorizeConnectorCard(botId, messageId, threadId, card.alias);
      if (res.url) {
        window.open(res.url, "_blank", "noopener,noreferrer");
        setStatus("authorizing");
        setPolling(true);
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
      setDismissed(true);
    } catch {
      setDismissed(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="omb-connector-card" role="region" aria-label={`安全连接 ${card.label}`}>
      <div className="omb-connector-head">
        <div className="omb-connector-title">
          <span className="omb-connector-plug" aria-hidden="true">⚡</span>
          <strong>{card.label || card.slug}</strong>
          {card.source === "mcp" && <span className="omb-badge-neutral">MCP</span>}
          {status === "connected" && <span className="omb-badge-success">已连接</span>}
          {status === "failed" && <span className="omb-badge-warn">连接失败</span>}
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

      {err && <div className="omb-inline-error">{err}</div>}

      <div className="omb-connector-foot">
        <span className="omb-muted">由你的机器人请求</span>
        {status === "connected" ? (
          <span className="omb-connected-text">✓ 已完成安全连接，机器人正在继续处理</span>
        ) : (
          <button type="button" className="omb-btn-dark" disabled={busy} onClick={() => void handleAuthorize()}>
            ⚡ {polling ? "等待完成连接…" : busy ? "打开中…" : "安全连接"}
          </button>
        )}
      </div>
    </div>
  );
}

export function OmbSecretCardView({
  card,
  botId,
  threadId,
  messageId,
}: {
  card: OmbSecretCard;
  botId: string;
  threadId: string;
  messageId: string;
}) {
  const [value, setValue] = useState("");
  const [provided, setProvided] = useState(Boolean(card.provided));
  const [dismissed, setDismissed] = useState(Boolean(card.dismissed));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(card.error ?? null);

  if (dismissed || card.superseded) return null;

  const submit = async () => {
    if (!value.trim()) return;
    setBusy(true);
    setErr(null);
    try {
      await ombApi.saveSecretCard(botId, messageId, threadId, value.trim());
      setValue("");
      setProvided(true);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "保存密钥失败");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="omb-connector-card" role="region" aria-label={`安全密钥 ${card.label}`}>
      <div className="omb-connector-head">
        <div className="omb-connector-title">
          <span aria-hidden="true">🔐</span>
          <strong>{card.label}</strong>
          {provided && <span className="omb-badge-success">已提供</span>}
        </div>
        {!provided && (
          <button
            type="button"
            className="omb-icon-btn"
            aria-label="关闭"
            onClick={() => {
              void ombApi.dismissSecretCard(botId, messageId, threadId).catch(() => undefined);
              setDismissed(true);
            }}
          >
            ✕
          </button>
        )}
      </div>
      <p className="omb-connector-desc">{card.description}</p>
      {err && <div className="omb-inline-error">{err}</div>}
      {!provided && (
        <div className="omb-request-answer-row">
          <input
            type="password"
            value={value}
            onChange={e => setValue(e.target.value)}
            placeholder={card.placeholder || "安全输入密钥（不会写入聊天记录）"}
          />
          <button type="button" className="omb-btn-primary small" disabled={busy || !value.trim()} onClick={() => void submit()}>
            {busy ? "保存中…" : "安全保存"}
          </button>
        </div>
      )}
    </div>
  );
}

export function OmbSignInCardView({
  card,
  botId,
  threadId,
  messageId,
}: {
  card: OmbSignInCard;
  botId: string;
  threadId: string;
  messageId: string;
}) {
  const [done, setDone] = useState(Boolean(card.done));
  const [cancelled, setCancelled] = useState(Boolean(card.cancelled));
  const [busy, setBusy] = useState(false);

  if (cancelled || card.superseded) return null;

  return (
    <div className="omb-connector-card" role="region" aria-label={`登录 ${card.site}`}>
      <div className="omb-connector-head">
        <div className="omb-connector-title">
          <span aria-hidden="true">🔑</span>
          <strong>登录 {card.site}</strong>
          {done && <span className="omb-badge-success">已完成</span>}
          {card.expired && <span className="omb-badge-warn">已过期</span>}
        </div>
      </div>
      <p className="omb-connector-desc">{card.instruction || card.reason || `需要你完成 ${card.site} 登录以便继续。`}</p>
      {!done && (
        <div className="omb-connector-foot">
          <a className="omb-inline-link" href={card.url} target="_blank" rel="noopener noreferrer">
            打开登录页面 ↗
          </a>
          <div className="omb-row-gap">
            <button
              type="button"
              className="omb-btn-ghost small"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                await ombApi.cancelSignInCard(botId, messageId, threadId).catch(() => undefined);
                setCancelled(true);
                setBusy(false);
              }}
            >
              取消
            </button>
            <button
              type="button"
              className="omb-btn-primary small"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                await ombApi.completeSignInCard(botId, messageId, threadId).catch(() => undefined);
                setDone(true);
                setBusy(false);
              }}
            >
              已完成登录
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export function OmbOptionCardView({
  card,
  botId,
  threadId,
}: {
  card: OmbOptionCard | LiveRequestItem;
  botId: string;
  threadId: string;
}) {
  const isLive = !("options" in card);
  const requestId = card.requestId;
  const requestType = card.requestType ?? "permission";
  const title = isLive ? (requestType === "question" ? "机器人提问" : "需要授权") : card.title;
  const summary = isLive ? card.summary : card.subtitle;
  const options = isLive ? (card.choices ?? []) : card.options;
  const alreadyAnswered = !isLive && Boolean(card.answered || card.dismissed);

  const [busy, setBusy] = useState(false);
  const [answerText, setAnswerText] = useState("");
  const [resolved, setResolved] = useState(alreadyAnswered);
  const [err, setErr] = useState<string | null>(null);

  const respond = async (behavior: "allow" | "deny" | "answer", opts?: { message?: string; always?: boolean }) => {
    if (!requestId) return;
    setBusy(true);
    setErr(null);
    try {
      await ombApi.respondRequest(botId, {
        threadId,
        requestId,
        behavior,
        ...(opts?.message ? { message: opts.message } : {}),
        ...(opts?.always ? { always: true } : {}),
      });
      setResolved(true);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "提交失败");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={`omb-request-card${resolved ? " resolved" : ""}`} role="region" aria-label={title}>
      <div className="omb-request-head">
        <strong>{title}</strong>
        {card.tool && <code className="omb-code-pill">{card.tool}</code>}
        {resolved && <span className="omb-badge-success">{!isLive && card.answered ? card.answered : "已处理"}</span>}
      </div>
      {summary && <p className="omb-request-summary">{summary}</p>}
      {err && <div className="omb-inline-error">{err}</div>}
      {!resolved && requestId && (
        <div className="omb-request-actions">
          {options.length > 0 ? (
            options.map((opt, idx) => (
              <button
                key={`${opt}-${idx}`}
                type="button"
                className={idx === 0 ? "omb-btn-primary small" : "omb-btn-secondary small"}
                disabled={busy}
                onClick={() => void respond(requestType === "question" ? "answer" : idx === 0 ? "allow" : "deny", { message: opt })}
              >
                {opt}
              </button>
            ))
          ) : requestType === "question" ? (
            <div className="omb-request-answer-row">
              <input
                value={answerText}
                onChange={e => setAnswerText(e.target.value)}
                placeholder="输入回复…"
                onKeyDown={e => {
                  if (e.key === "Enter" && answerText.trim() && !busy) void respond("answer", { message: answerText.trim() });
                }}
              />
              <button type="button" className="omb-btn-primary small" disabled={busy || !answerText.trim()} onClick={() => void respond("answer", { message: answerText.trim() })}>
                回复
              </button>
            </div>
          ) : (
            <>
              <button type="button" className="omb-btn-primary small" disabled={busy} onClick={() => void respond("allow")}>允许一次</button>
              <button type="button" className="omb-btn-secondary small" disabled={busy} onClick={() => void respond("allow", { always: true })}>始终允许</button>
              <button type="button" className="omb-btn-ghost small" disabled={busy} onClick={() => void respond("deny")}>拒绝</button>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function collectWidgetLines(node?: OmbWidgetNode): Array<{ text: string; url?: string }> {
  if (!node) return [];
  const out: Array<{ text: string; url?: string }> = [];
  if (node.text || node.label) out.push({ text: node.text || node.label!, ...(node.url ? { url: node.url } : {}) });
  for (const child of node.children ?? []) out.push(...collectWidgetLines(child));
  return out;
}

export function OmbWidgetCardView({ widget }: { widget: OmbWidgetPayload }) {
  const root = widget.root;
  const title = root?.title || "你的简报";
  const caption = root?.caption;
  const lines = collectWidgetLines(root).slice(0, 6);
  return (
    <div className="omb-briefing-card">
      <div className="omb-briefing-head">
        <strong>{title}</strong>
        {caption && <span className="omb-muted small">{caption}</span>}
      </div>
      {lines.length > 0 && (
        <ul className="omb-briefing-list">
          {lines.map((line, i) => (
            <li key={i}>
              {line.url ? <a href={line.url} target="_blank" rel="noopener noreferrer">{line.text}</a> : line.text}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function OmbGoalRunCardView({ goalRun }: { goalRun: OmbGoalRunCard }) {
  return (
    <div className="omb-briefing-card">
      <div className="omb-briefing-head">
        <strong>◎ 做到完成 · {goalRun.goal}</strong>
        <span className="omb-badge-accent">{goalRun.status} ({goalRun.turnCount}/{goalRun.maxTurns})</span>
      </div>
      {goalRun.detail && <p className="omb-muted">{goalRun.detail}</p>}
    </div>
  );
}

export function OmbRoutineRunCardView({ routineRun }: { routineRun: OmbRoutineRunCard }) {
  return (
    <div className="omb-briefing-card">
      <div className="omb-briefing-head">
        <strong>⏱ {routineRun.routineName}</strong>
        <span className={routineRun.status === "failed" ? "omb-badge-warn" : "omb-badge-success"}>{routineRun.status}</span>
      </div>
      {(routineRun.summary || routineRun.error) && <p className="omb-muted">{routineRun.error || routineRun.summary}</p>}
    </div>
  );
}

export function OmbCompactionDivider({ compaction }: { compaction: OmbCompaction }) {
  return (
    <details className="omb-compaction-divider">
      <summary>
        {compaction.fresh ? "已开启全新上下文" : `已压缩上下文（原 ${Math.round(compaction.tokensBefore / 1000)}k tokens）`}
      </summary>
      {compaction.summary && <p className="omb-muted">{compaction.summary}</p>}
    </details>
  );
}
