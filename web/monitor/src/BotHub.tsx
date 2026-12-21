import { useEffect, useRef, useState } from "react";
import { mineHash } from "./my-settings-contract";
import { ToolRecords } from "./ToolDirectory";
import { SettingDialog } from "./SettingDialog";
import { request, MonitorApiError } from "./api";
import type {
  AppConnection,
  AppDirectory,
  Credential,
  CredentialEdit,
  Routine,
  RoutineEdit,
  Timing,
} from "./bot-hub-contract";
import "./bot-hub.css";

const path = "/api/monitor/bot-config/";
const when = (time: number) =>
  new Date(time).toLocaleString("zh-CN", {
    year: new Date(time).getFullYear() === new Date().getFullYear() ? undefined : "numeric",
    month: "numeric",
    day: "numeric",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
const message = (e: unknown) => (e instanceof Error ? e.message : "操作未完成。");
function usePanel<T>(area: "credentials" | "connectors" | "routines") {
  const [data, setData] = useState<T>();
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [loading, setLoading] = useState(true);
  const [load, setLoad] = useState({ quiet: false });
  const refresh = () => setLoad({ quiet: false });
  const sync = () => setLoad({ quiet: true });
  const pending = useRef(false);
  const retry = useRef<{ data: string; id: string } | undefined>(undefined);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError("");
    request<T>(path + area, { signal: controller.signal, timeoutMs: 25000 })
      .then((value) => {
        if (!controller.signal.aborted && !pending.current) setData(value);
      })
      .catch((e) => {
        if (!controller.signal.aborted && !pending.current) setError(message(e));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [area, load]);
  function clear() {
    setError("");
    setNote("");
  }
  async function save(
    body:
      | CredentialEdit
      | RoutineEdit
      | { action: "authorize"; direct: boolean; slug: string }
      | { action: "disconnect"; direct: boolean; slug: string; accountRef: string },
    done: (result: { url?: string }) => void,
    success: string,
  ) {
    if (pending.current) return;
    pending.current = true;
    clear();
    setSaving(true);
    try {
      const serialized = area === "routines" ? JSON.stringify(body) : "";
      const requestId = serialized && retry.current?.data === serialized ? retry.current.id : crypto.randomUUID();
      if (serialized) retry.current = { data: serialized, id: requestId };
      const result = await request<{ url?: string }>(path + area, {
        method: "POST",
        timeoutMs: body.action === "authorize" ? 45000 : 30000,
        body: JSON.stringify({ ...body, requestId }),
      });
      retry.current = undefined;
      done(result);
      setNote(success);
      if (body.action !== "authorize") refresh();
    } catch (e) {
      setError(
        e instanceof MonitorApiError && e.status < 500 && e.status !== 408
          ? message(e)
          : "未能确认操作结果，请刷新列表核对后再试。",
      );
    } finally {
      pending.current = false;
      setSaving(false);
    }
  }
  const busy = saving || (loading && !load.quiet);
  const feedback = (
    <>
      {note && (
        <div className="bh-note" role="status">
          {note}
        </div>
      )}
      {error ? (
        <div className="bc-error" role="alert">
          {error}
          <button type="button" className="text-link" onClick={refresh} disabled={busy}>
            刷新列表
          </button>
        </div>
      ) : (
        busy && <small role="status">{saving ? "正在处理…" : "正在读取…"}</small>
      )}
    </>
  );
  return { data, busy, feedback, save, refresh, clear, sync, canSync: !loading && !saving && !error };
}

const services: Record<string, string> = {
  gmail: "收发和查找邮件",
  googlecalendar: "查看日历、安排日程",
  googledrive: "查找和管理云端文件",
  googledocs: "阅读和编辑文档",
  googlesheets: "查看和编辑表格",
  github: "查看代码、议题和合并请求",
  slack: "查找频道和消息",
  notion: "查看页面和数据库",
  linear: "跟进项目进度",
  sentry: "查看错误和告警",
  dropbox: "查找和管理文件",
  figma: "查看设计稿和评论",
  jira: "跟进任务和问题",
  trello: "管理看板和卡片",
  outlook: "收发和查找邮件",
  todoist: "整理待办事项",
  discord: "查看频道和消息",
};
const appHint = (app: AppConnection) =>
  !app.direct && Object.hasOwn(services, app.slug) ? services[app.slug] : app.blurb;
const statuses = { connected: "管理", available: "连接", pending: "待授权", expired: "重新连接", unknown: "待核实" };
const appMarks: Record<string, [string, string]> = {
  notion: ["#727990", "M5 4h14v16H5zM9 16V8l6 8V8"],
  sentry: ["#9560ca", "M3 20h18L12 4l-2 4 6 12M6 14l3 6M7 12l5 8"],
  linear: ["#6358d8", "M4 12a8 8 0 1 0 16 0 8 8 0 1 0-16 0M5 9l10 10M9 5l10 10M4 14l6 6"],
  atlassian: ["#3686e2", "M3 19l5-9 5 9zM10 7l2-4 9 16h-5z"],
  slack: ["#9060c7", "M9 3v18M15 3v18M3 9h18M3 15h18"],
  github: ["#65718b", "m7 7-5 5 5 5m10-10 5 5-5 5M14 4l-4 16"],
  gmail: ["#d55548", "M3 5h18v14H3zM3 6l9 7 9-7"],
  googlecalendar: ["#3b82f6", "M4 5h16v16H4zM8 3v4m8-4v4M4 10h16M8 14h1m3 0h1m3 0h1M8 17h1m3 0h1"],
  googlesheets: ["#169b69", "M4 4h16v16H4zM4 9h16M4 14h16M10 9v11"],
  googledocs: ["#4285ed", "M5 3h10l4 4v14H5zM9 10h6m-6 4h6m-6 3h4"],
  googledrive: ["#cc8a0e", "M2 7V5h7l2 2h11v12H2zM2 10h20"],
};
function AppMark({ app }: { app: AppConnection }) {
  const mark = Object.hasOwn(appMarks, app.slug) ? appMarks[app.slug] : null;
  return (
    <span className="bh-initial" style={mark ? { color: mark[0] } : undefined} aria-hidden="true">
      {mark ? (
        <svg viewBox="0 0 24 24">
          <path d={mark[1]} />
        </svg>
      ) : (
        app.label.slice(0, 1)
      )}
    </span>
  );
}
export function ConnectionsPage(props: { openVault: () => void; term: string } | { name: string; back: () => void }) {
  return (
    <div className="bot-config bh-page">
      {"back" in props ? (
        <>
          <div className="bh-memory-head">
            <button type="button" className="text-link" onClick={props.back}>
              ‹ 连接器
            </button>
            <h2>安全凭证</h2>
          </div>
          <Credentials name={props.name} />
        </>
      ) : (
        <Connectors openVault={props.openVault} search={props.term} />
      )}
    </div>
  );
}

function Connectors({ openVault, search }: { openVault: () => void; search: string }) {
  const { data, busy, save, feedback, refresh, sync, canSync, clear } = usePanel<AppDirectory>("connectors");
  const [connected, setConnected] = useState(false);
  const [selected, pick] = useState("");
  const [link, setLink] = useState<{ slug: string; url: string; until: number }>();
  const [confirmation, confirm] = useState<AppConnection>();
  const apps = data?.apps ?? [];
  const count = apps.filter((a) => a.status === "connected").length;
  const rows = apps.filter(
    (a) =>
      connected === (a.status === "connected") &&
      [a.label, a.slug, appHint(a), a.blurb].join(" ").toLowerCase().includes(search),
  );
  const current = apps.find((a) => a.slug === selected);
  // The callback can complete while the user is deciding whether to cancel authorization.
  const confirming = !!current?.accountRef && current.accountRef === confirmation?.accountRef
    && current.slug === confirmation.slug && current.status === confirmation.status && current.direct === confirmation.direct;
  const completed = !!link && apps.some((a) => a.slug === link.slug && a.status === "connected");
  const authorizing = (a: AppConnection) => a.slug===link?.slug && !completed;
  const canConnect = (a: AppConnection) => (a.status==="available" || a.status==="expired") && !authorizing(a);
  function reset(slug = "") {
    pick(slug);
    confirm(undefined);
    clear();
  }
  useEffect(() => {
    if (!canSync) return;
    const returned = () => {
      if (!document.hidden) sync();
    };
    // A callback may land in another window without a visibility change.
    const timer = link && !completed && Date.now() < link.until ? window.setTimeout(returned, 4000) : undefined;
    document.addEventListener("visibilitychange", returned);
    window.addEventListener("focus", returned);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", returned);
      window.removeEventListener("focus", returned);
    };
  }, [canSync, link, completed, data]);
  function authorize(app: AppConnection) {
    reset(app.slug);
    setLink(undefined);
    const tab = window.open("about:blank", "_blank");
    if (tab) {
      tab.opener = null;
      const doc = tab.document;
      doc.title = "连接 " + app.label;
      doc.documentElement.style.colorScheme = "light dark";
      doc.body.style.cssText = "min-height:90vh;display:grid;place-items:center;font:16px system-ui";
      doc.body.textContent = "正在打开 " + app.label + " 的授权页…";
    }
    let opened = false;
    void save(
      { action: "authorize", slug: app.slug, direct: !!app.direct },
      (response) => {
        if (!response.url) return;
        setLink({ slug: app.slug, url: response.url, until: Date.now() + 300000 });
        if (tab && !tab.closed) {
          tab.location.replace(response.url);
          opened = true;
        }
        sync();
      },
      "",
    ).finally(() => {
      if (tab && !tab.closed && !opened) tab.close();
    });
  }
  function disconnect(app: AppConnection) {
    if (!app.accountRef || !confirming) return;
    const pending = app.status === "pending";
    void save(
      { action: "disconnect", slug: app.slug, accountRef: app.accountRef, direct: !!app.direct },
      () => {
        reset();
        if (link?.slug === app.slug) setLink(undefined);
      },
      pending ? "已取消授权。" : "已断开 " + app.label + "。",
    );
  }
  return (
    <div className="bc-body bh">
      <div className="bh-bar bh-filters">
        <div className="bc-choices" role="group" aria-label="连接状态">
          {[false, true].map((on) => (
            <button
              key={String(on)}
              aria-pressed={connected === on}
              disabled={busy}
              onClick={() => {
                setConnected(on);
                reset();
              }}
            >
              {on ? "已连接" + (data && !data.incomplete ? " " + count : "") : "可连接"}
            </button>
          ))}
        </div>
        <button className="text-link bh-vault" id="tool-vault" type="button" onClick={openVault}>
          <svg aria-hidden="true" viewBox="0 0 24 24">
            <path d="M6 10h12a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2ZM8 10V7a4 4 0 0 1 8 0v3m-4 5v2" />
          </svg>
          安全凭证
        </button>
        <button type="button" className="text-link" onClick={refresh} disabled={busy}>
          刷新
        </button>
      </div>
      {!current && feedback}
      {data && (
        <>
          {data.incomplete && <p>部分状态未能确认，请刷新后再核对。</p>}
          {completed && !connected && !current && (
            <p className="bh-note" role="status">
              {apps.find((a) => a.slug === link?.slug)?.label} 已连接。
            </p>
          )}
          <ToolRecords key={String(connected)+search} items={rows}>{page=>page.map(a=>
            <div className="bh-item connector-row" key={a.slug}>
              <button type="button" className="bh-line" aria-haspopup="dialog" aria-label={"查看 "+a.label}
                disabled={busy} onClick={()=>reset(a.slug)}>
                <AppMark app={a}/>
                <span className="bc-label"><strong>{a.label}</strong><small>{appHint(a)}</small></span>
                {!canConnect(a) && <span className="bh-action">{authorizing(a) ? "待授权" : statuses[a.status]} ›</span>}
              </button>
              {canConnect(a) && <button type="button" className="text-link" disabled={busy}
                aria-label={statuses[a.status]+" "+a.label} onClick={()=>authorize(a)}>{statuses[a.status]} ↗</button>}
            </div>
          )}</ToolRecords>
          {current && <SettingDialog title={current.label} close={()=>reset()} busy={busy}>
            <div className="connector-info">
              <p className="tool-description">{appHint(current)}</p>
              {feedback}
              {canConnect(current) ? <>
                <p>{current.direct ? "授权后，仅主 Bot 可以通过此连接查询内容。" : "授权范围以应用授权页为准，共享应用沿用本机权限。"}</p>
                <div className="bc-actions"><button type="button" disabled={busy}
                  onClick={()=>authorize(current)}>{statuses[current.status]} {current.label} ↗</button></div>
              </> : current.status==="pending" || authorizing(current) ? <>
                <p>请在 {current.label} 授权页确认账户和访问范围，完成后会自动更新。</p>
                {!confirming && <div className="bc-actions">
                  {link?.slug===current.slug && Date.now()<link.until ?
                    <a target="_blank" rel="noreferrer" className="text-link" href={link.url}>继续授权 ↗</a> :
                    <button disabled={busy} onClick={()=>authorize(current)}>重新授权 ↗</button>}
                  {current.accountRef && <button className="text-link" disabled={busy}
                    onClick={()=>confirm(current)}>取消授权</button>}
                </div>}
              </> : current.status==="connected" ? <>
                <p>已连接。{current.direct ? "断开后，主 Bot 将无法再通过此连接读取内容。" : "断开会影响本机使用该账户的任务。"}</p>
                {!confirming && (current.accountRef ?
                  <button disabled={busy} className="text-link bh-danger" onClick={()=>confirm(current)}>断开连接</button>
                  : !current.direct && <a className="text-link" target="_blank" rel="noreferrer" href={data.manage}>管理本机连接 ↗</a>)}
              </> : <p>暂时无法核对，请刷新连接状态。</p>}
              {confirming && <div className="bc-actions">
                <button disabled={busy} className="bh-danger" onClick={()=>disconnect(current)}>
                  {current.status==="pending" ? "确认取消授权" : "确认断开"}
                </button>
                <button disabled={busy} onClick={()=>confirm(undefined)}>保留</button>
              </div>}
            </div>
          </SettingDialog>}
          {!rows.length && (
            <p>
              {search
                ? "没有匹配的应用。"
                : data.incomplete
                  ? "暂时无法核对其余应用。"
                  : connected
                    ? "还没有连接应用。"
                    : "没有其他可连接的应用。"}
            </p>
          )}
        </>
      )}
    </div>
  );
}

export function Credentials({ name }: { name: string }) {
  const { data, busy, feedback, save, clear } = usePanel<{ items: Credential[] }>("credentials");
  const [editing, setEditing] = useState<"new" | Credential>();
  const [kind, setKind] = useState<Credential["kind"]>("login");
  const [remove, setRemove] = useState(false);
  const current = editing === "new" ? undefined : editing;
  const login = kind === "login";
  const noun = login ? "密码" : "密钥";
  function open(item?: "new" | Credential) {
    clear();
    setEditing(item);
    setRemove(false);
    setKind(item && item !== "new" ? item.kind : "login");
  }
  return (
    <div className="bc-body bh">
      {editing ? (
        <>
          <button type="button" className="text-link" disabled={busy} onClick={() => open()}>
            ‹ 返回凭证列表
          </button>
          {current ? (
            <div>
              <strong>{current.name}</strong> {current.account}
            </div>
          ) : (
            <div className="bc-choices" role="group" aria-label="凭证类型">
              <button aria-pressed={login} disabled={busy} onClick={() => setKind("login")}>
                网站登录
              </button>
              <button aria-pressed={!login} disabled={busy} onClick={() => setKind("secret")}>
                密钥
              </button>
            </div>
          )}
          {remove && current ? (
            <div className="bh-inset">
              <p>删除后，依赖这项凭证的任务可能无法继续。网站上的账户和授权会保留。</p>
              <div className="bc-actions">
                <button
                  className="bh-danger"
                  disabled={busy}
                  onClick={() => void save({ action: "remove", id: current.id, kind }, () => open(), "已删除凭证。")}
                >
                  确认删除
                </button>
                <button disabled={busy} onClick={() => setRemove(false)}>
                  取消
                </button>
              </div>
            </div>
          ) : (
            <form
              className="bh-form"
              key={kind}
              autoComplete="off"
              onSubmit={(e) => {
                e.preventDefault();
                const form = new FormData(e.currentTarget);
                const value = String(form.get("value"));
                const title = String(form.get("title") ?? "").trim();
                const edit: CredentialEdit = current
                  ? { action: "replace", id: current.id, kind, value }
                  : login
                    ? {
                        action: "create",
                        kind: "login",
                        name: title,
                        username: String(form.get("username")).trim(),
                        value,
                      }
                    : { action: "create", kind: "secret", name: title, value };
                void save(edit, () => open(), current ? "已更换" + noun + "。" : "已保存凭证。");
              }}
            >
              {!current && (
                <label>
                  {login ? "登录域名" : "密钥名称"}
                  <input
                    required
                    name="title"
                    autoCapitalize="none"
                    spellCheck={false}
                    placeholder={login ? "github.com" : "例如，报表服务"}
                    maxLength={login ? 253 : 80}
                    disabled={busy}
                  />
                </label>
              )}
              {!current && login && (
                <label>
                  用户名
                  <input
                    required
                    name="username"
                    autoCapitalize="none"
                    spellCheck={false}
                    maxLength={254}
                    disabled={busy}
                  />
                </label>
              )}
              <label>
                {current ? "新" : ""}
                {noun}
                <input
                  required
                  name="value"
                  type="password"
                  autoComplete="new-password"
                  maxLength={4096}
                  disabled={busy}
                  placeholder={current ? "输入新" + noun : ""}
                />
              </label>
              <small>
                仅供主 Bot {name} 使用。{login && !current ? "只允许填写到指定域名。" : ""}
                保存在本机凭证库，保存后无法查看原值。
              </small>
              <div className="bc-actions">
                <button className="mb-primary" disabled={busy}>
                  {current ? "更换" + noun : "保存并授权"}
                </button>
                {current && (
                  <button
                    className="text-link bh-danger"
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      clear();
                      setRemove(true);
                    }}
                  >
                    删除凭证
                  </button>
                )}
              </div>
            </form>
          )}
        </>
      ) : (
        data && (
          <>
            <div className="bh-bar">
              <small>仅显示主 Bot 专用的登录信息和密钥。</small>
              <button className="mb-primary" disabled={busy} onClick={() => open("new")}>
                添加凭证
              </button>
            </div>
            {!data.items.length && <p>还没有专用凭证。需要登录或使用密钥时再添加。</p>}
            {data.items.map((item) => (
              <div className="bh-item" key={item.kind + item.id}>
                <button className="bh-line" disabled={busy} onClick={() => open(item)}>
                  <span className="bc-label">
                    <strong>{item.name}</strong>
                    <small>
                      {item.account || "密钥"}
                      {item.used ? " · 上次使用 " + when(item.used) : ""}
                    </small>
                  </span>
                  <span className="bh-action">管理</span>
                </button>
              </div>
            ))}
          </>
        )
      )}
      {feedback}
    </div>
  );
}

const days = [1, 2, 3, 4, 5, 6, 0];
const weekday = (day: number) => "日一二三四五六"[day];
export function frequency(item: Pick<Routine,"schedule"|"frequency">) {
  const s = item.schedule;
  if (!s) return item.frequency;
  if (s.type === "once") return "仅一次 · " + when(s.at);
  const selected = days.filter((d) => s.weekdays.includes(d));
  const cadence =
    selected.length === 7
      ? "每天"
      : selected.join("") === "12345"
        ? "周一至周五"
        : "每周" + selected.map(weekday).join("、");
  return cadence + " " + s.time;
}
function dateInput(time: number) {
  const date = new Date(time);
  return new Date(time - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}
function RoutineForm({
  original,
  busy,
  cancel,
  submit,
}: {
  original: Routine | undefined;
  busy: boolean;
  cancel: () => void;
  submit: (edit: RoutineEdit) => void;
}) {
  const initial = original?.schedule;
  const [period, setPeriod] = useState(
    initial?.type === "once" ? "once" : initial?.weekdays.length === 7 || !initial ? "daily" : "weekly",
  );
  const [chosen, setChosen] = useState(
    initial?.type === "daily" && initial.weekdays.length < 7 ? initial.weekdays : days.slice(0, 5),
  );
  const [time, setTime] = useState(initial?.type === "daily" ? initial.time : "09:00");
  const [date, setDate] = useState(() => dateInput(initial?.type === "once" ? initial.at : Date.now() + 3600000));
  const [title, setTitle] = useState(original?.name ?? "");
  const [prompt, setPrompt] = useState(original?.prompt ?? "");
  const schedule: Timing =
    period === "once"
      ? { type: "once", at: new Date(date).getTime() }
      : { type: "daily", time, weekdays: period === "daily" ? days : chosen };
  const valid = schedule.type === "once" ? schedule.at > Date.now() : !!schedule.time && !!schedule.weekdays.length;
  return (
    <form
      className="bh-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (!valid || busy) return;
        const fields = {
          name: title.trim() || prompt.trim().split("\n")[0]!.slice(0, 48),
          prompt: prompt.trim(),
          schedule,
        };
        submit(
          original
            ? { action: "edit", id: original.id, revision: original.revision, ...fields }
            : { action: "create", ...fields },
        );
      }}
    >
      <label>
        要做什么
        <textarea
          required
          maxLength={4000}
          placeholder="例如，给我一道英语口语练习题"
          disabled={busy}
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
        />
      </label>
      <div className="bc-choices" role="group" aria-label="执行频率">
        {Object.entries({ once: "仅一次", daily: "每天", weekly: "每周" }).map(([id, text]) => (
          <button type="button" key={id} disabled={busy} aria-pressed={period === id} onClick={() => setPeriod(id)}>
            {text}
          </button>
        ))}
      </div>
      {period === "weekly" && (
        <div className="bc-choices bh-days" role="group" aria-label="选择星期">
          {days.map((day) => (
            <button
              type="button"
              key={day}
              aria-label={"周" + weekday(day)}
              disabled={busy}
              aria-pressed={chosen.includes(day)}
              onClick={() => setChosen(chosen.includes(day) ? chosen.filter((d) => d !== day) : [...chosen, day])}
            >
              {weekday(day)}
            </button>
          ))}
        </div>
      )}
      {period === "once" ? (
        <label>
          执行日期和时间
          <input
            type="datetime-local"
            required
            disabled={busy}
            value={date}
            onChange={(e) => setDate(e.target.value)}
          />
        </label>
      ) : (
        <label>
          执行时间
          <input type="time" required disabled={busy} value={time} onChange={(e) => setTime(e.target.value)} />
        </label>
      )}
      {!valid && (
        <small role="status">
          {period === "weekly" && !chosen.length ? "请至少选一天。" : "请选择有效的未来时间。"}
        </small>
      )}
      <label>
        任务名称（选填）
        <input
          type="text"
          disabled={busy}
          maxLength={80}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder={prompt.trim().slice(0, 48) || "默认使用任务内容"}
        />
      </label>
      <small>
        按这台电脑的时间执行，关机时无法运行。
        {!original || original.limited ? "可生成内容，无法操作电脑或发送消息。" : "沿用原任务的执行权限。"}
        {original && !original.enabled && "保存后仍会暂停。"}
      </small>
      <div className="bc-actions">
        <button className="mb-primary" disabled={busy || !valid || !prompt.trim()}>
          {original ? "保存修改" : "创建定时任务"}
        </button>
        <button type="button" onClick={cancel} disabled={busy}>
          取消
        </button>
      </div>
    </form>
  );
}

export function Routines({ active, target }: { active: boolean; target:string|undefined }) {
  const { data, feedback, save, busy, clear, refresh, sync, canSync } = usePanel<{ items: Routine[]; briefs?: {id:string; title:string; at:string; paused:boolean}[] }>("routines");
  const [selected, choose] = useState(target);
  const [form, edit] = useState<Routine | "new">();
  useEffect(()=>{
    if (active && !form && !busy) {
      choose(target);
      remove(false);
    }
  },[active,target]);
  const [removing, remove] = useState(false);
  const item = data?.items.find((i) => i.id === selected);
  const wasActive = useRef(active);
  useEffect(() => {
    // Keep an unfinished draft when checking other settings. Never resume a destructive confirmation.
    if (!active) remove(false);
    else if (!wasActive.current && !form && !busy) sync();
    wasActive.current = active;
  }, [active, form, busy]);
  useEffect(() => {
    if (!active || form || removing || !data || !canSync) return;
    const watch = item ? [item] : data.items;
    const running = watch.some((r) => ["执行中", "已派发"].includes(r.runs[0]?.state ?? ""));
    const next = Math.min(...watch.map((r) => r.next ?? Infinity));
    if (!running && next === Infinity) return;
    const update = () => {
      if (!document.hidden) sync();
    };
    const timer = window.setTimeout(
      update,
      running ? 5000 : Math.min(2147483647, Math.max(5000, next - Date.now() + 1200)),
    );
    document.addEventListener("visibilitychange", update);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", update);
    };
  }, [active, data, item, form, removing, canSync]);
  function show(id?: string) {
    if (target && target!==id && location.hash===mineHash("routines",target)) {
      history.replaceState(null,"",mineHash("routines"));
    }
    choose(id);
    edit(undefined);
    remove(false);
    clear();
  }
  function commit(change: RoutineEdit) {
    const note = {
      create: "已创建定时任务。",
      edit: "已保存修改。",
      remove: "已删除定时任务。",
      pause: "已暂停后续执行。",
      resume: "已恢复执行。",
    };
    void save(
      change,
      () => show(change.action === "create" || change.action === "remove" ? undefined : change.id),
      note[change.action],
    );
  }
  const status = (r: Routine) =>
    r.held
      ? "服务已暂停计划"
      : r.schedule?.type === "once" && r.schedule.at < Date.now() && !r.next
        ? (r.runs[0]?.state ?? "已到期")
        : !r.enabled
          ? "已暂停"
          : r.next
            ? "下次 · " + when(r.next)
            : "下次时间待确认";
  return (
    <div className="bc-body bh">
      {form ? (
        <>
          <h2>{form === "new" ? "新建定时任务" : "编辑定时任务"}</h2>
          <RoutineForm
            original={form === "new" ? undefined : form}
            busy={busy}
            cancel={() => show(item?.id)}
            submit={commit}
          />
        </>
      ) : item ? (
        <>
          <button className="text-link" disabled={busy} onClick={() => show()}>
            ‹ 全部定时任务
          </button>
          <div className="bh-task">
            <h2>{item.name}</h2>
            <small>
              {item.schedule?.type === "once" && item.next ? "仅一次" : frequency(item)} · {status(item)}
            </small>
          </div>
          {item.name !== item.prompt && <p className="bh-text">{item.prompt}</p>}
          {removing ? (
            <div className="bh-inset">
              <p>删除「{item.name}」后将不再执行，列表中也不再显示运行记录。已经开始的执行不会中断。</p>
              <div className="bc-actions">
                <button
                  className="bh-danger"
                  disabled={busy}
                  onClick={() => commit({ action: "remove", id: item.id, revision: item.revision })}
                >
                  确认删除
                </button>
                <button disabled={busy} onClick={() => remove(false)}>
                  取消
                </button>
              </div>
            </div>
          ) : (
            <div className="bc-actions">
              {item.schedule && !item.held && (
                <button
                  disabled={busy}
                  onClick={() => {
                    clear();
                    edit(item);
                  }}
                >
                  编辑任务
                </button>
              )}
              {!item.held && !(item.schedule?.type === "once" && item.schedule.at <= Date.now()) && (
                <button
                  disabled={busy}
                  onClick={() =>
                    commit({ action: item.enabled ? "pause" : "resume", id: item.id, revision: item.revision })
                  }
                >
                  {item.enabled ? "暂停" : "恢复执行"}
                </button>
              )}
              <button
                className="text-link bh-danger"
                disabled={busy}
                onClick={() => {
                  clear();
                  remove(true);
                }}
              >
                删除任务
              </button>
            </div>
          )}
          {!item.schedule && <small>此计划带有特殊设置，请在原应用中编辑。</small>}
          <div className="bh-bar">
            <strong>运行记录{item.runs.length === 20 ? " · 最近 20 次" : ""}</strong>
            <button className="text-link" disabled={busy} onClick={refresh}>
              刷新
            </button>
          </div>
          {!item.runs.length && <small>暂无运行记录。</small>}
          {item.runs.map((r, i) => (
            <details key={r.time + "-" + i} className="bh-run" open={i === 0}>
              <summary>
                {when(r.time)} · {r.state}
              </summary>
              <p className="bh-text">{r.result || "暂无结果。"}</p>
            </details>
          ))}
        </>
      ) : (
        data && (
          <>
            <div className="bh-bar">
              <h2>定时任务</h2>
              <button
                className="mb-primary"
                disabled={busy}
                onClick={() => {
                  clear();
                  edit("new");
                }}
              >
                新建任务
              </button>
            </div>
            {data.briefs?.map((b) => (
              <div className="bh-item" key={b.id}>
                <a className="bh-line" href={"#monitors/rules/" + b.id}>
                  <span className="bc-label">
                    <strong>{b.title}</strong>
                    <small>每天 {b.at}（北京时间） · {b.paused ? "已暂停" : "发回原对话"}</small>
                  </span>
                  <span className="bh-action">查看监控</span>
                </a>
              </div>
            ))}
            {!data.items.length && !data.briefs?.length && (
              <div className="bh-empty">
                <strong>还没有定时任务</strong>
                <p>比如每天早上 8 点出一道练习题。到点自动执行，结果保留在这里。</p>
              </div>
            )}
            {data.items.map((r) => (
              <div className="bh-item" key={r.id}>
                <button className="bh-line" disabled={busy} onClick={() => show(r.id)}>
                  <span className="bc-label">
                    <strong>{r.name}</strong>

                    <small>
                      {r.schedule?.type === "once" && r.next ? "仅一次" : frequency(r)} · {r.enabled && !r.held && r.lastIssue && r.next ? r.lastIssue+" · " : ""}{status(r)}
                    </small>
                  </span>
                  <span className="bh-action">查看</span>
                </button>
              </div>
            ))}
          </>
        )
      )}
      {feedback}
    </div>
  );
}
