import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { MonitorApiError, request } from "../api";
import { prepareAttachment } from "../composer-tools";
import type { ChatAttachment } from "../chat-contract";
import { displayName, type FileChange, type FilePage, type FileSelection, type FileVersion } from "../file-contract";
import { FilePreview } from "./FilePreview";
import "./file-panel.css";

const api = "/api/monitor/";
function fail(err: unknown) {
  if (err instanceof MonitorApiError && err.status === 404 && err.message === "未找到资源")
    return "本机文件服务尚未就绪，请重启 MonitorBot 后重试。";
  return err instanceof Error ? err.message : "读取失败，请重试。";
}

function Unavailable({ title, detail, retry, action }: {
  title: string; detail: string; retry: () => void; action: string;
}) {
  return (
    <div className="fp-unavailable" role="alert">
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zM14 2v6h6M12 11v4m0 3v.1" />
      </svg>
      <strong>{title}</strong>
      <span>{detail}</span>
      <button onClick={retry}>{action}</button>
    </div>
  );
}
const date = (s: string) =>
  new Date(s).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
export const fileSize = (n: number) =>
  n < 1024 ? n + " B" : n < 1048576 ? Math.ceil(n / 1024) + " KB" : (n / 1048576).toFixed(1) + " MB";
const typeName = (s: string) => s.match(/\.([a-z0-9]{1,6})$/i)?.[1]?.toUpperCase() ?? "文件";
const stateText = {
  ready: "",
  missing: "仅有记录",
  decide: "通过验收的那份 · 等你选择",
  passed: "通过验收的那份",
  current: "现在这份 · 未核对",
};
const views = {
  recent: { label: "最近", icon: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M12 6v6l4 2" },
  starred: { label: "收藏", icon: "M12 2l3 6.5 7 1-5 5 1.2 7L12 18l-6.2 3.5 1.2-7-5-5 7-1Z" },
  archived: { label: "已归档", icon: "M3 4h18v4H3zM5 8v12h14V8M10 12h4" },
};
// The label is immediately available, even when resolving the version fails.
// Only the identifiers returned by locateParams go to the server.
export type Selection = (FileSelection & { name: string }) | File;
type Source = {
  chat: string | undefined;
  select: (s: Selection) => void;
};
type ListProps = Source & {
  name: string;
  query: string;
  clearQuery: () => void;
  refresh: string;
};
type ViewerProps = Source & {
  name: string;
  selection: Selection;
  close: () => void;
  changed: () => void;
  locate: (f: FileVersion, choice: boolean) => Promise<void>;
  attach: (f: ChatAttachment) => void;
  quote: (f: FileVersion) => void;
};
type VersionSet = { items: FileVersion[]; selected: string };
type Opened = { file: File; digest: string };
function fileSource(f: FileVersion, name: string) {
  return f.task ?? (f.source === "mine" ? "我添加的" : name + " 生成");
}
function locateParams(selection: FileSelection) {
  if ("result" in selection) {
    const url = new URL(selection.result, location.href);
    return {
      task: url.pathname.split("/").at(-2) ?? "",
      version: url.searchParams.get("revision") ?? "",
      path: url.searchParams.get("path") ?? "",
    };
  }
  return "id" in selection ? { id: selection.id } : { deliveryId: selection.deliveryId, index: String(selection.index) };
}
async function read(f: FileVersion, chat: string | undefined, signal: AbortSignal): Promise<Opened> {
  const res = await fetch(api + "file-versions/" + f.id + "/content" + (chat ? "?chat=" + chat : ""), {
    signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
    cache: "no-store",
    credentials: "same-origin",
  });
  const digest = res.headers.get("X-File-Digest");
  if (!res.ok || !digest)
    throw Error(res.status === 404 ? "此版本已更改、移走或不可用，请从原消息核对。" : "读取失败，请重试。");
  return {
    file: new File([await res.blob()], f.name, { type: res.headers.get("X-File-Mime") ?? "application/octet-stream" }),
    digest,
  };
}
export function FilePanel({ name, chat, select, refresh, query: q, clearQuery }: ListProps) {
  const [view, setView] = useState<keyof typeof views>("recent"),
    [source, setSource] = useState("");
  const [page, setPage] = useState<FilePage>(),
    [error, setError] = useState(""),
    [loading, setLoading] = useState(false);
  const [retry, again] = useState(0);
  const controller = useRef<AbortController | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const params = new URLSearchParams({ view, q, ...(source ? { source } : {}), ...(chat ? { chat } : {}) }).toString();
  function fetchPage(previous?: FilePage) {
    controller.current?.abort();
    const { signal } = (controller.current = new AbortController());
    setError("");
    setLoading(true);
    void request<FilePage>(
      api + "files?" + params + (previous?.next ? "&before=" + encodeURIComponent(previous.next) : ""),
      { signal }
    )
      .then((result) => {
        if (!signal.aborted) setPage({ ...result, items: previous ? [...previous.items, ...result.items] : result.items });
      })
      .catch((e) => {
        if (!signal.aborted) setError(fail(e));
      })
      .finally(() => {
        if (!signal.aborted) setLoading(false);
      });
  }
  useEffect(() => {
    setPage(undefined);
    setError("");
    if (list.current) list.current.scrollTop = 0;
  }, [params]);
  useEffect(() => {
    const timer = window.setTimeout(() => fetchPage(), q ? 180 : 0);
    return () => {
      clearTimeout(timer);
      controller.current?.abort();
    };
  }, [params, refresh, retry]);
  return (
    <section className="fp-body fp-library">
      <div className="fp-filters">
        <label data-active={view !== "recent"}>
          <svg aria-hidden="true" viewBox="0 0 24 24"><path d={views[view].icon} /></svg>
          <select aria-label="文件视图" value={view} onChange={(e) => setView(e.target.value as keyof typeof views)}>
            {Object.entries(views).map(([value, item]) => (
              <option key={value} value={value}>{item.label}</option>
            ))}
          </select>
        </label>
        <label data-active={!!source}>
          <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M12 3l10 5-10 5L2 8zM2 12l10 5 10-5M2 16l10 5 10-5" /></svg>
          <select aria-label="文件来源" value={source} onChange={(e) => setSource(e.target.value)}>
            <option value="">全部来源</option>
            <option value="delivery">{name} 生成</option>
            <option value="mine">我添加的</option>
          </select>
        </label>
      </div>
      <div className="fp-list" ref={list}>
        {page?.items.map((f) => (
          <button className="fp-item" key={f.groupId} onClick={() => select({ id: f.id, name: displayName(f) })}>
            <b className="fp-type" data-type={typeName(f.name)}>
              {typeName(f.name)}
            </b>
            <span>
              <strong>{displayName(f)}</strong>
              <small className="fp-meta">
                <span>{fileSource(f, name)}</span> · {date(f.at)}
                {f.size !== undefined ? " · " + fileSize(f.size) : ""}
              </small>
              {stateText[f.state] && <small>{stateText[f.state]}</small>}
            </span>
            {f.starred && <i aria-label="已收藏">★</i>}
            {f.count > 1 && <small>{f.count} 版</small>}
          </button>
        ))}
        {error ? (
          <Unavailable title="暂时无法加载文件列表" detail={error} action="重试"
            retry={() => page?.next ? fetchPage(page) : again(retry + 1)} />
        ) : !page || loading ? (
          <p role="status">正在读取…</p>
        ) : page.next ? (
          <button onClick={() => fetchPage(page)}>加载更多</button>
        ) : (
          !page.items.length && (
            <p>
              <span>{q || source
                ? "没有匹配的文件"
                : view === "recent"
                  ? "这里会显示你添加的附件和收到的文件。"
                  : view === "starred" ? "还没有收藏的文件。" : "还没有归档的文件。"}</span>
              {(q || source || view!=="recent") && <button className="text-link" onClick={()=>{
                clearQuery();setSource("");setView("recent");
              }}>查看最近文件</button>}
            </p>
          )
        )}
      </div>
    </section>
  );
}

function Details({
  name,
  selection,
  chat,
  select,
  locate,
  quote,
  attach,
  pick,
  changed,
  controls,
}: ViewerProps & { pick: () => void; controls: ReactNode }) {
  const local = selection instanceof File ? selection : undefined;
  const [versions, setVersions] = useState<VersionSet>(),
    [opened, setOpened] = useState<Opened>();
  const [retry, again] = useState(0),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const [alias, edit] = useState<string>(),
    [undo, setUndo] = useState<{ label: string; change: FileChange }>();
  const manage = useRef<HTMLButtonElement>(null);
  const requestId = useMemo(() => crypto.randomUUID(), [local]);
  const lifetime = useRef(new AbortController());
  // The user can keep editing while the exact version is being rechecked.
  const composer = useRef({ attach, quote });
  useLayoutEffect(() => {
    composer.current = { attach, quote };
  }, [attach, quote]);
  const f = versions?.items.find((item) => item.id === versions.selected);
  const file = local ?? opened?.file;
  useLayoutEffect(() => {
    const { signal } = (lifetime.current = new AbortController());
    setBusy(false);
    edit(undefined);
    setUndo(undefined);
    setError("");
    if (!(selection instanceof File)) {
      setOpened(undefined);
      const params = new URLSearchParams({ ...locateParams(selection), ...(chat ? { chat } : {}) });
      void request<VersionSet>(api + "files/resolve/versions?" + params, { signal })
        .then(async (v) => {
          if (signal.aborted) return;
          setVersions(v);
          const current = v.items.find((item) => item.id === v.selected)!;
          if (current.state === "missing") return;
          const result = await read(current, chat, signal);
          if (!signal.aborted) setOpened(result);
        })
        .catch((e) => {
          if (!signal.aborted) setError(fail(e));
        });
    }
    return () => lifetime.current.abort();
  }, [selection, chat, retry]);
  function perform(work: (signal: AbortSignal) => Promise<void>) {
    const { signal } = lifetime.current;
    setBusy(true);
    setError("");
    void work(signal)
      .catch((e) => {
        if (!signal.aborted) setError(fail(e));
      })
      .finally(() => {
        if (!signal.aborted) setBusy(false);
      });
  }
  function modify(change: FileChange, reverse?: { label: string; change: FileChange }) {
    if (!f) return;
    perform(async (signal) => {
      const latest = await request<FileVersion>(api + "files/" + f.groupId, {
        method: "PATCH",
        signal,
        body: JSON.stringify({ change, chat, revision: f.revision, requestId: crypto.randomUUID() }),
      });
      if (signal.aborted) return;
      const { alias, starred, archived, revision } = latest;
      setVersions((v) => v && { ...v, items: v.items.map((item) => ({ ...item, alias, starred, archived, revision })) });
      edit(undefined);
      setUndo(reverse);
      changed();
    });
  }
  function useFile(action: "download" | "quote" | "attach" | "save") {
    perform(async (signal) => {
      let data = local;
      if (f && opened) {
        const latest = await read(f, chat, signal);
        if (latest.digest !== opened.digest) throw Error("这份文件已变化，请重新打开核对。");
        data = latest.file;
      }
      if (!data || signal.aborted) return;
      if (action === "download") {
        const a = document.createElement("a"),
          url = URL.createObjectURL(data);
        a.href = url;
        a.download = data.name;
        a.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 60000);
      } else if (action === "quote" && f) composer.current.quote(f);
      else {
        const attachment = await prepareAttachment(data);
        if (signal.aborted) return;
        if (action === "save") {
          const saved = await request<{ id: string }>(api + "files/import", {
            method: "POST",
            signal,
            body: JSON.stringify({ chat, requestId, file: attachment }),
          });
          if (!signal.aborted) {
            changed();
            select({ id: saved.id, name: data.name });
          }
        } else
          composer.current.attach({
            ...attachment,
            ...(f?.id.startsWith("a-") ? { savedId: f.id.slice(2) } : f ? { versionId: f.id } : {}),
          });
      }
    });
  }
  const ext = f?.name.match(/\.[^.]+$/)?.[0] ?? "";
  const title = f ? displayName(f) : selection.name;
  const meta = [
    local ? "仅本次查看 · 尚未保存" : f ? fileSource(f, name) : "文件预览",
    f && date(f.at),
    file && fileSize(file.size),
    f?.archived && "已归档",
    f?.basedOn && "基于第 " + f.basedOn + " 版",
    f?.alias && "原名 " + f.name,
  ].filter(Boolean).join(" · ");
  function cancelEdit() {
    edit(undefined);
    manage.current?.focus({ preventScroll: true });
  }
  return (
    <section className="fp-detail" aria-busy={busy || (!error && !file && f?.state !== "missing")}>
      <header className="fp-info fp-line">
        <b className="fp-type" data-type={typeName(title)} aria-hidden="true">{typeName(title)}</b>
        <div className="fp-heading">
          <h2 id="fp-title" title={title}>{title}</h2>
          <small title={meta}>{meta}</small>
        </div>
        {f && f.count > 1 && f.version && (
          <select aria-label="文件版本" value={f.id}
            onChange={e => select({ id: e.target.value, name: title })}>
            {versions?.items.map((v, i) => (
              <option key={v.id} value={v.id}>
                第 {v.version} 版{i === 0 ? " · 最新" : ""}
              </option>
            ))}
          </select>
        )}
        {f && (
          <div className="fp-controls">
            <button
              className="fp-star"
              disabled={busy}
              aria-pressed={f.starred}
              title={f.starred ? "取消收藏" : "收藏文件"}
              aria-label={f.starred ? "取消收藏" : "收藏文件"}
              onClick={() => modify(
                { starred: !f.starred },
                { label: f.starred ? "已取消收藏" : "已收藏", change: { starred: f.starred } }
              )}
            >
              <svg aria-hidden="true" viewBox="0 0 24 24">
                <path d="m12 2 3.1 6.35 7 1.04-5.06 4.91 1.2 6.99L12 18l-6.24 3.29 1.2-6.99L1.9 9.39l7-1.04Z" />
              </svg>
            </button>
            <button ref={manage} disabled={busy} aria-expanded={alias !== undefined}
              aria-label="整理文件" title="整理文件"
              onClick={() => alias === undefined ? edit(f.alias || f.name.slice(0, f.name.length - ext.length)) : cancelEdit()}>
              <svg aria-hidden="true" viewBox="0 0 24 24">
                <circle cx="4" cy="12" r="1.1"/><circle cx="12" cy="12" r="1.1"/><circle cx="20" cy="12" r="1.1"/>
              </svg>
            </button>
          </div>
        )}
        {controls}
      </header>
      {f && alias !== undefined && (
        <form className="fp-organize"
          onSubmit={e => {
            e.preventDefault();
            modify({ alias }, { label: "已更新显示名", change: { alias: f.alias } });
          }}
          onKeyDown={e => {
            if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              cancelEdit();
            }
          }}>
          <div className="fp-line fp-wrap">
            <label className="fp-line">
              显示名
              <input autoFocus maxLength={60} aria-label="显示名" value={alias} onChange={e => edit(e.target.value)} />
              {ext}
            </label>
            <button disabled={busy} className="fp-primary">保存</button>
            <button type="button" onClick={cancelEdit}>取消</button>
            <button type="button" disabled={busy} onClick={() => modify(
              { archived: !f.archived },
              { label: f.archived ? "已移回最近" : "已归档", change: { archived: f.archived } }
            )}>{f.archived ? "移回最近" : "归档"}</button>
          </div>
          <small>只改这里的显示名，清空可恢复原名</small>
        </form>
      )}
      {undo && <small className="fp-feedback" role="status">
        {undo.label} <button disabled={busy} onClick={() => modify(undo.change)}>撤回</button>
      </small>}
      {f && stateText[f.state] && f.state !== "missing" && (
        <small className="fp-feedback">
          {stateText[f.state]} {f.state === "decide" && <button onClick={() => perform(() => locate(f, true))}>去决定用哪份</button>}
        </small>
      )}
      {error && file && <div className="fp-feedback" role="alert">{error}</div>}
      {file ? (
        <FilePreview key={f?.id ?? requestId} file={file} />
      ) : error ? (
        <Unavailable title="暂时无法打开文件" detail={error} action="重新打开" retry={() => again(retry + 1)} />
      ) : f?.state === "missing" ? (
        <Unavailable title="没有找到文件内容" detail="这条消息只保留了文件名，可以重新选择本机原件。" action="重新选择" retry={pick} />
      ) : <p className="fp-opening" role="status">正在打开…</p>}
      {(file || f?.messageId) && (
        <footer className="fp-line fp-actions fp-wrap">
          {f?.messageId && <button className="fp-origin" onClick={() => perform(() => locate(f, false))}>查看原消息</button>}
          {file && (local ? (
            <button disabled={busy || !local.size} onClick={() => useFile("save")}>加入对话文件</button>
          ) : (
            <button aria-disabled={busy} onClick={() => { if (!busy) useFile("download"); }}>
              <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5" /></svg>
              下载原件
            </button>
          ))}
          {file && f?.state !== "decide" && (
            <button className="fp-primary" disabled={busy || !file.size}
              onClick={() => useFile(f?.delivery ? "quote" : "attach")}>
              {f?.delivery ? "引用这一版" : "附加到输入框"}
            </button>
          )}
        </footer>
      )}
    </section>
  );
}

function useLocalPicker(select: Source["select"]) {
  const input = useRef<HTMLInputElement>(null);
  const [problem, warn] = useState("");
  const picker = (
    <>
      <input
        type="file"
        hidden
        ref={input}
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (!file) return;
          if (file.size > 8 * 1024 * 1024) return warn("请选择不超过 8 MB 的文件。");
          warn("");
          select(file);
        }}
      />
      {problem && <div role="alert">{problem}</div>}
    </>
  );
  return { picker, pick: () => input.current?.click() };
}

// Open independently of the detail rail, including when it is collapsed.
// Keep the same dialog open while a different version is being resolved.
export function FileViewer(props: ViewerProps) {
  const { selection, select, close } = props;
  const panel = useRef<HTMLDialogElement>(null);
  const [full, expand] = useState(false);
  const { picker, pick } = useLocalPicker(select);
  useLayoutEffect(() => {
    const dialog = panel.current!;
    dialog.showModal();
    dialog.focus({ preventScroll: true });
    return () => dialog.close();
  }, []);
  const controls = (
    <div className="fp-controls">
      <button
        type="button"
        title={full ? "退出全屏" : "全屏查看"}
        aria-label={full ? "退出全屏" : "全屏查看"}
        onClick={() => expand((v) => !v)}
        className="fp-expand"
      >
        <svg aria-hidden="true" viewBox="0 0 24 24">
          <path d={full ? "M9 4v5H4 M20 9h-5V4 M15 20v-5h5 M4 15h5v5" : "M4 9V4h5 M15 4h5v5 M20 15v5h-5 M9 20H4v-5"} />
        </svg>
      </button>
      <button type="button" title="关闭预览" aria-label="关闭预览" onClick={close}>
        <svg aria-hidden="true" viewBox="0 0 24 24">
          <path d="M6 6l12 12M18 6L6 18" />
        </svg>
      </button>
    </div>
  );
  return (
    <dialog
      ref={panel}
      className={"fp-viewer" + (full ? " fp-full" : "")}
      aria-labelledby="fp-title"
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget && e.clientX >= e.currentTarget.getBoundingClientRect().right) close();
      }}
    >
      <div className="file-panel fp-body">
        {picker}
        <Details
          key={selection instanceof File ? selection.name + ":" + selection.lastModified : JSON.stringify(selection)}
          {...props}
          pick={pick}
          controls={controls}
        />
      </div>
    </dialog>
  );
}
