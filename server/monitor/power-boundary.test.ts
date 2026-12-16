import { describe, expect, it } from "vitest";

import { ALWAYS_CONFIRM, SCOPED_ACTIONS, authorizeRepair } from "./authorization.ts";
import { classifyChange, repairActionKind, type ChangeShape, type ReplaySample } from "./config-combinations.ts";

const rule = (field: string, value = "failed") => ({
  checks: [{ id: "failed", field, operator: "equals", value, outcome: "RISK" }],
  defaultOutcome: "PASS",
});
const shape = (definition: unknown, extra: Partial<ChangeShape["rule"]> = {}): ChangeShape =>
  ({ rule: { definition, severity: "warning", notificationPolicy: { channels: ["in_app"] }, ...extra } });
const samples = (n: number, rename = false): ReplaySample[] => Array.from({ length: n }, (_, i) => {
  const value = i % 2 ? "failed" : "ok";
  return { payload: { status: value }, ...(rename ? { next: { state: value } } : {}) };
});

describe("D4 classifyChange", () => {
  it("a pure field rename that keeps every verdict is result_preserving", () => {
    expect(classifyChange(shape(rule("status")), shape(rule("state")), samples(10, true))).toBe("result_preserving");
  });

  it("an identical pair replayed on the same samples is result_preserving", () => {
    expect(classifyChange(shape(rule("status")), shape(rule("status")), samples(12))).toBe("result_preserving");
  });

  it("a changed threshold that flips verdicts is alert.criteria.change", () => {
    expect(classifyChange(shape(rule("status")), shape(rule("status", "error")), samples(10))).toBe("alert.criteria.change");
  });

  it("fewer than 10 samples is unsafe", () => {
    expect(classifyChange(shape(rule("status")), shape(rule("status")), samples(9))).toBe("alert.criteria.change");
  });

  it("samples without both PASS and RISK are unsafe", () => {
    const allRisk = Array.from({ length: 10 }, () => ({ payload: { status: "failed" } }));
    expect(classifyChange(shape(rule("status")), shape(rule("status")), allRisk)).toBe("alert.criteria.change");
  });

  it("different notification targets, severity or window never replay", () => {
    const v1 = shape(rule("status"));
    expect(classifyChange(v1, shape(rule("status"), { notificationPolicy: { channels: ["in_app", "feishu"] } }), samples(10))).toBe("alert.criteria.change");
    expect(classifyChange(v1, shape(rule("status"), { severity: "critical" }), samples(10))).toBe("alert.criteria.change");
    expect(classifyChange(v1, shape({ ...rule("status"), windowSeconds: 600 }), samples(10))).toBe("alert.criteria.change");
  });

  it("notification policy key order does not count as a change", () => {
    const a = shape(rule("status"), { notificationPolicy: { a: 1, b: 2 } });
    const b = shape(rule("status"), { notificationPolicy: { b: 2, a: 1 } });
    expect(classifyChange(a, b, samples(10))).toBe("result_preserving");
  });

  it("a v2 that cannot read the new data is not result_preserving", () => {
    const unreadable = samples(10).map((s) => ({ ...s, next: { other: 1 } }));
    expect(classifyChange(shape(rule("status")), shape(rule("state")), unreadable)).toBe("alert.criteria.change");
  });
});

describe("D4 authorization", () => {
  it("repair.result_preserving is a scoped action and ALWAYS_CONFIRM is unchanged", () => {
    expect(SCOPED_ACTIONS).toContain("repair.result_preserving");
    expect([...ALWAYS_CONFIRM]).toEqual(["scope.expand", "alert.criteria.change", "alert.recipient.change", "code.merge", "production.release", "bot.tools.widen"]);
  });

  it("only a result-preserving repair runs without asking", () => {
    expect(authorizeRepair(repairActionKind("result_preserving")).decision).toBe("auto");
    expect(authorizeRepair(repairActionKind("alert.criteria.change")).decision).toBe("ask");
    expect(authorizeRepair("collect").decision).toBe("ask");
  });
});
