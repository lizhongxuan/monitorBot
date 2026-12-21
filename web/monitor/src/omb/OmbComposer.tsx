import { useCallback, useEffect, useRef, useState } from "react";
import { ombApi } from "./omb-api";
import type {
  OmbAttachment,
  OmbContextBreakdown,
  OmbContextUsage,
  OmbQueuedMessage,
} from "./omb-types";

function formatTokens(n?: number): string {
  if (typeof n !== "number" || !Number.isFinite(n)) return "—";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(Math.round(n));
}

export interface OmbComposerProps {
  botId: string;
  botName: string;
  threadId?: string | null;
  busy: boolean;
  summarizing?: boolean;
  contextUsage?: OmbContextUsage | null;
  queued: OmbQueuedMessage[];
  draftText: string;
  onDraftChange: (text: string) => void;
  onSend: (opts: { text: string; mode: "chat" | "goal"; attachments: OmbAttachment[] }) => Promise<void>;
  onStop: () => Promise<void>;
  onContextCompacted?: () => void;
  onStartedFresh?: (newThreadId?: string) => void;
}

export function OmbComposer({
  botId,
  botName,
  threadId,
  busy,
  summarizing,
  contextUsage,
  queued,
  draftText,
  onDraftChange,
  onSend,
  onStop,
  onContextCompacted,
  onStartedFresh,
}: OmbComposerProps) {
  const [goalMode, setGoalMode] = useState(false);
  const [plusOpen, setPlusOpen] = useState(false);
  const [contextOpen, setContextOpen] = useState(false);
  const [breakdown, setBreakdown] = useState<OmbContextBreakdown | null>(null);
  const [loadingBreakdown, setLoadingBreakdown] = useState(false);
  const [compacting, setCompacting] = useState(false);
  const [attachments, setAttachments] = useState<OmbAttachment[]>([]);
  const [uploading, setUploading] = useState(false);
  const [dictating, setDictating] = useState(false);
  const [inCall, setInCall] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [sending, setSending] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const plusMenuRef = useRef<HTMLDivElement>(null);
  const ctxMenuRef = useRef<HTMLDivElement>(null);

  // Close popovers on outside click / Escape
  useEffect(() => {
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (plusOpen && plusMenuRef.current && !plusMenuRef.current.contains(target)) setPlusOpen(false);
      if (contextOpen && ctxMenuRef.current && !ctxMenuRef.current.contains(target)) setContextOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setPlusOpen(false);
        setContextOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [plusOpen, contextOpen]);

  // Auto-resize textarea
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 180)}px`;
  }, [draftText]);

  const pct =
    contextUsage?.contextTokens && contextUsage?.contextWindow
      ? Math.min(100, Math.round((contextUsage.contextTokens / contextUsage.contextWindow) * 100))
      : null;

  const openContextMenu = async () => {
    const next = !contextOpen;
    setContextOpen(next);
    if (next && threadId) {
      setLoadingBreakdown(true);
      try {
        const res = await ombApi.getContextBreakdown(botId, threadId);
        setBreakdown(res.breakdown ?? null);
      } catch {
        setBreakdown(null);
      } finally {
        setLoadingBreakdown(false);
      }
    }
  };

  const handleCompact = async () => {
    setCompacting(true);
    setNotice(null);
    try {
      await ombApi.compactContext(botId, threadId ?? undefined);
      setNotice("已发起上下文压缩，完成后对话仍可继续浏览。");
      onContextCompacted?.();
    } catch (e) {
      setNotice(e instanceof Error ? e.message : "压缩上下文失败");
    } finally {
      setCompacting(false);
    }
  };

  const handleStartFresh = async () => {
    setNotice(null);
    try {
      const res = await ombApi.startFresh(botId, threadId ?? undefined);
      setContextOpen(false);
      onStartedFresh?.(res.threadId);
    } catch (e) {
      setNotice(e instanceof Error ? e.message : "开启新上下文失败");
    }
  };

  const handleFilesSelected = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setUploading(true);
    setNotice(null);
    try {
      const uploaded: OmbAttachment[] = [];
      for (const file of Array.from(files)) {
        const saved = await ombApi.uploadFile(file);
        uploaded.push(saved);
      }
      setAttachments(prev => [...prev, ...uploaded]);
    } catch (e) {
      setNotice(e instanceof Error ? e.message : "上传附件失败");
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };

  const handleToggleDictation = async () => {
    if (dictating && recorderRef.current) {
      recorderRef.current.stop();
      setDictating(false);
      return;
    }
    setNotice(null);
    if (!navigator.mediaDevices?.getUserMedia) {
      setNotice("当前浏览器环境不支持麦克风听写。");
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const recorder = new MediaRecorder(stream);
      chunksRef.current = [];
      recorder.ondataavailable = (ev) => {
        if (ev.data.size > 0) chunksRef.current.push(ev.data);
      };
      recorder.onstop = async () => {
        stream.getTracks().forEach(t => t.stop());
        const blob = new Blob(chunksRef.current, { type: recorder.mimeType || "audio/webm" });
        chunksRef.current = [];
        if (blob.size < 100) return;
        try {
          const buf = await blob.arrayBuffer();
          const res = await ombApi.transcribeAudio(buf, blob.type || "audio/wav");
          const transcript = (res.text || res.transcript || "").trim();
          if (transcript) {
            onDraftChange(draftText ? `${draftText} ${transcript}` : transcript);
          } else {
            setNotice("未识别到语音内容。");
          }
        } catch (e) {
          setNotice(e instanceof Error ? e.message : "语音转文字服务未配置或暂不可用。");
        }
      };
      recorderRef.current = recorder;
      recorder.start();
      setDictating(true);
    } catch {
      setNotice("未能获取麦克风权限，请在系统设置中允许访问麦克风。");
    }
  };

  const handleToggleLiveCall = async () => {
    setNotice(null);
    if (inCall) {
      await ombApi.endLiveCall().catch(() => undefined);
      setInCall(false);
      return;
    }
    try {
      const res = await ombApi.startLiveCall(botId, threadId ?? undefined);
      if (res.url) {
        window.open(res.url, "_blank", "noopener,noreferrer");
      }
      setInCall(true);
    } catch (e) {
      setNotice(e instanceof Error ? e.message : "实时语音通话未配置或暂不可用。");
    }
  };

  const handleShowAndTell = () => {
    setPlusOpen(false);
    setNotice("Show and tell 需要 macOS 原生屏幕示范权限；当前网页模式暂不支持直接录制屏幕，你也可以附加截图说明步骤。");
  };

  const submit = useCallback(async () => {
    const trimmed = draftText.trim();
    if ((!trimmed && attachments.length === 0) || sending) return;
    setSending(true);
    setNotice(null);
    const currentAttachments = attachments;
    const currentMode: "chat" | "goal" = goalMode ? "goal" : "chat";
    try {
      await onSend({ text: trimmed, mode: currentMode, attachments: currentAttachments });
      onDraftChange("");
      setAttachments([]);
    } catch (e) {
      setNotice(e instanceof Error ? e.message : "发送失败，请重试");
    } finally {
      setSending(false);
    }
  }, [draftText, attachments, sending, goalMode, onSend, onDraftChange]);

  const radius = 8;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = pct !== null ? circumference * (1 - pct / 100) : circumference;

  return (
    <div className="omb-composer-wrap">
      {queued.length > 0 && (
        <div className="omb-queue-strip" aria-label="排队中的消息">
          {queued.map(q => (
            <div key={q.id} className="omb-queue-item">
              <span className="omb-queue-badge">排队中</span>
              <span className="omb-queue-text">{q.text}</span>
              <button
                type="button"
                className="omb-btn-ghost small"
                onClick={() => void ombApi.steerQueued(botId, q.id, threadId ?? undefined).catch(() => undefined)}
              >
                插话
              </button>
              <button
                type="button"
                className="omb-icon-btn"
                title="取消排队"
                onClick={() => void ombApi.cancelQueued(botId, q.id, threadId ?? undefined).catch(() => undefined)}
              >
                ✕
              </button>
            </div>
          ))}
        </div>
      )}

      {notice && (
        <div className="omb-composer-notice" role="status">
          <span>{notice}</span>
          <button type="button" className="omb-icon-btn" aria-label="关闭提示" onClick={() => setNotice(null)}>✕</button>
        </div>
      )}

      {(attachments.length > 0 || goalMode) && (
        <div className="omb-composer-chips">
          {goalMode && (
            <span className="omb-mode-chip">
              ◎ 做到完成模式
              <button type="button" aria-label="关闭做到完成模式" onClick={() => setGoalMode(false)}>✕</button>
            </span>
          )}
          {attachments.map((att, idx) => (
            <span key={`${att.name}-${idx}`} className="omb-attach-chip">
              {att.isImage ? "🖼" : "📎"} {att.filename || att.name}
              <button
                type="button"
                aria-label="移除附件"
                onClick={() => setAttachments(prev => prev.filter((_, i) => i !== idx))}
              >
                ✕
              </button>
            </span>
          ))}
        </div>
      )}

      <div className="omb-composer-bar">
        <div className="omb-composer-left" ref={plusMenuRef}>
          <button
            type="button"
            className={`omb-circle-btn${plusOpen ? " active" : ""}`}
            aria-label="更多操作"
            aria-expanded={plusOpen}
            onClick={() => setPlusOpen(v => !v)}
          >
            +
          </button>
          <input
            ref={fileInputRef}
            type="file"
            multiple
            hidden
            onChange={e => void handleFilesSelected(e.target.files)}
          />
          {plusOpen && (
            <div className="omb-popover omb-plus-menu" role="menu">
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setPlusOpen(false);
                  fileInputRef.current?.click();
                }}
              >
                <span className="omb-menu-icon">📎</span>
                <span>附加文件</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className={goalMode ? "active" : ""}
                onClick={() => {
                  setGoalMode(v => !v);
                  setPlusOpen(false);
                }}
              >
                <span className="omb-menu-icon">◎</span>
                <span>做到完成</span>
                {goalMode && <span className="omb-badge-accent">已开</span>}
              </button>
              <button type="button" role="menuitem" onClick={handleShowAndTell}>
                <span className="omb-menu-icon">✦</span>
                <span>Show and tell</span>
                <kbd>⌃⌥</kbd>
              </button>
            </div>
          )}
        </div>

        <textarea
          ref={textareaRef}
          rows={1}
          value={draftText}
          onChange={e => onDraftChange(e.target.value)}
          placeholder={uploading ? "正在上传附件…" : `给 ${botName} 发消息`}
          aria-label={`给 ${botName} 发消息`}
          onKeyDown={e => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void submit();
            }
          }}
        />

        <div className="omb-composer-right">
          {/* Context Meter (data-composer-context) */}
          <div className="omb-ctx-wrap" ref={ctxMenuRef}>
            <button
              type="button"
              data-composer-context="true"
              className={`omb-circle-btn omb-ctx-btn${pct !== null && pct >= 80 ? " warn" : ""}`}
              title={pct !== null ? `上下文已用 ${pct}%` : "上下文用量与压缩"}
              aria-label="上下文用量与压缩"
              aria-expanded={contextOpen}
              onClick={() => void openContextMenu()}
            >
              <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
                <circle cx="10" cy="10" r={radius} fill="none" stroke="currentColor" strokeOpacity="0.2" strokeWidth="2" />
                <circle
                  cx="10"
                  cy="10"
                  r={radius}
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeDasharray={circumference}
                  strokeDashoffset={dashOffset}
                  strokeLinecap="round"
                  transform="rotate(-90 10 10)"
                />
              </svg>
            </button>

            {contextOpen && (
              <div className="omb-popover omb-ctx-popover" role="dialog" aria-label="上下文用量">
                <div className="omb-ctx-head">
                  <strong>上下文窗口</strong>
                  <span>
                    {pct !== null ? `${pct}%` : "暂无读数"}
                    {contextUsage?.contextWindow
                      ? ` · ${formatTokens(contextUsage.contextTokens)} / ${formatTokens(contextUsage.contextWindow)}`
                      : ""}
                  </span>
                </div>
                <div className="omb-ctx-bar">
                  <div className="omb-ctx-fill" style={{ width: `${pct ?? 0}%` }} />
                </div>

                {loadingBreakdown ? (
                  <div className="omb-muted small">正在读取详细分布…</div>
                ) : breakdown?.categories && breakdown.categories.length > 0 ? (
                  <ul className="omb-ctx-list">
                    {breakdown.categories.map(cat => (
                      <li key={cat.key}>
                        <span>{cat.label}</span>
                        <span>{formatTokens(cat.tokens)}</span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <div className="omb-muted small">
                    当前会话由 OpenMausBot 原生管理上下文续接与压缩。
                  </div>
                )}

                <div className="omb-ctx-actions">
                  <button
                    type="button"
                    className="omb-btn-secondary small"
                    disabled={compacting || summarizing || busy}
                    onClick={() => void handleCompact()}
                  >
                    {compacting || summarizing ? "压缩中…" : "立即压缩上下文"}
                  </button>
                  <button
                    type="button"
                    className="omb-btn-ghost small"
                    disabled={busy}
                    onClick={() => void handleStartFresh()}
                  >
                    开始新对话
                  </button>
                </div>
              </div>
            )}
          </div>

          <button
            type="button"
            className={`omb-circle-btn${dictating ? " recording" : ""}`}
            title={dictating ? "停止语音听写" : "语音听写"}
            aria-label={dictating ? "停止语音听写" : "语音听写"}
            onClick={() => void handleToggleDictation()}
          >
            🎙
          </button>

          {busy && !draftText.trim() && attachments.length === 0 ? (
            <button
              type="button"
              className="omb-circle-btn stop"
              title="停止生成"
              aria-label="停止生成"
              onClick={() => void onStop()}
            >
              ■
            </button>
          ) : draftText.trim() || attachments.length > 0 ? (
            <button
              type="button"
              className="omb-circle-btn send"
              title={busy ? "加入队列" : "发送"}
              aria-label={busy ? "加入队列" : "发送"}
              disabled={sending || uploading}
              onClick={() => void submit()}
            >
              ↑
            </button>
          ) : (
            <button
              type="button"
              className={`omb-circle-btn voice${inCall ? " recording" : ""}`}
              title={inCall ? "结束实时语音" : "实时语音会话"}
              aria-label={inCall ? "结束实时语音" : "实时语音会话"}
              onClick={() => void handleToggleLiveCall()}
            >
              {inCall ? "■" : "ılı"}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
