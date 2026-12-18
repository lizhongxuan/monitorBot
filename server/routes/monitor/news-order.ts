export type NewsOrder = "asc" | "desc";

export function newsOrder(message: string): NewsOrder | undefined {
  const order = message.match(/(?:从|由)?(?:旧到新|早到晚|远到近|新到旧|晚到早|近到远)|升序|正序|降序|倒序|按(?:时间|日期)(?:顺序|排序|排)/g)?.at(-1);
  if (order) return /旧到新|早到晚|远到近|升序|正序/.test(order) ? "asc" : "desc";
}

const beijing = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23"
});

export function newsFormat(order: NewsOrder, now: number) {
  return `\n当前北京时间 ${beijing.format(now)}。按报道发布时间${order === "asc" ? "从早到晚" : "从新到旧"}排列，严格遵守用户指定的地域，以事件主体判断地域，不能只看媒体所在地。` +
    "用一个连续的 Markdown 列表，不分组，每条新闻独占一行，格式为 - YYYY-MM-DD HH:mm｜新闻摘要 [来源](链接)。只有日期就省略时分，只有相对时间就照抄如 - 17小时前｜…，不要自行换算，不编造日期。";
}

// Move whole entries including their source links. Leave prose and other Markdown alone.
export function orderNews(answer: string, order: NewsOrder, now: number): string {
  const lines = answer.split("\n");
  const entries: { index: number; date: string; time: string; line: string }[] = [];
  for (const [index, line] of lines.entries()) {
    const match = /^[-*] +((?:\d{4}-\d\d-\d\d|今天|昨天|前天)(?: \d\d?:\d\d)?|(?:约\s*)?\d{1,4}\s*(?:小时|分钟)前)\s*[｜|]\s*(.+)$/.exec(line);
    if (!match) continue;
    const relative = /(\d+)\s*(小时|分钟)前/.exec(match[1]!);
    const label = match[1]!;
    const [day, time] = label.split(" ");
    const offset = ["今天","昨天","前天"].indexOf(day!);
    const date = offset < 0 ? day : beijing.format(now - offset * 86400000).slice(0,10);
    const stamp = relative ? beijing.format(now - Number(relative[1]) * (relative[2] === "小时" ? 3600000 : 60000))
      : date! + (time ? " " + time.padStart(5,"0") : "");
    entries.push({ index, date:stamp.slice(0,10), time:stamp.slice(11),
      line:relative ? `- 约 ${stamp}（${label}）｜${match[2]}` : offset >= 0 ? `- ${stamp}｜${match[2]}` : line });
  }
  if (!entries.length || lines.slice(entries[0]!.index,entries.at(-1)!.index+1).filter(l=>l.trim()).length !== entries.length) return answer;
  const direction = order === "asc" ? 1 : -1;
  const sorted = [...entries].sort((a,b) => direction * a.date.localeCompare(b.date) ||
    (a.time && b.time ? direction * a.time.localeCompare(b.time) : Number(!!b.time) - Number(!!a.time)));
  entries.forEach(({index},i) => { lines[index] = sorted[i]!.line; });
  return lines.join("\n");
}
