import { SourceDetails } from "./SourceDetails";
// D2 + D3 (roles plan, design: roleProxyCard, roleUnknownCard, ROLE_TRIAGE). What moni did for the owner, shown where
// the owner can check it and put it right:
// - D3 in a sub-session: each answer moni gave the sub-Bot, with its source (the quoted words marked) and 「不对」, which
//   opens the one place a read-only sub-session can be written in (定法 5); a question moni did not answer leaves a
//   "moni 没有代答" note that points to the main session (定法 7).
// - D2 in the main session: the 要你看 card of a triage that stayed UNKNOWN (the event's own card, counted in 澄清),
//   and the standing 核查助手 · 细查记录 with one section per triage (定法 8).
import { useCallback, useEffect, useState } from "react";
import { MonitorApiError, request } from "./api";
import type { ProxyAnswerView, TriageRecordView } from "./task-contract";
import { TRIAGE_TITLE as TRIAGE_SESSION } from "./sessions";
import "./role-cards.css";

export const roleApi = {
  proxies: (taskId: string, signal?: AbortSignal) =>
    request<{ items: ProxyAnswerView[] }>(`/api/monitor/tasks/${encodeURIComponent(taskId)}/proxy-answers`, signal ? { signal } : {}),
  correct: (id: string, answer: string) => request<{ proxy: ProxyAnswerView }>(`/api/monitor/proxy-answers/${encodeURIComponent(id)}/correct`,
    { method: "POST", body: JSON.stringify({ answer, requestId: "proxy-fix-" + crypto.randomUUID() }) }),
  triage: (signal?: AbortSignal) => request<{ title: string; items: TriageRecordView[] }>("/api/monitor/triage", signal ? { signal } : {}),
  decide: (id: string, choice: "risk" | "pass") => request<{ choice: string; events: number }>(`/api/monitor/triage/${encodeURIComponent(id)}/decide`,
    { method: "POST", body: JSON.stringify({ choice }) }),
};

/** 定法 5: the read-only note of a sub-session that has answers by moni. */
export const proxyReadonlyNote = (name: string) => `这里只能改 ${name} 替你答的话，其他的回主会话说。`;
/** The 细查记录 marker the server puts at the start of a triaged verdict's reason (investigations.ts). */
export const TRIAGE_REASON = "细查子 Bot：";

const hm = (iso: string) => new Date(iso).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
const problem = (e: unknown) => e instanceof MonitorApiError || e instanceof Error ? e.message : "没有成功，请再试一次。";

/** The source with the quoted words marked (the 出处 link of the design). */
export function quoted(text: string, quote: string): [string, string, string] {
  const at = quote ? text.indexOf(quote) : -1;
  return at < 0 ? [text, "", ""] : [text.slice(0, at), quote, text.slice(at + quote.length)];
}

function ProxyCard({ p, name, exec, saved }: { p: ProxyAnswerView; name: string; exec: string; saved: () => void }) {
  const [editing, setEditing] = useState(false);
  const [source, setSource] = useState(false);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [before, mark, after] = quoted(p.source.text, p.source.quote);
  const save = async () => {
    if (busy || !text.trim()) return;
    setBusy(true); setError("");
    try { await roleApi.correct(p.id, text.trim()); setEditing(false); saved(); }
    catch (e) { setError(problem(e)); }
    finally { setBusy(false); }
  };
  return <section className="task-confirm proxy-card" aria-label={`${name} 代答`} data-proxy={p.id}>
    <header className="mb-line"><strong>{name} 代答</strong><small>{hm(p.at)} · 这个任务代答了 {p.nth} 次，最多 {p.max} 次</small></header>
    <p>{exec}问：{p.question}</p>
    <p className={p.status === "VOID" ? "proxy-void" : ""}><b>答：</b>{p.answer}{p.status === "VOID" && "（已作废）"}</p>
    <p className="proxy-src"><button className="text-link" aria-expanded={source} onClick={() => setSource(!source)}>
      出处：{p.source.label}「{p.source.quote}」</button></p>
    {source && <blockquote className="proxy-quote"><p>{before}<mark>{mark}</mark>{after}</p>
      <small>{name} 只用三处替你答：你交代任务时的原话、你的偏好、你以前做过的决定。找不到出处就不答，转来问你。</small></blockquote>}
    {p.status === "VOID" ? <><p className="task-picked">你改了答案：{p.corrected}</p><small>{exec}按新答案重做这一步。</small></>
      : editing ? <div className="inline-action">
        <label>你的答案<textarea value={text} maxLength={1000} placeholder={p.question} autoFocus onChange={e => setText(e.target.value)} /></label>
        {error && <p className="mb-error" role="alert">{error}</p>}
        <div className="mb-options"><button className="mb-primary" disabled={busy || !text.trim()} aria-busy={busy} onClick={() => void save()}>改答案</button>
          <button disabled={busy} onClick={() => { setEditing(false); setError(""); }}>取消</button></div>
        <small>改了以后，{exec}按你的答案重做这一步，{name} 原来的答案标为已作废。</small></div>
      : <div className="mb-options"><button className="text-link" onClick={() => setEditing(true)}>不对</button></div>}
  </section>;
}

/** 2026-12-17 task page: 「不对」 on one of moni's answers, inside its work item (the same correction as ProxyCard). */
export function ProxyFix({ id, question, name, exec, saved }: { id: string; question: string; name: string; exec: string; saved: () => void }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const save = async () => {
    if (busy || !text.trim()) return;
    setBusy(true); setError("");
    try { await roleApi.correct(id, text.trim()); setEditing(false); saved(); }
    catch (e) { setError(problem(e)); }
    finally { setBusy(false); }
  };
  if (!editing) return <div className="mb-options"><button className="text-link" onClick={() => setEditing(true)}>不对</button></div>;
  return <div className="inline-action">
    <label>你的答案<textarea value={text} maxLength={1000} placeholder={question} autoFocus onChange={e => setText(e.target.value)} /></label>
    {error && <p className="mb-error" role="alert">{error}</p>}
    <div className="mb-options"><button className="mb-primary" disabled={busy || !text.trim()} aria-busy={busy} onClick={() => void save()}>改答案</button>
      <button disabled={busy} onClick={() => { setEditing(false); setError(""); }}>取消</button></div>
    <small>改了以后，{exec}按你的答案重做这一步，{name} 原来的答案标为已作废。</small></div>;
}

/** D3 in a sub-session: moni's answers on this task. `count` reports how many, for the read-only note. */
export function ProxyAnswers({ taskId, name, exec, revision, count }: { taskId: string; name: string; exec: string; revision: number; count?: (n: number) => void }) {
  const [items, setItems] = useState<ProxyAnswerView[]>([]);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    roleApi.proxies(taskId, controller.signal).then(r => { setItems(r.items); count?.(r.items.length); }, () => undefined);
    return () => controller.abort();
  }, [taskId, revision, tick]);
  if (!items.length) return null;
  return <div className="proxy-cards">{items.map(p => <ProxyCard key={p.id} p={p} name={name} exec={exec} saved={() => setTick(t => t + 1)} />)}</div>;
}

/** 定法 7: a question moni did not answer is asked on the main session's card; the sub-session only says so. */
export function NoProxyNote({ name, exec, question, why, goMain }: { name: string; exec: string; question: string; why?: string; goMain: () => void }) {
  return <section className="task-confirm proxy-card pass" aria-label={`${name} 没有代答`}>
    <header className="mb-line"><strong>{name} 没有代答</strong></header>
    <p>{exec}问：{question}</p>
    <small>{why || "你交代的原话、你的偏好和以前的决定里都找不到答案"}，已在主会话问你。</small>
    <div className="mb-options"><button className="text-link" onClick={goMain}>去主会话回答</button></div>
  </section>;
}

const VERDICT = { RISK: "风险", PASS: "正常", UNKNOWN: "判不了" } as const;

function useTriage(visible: boolean) {
  const [items, setItems] = useState<TriageRecordView[]>([]);
  const load = useCallback((signal?: AbortSignal) => roleApi.triage(signal).then(r => setItems(r.items), () => undefined), []);
  useEffect(() => {
    if (!visible) return;
    const controller = new AbortController();
    void load(controller.signal);
    const timer = window.setInterval(() => { if (document.visibilityState === "visible") void load(controller.signal); }, 15_000);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [visible, load]);
  return { items, reload: () => void load() };
}

/** D2: the 要你看 card of every triage that stayed UNKNOWN and the owner has not decided yet. */
export function TriageCards({ openEvent, openRecord, changed, count }: { count: (value: number) => void; openEvent: (id: string) => void; openRecord: () => void; changed?: () => void }) {
  const { items, reload } = useTriage(true);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState<Record<string, string>>({});
  const [done, setDone] = useState<Record<string, string>>({});
  const open = items.filter(t => t.verdict === "UNKNOWN" && (!t.ownerChoice || done[t.id]));
  useEffect(() => { count(items.filter(t => t.verdict === "UNKNOWN" && !t.ownerChoice && !done[t.id]).length); }, [items, done, count]);
  if (!open.length) return null;
  const decide = async (t: TriageRecordView, choice: "risk" | "pass") => {
    if (busy) return;
    setBusy(t.id); setError(e => ({ ...e, [t.id]: "" }));
    try { await roleApi.decide(t.id, choice); setDone(d => ({ ...d, [t.id]: choice === "risk" ? "算有风险，提醒我" : "算正常" })); reload(); changed?.(); }
    catch (e) { setError(x => ({ ...x, [t.id]: problem(e) })); reload(); }
    finally { setBusy(""); }
  };
  return <div className="task-confirms triage-cards">{open.map(t => {
    const answered = done[t.id] ?? (t.ownerChoice === "risk" ? "算有风险，提醒我" : t.ownerChoice === "pass" ? "算正常" : "");
    return <section key={t.id} className={"task-confirm" + (answered ? " ended" : "")} {...(answered ? {} : { "data-confirm": t.id })} tabIndex={-1}
      aria-label={(answered ? "已答" : "澄清") + " · 这条判不了"}>
      <header className="mb-line"><strong>这条判不了</strong><small>{answered ? "已答" : "澄清"} · {hm(t.decidedAt ?? t.at)} · {t.objectRef || t.rule}</small></header>
      <p>{t.reason || "细查后还是说不准算不算风险。"}你来定算不算风险。</p>
      {answered ? <p className="task-picked">已答「{answered}」</p>
        : <div className="mb-options">
          <button className="mb-primary" disabled={!!busy} onClick={() => void decide(t, "risk")}>算有风险，提醒我</button>
          <button disabled={!!busy} onClick={() => void decide(t, "pass")}>算正常</button>
          {t.eventIds[0] && <button className="text-link" onClick={() => openEvent(t.eventIds[0]!)}>去补查报告</button>}
        </div>}
      <SourceDetails label="看细查经过">
        <p>规则判不了：{t.reasons || "规则没有给出原因"}。{t.evidence.length ? `「核查助手」查到：${t.evidence.join("；")}` : ""}</p>
        <button className="text-link" onClick={openRecord}>看细查记录</button></SourceDetails>
      {error[t.id] && <p className="mb-error" role="alert">{error[t.id]}</p>}
    </section>;
  })}</div>;
}

/** 定法 8: the standing 核查助手 · 细查记录, one section per triage, oldest first like a conversation. */
export function TriageLog({ openEvent, openSession }: { openEvent: (id: string) => void; openSession: (chatId: string) => void }) {
  const { items } = useTriage(true);
  if (!items.length) return <p className="mb-progress" role="status">还没有细查。规则判不了的事会在这里一段段记下来。</p>;
  return <ol className="triage-log" aria-label={TRIAGE_SESSION}>{items.map(t => <li key={t.id} className="sub-progress">
    <strong>{hm(t.at)} · {t.objectRef || t.rule}</strong>
    <p>规则{t.rule ? `「${t.rule}」` : ""}判不了：{t.reasons || "没有给出原因"}</p>
    {t.evidence.length > 0 && <ul>{t.evidence.map((e, i) => <li key={i}>{e}</li>)}</ul>}
    <p>{t.status === "OPEN" ? "正在细查…" : t.status === "FALLBACK" ? `没细查成：${t.reason}` : `结论：${VERDICT[t.verdict!]}。${t.reason}`}
      {t.verdict === "RISK" && " 已提醒你。"}{t.verdict === "UNKNOWN" && (t.ownerChoice ? ` 你定为${t.ownerChoice === "risk" ? "有风险" : "正常"}。` : " 已交给你看。")}</p>
    <div className="mb-options">
      {t.eventIds[0] && <button className="text-link" onClick={() => openEvent(t.eventIds[0]!)}>看这条异常</button>}
      {t.sessionId && <button className="text-link" onClick={() => openSession(t.sessionId!)}>看这一段的执行过程</button>}
    </div>
  </li>)}</ol>;
}
