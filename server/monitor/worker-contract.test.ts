import { describe, expect, it } from "vitest";
import { fixtureObjectObservedAt, parseBotNeedsData, parseBotVerdict, type BotJudgmentPlan } from "../worker.ts";
import { FixtureSourceAdapter } from "../monitor/adapters/source/fixture.ts";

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

  it("allows a verdict to cite evidence from multiple supplemental rounds", () => {
    const current = plan(true);
    const multiRoundPlan: BotJudgmentPlan = {
      ...current,
      targets: current.targets.map((target) => ({
        ...target,
        evidenceId: "supplemental-round-2",
        supportingEvidence: [
          { evidenceId: "evidence-fixture", fields: { riskFlag: true } },
          { evidenceId: "supplemental-round-1", fields: { supplementalNote: "first" } },
          { evidenceId: "supplemental-round-2", fields: { supplementalStatus: "second" } },
        ],
      })),
    };
    const multiRoundReply = JSON.stringify({
      kind: "verdict",
      items: [{
        checkId: "rule-version-fixture:risk",
        status: "RISK",
        reason: "Fixture response cites both supplemental reads.",
        evidenceIds: ["evidence-fixture", "supplemental-round-1", "supplemental-round-2"],
      }],
    });
    expect(parseBotVerdict(multiRoundReply, multiRoundPlan)?.[0]?.evidenceIds).toEqual([
      "evidence-fixture", "supplemental-round-1", "supplemental-round-2",
    ]);
    expect(parseBotVerdict(multiRoundReply.replace("supplemental-round-1", "fabricated"), multiRoundPlan)).toBeNull();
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

describe("fixture source observation time", () => {
  const now = new Date();
  const stale = new Date(now.getTime() - 120_000).toISOString();
  const fresh = now.toISOString();

  it("uses source observation time independently of the event timestamp", () => {
    expect(fixtureObjectObservedAt([{
      objectType: "release", objectRef: "r1", happenedAt: fresh, sourceObservedAt: stale,
    }], "release", "r1")).toBe(stale);
    expect(fixtureObjectObservedAt([{
      objectType: "release", objectRef: "r1", happenedAt: stale, sourceObservedAt: fresh,
    }], "release", "r1")).toBe(fresh);
  });

  it("fails closed when observation time is missing, invalid, or ambiguous", () => {
    expect(fixtureObjectObservedAt([{ objectType: "release", objectRef: "r1", happenedAt: fresh }], "release", "r1")).toBeNull();
    expect(fixtureObjectObservedAt([{
      objectType: "release", objectRef: "r1", sourceObservedAt: "not-a-date",
    }], "release", "r1")).toBeNull();
    expect(fixtureObjectObservedAt([
      { objectType: "release", objectRef: "r1", sourceObservedAt: fresh },
      { objectType: "release", objectRef: "r1", sourceObservedAt: fresh },
    ], "release", "r1")).toBeNull();
  });

  it("classifies freshness from source observation time rather than event time", async () => {
    async function read(happenedAt: string, sourceObservedAt: string) {
      const sample = { sourceEventId: "sample", objectType: "release", objectRef: "r1", happenedAt, sourceObservedAt, payload: { riskFlag: true } };
      const observedAt = fixtureObjectObservedAt([sample], "release", "r1");
      const adapter = new FixtureSourceAdapter({
        sourceId: "source-fixture", scope: { project: "p" }, records: [sample], observedAt, freshnessSeconds: 60,
      });
      return adapter.readObject({
        sourceId: "source-fixture",
        scope: { project: "p" },
        now,
        objectType: "release",
        objectRef: "r1",
        fields: ["riskFlag"],
      });
    }

    const freshEventWithStaleObservation = await read(fresh, stale);
    expect(freshEventWithStaleObservation.verificationStatus).toBe("STALE");
    const staleEventWithFreshObservation = await read(stale, fresh);
    expect(staleEventWithFreshObservation.verificationStatus).toBe("READY");
  });
});
