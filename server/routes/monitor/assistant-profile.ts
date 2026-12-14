const introduction = "我是 MonitorBot，你的企业监控助手。可以直接和我聊天，也可以让我查告警、核对证据、跟进长任务或设置持续监控。";
const model = "我是 MonitorBot。当前对话没有提供可核实的模型版本。";
const english = "I'm MonitorBot, your monitoring assistant. I can answer questions, check alerts and evidence, track tasks, and help set up monitoring.";

// Product identity belongs to this workspace. Match only a standalone question.
// Quoted text, translation requests and compound questions remain normal chat.
export function profileAnswer(message: string): string | undefined {
  const input = message.normalize("NFKC").trim().replace(/[\s，,。!？?、~！'’]+/g, "")
    .replace(/^(?:你好|您好|请问|请|能否|可以|麻烦|能不能|能|嗨)+/, "")
    .replace(/[吗呢呀啊吧嘛]+$/, "");
  const firstUse = input.replace(/^(?:我)?(?:是)?(?:第一次|首次|刚开始)(?:使用|用|来)(?:你|这个助手|MonitorBot)?/i, "");
  if (/^(?:你|您)?(?:都)?(?:能|可以|会)(?:帮我|为我|替我)?(?:做什么|干嘛|做啥|干什么|做些什么|做哪些事|做点什么)$/.test(firstUse)
      || /^(?:怎么用|如何使用)(?:你|这个助手|MonitorBot)?$/i.test(firstUse)) {
    return introduction + "可以先问“现在有哪些未关闭的告警？”，也可以直接发来要我整理的文字。";
  }
  if (/^(?:whoareyou|whatsyourname|whatisyourname|introduceyourself)$/i.test(input)) return english;
  if (/^(?:你|您)(?:是|用|使用|用的|使用的|的底层是|背后是|用的是|使用的是)?(?:什么|哪个|哪款|哪种)(?:大语言|语言|大|AI)?模型$/i.test(input)) return model;
  if (/^(?:[你您](?:到底|究竟)?是谁|你是什么|你是(?:个)?(?:什么|哪个|哪种)(?:机器人|助手|AI|Bot|工具)|你叫什么(?:名字)?|你是(?:谁啊|哪位|MonitorBot|OpenMausBot)|你是干什么的|你是谁你能干嘛|你的(?:名字|身份)(?:是)?(?:什么|谁)|(?:请你|你)?(?:介绍(?:一下|下)?(?:你自己|自己|你)|自我介绍(?:一下|下)?)|你(?:都)?(?:能|可以|会)(?:做什么|干嘛|做啥|干什么)|你有什么功能|你是谁你能做什么|你是谁能做什么)$/i.test(input)) return introduction;
}

// The service may identify itself in a legacy answer or after a delayed reply.
// Never edit the user's message, the raw audit record, or a discussion of other software.
export function presentReply(message: string, answer: string) {
  if (!/open[\s_-]*maus[\s_-]*bot/i.test(answer)) return answer;
  const own = profileAnswer(message);
  if (own) return own;
  if (/你(?:到底|究竟)?是谁|介绍.{0,4}自己|你的身份|你的名字|你叫什么|你是.{0,16}(?:助手|机器人|bot)|你.{0,6}模型|who are you|introduce yourself/i.test(message)
      && !/翻译|引用|改写|写一|讨论/.test(message)) {
    return /who are you|introduce yourself/i.test(message) ? english : introduction;
  }
  return answer;
}
