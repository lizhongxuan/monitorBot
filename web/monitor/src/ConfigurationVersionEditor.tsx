import { useRef, useState } from "react";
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

const severityLabels = { INFO: "提示", LOW: "低", MEDIUM: "中", HIGH: "高", CRITICAL: "严重" } as const;
const reviewLabels: Record<string,string> = { DRAFT: "待审核", PENDING: "待审核", APPROVED: "已批准", REJECTED: "已退回" };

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

  const submitting = useRef(false);
  if (!canEdit || !current?.definition) return null;
  if (!open) return <section className="configuration-version-editor">
    <button className="button button-secondary" type="button" disabled={busy} onClick={() => {
      selectBase(current);
      setOpen(true);
    }}>创建新版本</button>
  </section>;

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
      else if ("recoveryNotification" in parsed && typeof parsed.recoveryNotification !== "boolean") {
        policyError = "恢复通知只能设置为 true 或 false。";
      } else notificationPolicy = parsed;
    } catch {
      policyError = "通知策略 JSON 格式不正确。";
    }
  }

  let cadenceSeconds: number | undefined;
  let cadenceError: string | null = null;
  if (kind === "collectors" && cadenceText.trim()) {
    const value = Number(cadenceText);
    if (!/^\d+$/.test(cadenceText.trim()) || !Number.isInteger(value) || value < 10 || value > 31_536_000) {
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
  // An older version is a template, not the current configuration it will replace.
  const preview = draft && baseVersion ? diffConfiguration(snapshot(kind, current), draft) : [];
  const modified = !draft || !baseVersion || diffConfiguration(snapshot(kind, baseVersion), draft).length > 0;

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
    if (!draft || !preview.length || busy || submitting.current) return;
    submitting.current = true;
    setSaveError(null);
    try {
      if (await onSave(draft)) setOpen(false);
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : "新版本保存失败。");
    } finally { submitting.current = false; }
  }

  return (
    <section className="configuration-version-editor">
      <div className="configuration-editor-panel" onChange={() => setSaveError(null)}>
        <div className="configuration-editor-heading">
          <h4>新版本 v{item.currentVersion + 1}</h4>
          <button className="text-button" type="button" disabled={busy}
            onClick={() => { if (!modified || window.confirm("放弃未保存的修改？")) setOpen(false); }}>取消</button>
        </div>
        {item.versions.length > 1 && <label className="configuration-editor-field">
          从版本复制
          <select value={baseVersionNumber} disabled={busy}
            onChange={(event) => {
              const selected = item.versions.find((version) => version.version === Number(event.target.value));
              if (selected && (!modified || window.confirm("复制版本会替换当前编辑内容，继续吗？"))) selectBase(selected);
            }}>
            {item.versions.slice().sort((left, right) => right.version - left.version).map((version) => (
              <option key={version.version} disabled={!version.definition} value={version.version}>
                v{version.version} · {reviewLabels[version.status] ?? "待核实"}
              </option>
            ))}
          </select>
        </label>}
        <label className="configuration-editor-field">
          定义（JSON）
          <textarea value={definitionText} rows={7} maxLength={50_000} spellCheck={false} disabled={busy}
            aria-label={kind === "rules" ? "规则定义 JSON" : "采集器定义 JSON"}
            onChange={(event) => setDefinitionText(event.target.value)} />
        </label>
        {kind === "rules" ? (
          <>
            <div className="configuration-editor-row">
              <label className="configuration-editor-field">
                风险级别
                <select value={severity} disabled={busy} onChange={(event) => setSeverity(event.target.value)}>
                  {Object.entries(severityLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                </select>
              </label>
              <label className="configuration-editor-field">
                关联技能
                <input value={skillRef} maxLength={500} disabled={busy} aria-label="关联 Skill 引用"
                  onChange={(event) => setSkillRef(event.target.value)} placeholder="已登记的技能引用（选填）" />
              </label>
            </div>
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
            <details>
              <summary>通知策略（JSON）</summary>
              <label className="configuration-editor-field">
                <textarea value={notificationPolicyText} rows={4} maxLength={10_000} spellCheck={false} disabled={busy}
                  aria-label="通知策略 JSON" onChange={(event) => setNotificationPolicyText(event.target.value)} />
              </label>
            </details>
          </>
        ) : (
          <div className="configuration-editor-row">
            <label className="configuration-editor-field">
              凭证引用（勿填密钥）
              <input value={credentialRef} maxLength={500} disabled={busy} aria-label="凭证引用"
                onChange={(event) => setCredentialRef(event.target.value)} placeholder="例如 secret://team/release" />
            </label>
            <label className="configuration-editor-field">
              采集周期（秒）
              <input type="text" inputMode="numeric" placeholder="留空使用默认值" value={cadenceText} disabled={busy}
                onChange={(event) => setCadenceText(event.target.value)} />
            </label>
          </div>
        )}
        {(jsonError || cadenceError || policyError || saveError) && (
          <p className="form-error" role="alert">{saveError ?? jsonError ?? policyError ?? cadenceError}</p>
        )}
        <div className="configuration-diff" aria-live="polite">
          <div className="configuration-diff-heading">
            <h5>差异预览 · v{item.currentVersion} → v{item.currentVersion + 1}</h5>
            {draft && <span>{preview.length ? (preview.length === 100 ? "仅展示前 100 项" : preview.length + " 项变更") : "无变更"}</span>}
          </div>
          {!draft ? <p className="configuration-diff-empty">先修正 JSON 或采集周期，再查看差异。</p>
            : !baseVersion ? <p className="configuration-diff-empty">所选基准版本不可用。</p>
              : preview.length === 0 ? null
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
    </section>
  );
}
