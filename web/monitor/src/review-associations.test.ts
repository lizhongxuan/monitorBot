import { describe, expect, it } from "vitest";

import type { ReviewedConfiguration } from "./types";
import { reviewAssociation, reusableCollectorCandidates, reuseSelectionKey, type ReviewItem } from "./review-associations";

function item(kind: ReviewItem["kind"], id: string, status: string, definition: Record<string, unknown>, extra: Partial<ReviewedConfiguration> = {}): ReviewItem {
  return {
    kind,
    id,
    name: id,
    status,
    currentVersion: 1,
    runningVersion: status === "ACTIVE" ? 1 : null,
    approvedVersion: status === "ACTIVE" ? 1 : null,
    versions: [{ version: 1, capabilityVersion: 1, currentCapabilityVersion: 1, status: status === "ACTIVE" ? "APPROVED" : "PENDING_REVIEW", createdAt: "2026-12-14T00:00:00.000Z", definition }],
    ...extra,
  };
}

describe("review configuration associations", () => {
  it("pairs a generated rule and collector only by exact request, capability, and object", () => {
    const rule = item("rules", "rule-1", "DRAFT", { requestId: "request-1", capabilityId: "cap-1", objectType: "release" });
    const collector = item("collectors", "collector-1", "DRAFT", { requestId: "request-1", capabilityId: "cap-1", objectType: "release" });
    const unrelated = item("collectors", "collector-2", "DRAFT", { requestId: "request-2", capabilityId: "cap-1", objectType: "release" });

    expect(reviewAssociation(rule, [rule, collector, unrelated])).toMatchObject({
      requestIds: ["request-1"],
      peer: { id: "collector-1", currentVersion: 1 },
      ambiguous: false,
    });
  });

  it("does not infer a pair when request or binding metadata is missing or ambiguous", () => {
    const rule = item("rules", "rule-1", "DRAFT", { capabilityId: "cap-1", objectType: "release" });
    const collector = item("collectors", "collector-1", "DRAFT", { capabilityId: "cap-1", objectType: "release" });
    expect(reviewAssociation(rule, [rule, collector])).toEqual({ requestIds: [], ambiguous: false });

    const linkedRule = item("rules", "rule-2", "DRAFT", { requestId: "request-1", capabilityId: "cap-1", objectType: "release" });
    const linkedCollector = item("collectors", "collector-2", "DRAFT", { requestId: "request-1", capabilityId: "cap-1", objectType: "release" });
    const duplicate = item("collectors", "collector-3", "DRAFT", { requestId: "request-1", capabilityId: "cap-1", objectType: "release" });
    expect(reviewAssociation(linkedRule, [linkedRule, linkedCollector, duplicate])).toMatchObject({ ambiguous: true });
  });

  it("keeps the selected running version across a draft, but invalidates a cutover or changed authorization", () => {
    const binding = {capabilityId:"cap", objectType:"release"};
    const rule = item("rules","rule","DRAFT",binding);
    const a = item("collectors","same-name","ACTIVE",binding);
    const selection = reuseSelectionKey(a);
    const v1 = a.versions[0]!;
    a.versions.push({...v1, version:2, status:"PENDING_REVIEW"});
    a.currentVersion = 2;
    expect(reuseSelectionKey(a)).toBe(selection);
    a.versions[1]!.status = "APPROVED";
    a.runningVersion = 2;
    expect(reuseSelectionKey(a)).not.toBe(selection);
    expect(reuseSelectionKey(a)).not.toBe("");
    a.versions[1]!.currentCapabilityVersion = 2;
    expect(reuseSelectionKey(a)).toBe("");
    expect(reusableCollectorCandidates(rule, [a])).toEqual([]);
    a.versions[1]!.capabilityVersion = 2;
    expect(reuseSelectionKey(a)).not.toBe(selection);
    expect(reusableCollectorCandidates(rule, [{...a, connectionManaged:true}])).toEqual([]);
    a.versions[1]!.capabilityVersion = null;
    expect(reusableCollectorCandidates(rule, [a])).toEqual([]);
  });

  it("offers only currently active, approved collectors matching the rule binding", () => {
    const rule = item("rules", "rule-1", "DRAFT", { capabilityId: "cap-1", objectType: "release" });
    const active = item("collectors", "collector-active", "ACTIVE", { capabilityId: "cap-1", objectType: "release" });
    const otherCapability = item("collectors", "collector-other-capability", "ACTIVE", { capabilityId: "cap-2", objectType: "release" });
    const pending = item("collectors", "collector-pending", "DRAFT", { capabilityId: "cap-1", objectType: "release" });
    const paused = item("collectors", "collector-paused", "PAUSED", { capabilityId: "cap-1", objectType: "release" }, { approvedVersion: 1 });

    const notValidated = { ...active, id: "collector-not-yet-validated", runningVersion: null };
    expect(reusableCollectorCandidates(rule, [rule, paused, pending, otherCapability, notValidated, active]).map((candidate) => candidate.id))
      .toEqual(["collector-active"]);
  });
});
