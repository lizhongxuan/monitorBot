import { describe, expect, it } from "vitest";
import { asInput, isReminder, parseReminder, reminderExample } from "./chat-intent";

describe("对话与连接监控", () => {
  it.each(["为什么连接失败？", "我不要监控，只查未关闭的告警", "连接失败时提醒我是什么意思？",
    "连接失败告警有哪些", "帮我查一下连接失败告警", "查看长任务", "今天有哪些未关闭的告警",
    "查 demo-user-01 的连接失败事件", "改为三句话总结", "5 分钟内连续 3 次是什么意思", "连接失败怎么处理"])(
    "普通消息不会覆盖待确认摘要 · %s", (message) => {
      expect(isReminder(message)).toBe(false);
      expect(isReminder(message, true)).toBe(false);
    },
  );
  it.each(["取消连接失败告警", "暂停连接失败提醒", "帮我写一条连接失败提醒",
    "请联网搜索并附上来源链接：连接失败时提醒管理员", "帮我搜索一下连接失败告警"])(
    "管理、写作和搜索请求不会创建提醒 · %s", (text) => {
      expect(isReminder(text, true)).toBe(false);
    },
  );
  it("默认用户可在无效条件后重新设置，不复用错误信息", () => {
    const failed = parseReminder("模拟用户 10 分钟内连续 3 次连接失败时提醒小明");
    expect(failed.error).toBeTruthy();
    const next = parseReminder("请设置提醒，模拟用户 10 分钟内连续 3 次连接失败", failed);
    expect(asInput(next)).toMatchObject({ count: 3, minutes: 10, userId: "demo-user-01" });
    expect(asInput({ ...next, minutes: -2 })).toBeUndefined();
    expect(asInput({ ...next, count: 31 })).toBeUndefined();
  });
  it("不能把超过 N 次当作至少 N 次", () => {
    expect(asInput(parseReminder("模拟用户 5 分钟内连接失败超过 3 次就提醒管理员"))).toBeUndefined();
  });
  it("按原话补充，支持汉字数量和全角数字", () => {
    let state = parseReminder("连接失败时提醒我");
    for (const message of ["连续三次", "５ 分钟内"]) {
      expect(isReminder(message, true)).toBe(true);
      expect(asInput(state)).toBeUndefined();
      state = parseReminder(message, state);
    }
    expect(asInput(state)).toMatchObject({ minutes: 5, count: 3 });
    expect(isReminder("改为 10 分钟内连续 4 次", true)).toBe(true);
    expect(asInput(parseReminder("改为 10 分钟内连续 4 次", state))).toMatchObject({ minutes: 10, count: 4 });
  });
  it("恢复通知需要明确表达，且不掩盖不支持的接收人", () => {
    const base = "帮我监控连接失败，五分钟内连续三次";
    expect(isReminder(base)).toBe(true);
    expect(asInput(parseReminder(base))?.recoveryNotification).toBe(false);
    const message = base + "就提醒我，恢复后也通知我";
    expect(isReminder(message)).toBe(true);
    expect(asInput(parseReminder(message))).toMatchObject({ text:message, recoveryNotification:true, count:3, minutes:5 });
    expect(asInput(parseReminder(base + "提醒小明，恢复后通知我"))).toBeUndefined();
    expect(asInput(parseReminder(base + "提醒我，恢复后通知小明"))).toBeUndefined();
  });
  it("用户必须保持一致", () => {
    expect(isReminder(reminderExample)).toBe(true);
    expect(asInput(parseReminder(reminderExample))).toMatchObject({ userId: "demo-user-01", count: 3, minutes: 5 });
    expect(asInput(parseReminder(reminderExample.replace("模拟用户", "模拟用户 demo-user-02")))).toMatchObject({ userId: "demo-user-02" });
    for (const user of ["模拟用户 demo-user-03", "张三", "用户 03", "demo-user-01 和 demo-user-02"]) {
      expect(asInput(parseReminder(reminderExample.replace("模拟用户", user)))).toBeUndefined();
    }
  });
  it.each(["3.5 次", "0 次", "31 次", "90 分钟", "5 至 10 分钟", "10 秒", "提醒小明", "连接成功时提醒我"])(
    "无效值不覆盖旧条件 · %s", (correction) => {
      const old = parseReminder(reminderExample);
      const revised = parseReminder(correction, old);
      expect(revised.error).toBeTruthy();
      expect(asInput(revised)).toBeUndefined();
      expect(revised).toMatchObject(old);
    },
  );
});
