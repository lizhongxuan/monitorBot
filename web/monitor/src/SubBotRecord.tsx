import { useEffect, useRef, useState, type ReactNode } from "react";
import { MonitorApiError } from "./api";
import { invalidateAsk, lessonMeta, lessonsFoot, lessonsHeader, subBotRecordApi, type SubBotRecordView } from "./subbot-record";
import "./subbot-record.css";

type RecordBot = { id: string; name: string; duty: string };

// Task details open a dialog. Settings already have one, so show the same content in place.
export function SubBotRecord({ bot, main, close, openSessions }: {
  bot: RecordBot | undefined; main: string; close: () => void; openSessions?: (name: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const panel = dialog.current;
    if (!panel) return;
    if (!bot) { panel.close(); return; }
    if (!panel.open) panel.showModal();
  }, [bot?.id]);
  const kind = bot?.name ?? "";
  return <dialog ref={dialog} className="mb-dialog up-dialog sbr-dialog" aria-label={"子 Bot · " + kind} onCancel={event => event.stopPropagation()} onClose={() => bot && close()}>
    <div className="mb-line mb-dialog-head">
      <h2>子 Bot · {kind}</h2>
      <button aria-label="关闭" onClick={close}>×</button>
    </div>
    {bot && <SubBotRecordBody key={bot.id} bot={bot} main={main}/>}
    {openSessions && <div className="up-actions">
      <button onClick={() => { close(); openSessions(kind); }}>看它的子会话</button>
      <button className="mb-primary" onClick={close}>完成</button>
    </div>}
  </dialog>;
}

export function SubBotRecordBody({bot, main, summary}: {bot: RecordBot; main: string; summary?: ReactNode}) {
  const body = useRef<HTMLDivElement>(null);
  const kind = bot.name;
  const [record, setRecord] = useState<SubBotRecordView>();
  const [error, setError] = useState("");
  const [asking, setAsking] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setError("");
    subBotRecordApi.get(bot.id, controller.signal).then(next => { if (!controller.signal.aborted) setRecord(next); })
      .catch(e => { if (!controller.signal.aborted) setError(e instanceof MonitorApiError && e.status < 500 ? e.message : "暂时读不到改进档案。"); });
    return () => controller.abort();
  }, [bot.id, revision]);
  // The confirm button gets the focus when the question opens, as in the draft (roleFocus).
  useEffect(() => { if (asking) body.current?.querySelector<HTMLButtonElement>(`[data-confirm="${asking}"]`)?.focus(); }, [asking]);
  async function invalidate(id: string) {
    setBusy(true); setStatus("");
    try {
      await subBotRecordApi.invalidate(id);
      setAsking(""); setStatus("已作废这条，以后交给它做事时不再带上。");
      setRevision(n => n + 1);
      body.current?.querySelector<HTMLElement>(".sbr-lessons h3")?.focus();
    } catch (e) { setStatus(e instanceof Error ? e.message : "没能作废，请再试一次。"); }
    finally { setBusy(false); }
  }
  return <div ref={body} className="up-body sbr-body">
      <div className="sbr-who">{summary ?? <small>由 {main} 管理</small>}{bot.duty && <p>{bot.duty}</p>}</div>
      {error && <p className="mb-error" role="alert">{error} <button className="text-link" onClick={() => setRevision(n => n + 1)}>重试</button></p>}
      {!record && !error && <p role="status">正在读取…</p>}
      {record &&
        <section className="sbr-section sbr-lessons" aria-labelledby="sbr-lessons">
          <div className="mb-line"><h3 id="sbr-lessons" tabIndex={-1}>{summary ? "检查要点" : "改进档案 ·「" + kind + "」这类活"}</h3>{(!summary || !!record.total) && <small>{lessonsHeader(record)}</small>}</div>
          {status && <p role="status" className="sbr-status">{status}</p>}
          {record.lessons.length ? <ul>{record.lessons.map(l => <li key={l.id} className="sbr-lesson" data-carried={l.carried}>
            <div className="sbr-lesson-text"><p>{l.lesson}</p><small>{lessonMeta(l)}</small>
              {asking === l.id && <div className="sbr-ask" role="group" aria-label="确认作废">
                <p>{invalidateAsk(kind)}</p>
                <div className="mb-line">
                  <button className="mb-primary" data-confirm={l.id} disabled={busy} onClick={() => void invalidate(l.id)}>{busy ? "正在作废…" : "确认作废"}</button>
                  <button disabled={busy} onClick={() => setAsking("")}>取消</button>
                </div>
              </div>}</div>
            {asking !== l.id && <button className="sbr-ghost" aria-label={"作废：" + l.lesson} onClick={() => { setStatus(""); setAsking(l.id); }}>作废</button>}
          </li>)}</ul> : <small>还没有需要改进的记录。验收发现问题时，{main} 会把检查要点记在这里。</small>}
          {(!summary || !!record.total || !!record.invalidated || !!record.retired) && <small>{lessonsFoot(record)}</small>}
        </section>
      }
    </div>;
}
