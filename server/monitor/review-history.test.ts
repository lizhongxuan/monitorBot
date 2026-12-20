import { describe, expect, it } from "vitest";
import { reviewedCard, reviewAnswer, reviewSnapshot, type ReviewRow } from "./review-history.ts";

const permission = (tool: string, input: object) => reviewSnapshot({
  kind: "permission", id: "card", turnId: "turn", tool, input: JSON.stringify(input), canAllow: true,
});

describe("read-only review history", () => {
  it("keeps the requested operation without credentials or the body of a file", () => {
    const write = permission("fs_write", { path: "/work/report.md", content: "private document body" });
    expect(write.target).toBe("report.md");
    expect(JSON.stringify(write)).not.toContain("private document body");
    const run = permission("run_command", { command: "node check.mjs", token: "private-value" });
    expect(run.detail).toContain("check.mjs");
    expect(JSON.stringify(run)).not.toContain("private-value");
  });
  it("keeps the question as seen, original facts and exact answer, without relabeling approvals", () => {
    const c: ReviewRow = { id: "one", task_revision: 1, state: "CONSUMED", action: "question", content_digest: null,
      request: null, created_at: new Date(), decided_at: new Date(), expires_at: new Date(), void_reason: null,
      presentation: { title: "选哪种？", choices: ["青苹果", "红苹果"] },
      decision: { behavior: "answer", message: "红苹果", review: { headline: "清单要哪一种水果？" } } };
    expect(reviewedCard(c, undefined, null, Date.now())).toMatchObject({
      headline: "选哪种？", answer: "红苹果", detail: "清单要哪一种水果？\n青苹果 / 红苹果",
    });
    expect(reviewedCard({ ...c, action: "tool.permission", presentation: { title: "无效", context: "核对数量" },
      decision: { behavior: "deny", review: { headline: "查询记录", target: "存货" } } }, undefined, null, Date.now()))
      .toMatchObject({ headline: "查询记录", target: "存货", detail: "核对数量", behavior: "deny" });
  });
  it("labels grouped answers and marks shortened text", () => {
    expect(reviewAnswer('[["邮件","报表"],[]]', true)).toBe("1. 邮件、报表\n2. 未回答");
    expect(reviewAnswer("好".repeat(4100), false)).toMatch(/已截断/);
  });
});
