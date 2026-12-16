import { describe, expect, it, vi } from "vitest";
import { botPlanFrom, runJobLoop } from "./worker.ts";

describe("retest B P1-1: a saved model plan reads back with every rule operator", () => {
  const plan = (operator: string) => ({ sourceEventId: "e", sourceId: "s", objectType: "release", objectRef: "r", happenedAt: null,
    receivedAt: "2026-12-16T00:00:00Z", targets: [{ eventId: "ev", ruleId: "r", ruleVersionId: "rv", evidenceId: "x", ruleVersion: 1, severity: "HIGH",
      evidence: { fields: {} }, forcedUnknown: [], checks: [{ checkId: "c", field: "defects", operator, actualPresent: false,
        allOf: [{ field: "defects", operator }] }] }] });
  it.each(["greater_than", "greater_or_equal", "less_than", "less_or_equal", "equals", "exists"])("%s", op => {
    expect(botPlanFrom(plan(op))).not.toBeNull();
  });
  it("an operator the engine does not know is still refused", () => expect(botPlanFrom(plan("matches"))).toBeNull());
});
import type { MonitorDatabase } from "./monitor/store/database.ts";

describe("retest B P1-4: the job loop survives a failed turn", () => {
  it("a sweep that throws once (a database blip) is logged and retried; the loop keeps going", async () => {
    let sweeps = 0;
    const logged: string[] = [];
    const write = vi.spyOn(process.stderr, "write").mockImplementation(s => { logged.push(String(s)); return true; });
    try {
      await runJobLoop({
        database: {} as MonitorDatabase, scopes: [], schedulerKey: "loop-test", kinds: [], idleMs: 5, sweepEveryMs: 0,
        sweep: async () => { sweeps += 1; if (sweeps === 1) throw new Error("Connection terminated due to connection timeout"); },
        handle: async () => undefined, stopped: () => sweeps >= 3,
      });
    } finally { write.mockRestore(); }
    expect(sweeps).toBe(3);
    expect(logged.join("")).toContain("job loop turn failed (1): Connection terminated");
  }, 10_000);
});
