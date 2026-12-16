import { describe, expect, it } from "vitest";
import { planRole, upstreamEntry } from "./upstream-sessions.ts";

const id = "0f8fad5b-d9cb-469f-a165-70867728950e";

describe("upstream sessions (final review)", () => {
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
  it("P2-2: plans say which revision and round they were for", () => {
    expect(planRole({ task_revision: 1, purpose: "assign", round: 0 })).toBe("第 1 版安排");
    expect(planRole({ task_revision: 2, purpose: "assign", round: 0 })).toBe("第 2 版安排");
    expect(planRole({ task_revision: 1, purpose: "assign", round: 1 })).toBe("第 1 版重新安排（第 2 次）");
    expect(planRole({ task_revision: 1, purpose: "improve", round: 0 })).toBe("第 1 版返工判断");
  });
});
