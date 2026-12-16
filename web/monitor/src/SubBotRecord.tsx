import { useEffect, useRef, useState } from "react";
import { MonitorApiError } from "./api";
import { invalidateAsk, lessonMeta, lessonsFoot, lessonsHeader, scorecardCells, scorecardNote, subBotRecordApi, type SubBotRecordView } from "./subbot-record";
import "./subbot-record.css";

/**
 * D6 + D7, the sub-Bot page of the design draft (roleBotPage): read-only, managed by the main Bot. The
 * scorecard and the lessons belong to the capability (定法 11), so every sub-Bot of that kind shares them.
 */
export function SubBotRecord({ bot, main, close, openSessions }: {
  bot: { id: string; name: string; duty: string } | undefined; main: string; close: () => void; openSessions: (name: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [record, setRecord] = useState<SubBotRecordView>();
  const [error, setError] = useState("");
  const [asking, setAsking] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const panel = dialog.current;
    if (!panel) return;
    if (!bot) { panel.close(); return; }
    if (!panel.open) panel.showModal();
  }, [bot?.id]);
  useEffect(() => {
    if (!bot) return;
    const controller = new AbortController();
    setError("");
    subBotRecordApi.get(bot.id, controller.signal).then(setRecord)
      .catch(e => { if (!controller.signal.aborted) setError(e instanceof MonitorApiError && e.status < 500 ? e.message : "暂时读不到档案和评价，稍后再打开。"); });
    return () => controller.abort();
  }, [bot?.id, revision]);
  useEffect(() => { setAsking(""); setStatus(""); setRecord(undefined); }, [bot?.id]);
  // The confirm button gets the focus when the question opens, as in the draft (roleFocus).
  useEffect(() => { if (asking) dialog.current?.querySelector<HTMLButtonElement>(`[data-confirm="${asking}"]`)?.focus(); }, [asking]);
  async function invalidate(id: string) {
    setBusy(true); setStatus("");
    try {
      await subBotRecordApi.invalidate(id);
      setAsking(""); setStatus("已作废这条，以后交给它做事时不再带上。");
      setRevision(n => n + 1);
      dialog.current?.querySelector<HTMLElement>(".sbr-lessons h3")?.focus();
    } catch (e) { setStatus(e instanceof Error ? e.message : "没能作废，请再试一次。"); }
    finally { setBusy(false); }
  }
  const kind = bot?.name ?? "";
  return <dialog ref={dialog} className="mb-dialog up-dialog sbr-dialog" aria-label={"子 Bot · " + kind} onCancel={close} onClose={() => bot && close()}>
    <div className="mb-line mb-dialog-head">
      <h2>子 Bot · {kind}</h2>
      <button aria-label="关闭" onClick={close}>×</button>
    </div>
    <div className="up-body sbr-body">
      <div className="sbr-who"><small>由 {main} 管理 · 只读</small>{bot?.duty && <p>{bot.duty}</p>}</div>
      {error && <p className="mb-error" role="alert">{error}</p>}
      {!record && !error && <p role="status">正在读取…</p>}
      {record && <>
        <section className="sbr-section" aria-labelledby="sbr-score">
          <h3 id="sbr-score">评价账 ·「{kind}」这类活</h3>
          <div className="sbr-stats">{scorecardCells(record.scorecard).map(([k, v]) => <div key={k}><b>{v}</b><small>{k}</small></div>)}</div>
          <small>{scorecardNote(record.scorecard, main)}</small>
        </section>
        <section className="sbr-section sbr-lessons" aria-labelledby="sbr-lessons">
          <div className="mb-line"><h3 id="sbr-lessons" tabIndex={-1}>改进档案 ·「{kind}」这类活</h3><small>{lessonsHeader(record)}</small></div>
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
          </li>)}</ul> : <small>还没有。验收没通过、要返工时，{main} 会记一条。</small>}
          <small>{lessonsFoot(record)}</small>
        </section>
      </>}
    </div>
    <div className="up-actions">
      <button onClick={() => { close(); openSessions(kind); }}>看它的子会话</button>
      <button className="mb-primary" onClick={close}>完成</button>
    </div>
  </dialog>;
}
