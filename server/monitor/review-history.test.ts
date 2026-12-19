import { describe, expect, it } from "vitest";
import { reviewAnswer, reviewSnapshot } from "./review-history.ts";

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
  it("labels grouped answers and marks shortened text", () => {
    expect(reviewAnswer('[["邮件","报表"],[]]', true)).toBe("1. 邮件、报表\n2. 未回答");
    expect(reviewAnswer("好".repeat(4100), false)).toMatch(/已截断/);
  });
});
