import { describe, expect, it } from "vitest";
import {
  evaluateRuleDefinition,
  RuleEvaluationError,
  type RuleDefinition,
} from "./rule-evaluator.ts";

const releaseCandidateRule: RuleDefinition = {
  checks: [
    {
      id: "merged-but-not-in-candidate",
      allOf: [
        { field: "release.inScope", operator: "equals", value: true },
        { field: "commit.merged", operator: "equals", value: true },
        { field: "candidate.association", operator: "equals", value: "release-42" },
        { field: "candidate.included", operator: "equals", value: false },
      ],
      outcome: "RISK",
      reason: "应发范围内已合并的提交未进入本次候选版本。",
    },
    {
      id: "included-in-candidate",
      allOf: [
        { field: "release.inScope", operator: "equals", value: true },
        { field: "commit.merged", operator: "equals", value: true },
        { field: "candidate.association", operator: "equals", value: "release-42" },
        { field: "candidate.included", operator: "equals", value: true },
      ],
      outcome: "PASS",
      reason: "已合并提交已进入本次候选版本。",
    },
  ],
  defaultOutcome: "PASS",
};

function releaseEvidence(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    release: { inScope: true },
    commit: { merged: true },
    candidate: { association: "release-42", included: false },
    ...overrides,
  };
}

describe("evaluateRuleDefinition", () => {
  it("marks an in-scope merged commit missing from its candidate as RISK", () => {
    const result = evaluateRuleDefinition(releaseCandidateRule, releaseEvidence());

    expect(result.outcome).toBe("RISK");
    expect(result.reason).toBe("应发范围内已合并的提交未进入本次候选版本。");
    expect(result.fields).toEqual({
      "release.inScope": { missing: false, value: true },
      "commit.merged": { missing: false, value: true },
      "candidate.association": { missing: false, value: "release-42" },
      "candidate.included": { missing: false, value: false },
    });
  });

  it("passes when the merged commit is included in the candidate", () => {
    const result = evaluateRuleDefinition(releaseCandidateRule, releaseEvidence({
      candidate: { association: "release-42", included: true },
    }));

    expect(result.outcome).toBe("PASS");
    expect(result.checks.map((check) => check.outcome)).toEqual(["NO_MATCH", "PASS"]);
  });

  it.each([
    ["missing", { candidate: { included: false } }],
    ["ambiguous", { candidate: { association: { ambiguous: true }, included: false } }],
  ])("returns UNKNOWN when the candidate association is %s", (_label, overrides) => {
    const result = evaluateRuleDefinition(releaseCandidateRule, releaseEvidence(overrides as Record<string, unknown>));

    expect(result.outcome).toBe("UNKNOWN");
    expect(result.fields["candidate.association"]).toEqual(
      _label === "ambiguous" ? { missing: true, ambiguous: true } : { missing: true },
    );
  });

  it.each([
    ["out of scope", { release: { inScope: false } }],
    ["not merged", { commit: { merged: false } }],
  ])("does not raise a false RISK when the commit is %s", (_label, overrides) => {
    const result = evaluateRuleDefinition(releaseCandidateRule, releaseEvidence(overrides as Record<string, unknown>));

    expect(result.outcome).toBe("PASS");
    expect(result.checks.every((check) => check.outcome === "NO_MATCH")).toBe(true);
  });

  it("keeps legacy single-predicate checks and all supported operators", () => {
    const result = evaluateRuleDefinition({
      checks: [
        { id: "legacy-risk", field: "riskFlag", operator: "equals", value: true, outcome: "RISK" },
        { id: "needle", field: "labels", operator: "contains", value: "security", outcome: "PASS" },
        { id: "not-blocked", field: "state", operator: "not_equals", value: "blocked", outcome: "PASS" },
      ],
      defaultOutcome: "PASS",
    }, { riskFlag: true, labels: ["security"], state: "ready" });

    expect(result.outcome).toBe("RISK");
    expect(result.checks.map((check) => check.outcome)).toEqual(["RISK", "PASS", "PASS"]);
  });

  it("preserves an explicitly matched PASS when no defaultOutcome is configured", () => {
    const result = evaluateRuleDefinition({
      checks: [{ id: "clear", field: "riskFlag", operator: "equals", value: false, outcome: "PASS" }],
    }, { riskFlag: false });

    expect(result.outcome).toBe("PASS");
  });

  it("supports exists and returns missing evidence explicitly", () => {
    const result = evaluateRuleDefinition({
      checks: [{ id: "has-source", field: "source.id", operator: "exists", outcome: "PASS" }],
      defaultOutcome: "UNKNOWN",
    }, {});

    expect(result.outcome).toBe("UNKNOWN");
    expect(result.fields).toEqual({ "source.id": { missing: true } });
    expect(result.checks[0]?.outcome).toBe("UNKNOWN");
  });

  it.each(["__proto__.polluted", "source.constructor.name", "source..id", ".source"]) (
    "rejects unsafe or malformed dot path %s",
    (field) => {
      expect(() => evaluateRuleDefinition({
        checks: [{ id: "unsafe", field, operator: "exists", outcome: "PASS" }],
      }, {})).toThrow(RuleEvaluationError);
    },
  );

  it("enforces bounds on checks and total predicates", () => {
    expect(() => evaluateRuleDefinition({
      checks: Array.from({ length: 101 }, (_, index) => ({
        id: `check-${index}`,
        field: "flag",
        operator: "exists",
        outcome: "PASS",
      })),
    }, {})).toThrow(RuleEvaluationError);

    expect(() => evaluateRuleDefinition({
      checks: [{
        id: "too-many-predicates",
        allOf: Array.from({ length: 101 }, () => ({ field: "flag", operator: "exists" })),
        outcome: "PASS",
        reason: "Bound check.",
      }],
    }, {})).toThrow(RuleEvaluationError);
  });

  it.each([
    { checks: [] },
    { checks: [{ id: "bad", field: "x", operator: "wat", outcome: "RISK" }] },
    { checks: [{ id: "bad", field: "x", operator: "equals", outcome: "RISK" }] },
    { checks: [{ id: "bad", allOf: [], outcome: "RISK", reason: "Empty." }] },
    { checks: [{ id: "bad", allOf: [{ field: "x", operator: "exists" }], outcome: "RISK" }] },
    { checks: [{ id: "same", field: "x", operator: "exists", outcome: "RISK" }, { id: "same", field: "y", operator: "exists", outcome: "PASS" }] },
    { checks: [{ id: "bad", field: "x", operator: "exists", outcome: "RISK" }], defaultOutcome: "NO_MATCH" },
  ])("rejects malformed definitions: %j", (definition) => {
    expect(() => evaluateRuleDefinition(definition, {})).toThrow(RuleEvaluationError);
  });
});
