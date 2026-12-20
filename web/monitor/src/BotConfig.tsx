import { useEffect, useRef, useState, type ReactNode } from "react";
import { MonitorApiError, request } from "./api";
import type { BotConfig, BotEdit, BotOptions, SkillRow, UpkeepRun } from "./bot-config-contract";
import { mineHash } from "./my-settings-contract";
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
const problem = (e: unknown) => (e instanceof Error ? e.message : "操作未完成，请重试。");
type Overview = { memories: number; sources: number; channels: number; total: number; on: number };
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
    fallback: error ? "暂时读不到" : "读取中",
    retry: error ? (
      <p className="mb-error" role="alert">
        {error}{" "}
        <button className="text-link" onClick={refresh}>
          重试
        </button>
      </p>
    ) : null,
  };
}

const paths = {
  moon: "M20.7 14.2A9 9 0 0 1 9.8 3.3a9 9 0 1 0 10.9 10.9Z",
  hourglass: "M5 3h14M5 21h14M7 3v3c0 3 3 4 5 6-2 2-5 3-5 6v3M17 3v3c0 3-3 4-5 6 2 2 5 3 5 6v3",
  smile: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M8 14q4 5 8 0M9 9h.01M15 9h.01",
  brain:
    "M12 5a3 3 0 0 0-6 0v1a4 4 0 0 0-2 6 4 4 0 0 0 2 6 3 3 0 0 0 6 1V5a3 3 0 0 1 6 0v1a4 4 0 0 1 2 6 4 4 0 0 1-2 6 3 3 0 0 1-6 1M6 6l2 1m10-1-2 1M4 12l2-1m14 1-2-1M6 18q0-3 2-3m10 3q0-3-2-3M12 12q-2 0-3-2m3 4q2 0 3-2",
  plug: "M9 2v6m6-6v6M5 8h14m-1 0v4a6 6 0 0 1-12 0V8m6 10v4",
  people: "M14 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0M2 21v-2a8 5 0 0 1 16 0v2M17 3.5a4 4 0 0 1 0 7.1M19 15q3 1 3 5",
  wrench: "M21 7a6 6 0 0 1-7.8 6.9l-7.1 7a2.1 2.1 0 0 1-3-3l7-7A6 6 0 0 1 17 3l-4 4 4 4Z",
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
const group = (name: string, body: ReactNode, cls = "") => (
  <section className={"bc-section " + cls}>
    <h3>{name}</h3>
    <div className="bc-group">{body}</div>
  </section>
);
const receipt = (r: UpkeepRun) =>
  r.failed
    ? "本次整理失败，记忆仍可使用。"
    : `检查 ${r.checked} 条，${r.changed ? "更新 " + r.changed + " 处来源标记" : "记忆无变化"}${r.missing ? "，" + r.missing + " 条原记录缺失" : ""}`;

export interface StyleDraft {
  text: string;
  original: string;
}

export function BotConfigPanel({
  name,
  active,
  onLeave,
  children,
  botId,
  styleDraft,
}: {
  botId: string | undefined;
  styleDraft: { current: StyleDraft | undefined };
  name: string;
  active: boolean;
  onLeave: () => void;
  children: ReactNode;
}) {
  const config = useConfigRead<BotConfig>("", active);
  const overview = useConfigRead<Overview>("/overview", active);
  const daily = useConfigRead<Daily>("/daily", active, botId);
  const checks = useConfigRead<SkillRow[]>("/skills", active);
  const state = config.data,
    o = state?.options,
    counts = overview.data;
  const [input, setInput] = useState(styleDraft.current);
  const draft = input?.text;
  const stale = !!input && !!o && o.voice !== input.original;
  function setDraft(text?: string) {
    const next = text === undefined ? undefined : { text, original: input?.original ?? o?.voice ?? "" };
    styleDraft.current = next;
    setInput(next);
  }
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{
    area: string;
    text: string;
    undo?: Edit;
    retry?: BotEdit;
    error?: boolean;
  }>();
  const pending = useRef(false);
  const returnTo = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!active || !returnTo.current) return;
    const frame = requestAnimationFrame(() => {
      returnTo.current?.focus({ preventScroll: true });
      returnTo.current?.scrollIntoView({ block: "nearest" });
      returnTo.current = null;
    });
    return () => cancelAnimationFrame(frame);
  }, [active]);
  const last = state?.runs[0];
  const skills = [...(daily.data?.items ?? []), ...(checks.data ?? [])];
  const unknown = skills.filter((x) => x.state === "unknown").length;
  const skillLabel =
    checks.error || daily.error || daily.data?.note
      ? "部分未知"
      : !checks.data || !daily.data
        ? "读取中"
        : !skills.length
          ? "暂无"
          : unknown
            ? skills.length + " 项 · " + unknown + " 项待核对"
            : "可用 " + skills.filter((s) => s.state === "ready").length + " / " + skills.length;
  async function change(area: string, edit: Edit, undo = false) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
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
                : "定时整理已关闭，现有记忆仍可用。";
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
      setBusy(false);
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
  const jump = (glyph: keyof typeof paths, title: string, hint: string, status: string, tab: string) => (
    <div className="bc-entry">
      <a className="bc-row" onClick={onLeave} href={mineHash(tab)}>
        {label(glyph, title, hint)}
        {value(status)}
      </a>
    </div>
  );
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
          {item.requirements.length > 0 && (
            <a href={mineHash("tools", item.requirements[0])} onClick={onLeave}>
              查看工具
            </a>
          )}
        </div>
      ))
    ) : rows ? (
      <small>暂无技能</small>
    ) : null;
  return (
    <div
      className="bot-config"
      onClickCapture={(event) => {
        if (event.target instanceof Element) returnTo.current = event.target.closest("a");
      }}
    >
      {children}
      {config.retry}
      {overview.retry}
      <div className="bc-columns">
        <div className="bc-column">
          {group(
            "计划",
            <div className="bc-entry bc-schedule">
              <details>
                <summary className="bc-row">
                  {label(
                    "moon",
                    "记忆维护",
                    !o
                      ? config.fallback
                      : last?.failed
                        ? "上次整理失败，查看详情"
                        : !o.upkeep
                          ? "已停止定时整理，原有记忆保留"
                          : last
                            ? "上次整理 · " + at(last.at)
                            : "尚未整理",
                  )}
                  {value(!o ? config.fallback : !o.upkeep ? "已关闭" : o.frequency === "night" ? "每晚" : "每周一")}
                </summary>
                <div className="bc-body">
                  <label>
                    整理频率
                    <select
                      value={o?.frequency ?? ""}
                      disabled={!o || busy}
                      onChange={(e) => save("plan", { frequency: e.target.value as BotOptions["frequency"] })}
                    >
                      {!o && <option value="">{config.fallback}</option>}
                      <option value="night">每晚</option>
                      <option value="week">每周一</option>
                    </select>
                  </label>
                  <p>
                    本机凌晨 3 点核对记忆来源，错过时开机后补一次。不读新对话，不调用模型。关闭计划后，忘记的内容仍按 7
                    天期限清理。
                  </p>
                  <button disabled={!o || busy} onClick={() => void change("plan", { action: "manual" })}>
                    {busy && pending.current ? "处理中…" : last?.failed ? "重新整理" : "立即整理"}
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
              </details>
              {o && (
                <button
                  role="switch"
                  aria-checked={o.upkeep}
                  aria-label="记忆维护"
                  className="mine-switch"
                  disabled={busy}
                  onClick={() => save("plan", { upkeep: !o.upkeep })}
                />
              )}
              {notice("plan")}
            </div>,
          )}
          {group(
            "事项",
            <div className="bc-entry">
              <label className="bc-row">
                {label("hourglass", "多久算长期无活动", "仅在任务列表标记，不暂停任务")}
                <select
                  aria-label="多久算长期无活动"
                  disabled={!o || busy}
                  value={o?.idleDays ?? ""}
                  onChange={(e) => save("idle", { idleDays: Number(e.target.value) as BotOptions["idleDays"] })}
                >
                  {!o && <option value="">{config.fallback}</option>}
                  {[3, 5, 7, 14, 0].map((d) => (
                    <option key={d} value={d}>
                      {d ? d + " 天" : "不标记"}
                    </option>
                  ))}
                </select>
              </label>
              {notice("idle")}
            </div>,
          )}
          {group(
            "灵魂与记忆",
            <>
              <div className="bc-entry">
                <details open={!!input}>
                  <summary className="bc-row">
                    {label("smile", "灵魂", name + " 的角色、语气和做事风格")}
                    {value(!o ? config.fallback : o.voice ? "自定义" : "默认风格")}
                  </summary>
                  <div className="bc-body">
                    <label>
                      希望 {name} 怎样协助你
                      <textarea
                        maxLength={300}
                        placeholder="像同事一样和我讨论，少用术语。把事实和推测分开说。"
                        disabled={!o || busy}
                        value={draft ?? o?.voice ?? ""}
                        onChange={(e) => setDraft(e.target.value)}
                      />
                    </label>
                    <small>从下一轮主会话生效。不会更改权限、审批或告警规则。</small>
                    {stale && o && (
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
                        disabled={busy || !o || draft === undefined || draft.trim() === o.voice}
                        onClick={() => save("voice", { voice: draft!.trim() })}
                      >
                        {stale ? "用我的输入覆盖" : "保存风格"}
                      </button>
                      {o?.voice && (
                        <button className="text-link" disabled={busy} onClick={() => save("voice", { voice: "" })}>
                          恢复默认
                        </button>
                      )}
                    </div>
                  </div>
                </details>
                {notice("voice")}
              </div>
              {jump(
                "brain",
                "记忆",
                "称呼、偏好和关注的事",
                counts ? counts.memories + " 条生效" : overview.fallback,
                "prefs",
              )}
            </>,
          )}
        </div>
        {group(
          "访问权限",
          <>
            {jump(
              "plug",
              "连接器",
              "管理数据来源和通知渠道",
              counts ? counts.sources + " 个来源 · " + counts.channels + " 个渠道" : overview.fallback,
              "sources",
            )}
            <details className="bc-entry">
              <summary className="bc-row">
                {label("people", "谁可以提问", "谁能向 " + name + " 提问或交办任务")}
                {value(!state ? config.fallback : state.personal ? "仅你" : "按项目权限")}
              </summary>
              <div className="bc-body">
                {state?.personal
                  ? "仅限这台电脑上通过本机验证的本人。"
                  : state
                    ? "当前按项目成员身份及会话权限校验。"
                    : "暂时无法确认提问权限。"}
                <p>连接数据来源、接收通知都不会取得提问或授权权限。</p>
              </div>
            </details>
            {jump(
              "wrench",
              "工具",
              "管理可选工具，查看常驻工具",
              counts ? `已开启 ${counts.on} / ${counts.total}` : overview.fallback,
              "tools",
            )}
            <details className="bc-entry">
              <summary className="bc-row">
                {label("book", "技能", "查看日常协助和监控核验方法")}
                {value(skillLabel)}
              </summary>
              <div className="bc-body">
                <strong>日常协助</strong>
                {daily.retry}
                {daily.data?.note || list(daily.data?.items)}
                <strong>监控核验</strong>
                <p>技能说明不会授予工具权限。已有监控沿用原版本。</p>
                {checks.retry}
                {list(checks.data)}
                <a href="#monitors/catalog" onClick={onLeave}>
                  查看能力目录
                </a>
              </div>
            </details>
          </>,
          "bc-access",
        )}
      </div>
    </div>
  );
}
