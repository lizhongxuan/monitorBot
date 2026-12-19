import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { MonitorApiError, request } from "./api";
import type { RevokeCardView, RevokeItemView } from "./revoke-contract";
import { pendingChanged } from "./pending-contract";

// D5 撤回卡 (design: roleRevokeCard). Single choice: arrow keys move the pick,
// only the picked row is a Tab stop, and focus stays on it after a redraw.
export const revokeApi = {
  list: (chatId: string) => request<{ items: RevokeCardView[] }>(`/api/monitor/chats/${encodeURIComponent(chatId)}/revoke-cards`),
  revoke: (cardId: string, key: string, confirm: boolean, answer?: string) => request<{ notice: string; revocationId: string }>(
    `/api/monitor/revoke-cards/${encodeURIComponent(cardId)}/revoke`, { method: "POST", body: JSON.stringify({ key, confirm, ...(answer ? { answer } : {}) }) }),
  decline: (cardId: string) => request<{ declined: true }>(`/api/monitor/revoke-cards/${encodeURIComponent(cardId)}/decline`, { method: "POST", body: "{}" }),
  restore: (revocationId: string, confirm: boolean) => request<{ notice: string }>(
    `/api/monitor/revocations/${encodeURIComponent(revocationId)}/restore`, { method: "POST", body: JSON.stringify({ confirm }) }),
};

const hm = (iso: string) => new Date(iso).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
const by = (item: RevokeItemView, name: string) => item.by === "you" ? "你改的" : `${name} 改的`;

function note(item: RevokeItemView) {
  if (item.revokedAt) return item.proxy ? "已改答案" : `已撤回（${hm(item.revokedAt)} 的卡里）`;
  if (item.gone) return item.proxy ? "答案已经改过了" : "后来又改过了";
  if (item.proxy) return "改答案，不影响告警";
  return item.effect ? "撤回会改告警结果" : "撤回后告警结果不变";
}

export function RevokeCard({ card, name, changed }: { card: RevokeCardView; name: string; changed: () => void }) {
  // Memory L0 review 7.7: a card opened by 「忘掉…」 that named nothing has no pick (-1); the owner picks, not the newest.
  const [pick, setPick] = useState(() => card.picked === null ? -1 : Math.max(0, card.items.findIndex(i => i.key === card.picked)));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [told, setTold] = useState("");
  // D3: a picked answer by moni is put right in place.
  const [answer, setAnswer] = useState("");
  const rows = useRef<(HTMLButtonElement | null)[]>([]);
  const moved = useRef(false);
  useEffect(() => { if (moved.current) rows.current[pick]?.focus(); moved.current = false; }, [pick]);

  if (card.status === "SUPERSEDED") return <section className="task-confirm ended revoke-card" aria-label="撤回卡，已作废">
    <header className="mb-line"><strong>撤回哪一次改动？</strong><small>这张已换成下面的新卡</small></header></section>;

  const open = card.status === "OPEN";
  const item = card.items[pick];
  const unavailable = !!item && (!!item.revokedAt || !!item.gone);
  const risky = open && !!item && !unavailable && !!item.effect;
  const run = async (work: () => Promise<{ notice?: string } | unknown>) => {
    if (busy) return; // a fast double click sends once
    setBusy(true); setError("");
    try {
      const result = await work() as { notice?: string } | undefined;
      if (result?.notice) setTold(result.notice);
      changed();
    } catch (e) {
      setError(e instanceof MonitorApiError || e instanceof Error ? e.message : "没有成功，请再试一次。");
      changed();
    } finally { setBusy(false); pendingChanged(); }
  };
  const keys = (event: KeyboardEvent) => {
    const step = event.key === "ArrowDown" || event.key === "ArrowRight" ? 1 : event.key === "ArrowUp" || event.key === "ArrowLeft" ? -1 : 0;
    if (!step || !open) return;
    event.preventDefault();
    moved.current = true;
    setPick(p => p < 0 ? (step > 0 ? 0 : card.items.length - 1) : (p + step + card.items.length) % card.items.length);
  };
  // With nothing picked, the first row is the Tab stop.
  const stop = pick < 0 ? 0 : pick;
  const done = card.items.find(i => i.key === card.picked);
  const restorable = card.status === "REVOKED" && card.revocation?.status === "REVOKED" ? card.revocation : null;

  return <section className={"task-confirm revoke-card" + (open ? "" : " ended") + (risky ? " critical" : "")} data-revoke={card.id}
    aria-label={(open ? (risky ? "审核 · " : "澄清 · ") : "已答 · ") + (risky ? "撤回会改告警结果" : "撤回哪一次改动？")}>
    <header className="mb-line"><strong>{risky ? "撤回会改告警结果" : "撤回哪一次改动？"}</strong>
      <small>{open ? (risky ? "审核" : "澄清") : "已答"} · {hm(card.createdAt)} · 最近 {card.items.length} 次改动</small></header>
    <div className="revoke-list" role="radiogroup" aria-label="选要撤回的改动" onKeyDown={keys}>
      {card.items.map((x, i) => <button key={x.key} ref={el => { rows.current[i] = el; }} type="button" role="radio" aria-checked={i === pick}
        tabIndex={i === stop ? 0 : -1} disabled={!open || busy} onClick={() => setPick(i)} className="revoke-item">
        <span className="revoke-dot" aria-hidden="true" />
        <span><strong>{x.what}</strong><small>{hm(x.at)} · {by(x, name)} · {note(x)}</small></span>
      </button>)}
    </div>
    {open && !item && <><small>选上面要撤回的那一项。</small>
      <div className="mb-options"><button disabled={busy} onClick={() => void run(() => revokeApi.decline(card.id))}>先不撤回</button></div></>}
    {open && item && (unavailable
      ? <><small>这一项{item.revokedAt ? `已经在 ${hm(item.revokedAt)} 撤回了` : "后来又改过了"}，不用再撤。要退回别的，选上面另一项。</small>
        <div className="mb-options"><button disabled={busy} onClick={() => void run(() => revokeApi.decline(card.id))}>先不撤回</button></div></>
      : item.proxy ? <div className="inline-action">
        <p>这是 {name} 替你答的，不影响告警。写下正确的答案，子 Bot 按它重做这一步。</p>
        <label>正确的答案<textarea value={answer} maxLength={1000} placeholder={item.proxy.question} onChange={e => setAnswer(e.target.value)} /></label>
        <div className="mb-options">
          <button className="mb-primary" disabled={busy || !answer.trim()} aria-busy={busy}
            onClick={() => void run(() => revokeApi.revoke(card.id, item.key, false, answer.trim()))}>改这个答案</button>
          <button disabled={busy} onClick={() => void run(() => revokeApi.decline(card.id))}>先不改</button>
        </div></div>
      : <>{risky ? <p className="task-critical-note">{item.effect}</p> : <small>撤回后告警结果不变，点了就生效。撤错了可以点「恢复」。</small>}
        <div className="mb-options">
          <button className={risky ? "mb-danger" : "mb-primary"} disabled={busy} aria-busy={busy}
            onClick={() => void run(() => revokeApi.revoke(card.id, item.key, risky))}>{risky ? "确认撤回（会改告警结果）" : "撤回这一项"}</button>
          <button disabled={busy} onClick={() => void run(() => revokeApi.decline(card.id))}>先不撤回</button>
        </div></>)}
    {card.status === "DECLINED" && <p className="task-picked">没有撤回</p>}
    {card.status === "REVOKED" && <p className="task-picked" role="status">{told || (done?.proxy ? `已改答案：${done.what}` : `已撤回「${done?.what ?? "这一项"}」`)}{card.revocation?.status === "RESTORED" ? " · 已恢复" : ""}</p>}
    {restorable && !done?.proxy && <div className="mb-options"><button disabled={busy}
      onClick={() => void run(() => revokeApi.restore(restorable.id, restorable.changeClass !== "result_preserving"))}>
      {restorable.changeClass !== "result_preserving" ? "确认恢复（会改告警结果）" : "恢复"}</button></div>}
    {error && <p className="mb-error" role="alert">{error}</p>}
  </section>;
}
