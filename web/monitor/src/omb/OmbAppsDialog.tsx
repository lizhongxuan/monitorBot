import { useCallback, useEffect, useMemo, useState } from "react";
import { ombApi } from "./omb-api";
import type {
  OmbBot,
  OmbCatalogCard,
  OmbConfig,
  OmbConnectedService,
  OmbMcpServer,
} from "./omb-types";

const CATEGORIES = [
  { id: "all", label: "全部" },
  { id: "messaging", label: "Messaging" },
  { id: "mcp_catalog", label: "Model context protocol" },
  { id: "developer", label: "开发者工具" },
  { id: "analytics", label: "分析" },
  { id: "social", label: "社交" },
  { id: "marketing", label: "营销" },
  { id: "mcp_servers", label: "MCP 服务器", isMcpTab: true },
] as const;

type CategoryId = (typeof CATEGORIES)[number]["id"];

function sanitizeMcpName(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z]+/, "")
    .slice(0, 32);
  return cleaned || `mcp-${Date.now().toString(36).slice(-6)}`;
}

export interface OmbAppsDialogProps {
  open: boolean;
  initialTab?: "apps" | "mcp";
  bots: OmbBot[];
  config: OmbConfig | null;
  mcpRevision: number;
  onConfigUpdated: (cfg: OmbConfig) => void;
  onClose: () => void;
}

export function OmbAppsDialog({
  open,
  initialTab = "apps",
  bots,
  config,
  mcpRevision,
  onConfigUpdated,
  onClose,
}: OmbAppsDialogProps) {
  const [category, setCategory] = useState<CategoryId>(initialTab === "mcp" ? "mcp_servers" : "all");
  const [viewConnected, setViewConnected] = useState(false);
  const [search, setSearch] = useState("");
  const [catalog, setCatalog] = useState<OmbCatalogCard[]>([]);
  const [connectedMap, setConnectedMap] = useState<Record<string, OmbConnectedService>>({});
  const [mcpServers, setMcpServers] = useState<OmbMcpServer[]>([]);
  const [loading, setLoading] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [expandedAccess, setExpandedAccess] = useState<Record<string, boolean>>({});
  const [busySlug, setBusySlug] = useState<string | null>(null);

  // Inline Add MCP Server form
  const [showAddMcp, setShowAddMcp] = useState(false);
  const [mcpInput, setMcpInput] = useState("");
  const [showMcpDetails, setShowMcpDetails] = useState(false);
  const [mcpName, setMcpName] = useState("");
  const [mcpType, setMcpType] = useState<"http" | "sse" | "stdio">("http");
  const [mcpHeaders, setMcpHeaders] = useState("");
  const [mcpSaving, setMcpSaving] = useState(false);
  const [testResults, setTestResults] = useState<Record<string, { ok: boolean; text: string }>>({});

  useEffect(() => {
    if (open) {
      setCategory(initialTab === "mcp" ? "mcp_servers" : "all");
      setViewConnected(false);
    }
  }, [open, initialTab]);

  const loadData = useCallback(async (noCache = false) => {
    setLoading(true);
    setNotice(null);
    try {
      const [catRes, connRes, mcpRes] = await Promise.all([
        ombApi.getConnectorsCatalog().catch(() => ({ configured: false, cards: [] })),
        ombApi.getConnectedApps(noCache).catch(() => ({ configured: false, services: {} })),
        ombApi.listMcpServers().catch(() => ({ servers: [] })),
      ]);
      setCatalog(Array.isArray(catRes.cards) ? catRes.cards : []);
      setConnectedMap((connRes.services && typeof connRes.services === "object" ? connRes.services : {}) as Record<string, OmbConnectedService>);
      setMcpServers(Array.isArray(mcpRes.servers) ? mcpRes.servers : []);
    } catch (e) {
      setNotice(e instanceof Error ? e.message : "加载应用目录失败");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (open) void loadData();
  }, [open, mcpRevision, loadData]);

  const connectedSlugs = useMemo(
    () => new Set(Object.entries(connectedMap).filter(([, v]) => v?.connected).map(([k]) => k)),
    [connectedMap],
  );

  const filteredApps = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = viewConnected
      ? catalog.filter(c => connectedSlugs.has(c.slug))
      : catalog;
    return list.filter(item => {
      if (q) {
        const hay = `${item.label} ${item.slug} ${item.blurb ?? ""} ${(item.categories ?? []).join(" ")}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      if (!viewConnected && category !== "all" && category !== "mcp_servers") {
        const cats = (item.categories ?? []).join(" ").toLowerCase();
        if (category === "messaging") return cats.includes("messag") || item.slug === "telegram";
        if (category === "mcp_catalog") return cats.includes("mcp") || cats.includes("model context");
        if (category === "developer") return cats.includes("dev") || cats.includes("git") || cats.includes("code");
        if (category === "analytics") return cats.includes("analy") || cats.includes("data");
        if (category === "social") return cats.includes("social");
        if (category === "marketing") return cats.includes("market") || cats.includes("ads");
      }
      return true;
    });
  }, [catalog, connectedSlugs, viewConnected, search, category]);

  const handleConnect = async (slug: string) => {
    setBusySlug(slug);
    setNotice(null);
    try {
      const res = await ombApi.authorizeConnector(slug);
      if (res.url) {
        window.open(res.url, "_blank", "noopener,noreferrer");
        setNotice(`已打开 ${slug} 安全连接页面，完成登录后请点击刷新。`);
      } else {
        await loadData(true);
      }
    } catch (e) {
      setNotice(e instanceof Error ? e.message : `连接 ${slug} 失败`);
    } finally {
      setBusySlug(null);
    }
  };

  const handleDisconnect = async (slug: string) => {
    setBusySlug(slug);
    setNotice(null);
    try {
      await ombApi.disconnectConnector(slug);
      await loadData(true);
    } catch (e) {
      setNotice(e instanceof Error ? e.message : `断开 ${slug} 失败`);
    } finally {
      setBusySlug(null);
    }
  };

  const handleAddMcp = async () => {
    const raw = mcpInput.trim();
    if (!raw) return;
    setMcpSaving(true);
    setNotice(null);
    try {
      if (raw.startsWith("{")) {
        await ombApi.importMcpServers(raw);
      } else {
        const isUrl = /^https?:\/\//i.test(raw);
        let serverName: string;
        if (isUrl || mcpType !== "stdio") {
          const parsedUrl = new URL(raw);
          serverName = sanitizeMcpName(mcpName.trim() || parsedUrl.hostname.split(".")[0] || "mcp");
          const headers: Record<string, string> = {};
          if (mcpHeaders.trim()) {
            for (const line of mcpHeaders.split("\n")) {
              const idx = line.indexOf(":");
              if (idx > 0) headers[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
            }
          }
          await ombApi.addMcpServer({
            name: serverName,
            type: mcpType === "sse" ? "sse" : "http",
            url: raw,
            ...(Object.keys(headers).length ? { headers } : {}),
            enabled: false,
          });
        } else {
          const parts = raw.split(/\s+/).filter(Boolean);
          const command = parts[0]!;
          const args = parts.slice(1);
          serverName = sanitizeMcpName(mcpName.trim() || command);
          await ombApi.addMcpServer({ name: serverName, type: "stdio", command, args, enabled: false });
        }
        // Mirror OpenMausBot McpServersPanel: probe first, auto-enable when ok
        const probe = await ombApi.testMcpServer(serverName).catch(() => null);
        if (probe?.ok) {
          await ombApi.patchMcpServer(serverName, { enabled: true }).catch(() => undefined);
          setTestResults(prev => ({
            ...prev,
            [serverName]: { ok: true, text: `已连接并启用 · ${probe.total ?? probe.tools?.length ?? 0} 个工具` },
          }));
        } else if (probe) {
          setTestResults(prev => ({
            ...prev,
            [serverName]: { ok: false, text: probe.error || probe.reason || "已添加但尚未连通，请检查配置或登录后启用" },
          }));
        }
      }
      setMcpInput("");
      setMcpName("");
      setMcpHeaders("");
      setShowAddMcp(false);
      await loadData();
    } catch (e) {
      setNotice(e instanceof Error ? e.message : "添加 MCP 服务器失败");
    } finally {
      setMcpSaving(false);
    }
  };

  const handleTestMcp = async (name: string) => {
    setTestResults(prev => ({ ...prev, [name]: { ok: true, text: "正在测试连接…" } }));
    try {
      const res = await ombApi.testMcpServer(name);
      if (res.ok) {
        const count = res.total ?? res.tools?.length ?? 0;
        const preview = (res.tools ?? []).slice(0, 4).map(t => t.name).join("、");
        setTestResults(prev => ({
          ...prev,
          [name]: { ok: true, text: `已连接 · ${count} 个工具${preview ? `（${preview}${count > 4 ? " 等" : ""}）` : ""}` },
        }));
      } else {
        setTestResults(prev => ({
          ...prev,
          [name]: { ok: false, text: res.error || res.reason || (res.auth === "required" ? "需要先完成 OAuth 登录" : "连接测试失败") },
        }));
      }
    } catch (e) {
      setTestResults(prev => ({ ...prev, [name]: { ok: false, text: e instanceof Error ? e.message : "测试失败" } }));
    }
  };

  const handleToggleMcp = async (server: OmbMcpServer) => {
    try {
      const res = await ombApi.patchMcpServer(server.name, { enabled: !server.enabled });
      if (Array.isArray(res.servers)) setMcpServers(res.servers);
      else await loadData();
    } catch (e) {
      setNotice(e instanceof Error ? e.message : "切换状态失败");
    }
  };

  const handleDeleteMcp = async (name: string) => {
    try {
      const res = await ombApi.deleteMcpServer(name);
      if (Array.isArray(res.servers)) setMcpServers(res.servers);
      else await loadData();
    } catch (e) {
      setNotice(e instanceof Error ? e.message : "删除失败");
    }
  };

  const handleToggleClaudeFeature = async (key: "claudeUserMcp" | "claudeUserSkills", value: boolean) => {
    try {
      const next = await ombApi.patchConfig({ features: { [key]: value } });
      onConfigUpdated(next);
    } catch (e) {
      setNotice(e instanceof Error ? e.message : "保存设置失败");
    }
  };

  const handleToggleBotAccess = async (bot: OmbBot, serverName: string, allowed: boolean) => {
    const current = Array.isArray(bot.mcpServers) ? bot.mcpServers : [];
    const next = allowed ? Array.from(new Set([...current, serverName])) : current.filter(s => s !== serverName);
    try {
      await ombApi.patchBot(bot.id, { mcpServers: next });
      setNotice(`已更新 ${bot.name} 的访问权限`);
    } catch (e) {
      setNotice(e instanceof Error ? e.message : "更新机器人权限失败");
    }
  };

  if (!open) return null;

  const connectedCount = connectedSlugs.size + mcpServers.filter(s => s.enabled).length;
  const claudeUserMcp = Boolean(config?.features?.claudeUserMcp);
  const claudeUserSkills = Boolean(config?.features?.claudeUserSkills);

  return (
    <div className="omb-modal-backdrop" role="dialog" aria-modal="true" aria-label="应用与 MCP 服务器" onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="omb-modal omb-apps-modal">
        <div className="omb-modal-head">
          <div>
            <h2>应用</h2>
            <p className="omb-muted">只需连接一次应用或你自己的 MCP 服务器，再选择哪些机器人可以使用。</p>
          </div>
          <div className="omb-modal-head-actions">
            <button
              type="button"
              className={`omb-link-btn${viewConnected ? " active" : ""}`}
              onClick={() => { setViewConnected(v => !v); if (!viewConnected) setCategory("all"); }}
            >
              {connectedCount} 个已连接 ›
            </button>
            <button type="button" className="omb-icon-btn" title="刷新" aria-label="刷新" onClick={() => void loadData(true)} disabled={loading}>
              ↻
            </button>
            <button type="button" className="omb-icon-btn" title="关闭" aria-label="关闭" onClick={onClose}>
              ✕
            </button>
          </div>
        </div>

        <div className="omb-apps-search">
          <input
            type="search"
            value={search}
            onChange={e => setSearch(e.target.value)}
            placeholder="搜索应用或 MCP 服务器…"
            aria-label="搜索应用"
          />
        </div>

        <div className="omb-pill-bar" role="tablist" aria-label="应用分类">
          {CATEGORIES.map(c => (
            <button
              key={c.id}
              type="button"
              role="tab"
              aria-selected={!viewConnected && category === c.id}
              className={`omb-pill${!viewConnected && category === c.id ? " active" : ""}${"isMcpTab" in c ? " mcp-pill" : ""}`}
              onClick={() => { setViewConnected(false); setCategory(c.id); }}
            >
              {"isMcpTab" in c ? "⊞ " : ""}{c.label}
            </button>
          ))}
        </div>

        {notice && <div className="omb-inline-notice" role="status">{notice}</div>}

        <div className="omb-modal-body">
          {category === "mcp_servers" && !viewConnected ? (
            <div className="omb-mcp-panel">
              <div className="omb-section-head">
                <div>
                  <h3>你的 MCP 服务器</h3>
                  <p className="omb-muted">添加一次 MCP 服务器——可以是这台电脑上运行的命令，或是一个 URL 服务器——所有兼容的机器人都能使用它的工具。</p>
                </div>
                <div className="omb-row-gap">
                  <button type="button" className="omb-icon-btn" title="刷新服务器列表" onClick={() => void loadData(true)}>↻</button>
                  <button type="button" className="omb-btn-secondary" onClick={() => setShowAddMcp(v => !v)}>
                    + 添加 MCP 服务器
                  </button>
                </div>
              </div>

              {showAddMcp && (
                <div className="omb-mcp-add-card">
                  <h4>添加 MCP 服务器</h4>
                  <label className="omb-field-label">粘贴服务器的链接，或你拿到的设置命令（也支持直接粘贴 mcpServers JSON）</label>
                  <textarea
                    rows={3}
                    value={mcpInput}
                    onChange={e => setMcpInput(e.target.value)}
                    placeholder="https://mcp.example.com/mcp"
                  />
                  <button type="button" className="omb-text-toggle" onClick={() => setShowMcpDetails(v => !v)}>
                    {showMcpDetails ? "▾" : "▸"} 编辑详细信息
                  </button>
                  {showMcpDetails && (
                    <div className="omb-mcp-details-grid">
                      <label>
                        <span>名称（小写字母、数字、连字符）</span>
                        <input value={mcpName} onChange={e => setMcpName(e.target.value)} placeholder="my-mcp-server" />
                      </label>
                      <label>
                        <span>连接方式</span>
                        <select value={mcpType} onChange={e => setMcpType(e.target.value as "http" | "sse" | "stdio")}>
                          <option value="http">HTTP / Streamable URL</option>
                          <option value="sse">SSE URL</option>
                          <option value="stdio">本机命令 (stdio)</option>
                        </select>
                      </label>
                      {mcpType !== "stdio" && (
                        <label className="omb-span-2">
                          <span>请求头（每行 Key: Value，可选）</span>
                          <textarea rows={2} value={mcpHeaders} onChange={e => setMcpHeaders(e.target.value)} placeholder="Authorization: Bearer ..." />
                        </label>
                      )}
                    </div>
                  )}
                  <div className="omb-card-actions-right">
                    <button type="button" className="omb-btn-ghost" onClick={() => setShowAddMcp(false)}>取消</button>
                    <button type="button" className="omb-btn-primary" disabled={!mcpInput.trim() || mcpSaving} onClick={() => void handleAddMcp()}>
                      {mcpSaving ? "添加并测试中…" : "添加"}
                    </button>
                  </div>
                </div>
              )}

              {mcpServers.length > 0 && (
                <div className="omb-mcp-list">
                  {mcpServers.map(srv => {
                    const isMoniGateway = /^moni[a-f0-9]{8}$/i.test(srv.name);
                    const test = testResults[srv.name];
                    return (
                      <div key={srv.name} className="omb-mcp-item">
                        <div className="omb-mcp-item-main">
                          <div className="omb-mcp-item-title">
                            <strong>{srv.name}</strong>
                            {isMoniGateway && <span className="omb-badge-accent">MonitorBot 内置网关</span>}
                            {srv.bot && <span className="omb-badge-neutral">仅限指定 Bot</span>}
                            <span className="omb-badge-neutral">{srv.type || (srv.url ? "http" : "stdio")}</span>
                            {srv.auth === "signed-in" && <span className="omb-badge-success">已登录</span>}
                          </div>
                          <div className="omb-mcp-item-sub">
                            {srv.url || [srv.command, ...(srv.args ?? [])].filter(Boolean).join(" ") || "已配置"}
                          </div>
                          {test && <div className={`omb-mcp-test-msg ${test.ok ? "ok" : "err"}`}>{test.text}</div>}
                        </div>
                        <div className="omb-mcp-item-actions">
                          <button type="button" className="omb-btn-ghost small" onClick={() => void handleTestMcp(srv.name)}>测试</button>
                          {srv.auth === "needs-sign-in" && (
                            <button
                              type="button"
                              className="omb-btn-secondary small"
                              onClick={async () => {
                                const r = await ombApi.signInMcpServer(srv.name).catch(() => null);
                                const url = r?.url || r?.authorizationUrl;
                                if (url) window.open(url, "_blank", "noopener,noreferrer");
                              }}
                            >
                              登录
                            </button>
                          )}
                          <label className="omb-switch" title={srv.enabled ? "已启用" : "已停用"}>
                            <input type="checkbox" checked={srv.enabled} onChange={() => void handleToggleMcp(srv)} />
                            <span className="omb-slider" />
                          </label>
                          {!isMoniGateway && (
                            <button type="button" className="omb-icon-btn danger" title="删除" onClick={() => void handleDeleteMcp(srv.name)}>
                              🗑
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              <div className="omb-toggle-card">
                <div>
                  <h4>同时使用我的 Claude Code MCP 服务器</h4>
                  <p className="omb-muted">
                    关闭：Claude 机器人只能使用此页面上的服务器，以及各自项目的 .mcp.json。打开：Claude 机器人每次发送消息时，也会使用你 Claude Code 设置中的所有 MCP 服务器与连接器，就像 Codex 机器人会读取你的 Codex 设置一样。工具越多，每则消息使用的上下文也越多；除非有需要，否则请保持关闭。
                  </p>
                </div>
                <label className="omb-switch">
                  <input
                    type="checkbox"
                    checked={claudeUserMcp}
                    onChange={e => void handleToggleClaudeFeature("claudeUserMcp", e.target.checked)}
                  />
                  <span className="omb-slider" />
                </label>
              </div>

              <div className="omb-toggle-card">
                <div>
                  <h4>同时使用我的 Claude Code 技能</h4>
                  <p className="omb-muted">
                    开启后，Claude 机器人还会加载 <code>~/.claude/skills</code> 文件夹中的各个技能，直接取自该文件夹，包含脚本和参考文档。
                  </p>
                </div>
                <label className="omb-switch">
                  <input
                    type="checkbox"
                    checked={claudeUserSkills}
                    onChange={e => void handleToggleClaudeFeature("claudeUserSkills", e.target.checked)}
                  />
                  <span className="omb-slider" />
                </label>
              </div>
            </div>
          ) : (
            <div className="omb-apps-grid-wrap">
              {loading && filteredApps.length === 0 ? (
                <div className="omb-empty">正在加载应用目录…</div>
              ) : filteredApps.length === 0 ? (
                <div className="omb-empty">
                  {viewConnected ? "当前还没有已连接的外部应用。" : "没有匹配的应用，试试其他关键词或切换到「MCP 服务器」。"}
                </div>
              ) : (
                <div className="omb-apps-grid">
                  {filteredApps.map(app => {
                    const isConnected = connectedSlugs.has(app.slug);
                    const expanded = Boolean(expandedAccess[app.slug]);
                    return (
                      <div key={app.slug} className="omb-app-card">
                        <div className="omb-app-card-top">
                          <div className="omb-app-icon" aria-hidden="true">
                            {app.logo ? <img src={app.logo} alt="" /> : app.label.slice(0, 2).toUpperCase()}
                          </div>
                          <div className="omb-app-info">
                            <div className="omb-app-title-row">
                              <strong>{app.label}</strong>
                              {isConnected && <span className="omb-badge-success">已连接</span>}
                              {app.noAuth && <span className="omb-badge-neutral">免登录</span>}
                            </div>
                            <p className="omb-muted omb-clamp-2">{app.blurb || app.slug}</p>
                          </div>
                          <div>
                            {isConnected ? (
                              <button
                                type="button"
                                className="omb-btn-ghost small"
                                disabled={busySlug === app.slug}
                                onClick={() => void handleDisconnect(app.slug)}
                              >
                                {busySlug === app.slug ? "处理中…" : "断开"}
                              </button>
                            ) : (
                              <button
                                type="button"
                                className="omb-btn-secondary small"
                                disabled={busySlug === app.slug}
                                onClick={() => void handleConnect(app.slug)}
                              >
                                {busySlug === app.slug ? "连接中…" : "连接"}
                              </button>
                            )}
                          </div>
                        </div>

                        {bots.length > 0 && (
                          <div className="omb-app-access">
                            <button
                              type="button"
                              className="omb-text-toggle"
                              onClick={() => setExpandedAccess(prev => ({ ...prev, [app.slug]: !prev[app.slug] }))}
                            >
                              {expanded ? "▾" : "▸"} 机器人访问权限
                            </button>
                            {expanded && (
                              <div className="omb-bot-access-list">
                                {bots.map(b => {
                                  const checked = b.mcpServers == null || b.mcpServers.includes(app.slug);
                                  return (
                                    <label key={b.id} className="omb-bot-access-item">
                                      <input
                                        type="checkbox"
                                        checked={checked}
                                        onChange={e => void handleToggleBotAccess(b, app.slug, e.target.checked)}
                                      />
                                      <span>{b.name}</span>
                                    </label>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
