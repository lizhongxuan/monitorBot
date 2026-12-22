import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ombApi } from "./omb-api";
import type {
  LiveRequestItem,
  LiveToolItem,
  LiveTurnState,
  OmbBot,
  OmbConfig,
  OmbContextReading,
  OmbGroup,
  OmbInboxRow,
  OmbInstance,
  OmbMessage,
  OmbNeedsYouItem,
  OmbQueuedMessage,
  OmbStatusResponse,
} from "./omb-types";

const ACTIVITY_LABELS: Record<string, string> = {
  write: "正在写入文件",
  edit: "正在修改文件",
  command: "正在执行命令",
  web: "正在浏览网页",
  read: "正在读取文件",
  fetch: "正在抓取数据",
  search: "正在搜索资料",
  tool: "正在调用工具",
};

function upsertMessage(list: OmbMessage[], msg: OmbMessage): OmbMessage[] {
  const idx = list.findIndex(m => m.id === msg.id || (msg.sendId && m.sendId === msg.sendId));
  if (idx >= 0) {
    const next = list.slice();
    next[idx] = { ...next[idx], ...msg };
    return next;
  }
  return [...list, msg];
}

export function useOmbStore(enabled: boolean) {
  const [status, setStatus] = useState<OmbStatusResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [bots, setBots] = useState<OmbBot[]>([]);
  const [groups, setGroups] = useState<OmbGroup[]>([]);
  const [selectedBotId, setSelectedBotId] = useState<string | null>(null);
  const [selectedGroupId, setSelectedGroupId] = useState<string | null>(null);
  const [selectedThreadId, setSelectedThreadId] = useState<string | null>(null);
  const [messagesByThread, setMessagesByThread] = useState<Record<string, OmbMessage[]>>({});
  const [queuedByBot, setQueuedByBot] = useState<Record<string, OmbQueuedMessage[]>>({});
  // Keyed by threadId so RuntimeEvents without botId are NEVER dropped
  const [liveTurns, setLiveTurns] = useState<Record<string, LiveTurnState>>({});
  const [contextByThread, setContextByThread] = useState<Record<string, OmbContextReading>>({});
  const [instances, setInstances] = useState<OmbInstance[]>([]);
  const [inboxRows, setInboxRows] = useState<OmbInboxRow[]>([]);
  const [needsYouItems, setNeedsYouItems] = useState<OmbNeedsYouItem[]>([]);
  const [config, setConfig] = useState<OmbConfig | null>(null);
  const [gatewayBoundBots, setGatewayBoundBots] = useState<Record<string, boolean>>({});
  const [mcpRevision, setMcpRevision] = useState(0);

  const cursorRef = useRef<string | undefined>(undefined);
  const boundAttemptedRef = useRef<Set<string>>(new Set());

  const refreshInbox = useCallback(async () => {
    const [inboxRes, needsRes] = await Promise.all([
      ombApi.getInbox().catch(() => null),
      ombApi.getNeedsYou().catch(() => null),
    ]);
    if (inboxRes && Array.isArray(inboxRes.rows)) setInboxRows(inboxRes.rows);
    if (needsRes && Array.isArray(needsRes.items)) setNeedsYouItems(needsRes.items);
  }, []);

  const refreshAll = useCallback(async (freshInstances = false) => {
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
        ombApi.listInstances(freshInstances).catch(() => ({ instances: [] })),
        ombApi.getConfig().catch(() => null),
      ]);
      const botList = Array.isArray(botsRes.bots) ? botsRes.bots : [];
      const groupList = Array.isArray(botsRes.groups) ? botsRes.groups : [];
      setBots(botList);
      setGroups(groupList);
      if (botsRes.botQueuedMessages) setQueuedByBot(botsRes.botQueuedMessages);
      setInstances(Array.isArray(instRes.instances) ? instRes.instances : []);
      if (cfgRes) setConfig(cfgRes);

      const msgMap: Record<string, OmbMessage[]> = {};
      const ctxMap: Record<string, OmbContextReading> = {};
      for (const b of botList) {
        for (const t of b.tasks ?? []) {
          if (t.threadId && Array.isArray(t.messages)) msgMap[t.threadId] = t.messages;
          if (t.threadId && t.usage?.context) ctxMap[t.threadId] = t.usage.context;
        }
      }
      setMessagesByThread(prev => ({ ...prev, ...msgMap }));
      setContextByThread(prev => ({ ...prev, ...ctxMap }));

      setSelectedBotId(prev => {
        if (selectedGroupId) return prev;
        if (prev && botList.some(b => b.id === prev)) return prev;
        return botList[0]?.id ?? null;
      });
      await refreshInbox();
    } catch (e) {
      setError(e instanceof Error ? e.message : "无法连接到 OpenMausBot 引擎");
    } finally {
      setLoading(false);
    }
  }, [enabled, refreshInbox, selectedGroupId]);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  // Keep selectedThreadId synced with selectedBotId or selectedGroupId
  useEffect(() => {
    if (selectedGroupId) {
      const g = groups.find(x => x.id === selectedGroupId);
      if (g && g.threadId !== selectedThreadId) setSelectedThreadId(g.threadId);
      return;
    }
    if (!selectedBotId) return;
    const bot = bots.find(b => b.id === selectedBotId);
    if (!bot) return;
    const validThread =
      selectedThreadId && (selectedThreadId === bot.threadId || bot.tasks?.some(t => t.threadId === selectedThreadId))
        ? selectedThreadId
        : bot.threadId || bot.mainThreadId || bot.tasks?.[0]?.threadId || null;
    if (validThread !== selectedThreadId) setSelectedThreadId(validThread);
  }, [bots, groups, selectedBotId, selectedGroupId, selectedThreadId]);

  // Hydrate messages for selectedThreadId when missing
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

  // Automatically incrementally bind MonitorBot MCP gateway to the active native Bot (non-destructive)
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

  // Real-time SSE Event Stream from OpenMausBot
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
          // Also sync context usage from updated tasks
          if (Array.isArray(bot.tasks)) {
            setContextByThread(prev => {
              let changed = false;
              const next = { ...prev };
              for (const t of bot.tasks!) {
                if (t.threadId && t.usage?.context) {
                  next[t.threadId] = t.usage.context;
                  changed = true;
                }
              }
              return changed ? next : prev;
            });
          }
        }
        return;
      }

      if (kind === "bot.deleted") {
        const botId = frame.botId as string | undefined;
        if (botId) setBots(prev => prev.filter(b => b.id !== botId));
        return;
      }

      if (kind === "group") {
        const group = frame.group as OmbGroup | undefined;
        if (group?.id) {
          setGroups(prev => {
            const idx = prev.findIndex(g => g.id === group.id);
            if (idx >= 0) {
              const next = prev.slice();
              next[idx] = { ...next[idx], ...group };
              return next;
            }
            return [...prev, group];
          });
        }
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
        const threadId = (ev.threadId as string | undefined) || "";
        const botId = typeof ev.botId === "string" ? ev.botId : undefined;
        if (!type || !threadId) return;

        if (type === "thread.token-usage.updated") {
          const tokens = typeof ev.contextTokens === "number" ? ev.contextTokens : undefined;
          const win = typeof ev.contextWindow === "number" ? ev.contextWindow : undefined;
          if (tokens !== undefined || win !== undefined) {
            setContextByThread(prev => ({
              ...prev,
              [threadId]: {
                tokens: tokens ?? prev[threadId]?.tokens ?? 0,
                ...(win !== undefined ? { window: win } : prev[threadId]?.window !== undefined ? { window: prev[threadId]!.window! } : {}),
              },
            }));
          }
          return;
        }

        setLiveTurns(prev => {
          const cur: LiveTurnState = prev[threadId] ?? {
            threadId,
            ...(botId ? { botId } : {}),
            active: true,
            assistantText: "",
            reasoningText: "",
            tools: new Map<string, LiveToolItem>(),
            openRequests: [],
          };

          if (type === "turn.started") {
            return {
              ...prev,
              [threadId]: {
                threadId,
                ...(botId ? { botId } : {}),
                ...(typeof ev.turnId === "string" ? { turnId: ev.turnId } : {}),
                active: true,
                assistantText: "",
                reasoningText: "",
                tools: new Map<string, LiveToolItem>(),
                openRequests: [],
              },
            };
          }

          if (type === "turn.progress") {
            const act = typeof ev.activity === "string" ? ev.activity : "tool";
            const target = typeof ev.target === "string" ? ev.target : typeof ev.file === "string" ? ev.file : "";
            const base = ACTIVITY_LABELS[act] || "正在处理";
            return {
              ...prev,
              [threadId]: { ...cur, active: true, activityLabel: target ? `${base}：${target}` : base },
            };
          }

          if (type === "content.delta") {
            const delta = typeof ev.delta === "string" ? ev.delta : "";
            const streamKind = ev.streamKind as string | undefined;
            if (streamKind === "reasoning_text") {
              return { ...prev, [threadId]: { ...cur, active: true, activityLabel: "正在思考…", reasoningText: cur.reasoningText + delta } };
            }
            return { ...prev, [threadId]: { ...cur, active: true, assistantText: cur.assistantText + delta } };
          }

          if (type === "item.started" || type === "item.updated" || type === "item.output" || type === "item.completed") {
            const itemType = ev.itemType as string | undefined;
            if (itemType === "tool" || type === "item.output") {
              const itemId = String(ev.itemId ?? "tool");
              const tools = new Map(cur.tools);
              const existing = tools.get(itemId);
              const outText =
                type === "item.output" && typeof ev.text === "string"
                  ? ev.whole ? ev.text : (existing?.output ?? "") + ev.text
                  : typeof ev.output === "string"
                    ? ev.output
                    : existing?.output;
              const summary = typeof ev.summary === "string" ? ev.summary : existing?.summary;
              const input = typeof ev.input === "string" ? ev.input : existing?.input;
              const ok = typeof ev.ok === "boolean" ? ev.ok : existing?.ok;
              const nextTool: LiveToolItem = {
                itemId,
                name: typeof ev.title === "string" ? ev.title : existing?.name || "工具调用",
                ...(summary !== undefined ? { summary } : {}),
                ...(input !== undefined ? { input } : {}),
                ...(outText !== undefined ? { output: outText } : {}),
                status: type === "item.completed" ? (ev.ok === false ? "error" : "done") : "running",
                ...(ok !== undefined ? { ok } : {}),
              };
              tools.set(itemId, nextTool);
              return { ...prev, [threadId]: { ...cur, active: true, tools } };
            }
            return prev;
          }

          if (type === "request.opened") {
            const req: LiveRequestItem = {
              requestId: String(ev.requestId ?? ""),
              requestType: ev.requestType === "question" ? "question" : "permission",
              ...(typeof ev.tool === "string" ? { tool: ev.tool } : {}),
              summary: typeof ev.summary === "string" ? ev.summary : "需要你的确认",
              ...(Array.isArray(ev.choices) ? { choices: ev.choices.filter((c): c is string => typeof c === "string") } : {}),
              ...(typeof ev.allowSession === "boolean" ? { allowSession: ev.allowSession } : {}),
            };
            const openRequests = [...cur.openRequests.filter(r => r.requestId !== req.requestId), req];
            return { ...prev, [threadId]: { ...cur, openRequests } };
          }

          if (type === "request.resolved") {
            const rid = String(ev.requestId ?? "");
            const openRequests = cur.openRequests.filter(r => r.requestId !== rid);
            return { ...prev, [threadId]: { ...cur, openRequests } };
          }

          if (type === "context.summarizing") {
            return { ...prev, [threadId]: { ...cur, summarizing: ev.active !== false } };
          }

          if (type === "context.compacted") {
            return { ...prev, [threadId]: { ...cur, summarizing: false, notice: "上下文已完成压缩" } };
          }

          if (type === "runtime.error") {
            return { ...prev, [threadId]: { ...cur, error: typeof ev.message === "string" ? ev.message : "运行出错" } };
          }

          if (type === "runtime.notice") {
            return { ...prev, [threadId]: { ...cur, notice: typeof ev.message === "string" ? ev.message : "" } };
          }

          if (type === "turn.completed") {
            const next = { ...prev };
            delete next[threadId];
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
          handleFrame(JSON.parse(event.data) as Record<string, unknown>);
        } catch {
          // Ignore non-JSON heartbeat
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
    setSelectedGroupId(null);
    setSelectedBotId(botId);
    if (threadId) setSelectedThreadId(threadId);
    void ombApi.markBotRead(botId, threadId).catch(() => undefined);
  }, []);

  const selectGroup = useCallback((groupId: string) => {
    setSelectedGroupId(groupId);
    const g = groups.find(x => x.id === groupId);
    if (g?.threadId) setSelectedThreadId(g.threadId);
  }, [groups]);

  const inboxUnreadCount = useMemo(() => {
    const unreadRows = inboxRows.filter(r => r.tab === "needs-you" && r.unread).length;
    return unreadRows + needsYouItems.length;
  }, [inboxRows, needsYouItems]);

  const selectedBot = useMemo(
    () => (selectedGroupId ? null : bots.find(b => b.id === selectedBotId) ?? null),
    [bots, selectedBotId, selectedGroupId],
  );

  const selectedGroup = useMemo(
    () => (selectedGroupId ? groups.find(g => g.id === selectedGroupId) ?? null : null),
    [groups, selectedGroupId],
  );

  const activeMessages = useMemo(
    () => (selectedThreadId ? messagesByThread[selectedThreadId] ?? [] : []),
    [messagesByThread, selectedThreadId],
  );

  const activeLiveTurn = useMemo(
    () => (selectedThreadId ? liveTurns[selectedThreadId] ?? null : null),
    [liveTurns, selectedThreadId],
  );

  const activeContext = useMemo(
    () => (selectedThreadId ? contextByThread[selectedThreadId] ?? null : null),
    [contextByThread, selectedThreadId],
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
    groups,
    selectedBot,
    selectedGroup,
    selectedBotId,
    selectedGroupId,
    selectedThreadId,
    setSelectedThreadId,
    selectBot,
    selectGroup,
    activeMessages,
    activeLiveTurn,
    activeContext,
    activeQueue,
    instances,
    inboxRows,
    needsYouItems,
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
