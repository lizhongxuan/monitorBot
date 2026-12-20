// Flywheel v4 P0-01 (design 4.3 「来源必须能区分说话人」, 「原文命中只是第一关」): who said each part of a task's
// requirement, taken from the place the server already trusts (an authenticated main-session turn, a card answer, a
// task form), never from the text a model wrote. The spec of a task mixes the owner's words with moni's replies, so a
// quote found "somewhere in the spec" proves nothing; only a piece registered here with speaker 'user' (or a proposal
// the owner confirmed with a bare 「可以」) may back a proxy answer or be shown to a sub-Bot as 用户原话.
import { createHash } from "node:crypto";
import { SECRET } from "../routes/monitor/shared.ts";
import type { StoreTransaction } from "./store/types.ts";
import { BARE_REPLY, pointedTable, type HandoverTurn } from "./tasks.ts";

export type Speaker = "user" | "assistant" | "sub_bot" | "unknown";
export type SourceKind = "chat_turn" | "card_answer" | "task_request" | "task_change" | "proxy_correction" | "quote" | "sub_bot_question";
export type SourceRole = "requirement" | "context" | "proposal" | "confirmation" | "quote";

/** One piece to register. version: the version of the row it came from ('1' for words that never change). */
export interface SourceInput {
  kind: SourceKind; id: string; version?: string; speaker: Speaker; role: SourceRole; body: string;
  supersedes?: readonly string[]; confirms?: string;
}
/** A registered piece, as the planner, the proxy answer and the tests read it. */
export interface TaskSource {
  revision: number; seq: number; kind: SourceKind; id: string; version: string; speaker: Speaker; role: SourceRole;
  body: string; requirementKey: string; subjectProject: string; supersedes: string[]; confirms: string | null;
  /** `${kind}:${id}`: what supersedes and confirms name. */
  key: string;
  /** A proposal the owner confirmed with a bare reply. */
  confirmed: boolean;
  /** A later piece replaces it (a corrected proxy answer). */
  superseded: boolean;
}

const owner = (tx: StoreTransaction) => [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId] as const;
const scoped = "organization_id=$1 AND project_id=$2 AND user_id=$3";
const reject = (statusCode: number, message: string): never => { throw Object.assign(new Error(message), { statusCode }); };
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const clean = (s: string) => s.normalize("NFC").replace(/\0/g, "").trim();
/** Whitespace and quote marks do not matter when words are compared (the model drops or adds them). */
export const squash = (s: string) => s.normalize("NFC").replace(/[\s"“”「」『』'‘’]/g, "");
export const sourceKey = (kind: string, id: string) => `${kind}:${id}`;
const MAX_BODY = 20_000;

/** The business project (preferences' and decisions' subject) the owner can name; '' is never one. */
export async function knownProjects(tx: StoreTransaction): Promise<string[]> {
  const rows = await tx.query<{ p: string }>(`SELECT DISTINCT subject_project AS p FROM monitor_preferences WHERE ${scoped} AND status='active' AND subject_project<>''
    UNION SELECT DISTINCT pattern->>'project' AS p FROM monitor_decisions WHERE ${scoped} AND coalesce(pattern->>'project','')<>''`, owner(tx));
  return rows.rows.map(r => r.p).filter(Boolean).sort();
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/**
 * The known projects a text names. shortcut: by the name's letters, not by meaning. An ASCII name counts as a whole
 * word; a Chinese name of three or more characters counts anywhere; a shorter one (「甲」) only next to 项目 or in
 * quotes, so 「甲方」 is not project 甲. Widen when the real base shows another way owners name projects.
 */
export function namedProjects(text: string, known: readonly string[]): string[] {
  return known.filter(p => {
    const e = escape(p);
    if (/^[\x20-\x7e]+$/.test(p)) return new RegExp(`(?<![A-Za-z0-9_])${e}(?![A-Za-z0-9_])`, "i").test(text);
    if ([...p].length >= 3) return text.includes(p);
    return new RegExp(`${e}\\s*项目|项目\\s*[「“"]?${e}|[「“"]${e}[」”"]`, "u").test(text);
  });
}

/** Design 4.3: the business project of a message, when it names exactly one known project; '' otherwise. */
export function projectOf(texts: readonly string[], known: readonly string[]): { project: string; ambiguous: boolean; named: boolean } {
  for (const t of texts) {
    const named = namedProjects(t, known);
    if (named.length === 1) return { project: named[0]!, ambiguous: false, named: true };
    if (named.length > 1) return { project: "", ambiguous: true, named: true };
  }
  return { project: "", ambiguous: false, named: false };
}

/**
 * Register the pieces revision `revision` of a task added, in the caller's transaction (the same one that wrote the
 * revision). Replaying the same pieces changes nothing; the same piece with another body is refused (409), so a late
 * or altered retry cannot rewrite who said what. A line with a password or key is not kept (handoverSpec leaves it
 * out of the brief too). The revision's business project is the one the newest of the owner's own pieces names; a
 * revision whose pieces name none keeps the project of the revision before; two names make it unknown.
 */
export async function recordSources(tx: StoreTransaction, taskId: string, revision: number, items: readonly SourceInput[]): Promise<void> {
  const keys = owner(tx);
  const pieces = items.map(i => ({ ...i, body: clean(i.body).slice(0, MAX_BODY) })).filter(i => i.body && !SECRET.test(i.body));
  if (!pieces.length) return;
  const own = pieces.filter(p => p.speaker === "user" && p.role !== "quote").map(p => p.body).reverse();
  const known = await knownProjects(tx);
  const named = projectOf(own, known);
  const before = named.named ? undefined : (await tx.query<{ p: string }>(`SELECT subject_project AS p FROM monitor_task_sources
    WHERE ${scoped} AND task_id=$4 AND revision<$5 ORDER BY revision DESC,seq DESC LIMIT 1`, [...keys, taskId, revision])).rows[0]?.p;
  const project = named.named ? named.project : before ?? "";
  let seq = (await tx.query<{ n: number }>(`SELECT coalesce(max(seq),0)::int AS n FROM monitor_task_sources WHERE ${scoped} AND task_id=$4 AND revision=$5`,
    [...keys, taskId, revision])).rows[0]!.n;
  for (const p of pieces) {
    const digest = sha(p.body);
    const made = await tx.query(`INSERT INTO monitor_task_sources (organization_id,project_id,user_id,task_id,revision,seq,source_kind,source_id,
        source_version,speaker,role,subject_project,requirement_key,supersedes,confirms,body,body_digest)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::text[],$15,$16,$17)
      ON CONFLICT (organization_id,project_id,user_id,task_id,revision,source_kind,source_id,speaker) DO NOTHING`,
      [...keys, taskId, revision, seq + 1, p.kind, p.id.slice(0, 300), (p.version ?? "1").slice(0, 100), p.speaker, p.role, project,
        "k" + sha(squash(p.body)).slice(0, 32), [...(p.supersedes ?? [])], p.confirms ?? null, p.body, digest]);
    if (made.rowCount) { seq++; continue; }
    const old = (await tx.query<{ body_digest: string }>(`SELECT body_digest FROM monitor_task_sources WHERE ${scoped} AND task_id=$4 AND revision=$5
      AND source_kind=$6 AND source_id=$7 AND speaker=$8`, [...keys, taskId, revision, p.kind, p.id.slice(0, 300), p.speaker])).rows[0];
    if (old && old.body_digest !== digest) reject(409, "这条来源已登记为不同内容，没有覆盖。");
  }
}

interface Row { revision: number; seq: number; source_kind: SourceKind; source_id: string; source_version: string; speaker: Speaker; role: SourceRole;
  body: string; requirement_key: string; subject_project: string; supersedes: string[]; confirms: string | null }

/** Every piece of revisions 1..revision, oldest first, with what was confirmed and what a later piece replaced. */
export async function taskSources(tx: StoreTransaction, taskId: string, revision: number): Promise<TaskSource[]> {
  const rows = (await tx.query<Row>(`SELECT revision,seq,source_kind,source_id,source_version,speaker,role,body,requirement_key,subject_project,
      supersedes,confirms FROM monitor_task_sources WHERE ${scoped} AND task_id=$4 AND revision<=$5 ORDER BY revision,seq`,
    [...owner(tx), taskId, revision])).rows;
  const replaced = new Set(rows.flatMap(r => r.supersedes));
  const confirmed = new Set(rows.filter(r => r.role === "confirmation" && r.speaker === "user" && r.confirms).map(r => r.confirms!));
  const out: TaskSource[] = rows.map(r => {
    const key = sourceKey(r.source_kind, r.source_id);
    return { revision: r.revision, seq: r.seq, kind: r.source_kind, id: r.source_id, version: r.source_version, speaker: r.speaker, role: r.role,
      body: r.body, requirementKey: r.requirement_key, subjectProject: r.subject_project, supersedes: r.supersedes, confirms: r.confirms, key,
      confirmed: r.role === "proposal" && confirmed.has(`${key}@${r.source_version}`), superseded: replaced.has(key) };
  });
  // A later revision made by an entry that registers nothing (moni's task_revise / task_reject, a settings card) changed
  // the requirement in words nobody can attribute: it is kept as a marker, so nothing said before it backs an answer.
  if (!rows.length) return out;
  const said = new Set(rows.map(r => r.revision));
  const gaps = (await tx.query<{ revision: number }>(`SELECT revision FROM monitor_task_revisions WHERE ${scoped} AND task_id=$4 AND revision<=$5
    AND revision>$6 ORDER BY revision`, [...owner(tx), taskId, revision, Math.min(...said)])).rows.map(r => r.revision).filter(r => !said.has(r));
  for (const r of gaps) out.push({ revision: r, seq: 0, kind: "task_change", id: `revision:${r}`, version: "1", speaker: "unknown", role: "context",
    body: UNATTRIBUTED_CHANGE, requirementKey: `gap:${r}`, subjectProject: "", supersedes: [], confirms: null, key: `task_change:revision:${r}`,
    confirmed: false, superseded: false });
  return out.sort((a, b) => a.revision - b.revision || a.seq - b.seq);
}
/** The marker of a revision whose words were not registered (see taskSources). */
export const UNATTRIBUTED_CHANGE = "（这一版的改动没有登记是谁说的）";

/** The confirmed business project of the task at that revision ('' = unknown: borrow no project's preferences). */
export function subjectProjectOf(sources: readonly TaskSource[]): string {
  return sources.filter(s => s.seq > 0).at(-1)?.subjectProject ?? "";
}

/**
 * The pieces that may be positive evidence: the owner's own words (the hand-over, earlier turns of that conversation,
 * card answers, corrections) and a proposal the owner confirmed, newest requirement first. Never moni's other replies,
 * a sub-Bot's question, a quoted snapshot or anything a later piece replaced. Same words twice count once.
 */
export function citable(sources: readonly TaskSource[]): TaskSource[] {
  const ok = sources.filter(s => !s.superseded && (s.speaker === "user" ? s.role === "requirement" || s.role === "context" : s.role === "proposal" && s.confirmed));
  const rank = (s: TaskSource) => s.role === "requirement" ? 0 : s.role === "proposal" ? 1 : 2;
  const seen = new Set<string>();
  return [...ok].sort((a, b) => rank(a) - rank(b) || b.revision - a.revision || b.seq - a.seq)
    // Identical short answers to different questions are independent decisions.
    .filter(s => s.kind === "card_answer" || (!seen.has(s.requirementKey) && !!seen.add(s.requirementKey)));
}

/**
 * The pieces of a main-session hand-over, in the order they were said: each earlier turn's owner message (context) and
 * moni's answer (assistant), then the owner's words now (requirement). A bare 「可以」 adds no words: it confirms the
 * one proposal right before it, by turn and version, when that answer is final; anything else confirms nothing.
 * Turns without an id (not read from the turn table) are left out: they cannot be traced.
 */
/**
 * R3 P1-3 (design P0-02): marks each earlier turn that already became a task (the owner's words of some revision,
 * recorded by recordSources), so a later hand-over names it in one line instead of carrying its table along.
 */
export async function withHanded<T extends HandoverTurn>(tx: StoreTransaction, turns: readonly T[]): Promise<T[]> {
  const ids = turns.map(t => t.id).filter((id): id is string => !!id);
  if (!ids.length) return [...turns];
  const rows = (await tx.query<{ turn: string; receipt: string; title: string }>(`SELECT s.source_id AS turn,t.receipt,t.title
      FROM monitor_task_sources s JOIN monitor_tasks t ON t.organization_id=s.organization_id AND t.project_id=s.project_id
        AND t.user_id=s.user_id AND t.id=s.task_id
    WHERE s.organization_id=$1 AND s.project_id=$2 AND s.user_id=$3 AND s.source_kind='chat_turn' AND s.source_id=ANY($4::text[])
      AND s.speaker='user' AND s.role IN ('requirement','confirmation')
    GROUP BY s.source_id,t.id,t.receipt,t.title ORDER BY min(t.created_at),t.receipt`,
    [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId, ids])).rows;
  // R3b P3-8: a turn that paused, resumed or took back a task is about that task too, so it is named by it in one line.
  const controls = (await tx.query<{ turn: string; receipt: string; title: string }>(`SELECT c.id::text AS turn,t.receipt,t.title
      FROM monitor_chat_turns c JOIN monitor_tasks t ON t.organization_id=c.organization_id AND t.project_id=c.project_id
        AND t.user_id=c.user_id AND t.id::text=c.routing->>'taskId'
    WHERE c.organization_id=$1 AND c.project_id=$2 AND c.user_id=$3 AND c.id::text=ANY($4::text[])
      AND c.routing->>'action' IN ('pause','resume','cancel')`,
    [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId, ids])).rows;
  const by = new Map<string, { receipt: string; title: string }[]>();
  for (const r of [...rows, ...controls]) if (!by.get(r.turn)?.some(h => h.receipt === r.receipt))
    by.set(r.turn, [...(by.get(r.turn) ?? []), { receipt: r.receipt, title: r.title }]);
  return turns.map(t => t.id && by.has(t.id) ? { ...t, handed: by.get(t.id)! } : t);
}

export function handoverPieces(turnId: string, said: string, history: readonly HandoverTurn[]): SourceInput[] {
  const out: SourceInput[] = [];
  const last = history.at(-1);
  const bare = BARE_REPLY.test(said.trim());
  const proposal = bare && last?.id && last.answer && last.settled !== false && !last.handed?.length ? `chat_turn:${last.id}@${last.version ?? 1}` : undefined;
  for (const t of history) {
    // R3 P1-3: a turn that already became a task is that task's words, not this one's context (handoverSpec names it only).
    if (!t.id || t.handed?.length) continue;
    out.push({ kind: "chat_turn", id: t.id, speaker: "user", role: "context", body: t.said });
    if (t.answer) out.push({ kind: "chat_turn", id: t.id, version: String(t.version ?? 1), speaker: "assistant",
      role: t === last && proposal ? "proposal" : "context", body: t.answer });
  }
  // R3b N1: a table the new words point back at is the owner's own input to this task, from that turn (rows only).
  const back = pointedTable(said, history);
  if (back?.turn.id) out.push({ kind: "chat_turn", id: back.turn.id, speaker: "user", role: "requirement", body: back.rows.join("\n") });
  out.push({ kind: "chat_turn", id: turnId, speaker: "user", role: bare ? "confirmation" : "requirement", body: said, ...(proposal ? { confirms: proposal } : {}) });
  return out;
}

// ----- 原文命中只是第一关 -----

const SENTENCE_END = /[。！？!?；;\n]/;
const CLAUSE_END = /[，,。！？!?；;\n]/;
/** A word that turns the words after it around (周报「不要」附上客户明细). */
const NEGATION = /不|没|别|勿|禁止|无需|免得|取消|去掉|删掉|删除|除了|除去|非得?/;
/** Words that make a clause a condition the quote leaves out (如果……就). */
const CONDITION = /如果|假如|假设|要是|万一|除非|的话|只要|一旦/;
/** Words that make a clause something the owner was not sure of. */
const HEDGE = /也许|(?<!尽)可能|或许|大概|要不要|是否|还是|或者|再说吧|看情况/;
/** A later clause that takes the earlier words back (就不要了 / 算了). */
const TAKEN_BACK = /算了|不用了|不要了|就不要|就不用|作罢|先不/;
/** What comes before words someone else said, or an example (比如……「…」). */
const REPORTED = /比如|例如|举个?例|(?:说|问|写着|写道|提到|回复|原话是)\s*[:：，,]?\s*[「“"『]$/;
const YES_NO = /^(?:要|不要|需要|不需要|是|不是|否|对|不对|可以|不可以|行|不行|用|不用|留|不留|加|不加)$/;

interface Hit { source: TaskSource; start: number; end: number; clause: string; sentence: string }

/** squash(text) with, for each of its characters, the index it came from. */
function squashed(text: string): { s: string; at: number[] } {
  let s = "";
  const at: number[] = [];
  const norm = text.normalize("NFC");
  for (let i = 0; i < norm.length; i++) if (!/[\s"“”「」『』'‘’]/.test(norm[i]!)) { s += norm[i]; at.push(i); }
  return { s, at };
}
function span(text: string, start: number, end: number, stop: RegExp): [number, number] {
  let a = start, b = end;
  while (a > 0 && !stop.test(text[a - 1]!)) a--;
  while (b < text.length && !stop.test(text[b]!)) b++;
  return [a, b];
}
function hitsIn(source: TaskSource, quote: string): Hit[] {
  const text = source.body.normalize("NFC");
  const { s, at } = squashed(text);
  const out: Hit[] = [];
  for (let i = s.indexOf(quote); i >= 0; i = s.indexOf(quote, i + 1)) {
    const start = at[i]!, end = at[i + quote.length - 1]! + 1;
    const [ca, cb] = span(text, start, end, CLAUSE_END);
    const [sa, sb] = span(text, start, end, SENTENCE_END);
    out.push({ source, start, end, clause: text.slice(ca, cb).trim(), sentence: text.slice(sa, Math.min(text.length, sb + 1)).trim() });
  }
  return out;
}
/** The words of a clause outside the quoted part (where a 不要 or a 如果 the quote left out sits). */
function outside(hit: Hit): { before: string; after: string } {
  const text = hit.source.body.normalize("NFC");
  const [ca, cb] = span(text, hit.start, hit.end, CLAUSE_END);
  return { before: text.slice(ca, hit.start), after: text.slice(hit.end, cb) };
}
const NEGATION_WORDS = /不要|不用|不需要|不必|无需|别再|别|勿|禁止|不得|不许|不准|不能|不再|没有|不/g;
function clausesOf(text: string): { start: number; text: string }[] {
  const norm = text.normalize("NFC");
  const out: { start: number; text: string }[] = [];
  let start = 0;
  for (let i = 0; i <= norm.length; i++) if (i === norm.length || CLAUSE_END.test(norm[i]!)) {
    if (i > start) out.push({ start, text: norm.slice(start, i) });
    start = i + 1;
  }
  return out;
}
const bigrams = (s: string) => { const t = squash(s); const out = new Set<string>(); for (let i = 0; i + 1 < t.length; i++) out.add(t.slice(i, i + 2)); return out; };
const REPLACE = /改成|改为|改用|换成|换为|换用|不用|不要|别|取消|去掉|删掉|只要|只留|只用|只允许/;

export type QuoteCheck = { ok: { source: TaskSource; quote: string } } | { refused: string };

/**
 * Design 4.3 「原文命中只是第一关」: the quote must be in exactly one place of the owner's citable words, and the whole
 * clause around it must say the same thing: no negation, condition or doubt the quote left out (「周报不要附上客户明细」
 * contains 「附上客户明细」), not a question, not taken back later in the sentence, and not replaced by a later revision
 * that negates it or changes the same thing (shortcut: "the same thing" is two shared characters in a row, a
 * deliberately coarse test; a false hit only sends the question to the owner). The quote returned is the whole
 * clause from the server's copy, so the object it speaks of is shown with it.
 */
export function checkQuote(raw: string, sources: readonly TaskSource[], question?: { title: string; options: readonly string[]; answer: string }): QuoteCheck {
  const quote = squash(raw);
  if (quote.length < 2 || raw.length > 200) return { refused: "引文太短或太长" };
  const pool = citable(sources);
  const hits = pool.flatMap(s => hitsIn(s, quote));
  if (!hits.length) return { refused: "不在主人自己说过的话里" };
  const clauses = new Set(hits.map(h => squash(h.clause)));
  if (clauses.size > 1) return { refused: "主人在不止一处说过这几个字，指的不一定是同一件事" };
  const hit = hits[0]!;
  // The owner put a proxy answer resting on these words right ("不对"): they no longer answer it.
  const voided = new Set(sources.flatMap(s => s.supersedes).filter(k => k.startsWith("quote:")).map(k => k.slice(6)));
  if (voided.has(quote) || voided.has(squash(hit.clause))) return { refused: "主人改过用这句答的答案" };
  const { before, after } = outside(hit);
  if (NEGATION.test(before) || NEGATION.test(after)) return { refused: "原话里这几个字前后有否定" };
  if (CONDITION.test(before) || CONDITION.test(after)) return { refused: "原话里这是有条件的" };
  // 「比如用户说『附上客户明细』」: words the owner reports or gives as an example are not what they ask for.
  if (REPORTED.test(before)) return { refused: "原话里这是转述或举例" };
  if (HEDGE.test(hit.clause)) return { refused: "原话里主人还没定" };
  if (/[？?]$|[吗呢][。！!]?$/.test(hit.sentence)) return { refused: "原话是个问句" };
  if (TAKEN_BACK.test(hit.sentence.slice(hit.sentence.indexOf(hit.clause) + hit.clause.length))) return { refused: "原话后面又收回了" };
  // A later piece of the owner that negates these words, or changes the same thing, replaces them.
  // A later revision whose words nobody can attribute may have changed exactly this (taskSources).
  if (sources.some(s => s.seq === 0 && s.revision > hit.source.revision)) return { refused: "后来有一版改动说不清是谁说的" };
  // Pieces are registered in the order they were said (recordSources), so (revision, seq, offset) is time order.
  const after_ = (s: TaskSource) => s.revision > hit.source.revision || (s.revision === hit.source.revision && s.seq > hit.source.seq);
  const own = sources.filter(s => s.speaker === "user" && !s.superseded && (s.role === "requirement" || s.role === "context"));
  // A clause said after it that is these words with a 不要 in them takes them back, also far down the same message.
  for (const s of own) for (const c of clausesOf(s.body)) {
    if (!(after_(s) || (s === hit.source && c.start >= hit.end)) || !NEGATION.test(c.text)) continue;
    if (squash(c.text.replace(NEGATION_WORDS, "")).includes(quote)) return { refused: "主人后来改了这条" };
  }
  for (const s of own.filter(after_)) {
    if (REPLACE.test(s.body) && !hitsIn(s, quote).length) {
      const mine = bigrams(hit.clause);
      if ([...bigrams(s.body)].some(b => mine.has(b))) return { refused: "主人后来改过同一件事" };
    }
  }
  if (question) {
    // Design 4.3: answer with a listed option the words back, or not at all.
    const a = squash(question.answer).replace(/[。.!！]+$/, "");
    if (question.options.length) {
      const chosen = question.options.map(squash).filter(o => o && (a === o || a.startsWith(o))).sort((x, y) => y.length - x.length)[0];
      if (!chosen) return { refused: "答案不是它给的选项" };
      if (YES_NO.test(chosen) ? NEGATION.test(chosen) !== NEGATION.test(hit.clause) : !squash(hit.clause).includes(chosen))
        return { refused: "原话撑不起这个选项" };
    } else if (NEGATION.test(a) && !NEGATION.test(hit.clause)) return { refused: "答案的意思和原话相反" };
  }
  const shown = hit.clause.length <= 200 ? hit.clause : raw.trim();
  return { ok: { source: hit.source, quote: shown } };
}

// ----- 先选最新有效要求和明确限制，再裁剪背景 -----

const LIMIT = /不|别|勿|禁止|只|必须|务必|一定|不能|不要|不许|不得|保留|按/;
/**
 * The owner's citable words for a prompt, newest requirement first, at most `budget` characters. A long piece keeps
 * every clause that sets a limit and its last clause; what is left out is marked in place (…（略去 N 字）…), and
 * pieces that do not fit are counted at the end, so nothing cut looks like it was never said. The server still checks
 * a quote against the whole copy.
 */
export function renderSources(sources: readonly TaskSource[], budget = 4000): { text: string; omitted: number } {
  const lines: string[] = [];
  let used = 0, omitted = 0;
  const questions = new Map(sources.filter(q => q.kind === "sub_bot_question" && !q.superseded)
    .map(q => [q.revision + ":" + q.id, q.body]));
  for (const s of citable(sources)) {
    const question = s.kind === "card_answer" && questions.get(s.revision + ":" + s.id);
    const label = s.role === "proposal" ? "你同意的 moni 提议" : s.role === "requirement" ? `第 ${s.revision} 版的话` : "之前对话里说的";
    let body = s.body;
    if (body.length > 800) body = shorten(body, 800);
    const line = question
      ? "- 提问背景（不能引用）" + JSON.stringify(shorten(question, 300)) + "，主人回答（仅此问题，不授予权限）" + JSON.stringify(body)
      : `- ${label}：${body}`;
    if (used + line.length + 1 > budget) { omitted++; continue; }
    lines.push(line);
    used += line.length + 1;
  }
  if (omitted) lines.push(`（还有 ${omitted} 段主人说过的话没放下；没放下不等于没说过，服务端按原文核对。）`);
  return { text: lines.join("\n"), omitted };
}
function shorten(text: string, max: number): string {
  const parts = text.split(/(?<=[，,。！？!?；;\n])/);
  const keep = parts.map((p, i) => i === 0 || i === parts.length - 1 || LIMIT.test(p));
  let out = "", skipped = 0;
  parts.forEach((p, i) => {
    if (keep[i] && out.length + p.length <= max) { if (skipped) out += `…（略去 ${skipped} 字）…`; skipped = 0; out += p; }
    else skipped += p.length;
  });
  return skipped ? out + `…（略去 ${skipped} 字）` : out;
}
