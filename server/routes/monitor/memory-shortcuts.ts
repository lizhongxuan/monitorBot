// Only apply typed model requests. Receipts reflect the actual result of the memory store.
import { forget, forgotReceipt, MEMORY_LINES, recall, remember } from "../../monitor/memory/owner-memory.ts";
import type { StoreTransaction } from "../../monitor/store/types.ts";
import type { PlannedItem } from "./turn-decision.ts";

const END = /[\s。.!！~～]+$/;
const REMEMBER_HEAD = /^(?:请|麻烦你?)?(?:你)?(?:帮我)?(?:要)?(?:记住|记一下|记着|记好|记得)(?:了|啊|哦|喔)?[，,：:、\s]*/;
const REMEMBER_TAIL = /[，,、\s]*(?:你)?(?:要)?(?:记住|记一下|记着|记好|记得)(?:了|啊|哦|喔|吧)?$/;
/**
 * The owner's own words told back to them (L3 check §6: 「记下了，我不吃香菜」): the 记住 that asked for it goes, 我 and 你
 * swap (the owner's 我 is moni's 你).
 */
export function toYou(quote: string) {
  const s = quote.normalize("NFC").trim().replace(END, "").replace(REMEMBER_HEAD, "").replace(REMEMBER_TAIL, "").replace(END, "");
  return s.replace(/[我你您]/g, w => (w === "我" ? "你" : "我"));
}

/** A write in its own savepoint, so a failed save is said plainly and the turn is still answered (§5.1). */
async function saving<T>(tx: StoreTransaction, work: () => Promise<T>): Promise<T | undefined> {
  await tx.query("SAVEPOINT memory_write");
  try {
    const out = await work();
    await tx.query("RELEASE SAVEPOINT memory_write");
    return out;
  } catch {
    await tx.query("ROLLBACK TO SAVEPOINT memory_write");
    return undefined;
  }
}

export interface Remembered {
  /** What moni says; absent when nothing was kept and nothing needs saying (the planner is asked once more). */
  answer?: string;
  saved: number;
  /** The planner's quote was not the owner's words (§7): never kept. */
  misquoted: boolean;
  failed: boolean;
}

/**
 * §5.1 记住: each item through L1 on its own (so each reply line belongs to its item). A name is said with L1's own reply;
 * anything else with the owner's words told back (toYou). The receipt line under it says what changed (撤回 is the
 * revoke card, which lists kept items). Refused items with a line (secret, private, full) are said; the rest are silent.
 */
export async function rememberItems(tx: StoreTransaction, row: { id: string; chat_id: string; message: string }, items: readonly PlannedItem[]): Promise<Remembered> {
  const said: string[] = [], receipts: string[] = [];
  let saved = 0, misquoted = false;
  for (const item of items.slice(0, 3)) {
    // A missing reading never grants permission to save contact details.
    const out = await saving(tx, () => remember(tx, { items: [{ contact: "无", ...item }], chatId: row.chat_id, turnId: row.id, message: row.message, by: "chat" }));
    if (!out) return { answer: MEMORY_LINES.failed, saved, misquoted, failed: true };
    for (const s of out.saved) {
      saved++;
      const words = toYou(item.quote);
      said.push(s.kind === "name" || !words || words.length > 80 ? s.reply : `记住了：${words}。`);
      receipts.push(s.receipt);
    }
    for (const r of out.refused) {
      if (r.why === "quote") misquoted = true;
      if (r.line && !said.includes(r.line)) said.push(r.line);
    }
  }
  return { ...(said.length ? { answer: [...said, ...receipts].join("\n") } : {}), saved, misquoted, failed: false };
}

const ALL = /全部|所有|一切|都忘|全忘/;
const FORGOT = MEMORY_LINES.forgot + "你说过的原话还在对话里。";
/**
 * §5.1 忘掉 (D5 A): one item named is forgotten and never told back; several are asked about by their labels (never their
 * values); none is said. 「全部忘掉」 needs the owner's yes on a card (L4, not built): until then the items are listed.
 */
export async function forgetWords(tx: StoreTransaction, row: { id: string; chat_id: string }, words: string, topic?: string):
    Promise<{ answer: string; action: "forget" | "clarifying" }> {
  if (ALL.test(words)) {
    const { lines } = await recall(tx);
    if (!lines.length) return { answer: MEMORY_LINES.none, action: "forget" };
    // shortcut: no 「全部忘掉」 card yet (L4); one at a time until it is built.
    return { answer: `要全部忘掉的话，先一条一条说吧：${[...new Set(lines.map(l => l.split("：")[0]))].join("、")}。`, action: "clarifying" };
  }
  const out = await saving(tx, () => forget(tx, { ...(topic ? { topic } : {}), quote: words, chatId: row.chat_id, turnId: row.id }));
  if (!out) return { answer: "这句没忘掉，存的时候出错了。再说一次就行。", action: "forget" };
  // L1 (357ba23): a forgotten item is on the revoke card for 7 days, so the receipt's 撤回 is true.
  if ("forgotten" in out) return { answer: [FORGOT, ...out.forgotten.map(forgotReceipt)].join("\n"), action: "forget" };
  if ("ambiguous" in out) return { answer: `对得上的有好几条：${[...new Set(out.ambiguous.map(i => i.label))].join("、")}。要忘掉哪一条？`, action: "clarifying" };
  return { answer: MEMORY_LINES.none, action: "forget" };
}
