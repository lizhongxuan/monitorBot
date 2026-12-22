import { useCallback, useEffect, useRef, useState } from "react";
import { ombApi } from "./omb-api";
import type { OmbBot, OmbConfig, OmbInstance, OmbModelSelection, OmbVaultState } from "./omb-types";

const EFFORT_LABELS: Record<string, string> = {
  "": "自动",
  none: "无推理",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "极高",
  max: "最大",
};

export function OmbModelPicker({
  bot,
  instances,
  onUpdated,
}: {
  bot: OmbBot;
  instances: OmbInstance[];
  onUpdated: () => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const close = (e: PointerEvent) => {
      if (open && ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [open]);

  const current = bot.modelSelection;
  const activeInstance = instances.find(i => i.instanceId === current?.instanceId);
  const supportedEfforts = activeInstance?.capabilities?.effortLevels;
  const effortChoices = supportedEfforts && supportedEfforts.length > 0 ? ["", ...supportedEfforts] : ["", "low", "medium", "high"];

  const label = current
    ? [current.model, current.variant, EFFORT_LABELS[current.effort ?? ""] || current.effort].filter(Boolean).join(" · ")
    : "选择模型";

  const pick = async (selection: OmbModelSelection) => {
    setSaving(true);
    setErr(null);
    try {
      await ombApi.setBotModel(bot.id, selection);
      await onUpdated();
      setOpen(false);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "切换模型失败");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="omb-model-picker" ref={ref}>
      <button type="button" className="omb-model-pill" aria-expanded={open} disabled={saving} onClick={() => setOpen(v => !v)}>
        <span className="omb-model-dot" aria-hidden="true" />
        <span>{label}</span>
        <span className="omb-caret" aria-hidden="true">▾</span>
      </button>

      {open && (
        <div className="omb-popover omb-model-menu" role="menu">
          {err && <div className="omb-inline-error">{err}</div>}
          {current && (
            <div className="omb-effort-row">
              <span className="omb-muted small">推理强度</span>
              <div className="omb-effort-pills">
                {effortChoices.map(eff => (
                  <button
                    key={eff || "auto"}
                    type="button"
                    className={(current.effort ?? "") === eff ? "active" : ""}
                    onClick={() =>
                      void pick({
                        instanceId: current.instanceId,
                        model: current.model,
                        ...(eff ? { effort: eff } : {}),
                      })
                    }
                  >
                    {EFFORT_LABELS[eff] || eff}
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="omb-model-groups">
            {instances.length === 0 ? (
              <div className="omb-empty small">暂无可用模型提供方</div>
            ) : (
              instances.map(inst => {
                const options = inst.models?.options ?? [];
                const available = inst.snapshot?.state !== "unavailable";
                return (
                  <div key={inst.instanceId} className="omb-model-group">
                    <div className="omb-model-group-title">
                      <span>{inst.displayName || inst.driverKind || inst.instanceId}</span>
                      {!available && <span className="omb-badge-warn">未就绪</span>}
                    </div>
                    {options.length === 0 ? (
                      inst.models?.default ? (
                        <button
                          type="button"
                          role="menuitem"
                          className={`omb-model-option${current?.instanceId === inst.instanceId && current?.model === inst.models.default ? " active" : ""}`}
                          onClick={() => void pick({ instanceId: inst.instanceId, model: inst.models!.default! })}
                        >
                          <span>{inst.models.default}</span>
                        </button>
                      ) : (
                        <div className="omb-muted small">未配置模型</div>
                      )
                    ) : (
                      options.map(opt => {
                        const modelId = typeof opt === "string" ? opt : opt.id;
                        const modelLabel = typeof opt === "string" ? opt : opt.label || opt.name || opt.id;
                        const active = current?.instanceId === inst.instanceId && current?.model === modelId;
                        return (
                          <button
                            key={modelId}
                            type="button"
                            role="menuitem"
                            className={`omb-model-option${active ? " active" : ""}`}
                            onClick={() => void pick({ instanceId: inst.instanceId, model: modelId })}
                          >
                            <span>{modelLabel}</span>
                            {active && <span>✓</span>}
                          </button>
                        );
                      })
                    )}
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export function OmbSettingsDialog({
  open,
  instances,
  config,
  onConfigUpdated,
  onRefreshInstances,
  onClose,
}: {
  open: boolean;
  instances: OmbInstance[];
  config: OmbConfig | null;
  onConfigUpdated: (cfg: OmbConfig) => void;
  onRefreshInstances: (fresh?: boolean) => Promise<void>;
  onClose: () => void;
}) {
  const [tab, setTab] = useState<"ai" | "vault" | "features">("ai");
  const [vault, setVault] = useState<OmbVaultState | null>(null);
  const [secretName, setSecretName] = useState("");
  const [secretValue, setSecretValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const loadVault = useCallback(async () => {
    try {
      const v = await ombApi.getVault();
      setVault(v);
    } catch {
      setVault(null);
    }
  }, []);

  useEffect(() => {
    if (open && tab === "vault") void loadVault();
  }, [open, tab, loadVault]);

  if (!open) return null;

  const handleAddSecret = async () => {
    if (!secretName.trim() || !secretValue.trim()) return;
    setBusy(true);
    setNotice(null);
    try {
      await ombApi.addVaultSecret({ name: secretName.trim(), value: secretValue.trim(), bots: "all" });
      setSecretName("");
      setSecretValue("");
      await loadVault();
      setNotice("密钥已安全保存到本机保险库（不会在聊天中明文显示）。");
    } catch (e) {
      setNotice(e instanceof Error ? e.message : "保存密钥失败");
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteSecret = async (id: string) => {
    setBusy(true);
    try {
      await ombApi.deleteVaultSecret(id);
      await loadVault();
    } finally {
      setBusy(false);
    }
  };

  const toggleFeature = async (key: string, value: boolean) => {
    try {
      const next = await ombApi.patchConfig({ features: { [key]: value } });
      onConfigUpdated(next);
    } catch (e) {
      setNotice(e instanceof Error ? e.message : "更新设置失败");
    }
  };

  return (
    <div className="omb-modal-backdrop" role="dialog" aria-modal="true" aria-label="引擎与保险库设置" onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="omb-modal omb-settings-modal">
        <div className="omb-modal-head">
          <div>
            <h2>引擎设置</h2>
            <p className="omb-muted">直接管理 OpenMausBot 原生 AI 模型、保险库与功能开关。</p>
          </div>
          <button type="button" className="omb-icon-btn" aria-label="关闭" onClick={onClose}>✕</button>
        </div>

        <div className="omb-pill-bar">
          <button type="button" className={`omb-pill${tab === "ai" ? " active" : ""}`} onClick={() => setTab("ai")}>AI 与模型</button>
          <button type="button" className={`omb-pill${tab === "vault" ? " active" : ""}`} onClick={() => setTab("vault")}>保险库</button>
          <button type="button" className={`omb-pill${tab === "features" ? " active" : ""}`} onClick={() => setTab("features")}>功能与工具</button>
        </div>

        {notice && <div className="omb-inline-notice" role="status">{notice}</div>}

        <div className="omb-modal-body">
          {tab === "ai" && (
            <div className="omb-settings-section">
              <div className="omb-section-head">
                <h3>已连接的模型提供方</h3>
                <button type="button" className="omb-btn-secondary small" onClick={() => void onRefreshInstances(true)}>重新检查</button>
              </div>
              <div className="omb-provider-list">
                {instances.map(inst => {
                  const ok = inst.snapshot?.state === "available" || inst.snapshot?.authenticated !== false;
                  const count = inst.models?.options?.length ?? (inst.models?.default ? 1 : 0);
                  return (
                    <div key={inst.instanceId} className="omb-provider-card">
                      <div>
                        <strong>{inst.displayName || inst.driverKind || inst.instanceId}</strong>
                        <div className="omb-muted small">
                          {count} 个模型{inst.snapshot?.version ? ` · v${inst.snapshot.version}` : ""}
                          {inst.snapshot?.reason ? ` · ${inst.snapshot.reason}` : ""}
                        </div>
                      </div>
                      <span className={ok ? "omb-badge-success" : "omb-badge-warn"}>{ok ? "正常" : "需检查"}</span>
                    </div>
                  );
                })}
                {instances.length === 0 && <div className="omb-empty small">尚未检测到已配置的 AI 提供方。</div>}
              </div>
            </div>
          )}

          {tab === "vault" && (
            <div className="omb-settings-section">
              <h3>保险库</h3>
              <p className="omb-muted">凭据仅保存在 OpenMausBot 本机安全存储中，绝不回传明文，也不进入聊天记录。</p>

              <div className="omb-vault-add">
                <input value={secretName} onChange={e => setSecretName(e.target.value)} placeholder="密钥名称（例如 GITLAB_TOKEN）" />
                <input type="password" value={secretValue} onChange={e => setSecretValue(e.target.value)} placeholder="输入密钥值" />
                <button type="button" className="omb-btn-primary small" disabled={busy || !secretName.trim() || !secretValue.trim()} onClick={() => void handleAddSecret()}>
                  添加密钥
                </button>
              </div>

              <div className="omb-vault-list">
                {(vault?.secrets ?? []).map(sec => (
                  <div key={sec.id} className="omb-provider-card">
                    <div>
                      <strong>{sec.name}</strong>
                      <div className="omb-muted small">•••••••• · {sec.bots === "all" ? "所有机器人可用" : "指定机器人可用"}</div>
                    </div>
                    {!sec.readOnly && (
                      <button type="button" className="omb-btn-ghost small" disabled={busy} onClick={() => void handleDeleteSecret(sec.id)}>
                        删除
                      </button>
                    )}
                  </div>
                ))}
                {(vault?.secrets ?? []).length === 0 && <div className="omb-empty small">还没有保存的登录或密钥。</div>}
              </div>

              <div className="omb-vault-providers">
                <div className="omb-provider-card">
                  <strong>1Password</strong>
                  <span className="omb-badge-neutral">{vault?.onePassword?.connected ? "已连接" : "未连接"}</span>
                </div>
                <div className="omb-provider-card">
                  <strong>Bitwarden</strong>
                  <span className="omb-badge-neutral">{vault?.bitwarden?.connected ? "已连接" : "未连接"}</span>
                </div>
                <div className="omb-provider-card">
                  <strong>Bitwarden Secrets Manager</strong>
                  <span className="omb-badge-neutral">{vault?.bitwardenSecrets?.connected ? "已连接" : "未连接"}</span>
                </div>
              </div>
            </div>
          )}

          {tab === "features" && (
            <div className="omb-settings-section">
              <div className="omb-toggle-card">
                <div>
                  <h4>同时使用我的 Claude Code MCP 服务器</h4>
                  <p className="omb-muted">开启后，Claude 机器人也会加载你本机 Claude Code 配置中的 MCP 服务器。</p>
                </div>
                <label className="omb-switch">
                  <input type="checkbox" checked={Boolean(config?.features?.claudeUserMcp)} onChange={e => void toggleFeature("claudeUserMcp", e.target.checked)} />
                  <span className="omb-slider" />
                </label>
              </div>
              <div className="omb-toggle-card">
                <div>
                  <h4>同时使用我的 Claude Code 技能</h4>
                  <p className="omb-muted">开启后，Claude 机器人会加载 ~/.claude/skills 中的技能。</p>
                </div>
                <label className="omb-switch">
                  <input type="checkbox" checked={Boolean(config?.features?.claudeUserSkills)} onChange={e => void toggleFeature("claudeUserSkills", e.target.checked)} />
                  <span className="omb-slider" />
                </label>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
