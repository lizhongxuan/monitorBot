// How a model choice reads in Bot 设置: the engine's own default, and thinking levels in Chinese.

/** "agent-default" is the engine's own setting (for Kiro: whatever Kiro itself is set to). */
export const modelName = (id: string, label?: string) => id === "agent-default" ? "默认模型" : label && label !== id ? label : id;

const LEVELS: Record<string, string> = {
  none: "不思考", off: "不思考", minimal: "最低", low: "低", medium: "中", high: "高", xhigh: "很高", max: "最高", ultra: "超高", default: "默认",
};
/** UI P2-2: the executor's English service names, said as the design draft says them. */
export function engineName(name: string): string {
  if (/openai[\s-]*compat(ible)?/i.test(name)) return "OpenAI 兼容";
  if (/^other$/i.test(name.trim())) return "其他服务";
  if (/^kiro$/i.test(name.trim())) return "Kiro";
  return name;
}

/**
 * Final verify P2-1: one way to say a model everywhere (上游会话, Bot 设置, the design draft):
 * "Kiro · claude-sonnet-5.5 · 高", "OpenAI 兼容 · deepseek-chat". A level is named only when one is set.
 */
export function modelLine(engine: string, model: string, intensity = "", modelLabel?: string): string {
  return [engineName(engine), modelName(model, modelLabel), ...(intensity ? [levelName(intensity)] : [])].filter(Boolean).join(" · ");
}

/** "variant:high" / "effort:high" -> "高"; "" -> "默认". Unknown levels keep their id. */
export function levelName(intensity: string): string {
  if (!intensity) return "默认";
  const value = intensity.slice(intensity.indexOf(":") + 1);
  return LEVELS[value.toLowerCase()] ?? value;
}
