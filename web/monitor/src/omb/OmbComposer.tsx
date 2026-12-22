import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { composeOmbMessageText, ombApi } from "./omb-api";
import type {
  OmbContextBreakdown,
  OmbContextReading,
  OmbQueuedMessage,
  OmbUploadedAttachment,
} from "./omb-types";

function formatTokens(n?: number): string {
  if (typeof n !== "number" || !Number.isFinite(n)) return "—";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(Math.round(n));
}

const CONTEXT_ROW_ORDER = [
  { key: "systemPrompt", label: "系统提示" },
  { key: "memoryFiles", label: "记忆文件" },
  { key: "tools", label: "工具与 MCP" },
  { key: "skills", label: "技能与子智能体" },
  { key: "toolCalls", label: "工具调用与结果" },
  { key: "messages", label: "对话消息" },
  { key: "other", label: "其他" },
  { key: "reserved", label: "压缩预留" },
  { key: "free", label: "剩余空间" },
] as const;

function aggregateContextRows(breakdown: OmbContextBreakdown): Array<{ key: string; label: string; tokens: number; percent: number }> {
  const totals: Record<string, number> = {};
  const add = (k: string, t: number) => { totals[k] = (totals[k] ?? 0) + t; };
  for (const entry of breakdown.categories ?? []) {
    if (entry.kind === "free") add("free", entry.tokens);
    else if (entry.kind === "buffer") add("reserved", entry.tokens);
    else if (entry.id === "system_prompt") add("systemPrompt", entry.tokens);
    else if (entry.id === "memory_files") add("memoryFiles", entry.tokens);
    else if (entry.id === "system_tools" || entry.id === "mcp_tools" || entry.id === "mcp_instructions") add("tools", entry.tokens);
    else if (entry.id === "skills" || entry.id === "custom_agents") add("skills", entry.tokens);
    else if (entry.id === "messages") add("messages", entry.tokens);
    else add("other", entry.tokens);
  }
  const toolActivityTokens = (breakdown.messages?.toolCalls ?? 0) + (breakdown.messages?.toolResults ?? 0);
  if (toolActivityTokens > 0 && totals.messages) {
    const moved = Math.min(totals.messages, toolActivityTokens);
    totals.messages -= moved;
    add("toolCalls", moved);
  }
  const win = breakdown.window || 1;
  return CONTEXT_ROW_ORDER
    .filter(r => (totals[r.key] ?? 0) > 0)
    .map(r => ({
      key: r.key,
      label: r.label,
      tokens: totals[r.key]!,
      percent: Math.round((totals[r.key]! / win) * 1000) / 10,
    }));
}

export interface OmbComposerProps {
  botId: string;
  botName: string;
  threadId?: string | null;
  isGroup?: boolean;
  busy: boolean;
  summarizing?: boolean;
  contextReading?: OmbContextReading | null;
  queued: OmbQueuedMessage[];
  draftText: string;
  onDraftChange: (text: string) => void;
  onSend: (opts: { text: string; displayText: string; mode: "chat" | "goal" }) => Promise<void>;
  onStop: () => Promise<void>;
  onContextCompacted?: () => void;
  onStartedFresh?: (newThreadId?: string) => void;
}

export function OmbComposer({
  botId,
  botName,
  threadId,
  isGroup = false,
  busy,
  summarizing,
  contextReading,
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
  const [attachments, setAttachments] = useState<OmbUploadedAttachment[]>([]);
  const [uploading, setUploading] = useState(false);
  const [dragging, setDragging] = useState(false);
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
      if (e.ctrlKey && e.altKey && !e.metaKey && !e.shiftKey) {
        setNotice("Show and tell 需要 macOS 原生屏幕示范权限；你也可以直接粘贴或拖入截图说明步骤。");
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [plusOpen, contextOpen]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 180)}px`;
  }, [draftText]);

  const effectiveTokens = breakdown?.tokens ?? contextReading?.tokens;
  const effectiveWindow = breakdown?.window ?? contextReading?.window;
  const pct =
    typeof effectiveTokens === "number" && typeof effectiveWindow === "number" && effectiveWindow > 0
      ? Math.min(100, Math.round((effectiveTokens / effectiveWindow) * 100))
      : null;

  const breakdownRows = useMemo(
    () => (breakdown ? aggregateContextRows(breakdown) : []),
    [breakdown],
  );

  const openContextMenu = async () => {
    const next = !contextOpen;
    setContextOpen(next);
    if (next && !isGroup && threadId) {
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
      setBreakdown(null);
      onStartedFresh?.(res.threadId);
    } catch (e) {
      setNotice(e instanceof Error ? e.message : "开启新上下文失败");
    }
  };

  const uploadFiles = useCallback(async (files: File[]) => {
    if (files.length === 0) return;
    setUploading(true);
    setNotice(null);
    try {
      const uploaded: OmbUploadedAttachment[] = [];
      for (const file of files) {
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
  }, []);

  const handleToggleDictation = async () => {
    if (dictating && recorderRef.current) {
      recorderRef.current.stop();
      setDictating(false);
      return;
    }
    setNotice(null);
    if (!navigator.mediaDevices?.getUserMedia) {
      setNotice("当前环境不支持麦克风听写。");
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
          if (transcript) onDraftChange(draftText ? `${draftText} ${transcript}` : transcript);
          else setNotice("未识别到语音内容。");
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
      if (res.url) window.open(res.url, "_blank", "noopener,noreferrer");
      setInCall(true);
    } catch (e) {
      setNotice(e instanceof Error ? e.message : "实时语音通话未配置或暂不可用。");
    }
  };

  const submit = useCallback(async () => {
    const trimmed = draftText.trim();
    if ((!trimmed && attachments.length === 0) || sending) return;
    setSending(true);
    setNotice(null);
    const composedText = composeOmbMessageText(trimmed, attachments);
    const currentMode: "chat" | "goal" = goalMode ? "goal" : "chat";
    try {
      await onSend({ text: composedText, displayText: trimmed || attachments.map(a => a.name).join("、"), mode: currentMode });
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
    <div
      className={`omb-composer-wrap${dragging ? " dragging" : ""}`}
      onDragOver={e => { e.preventDefault(); setDragging(true); }}
      onDragLeave={() => setDragging(false)}
      onDrop={e => {
        e.preventDefault();
        setDragging(false);
        const files = Array.from(e.dataTransfer.files);
        if (files.length) void uploadFiles(files);
      }}
    >
      {queued.length > 0 && (
        <div className="omb-queue-strip" aria-label="排队中的消息">
          {queued.map(q => (
            <div key={q.id} className="omb-queue-item">
              <span className="omb-queue-badge">排队中</span>
              <span className="omb-queue-text">{q.text}</span>
              <button type="button" className="omb-btn-ghost small" onClick={() => void ombApi.steerQueued(botId, q.id, threadId ?? undefined).catch(() => undefined)}>
                插话
              </button>
              <button type="button" className="omb-icon-btn" title="取消排队" onClick={() => void ombApi.cancelQueued(botId, q.id, threadId ?? undefined).catch(() => undefined)}>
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
            <span key={`${att.path}-${idx}`} className="omb-attach-chip">
              {att.kind === "image" ? "🖼" : "📎"} {att.name}
              <button type="button" aria-label="移除附件" onClick={() => setAttachments(prev => prev.filter((_, i) => i !== idx))}>✕</button>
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
            onChange={e => { if (e.target.files) void uploadFiles(Array.from(e.target.files)); }}
          />
          {plusOpen && (
            <div className="omb-popover omb-plus-menu" role="menu">
              <button type="button" role="menuitem" onClick={() => { setPlusOpen(false); fileInputRef.current?.click(); }}>
                <span className="omb-menu-icon">📎</span>
                <span>附加文件</span>
              </button>
              {!isGroup && (
                <button type="button" role="menuitem" className={goalMode ? "active" : ""} onClick={() => { setGoalMode(v => !v); setPlusOpen(false); }}>
                  <span className="omb-menu-icon">◎</span>
                  <span>做到完成</span>
                  {goalMode && <span className="omb-badge-accent">已开</span>}
                </button>
              )}
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setPlusOpen(false);
                  setNotice("Show and tell 需要 macOS 原生屏幕示范权限；你也可以直接粘贴或拖入截图说明步骤。");
                }}
              >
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
          onPaste={e => {
            const files = Array.from(e.clipboardData?.files ?? []);
            if (files.length) {
              e.preventDefault();
              void uploadFiles(files);
            }
          }}
          onKeyDown={e => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void submit();
            }
          }}
        />

        <div className="omb-composer-right">
          {!isGroup && (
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
                      {effectiveWindow ? ` · ${formatTokens(effectiveTokens)} / ${formatTokens(effectiveWindow)}` : ""}
                    </span>
                  </div>
                  <div className="omb-ctx-bar">
                    <div className="omb-ctx-fill" style={{ width: `${pct ?? 0}%` }} />
                  </div>

                  {loadingBreakdown ? (
                    <div className="omb-muted small">正在读取详细分布…</div>
                  ) : breakdownRows.length > 0 ? (
                    <ul className="omb-ctx-list">
                      {breakdownRows.map(row => (
                        <li key={row.key}>
                          <span>{row.label}</span>
                          <span>{formatTokens(row.tokens)} ({row.percent}%)</span>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <div className="omb-muted small">当前会话由 OpenMausBot 原生管理上下文续接与压缩。</div>
                  )}

                  {breakdown?.autoCompact && (
                    <div className="omb-muted small">已开启提供方自动压缩。</div>
                  )}

                  <div className="omb-ctx-actions">
                    <button type="button" className="omb-btn-secondary small" disabled={compacting || summarizing || busy} onClick={() => void handleCompact()}>
                      {compacting || summarizing ? "压缩中…" : "立即压缩上下文"}
                    </button>
                    <button type="button" className="omb-btn-ghost small" disabled={busy} onClick={() => void handleStartFresh()}>
                      开始新对话
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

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
            <button type="button" className="omb-circle-btn stop" title="停止生成" aria-label="停止生成" onClick={() => void onStop()}>
              ■
            </button>
          ) : draftText.trim() || attachments.length > 0 ? (
            <button type="button" className="omb-circle-btn send" title={busy ? "加入队列" : "发送"} aria-label={busy ? "加入队列" : "发送"} disabled={sending || uploading} onClick={() => void submit()}>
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
