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
