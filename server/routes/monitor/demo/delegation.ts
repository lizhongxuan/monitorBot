import { trimRequest } from "../../../monitor/task-handoff.ts";
// Scripted offline demo only. Personal conversations use the main Bot.
import { requestIntent } from "./request-intent.ts";
import { HAND_OVER_STARTER } from "../../../monitor/tasks.ts";

/**
 * task: a sub-Bot does it. monitor: a sub-Bot sets up a local check (test,
 * build, command) that the server then re-runs. demand (R5 merge): a business
 * data monitor ("监控支付接口 5 分钟失败 3 次") has no local command to re-run,
 * so it is registered as a monitor request (rules and collectors), exactly as
 * the same sentence on its own would be.
 */
export interface DelegatedItem { title: string; spec: string; kind: "task" | "monitor" | "demand"; everyMinutes?: number }
export interface Delegation { items: DelegatedItem[]; tooMany?: number }

// "1)" "1）" "1." "1、" "(1)" "（1）" "①" at the start of a line or after a separator. R6 P2-4: up to two digits ("10)").
const MARKER = /(^|[\n；;。，,：:！!\s])\s*(?:[(（]\s*([1-9]\d?)\s*[)）]|([1-9]\d?)\s*[)）.．、](?!\d)|([①②③④⑤⑥⑦⑧⑨⑩⑪⑫]))\s*/g;
const CIRCLED = "①②③④⑤⑥⑦⑧⑨⑩⑪⑫";
/** R6 P2-4: one message hands over at most this many things; more is refused with a plain line, never merged. */
export const MAX_ITEMS = 12;
// R6 P1-2: the lead-in must hand over several pieces of work in so many words
// ("帮我同时做两件事", "分别处理", "交办：", "安排这些任务"). "请/做/办" alone is not
// enough: "请总结下面两点：1. 2." is a question to answer, not two tasks.
const HAND_OVER = /(?:做|办|处理|安排|跟进|搞定|完成|交给你|交代|交办)\s*(?:这|以下|下面|如下)?\s*(?:[一二两三四五六七八九十\d]+|几)\s*(?:件事|件任务|项任务|个任务|件)|几件事|(?:同时|并行|分别|一起)\s*(?:做|办|处理|跟进|完成|进行|安排)|交办|交代(?:一下)?(?:这些|以下|下面)|(?:这些|以下|下面|几个)任务/;
// An answer-type request about a list (summarise, explain, translate, compare ...) is never split.
const ANSWER_VERBS = /总结|概括|归纳|解释|翻译|对比|比较|列出|列举|介绍|说明|分析|评价|点评|讲讲|讲解|说说|告诉我|写一?段|润色|改写/;
const QUESTION = /[?？]|吗[。！!]*$|呢[。！!]*$|怎么|如何|为什么|为何|哪个|哪些|区别|是什么|什么是|能不能|可不可以|是否|举例|例如|比如|示例|步骤是/;
const MONITOR = /^(?:请|帮我|麻烦)?\s*(?:持续|一直|定时|定期|长期)?\s*(?:监控|盯着|盯住|盯一下|看着|关注|观察|巡检)|持续(?:监控|关注|检查|观察)|一直盯|每隔?\s*\d+\s*(?:分钟|小时)/;
// A single message is a local monitor only when it says what on this machine to watch.
// R6 (real base): "每 2 分钟监控本机测试结果……" on its own went to the main Bot's chat instead of becoming a monitor.
const LOCAL_MONITOR = /^(?:请|帮我|麻烦)?\s*(?:每隔?\s*\d{1,4}\s*(?:分钟|小时)\s*)?(?:持续|一直|定时|定期)?\s*(?:监控|盯着|盯住|盯一下)(?:一下)?\s*(?:本机|这台电脑|本地|电脑上)?.{0,40}(?:测试|构建|编译|单测|用例|npm|pytest|脚本|命令)/;

// R7 (user run 2026-12-16): one thing to do with hands (code, files, commands, a
// long job) is a task in its own sub-session, never work the main Bot does in
// the main session. "帮我开发一个五子棋小游戏" went to the main Bot, which wrote
// the file in the main session. A request is work when a making verb names
// something to make, a command, or a local file; questions and text answers stay.
const DO_VERB = /开发|编写|写|做|实现|搭建|生成|创建|新建|制作|修复|修一下|修好|重构|部署|安装|运行|跑|执行|导出|导入|转换|迁移|升级|配置|打包|编译|构建|下载|批量|改|优化|整理|补/;
const ARTIFACT = /小游戏|游戏|网页|页面|网站|前端|后端|应用|app\b|小程序|程序|软件|脚本|工具|插件|扩展|项目|工程|代码|函数|接口|api\b|服务|系统|文件|文件夹|目录|表格|excel|csv|ppt|pdf|demo|原型|组件|爬虫|机器人|测试|单测|用例|bug|报错|仓库|分支|数据库|命令|镜像|容器|图表|报表|周报|日报|图片|视频|订单|数据|h5|\.(?:html?|jsx?|tsx?|py|csv|json|md|txt|xlsx?|docx?|sh)\b/i;
const COMMAND = /(?:^|\s)(?:npm|pnpm|yarn|npx|pytest|git|docker|make|cargo|go|python3?|node|bash|sh)\s+\S/;
const LOCAL_PATH = /(?:^|[\s：:「“"'(（])(?:~|\/Users|\/home|\/tmp|\.{1,2})\//;
// A question or an answer in words. "能不能帮我做个X" asks for the work, not about it.
// Retest P2-N1: 对比/比较 left here so "写一个数据源对比的脚本" (对比 modifies the artifact, not a question) no
// longer reads as an answer request. A pure "帮我对比 A 和 B" has no making-verb + artifact pair, so the build
// check below still keeps it with the main Bot.
const ASKING = /[?？]|吗|呢|么|怎么|怎样|如何|为什么|为何|是什么|什么是|哪个|哪些|哪里|区别|能不能|可不可以|可以吗|是否|有没有|推荐|介绍|解释|讲讲|讲解|说说|告诉我|建议|意见|思路|原理|教程|教我|学习|看看|了解|查一?下|搜/;
const POLITE = /^(?:你)?(?:能不能|能否|可不可以|可以|能)\s*(?:帮我|帮忙|给我)/;
const WORDS_ONLY = /写(?:一|几|个)?\s*(?:段|篇|首|句|封|份)?\s*(?:话|文案|介绍|说明|总结|摘要|诗|故事|笑话|标语|口号|邮件|信)|总结|概括|归纳|翻译|润色|改写|起个?名|取名|文案|标语|口号|诗|故事|笑话|计划|方案|思路|大纲/;

// Retest P2-N1: telling MonitorBot about itself is the main Bot's job (a sub-Bot sent it has none of its tools), but
// the earlier net also caught genuine build requests that merely mention a MonitorBot word ("写一个提醒喝水的网页").
// MANAGE_SELF names the real MonitorBot entities and always stays with the main Bot. MANAGE_CONCEPT are the words
// that mark a management request only when nothing concrete is being built. BUILD_ARTIFACT is a real deliverable
// (a page, a script, a file) that makes a message a task even when it also names a concept ("数据源对比的脚本").
const MANAGE_SELF = /moni_(?:find|call)|\bmoni\b|子\s*bot|主\s*bot/i;
const MANAGE_CONCEPT = /规则|采集器|数据源|来源|授权|权限|偏好|设置|提醒|通知|告警|监控项|接口登记/i;
const BUILD_ARTIFACT = /网页|页面|网站|前端|后端|小程序|软件|脚本|插件|扩展|工程|代码|函数|文件|文件夹|目录|表格|excel|csv|ppt|pdf|demo|原型|组件|爬虫|单元?测试|用例|仓库|分支|镜像|容器|图表|报表|周报|日报|图片|视频|h5|游戏|小游戏|\.(?:html?|jsx?|tsx?|py|csv|json|md|txt|xlsx?|docx?|sh)\b/i;
/** R7: one main-session message that asks for hands-on work (a task), not an answer. */
export function workRequest(message: string): boolean {
  const text = message.trim();
  if (!text || text.length > 2000) return false;
  const polite = POLITE.test(text);
  // "能不能帮我做个五子棋？" keeps its work; the question words after the polite lead-in still count.
  const body = polite ? text.replace(POLITE, "").replace(/[吗呢?？。！!\s]+$/, "") : text;
  if (ASKING.test(body) || WORDS_ONLY.test(body)) return false;
  if (COMMAND.test(body) && /运行|跑|执行|run/i.test(body)) return true;
  if (LOCAL_PATH.test(body) && DO_VERB.test(body)) return true;
  // Retest P1-E / P2-N1: a message about MonitorBot's own moni, sub- or main Bot stays with the main Bot.
  if (MANAGE_SELF.test(body)) return false;
  // The verb must come before the thing it makes ("帮我开发一个五子棋小游戏"), within one clause.
  // This shortcut only handles direct imperatives. Mentioning an action inside
  // background material is not a delegation. Leave it in the main conversation.
  const command = body.replace(/^(?:请|麻烦)?\s*(?:帮我|帮忙|给我)?\s*/, "");
  if (DO_VERB.exec(command)?.index !== 0) return false;
  const clause = command.split(/[。；;！!\n]/)[0]!;
  // A genuine deliverable to build is a task even if it names a MonitorBot concept ("写一个数据源对比的脚本").
  if (BUILD_ARTIFACT.test(clause)) return true;
  // A plain management request ("配置一下数据源", "把规则阈值改成 5") builds nothing: the main Bot handles it.
  if (MANAGE_CONCEPT.test(body)) return false;
  return ARTIFACT.test(clause);
}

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
  const text = trimRequest(trimRequest(raw).replace(/^[\s，,：:；;。]+/, "").replace(/[；;，,。]+$/, ""));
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
  const text = trimRequest(message);
  if (!text || text.length > 4000) return;
  // A single hand-over: the "交代一件事" starter, or an explicit "交办：".
  const single = text.match(HAND_OVER_STARTER);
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
    // R7: a single piece of hands-on work. A monitor or a business data request keeps its own path.
    if (!MONITOR.test(text) && !requestIntent(text) && workRequest(text)) {
      const one = item(text, "");
      return one ? { items: [{ ...one, kind: "task" }] } : undefined;
    }
    return;
  }
  const lead = text.slice(0, marks[0]!.at).trim();
  if (!HAND_OVER.test(lead) || QUESTION.test(lead) || ANSWER_VERBS.test(lead)) return;
  if (marks.length > MAX_ITEMS) return { items: [], tooMany: marks.length };
  const items: DelegatedItem[] = [];
  // The lead-in is shared background when it says more than "帮我同时做三件事".
  const context = lead.replace(/^(?:你好|moni)?[，,\s]*/i, "")
    .replace(/(?:请你?|帮我|帮忙|麻烦你?)?\s*(?:同时|并行|分别|一起)?\s*(?:做|办|处理|安排|完成)?\s*(?:这|以下|下面)?\s*(?:[一二两三四五六七八九十\d]+\s*)?(?:件事|项|个任务|件)?\s*[:：]?\s*$/, "").trim();
  for (let i = 0; i < marks.length; i++) {
    const one = item(text.slice(marks[i]!.end, marks[i + 1]?.at ?? text.length), context);
    if (!one) return;
    items.push(one);
  }
  return { items };
}
