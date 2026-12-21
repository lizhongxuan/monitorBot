import { useEffect, useRef, useState, type ReactNode } from "react";
import { MonitorApiError, request } from "./api";
import type { GeneralControl, GeneralValue, SettingRowView } from "./my-settings-contract";
import { Glyph } from "./Navigation";
import { pendingChanged } from "./pending-contract";

const labels: Record<string, string> = {
  "model.daily_limit": "模型调用", "task.daily_limit": "新建任务", "triage.per_rule_day": "每条监控规则的细查次数",
};

function sameValue(a: GeneralValue | undefined, b: GeneralValue | undefined) {
  return a === b || (!!a && typeof a === "object" && !!b && typeof b === "object" && a.start === b.start && a.end === b.end);
}

function initialDraft(control: GeneralControl) {
  if (control.kind === "quiet") return { start: control.value?.start ?? "22:00", end: control.value?.end ?? "08:00", scale: 1, amount: "" };
  const scale = control.kind === "limit" ? 1 : control.value % 3600 === 0 ? 3600 : control.value % 60 === 0 ? 60 : 1;
  return { start: "", end: "", scale, amount: String(control.value / scale) };
}

type EditResult = { kind: "applied" | "unchanged" | "card"; notice: string };
type Props = {
  row: SettingRowView; id: string; meta: string; feedback: ReactNode; undo: ReactNode; waiting: ReactNode;
  refresh: () => void;
};

export function GeneralSettingRow({ row, id, meta, feedback, undo, waiting, refresh }: Props) {
  const label = labels[row.key] ?? row.name;
  const trigger = useRef<HTMLButtonElement>(null);
  const [edit, setEdit] = useState<{control: GeneralControl; draft: ReturnType<typeof initialDraft>}>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState<{ value: GeneralValue; text: string }>();
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(undefined), 4000);
    return () => window.clearTimeout(timer);
  }, [notice]);
  const control = edit?.control;
  const draft = edit?.draft;
  const amount = draft ? Number(draft.amount) * draft.scale : NaN;
  const quiet = control?.kind === "quiet";
  const value = quiet && draft ? { start: draft.start, end: draft.end } : amount;
  const changed = !sameValue(value, control?.value);
  const increasing = control?.kind === "limit" && amount > control.value;
  const invalid = !draft || !control ? "" : quiet
    ? !draft.start || !draft.end ? "请填上开始和结束时间。" : draft.start === draft.end ? "开始和结束时间需要不同。" : ""
    : !draft.amount || !Number.isSafeInteger(Number(draft.amount)) || !Number.isSafeInteger(amount) || amount < control.min || amount > control.max
      ? "请填写整数，" + row.range + "。" : "";
  const stale = !!edit && !sameValue(control?.value, row.control?.value);
  const close = () => {
    setEdit(undefined);
    setError("");
    requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true }));
  };
  async function save(next: GeneralValue) {
    if (!control || saving || stale) return;
    setSaving(true);
    setError("");
    try {
      const result = await request<EditResult>("/api/monitor/my-settings/change", {
        method: "POST", body: JSON.stringify({ key: row.key, original: control.value, value: next }),
      });
      close();
      setNotice(result.kind === "card" ? undefined : {value: next, text: result.notice});
      pendingChanged();
      refresh();
    } catch (e) {
      if (e instanceof MonitorApiError && e.status === 409) refresh();
      setError(e instanceof MonitorApiError && e.status === 404 ? "请更新并重启 MonitorBot 后重试。" :
        e instanceof Error ? e.message : "没有保存，请重试。");
    } finally { setSaving(false); }
  }
  const hint = control?.kind === "limit" && amount === 0 ? control.zero :
    increasing ? "提高上限需要你确认，确认前仍使用原上限。" : quiet ? "可跨零点。异常和需要你决定的事仍会提醒。" : row.range;
  return <div className="mine-row general-setting" id={id} tabIndex={-1}>
    <div className="grow">
      <div className="mine-name">{label}</div>
    </div>
    <div className="mine-acts">
      {!edit && !waiting && undo}
      {row.control && !waiting ?
        <button type="button" className="general-value" ref={trigger} aria-label={`修改${label}，当前${row.value}`}
          aria-expanded={!!edit} disabled={saving} onClick={() => {
            if (edit) return close();
            setNotice(undefined);
            if (row.control) setEdit({control: row.control, draft: initialDraft(row.control)});
          }}>
          {row.value}{row.isDefault && row.last && "（默认）"}<Glyph name="right" />
        </button> : <span className="mine-value">{row.value}</span>}
    </div>
    {meta && <small className="mine-meta">{meta}</small>}
    {waiting || (edit && draft && control &&
      <form className="general-edit" aria-label={"修改" + label} noValidate
        onSubmit={e => { e.preventDefault(); if (!invalid && changed) void save(value); }}
        onKeyDown={e => { if (e.key === "Escape" && !saving) { e.preventDefault(); close(); } }}
        onChange={() => setError("")}>
        {quiet ? <>
          <label>从<input autoFocus type="time" aria-label="开始时间" disabled={saving} value={draft.start}
            onChange={e => setEdit({...edit, draft:{...draft, start:e.target.value}})} /></label>
          <label>到<input type="time" aria-label="结束时间" disabled={saving} value={draft.end}
            onChange={e => setEdit({...edit, draft:{...draft, end:e.target.value}})} /></label>
        </> : <>
          <input autoFocus type="number" aria-label={label} min={Math.ceil(control.min/draft.scale)}
            max={Math.floor(control.max/draft.scale)} disabled={saving} value={draft.amount}
            onFocus={e => e.currentTarget.select()}
            onChange={e => setEdit({...edit, draft:{...draft, amount:e.target.value}})} />
          {control.kind === "interval" ? <select aria-label="时间单位" value={draft.scale} disabled={saving}
            onChange={e => setEdit({...edit, draft:{...draft, scale:Number(e.target.value)}})}>
            <option value="1">秒</option><option value="60">分钟</option><option value="3600">小时</option>
          </select> : <span>{control.unit}</span>}
        </>}
        <div className="mine-acts">
          {quiet && control.value && <button type="button" className="compact ghost" disabled={saving || stale}
            onClick={() => void save(null)}>关闭安静时段</button>}
          <button type="button" className="compact" disabled={saving} onClick={close}>取消</button>
          <button className="compact mb-primary" disabled={saving || stale || !!invalid || !changed}>
            {saving ? "保存中…" : increasing ? "核对更改" : "保存"}
          </button>
        </div>
        {stale || error || invalid ? <small className="mine-fail" role="alert">{stale ? "已在别处修改。请取消后核对上方的新值。" : error || invalid}</small> : <small>{hint}</small>}
      </form>)}
    {!edit && !waiting && (feedback || (notice && sameValue(row.control?.value, notice.value) &&
      <small role="status" className="bot-saved">{notice.text}</small>))}
  </div>;
}
