import { describe, expect, it } from "vitest";
import { parseBotNeedsData, parseBotVerdict, type BotJudgmentPlan } from "../worker.ts";

function plan(actual: unknown, actualPresent = true): BotJudgmentPlan {
  return {
    sourceEventId: "source-event-fixture",
    sourceId: "source-fixture",
    objectType: "release",
    objectRef: "release-fixture",
    happenedAt: "2026-12-13T00:00:00.000Z",
    receivedAt: "2026-12-13T00:00:01.000Z",
    allowedDataFields: ["supplementalNote"],
    targets: [{
      eventId: "event-fixture",
      ruleId: "rule-fixture",
      ruleVersionId: "rule-version-fixture",
      ruleVersion: 1,
      severity: "HIGH",
      evidenceId: "evidence-fixture",
      evidence: { fields: actualPresent ? { riskFlag: actual } : { riskFlag: { missing: true } } },
      checks: [{
        checkId: "rule-version-fixture:risk",
        field: "riskFlag",
        operator: "equals",
        actualPresent,
        ...(actualPresent ? { actualValue: actual } : {}),
        expected: true,
        expectedOutcome: "RISK",
      }],
      forcedUnknown: [],
    }],
  };
}

function reply(status: string, evidenceIds = ["evidence-fixture"]): string {
  return JSON.stringify({
    kind: "verdict",
    items: [{
      checkId: "rule-version-fixture:risk",
      status,
      reason: "Fixture response.",
      evidenceIds,
    }],
  });
}

describe("OpenMausBot verdict contract", () => {
  it("accepts a result that matches an approved rule and cites its evidence", () => {
    expect(parseBotVerdict(reply("RISK"), plan(true))).toEqual([{
      checkId: "rule-version-fixture:risk",
      status: "RISK",
      reason: "Fixture response.",
      evidenceIds: ["evidence-fixture"],
    }]);
  });

  it("rejects a model result that contradicts the rule's deterministic outcome", () => {
    expect(parseBotVerdict(reply("PASS"), plan(true))).toBeNull();
  });

  it("keeps absent evidence UNKNOWN and rejects a false PASS", () => {
    expect(parseBotVerdict(reply("UNKNOWN"), plan(undefined, false))?.[0]?.status).toBe("UNKNOWN");
    expect(parseBotVerdict(reply("PASS"), plan(undefined, false))).toBeNull();
  });

  it("accepts NOT_APPLICABLE only when the evidence disproves the check condition", () => {
    expect(parseBotVerdict(reply("NOT_APPLICABLE"), plan(false))?.[0]?.status).toBe("NOT_APPLICABLE");
    expect(parseBotVerdict(reply("NOT_APPLICABLE"), plan(true))).toBeNull();
  });

  it("rejects fabricated evidence references and malformed response shapes", () => {
    expect(parseBotVerdict(reply("RISK", ["evidence-from-another-scope"]), plan(true))).toBeNull();
    expect(parseBotVerdict("not-json", plan(true))).toBeNull();
    expect(parseBotVerdict(JSON.stringify({ kind: "verdict", items: [], extra: true }), plan(true))).toBeNull();
  });
});

describe("OpenMausBot supplemental data contract", () => {
  const request = (overrides: Record<string, unknown> = {}) => JSON.stringify({
    kind: "needs_data",
    capabilityId: "source-fixture",
    objectRef: "release-fixture",
    fields: ["supplementalNote"],
    parameters: {},
    ...overrides,
  });

  it("accepts only a request for an explicitly authorized field on the source object", () => {
    expect(parseBotNeedsData(request(), plan(true))).toEqual({
      capabilityId: "source-fixture",
      objectRef: "release-fixture",
      fields: ["supplementalNote"],
      parameters: {},
    });
  });

  it("rejects another capability, object, field, duplicate field, and extra keys", () => {
    expect(parseBotNeedsData(request({ capabilityId: "other" }), plan(true))).toBeNull();
    expect(parseBotNeedsData(request({ objectRef: "other" }), plan(true))).toBeNull();
    expect(parseBotNeedsData(request({ fields: ["riskFlag"] }), plan(true))).toBeNull();
    expect(parseBotNeedsData(request({ fields: ["supplementalNote", "supplementalNote"] }), plan(true))).toBeNull();
    expect(parseBotNeedsData(request({ extra: true }), plan(true))).toBeNull();
  });

  it("rejects sensitive and excessive field requests", () => {
    expect(parseBotNeedsData(request({ fields: ["privateToken"] }), {
      ...plan(true), allowedDataFields: ["privateToken"],
    })).toBeNull();
    expect(parseBotNeedsData(request({ fields: Array(21).fill("supplementalNote") }), plan(true))).toBeNull();
  });
});
