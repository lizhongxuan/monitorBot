import { describe, expect, it } from "vitest";
import { approvalMessage, presentReply, profileAnswer } from "./assistant-profile.ts";

describe("assistant display identity",()=>{
  it("uses the bound name and adds the Bot suffix just once",()=>{
    expect(profileAnswer("你能干嘛","资料助手")).toMatch(/^我是资料助手Bot。/);
    expect(profileAnswer("你是谁？","研发Bot")).toMatch(/^我是研发Bot。/);
    expect(profileAnswer("Who are you?", "Noodle")).toMatch(/^I'm NoodleBot/);
    expect(profileAnswer("翻译一下你是谁")).toBeUndefined();
  });
  it("keeps the rest of a historical answer and treats approval as pending",()=>{
    const answer="我是 资料助手，MonitorBot 的对话助手。我能：\n\n1. 查询资料";
    expect(presentReply("你能干嘛",answer,"资料助手")).toBe("我是资料助手Bot。我能：\n\n1. 查询资料");
    expect(presentReply("你好","收到。我是 资料助手，MonitorBot 的对话助手。我可以核对资料。","资料助手"))
      .toBe("收到。我是资料助手Bot。我可以核对资料。");
    const before="此工具需要确认。请在 OpenMausBot 审批本次操作，再刷新回复。";
    expect(presentReply("查新闻",before,"资料助手")).toBe(approvalMessage("资料助手"));
    expect(presentReply("你是谁", "我是 MonitorBot，你的企业监控助手。","新名称")).toMatch(/^我是新名称Bot。/);
  });
});
