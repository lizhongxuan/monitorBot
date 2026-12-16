import { describe, expect, it } from "vitest";
import { approvalMessage, botIdentity, presentReply, profileAnswer } from "./assistant-profile.ts";

const intro = (name: string) => `我是 ${name}，你的个人助理。你交代的事我会安排好、跟到底，进度随时能看；需要你拍板的，我会先问你。`;

describe("assistant display identity",()=>{
  it("introduces the main Bot as a personal assistant, default moni",()=>{
    expect(profileAnswer("你是谁？")).toBe(intro("moni"));
    expect(profileAnswer("介绍一下你自己")).toBe(intro("moni"));
    expect(profileAnswer("你能干嘛")).toBe(intro("moni") + "有事直接交代给我就行。");
    expect(profileAnswer("你是谁")).not.toMatch(/查告警|核对证据|设置提醒/);
    expect(profileAnswer("Who are you?")).toMatch(/^I'm moni, your personal assistant/);
    expect(profileAnswer("翻译一下你是谁")).toBeUndefined();
  });
  it("follows a rename and never appends a Bot suffix",()=>{
    expect(profileAnswer("你是谁？","小助")).toBe(intro("小助"));
    expect(profileAnswer("你是谁？","研发Bot")).toBe(intro("研发Bot"));
    expect(botIdentity("  ")).toBe("moni");
    expect(approvalMessage("小助")).toBe("小助 要用一个工具，等你决定。");
  });
  it("keeps the rest of a historical answer and treats approval as pending",()=>{
    const answer="我是 资料助手，MonitorBot 的对话助手。我能：\n\n1. 查询资料";
    expect(presentReply("你能干嘛",answer,"小助")).toBe("我是 小助。我能：\n\n1. 查询资料");
    expect(presentReply("你好","收到。我是 资料助手，MonitorBot 的对话助手。我可以核对资料。","小助"))
      .toBe("收到。我是 小助。我可以核对资料。");
    const before="此工具需要确认。请在 OpenMausBot 审批本次操作，再刷新回复。";
    expect(presentReply("查新闻",before,"小助")).toBe(approvalMessage("小助"));
    expect(presentReply("你是谁", "我是 MonitorBot，你的企业监控助手。","新名称")).toBe(intro("新名称"));
  });
});
