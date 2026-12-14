import { useState } from "react";
import { diffConfiguration } from "./configuration-diff";
import type {
  ConfigurationKind,
  ConfigurationVersionDraft,
  ReviewedConfiguration,
  VersionSummary,
} from "./types";

interface Props {
  kind: ConfigurationKind;
  item: ReviewedConfiguration;
  canEdit: boolean;
  busy: boolean;
  onSave: (draft: ConfigurationVersionDraft) => Promise<boolean>;
}

const severityOptions = ["INFO", "LOW", "MEDIUM", "HIGH", "CRITICAL"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function snapshot(kind: ConfigurationKind, version: VersionSummary): Record<string, unknown> {
  return {
    definition: version.definition ?? {},
    ...(kind === "rules" ? {
      severity: version.severity ?? "MEDIUM",
      skillRef: version.skillRef ?? "",
      notificationPolicy: version.notificationPolicy ?? {},
    } : {
      credentialRef: version.credentialRef ?? "",
      ...(version.cadenceSeconds != null ? { cadenceSeconds: version.cadenceSeconds } : {}),
    }),
  };
}

function changeLabel(kind: string): string {
  return kind === "added" ? "新增" : kind === "removed" ? "删除" : "修改";
}

export function ConfigurationVersionEditor({ kind, item, canEdit, busy, onSave }: Props) {
  const current = item.versions.find((version) => version.version === item.currentVersion);
  const [open, setOpen] = useState(false);
  const [baseVersionNumber, setBaseVersionNumber] = useState(item.currentVersion);
  const [definitionText, setDefinitionText] = useState("");
  const [severity, setSeverity] = useState("MEDIUM");
  const [skillRef, setSkillRef] = useState("");
  const [notificationPolicyText, setNotificationPolicyText] = useState("{}");
  const [credentialRef, setCredentialRef] = useState("");
  const [cadenceText, setCadenceText] = useState("");
  const [saveError, setSaveError] = useState<string | null>(null);

  const baseVersion = item.versions.find((version) => version.version === baseVersionNumber);
  let parsedDefinition: Record<string, unknown> | null = null;
  let jsonError: string | null = null;
  try {
    const parsed: unknown = JSON.parse(definitionText);
    if (!isRecord(parsed)) jsonError = "规则或采集器定义必须是 JSON 对象。";
    else parsedDefinition = parsed;
  } catch {
    jsonError = "JSON 格式不正确，请修正后查看差异。";
  }

  let notificationPolicy: Record<string, unknown> | null = null;
  let policyError: string | null = null;
  if (kind === "rules") {
    try {
      const parsed: unknown = JSON.parse(notificationPolicyText);
      if (!isRecord(parsed)) policyError = "通知策略必须是 JSON 对象。";
      else notificationPolicy = parsed;
    } catch {
      policyError = "通知策略 JSON 格式不正确。";
    }
  }

  let cadenceSeconds: number | undefined;
  let cadenceError: string | null = null;
  if (kind === "collectors" && cadenceText.trim()) {
    const value = Number(cadenceText);
    if (!Number.isInteger(value) || value < 10 || value > 31_536_000) {
      cadenceError = "采集周期须为 10 到 31,536,000 秒的整数。";
    } else {
      cadenceSeconds = value;
    }
  }

  const draft: ConfigurationVersionDraft | null = parsedDefinition && !jsonError && !cadenceError && !policyError
    ? {
      definition: parsedDefinition,
      ...(kind === "rules" ? {
        severity: severity as NonNullable<ConfigurationVersionDraft["severity"]>,
        skillRef: skillRef.trim(),
        notificationPolicy: notificationPolicy ?? {},
      } : {
        credentialRef: credentialRef.trim(),
        ...(cadenceSeconds !== undefined ? { cadenceSeconds } : {}),
      }),
    }
    : null;
  const preview = draft && baseVersion
    ? diffConfiguration(snapshot(kind, baseVersion), {
      definition: draft.definition,
      ...(draft.severity !== undefined ? { severity: draft.severity } : {}),
      ...(draft.skillRef !== undefined ? { skillRef: draft.skillRef } : {}),
      ...(draft.notificationPolicy !== undefined ? { notificationPolicy: draft.notificationPolicy } : {}),
      ...(draft.credentialRef !== undefined ? { credentialRef: draft.credentialRef } : {}),
      ...(draft.cadenceSeconds !== undefined ? { cadenceSeconds: draft.cadenceSeconds } : {}),
    })
    : [];

  function startEditing() {
    if (!current?.definition || !canEdit) return;
    setBaseVersionNumber(current.version);
    setDefinitionText(JSON.stringify(current.definition, null, 2));
    setSeverity(current.severity ?? "MEDIUM");
    setSkillRef(current.skillRef ?? "");
    setNotificationPolicyText(JSON.stringify(current.notificationPolicy ?? {}, null, 2));
    setCredentialRef(current.credentialRef ?? "");
    setCadenceText(current.cadenceSeconds == null ? "" : String(current.cadenceSeconds));
    setSaveError(null);
    setOpen(true);
  }

  function selectBase(version: VersionSummary) {
    if (!version.definition) return;
    setBaseVersionNumber(version.version);
    setDefinitionText(JSON.stringify(version.definition, null, 2));
    setSeverity(version.severity ?? "MEDIUM");
    setSkillRef(version.skillRef ?? "");
    setNotificationPolicyText(JSON.stringify(version.notificationPolicy ?? {}, null, 2));
    setCredentialRef(version.credentialRef ?? "");
    setCadenceText(version.cadenceSeconds == null ? "" : String(version.cadenceSeconds));
    setSaveError(null);
  }

  async function submit() {
    if (!draft || !preview.length || busy) return;
    setSaveError(null);
    try {
      if (await onSave(draft)) setOpen(false);
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : "新版本保存失败。");
    }
  }

  return (
    <section className="configuration-version-editor">
      {!open ? (
        <button className="button button-secondary" disabled={!canEdit || busy || !current?.definition}
          title={!canEdit ? "创建规则或采集器版本仅对管理员和操作员开放" : !current?.definition ? "当前版本定义不可读取" : undefined}
          onClick={startEditing}>
          创建新版本
        </button>
      ) : (
        <div className="configuration-editor-panel">
          <div className="configuration-editor-heading">
            <div>
              <span className="eyebrow">不可变版本</span>
              <h4>从已有版本创建 v{item.currentVersion + 1}</h4>
            </div>
            <button className="text-button" type="button" disabled={busy} onClick={() => setOpen(false)}>取消</button>
          </div>
          <label className="configuration-editor-field">
            从版本复制
            <select value={baseVersionNumber} disabled={busy}
              onChange={(event) => {
                const selected = item.versions.find((version) => version.version === Number(event.target.value));
                if (selected) selectBase(selected);
              }}>
              {item.versions.slice().sort((left, right) => right.version - left.version).map((version) => (
                <option key={version.version} value={version.version}>v{version.version} · {version.status}</option>
              ))}
            </select>
          </label>
          <label className="configuration-editor-field">
            定义（JSON）
            <textarea value={definitionText} rows={12} maxLength={50_000} spellCheck={false} disabled={busy}
              aria-label={kind === "rules" ? "规则定义 JSON" : "采集器定义 JSON"}
              onChange={(event) => setDefinitionText(event.target.value)} />
          </label>
          {kind === "rules" ? (
            <>
              <label className="configuration-editor-field">
                风险级别
                <select value={severity} disabled={busy} onChange={(event) => setSeverity(event.target.value)}>
                  {severityOptions.map((value) => <option key={value} value={value}>{value}</option>)}
                </select>
              </label>
              <label className="configuration-editor-field">
                关联 Skill 引用
                <input value={skillRef} maxLength={500} disabled={busy} aria-label="关联 Skill 引用"
                  onChange={(event) => setSkillRef(event.target.value)} placeholder="可留空；仅填写已登记的 Skill 引用" />
              </label>
              <label className="configuration-editor-field">
                通知策略（JSON）
                <textarea value={notificationPolicyText} rows={6} maxLength={10_000} spellCheck={false} disabled={busy}
                  aria-label="通知策略 JSON" onChange={(event) => setNotificationPolicyText(event.target.value)} />
              </label>
              <label className="configuration-editor-checkbox">
                <input type="checkbox" checked={notificationPolicy?.recoveryNotification === true}
                  aria-label="风险恢复时发送站内通知" disabled={busy || !notificationPolicy}
                  onChange={(event) => {
                    if (!notificationPolicy) return;
                    setNotificationPolicyText(JSON.stringify({
                      ...notificationPolicy,
                      recoveryNotification: event.target.checked,
                    }, null, 2));
                  }} />
                <span>风险恢复时发送站内通知</span>
              </label>
              <p className="configuration-editor-help">仅当判定为 PASS 并关闭此前的活动工单时发送；默认关闭。</p>
            </>
          ) : (
            <>
              <label className="configuration-editor-field">
                凭证引用（只填引用标识，不填密钥明文）
                <input value={credentialRef} maxLength={500} disabled={busy} aria-label="凭证引用"
                  onChange={(event) => setCredentialRef(event.target.value)} placeholder="可留空；例如 secret://team/release" />
              </label>
              <label className="configuration-editor-field">
                采集周期（秒，可留空沿用默认）
                <input type="number" min={10} max={31_536_000} step={1} value={cadenceText} disabled={busy}
                  onChange={(event) => setCadenceText(event.target.value)} />
              </label>
            </>
          )}
          {(jsonError || cadenceError || policyError || saveError) && (
            <p className="form-error" role="alert">{saveError ?? jsonError ?? policyError ?? cadenceError}</p>
          )}
          <div className="configuration-diff" aria-live="polite">
            <div className="configuration-diff-heading">
              <h5>差异预览 · v{baseVersionNumber} → v{item.currentVersion + 1}</h5>
              {draft && <span>{preview.length ? preview.length + " 项变更" : "无变更"}</span>}
            </div>
            {!draft ? <p className="configuration-diff-empty">先修正 JSON 或采集周期，再查看差异。</p>
              : !baseVersion ? <p className="configuration-diff-empty">所选基准版本不可用。</p>
                : preview.length === 0 ? <p className="configuration-diff-empty">与基准版本相同，保存前请先修改内容。</p>
                  : <ol className="configuration-diff-list">
                    {preview.map((change) => (
                      <li key={change.path}>
                        <div className="configuration-diff-path"><code>{change.path}</code><span className={"diff-kind diff-kind-" + change.kind}>{changeLabel(change.kind)}</span></div>
                        <div className="configuration-diff-values">
                          <pre aria-label="旧值">{change.before}</pre><pre aria-label="新值">{change.after}</pre>
                        </div>
                      </li>
                    ))}
                  </ol>}
          </div>
          <div className="configuration-editor-actions">
            <button className="button button-primary" type="button" disabled={!canEdit || busy || !draft || preview.length === 0}
              onClick={() => void submit()}>{busy ? "保存中…" : "保存为待审核新版本"}</button>
          </div>
        </div>
      )}
    </section>
  );
}
