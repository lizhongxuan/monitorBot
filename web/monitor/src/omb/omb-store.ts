import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ombApi } from "./omb-api";
import type {
  LiveTurnState,
  OmbBot,
  OmbConfig,
  OmbContextUsage,
  OmbInboxItem,
  OmbInstance,
  OmbMessage,
  OmbQueuedMessage,
  OmbRequestCard,
  OmbStatusResponse,
  OmbToolInfo,
} from "./omb-types";

export interface OmbStoreState {
  status: OmbStatusResponse | null;
  loading: boolean;
  connected: boolean;
  error: string | null;
  bots: OmbBot[];
  selectedBotId: string | null;
  selectedThreadId: string | null;
  messagesByThread: Record<string, OmbMessage[]>;
  queuedByBot: Record<string, OmbQueuedMessage[]>;
  liveTurns: Record<string, LiveTurnState>;
  contextUsageByThread: Record<string, OmbContextUsage>;
  instances: OmbInstance[];
  inboxItems: OmbInboxItem[];
  inboxUnreadCount: number;
  config: OmbConfig | null;
  gatewayBoundBots: Record<string, boolean>;
  mcpRevision: number;
}

function upsertMessage(list: OmbMessage[], msg: OmbMessage): OmbMessage[] {
  const idx = list.findIndex(m => m.id === msg.id || (msg.sendId && m.sendId === msg.sendId));
  if (idx >= 0) {
    const next = list.slice();
    next[idx] = { ...next[idx], ...msg };
    return next;
  }
  return [...list, msg];
}

function threadKey(botId: string, threadId: string): string {
  return `${botId}:${threadId}`;
}

export function useOmbStore(enabled: boolean) {
  const [status, setStatus] = useState<OmbStatusResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [bots, setBots] = useState<OmbBot[]>([]);
  const [selectedBotId, setSelectedBotId] = useState<string | null>(null);
  const [selectedThreadId, setSelectedThreadId] = useState<string | null>(null);
  const [messagesByThread, setMessagesByThread] = useState<Record<string, OmbMessage[]>>({});
  const [queuedByBot, setQueuedByBot] = useState<Record<string, OmbQueuedMessage[]>>({});
  const [liveTurns, setLiveTurns] = useState<Record<string, LiveTurnState>>({});
  const [contextUsageByThread, setContextUsageByThread] = useState<Record<string, OmbContextUsage>>({});
  const [instances, setInstances] = useState<OmbInstance[]>([]);
  const [inboxItems, setInboxItems] = useState<OmbInboxItem[]>([]);
  const [config, setConfig] = useState<OmbConfig | null>(null);
  const [gatewayBoundBots, setGatewayBoundBots] = useState<Record<string, boolean>>({});
  const [mcpRevision, setMcpRevision] = useState(0);

  const cursorRef = useRef<string | undefined>(undefined);
  const boundAttemptedRef = useRef<Set<string>>(new Set());

  const refreshInbox = useCallback(async () => {
    try {
      const [inbox, needs] = await Promise.all([
        ombApi.getInbox().catch(() => null),
        ombApi.getNeedsYou().catch(() => null),
      ]);
      const combined: OmbInboxItem[] = [];
      const seen = new Set<string>();
      const push = (item: OmbInboxItem) => {
        const key = item.lineId || item.id;
        if (!key || seen.has(key)) return;
        seen.add(key);
        combined.push(item);
      };
      for (const item of inbox?.unread ?? []) push({ ...item, unread: true });
      for (const item of inbox?.items ?? []) push(item);
      for (const item of inbox?.earlier ?? []) push({ ...item, unread: item.unread ?? false });
      for (const item of needs?.items ?? []) push({ ...item, unread: item.unread ?? true });
      setInboxItems(combined);
    } catch {
      // Non-fatal
    }
  }, []);

  const refreshAll = useCallback(async () => {
    if (!enabled) return;
    setLoading(true);
    setError(null);
    try {
      const st = await ombApi.status();
      setStatus(st);
      if (!st.available) {
        setLoading(false);
        return;
      }
      const [botsRes, instRes, cfgRes] = await Promise.all([
        ombApi.listBots(40, 40),
        ombApi.listInstances().catch(() => ({ instances: [] })),
        ombApi.getConfig().catch(() => null),
      ]);
      const list = Array.isArray(botsRes.bots) ? botsRes.bots : [];
      setBots(list);
      if (botsRes.botQueuedMessages) setQueuedByBot(botsRes.botQueuedMessages);
      setInstances(Array.isArray(instRes.instances) ? instRes.instances : []);
      if (cfgRes) setConfig(cfgRes);

      // Hydrate initial messages & context usage from tasks
      const msgMap: Record<string, OmbMessage[]> = {};
      const usageMap: Record<string, OmbContextUsage> = {};
      for (const b of list) {
        for (const t of b.tasks ?? []) {
          if (t.threadId && Array.isArray(t.messages)) {
            msgMap[t.threadId] = t.messages;
          }
          if (t.threadId && t.usage?.context) {
            usageMap[t.threadId] = t.usage.context;
          }
        }
      }
      setMessagesByThread(prev => ({ ...prev, ...msgMap }));
      setContextUsageByThread(prev => ({ ...prev, ...usageMap }));

      setSelectedBotId(prev => {
        if (prev && list.some(b => b.id === prev)) return prev;
        return list[0]?.id ?? null;
      });
      await refreshInbox();
    } catch (e) {
      setError(e instanceof Error ? e.message : "无法连接到 OpenMausBot 引擎");
    } finally {
      setLoading(false);
    }
  }, [enabled, refreshInbox]);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  // Keep selectedThreadId synced with selectedBotId
  useEffect(() => {
    if (!selectedBotId) return;
    const bot = bots.find(b => b.id === selectedBotId);
    if (!bot) return;
    const validThread =
      selectedThreadId && bot.tasks?.some(t => t.threadId === selectedThreadId)
        ? selectedThreadId
        : bot.activeThreadId || bot.tasks?.[0]?.threadId || null;
    if (validThread !== selectedThreadId) {
      setSelectedThreadId(validThread);
    }
  }, [bots, selectedBotId, selectedThreadId]);

  // Load thread messages if not yet hydrated
  useEffect(() => {
    if (!selectedThreadId || !status?.available) return;
    if (messagesByThread[selectedThreadId]) return;
    let cancelled = false;
    ombApi.getThreadMessages(selectedThreadId, { limit: 60 })
      .then(res => {
        if (!cancelled && Array.isArray(res.messages)) {
          setMessagesByThread(prev => ({ ...prev, [selectedThreadId]: res.messages }));
        }
      })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, [selectedThreadId, status?.available, messagesByThread]);

  // Automatically incrementally bind MonitorBot MCP gateway to the active native Bot (non-destructive!)
  useEffect(() => {
    if (!selectedBotId || !status?.available) return;
    if (boundAttemptedRef.current.has(selectedBotId)) return;
    boundAttemptedRef.current.add(selectedBotId);
    ombApi.bindGateway(selectedBotId)
      .then(res => {
        if (res.ok) setGatewayBoundBots(prev => ({ ...prev, [selectedBotId]: true }));
      })
      .catch(() => undefined);
  }, [selectedBotId, status?.available]);

  // Live SSE Event Stream from OpenMausBot
  useEffect(() => {
    if (!enabled || !status?.available) return;
    let closed = false;
    let es: EventSource | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let retryMs = 1000;

    const handleFrame = (frame: Record<string, unknown>) => {
      const kind = frame.kind as string | undefined;
      if (!kind || kind === "ping") return;

      if (kind === "hello") {
        if (typeof frame.cursor === "string") cursorRef.current = frame.cursor;
        setConnected(true);
        retryMs = 1000;
        return;
      }

      if (kind === "message" || kind === "message.patch") {
        const threadId = frame.threadId as string | undefined;
        const message = frame.message as OmbMessage | undefined;
        if (threadId && message) {
          setMessagesByThread(prev => ({
            ...prev,
            [threadId]: upsertMessage(prev[threadId] ?? [], message),
          }));
        }
        return;
      }

      if (kind === "bot") {
        const bot = frame.bot as OmbBot | undefined;
        if (bot?.id) {
          setBots(prev => {
            const idx = prev.findIndex(b => b.id === bot.id);
            if (idx >= 0) {
              const next = prev.slice();
              next[idx] = { ...next[idx], ...bot };
              return next;
            }
            return [...prev, bot];
          });
        }
        return;
      }

      if (kind === "bot.deleted") {
        const botId = frame.botId as string | undefined;
        if (botId) setBots(prev => prev.filter(b => b.id !== botId));
        return;
      }

      if (kind === "bot.queued") {
        const queues = frame.queues as Record<string, OmbQueuedMessage[]> | undefined;
        if (queues) setQueuedByBot(queues);
        return;
      }

      if (kind === "mcp.changed") {
        setMcpRevision(r => r + 1);
        return;
      }

      if (kind === "config") {
        ombApi.getConfig().then(setConfig).catch(() => undefined);
        return;
      }

      if (kind === "notify" || kind === "notifications.read") {
        void refreshInbox();
        return;
      }

      if (kind === "runtime") {
        const ev = frame.event as Record<string, unknown> | undefined;
        if (!ev) return;
        const type = ev.type as string | undefined;
        const botId = (ev.botId as string | undefined) || "";
        const threadId = (ev.threadId as string | undefined) || "";
        if (!type) return;

        if (type === "thread.token-usage.updated" && threadId) {
          setContextUsageByThread(prev => ({
            ...prev,
            [threadId]: {
              ...prev[threadId],
              ...(typeof ev.contextTokens === "number" ? { contextTokens: ev.contextTokens } : {}),
              ...(typeof ev.contextWindow === "number" ? { contextWindow: ev.contextWindow } : {}),
              ...(typeof ev.input === "number" ? { input: ev.input } : {}),
              ...(typeof ev.output === "number" ? { output: ev.output } : {}),
              ...(typeof ev.cachedInput === "number" ? { cachedInput: ev.cachedInput } : {}),
              ...(typeof ev.reasoning === "number" ? { reasoning: ev.reasoning } : {}),
            },
          }));
          return;
        }

        if (!botId || !threadId) return;
        const key = threadKey(botId, threadId);

        setLiveTurns(prev => {
          const cur: LiveTurnState = prev[key] ?? {
            botId,
            threadId,
            active: true,
            assistantText: "",
            reasoningText: "",
            tools: new Map<string, OmbToolInfo>(),
            openRequests: [],
          };

          if (type === "turn.started") {
            return {
              ...prev,
              [key]: {
                botId,
                threadId,
                ...(typeof ev.turnId === "string" ? { turnId: ev.turnId } : {}),
                active: true,
                assistantText: "",
                reasoningText: "",
                tools: new Map<string, OmbToolInfo>(),
                openRequests: [],
              },
            };
          }

          if (type === "content.delta") {
            const delta = typeof ev.delta === "string" ? ev.delta : "";
            const streamKind = ev.streamKind as string | undefined;
            if (streamKind === "reasoning_text") {
              return { ...prev, [key]: { ...cur, active: true, reasoningText: cur.reasoningText + delta } };
            }
            return { ...prev, [key]: { ...cur, active: true, assistantText: cur.assistantText + delta } };
          }

          if (type === "item.started" || type === "item.updated" || type === "item.output" || type === "item.completed") {
            const itemType = ev.itemType as string | undefined;
            if (itemType === "tool" || type === "item.output") {
              const itemId = String(ev.itemId ?? ev.callId ?? ev.step ?? "tool");
              const tools = new Map(cur.tools);
              const existing = tools.get(itemId);
              const chunk = typeof ev.delta === "string" ? ev.delta : typeof ev.chunk === "string" ? ev.chunk : "";
              const title = typeof ev.title === "string" ? ev.title : existing?.title;
              const summary = typeof ev.summary === "string" ? ev.summary : existing?.summary;
              const output =
                type === "item.output"
                  ? (existing?.output ?? "") + chunk
                  : typeof ev.output === "string"
                    ? ev.output
                    : existing?.output;
              const ok = typeof ev.ok === "boolean" ? ev.ok : existing?.ok;
              const nextTool: OmbToolInfo = {
                name: typeof ev.title === "string" ? ev.title : typeof ev.name === "string" ? ev.name : existing?.name || "工具",
                ...(title !== undefined ? { title } : {}),
                ...(summary !== undefined ? { summary } : {}),
                ...(ev.input !== undefined ? { input: ev.input } : existing?.input !== undefined ? { input: existing.input } : {}),
                ...(output !== undefined ? { output } : {}),
                status: type === "item.completed" ? (ev.ok === false ? "error" : "done") : "running",
                ...(ok !== undefined ? { ok } : {}),
                callId: itemId,
              };
              tools.set(itemId, nextTool);
              return { ...prev, [key]: { ...cur, active: true, tools } };
            }
            return prev;
          }

          if (type === "request.opened") {
            const req: OmbRequestCard = {
              requestId: String(ev.requestId ?? ""),
              requestType: (ev.requestType as OmbRequestCard["requestType"]) || "permission",
              ...(typeof ev.tool === "string" ? { tool: ev.tool } : {}),
              ...(typeof ev.summary === "string" ? { summary: ev.summary } : {}),
              ...(Array.isArray(ev.choices) ? { choices: ev.choices as NonNullable<OmbRequestCard["choices"]> } : {}),
              ...(Array.isArray(ev.questions) ? { questions: ev.questions as NonNullable<OmbRequestCard["questions"]> } : {}),
              resolved: false,
            };
            const openRequests = [...cur.openRequests.filter(r => r.requestId !== req.requestId), req];
            return { ...prev, [key]: { ...cur, openRequests } };
          }

          if (type === "request.resolved") {
            const rid = String(ev.requestId ?? "");
            const openRequests = cur.openRequests.filter(r => r.requestId !== rid);
            return { ...prev, [key]: { ...cur, openRequests } };
          }

          if (type === "context.summarizing") {
            return { ...prev, [key]: { ...cur, summarizing: ev.active !== false } };
          }

          if (type === "context.compacted") {
            return { ...prev, [key]: { ...cur, summarizing: false, notice: "上下文已压缩" } };
          }

          if (type === "runtime.error") {
            return { ...prev, [key]: { ...cur, error: typeof ev.message === "string" ? ev.message : "运行出错" } };
          }

          if (type === "runtime.notice") {
            return { ...prev, [key]: { ...cur, notice: typeof ev.message === "string" ? ev.message : "" } };
          }

          if (type === "turn.completed") {
            const next = { ...prev };
            delete next[key];
            return next;
          }

          return prev;
        });
      }
    };

    const connect = () => {
      if (closed) return;
      es = new EventSource(ombApi.eventsUrl(cursorRef.current));
      es.onopen = () => {
        setConnected(true);
        retryMs = 1000;
      };
      es.onmessage = (event) => {
        if (event.lastEventId) cursorRef.current = event.lastEventId;
        try {
          const parsed = JSON.parse(event.data) as Record<string, unknown>;
          handleFrame(parsed);
        } catch {
          // Ignore malformed heartbeat
        }
      };
      es.onerror = () => {
        setConnected(false);
        es?.close();
        es = null;
        if (!closed) {
          retryTimer = setTimeout(connect, retryMs);
          retryMs = Math.min(retryMs * 2, 15000);
        }
      };
    };

    connect();
    return () => {
      closed = true;
      if (retryTimer) clearTimeout(retryTimer);
      es?.close();
    };
  }, [enabled, status?.available, refreshInbox]);

  const selectBot = useCallback((botId: string, threadId?: string) => {
    setSelectedBotId(botId);
    if (threadId) setSelectedThreadId(threadId);
    void ombApi.markBotRead(botId, threadId).catch(() => undefined);
  }, []);

  const inboxUnreadCount = useMemo(
    () => inboxItems.filter(i => i.unread !== false && !i.done).length,
    [inboxItems],
  );

  const selectedBot = useMemo(
    () => bots.find(b => b.id === selectedBotId) ?? null,
    [bots, selectedBotId],
  );

  const activeMessages = useMemo(
    () => (selectedThreadId ? messagesByThread[selectedThreadId] ?? [] : []),
    [messagesByThread, selectedThreadId],
  );

  const activeLiveTurn = useMemo(
    () => (selectedBotId && selectedThreadId ? liveTurns[threadKey(selectedBotId, selectedThreadId)] ?? null : null),
    [liveTurns, selectedBotId, selectedThreadId],
  );

  const activeContextUsage = useMemo(
    () => (selectedThreadId ? contextUsageByThread[selectedThreadId] ?? null : null),
    [contextUsageByThread, selectedThreadId],
  );

  const activeQueue = useMemo(
    () => (selectedBotId ? queuedByBot[selectedBotId] ?? [] : []),
    [queuedByBot, selectedBotId],
  );

  const appendOptimisticMessage = useCallback((threadId: string, msg: OmbMessage) => {
    setMessagesByThread(prev => ({
      ...prev,
      [threadId]: upsertMessage(prev[threadId] ?? [], msg),
    }));
  }, []);

  return {
    status,
    loading,
    connected,
    error,
    bots,
    selectedBot,
    selectedBotId,
    selectedThreadId,
    setSelectedThreadId,
    selectBot,
    activeMessages,
    activeLiveTurn,
    activeContextUsage,
    activeQueue,
    instances,
    inboxItems,
    inboxUnreadCount,
    config,
    setConfig,
    gatewayBoundBots,
    mcpRevision,
    refreshAll,
    refreshInbox,
    appendOptimisticMessage,
  };
}
