// Memory line L2 (docs/个人助理/MonitorBot记忆与学习设计方案.md §1, §4.1, §5.1; prompt doc §6.2, §6.6): what the server
// does for memory on the planner's side. A few narrow sentences (叫我 X, 我叫什么, 你知道我是谁) are known before the planner
// is asked and answered here with a template, no model call. The planner's remember / forget / recall are done here too:
// the planner names the action, the server does it through L1 (server/monitor/memory/owner-memory.ts) and writes the reply.
// Nothing here says 记住了 unless L1 wrote the row (R0a: 「记下了：你不吃香菜」 with nothing saved).
import { forget, forgotReceipt, MEMORY_LINES, ownerCard, recall, remember } from "../../monitor/memory/owner-memory.ts";
import type { StoreTransaction } from "../../monitor/store/types.ts";
import { NOT_PRIVATE, type PlannedItem } from "./turn-decision.ts";
import { SENSITIVE, type Sensitive } from "../../monitor/memory/preferences.ts";

export type Shortcut = { kind: "name"; name: string } | { kind: "whoami" } | { kind: "recall"; who: boolean; focus: boolean };

const owner = (tx: StoreTransaction) => [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId];
const scoped = "organization_id=$1 AND project_id=$2 AND user_id=$3";

// ----- the narrow sentences (§1: 认不准的照旧交给规划器) -----

const END = /[\s。.!！~～]+$/;
const POLITE = /[，,\s]*(?:好吗|好不好|行吗|行不行|可以吗|好嘛|谢谢|谢了)[？?。.!！~～\s]*$/;
const REMEMBER_HEAD = /^(?:请|麻烦你?)?(?:你)?(?:帮我)?(?:要)?(?:记住|记一下|记着|记好|记得)(?:了|啊|哦|喔)?[，,：:、\s]*/;
const REMEMBER_TAIL = /[，,、\s]*(?:你)?(?:要)?(?:记住|记一下|记着|记好|记得)(?:了|啊|哦|喔|吧)?$/;
const NAME = "([^\\s，,。.!！?？、；;：:「」“”\"'（）()]{1,8}?)";
const CALL_TAIL = "(?:就行|就好|就可以了?|好了|吧|啊|呀|哦)?";
const CALLED = [
  // 你叫我李老板 / 以后都叫我李老板 / 称呼我王总就行
  new RegExp(`^(?:你)?(?:以后|今后|往后|从现在起|从今天起|从此)?(?:就|都|也)?(?:就|都)?(?:叫|称呼|喊|称)我(?:为|作|做)?${NAME}${CALL_TAIL}$`),
  // 其实我姓王，以后叫我王总
  new RegExp(`^(?:其实)?我姓[^\\s，,。]{1,2}[，,\\s]*(?:你)?(?:以后)?(?:就|都)?(?:叫|称呼|喊)我${NAME}${CALL_TAIL}$`),
  // 别叫我李老板了，叫我王总
  new RegExp(`^(?:别|不要|不用)(?:再)?(?:叫|称呼|喊)我[^，,。]{1,8}了?[，,\\s]*(?:以后)?(?:就|都)?(?:叫|称呼|喊)我${NAME}${CALL_TAIL}$`),
  // 我叫张三 / 我的名字是张三
  new RegExp(`^(?:我叫|我的名字(?:是|叫))${NAME}$`),
  // 希望被称为周老师 / 我想你叫我周老师 (L1a recheck)
  new RegExp(`^(?:我)?(?:希望|想)(?:你)?(?:以后)?(?:被称为|被称呼为|被叫做?|称呼我为?|叫我)${NAME}${CALL_TAIL}$`),
];
// shortcut: words that make 「叫我 X」 something else (a wake-up call, a question, a task); widen when the real chain shows one.
const NOT_A_NAME = /什么|啥|谁|哪|怎么|吗|呢|起床|起来|吃饭|开会|睡觉|过来|回来|下班|上班|一声|一下|去|来|看|做|帮|给|把|的|时候|点钟|提醒|你|您|他|她|我|好听/;
// Not 么: 什么 ends with it.
const ASK_TAIL = /(?:吗|嘛|呢|啊|呀|来着)+$/;
const WHOAMI = [/^(?:那)?(?:你)?(?:还)?(?:知道|记得|晓得)?我(?:叫什么|叫啥)(?:名字)?$/, /^我是谁$/];
const WHO = [
  /^(?:那)?(?:你)?(?:是)?(?:真的|真)?(?:一点儿?|一点点|根本|完全)?(?:都|也)?(?:不)?(?:知道|记得|晓得|认识|清楚)我是(?:谁|哪位|什么人)$/,
  /^(?:你)?(?:都|还)?(?:记得|记住了|记着|知道)(?:些)?(?:关于)?我(?:的)?(?:什么|哪些|些什么)(?:事|事情|东西)?$/,
  /^(?:你)?(?:还)?认识我$/,
];
const FOCUS = /^(?:你)?(?:知道)?我(?:在|平时|一般)?(?:关注|关心)(?:着)?(?:什么|哪些)(?:事|事情|东西)?$/;

function plain(message: string) {
  return message.normalize("NFKC").trim().replace(POLITE, "").replace(END, "").replace(REMEMBER_HEAD, "").replace(REMEMBER_TAIL, "").replace(END, "");
}

/** One of the narrow sentences, or undefined: everything else (a guess, a task, a second request) goes to the planner. */
export function shortcutOf(message: string): Shortcut | undefined {
  if (message.length > 120 || /假如|假设|如果|要是|比如/.test(message)) return;
  const s = plain(message);
  for (const re of CALLED) {
    const name = re.exec(s)?.[1];
    if (name && !NOT_A_NAME.test(name) && !/^\d+$/.test(name)) return { kind: "name", name };
  }
  // Questions: every clause is one of them (the owner's screenshot asks two at once).
  const clauses = message.normalize("NFKC").split(/[。！!？?，,；;\n]+/).map(c => c.trim().replace(ASK_TAIL, "")).filter(Boolean);
  if (!clauses.length) return;
  let whoami = false, who = false, focus = false;
  for (const c of clauses) {
    if (WHOAMI.some(re => re.test(c))) whoami = true;
    else if (WHO.some(re => re.test(c))) who = true;
    else if (FOCUS.test(c)) focus = true;
    else return;
  }
  return who || focus ? { kind: "recall", who: who || whoami, focus } : { kind: "whoami" };
}

/**
 * The owner's own words told back to them (L3 check §6: 「记下了，我不吃香菜」): the 记住 that asked for it goes, 我 and 你
 * swap (the owner's 我 is moni's 你).
 */
export function toYou(quote: string) {
  const s = quote.normalize("NFC").trim().replace(END, "").replace(REMEMBER_HEAD, "").replace(REMEMBER_TAIL, "").replace(END, "");
  return s.replace(/[我你您]/g, w => (w === "我" ? "你" : "我"));
}

// ----- the templates (prompt doc §6.6) -----

/** 我叫什么: the name, or that it was never said. */
export async function nameAnswer(tx: StoreTransaction) {
  const name = (await ownerCard(tx)).card.主人的称呼;
  return name ? `你叫${name}。` : MEMORY_LINES.noName;
}

/** 你知道我是谁 / 你记得我什么 / 我关注什么: what is kept, from L1's recall (the settings page counts the same rows). */
export async function recallAnswer(tx: StoreTransaction, { who, focus }: { who: boolean; focus: boolean }) {
  const { lines, counts } = await recall(tx);
  const followed = lines.filter(l => l.startsWith("关注："));
  if (!who) return followed.length ? "你让我记着的：\n" + followed.map(l => "- " + l.slice(3)).join("\n") : "你还没让我记着关注什么。";
  if (!counts.active) return "我还没记住关于你的事。你想让我怎么称呼你？";
  return "我记着这些：\n" + lines.map(l => "- " + l).join("\n") + (counts.name ? "" : "\n你还没告诉我怎么称呼你。") +
    (focus && !counts.focus ? "\n关注的事你还没让我记。" : "");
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
  for (const planned of items.slice(0, 3)) {
    // L1a rechecks: the planner's label goes to L1, which refuses 健康 / 家庭 / 钱 while D6 is refuse. 无 goes as is once
    // L1 knows it (its fourth round); until then it is left off, so the word list decides as before.
    const { sensitive, ...rest } = planned;
    const item = sensitive === NOT_PRIVATE && !(SENSITIVE as readonly string[]).includes(NOT_PRIVATE) ? rest
      : { ...rest, ...(sensitive ? { sensitive: sensitive as Sensitive } : {}) };
    const out = await saving(tx, () => remember(tx, { items: [item], chatId: row.chat_id, turnId: row.id, message: row.message, by: "chat" }));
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

/**
 * The narrow sentences, done before the planner is asked (concurrent-messages.ts inspect). Not while the owner may be
 * answering a question (a task waiting on them, or moni's last turn asked one): 「我叫张三」 is then the answer.
 */
export async function memoryShortcut(tx: StoreTransaction, row: { id: string; chat_id: string; message: string }):
    Promise<{ answer: string; action: string } | undefined> {
  const short = shortcutOf(row.message);
  if (!short) return;
  const asked = await tx.query(`SELECT 1 FROM monitor_tasks WHERE ${scoped} AND (parent_chat_id=$4 OR (chat_id=$4 AND owner_kind='sub'))
      AND status='NEEDS_CONFIRM'
    UNION ALL SELECT 1 FROM (SELECT routing->>'action' AS action FROM monitor_chat_turns WHERE ${scoped} AND chat_id=$4
      AND seq<(SELECT seq FROM monitor_chat_turns WHERE id=$5) ORDER BY seq DESC LIMIT 1) last WHERE action='clarifying' LIMIT 1`,
    [...owner(tx), row.chat_id, row.id]);
  if (asked.rowCount) return;
  if (short.kind === "whoami") return { answer: await nameAnswer(tx), action: "recall" };
  if (short.kind === "recall") return { answer: await recallAnswer(tx, short), action: "recall" };
  const kept = await rememberItems(tx, row, [{ kind: "name", topic: "称呼", value: short.name, quote: row.message.trim() }]);
  // Refused without a line (a guess, a one-off, words not matched): the planner reads it as usual.
  return kept.answer ? { answer: kept.answer, action: "remember" } : undefined;
}
