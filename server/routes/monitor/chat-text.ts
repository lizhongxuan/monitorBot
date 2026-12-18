import { redactSecrets } from "./shared.ts";

// Only assistant text belongs here. A tool call can end one text item and
// start another, and some providers repeat the first item in the final one.
export function publicItem(text: string) {
  return redactSecrets(text.split(/<｜DSML｜|<think>|<openmaus-goal>/i, 1)[0]!.replaceAll("\0", ""))
    .replace(/(?:sk-|bearer\s+|(?:password|token|api[_ -]?key|密钥|令牌|密码)\s*[:：=]\s*)[\w.-]*$/i, "");
}

export function appendItem(previous: string, next: string) {
  if (!previous || next.startsWith(previous)) return next;
  if (!next || previous.endsWith("\n\n" + next)) return previous;
  return previous + "\n\n" + next;
}
