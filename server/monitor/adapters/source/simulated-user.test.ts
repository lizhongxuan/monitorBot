import { describe, expect, it } from "vitest";

import { SourceAdapterError } from "./contract.ts";
import { createRegisteredSourceAdapter } from "./factory.ts";
import {
  SIMULATED_USER_OBJECT_TYPE,
  SimulatedUserSourceAdapter,
} from "./simulated-user.ts";

const sourceId = "11111111-1111-4111-8111-111111111111";
const sourceRef = "fixture://simulated-user/demo-alice";
const scope = { userId: "demo-alice" };
const observedAt = "2026-12-13T10:00:00.000Z";
const now = new Date("2026-12-13T10:00:20.000Z");

function adapter(overrides: Partial<ConstructorParameters<typeof SimulatedUserSourceAdapter>[0]> = {}) {
  return new SimulatedUserSourceAdapter({
    sourceId,
    sourceRef,
    objectType: SIMULATED_USER_OBJECT_TYPE,
    scope,
    observedAt,
    freshnessSeconds: 120,
    cadenceSeconds: 3_600,
    ...overrides,
  });
}

describe("SimulatedUserSourceAdapter", () => {
  it("generates bounded, user-scoped synthetic activity with stable event IDs per polling window", async () => {
    const first = adapter();
    const page = await first.readPage({ sourceId, scope, cursor: null, limit: 100, now });
    const repeated = await adapter().readPage({ sourceId, scope, cursor: null, limit: 100, now });

    expect(page.records).toHaveLength(5);
    expect(page).toMatchObject({ sourceId, nextCursor: null, observedAt });
    expect(page.records).toEqual(repeated.records);
    expect(page.records.every((event) => event.objectType === SIMULATED_USER_OBJECT_TYPE
      && event.objectRef?.startsWith("sim-user/demo-alice/")
      && event.payload.synthetic === true
      && event.payload.userId === "demo-alice"
      && Number.isInteger(event.payload.riskScore)
      && Number(event.payload.riskScore) >= 0 && Number(event.payload.riskScore) <= 100
      && Date.parse(event.happenedAt ?? "") <= Date.parse(observedAt))).toBe(true);

    const other = await adapter({ sourceRef: "fixture://simulated-user/demo-bob", scope: { userId: "demo-bob" } })
      .readPage({ sourceId, scope: { userId: "demo-bob" }, cursor: null, limit: 100, now });
    expect(other.records.map((event) => event.sourceEventId)).not.toEqual(page.records.map((event) => event.sourceEventId));
    expect(other.records.every((event) => event.payload.userId === "demo-bob")).toBe(true);
  });

  it("resumes a bounded page cursor using the original polling window", async () => {
    const original = adapter();
    const firstPage = await original.readPage({ sourceId, scope, cursor: null, limit: 2, now });
    const secondPage = await original.readPage({ sourceId, scope, cursor: firstPage.nextCursor, limit: 2, now });
    const restarted = adapter({ observedAt: "2026-12-13T10:00:40.000Z" });
    const resumed = await restarted.readPage({
      sourceId,
      scope,
      cursor: firstPage.nextCursor,
      limit: 2,
      now: new Date("2026-12-13T10:00:40.000Z"),
    });

    expect(firstPage.records).toHaveLength(2);
    expect(firstPage.nextCursor).toBeTruthy();
    expect(secondPage.records).toHaveLength(2);
    expect(resumed.records).toEqual(secondPage.records);
    expect(resumed.nextCursor).toBeTruthy();
  });

  it("reads exact synthetic event fields and rejects a different user's scope", async () => {
    const source = adapter();
    const page = await source.readPage({ sourceId, scope, cursor: null, limit: 1, now });
    const record = page.records[0]!;
    const result = await source.readObject!({
      sourceId,
      scope,
      now,
      objectType: SIMULATED_USER_OBJECT_TYPE,
      objectRef: record.objectRef!,
      fields: ["userId", "riskScore", "synthetic", "notPresent"],
    });

    expect(result).toMatchObject({
      status: "READY",
      verificationStatus: "READY",
      fields: { userId: "demo-alice", riskScore: record.payload.riskScore, synthetic: true },
      missingFields: ["notPresent"],
    });
    await expect(source.readPage({ sourceId, scope: { userId: "demo-bob" }, cursor: null, limit: 1, now }))
      .rejects.toMatchObject({ code: "SOURCE_SCOPE_MISMATCH" });
  });

  it("allows registration only in development and test and requires a matching user scope", () => {
    const options = {
      sourceId,
      sourceRef,
      objectType: SIMULATED_USER_OBJECT_TYPE,
      scope,
      sampleEvents: [],
      observedAt,
      freshnessSeconds: 120,
    };
    expect(() => createRegisteredSourceAdapter(options, "production"))
      .toThrowError(expect.objectContaining({ code: "SOURCE_NOT_READY" }));
    expect(() => createRegisteredSourceAdapter({ ...options, scope: { userId: "demo-bob" } }, "development"))
      .toThrowError(SourceAdapterError);
    expect(() => createRegisteredSourceAdapter({ ...options, sampleEvents: [{ riskScore: 20 }] }, "test"))
      .toThrowError(expect.objectContaining({ code: "SOURCE_CONFIGURATION_INVALID" }));
    expect(createRegisteredSourceAdapter(options, "test")).toBeInstanceOf(SimulatedUserSourceAdapter);
  });
});
