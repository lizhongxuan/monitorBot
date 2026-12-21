import { useEffect, useRef, useState } from "react";
import type { GrowthView } from "../../../server/monitor/growth-result.ts";
import { request } from "./api";
import "./growth.css";

const path = "/api/monitor/growth";
const date = (n: number, time = false) =>
  new Date(n).toLocaleDateString("zh-CN", {
    month: "numeric",
    day: "numeric",
    ...(time ? { hour: "2-digit", minute: "2-digit" } : {}),
  });
function period({ current, previous }: GrowthView) {
  if (!current) return null;
  if (!previous) return date(current) + " · 留作下次比较";
  const from = new Date(previous),
    to = new Date(current);
  const sameDay = from.toDateString() === to.toDateString();
  const end = sameDay ? to.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" }) : date(current);
  return date(previous, sameDay) + " → " + end + " · 同一组模拟任务";
}
function notice(v: GrowthView) {
  switch (v.status) {
    case "paused":
      return "自动评测已暂停";
    case "running":
      return v.current ? "正在评测，先显示上次结果" : "正在用模拟任务记录起点";
    case "budget":
      return "今日剩余额度不足，稍后自动检查";
    case "failed":
      return v.current ? "本次未完成，保留上次结果" : "本次未完成，下周自动重试";
    case "unavailable":
      return "评测环境暂不可用";
    case "waiting":
      return "即将自动评测";
    default:
      return v.next ? "下次评测 " + date(v.next) : "";
  }
}

export function Growth({ name }: { name: string }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [view, setView] = useState<GrowthView>();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const generation = useRef(0);
  useEffect(() => {
    if (busy) return;
    const signal = new AbortController();
    const read = async () => {
      if (document.hidden) return;
      const id = ++generation.current;
      try {
        const v = await request<GrowthView>(path, { signal: signal.signal, timeoutMs: 8000 });
        if (id === generation.current && !signal.signal.aborted) {
          setView(v);
          setError("");
        }
      } catch {
        if (id === generation.current && !signal.signal.aborted) setError("暂时读不到评测结果，稍后自动重试。");
      }
    };
    void read();
    const timer = setInterval(read, 60_000);
    document.addEventListener("visibilitychange", read);
    return () => {
      clearInterval(timer);
      signal.abort();
      document.removeEventListener("visibilitychange", read);
    };
  }, [busy]);
  const [saveError, setSaveError] = useState(false);
  const paused = view?.status === "paused";
  async function toggle() {
    if (busy) return;
    ++generation.current;
    setBusy(true);
    setSaveError(false);
    try {
      setView(
        await request<GrowthView>(path, { method: "POST", body: JSON.stringify({ enabled: paused }), timeoutMs: 8000 }),
      );
    } catch {
      setSaveError(true);
    } finally {
      setBusy(false);
    }
  }
  const subscribed = !!view && view.status !== "paused" && view.status !== "unavailable";
  const running = view?.status === "running";
  const hasLatest = view?.current !== null && view?.current !== undefined;
  if (!view || (!subscribed && !running && !hasLatest && !open)) return null;
  const title = error ? "评测暂不可用" : view.title;
  const label =
    error ? title : view.status === "failed" ? "本次未完成" : view.status === "running" ? "评测中" : title;
  return (
    <span className="growth">
      <button
        className="growth-open"
        aria-label={name + " 的成长，" + label}
        aria-haspopup="dialog"
        onClick={() => {
          setOpen(true);
          dialog.current?.showModal();
        }}
      >
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M12 21v-6C12 8 16 4 22 4c0 7-4 10-10 10M12 17C6 17 2 14 2 8c6 0 10 3 10 9Z" />
        </svg>
        <span>{label}</span>
      </button>
      <dialog
        ref={dialog}
        aria-labelledby="growth-title"
        className="growth-sheet"
        onClose={() => setOpen(false)}
        onClick={(event) => {
          if (event.target === dialog.current) dialog.current?.close();
        }}
      >
        <section>
          <div className="growth-top">
            <strong>{name} 的成长</strong>
            <button aria-label="关闭成长评测" onClick={() => dialog.current?.close()}>
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="m6 6 12 12M6 18 18 6" />
              </svg>
            </button>
          </div>
          <h2 id="growth-title">{title}</h2>
          {error ? (
            <p role="status">{error}</p>
          ) : (
            view && (
              <>
                {view.current && <p>{period(view)}</p>}
                {view.rows.length > 0 && (
                  <dl>
                    {view.rows.map((r) => (
                      <div key={r.label}>
                        <dt>{r.label}</dt>
                        <dd>
                          {r.before && (
                            <>
                              <span className="sr-only">上次</span>
                              {r.before} →{" "}
                            </>
                          )}
                          <strong>
                            <span className="sr-only">本次</span>
                            {r.after}
                          </strong>
                        </dd>
                      </div>
                    ))}
                  </dl>
                )}
                <footer>
                  <p role="status">
                    {notice(view)}
                    <br />
                    {paused ? "恢复后每周一次，使用模型额度" : "每周自动评测，使用模型额度"}
                  </p>
                  <button onClick={() => void toggle()} disabled={busy}>
                    {busy ? "正在保存" : paused ? "恢复评测" : "暂停评测"}
                  </button>
                </footer>
                {saveError && <p role="alert">未确认更改，请核对当前状态后重试。</p>}
              </>
            )
          )}
        </section>
      </dialog>
    </span>
  );
}
