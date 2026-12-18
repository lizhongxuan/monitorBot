// The main Bot's display name (AssistantProfile.name, default "moni"). chat.ts
// injects the name stored by GET/PATCH /api/monitor/assistant; an empty name
// falls back to the default.
import { DEFAULT_ASSISTANT_NAME } from "../../../web/monitor/src/task-contract.ts";
export { DEFAULT_ASSISTANT_NAME };
export function botIdentity(name?: string) {
  return name?.normalize("NFKC").trim() || DEFAULT_ASSISTANT_NAME;
}

export function approvalMessage(name?:string) {
  return `${botIdentity(name)} 要用一个工具，等你决定。`;
}

const service = /(?:open[\s_-]*)?maus[\s_-]*bot/gi;
export function serviceText(text:string, name?:string) {
  return text.replace(service, () => name ? botIdentity(name) : "助手");
}

export function presentReply(answer:string, name?:string, source:"legacy"|"native"="legacy") {
  if (answer.endsWith("需要你确认本次工具调用。请在原应用审批后刷新回复。") ||
      answer === "此工具需要确认。请在 OpenMausBot 审批本次操作，再刷新回复。" ||
      answer === "这次操作需要你在 OpenMausBot 中确认权限。") return approvalMessage(name);
  if (answer === "OpenMausBot 检测到重复调用。请在原应用核对是否继续，再刷新回复。")
    return "检测到重复调用，等待确认。";
  if (answer === "目标等待处理，请在 OpenMausBot 中确认。") return "目标等待处理。";
  // Preserve generated content, including translations and quoted names.
  if (source==="native") return answer;
  const identity = botIdentity(name);
  const reply = answer.replace(/((?:^|[。！？!?\n])\s*(?:你好[，！!]\s*)?我是)\s*(?:[^，,。\n]{1,60}[，,]\s*)?(?:MonitorBot|(?:Open)?MausBot)\s*(?:的?\s*(?:对话助手|AI助手|助手))?(?=[，,。！!\s]|$)/gi,
    (_, start:string) => start + " " + identity);
  return serviceText(reply,identity);
}
