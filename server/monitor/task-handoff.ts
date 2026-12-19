// The historical revision format stores both a request and evidence for the planner.
// Only the planner needs that evidence. Read old records without rewriting them.
export const REQUEST_START = "用户在主会话里最后说：「";
export const HISTORY_LABEL = "之前的对话（从早到晚，用来弄清这句话要做什么）：";
const boundary = "」\n\n" + HISTORY_LABEL;
export const samplePrefix = "完成下面的需求，产物写在 {workspace}。\n\n需求：\n";
/** R3b N1: above a pointed-back table's rows in a requirement (tasks.ts handoverSpec; selection-input.ts reads them). */
export const TABLE_BACK = "用户在那一轮贴的表（这句指回的就是它）：";
/** Lines of a pasted table: two or more | separators, a tab, or two or more ASCII commas (a Chinese sentence has ，). */
export const tableLines = (text: string) => text.split(/\r?\n/).map(l => l.trim())
  .filter(l => (l.match(/\|/g)?.length ?? 0) >= 2 || l.includes("\t") || (l.match(/,/g)?.length ?? 0) >= 2);

export function taskInstruction(spec: string): string {
  if (!spec.startsWith(REQUEST_START)) return spec;
  const split = spec.indexOf(boundary);
  // Some reads are length-limited by the task list.
  if (split < 0) return spec.slice(REQUEST_START.length).split("」\n\n")[0]!;
  const words = spec.slice(REQUEST_START.length, split);
  const end = "\n用户：" + words;
  const last = spec.lastIndexOf(end);
  const tail = last > split ? spec.slice(last + end.length) : "";
  // A reply reference is also planner context. Keep only subsequent revisions.
  const revision = tail.indexOf("\n\n【第 ");
  return revision < 0 ? words : words + tail.slice(revision);
}

// A legacy plan can contain a pasted planning transcript instead of a brief.
export function scopedBrief(brief: string | null | undefined) {
  const text = brief?.trim();
  return text && !text.includes(HISTORY_LABEL) && !text.includes(REQUEST_START) ? text : undefined;
}
