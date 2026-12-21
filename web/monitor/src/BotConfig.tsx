import { useEffect, useRef, useState, type ReactNode } from "react";
import { ToolRecords } from "./ToolDirectory";
import { SettingDialog } from "./SettingDialog";
import { MonitorApiError, request } from "./api";
import type { BotConfig, BotEdit, BotOptions, SkillRow, UpkeepRun } from "./bot-config-contract";
import "./bot-config.css";
import "./bot-hub.css";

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

function useConfigRead<T>(path: string, active: boolean) {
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
  }, [active, path, tick]);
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
  plug: "M9 2v5m6-5v5M4 7h16M6 7v4a6 6 0 0 0 12 0V7m-6 10v5",
  calendar: "M4 5h16a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1ZM7 3v4m10-4v4M3 10h18m-9 3v3l2 1",
  lock: "M6 10h12a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2ZM8 10V7a4 4 0 0 1 8 0v3m-4 5v2",
  heart: "M12 21 3.5 12a5.6 5.6 0 0 1 8.5-7 5.6 5.6 0 0 1 8.5 7Z",
  memory: "M7 3h10a3 3 0 0 1 3 3v12a3 3 0 0 1-3 3H7a3 3 0 0 1-3-3V6a3 3 0 0 1 3-3Zm2 0v18M13 8h3m-3 4h2",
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
  children: ReactNode | ((close: () => void) => ReactNode);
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
      {open && active ? (typeof children === "function" ? children(close) :
        <SettingDialog title={title} close={close}>{children}{feedback}</SettingDialog>) : feedback}
    </div>
  );
}

export function BotAccess() {
  const [open,setOpen]=useState(false);
  const {data,error,refresh} = useConfigRead<{ask:boolean;browser:string;computer:string}>("/access",open);
  return <details className="bh-identity" onToggle={e=>setOpen(e.currentTarget.open)}>
    <summary>权限与确认</summary>
    {error?<ReadError message={error} retry={refresh}/>:!data?<small role="status">正在核对权限…</small>:<>
      <div>操作审批 · {data.ask?"按需确认":"未确认，请核对本机助手权限"}</div>
      <div>浏览器 · {data.browser}</div>
      <div>本机操作 · {data.computer}</div>
      <small>扩权、发布或修改告警接收人仍需本人确认。</small>
    </>}
  </details>;
}

type DocumentKey = "identity" | "voice";
export type StyleDraft = Partial<Record<DocumentKey, {value: string; original: string}>>;

export function SkillList({term}: { term: string }) {
  const daily = useConfigRead<Daily>("/daily", true);
  const checks = useConfigRead<SkillRow[]>("/skills", true);
  const failed = daily.error && checks.error ? "技能" : daily.error ? "日常协助技能" : "监控核验技能";
  const [selected, select] = useState<{group:string; id:string}>();
  const groups = [
    { title:"日常协助", rows:daily.data?.items, note:daily.data?.note, error:daily.error },
    { title:"监控核验", rows:checks.data, note:"", error:checks.error },
  ];
  const skill = groups.find(group=>group.title===selected?.group)?.rows?.find(row=>row.id===selected?.id);
  const state = {ready:"可用", blocked:"不可用", unknown:"依赖待确认"};
  const matches = (row: SkillRow) => [row.name,row.description,row.origin,row.reason,state[row.state],...row.requirements]
    .join(" ").toLowerCase().includes(term);
  const description = (row: SkillRow) => {
    // Some installed skills expose only a YAML multiline marker as their description.
    const text = row.description.trim();
    return text === ">" || text === "|" ? "" : text;
  };
  const filtered = groups.map(group => ({
    ...group, results: group.error || group.note ? [] : group.rows?.filter(matches),
  }));
  const items = filtered.flatMap(g=>g.results ?? []);
  return <div className="bc-body bh skill-directory">
    {(daily.error || checks.error) && <ReadError message={`未能读取${failed}。${daily.error || checks.error}`} retry={()=>{
      if (daily.error) daily.refresh();
      if (checks.error) checks.refresh();
    }}/>}
    <ToolRecords key={term} items={items}>{page=>filtered.map(({title,results,note,error})=>{
      const visible = results?.filter(item=>page.includes(item));
      if (error) return null;
      if (!note && results && !visible?.length && (term || results.length)) return null;
      const firstState = results?.[0]?.state;
      const common = results && results.length > 1 && results.every(item=>item.state===firstState)
        ? firstState : undefined;
      return <section className="tool-section" key={title}>
        <h3>{title}{common && <span className="tool-state" data-state={common}>{results?.length} 项 · {state[common]}</span>}</h3>
        {note ? <p>{note}</p> : !visible ? <small role="status">正在读取…</small> : visible.length ?
          <div className="mine-rows">{visible.map(item=>
            <button key={item.id} type="button" className="tool-open" aria-haspopup="dialog"
              aria-label={item.name+"，"+state[item.state]} onClick={()=>select({group:title,id:item.id})}>
              <span className="tool-copy"><strong>{item.name}</strong>
                {description(item) && <small>{description(item)}</small>}
              </span>
              {!common && <span className="tool-state" data-state={item.state}>{state[item.state]}</span>}
              {icon("right")}
            </button>)}</div> : <small>暂无插件</small>}
      </section>;
    })}</ToolRecords>
    {term && !items.length && filtered.every(g=>g.results) && !(daily.error && checks.error)
      && <p role="status">没有匹配的插件。</p>}
    {skill && <SettingDialog title={skill.name} close={()=>select(undefined)}>
      {description(skill) && <p className="tool-description">{description(skill)}</p>}
      <dl className="tool-facts">
        <dt>状态</dt><dd>{skill.reason}</dd>
        <dt>来源</dt><dd>{skill.origin}</dd>
        {skill.version != null && <><dt>版本</dt><dd>v{skill.version}</dd></>}
        {!!skill.requirements.length && <><dt>所需工具</dt><dd>{skill.requirements.join("、")}</dd></>}
      </dl>
      <p className="mine-note">技能本身不会授予工具权限。{selected?.group==="监控核验" && "已有监控沿用原版本。"}</p>
    </SettingDialog>}
  </div>;
}

export function BotConfigPanel({
  name, active, styleDraft, children, subBots, openSubBots, openMemory,
}: {
  styleDraft: { current: StyleDraft | undefined };
  name: string;
  active: boolean;
  children: (personal: boolean) => ReactNode;
  subBots: ReactNode;
  openSubBots: () => void;
  openMemory: () => void;
}) {
  const config = useConfigRead<BotConfig>("", active);
  const state = config.data;
  const o = state?.options;
  const [input, setInput] = useState(styleDraft.current);
  function setDraft(key: DocumentKey, value?: string) {
    const next = {...styleDraft.current};
    if (value === undefined) delete next[key];
    else next[key] = {value, original: next[key]?.original ?? o?.[key] ?? ""};
    styleDraft.current = next;
    setInput(next);
  }
  const {busy,notice,save} = useBotChanges(config,setDraft);
  function documentEditor(key: DocumentKey) {
    if (!o) return null;
    const identity = key === "identity";
    const title = identity ? "身份" : "人设";
    const field = identity ? "身份" : "风格";
    const saved = o[key] ?? "";
    const draft = input?.[key];
    const text = draft?.value ?? saved;
    const stale = !!draft && draft.original !== saved;
    return <BotSetting active={active} title={title} feedback={notice(key)} trigger={<>
      {label(identity ? "smile" : "heart", title, saved ? "已自定义 · 查看或修改" : identity ? "角色与职责" : "语气与回答方式")}
      {icon("right")}
    </>}>
      <div className="bc-body">
        <label>
          {identity ? name + " 是谁" : "希望 " + name + " 怎样协助你"}
          <textarea rows={6} maxLength={300} disabled={busy} value={text}
            placeholder={identity ? "你是我的个人助理，负责跟进项目和整理日程。" : "先给结论，分清事实和推测。帮我做决定时，说明最重要的取舍。"}
            onChange={e=>setDraft(key,e.target.value)}/>
        </label>
        <div className="bc-doc-meta"><small>{identity && "IDENTITY.md · "}下一轮主会话生效，不改变权限、审批或告警。</small>
          <small>{text.length} / 300</small></div>
        {stale && <div role="status">
          {field}已在别处更改，你的输入仍保留。当前{field}为「{saved || "默认" + field}」。
          <button className="text-link" onClick={()=>setDraft(key)}>使用当前{field}</button>
        </div>}
        <div className="bc-actions">
          <button className="mb-primary" disabled={busy || text.trim() === saved}
            onClick={()=>save(key,{[key]:text.trim()})}>{stale ? "用我的输入覆盖" : "保存" + field}</button>
          {saved && !stale && <button className="text-link" disabled={busy} onClick={()=>save(key,{[key]:""})}>恢复默认</button>}
        </div>
      </div>
    </BotSetting>;
  }
  return (
    <div className="bot-config">
      {children(!!state?.personal)}
      {config.error ? (
        <ReadError message={`未能读取 Bot 设置。${config.error}`} retry={config.refresh} />
      ) : !o ? (
        <p role="status" className="bc-loading">正在读取 Bot 设置…</p>
      ) : (
        <div className="bc-pair">
          {documentEditor("identity")}
          {documentEditor("voice")}
          <button type="button" className="bc-row bc-memory" onClick={openMemory}>
            {label("memory","记忆","称呼、偏好和关注的事")}{icon("right")}
          </button>
        </div>
      )}
      {group("能力",
        <button type="button" className="bc-row" aria-haspopup="dialog" onClick={openSubBots}>
          {label("bots", "子 Bot", "查看分工、改进档案和可调用的接口")}
          {icon("right")}
        </button>)}
      {subBots}
    </div>
  );
}

function useBotChanges(config: ReturnType<typeof useConfigRead<BotConfig>>, clearDraft?: (key:DocumentKey) => void, refreshMemory?: () => void) {
  const state = config.data;
  const o = state?.options;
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
          clearDraft?.("voice");
        }
        if (p.identity !== undefined) {
          before.identity = o.identity;
          clearDraft?.("identity");
        }
        if (p.idleDays !== undefined) {
          before.idleDays = o.idleDays;
          window.dispatchEvent(new Event("monitor-idle-days"));
        }
        if (p.frequency !== undefined) before.frequency = o.frequency;
        if (p.upkeep !== undefined) before.upkeep = o.upkeep;
        const note =
          area === "identity" ? (c.identity ? "已保存身份，下一轮生效。" : "已恢复默认身份。") :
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
        refreshMemory?.();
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
  return {busy,saving,notice,save,last,change};
}

export function TaskPreference({area,active, refreshMemory}:{area:"idle"|"plan";active:boolean; refreshMemory?:()=>void}) {
  const config = useConfigRead<BotConfig>("",active);
  const o = config.data?.options;
  const state = config.data;
  const {busy,saving,notice,save,last,change} = useBotChanges(config,undefined,refreshMemory);
  if (config.error) return <ReadError message={config.error} retry={config.refresh}/>;
  if (!o) return <small role="status">正在读取…</small>;
  return <div className="bot-config bc-option">
    {area==="plan"?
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
          :
          group("任务列表",<BotSetting active={active} title="长期无活动" feedback={notice("idle")} trigger={<>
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
    )}
  </div>;
}
