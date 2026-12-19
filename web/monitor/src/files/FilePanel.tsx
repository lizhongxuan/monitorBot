import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { request } from "../api";
import { prepareAttachment } from "../composer-tools";
import type { ChatAttachment } from "../chat-contract";
import { displayName, type FileChange, type FilePage, type FileSelection, type FileVersion } from "../file-contract";
import { FilePreview } from "./FilePreview";
import "./file-panel.css";

const api = "/api/monitor/";
const fail = (err: unknown) => (err instanceof Error ? err.message : "读取失败，请重试。");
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
const views = { recent: "最近", starred: "收藏", archived: "已归档" };
export type Selection = FileSelection | File;
type Source = {
  chat: string | undefined;
  select: (s: Selection) => void;
};
type ListProps = Source & {
  name: string;
  query: string;
  refresh: string;
};
type ViewerProps = Source & {
  selection: Selection;
  close: () => void;
  changed: () => void;
  locate: (f: FileVersion, choice: boolean) => Promise<void>;
  attach: (f: ChatAttachment) => void;
  quote: (f: FileVersion) => void;
};
type VersionSet = { items: FileVersion[]; selected: string };
type Opened = { file: File; digest: string };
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
function Library({ name, chat, select, refresh, query: q, pick }: ListProps & { pick: () => void }) {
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
    <section className="fp-library">
      <div className="fp-line fp-filters">
        <select aria-label="文件视图" value={view} onChange={(e) => setView(e.target.value as keyof typeof views)}>
          {(Object.keys(views) as (keyof typeof views)[]).map((v) => (
            <option key={v} value={v}>
              {views[v]}
            </option>
          ))}
        </select>
        <select aria-label="文件来源" value={source} onChange={(e) => setSource(e.target.value)}>
          <option value="">全部来源</option>
          <option value="delivery">{name} 生成</option>
          <option value="mine">我添加的</option>
        </select>
        <button onClick={pick}>打开本机文件</button>
      </div>
      <div className="fp-list" ref={list}>
        {page?.items.map((f) => (
          <button className="fp-item" key={f.groupId} onClick={() => select({ id: f.id })}>
            <b className="fp-type" data-type={typeName(f.name)}>
              {typeName(f.name)}
            </b>
            <span>
              <strong>{displayName(f)}</strong>
              <small className="fp-meta">
                <span>{f.task ?? "我添加的"}</span> · {date(f.at)}
                {f.size !== undefined ? " · " + fileSize(f.size) : ""}
              </small>
              {stateText[f.state] && <small>{stateText[f.state]}</small>}
            </span>
            {f.starred && <i aria-label="已收藏">★</i>}
            {f.count > 1 && <small>{f.count} 版</small>}
          </button>
        ))}
        {error ? (
          <p role="alert">
            {error} <button onClick={() => (page?.next ? fetchPage(page) : again(retry + 1))}>重试</button>
          </p>
        ) : !page || loading ? (
          <p role="status">正在读取…</p>
        ) : page.next ? (
          <button onClick={() => fetchPage(page)}>加载更多</button>
        ) : (
          !page.items.length && (
            <p>
              {q || source
                ? "没有匹配的文件"
                : view === "recent"
                  ? "还没有文件。可以先打开本机文件，或等 " + name + " 交付结果。"
                  : "这里还没有文件。"}
            </p>
          )
        )}
      </div>
    </section>
  );
}

function Details({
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
            select(saved);
          }
        } else
          composer.current.attach({
            ...attachment,
            ...(f?.source === "mine" ? { savedId: f.id.slice(2) } : f ? { versionId: f.id } : {}),
          });
      }
    });
  }
  const ext = f?.name.match(/\.[^.]+$/)?.[0] ?? "";
  return (
    <section className="fp-detail" aria-busy={busy}>
      {!(local || f) && <div className="fp-loading-head">{controls}</div>}
      {(local || f) && (
        <div className="fp-info">
          <div className="fp-line">
            <b className="fp-type" data-type={typeName(f?.name ?? local!.name)}>
              {typeName(f?.name ?? local!.name)}
            </b>
            <div>
              <strong>{f ? displayName(f) : local?.name}</strong>
              {f?.task && <small title={f.task}>{f.task}</small>}
              <small>
                {f ? (f.task ? "" : "我添加的 · ") + date(f.at) : "仅本次查看 · 尚未保存"}
                {file ? " · " + fileSize(file.size) : ""}
              </small>
            </div>
            {f && (
              <button
                className="fp-star"
                disabled={busy}
                aria-pressed={f.starred}
                aria-label={f.starred ? "取消收藏" : "收藏文件"}
                onClick={() =>
                  modify(
                    { starred: !f.starred },
                    { label: f.starred ? "已取消收藏" : "已收藏", change: { starred: f.starred } }
                  )
                }
              >
                {f.starred ? "★" : "☆"}
              </button>
            )}
            {controls}
          </div>
          {f && (
            <>
              {(f.alias || f.basedOn) && (
                <small>
                  {[f.alias && "原名 " + f.name, f.basedOn && "基于第 " + f.basedOn + " 版"].filter(Boolean).join(" · ")}
                </small>
              )}
              <div className="fp-line fp-wrap">
                {f.version && f.count > 1 && (
                  <select aria-label="文件版本" value={f.id} onChange={(e) => select({ id: e.target.value })}>
                    {versions?.items.map((v, i) => (
                      <option key={v.id} value={v.id}>
                        第 {v.version} 版{i === 0 ? " · 最新" : ""}
                      </option>
                    ))}
                  </select>
                )}
                {f.messageId && <button onClick={() => perform(() => locate(f, false))}>查看原消息</button>}
                <button disabled={busy} onClick={() => edit(f.alias || f.name.slice(0, f.name.length - ext.length))}>
                  改显示名
                </button>
                <button
                  disabled={busy}
                  onClick={() =>
                    modify(
                      { archived: !f.archived },
                      { label: f.archived ? "已移回最近" : "已归档", change: { archived: f.archived } }
                    )
                  }
                >
                  {f.archived ? "移回最近" : "归档"}
                </button>
              </div>
              {alias !== undefined && (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    modify({ alias }, { label: "已更新显示名", change: { alias: f.alias } });
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") {
                      e.preventDefault();
                      e.stopPropagation();
                      edit(undefined);
                    }
                  }}
                >
                  <small>只改这里的显示名，清空可恢复原名</small>
                  <div className="fp-line">
                    <input
                      autoFocus
                      maxLength={60}
                      aria-label="显示名"
                      value={alias}
                      onChange={(e) => edit(e.target.value)}
                    />
                    {ext}
                    <button disabled={busy}>保存</button>
                    <button type="button" onClick={() => edit(undefined)}>
                      取消
                    </button>
                  </div>
                </form>
              )}
              {undo && (
                <small role="status">
                  {undo.label}{" "}
                  <button disabled={busy} onClick={() => modify(undo.change)}>
                    撤回
                  </button>
                </small>
              )}
              {stateText[f.state] && (
                <small>
                  {stateText[f.state]} {f.state === "missing" && <button onClick={pick}>重新选择</button>}
                  {f.state === "decide" && <button onClick={() => perform(() => locate(f, true))}>去决定用哪份</button>}
                </small>
              )}
            </>
          )}
        </div>
      )}
      {error && (
        <div role="alert">
          {error} {!local && <button onClick={() => again(retry + 1)}>重新打开</button>}
        </div>
      )}
      {file ? (
        <FilePreview key={f?.id ?? requestId} file={file} />
      ) : (
        !error && f?.state !== "missing" && <p role="status">正在打开…</p>
      )}
      {file && (
        <div className="fp-line fp-actions fp-wrap">
          {local ? (
            <button disabled={busy || !local.size} onClick={() => useFile("save")}>
              加入对话文件
            </button>
          ) : (
            <button
              aria-disabled={busy}
              onClick={() => {
                if (!busy) useFile("download");
              }}
            >
              下载原件
            </button>
          )}
          {f?.state !== "decide" && (
            <button
              className="fp-primary"
              disabled={busy || !file.size}
              onClick={() => useFile(f?.delivery ? "quote" : "attach")}
            >
              {f?.delivery ? "引用这一版" : "附加到输入框"}
            </button>
          )}
        </div>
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

export function FilePanel(props: ListProps) {
  const { picker, pick } = useLocalPicker(props.select);
  return (
    <div className="fp-body">
      {picker}
      <Library {...props} pick={pick} />
    </div>
  );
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
      aria-label="文件预览"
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
