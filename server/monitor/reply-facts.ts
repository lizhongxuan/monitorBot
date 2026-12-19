// The one entry for context a line adds to a reply on purpose (adaptation audit item 2: deliberate context, never
// another thread). Each line of work is one provider with its logic in its own file; this file only calls them in
// order and merges. Shared with the memory line (docs/个人助理/MonitorBot记忆与学习设计方案.md §11.3): it adds its own
// provider to PROVIDERS and changes nothing else here.
//
// Three places use it:
// - the planner (concurrent-messages.ts inspect): `planner.facts` go into its reply material (or, when it gets none,
//   into the prompt data under their own key); `planner.answer` says whether this round may answer directly;
// - the main Bot thread (chat.ts, the chat action only): `main.lines` are what changed since the thread was last told,
//   each provider keeping its own digest of what the thread carries (`main.carried`, stored on the turn's routing);
// - what the owner was told (R2-test F8): a round whose reply reached the owner (the planner's own answer or question,
//   a main-thread chat reply) keeps each provider's `planner.told` under routing.facts.told; the next rounds pass it to
//   the provider, which marks those facts for the planner instead of having them explained again;
// - before a reply is saved (complete() for a planner answer, runTurn for a main-thread chat reply): staleNotes()
//   compares the provider's baseline from when the reply was asked for with now, and adds fixed lines. Nothing reruns.
import { appendAudit } from "./store/repositories.ts";
import type { StoreTransaction } from "./store/types.ts";
import { CHECK_UNAVAILABLE, DRAFT_WITHHELD, linkIds, chatFacts, followStates, orNoLink, staleLines, type FollowBaseline } from "./follow-links.ts";
// R2-test F6: native-run.ts unreadFileNote reads the owner's words up to this note.
import { FACTS_NOTE } from "../routes/monitor/native-run.ts";

export interface FactInput { chatId: string; turnId: string; message: string; selected?: string | null; delivery?: string | undefined }
export interface ProviderFacts {
  /** Data for the planner, merged into its reply material. */
  planner?: Record<string, unknown>;
  /** false: this round must not answer directly (the planner gets the facts, not the answer rule). */
  answer?: boolean;
  /** Lines for the main Bot thread, already reduced to what changed since `carried`. */
  main?: string[];
  /** What the main thread carries after `main` is sent (stored per provider name). */
  carried?: unknown;
  /** What the owner knows once this round's reply reaches them (stored per provider name; R2-test F8). */
  told?: unknown;
  /** The state this reply is written against, for staleNotes(). */
  baseline?: unknown;
}
export interface FactProvider {
  name: string;
  /** An error in a strict provider stops the whole round (nothing is sent). Default: skip that provider only. */
  strict?: boolean;
  /** carried: what the main thread carries; told: what the owner was already told (each this provider's own value). */
  facts(tx: StoreTransaction, input: FactInput, carried: unknown, told: unknown): Promise<ProviderFacts>;
  stale?(tx: StoreTransaction, input: FactInput, baseline: unknown): Promise<string[]>;
}
export interface ReplyFacts {
  /** told: per provider, what the owner knows once a reply written from these facts reaches them. */
  planner: { facts: Record<string, unknown>; answer: boolean; told: Record<string, unknown> };
  /** thread: the main thread this message goes to (null: the send opens one). */
  main: { lines: string[]; carried: Record<string, unknown>; thread: string | null };
  baseline: Record<string, unknown>;
}
/**
 * What a turn's routing keeps (routing.facts): the main thread's digests per provider, the thread they were sent on
 * (review P2-12) and the baselines.
 */
export interface TurnFacts {
  carried?: Record<string, unknown>; thread?: string | null; baseline: Record<string, unknown>;
  /** R2-test F8: per provider, what the owner was told by this turn's reply (kept only when the reply reached them). */
  told?: Record<string, unknown>;
}

/** Liveliness v1: the latest result of a check a delivered result depends on (follow-links.ts). */
const live: FactProvider = {
  name: "live",
  async facts(tx, input, carried, told) {
    const f = await chatFacts(tx, input.chatId, carried, told, new Date(), input.selected, input.delivery);
    return { planner: f.planner, main: f.main, carried: f.digest, told: f.digest, baseline: f.baseline };
  },
  async stale(tx, input, baseline) {
    if (!linkIds(baseline).length) return [];
    return staleLines(baseline as FollowBaseline, await followStates(tx, { chatId: input.chatId, current:true, lock:true }));
  },
};

// The memory line adds its provider here (ownerFacts, strict: a forgotten item must never come back into a prompt).
export const PROVIDERS: FactProvider[] = [live];

const owner = (tx: StoreTransaction) => [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId];

/** One provider under its own savepoint, so its failure never aborts the caller's transaction. */
async function guarded<T>(tx: StoreTransaction, p: FactProvider, i: number, run: () => Promise<T>, fallback: T, turnId: string): Promise<T> {
  const point = "reply_facts_" + i;
  await tx.query("SAVEPOINT " + point);
  try {
    const out = await run();
    await tx.query("RELEASE SAVEPOINT " + point);
    return out;
  } catch (e) {
    await tx.query("ROLLBACK TO SAVEPOINT " + point);
    await tx.query("RELEASE SAVEPOINT " + point);
    if (p.strict) throw e;
    await appendAudit(tx, { action: "reply.facts.skipped", objectType: "chat_turn", objectId: turnId, outcome: "FAILED",
      details: { provider: p.name, error: String((e as Error)?.message ?? e).slice(0, 200) } });
    return fallback;
  }
}

/**
 * What the main thread of this chat was last told, per provider (the newest turn that carried facts), and the thread
 * this message goes to. Only what was sent on that same thread counts (review P2-12). Also what the owner was last
 * told, per provider (the newest turn whose reply reached them; any thread, R2-test F8).
 */
function carriedOf(tx: StoreTransaction, input: FactInput): Promise<{ carried: Record<string, unknown>; thread: string | null; told: Record<string, unknown> }> {
  // A failed read means "told nothing yet": the facts go again, which is safe (review P1-3).
  return orNoLink(tx, "carried", { carried: {}, thread: null, told: {} }, async () => {
    const row = (await tx.query<{ facts: TurnFacts | null; thread: string | null; told: unknown }>(`SELECT
        (SELECT routing->'facts' FROM monitor_chat_turns WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND chat_id=$4
          AND id<>$5 AND routing->'facts'->'carried' IS NOT NULL AND status='READY' ORDER BY seq DESC LIMIT 1) AS facts,
        (SELECT thread_id FROM monitor_chats WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4) AS thread,
        (SELECT routing->'facts'->'told' FROM monitor_chat_turns WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND chat_id=$4
          AND id<>$5 AND routing->'facts'->'told' IS NOT NULL AND status='READY' ORDER BY seq DESC LIMIT 1) AS told`,
      [...owner(tx), input.chatId, input.turnId])).rows[0];
    const thread = row?.thread ?? null;
    const carried = row?.facts?.carried;
    // A new thread has been told nothing yet. A send kept with no thread opened the one the chat has now.
    // shortcut: a chat's thread only ever goes from none to one (chat.ts COALESCE); if it could be swapped between two
    // sends that keep no facts, a stored null would be read as the new thread. Record the opened thread then.
    const same = !row?.facts?.thread || row.facts.thread === thread;
    const told = row?.told && typeof row.told === "object" && !Array.isArray(row.told) ? row.told as Record<string, unknown> : {};
    return { carried: thread && same && carried && typeof carried === "object" ? carried : {}, thread, told };
  });
}

export async function replyFacts(tx: StoreTransaction, input: FactInput): Promise<ReplyFacts> {
  const { carried, thread, told } = await carriedOf(tx, input);
  const out: ReplyFacts = { planner: { facts: {}, answer: true, told: {} }, main: { lines: [], carried: {}, thread }, baseline: {} };
  for (const [i, p] of PROVIDERS.entries()) {
    const f = await guarded(tx, p, i, () => p.facts(tx, input, carried[p.name], told[p.name]), {} as ProviderFacts, input.turnId);
    Object.assign(out.planner.facts, f.planner ?? {});
    if (f.answer === false) out.planner.answer = false;
    if (f.told !== undefined) out.planner.told[p.name] = f.told;
    out.main.lines.push(...(f.main ?? []));
    if (f.carried !== undefined) out.main.carried[p.name] = f.carried;
    if (f.baseline !== undefined) out.baseline[p.name] = f.baseline;
  }
  return out;
}

/** Keep what this turn was told and written against (routing.facts). Never bumps the turn's version. */
export async function recordFacts(tx: StoreTransaction, turnId: string, facts: TurnFacts) {
  // A failed write costs only "changed since" and the stale check of this reply; the send goes on (review P1-3).
  const recorded = await orNoLink(tx, "record", false, async () => {
    const saved=await tx.query(`UPDATE monitor_chat_turns SET routing=coalesce(routing,'{}'::jsonb)||jsonb_build_object('facts',$5::jsonb)
      WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4`, [...owner(tx), turnId, JSON.stringify(facts)]);
    return !!saved.rowCount;
  });
  if (!recorded && linkIds(facts.baseline.live).length) throw new Error("FOLLOW_NOT_RECORDED");
}

/** The main thread's message with what changed for it; records the digests and the baseline on the turn. */
export async function withReplyFacts(tx: StoreTransaction, input: FactInput, message: string): Promise<string> {
  const facts = await replyFacts(tx, input);
  if (input.selected && !linkIds(facts.baseline.live).includes(input.selected)) throw new Error("FOLLOW_STALE");
  // R2-test F8: the main Bot's reply to this message tells the owner what the thread now carries.
  await recordFacts(tx, input.turnId, { carried: facts.main.carried, thread: facts.main.thread, baseline: facts.baseline, told: facts.planner.told });
  if (!facts.main.lines.length) return message;
  return `${message}${FACTS_NOTE}${facts.main.lines.map(l => "- " + l).join("\n")}）`;
}

/** Fixed lines for a reply whose facts changed while it was written (empty when nothing changed). */
export async function staleNotes(tx: StoreTransaction, input: FactInput, baseline: Record<string, unknown> | undefined): Promise<string[]> {
  if (!baseline) return [];
  const lines: string[] = [];
  for (const [i, p] of PROVIDERS.entries()) {
    if (!p.stale || !(p.name in baseline)) continue;
    lines.push(...await guarded(tx, p, i, () => p.stale!(tx, input, baseline[p.name]), p===live ? [CHECK_UNAVAILABLE] : [], input.turnId));
  }
  return lines;
}
export function withNotes(answer: string, notes: readonly string[]) {
  const notice = notes.find(n => n===DRAFT_WITHHELD || n===CHECK_UNAVAILABLE);
  return notice ? {answer:notice, blocked:true} : {answer:notes.length ? `${answer}\n\n${notes.join("\n")}` : answer, blocked:false};
}

/** runTurn, before a main-thread chat reply is saved: the turn's own baseline against now. */
export async function staleChatReply(tx: StoreTransaction, turnId: string, answer: string) {
  return (await checkedChatReply(tx,turnId,answer)).answer;
}
export function checkedChatReply(tx: StoreTransaction, turnId: string, answer: string) {
  return orNoLink(tx, "stale", {answer:CHECK_UNAVAILABLE,blocked:true}, async () => {
    const row = (await tx.query<{ chat: string; action: string | null; facts: TurnFacts | null; message: string }>(`SELECT chat_id AS chat,
        routing->>'action' AS action,routing->'facts' AS facts,message FROM monitor_chat_turns
      WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4`, [...owner(tx), turnId])).rows[0];
    if (!row || row.action !== "chat" || !row.facts?.baseline) return {answer,blocked:false};
    return withNotes(answer, await staleNotes(tx, { chatId: row.chat, turnId, message: row.message }, row.facts.baseline));
  });
}
