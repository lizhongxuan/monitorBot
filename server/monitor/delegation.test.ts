import { describe, expect, it } from "vitest";
import { workRequest } from "../routes/monitor/demo/delegation.ts";

describe("workRequest (retest P2-N1)", () => {
  it("dispatches a build request even when it mentions MonitorBot words", () => {
    // These name an artifact to build; the earlier MANAGE regex matched 提醒/告警/权限/数据源/test_ and wrongly
    // kept them from a sub-Bot.
    for (const message of [
      "帮我写一个提醒喝水的网页",
      "帮我开发一个告警大屏页面",
      "开发一个权限管理的后台页面",
      "写个 test_run 的单元测试文件",
      "帮我写一个数据源对比的 Python 脚本",
    ]) expect(workRequest(message), message).toBe(true);
  });

  it("keeps a real MonitorBot-management request with the main Bot", () => {
    for (const message of [
      "先用 moni_find 找到改子 Bot 配置的工具，然后给『文件写入』子 Bot 加上 test_run",
      "给『文件写入』子 Bot 加上 test_run",
      "把告警规则改成只在工作时间触发",
      "把数据源 X 的采集暂停一下",
      "修改我的汇报偏好",
    ]) expect(workRequest(message), message).toBe(false);
  });

  it("still keeps questions and word-only asks with the main Bot", () => {
    for (const message of [
      "五子棋的规则是什么？",
      "上周他们做了个网站，今天想听听你的看法",
      "团队说「生成一个文件」只是例子",
      "帮我写一段喝水提醒的文案",
      "能不能介绍一下告警大屏怎么设计",
    ]) expect(workRequest(message), message).toBe(false);
  });
});
