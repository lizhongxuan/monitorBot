import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { MarkdownReply } from "../MarkdownReply";
import { ombApi } from "./omb-api";
import { OmbAppsDialog } from "./OmbAppsDialog";
import {
  OmbCompactionDivider,
  OmbConnectorCardView,
  OmbGoalRunCardView,
  OmbOptionCardView,
  OmbRoutineRunCardView,
  OmbSecretCardView,
  OmbSignInCardView,
  OmbToolActivityCard,
  OmbWidgetCardView,
} from "./OmbChatCards";
import { OmbComposer } from "./OmbComposer";
import { OmbInboxPanel } from "./OmbInboxPanel";
import { OmbModelPicker, OmbSettingsDialog } from "./OmbSettingsDialog";
import { useOmbStore } from "./omb-store";
import type { OmbMessage } from "./omb-types";
import "./omb.css";

function formatMsgTime(ms?: number): string {
  if (!ms) return "";
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
}

export interface OmbChatWorkspaceProps {
  visible: boolean;
  prefill?: string;
  onClearPrefill?: () => void;
  onOpenLegacyHistory?: () => void;
  onOpenBusinessTasks?: () => void;
  onOpenBusinessSettings?: () => void;
  onEngineUnavailable?: () => void;
}

export function OmbChatWorkspace({
  visible,
  prefill,
  onClearPrefill,
  onOpenLegacyHistory,
  onOpenBusinessTasks,
  onOpenBusinessSettings,
  onEngineUnavailable,
}: OmbChatWorkspaceProps) {
  const store = useOmbStore(true);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [sidebarSearch, setSidebarSearch] = useState("");
  const [inboxOpen, setInboxOpen] = useState(false);
  const [appsOpen, setAppsOpen] = useState(false);
  const [appsInitialTab, setAppsInitialTab] = useState<"apps" | "mcp">("apps");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [newMenuOpen, setNewMenuOpen] = useState(false);
  const [draftsByThread, setDraftsByThread] = useState<Record<string, string>>({});
  const [replyingTo, setReplyingTo] = useState<OmbMessage | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [atBottom, setAtBottom] = useState(true);

  const feedRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!prefill) return;
    const key = store.selectedThreadId || store.selectedBotId || "default";
    setDraftsByThread(prev => ({ ...prev, [key]: prefill }));
    onClearPrefill?.();
  }, [prefill, store.selectedBotId, store.selectedThreadId, onClearPrefill]);

  useEffect(() => {
    const el = feedRef.current;
    if (!el || !atBottom) return;
    el.scrollTop = el.scrollHeight;
  }, [store.activeMessages.length, store.activeLiveTurn?.assistantText, store.activeLiveTurn?.tools.size, atBottom]);

  const handleScroll = () => {
    const el = feedRef.current;
    if (!el) return;
    setAtBottom(el.scrollHeight - el.scrollTop - el.clientHeight < 48);
  };

  const scrollToBottom = () => {
    const el = feedRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    setAtBottom(true);
  };

  const filteredBots = useMemo(() => {
    const q = sidebarSearch.trim().toLowerCase();
    const list = store.bots.filter(b => !q || b.name.toLowerCase().includes(q) || (b.description ?? "").toLowerCase().includes(q));
    return list.sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)));
  }, [store.bots, sidebarSearch]);

  const filteredGroups = useMemo(() => {
    const q = sidebarSearch.trim().toLowerCase();
    return store.groups.filter(g => !q || g.name.toLowerCase().includes(q));
  }, [store.groups, sidebarSearch]);

  const draftKey = store.selectedThreadId || store.selectedBotId || store.selectedGroupId || "default";
  const currentDraft = draftsByThread[draftKey] ?? "";

  const handleSend = useCallback(async (opts: { text: string; displayText: string; mode: "chat" | "goal" }) => {
    const sendId = `mb-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const threadId = store.selectedThreadId ?? undefined;
    if (threadId) {
      store.appendOptimisticMessage(threadId, {
        id: sendId,
        sendId,
        role: "user",
        kind: "text",
        text: opts.displayText,
        at: Date.now(),
        ...(replyingTo ? { replyToId: replyingTo.id } : {}),
      });
    }
    if (store.selectedGroupId) {
      await ombApi.sendGroupMessage(store.selectedGroupId, {
        text: opts.text,
        ...(threadId ? { threadId } : {}),
        sendId,
      });
      setReplyingTo(null);
      setAtBottom(true);
      return;
    }
    if (!store.selectedBotId) return;
    const res = await ombApi.sendMessage(store.selectedBotId, {
      text: opts.text,
      ...(threadId ? { threadId } : {}),
      sendId,
      mode: opts.mode,
      ...(replyingTo ? { replyToId: replyingTo.id } : {}),
    });
    setReplyingTo(null);
    if (res.threadId && res.threadId !== store.selectedThreadId) {
      store.setSelectedThreadId(res.threadId);
    }
    setAtBottom(true);
  }, [store, replyingTo]);

  const handleStop = useCallback(async () => {
    if (!store.selectedBotId) return;
    await ombApi.interrupt(store.selectedBotId, store.selectedThreadId ?? undefined).catch(() => undefined);
  }, [store.selectedBotId, store.selectedThreadId]);

  const handleNewThread = async () => {
    setNewMenuOpen(false);
    if (!store.selectedBotId) return;
    const res = await ombApi.createThread(store.selectedBotId).catch(() => null);
    const tid = res?.task?.threadId || res?.threadId;
    if (tid) {
      store.setSelectedThreadId(tid);
      await store.refreshAll();
    }
  };

  const handleCreateBot = async () => {
    setNewMenuOpen(false);
    const name = window.prompt("输入新机器人的名称：");
    if (!name?.trim()) return;
    const res = await ombApi.createBot({ name: name.trim() }).catch(() => null);
    if (res?.bot?.id) {
      await store.refreshAll();
      store.selectBot(res.bot.id);
    }
  };

  const handleCopy = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      setTimeout(() => setCopiedId(prev => (prev === id ? null : prev)), 1500);
    } catch {
      // Ignore clipboard failure
    }
  };

  const bot = store.selectedBot;
  const group = store.selectedGroup;
  const activeTitle = group?.name || bot?.name || "Bot 对话";
  const live = store.activeLiveTurn;
  const isBusy = Boolean(live?.active || bot?.busy || group?.working);

  if (store.loading && !store.status) {
    return (
      <div className="omb-shell omb-center" hidden={!visible}>
        <div className="state-card" role="status"><span className="spinner" />正在连接 OpenMausBot 对话引擎…</div>
      </div>
    );
  }

  if (store.status && !store.status.available) {
    return (
      <div className="omb-shell omb-center" hidden={!visible}>
        <div className="omb-offline-card">
          <h3>OpenMausBot 引擎暂未就绪</h3>
          <p className="omb-muted">
            {store.status.originConfigured
              ? "未能连接到本机 OpenMausBot 服务。你可以重试连接，或临时切换查看旧对话记录。"
              : "尚未配置 MONITOR_TASKS_BASE_URL，原生对话引擎未启用。"}
          </p>
          <div className="omb-row-gap">
            <button type="button" className="omb-btn-primary" onClick={() => void store.refreshAll()}>重新连接</button>
            {onEngineUnavailable && (
              <button type="button" className="omb-btn-secondary" onClick={onEngineUnavailable}>打开旧版对话</button>
            )}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="omb-shell" hidden={!visible}>
      {/* Left Sidebar: Search, Inbox, New, Groups (Everyone), Bots, Threads, Connect Apps */}
      <aside className={`omb-sidebar${sidebarOpen ? "" : " collapsed"}`} aria-label="机器人与会话">
        <div className="omb-sidebar-top">
          {sidebarOpen && (
            <input
              type="search"
              className="omb-sidebar-search"
              value={sidebarSearch}
              onChange={e => setSidebarSearch(e.target.value)}
              placeholder="搜索机器人…"
              aria-label="搜索机器人"
            />
          )}
          <div className="omb-sidebar-icons">
            <button
              type="button"
              className={`omb-icon-btn${inboxOpen ? " active" : ""}`}
              title="收件箱"
              aria-label={`收件箱${store.inboxUnreadCount ? `（${store.inboxUnreadCount} 条未读）` : ""}`}
              onClick={() => setInboxOpen(v => !v)}
            >
              📥
              {store.inboxUnreadCount > 0 && <span className="omb-count-badge">{store.inboxUnreadCount}</span>}
            </button>
            <div style={{ position: "relative" }}>
              <button
                type="button"
                className="omb-icon-btn"
                title="新建对话或机器人"
                aria-label="新建对话或机器人"
                onClick={() => setNewMenuOpen(v => !v)}
              >
                +
              </button>
              {newMenuOpen && (
                <div className="omb-popover omb-plus-menu" style={{ top: "calc(100% + 6px)", bottom: "auto", left: "auto", right: 0 }}>
                  <button type="button" onClick={() => void handleNewThread()}>💬 新建会话线程</button>
                  <button type="button" onClick={() => void handleCreateBot()}>🤖 新建机器人</button>
                </div>
              )}
            </div>
          </div>
        </div>

        <div className="omb-bot-list" role="list">
          {filteredGroups.map(g => {
            const active = g.id === store.selectedGroupId;
            return (
              <button
                key={`g-${g.id}`}
                type="button"
                role="listitem"
                className={`omb-bot-row${active ? " active" : ""}`}
                onClick={() => store.selectGroup(g.id)}
              >
                <span className="omb-bot-avatar" aria-hidden="true">👥</span>
                {sidebarOpen && (
                  <span className="omb-bot-meta">
                    <span className="omb-bot-name-row"><strong>{g.name}</strong></span>
                    <span className="omb-bot-preview">{g.memberIds.length} 位机器人</span>
                  </span>
                )}
              </button>
            );
          })}

          {filteredBots.map(b => {
            const active = !store.selectedGroupId && b.id === store.selectedBotId;
            const waitingOnYou = b.activity === "waiting-on-you";
            return (
              <button
                key={b.id}
                type="button"
                role="listitem"
                className={`omb-bot-row${active ? " active" : ""}`}
                onClick={() => store.selectBot(b.id)}
              >
                <span className="omb-bot-avatar" aria-hidden="true">
                  {b.avatarUrl ? <img src={b.avatarUrl} alt="" /> : b.name.slice(0, 1).toUpperCase()}
                  {waitingOnYou && <span className="omb-attn-dot" title="需要你处理" />}
                  {b.busy && <span className="omb-busy-dot" title="运行中" />}
                </span>
                {sidebarOpen && (
                  <span className="omb-bot-meta">
                    <span className="omb-bot-name-row">
                      <strong>{b.name}</strong>
                      {b.pinned && <span title="已置顶">📌</span>}
                      {store.gatewayBoundBots[b.id] && <span className="omb-gw-dot" title="已接入 MonitorBot 业务工具" />}
                    </span>
                    {b.description && <span className="omb-bot-preview">{b.description}</span>}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        {sidebarOpen && bot && (bot.tasks?.length ?? 0) > 1 && (
          <div className="omb-thread-list">
            <div className="omb-thread-list-head">会话线程</div>
            {bot.tasks!.slice(0, 8).map(t => (
              <button
                key={t.threadId}
                type="button"
                className={`omb-thread-row${t.threadId === store.selectedThreadId ? " active" : ""}`}
                onClick={() => store.setSelectedThreadId(t.threadId)}
              >
                <span>{t.title || "默认对话"}</span>
                {t.busy && <span className="omb-busy-dot inline" />}
              </button>
            ))}
          </div>
        )}

        <div className="omb-sidebar-foot">
          <button type="button" className="omb-sidebar-foot-btn" onClick={() => { setAppsInitialTab("apps"); setAppsOpen(true); }}>
            <span>🔌</span>
            {sidebarOpen && <span>连接应用</span>}
          </button>
          <button type="button" className="omb-sidebar-foot-btn" title="MCP 服务器与 Claude Code 工具" onClick={() => { setAppsInitialTab("mcp"); setAppsOpen(true); }}>
            <span>⊞</span>
            {sidebarOpen && <span>MCP 服务器</span>}
          </button>
          <button type="button" className="omb-sidebar-foot-btn" title="引擎与保险库设置" onClick={() => setSettingsOpen(true)}>
            <span>⚙</span>
            {sidebarOpen && <span>引擎设置</span>}
          </button>
          {onOpenLegacyHistory && (
            <button type="button" className="omb-sidebar-foot-btn subtle" title="查看迁移前的 MonitorBot 历史会话" onClick={onOpenLegacyHistory}>
              <span>🕘</span>
              {sidebarOpen && <span>历史会话</span>}
            </button>
          )}
        </div>
      </aside>

      {/* Main Chat Pane */}
      <main className="omb-main">
        <div className="omb-chat-topbar">
          <div className="omb-row-gap">
            <button
              type="button"
              className="omb-icon-btn"
              title={sidebarOpen ? "收起侧栏" : "展开侧栏"}
              aria-label={sidebarOpen ? "收起侧栏" : "展开侧栏"}
              onClick={() => setSidebarOpen(v => !v)}
            >
              ☰
            </button>
            <strong className="omb-active-bot-name">{activeTitle}</strong>
            <span className={`omb-conn-pill ${store.connected ? "ok" : "warn"}`}>
              {store.connected ? "原生直连" : "重连中…"}
            </span>
          </div>

          <div className="omb-row-gap">
            {bot && <OmbModelPicker bot={bot} instances={store.instances} onUpdated={() => store.refreshAll()} />}
            <button
              type="button"
              className={`omb-btn-ghost small${inboxOpen ? " active" : ""}`}
              onClick={() => setInboxOpen(v => !v)}
            >
              收件箱{store.inboxUnreadCount > 0 ? ` (${store.inboxUnreadCount})` : ""}
            </button>
          </div>
        </div>

        {/* Messages Feed (#chat-feed preserved for desktop verification compatibility) */}
        <div id="chat-feed" className="omb-feed" ref={feedRef} onScroll={handleScroll}>
          <div className="omb-feed-inner">
            {store.activeMessages.length === 0 && !live ? (
              <div className="omb-welcome">
                <div className="omb-welcome-mark" aria-hidden="true">✦</div>
                <h2>和 {activeTitle} 开始对话</h2>
                <p className="omb-muted">
                  直接对接 OpenMausBot 原生引擎，支持实时工具调用、安全应用连接、长上下文压缩，以及 MonitorBot 任务与监控网关。
                </p>
                <div className="omb-quick-links">
                  <button type="button" className="omb-btn-secondary small" onClick={() => { setAppsInitialTab("apps"); setAppsOpen(true); }}>
                    连接应用与 MCP
                  </button>
                  {onOpenBusinessTasks && (
                    <button type="button" className="omb-btn-ghost small" onClick={onOpenBusinessTasks}>查看业务任务</button>
                  )}
                  {onOpenBusinessSettings && (
                    <button type="button" className="omb-btn-ghost small" onClick={onOpenBusinessSettings}>业务设置</button>
                  )}
                </div>
              </div>
            ) : (
              store.activeMessages.map(msg => {
                const isUser = msg.role === "user";
                const activeBotId = store.selectedBotId || msg.from?.botId || "";
                const activeTid = store.selectedThreadId || "";

                if (msg.kind === "compaction" && msg.compaction) {
                  return <OmbCompactionDivider key={msg.id} compaction={msg.compaction} />;
                }

                return (
                  <article key={msg.id} className={`omb-msg ${isUser ? "mine" : "bot"}`}>
                    {msg.from && !isUser && store.selectedGroupId && (
                      <span className="omb-muted small">{msg.from.name}</span>
                    )}

                    {msg.kind === "activity" && msg.tool && (
                      <div className="omb-tools-stack">
                        <OmbToolActivityCard
                          tool={msg.tool}
                          {...(activeTid ? { threadId: activeTid } : {})}
                          messageId={msg.id}
                        />
                      </div>
                    )}

                    {msg.kind === "connector" && msg.connector && activeBotId && activeTid && (
                      <OmbConnectorCardView
                        card={msg.connector}
                        botId={activeBotId}
                        threadId={activeTid}
                        messageId={msg.id}
                        onConnected={() => void store.refreshInbox()}
                      />
                    )}

                    {msg.kind === "secret" && msg.secret && activeBotId && activeTid && (
                      <OmbSecretCardView card={msg.secret} botId={activeBotId} threadId={activeTid} messageId={msg.id} />
                    )}

                    {msg.kind === "signin" && msg.signIn && activeBotId && activeTid && (
                      <OmbSignInCardView card={msg.signIn} botId={activeBotId} threadId={activeTid} messageId={msg.id} />
                    )}

                    {msg.kind === "options" && msg.card && activeBotId && activeTid && (
                      <OmbOptionCardView card={msg.card} botId={activeBotId} threadId={activeTid} />
                    )}

                    {msg.kind === "widget" && msg.widget && (
                      <OmbWidgetCardView widget={msg.widget} />
                    )}

                    {msg.kind === "goal.run" && msg.goalRun && (
                      <OmbGoalRunCardView goalRun={msg.goalRun} />
                    )}

                    {msg.kind === "routine.run" && msg.routineRun && (
                      <OmbRoutineRunCardView routineRun={msg.routineRun} />
                    )}

                    {msg.text && msg.kind !== "activity" && (
                      <div className={`omb-bubble ${isUser ? "mine" : "bot"}`}>
                        {isUser ? <div className="omb-user-text">{msg.text}</div> : <MarkdownReply content={msg.text} />}
                      </div>
                    )}

                    {msg.attachments && msg.attachments.length > 0 && (
                      <div className="omb-msg-attachments">
                        {msg.attachments.map((att, idx) => (
                          <a
                            key={`${att.path}-${idx}`}
                            className="omb-attach-link"
                            href={ombApi.attachmentUrl(att.path)}
                            target="_blank"
                            rel="noopener noreferrer"
                          >
                            {att.kind === "image" ? "🖼" : att.kind === "audio" ? "🔊" : "📎"} {att.name || att.path.split("/").pop()}
                          </a>
                        ))}
                      </div>
                    )}

                    <div className="omb-msg-meta">
                      <span>{formatMsgTime(msg.at)}</span>
                      {msg.text && (
                        <>
                          <button type="button" className="omb-msg-action" onClick={() => void handleCopy(msg.id, msg.text!)}>
                            {copiedId === msg.id ? "已复制" : "复制"}
                          </button>
                          <button type="button" className="omb-msg-action" onClick={() => setReplyingTo(msg)}>
                            引用
                          </button>
                        </>
                      )}
                    </div>
                  </article>
                );
              })
            )}

            {/* Live streaming turn */}
            {live && (
              <article className="omb-msg bot live">
                {live.reasoningText && (
                  <details className="omb-reasoning" open>
                    <summary>正在思考…</summary>
                    <pre>{live.reasoningText}</pre>
                  </details>
                )}

                {live.tools.size > 0 && (
                  <div className="omb-tools-stack">
                    {Array.from(live.tools.values()).map(t => (
                      <OmbToolActivityCard key={t.itemId} tool={t} />
                    ))}
                  </div>
                )}

                {live.openRequests.map(req =>
                  store.selectedBotId && store.selectedThreadId ? (
                    <OmbOptionCardView
                      key={req.requestId}
                      card={req}
                      botId={store.selectedBotId}
                      threadId={store.selectedThreadId}
                    />
                  ) : null,
                )}

                {live.assistantText ? (
                  <div className="omb-bubble bot">
                    <MarkdownReply content={live.assistantText} />
                  </div>
                ) : live.active ? (
                  <div className="omb-typing" role="status">
                    <span className="spinner" /> {live.summarizing ? "正在压缩上下文…" : live.activityLabel || "正在处理…"}
                  </div>
                ) : null}

                {live.error && <div className="omb-inline-error">{live.error}</div>}
                {live.notice && <div className="omb-inline-notice">{live.notice}</div>}
              </article>
            )}
          </div>

          {!atBottom && (
            <button type="button" className="omb-scroll-bottom" title="滚到最新" aria-label="滚到最新" onClick={scrollToBottom}>
              ↓
            </button>
          )}
        </div>

        {replyingTo && (
          <div className="omb-reply-banner">
            <span>引用回复：{(replyingTo.text ?? "").slice(0, 80)}</span>
            <button type="button" className="omb-icon-btn" aria-label="取消引用" onClick={() => setReplyingTo(null)}>✕</button>
          </div>
        )}

        {(bot || group) && (
          <OmbComposer
            botId={bot?.id || group?.id || ""}
            botName={activeTitle}
            threadId={store.selectedThreadId}
            isGroup={Boolean(group)}
            busy={isBusy}
            summarizing={Boolean(live?.summarizing)}
            contextReading={store.activeContext}
            queued={store.activeQueue}
            draftText={currentDraft}
            onDraftChange={text => setDraftsByThread(prev => ({ ...prev, [draftKey]: text }))}
            onSend={handleSend}
            onStop={handleStop}
            onStartedFresh={tid => { if (tid) store.setSelectedThreadId(tid); void store.refreshAll(); }}
          />
        )}
      </main>

      {/* Side-by-side Inbox Panel */}
      {inboxOpen && (
        <OmbInboxPanel
          rows={store.inboxRows}
          needsYou={store.needsYouItems}
          onSelectThread={(botId, threadId) => store.selectBot(botId, threadId)}
          onRefresh={store.refreshInbox}
          onClose={() => setInboxOpen(false)}
        />
      )}

      {/* Apps & MCP Servers Modal */}
      <OmbAppsDialog
        open={appsOpen}
        initialTab={appsInitialTab}
        bots={store.bots}
        config={store.config}
        mcpRevision={store.mcpRevision}
        onConfigUpdated={store.setConfig}
        onClose={() => setAppsOpen(false)}
      />

      {/* Native Engine & Vault Settings Modal */}
      <OmbSettingsDialog
        open={settingsOpen}
        instances={store.instances}
        config={store.config}
        onConfigUpdated={store.setConfig}
        onRefreshInstances={fresh => store.refreshAll(fresh)}
        onClose={() => setSettingsOpen(false)}
      />
    </div>
  );
}
