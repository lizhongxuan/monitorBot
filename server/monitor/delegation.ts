// R5 line U (P0-1): one message in the main session that hands over several
// things ("帮我同时做三件事：1) …；2) …；3) 监控…") becomes one task per item,
// each in its own sub-session. Deterministic and local: no model call decides
// whether a message is work. Questions, examples and plain chat are never split.

import { requestIntent } from "../../web/monitor/src/request-intent.ts";

/**
 * task: a sub-Bot does it. monitor: a sub-Bot sets up a local check (test,
 * build, command) that the server then re-runs. demand (R5 merge): a business
 * data monitor ("监控支付接口 5 分钟失败 3 次") has no local command to re-run,
 * so it is registered as a monitor request (rules and collectors), exactly as
 * the same sentence on its own would be.
 */
export interface DelegatedItem { title: string; spec: string; kind: "task" | "monitor" | "demand"; everyMinutes?: number }
export interface Delegation { items: DelegatedItem[] }

// "1)" "1）" "1." "1、" "(1)" "（1）" "①" at the start of a line or after a separator.
const MARKER = /(^|[\n；;。，,：:！!\s])\s*(?:[(（]\s*([1-9])\s*[)）]|([1-9])\s*[)）.．、](?!\d)|([①②③④⑤⑥⑦⑧⑨]))\s*/g;
const CIRCLED = "①②③④⑤⑥⑦⑧⑨";
// The lead-in must hand over work; a question about a list is not a hand-over.
const HAND_OVER = /帮我|帮忙|麻烦|请你?|安排|交办|交代|同时|并行|分别|一起|做|办|处理|搞定|完成|跟进|几件事|件事|任务/;
const QUESTION = /[?？]|吗[。！!]*$|呢[。！!]*$|怎么|如何|为什么|为何|哪个|哪些|区别|是什么|什么是|能不能|可不可以|是否|举例|例如|比如|示例|步骤是/;
// A single hand-over: the "交代一件事" starter, or an explicit "交办：".
const SINGLE = /^(?:帮我安排一件事|安排一件事|交办一件事|交代一件事|交办|新任务)\s*[:：]\s*/;
const MONITOR = /^(?:请|帮我|麻烦)?\s*(?:持续|一直|定时|定期|长期)?\s*(?:监控|盯着|盯住|盯一下|看着|关注|观察|巡检)|持续(?:监控|关注|检查|观察)|一直盯|每隔?\s*\d+\s*(?:分钟|小时)/;
// A single message is a local monitor only when it says what on this machine to watch.
// R6 (real base): "每 2 分钟监控本机测试结果……" on its own went to the main Bot's chat instead of becoming a monitor.
const LOCAL_MONITOR = /^(?:请|帮我|麻烦)?\s*(?:每隔?\s*\d{1,4}\s*(?:分钟|小时)\s*)?(?:持续|一直|定时|定期)?\s*(?:监控|盯着|盯住|盯一下)(?:一下)?\s*(?:本机|这台电脑|本地|电脑上)?.{0,40}(?:测试|构建|编译|单测|用例|npm|pytest|脚本|命令)/;

// What makes a monitor item a local check the server can re-run.
const LOCAL_WORDS = /本机|这台电脑|本地|电脑上|测试|构建|编译|单测|用例|npm|pnpm|yarn|pytest|go test|cargo|脚本|命令|退出码|文件夹|目录/i;

/** A list item as a stand-alone instruction, so requestIntent reads it as one ("监控X" alone is not). */
export function demandText(item: string): string {
  return /^(?:请|帮我|麻烦|帮忙)/.test(item) ? item : "请" + item;
}

/** "每 5 分钟" / "每隔 2 小时" -> minutes (1-1440); undefined for the default. */
export function everyMinutes(text: string): number | undefined {
  const m = text.match(/每隔?\s*(\d{1,4})\s*(分钟|小时)/);
  if (!m) return;
  const n = Number(m[1]) * (m[2] === "小时" ? 60 : 1);
  return n >= 1 && n <= 1440 ? n : undefined;
}

function item(raw: string, context: string): DelegatedItem | undefined {
  const text = raw.trim().replace(/^[\s，,：:；;。]+/, "").replace(/[\s；;，,。]+$/, "").trim();
  if ([...text].length < 2) return;
  const monitor = MONITOR.test(text);
  const demand = monitor && !LOCAL_WORDS.test(text) && !!requestIntent(demandText(text));
  const every = monitor && !demand ? everyMinutes(text) : undefined;
  return { title: text, spec: context ? `${text}\n\n（同一次交代里的背景：${context}）` : text,
    kind: demand ? "demand" : monitor ? "monitor" : "task", ...(every ? { everyMinutes: every } : {}) };
}

/**
 * The items one main-session message hands over, or undefined when it is not
 * a hand-over (then the main Bot answers it as before). A list needs at least
 * two items numbered from 1 in order and a lead-in that hands over work.
 */
export function splitDelegation(message: string): Delegation | undefined {
  const text = message.trim();
  if (!text || text.length > 4000) return;
  const single = text.match(SINGLE);
  if (single) {
    const one = item(text.slice(single[0].length), "");
    return one ? { items: [one] } : undefined;
  }
  const marks: { at: number; end: number; n: number }[] = [];
  for (const m of text.matchAll(MARKER)) {
    const n = m[2] ? Number(m[2]) : m[3] ? Number(m[3]) : CIRCLED.indexOf(m[4]!) + 1;
    // Only the next number in sequence counts; "1. 2. 3." inside an item is text.
    if (n !== marks.length + 1) continue;
    marks.push({ at: m.index! + m[1]!.length, end: m.index! + m[0].length, n });
  }
  if (marks.length < 2) {
    if (LOCAL_MONITOR.test(text) && !QUESTION.test(text)) {
      const one = item(text, "");
      return one ? { items: [{ ...one, kind: "monitor" }] } : undefined;
    }
    return;
  }
  const lead = text.slice(0, marks[0]!.at).trim();
  if (!HAND_OVER.test(lead) || QUESTION.test(lead)) return;
  const items: DelegatedItem[] = [];
  // The lead-in is shared background when it says more than "帮我同时做三件事".
  const context = lead.replace(/^(?:你好|moni)?[，,\s]*/i, "")
    .replace(/(?:请你?|帮我|帮忙|麻烦你?)?\s*(?:同时|并行|分别|一起)?\s*(?:做|办|处理|安排|完成)?\s*(?:这|以下|下面)?\s*(?:[一二两三四五六七八九十\d]+\s*)?(?:件事|项|个任务|件)?\s*[:：]?\s*$/, "").trim();
  for (let i = 0; i < marks.length; i++) {
    const one = item(text.slice(marks[i]!.end, marks[i + 1]?.at ?? text.length), context);
    if (!one) return;
    items.push(one);
  }
  return { items: items.slice(0, 9) };
}
