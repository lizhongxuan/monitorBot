import { useEffect, useRef, useState, type ReactNode } from "react";
import { Dialog } from "./Navigation";
import { MonitorApiError, request } from "./api";
import type { BotConfig, BotEdit, BotOptions, SkillRow, UpkeepRun } from "./bot-config-contract";
import "./bot-config.css";

const base = "/api/monitor/bot-config";
const at = (iso: string) =>
  new Date(iso).toLocaleString("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
const problem = (e: unknown) =>
  e instanceof MonitorApiError && e.status === 404
    ? "请更新并重启 MonitorBot 后重试。"
    : e instanceof Error ? e.message : "操作未完成，请重试。";
type Patch = Partial<Omit<BotOptions, "revision">>;
type Edit =
  { action: "save"; patch: Patch; revision: number } | { action: "manual" } | { action: "undo"; runId: string };
type Daily = { items: SkillRow[]; note?: string };

function useConfigRead<T>(path: string, active: boolean, identity?: string) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState("");
  const [tick, setTick] = useState(0);
  const version = useRef(0);
  const refresh = () => setTick((n) => n + 1);
  useEffect(() => {
    if (!active) return;
    const c = new AbortController(),
      seq = ++version.current;
    setError("");
    request<T>(base + path, { signal: c.signal, timeoutMs: 15000 })
      .then((value) => {
        if (!c.signal.aborted && seq === version.current) setData(value);
      })
      .catch((e) => {
        if (!c.signal.aborted && seq === version.current) {
          setError(problem(e));
          setData(undefined);
        }
      });
    const sync = () => {
      if (!document.hidden) refresh();
    };
    document.addEventListener("visibilitychange", sync);
    return () => {
      c.abort();
      document.removeEventListener("visibilitychange", sync);
    };
  }, [active, path, tick, identity]);
  return {
    data,
    error,
    refresh,
    replace: (v: T) => {
      version.current++;
      setData(v);
      setError("");
    },
  };
}

function ReadError({ message, retry }: { message: string; retry: () => void }) {
  return (
    <div className="bc-error" role="alert">
      <span>{message}</span>
      <button type="button" className="text-link" onClick={retry}>重试</button>
    </div>
  );
}

const paths = {
  moon: "M20.7 14.2A9 9 0 0 1 9.8 3.3a9 9 0 1 0 10.9 10.9Z",
  hourglass: "M5 3h14M5 21h14M7 3v3c0 3 3 4 5 6-2 2-5 3-5 6v3M17 3v3c0 3-3 4-5 6 2 2 5 3 5 6v3",
  smile: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M8 14q4 5 8 0M9 9h.01M15 9h.01",
  bots: "M4 7h16a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2ZM12 7V3H9M8 12v3m8-3v3",
  book: "M12 6Q8 3 2 4v15q6-1 10 2 4-3 10-2V4q-6-1-10 2v15",
  right: "m9 5 7 7-7 7",
};
const icon = (name: keyof typeof paths) => (
  <svg aria-hidden="true" viewBox="0 0 24 24">
    <path d={paths[name]} />
  </svg>
);
const label = (glyph: keyof typeof paths, name: string, hint: string) => (
  <>
    {icon(glyph)}
    <span className="bc-label">
      <strong>{name}</strong>
      <small>{hint}</small>
    </span>
  </>
);
const value = (text: string) => (
  <>
    <span className="bc-value">{text}</span>
    {icon("right")}
  </>
);
const group = (name: string, body: ReactNode) => (
  <section className="bc-section">
    <h2>{name}</h2>
    <div className="bc-group">{body}</div>
  </section>
);
const receipt = (r: UpkeepRun) =>
  r.failed
    ? "本次整理失败，记忆仍可使用。"
    : `检查 ${r.checked} 条，${r.changed ? "更新 " + r.changed + " 处来源标记" : "记忆无变化"}${r.missing ? "，" + r.missing + " 条原记录缺失" : ""}`;

// Keep drafts and request state in the panel. Mount the detail contents
// only while visible, so opening settings never loads skills or sub-Bots.
export function BotSetting({
  active, title, trigger, children, feedback, toggle, profile = false,
}: {
  active: boolean;
  title: string;
  trigger: ReactNode;
  children: ReactNode;
  feedback?: ReactNode;
  toggle?: ReactNode;
  profile?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  useEffect(() => {
    if (!active) setOpen(false);
  }, [active]);
  return (
    <div className={profile ? "bc-identity" : toggle ? "bc-entry bc-schedule" : "bc-entry"}>
      <button type="button" className={profile ? "bc-profile" : "bc-row"} aria-haspopup="dialog"
        onClick={() => setOpen(true)}>
        {trigger}
      </button>
      {toggle}
      {open && active ? (
        <Dialog title={title} busy={false} close={close} dismissOnBackdrop>
          <header className="bc-dialog-head">
            <h2>{title}</h2>
            <button type="button" aria-label="关闭" onClick={close}>
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" /></svg>
            </button>
          </header>
          <div className="bc-dialog-body">
            {children}
            {feedback}
          </div>
        </Dialog>
      ) : feedback}
    </div>
  );
}

export interface StyleDraft {
  text: string;
  original: string;
}

function SkillList({ active, botId }: { active: boolean; botId: string | undefined }) {
  const daily = useConfigRead<Daily>("/daily", active, botId);
  const checks = useConfigRead<SkillRow[]>("/skills", active);
  const failed = daily.error && checks.error ? "技能" : daily.error ? "日常协助技能" : "监控核验技能";
  const list = (rows: SkillRow[] | undefined) =>
    rows?.length ? (
      rows.map((item) => (
        <div key={item.id} className="bc-skill">
          <span className="bc-label">
            <strong>
              {item.name}
              {item.version ? " · v" + item.version : ""}
            </strong>
            <small>
              {item.origin} · {item.reason}
            </small>
            {item.description && <small>{item.description}</small>}
          </span>
        </div>
      ))
    ) : rows ? (
      <small>暂无技能</small>
    ) : null;
  return (
    <div className="bc-body">
      {(daily.error || checks.error) && (
        <ReadError message={`未能读取${failed}。${daily.error || checks.error}`} retry={() => {
          if (daily.error) daily.refresh();
          if (checks.error) checks.refresh();
        }} />
      )}
      {!daily.error && <>
        <strong>日常协助</strong>
        {daily.data ? daily.data.note || list(daily.data.items) : <small role="status">正在读取…</small>}
      </>}
      {!checks.error && <>
        <strong>监控核验</strong>
        <p>技能说明不会授予工具权限。已有监控沿用原版本。</p>
        {checks.data ? list(checks.data) : <small role="status">正在读取…</small>}
      </>}
    </div>
  );
}

export function BotConfigPanel({
  name, active, botId, styleDraft, children, subBots,
}: {
  botId: string | undefined;
  styleDraft: { current: StyleDraft | undefined };
  name: string;
  active: boolean;
  children: ReactNode;
  subBots: ReactNode;
}) {
  const config = useConfigRead<BotConfig>("", active);
  const state = config.data;
  const o = state?.options;
  const [input, setInput] = useState(styleDraft.current);
  const draft = input?.text;
  const stale = !!input && !!o && o.voice !== input.original;
  function setDraft(text?: string) {
    const next = text === undefined ? undefined : { text, original: input?.original ?? o?.voice ?? "" };
    styleDraft.current = next;
    setInput(next);
  }
  const [saving, setSaving] = useState<Edit["action"]>();
  const busy = !!saving;
  const [feedback, setFeedback] = useState<{
    area: string;
    text: string;
    undo?: Edit;
    retry?: BotEdit;
    error?: boolean;
  }>();
  const pending = useRef(false);
  const last = state?.runs[0];
  async function change(area: string, edit: Edit, undo = false) {
    if (pending.current) return;
    pending.current = true;
    setSaving(edit.action);
    setFeedback(undefined);
    const body: BotEdit = { requestId: crypto.randomUUID(), ...edit };
    try {
      const next = await request<BotConfig>(base, { method: "POST", body: JSON.stringify(body) });
      config.replace(next);
      if (edit.action === "save" && o) {
        const c = next.options,
          p = edit.patch;
        const before: Patch = {};
        if (p.voice !== undefined) {
          before.voice = o.voice;
          setDraft(undefined);
        }
        if (p.idleDays !== undefined) {
          before.idleDays = o.idleDays;
          window.dispatchEvent(new Event("monitor-idle-days"));
        }
        if (p.frequency !== undefined) before.frequency = o.frequency;
        if (p.upkeep !== undefined) before.upkeep = o.upkeep;
        const note =
          area === "voice"
            ? c.voice
              ? "已保存风格，下一轮生效。"
              : "已恢复默认风格。"
            : area === "idle"
              ? c.idleDays
                ? `连续 ${c.idleDays} 天无进展时只做标记，不会暂停任务。`
                : "已关闭标记。"
              : c.upkeep
                ? (c.frequency === "night" ? "每天" : "每周一") + "凌晨 3 点整理。"
                : p.frequency ? "已保存频率，定时整理仍关闭。" : "定时整理已关闭，现有记忆仍可用。";
        setFeedback({
          area,
          text: (undo ? "已撤回。" : "") + note,
          ...(!undo && c.revision === edit.revision + 1
            ? { undo: { action: "save" as const, patch: before, revision: c.revision } }
            : {}),
        });
      } else {
        const run = edit.action === "undo" ? next.runs.find((r) => r.id === edit.runId) : next.runs[0];
        setFeedback({
          area,
          text: !run
            ? "记录已更新。"
            : edit.action === "undo"
              ? `已撤回 ${run.reverted} 处，跳过 ${run.skipped} 处后来变更的记录。`
              : receipt(run),
          error: !!run?.failed,
        });
      }
    } catch (e) {
      const conflict = e instanceof MonitorApiError && e.status === 409;
      if (conflict) config.refresh();
      setFeedback({ area, text: problem(e), error: true, ...(conflict ? {} : { retry: body }) });
    } finally {
      pending.current = false;
      setSaving(undefined);
    }
  }
  const save = (area: string, patch: Patch) => o && void change(area, { action: "save", revision: o.revision, patch });
  const notice = (area: string) =>
    feedback?.area === area ? (
      <div className="bc-response" role="status" data-error={feedback.error}>
        {feedback.text}
        {feedback.undo && (
          <button className="text-link" disabled={busy} onClick={() => void change(area, feedback.undo!, true)}>
            撤回
          </button>
        )}
        {feedback.retry && (
          <button className="text-link" disabled={busy} onClick={() => void change(area, feedback.retry!)}>
            重试
          </button>
        )}
      </div>
    ) : null;
  return (
    <div className="bot-config">
      {children}
      {config.error ? (
        <ReadError message={`未能读取 Bot 设置。${config.error}`} retry={config.refresh} />
      ) : !o ? (
        <p role="status" className="bc-loading">正在读取 Bot 设置…</p>
      ) : group(
        "日常设置",
        <>
          <BotSetting active={active} title="协作风格" feedback={notice("voice")} trigger={<>
            {label("smile", "协作风格", "语气、回答方式和做事习惯")}
            {value(o.voice ? "自定义" : "默认风格")}
          </>}>
            <div className="bc-body">
              <label>
                希望 {name} 怎样协助你
                <textarea
                  maxLength={300}
                  placeholder="像同事一样和我讨论，少用术语。把事实和推测分开说。"
                  disabled={busy}
                  value={draft ?? o.voice}
                  onChange={(e) => setDraft(e.target.value)}
                />
              </label>
              <small>从下一轮主会话生效。不会更改权限、审批或告警规则。</small>
              {stale && (
                <div role="status">
                  风格已在别处更改，你的输入仍保留。当前风格为「{o.voice || "默认风格"}」。
                  <button className="text-link" onClick={() => setDraft()}>
                    使用当前风格
                  </button>
                </div>
              )}
              <div className="bc-actions">
                <button
                  className="mb-primary"
                  disabled={busy || draft === undefined || draft.trim() === o.voice}
                  onClick={() => save("voice", { voice: draft!.trim() })}
                >
                  {stale ? "用我的输入覆盖" : "保存风格"}
                </button>
                {o.voice && (
                  <button className="text-link" disabled={busy} onClick={() => save("voice", { voice: "" })}>
                    恢复默认
                  </button>
                )}
              </div>
            </div>
          </BotSetting>
          <BotSetting active={active} title="记忆维护" feedback={notice("plan")}
            trigger={<>
              {label(
                "moon",
                "记忆维护",
                last?.failed
                  ? "上次整理失败，查看详情"
                  : !o.upkeep
                    ? "已停止定时整理，原有记忆保留"
                    : last
                      ? "上次整理 · " + at(last.at)
                      : "尚未整理",
              )}
              {value(!o.upkeep ? "已关闭" : o.frequency === "night" ? "每晚" : "每周一")}
            </>}
            toggle={
              <button
                role="switch"
                aria-checked={o.upkeep}
                aria-label="记忆维护"
                className="mine-switch"
                disabled={busy}
                onClick={() => save("plan", { upkeep: !o.upkeep })}
              />
            }
          >
            <div className="bc-body">
              {o.upkeep && <>
              <strong>整理频率</strong>
              <div className="bc-choices" role="group" aria-label="整理频率">
                {(["night", "week"] as const).map(frequency => (
                  <button key={frequency} type="button" disabled={busy} aria-pressed={o.frequency === frequency}
                    onClick={() => frequency !== o.frequency && save("plan", { frequency })}>
                    {frequency === "night" ? "每晚" : "每周一"}
                  </button>
                ))}
              </div>
              <p>凌晨 3 点核对记忆来源，错过时开机后补一次。</p>
              </>}
              <p>{!o.upkeep && "定时整理已关闭。"}手动整理不读新对话，不调用模型。已删除的记忆仍保留 7 天。</p>
              <button disabled={busy} onClick={() => void change("plan", { action: "manual" })}>
                {saving === "manual" ? "整理中…" : last?.failed ? "重新整理" : "立即整理"}
              </button>
              {last?.failed && state?.lastSuccess && <small>上次成功 · {at(state.lastSuccess.at)}</small>}
              {state?.runs.map((r) => (
                <div className="bc-receipt" key={r.id}>
                  <small>
                    {at(r.at)} · {r.manual ? "手动" : "定时"}
                  </small>
                  <span>{receipt(r)}</span>
                  {r.reverted !== null ? (
                    <small>
                      已撤回 {r.reverted} 处，跳过 {r.skipped} 处
                    </small>
                  ) : r.changed > 0 ? (
                    <button
                      className="text-link"
                      disabled={busy}
                      onClick={() => void change("plan", { action: "undo", runId: r.id })}
                    >
                      撤回来源标记
                    </button>
                  ) : null}
                </div>
              ))}
            </div>
          </BotSetting>
          <BotSetting active={active} title="长期无活动" feedback={notice("idle")} trigger={<>
            {label("hourglass", "长期无活动", "只在任务列表标记，不会暂停任务")}
            {value(o.idleDays ? o.idleDays + " 天" : "不标记")}
          </>}>
            <div className="bc-body">
              <strong>多久算长期无活动</strong>
              <div className="bc-choices" role="group" aria-label="多久算长期无活动">
                {([3, 5, 7, 14, 0] as const).map(idleDays => (
                  <button key={idleDays} type="button" disabled={busy} aria-pressed={o.idleDays === idleDays}
                    onClick={() => idleDays !== o.idleDays && save("idle", { idleDays })}>
                    {idleDays ? idleDays + " 天" : "不标记"}
                  </button>
                ))}
              </div>
              <p>只在任务列表标记，不会暂停任务。</p>
            </div>
          </BotSetting>
        </>,
      )}
      {(state || subBots) && group(
        "能力",
        <>
          {state && (
            <BotSetting active={active} title="技能" trigger={<>
              {label("book", "技能", "日常协助和监控核验")}
              {icon("right")}
            </>}>
              <SkillList active={active} botId={botId} />
            </BotSetting>
          )}
          {subBots && <BotSetting active={active} title="子 Bot" trigger={<>
            {label("bots", "子 Bot", "查看分工、会话和改进档案")}
            {icon("right")}
          </>}>
            <div className="bc-body">{subBots}</div>
          </BotSetting>}
        </>,
      )}
    </div>
  );
}
