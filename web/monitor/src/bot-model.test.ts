import { describe, expect, it } from "vitest";
import { nextDraft, subModelLine } from "./BotSettings";
import { levelName, modelLine, modelName } from "./model-labels";
import { cardLabel, keepEarlier, toolLabel } from "./UpstreamSessions";
import type { BotDirectory } from "./native-contract";

const engines: BotDirectory["engines"] = [
  { id: "kiro", name: "Kiro", models: [{ id: "agent-default", label: "Kiro default", levels: [] },
    { id: "claude-sonnet-5.5", label: "claude-sonnet-5.5", levels: ["variant:low", "variant:high"] }] },
  { id: "openaiCompat", name: "OpenAI-compatible", models: [{ id: "deepseek-flash", label: "DeepSeek-V4.1-Flash", levels: ["variant:max"] }] },
];

describe("final review P2-5: a live transcript keeps what earlier polls showed", () => {
  it("adds the newest page after the entries it no longer holds; a newer copy wins", () => {
    const note = (id: string, text = id) => ({ id, at: 1, kind: "note" as const, text });
    const merged = keepEarlier([note("a"), note("b"), note("c", "旧")], [note("c", "新"), note("d")]);
    expect(merged.map(e => e.id)).toEqual(["a", "b", "c", "d"]);
    expect(merged[2]).toMatchObject({ text: "新" });
  });
});

describe("Bot 设置 model choice", () => {
  it("keeps a draft valid when the service or model changes", () => {
    expect(nextDraft(engines, { instanceId: "openaiCompat", model: "", intensity: "" })).toEqual({ instanceId: "openaiCompat", model: "deepseek-flash", intensity: "" });
    expect(nextDraft(engines, { instanceId: "kiro", model: "claude-sonnet-5.5", intensity: "variant:high" })).toEqual({ instanceId: "kiro", model: "claude-sonnet-5.5", intensity: "variant:high" });
    // A level the new model does not offer falls back to 默认.
    expect(nextDraft(engines, { instanceId: "kiro", model: "agent-default", intensity: "variant:high" })).toEqual({ instanceId: "kiro", model: "agent-default", intensity: "" });
    // A service that is gone keeps the draft as it is (the select shows it as unavailable).
    expect(nextDraft(engines, { instanceId: "gone", model: "x", intensity: "" })).toEqual({ instanceId: "gone", model: "x", intensity: "" });
  });

  it("names models and thinking levels in plain words, old records included", () => {
    expect(modelName("agent-default", "Kiro default")).toBe("默认模型");
    expect(levelName("")).toBe("默认");
    expect(levelName("variant:xhigh")).toBe("很高");
    expect(levelName("effort:medium")).toBe("中");
    expect(levelName("variant:turbo")).toBe("turbo");
    expect(subModelLine({ instanceId: "kiro", model: "claude-sonnet-5.5", intensity: "variant:high" }, engines)).toBe("Kiro · claude-sonnet-5.5 · 思考 高");
    // A sub-Bot spec from before thinking levels, on a service that is offline now.
    expect(subModelLine({ instanceId: "opencode", model: "m1", intensity: "" }, engines)).toBe("opencode · m1 · 思考 默认");
    expect(subModelLine(undefined, engines)).toBe("模型未记录");
    expect(subModelLine({ instanceId: "openaiCompat", model: "deepseek-flash", intensity: "" }, engines)).toBe("OpenAI 兼容 · DeepSeek-V4.1-Flash · 思考 默认");
    // Final verify P2-1: the same words as 上游会话 (modelLine), with 思考 named as the design draft's sub-Bot rows do.
    expect(modelLine("OpenAI-compatible", "deepseek-flash", "", "DeepSeek-V4.1-Flash")).toBe("OpenAI 兼容 · DeepSeek-V4.1-Flash");
    expect(modelLine("Kiro", "claude-sonnet-5.5", "variant:high")).toBe("Kiro · claude-sonnet-5.5 · 高");
  });

  it("says what each upstream step was", () => {
    expect(toolLabel({ id: "a", at: 1, kind: "tool", name: "Write File", activity: "write" })).toBe("写文件");
    expect(toolLabel({ id: "a", at: 1, kind: "tool", name: "@agents/trigger" })).toBe("@agents/trigger");
    expect(cardLabel({ id: "a", at: 1, kind: "card", title: "Write File", permission: true, answer: "allow", by: "monitorbot" })).toBe("授权 · Write File · 已允许（MonitorBot 回复）");
    expect(cardLabel({ id: "a", at: 1, kind: "card", title: "Review changes", permission: true, answer: "deny", by: "monitorbot" })).toContain("已拒绝");
    expect(cardLabel({ id: "a", at: 1, kind: "card", title: "设定时任务", permission: false, answer: "open" })).toBe("确认 · 设定时任务 · 等你决定");
  });
});
