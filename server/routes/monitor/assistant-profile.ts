// The main Bot's display name (AssistantProfile.name, default "moni"). chat.ts
// injects the name stored by GET/PATCH /api/monitor/assistant; an empty name
// falls back to the default.
import { DEFAULT_ASSISTANT_NAME } from "../../../web/monitor/src/task-contract.ts";
export { DEFAULT_ASSISTANT_NAME };
export function botIdentity(name?: string) {
  return name?.normalize("NFKC").trim() || DEFAULT_ASSISTANT_NAME;
}

export function approvalMessage(name?:string) {
  return `${botIdentity(name)} 需要你确认本次工具调用。`;
}

export function profileAnswer(message: string, name?: string): string | undefined {
  const bot = botIdentity(name);
  const introduction = `我是 ${bot}，你的个人助理。你交代的事我会安排好、跟到底，进度随时能看；需要你拍板的，我会先问你。`;
  const model = `我是 ${bot}。当前对话没有提供可核实的模型版本。`;
  const english = `I'm ${bot}, your personal assistant. I'll organize what you hand me, follow it through, and ask you first when a decision is yours.`;
  const input = message.normalize("NFKC").trim().replace(/[\s，,。!？?、~！'’]+/g, "")
    .replace(/^(?:你好|您好|请问|请|能否|可以|麻烦|能不能|能|嗨)+/, "")
    .replace(/[吗呢呀啊吧]+$/, "");
  const firstUse = input.replace(/^(?:我)?(?:是)?(?:第一次|首次|刚开始)(?:使用|用|来)(?:你|这个助手|MonitorBot)?/i, "");
  if (/^(?:你|您)?(?:都)?(?:能|可以|会)(?:帮我|为我|替我)?(?:做什么|干嘛|做啥|干什么|做些什么|做哪些事|做点什么)$/.test(firstUse)
      || /^(?:怎么用|如何使用)(?:你|这个助手|MonitorBot)?$/i.test(firstUse)) {
    return introduction + "有事直接交代给我就行。";
  }
  if (/^(?:whoareyou|whatsyourname|whatisyourname|introduceyourself)$/i.test(input)) return english;
  if (/^(?:你|您)(?:是|用|使用|用的|使用的|的底层是|背后是|用的是|使用的是)?(?:什么|哪个|哪款|哪种)(?:大语言|语言|大|AI)?模型$/i.test(input)) return model;
  if (/^(?:[你您](?:到底|究竟)?是谁|你是什么|你是(?:个)?(?:什么|哪个|哪种)(?:机器人|助手|AI|Bot|工具)|你叫什么(?:名字)?|你是(?:谁啊|哪位|MonitorBot|OpenMausBot)|你是干什么的|你是谁你能干嘛|你的(?:名字|身份)(?:是)?(?:什么|谁)|(?:请你|你)?(?:介绍(?:一下|下)?(?:你自己|自己|你)|自我介绍(?:一下|下)?)|你(?:都)?(?:能|可以|会)(?:做什么|干嘛|做啥|干什么)|你有什么功能|你是谁你能做什么|你是谁能做什么)$/i.test(input)) return introduction;
}

// Keep product names in user questions and quoted material. Only rewrite the
// assistant's introduction and service-generated messages, never the stored text.
const service = /(?:open[\s_-]*)?maus[\s_-]*bot/gi;
export function serviceText(text:string, name?:string) {
  return text.replace(service, () => name ? botIdentity(name) : "助手");
}

export function presentReply(message:string, answer:string, name?:string) {
  if (answer.endsWith("需要你确认本次工具调用。请在原应用审批后刷新回复。") ||
      answer === "此工具需要确认。请在 OpenMausBot 审批本次操作，再刷新回复。" ||
      answer === "这次操作需要你在 OpenMausBot 中确认权限。") return approvalMessage(name);
  if (answer === "OpenMausBot 检测到重复调用。请在原应用核对是否继续，再刷新回复。")
    return "检测到重复调用，等待确认。";
  if (answer === "目标等待处理，请在 OpenMausBot 中确认。") return "目标等待处理。";
  const own = profileAnswer(message,name);
  if (own && /^(?:我是\s*MonitorBot[，。]|I'm MonitorBot\b|我是\s*OpenMausBot)/i.test(answer)) return own;
  if (!own && /翻译|引用|改写|写一|讨论|(?:open[\s_-]*)?maus[\s_-]*bot/i.test(message)) return answer;
  const identity = botIdentity(name);
  const reply = answer.replace(/((?:^|[。！？!?\n])\s*(?:你好[，！!]\s*)?我是)\s*(?:[^，,。\n]{1,60}[，,]\s*)?(?:MonitorBot|(?:Open)?MausBot)\s*(?:的?\s*(?:对话助手|AI助手|助手))?(?=[，,。！!\s]|$)/gi,
    (_, start:string) => start + " " + identity);
  return serviceText(reply,identity);
}
