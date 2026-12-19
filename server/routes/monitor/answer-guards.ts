// Memory line L2, the L3 check's findings (reports/memory-v1/L3-check.md §2, §6): what the routing planner's direct answer
// may not say, checked by the server, and the one kind of message it may not keep for itself.
// shortcut: fixed word lists, as claimsMemory and claimsControl; widen them when the real chain shows another wording.

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const SENTENCE = /[^。！？!?\n]*[。！？!?\n]?/g;

/**
 * Item 1: the assistant's own name given to the owner or the owner's account (「我服务的账号昵称是 moni」「先当你是「moni」本人」
 * 「你叫 moni」「moni 的用户」). The assistant saying it is moni is fine.
 */
export function ownsName(text: string, name: string) {
  const n = escape(name.trim());
  if (!n) return false;
  const q = "[「“\"『]?\\s*";
  return new RegExp(`(?:你|您)(?:就|本人)?(?:是|叫|叫做|的名字(?:是|叫))\\s*${q}${n}|当你是\\s*${q}${n}` +
    `|(?:账号|帐号|用户名|昵称|显示(?:的)?(?:名字|名称|名)|登录名)[^。！？!?\\n]{0,10}${n}` +
    `|${n}\\s*[」”"』]?\\s*(?:本人|的用户|用户|的主人)`, "i").test(text);
}

const ENGINE = /OpenMausBot|OpenCode|DeepSeek|\bOMB\b/i;
const ASKS_ENGINE = /引擎|模型|程序|软件|跑在|底层|技术|OpenMausBot|OpenCode|DeepSeek|OMB/i;
/** Item 5: an engine or model named in an answer to a message that did not ask about it (「只知道你在用 OpenMausBot」). */
export function namesEngine(message: string, text: string) {
  return ENGINE.test(text) && !ASKS_ENGINE.test(message);
}

/** The answer without the sentences that fail the test; "" when none is left. */
export function withoutSentences(text: string, bad: (sentence: string) => boolean) {
  return (text.match(SENTENCE) ?? []).filter(s => s.trim() && !bad(s)).join("").trim();
}

const FILE_WORD = "(?:文件|文档|表格|CSV|Excel|xlsx|PDF|Markdown|json|txt|网页|页面)";
const MAKES_FILE = new RegExp(`(?:做成|写成|整理成|存成|保存成|保存为|导出成?|生成|输出成?|弄成|转成|写到|存到|放到)(?:一个|一份|个|份)?[^，。,；;\\n]{0,12}?${FILE_WORD}`, "i");
const NAMED_FILE = /(?:写|做|建|创建|生成|导出|整理|输出)[^，。,；;\n]{0,12}?\b[\w-]+\.(?:csv|json|md|txt|xlsx|docx|pdf|html)\b/i;
const TALKS = /什么|怎么|如何|为什么|区别|是不是|会不会|能不能|如果|假如|要是|比如|[吗嘛？?]\s*$/;
/**
 * Item 3: the owner asks for a file (「……的清单，做成文件」「写一个 readme.md」). That is handed over, never answered in chat
 * (handover-said r4 and handover-settings r3 went to the main Bot, which made its task in the main session).
 */
export function asksFile(message: string) {
  return !TALKS.test(message) && (MAKES_FILE.test(message) || NAMED_FILE.test(message));
}
