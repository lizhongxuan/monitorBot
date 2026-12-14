import { isWebSearch } from "./web-search";
import type { ConnectionInput } from "./connection-api";

export interface ReminderDraft {
  text: string;
  userId: string;
  count?: number;
  minutes?: number;
  error?: string;
  recoveryNotification?: boolean;
}

export const reminderExample = "模拟用户在 5 分钟内连续 3 次连接失败时，提醒管理员。";
export const reminderTitle = (item: ConnectionInput) =>
  item.userId + " · " + item.minutes + " 分钟内连续 " + item.count + " 次连接失败";

function normalize(text: string) {
  return text.normalize("NFKC").replace(/[一二两三四五六七八九十]+(?=\s*(次|分钟))/g, (value: string) => {
    const digits = "零一二三四五六七八九";
    const pieces = value.replaceAll("两", "二").split("十");
    if (pieces.some((part) => part.length > 1) || pieces.length > 2) return value;
    if (pieces.length === 1) return String(digits.indexOf(pieces[0]!));
    return String((pieces[0] ? digits.indexOf(pieces[0]) : 1) * 10 + (pieces[1] ? digits.indexOf(pieces[1]) : 0));
  });
}

// Ordinary questions (including questions about reminders) must never open the setup flow.
export function isReminder(text: string, editing = false) {
  if (isWebSearch(text) || /暂停|取消|关闭|停止|撤销|移除|删除|不想|不需要|不再|不用|不要|无需|别|不监控|只查|只看|解释|总结|举例|翻译|怎么|为何|为什么|如何|是什么|哪些|是否|有没有|查询|多少|几次|多久|[?？]|[吗呢]。?$/.test(text)) return false;
  const input = normalize(text).replace(/\s+/g, "");
  if (/^(?:帮我|请|给我|我想)*(?:写|改写|润色|举个|模拟一下|搜索|搜一下|举例|复述)/.test(input)) return false;
  if (/^(?:帮我|请|给我|我想)*(?:查|看看|找|分析|帮忙查|告诉我|了解|列出|查看)/.test(input)) return false;
  if (editing && /^(?:\d+|(?:模拟用户)?demo-user-\d+|不限时|不设时间|(?:改为|改成|调整为|连续|修改为)?(?:[-.−\d]+(?:次|分钟|小时|秒)(?:内)?(?:连续)?)+(?:连接失败)?)[。!]*$/.test(input)) return true;
  return /连接/.test(text) && (/^(?:请|帮我|我想|给我)*(?:设置提醒|持续检查|持续监控|新建监控|创建监控|监控(?:一下)?(?=模拟用户|用户demo-user-|demo-user-|连接失败(?:$|[,。!]|时|后|\d)))/.test(input)
    || /(?:时|后|次|就|则|立即|及时|再|请|,|失败)(?:提醒|通知|告警)(?:管理员|我|[\u4e00-\u9fa5]{2,5})?[。!]*$/.test(input));
}

export function parseReminder(text: string, previous?: ReminderDraft): ReminderDraft {
  const original = normalize(text).trim();
  const input = original.replace(/[,。!\s]+(?:风险|连接)?恢复(?:时|后)?(?:也|再)?(?:提醒|通知)(?:管理员|我)?[。!]*$/, "");
  const next = { ...previous, userId: previous?.userId ?? "demo-user-01", text: previous ? previous.text + "\n" + text : text };
  delete next.error;
  if (original !== input) next.recoveryNotification = true;
  const invalid = (error: string) => ({ ...previous, userId: previous?.userId ?? "", text: previous?.text ?? "", error });
  if (next.text.length > 2000) return invalid("提醒条件太长。请取消后用更短的描述重新设置。");
  const condition = input.replace(/^(?:请|帮我|我想|给我|麻烦|设置提醒|[,，:：\s])+/, "");
  const ids = [...new Set(input.match(/[a-zA-Z][\w.-]*/g))];
  const named = input.replace(/^(?:(?:请|帮我|监控|我想|给我|持续|模拟|用户|当|如果|设置提醒|新建监控|创建监控|设置|在)|\s)+/, "");
  if (!ids.length && (/用户\s*\d+(?!\d|\s*(?:分钟|次))/.test(input) || /^[\u4e00-\u9fa5]{2,10}(?:的连接|在\s*\d+|连接失败)/.test(named) && !/^(连续|改为|改成|调整|修改|连接|出现|发生)/.test(named))) {
    return invalid("请明确用户编号 demo-user-01 或 demo-user-02。");
  }
  const users = input.match(/用户\s*[\u4e00-\u9fa5]+/g);
  if (ids.length > 1 || ids.some((id) => !/^demo-user-0[12]$/.test(id))
    || users?.some((word) => !/^用户\s*(?:在|的|连接|连续|出现|发生)/.test(word))) {
    return invalid("一次只能指定一位已登记用户。请重新输入包含 demo-user-01 或 demo-user-02 的提醒条件。");
  }
  if (/提醒|通知|告警/.test(condition) && !/(?:提醒|通知|告警)\s*(?:管理员|我)?[。!]*$/.test(condition)) return invalid("目前仅支持提醒管理员，请修改接收人。");
  if (/连接/.test(input) && !/失败/.test(input)) return invalid("目前支持连续连接失败提醒，请核对触发条件。");
  if (/不限时|不设时间|小时|秒|单次|累计|不连续|不足|超过|大于|少于|小于|[<>≤≥.负\-−~至到]\s*\d+\s*(?:次|分钟)/.test(input)) return invalid("请用整数分钟和连续失败次数描述条件。");
  if (ids[0]) next.userId = ids[0];
  if (!next.userId && /模拟用户/.test(input)) next.userId = "demo-user-01";
  if (!next.userId) return invalid("请指定 demo-user-01 或 demo-user-02。");
  const counts = [...input.matchAll(/(\d+)\s*次/g)];
  const windows = [...input.matchAll(/(\d+)\s*分钟/g)];
  if (counts.length > 1 || windows.length > 1) return invalid("请一次只设置一组时间和次数。");
  if (counts[0]) next.count = Number(counts[0][1]);
  if (windows[0]) next.minutes = Number(windows[0][1]);
  if (/^\d+$/.test(input)) {
    if (!next.count) next.count = Number(input);
    else if (!next.minutes) next.minutes = Number(input);
    else return invalid("请注明要修改的是分钟还是次数。");
  }
  if (next.count !== undefined && (next.count < 2 || next.count > 30)) return invalid("连续失败次数须为 2 至 30 次。");
  if (next.minutes !== undefined && (next.minutes < 1 || next.minutes > 60)) return invalid("时间范围须为 1 至 60 分钟。");
  return next;
}

export function asInput(draft: ReminderDraft): ConnectionInput | undefined {
  if (draft.error || !/^demo-user-0[12]$/.test(draft.userId) || !draft.minutes || !draft.count
    || !Number.isInteger(draft.minutes) || draft.minutes < 1 || draft.minutes > 60
    || !Number.isInteger(draft.count) || draft.count < 2 || draft.count > 30
    || !draft.text.trim() || draft.text.length > 2000) return;
  return { userId: draft.userId, minutes: draft.minutes, count: draft.count, text: draft.text, recoveryNotification: !!draft.recoveryNotification };
}
