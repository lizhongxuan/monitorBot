import { describe, expect, it } from "vitest";
import { planRole, upstreamEntries, upstreamEntry } from "./upstream-sessions.ts";
import { EXECUTOR_RETRY } from "./native-run.ts";
import { activity } from "./task-model.ts";
import { modelLabel } from "./bot-tasks.ts";

const id = "0f8fad5b-d9cb-469f-a165-70867728950e";

describe("upstream sessions (final review)", () => {
  it("uses the settled options message for questions, stale requests and automatic decisions", () => {
    const line = { id, at: 1, kind: "options", role: "bot" };
    const question = { requestType: "question", title: "Question", subtitle: "导出格式？", answered: "answer",
      answeredText: "CSV token=private", answeredBy: { kind: "bot" } };
    expect(upstreamEntry({ ...line, card: question })).toMatchObject({
      title: "导出格式？", question: true, answer: "answer", answerText: "CSV token=***", by: "automatic",
    });
    expect(activity({ ...line, card: question })[0]?.label).toBe("已回答提问");
    const card = { requestType: "permission", answeredBy: { kind: "loopback" } };
    for (const [flags, answer] of [
      [{ answered: "unavailable", dismissed: true }, "dismissed"], [{ expired: true }, "expired"],
      [{ stopped: true }, "stopped"], [{ answered: "allow", undone: true }, "undone"],
      [{ answered: "unknown" }, "dismissed"],
    ] as const) {
      const message = { ...line, card: { ...card, ...flags } };
      const entry = upstreamEntry(message);
      expect(entry).toMatchObject({ kind: "card", answer });
      expect(entry).not.toHaveProperty("by");
      expect(activity(message)[0]?.label).not.toMatch(/请求工具授权|已授权本次调用/);
    }
    expect(upstreamEntry({ ...line, card: { ...card, autoApplied: true, answered: "allow" } }))
      .toMatchObject({ answer: "allow", by: "automatic" });
  });
  it("P1-2: a turn that could not start is said in plain Chinese", () => {
    const e = upstreamEntry({ id, at: 1, kind: "activity", role: "bot", tool: { name: "error: Kiro does not advertise variant low for this model", ok: false } });
    expect(e).toMatchObject({ kind: "note" });
    expect((e as { text: string }).text).toBe("这一轮没能开始：没设上思考强度（Kiro 刚启动时还没列出这个模型的强度）");
  });
  it("P0-1: MonitorBot's default-level resend is a note, not a second message", () => {
    expect(upstreamEntry({ id, at: 1, kind: "text", role: "user", text: "只回复 OK", sendId: "this-turn-default" }))
      .toMatchObject({ kind: "note", text: expect.stringContaining("默认强度") });
    expect(upstreamEntry({ id, at: 1, kind: "text", role: "user", text: "只回复 OK", sendId: "this-turn" })).toMatchObject({ kind: "sent" });
  });
  it("final verify P2-6: a start the executor's own retry got going reads as started, not as failed", () => {
    const ids = Array.from({ length: 6 }, (_, i) => id.slice(0, -1) + i);
    const sent = { id: ids[0]!, at: 1, kind: "text", role: "user", text: "只回复 OK", sendId: "t1" };
    const failed = (n: number) => ({ id: ids[n]!, at: n + 1, kind: "activity", role: "bot", tool: { name: "error: Kiro does not advertise variant low for this model", ok: false } });
    const retry = (n: number) => ({ id: ids[n]!, at: n + 1, kind: "text", role: "user", text: EXECUTOR_RETRY + " 只回复 OK" });
    const reply = (n: number) => ({ id: ids[n]!, at: n + 1, kind: "text", role: "bot", text: "OK", turnTerminal: true });
    const ok = upstreamEntries([sent, failed(1), retry(2), reply(3)]);
    expect(ok.map(e => e.kind)).toEqual(["sent", "note", "reply"]);
    expect((ok[1] as { text: string }).text).toBe("本机助手服务自动重试了一次，已开始。第一次是因为没设上思考强度（Kiro 刚启动时还没列出这个模型的强度）");
    expect(JSON.stringify(ok)).not.toContain("没能开始");
    // The retry failed too: both failures stay said as they were.
    const twice = upstreamEntries([sent, failed(1), retry(2), failed(3), reply(4)]);
    expect(twice.map(e => (e as { text?: string }).text)).toEqual(["只回复 OK", expect.stringContaining("这一轮没能开始"),
      "本机助手服务自动重试了一次", expect.stringContaining("这一轮没能开始"), "OK"]);
    // A retry not answered yet is not called a start.
    expect(JSON.stringify(upstreamEntries([sent, failed(1), retry(2)]))).toContain("这一轮没能开始");
  });
  it("final verify P2-1: the model reads as Bot 设置 and the design draft say it", () => {
    const names = new Map([["kiro", "Kiro"], ["openaiCompat", "OpenAI-compatible"]]);
    expect(modelLabel({ instanceId: "kiro", model: "claude-sonnet-5.5", variant: "high" }, names)).toBe("Kiro · claude-sonnet-5.5 · 高");
    expect(modelLabel({ instanceId: "openaiCompat", model: "deepseek-chat" }, names)).toBe("OpenAI 兼容 · deepseek-chat");
    expect(modelLabel({ instanceId: "kiro", model: "agent-default" }, names)).toBe("Kiro · 默认模型");
    // A service not read yet keeps its id (Kiro and OpenAI-compatible ids still read plainly).
    expect(modelLabel({ instanceId: "kiro", model: "claude-haiku-5.5", effort: "low" }, new Map())).toBe("Kiro · claude-haiku-5.5 · 低");
    expect(modelLabel({ instanceId: "my-llm", model: "m1" }, new Map())).toBe("my-llm · m1");
  });
  it("P2-2: plans say which revision and round they were for", () => {
    expect(planRole({ task_revision: 1, purpose: "assign", round: 0 })).toBe("第 1 版安排");
    expect(planRole({ task_revision: 2, purpose: "assign", round: 0 })).toBe("第 2 版安排");
    expect(planRole({ task_revision: 1, purpose: "assign", round: 1 })).toBe("第 1 版重新安排（第 2 次）");
    expect(planRole({ task_revision: 1, purpose: "improve", round: 0 })).toBe("第 1 版返工判断");
  });
});
