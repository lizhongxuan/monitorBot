import { describe, expect, it } from "vitest";

import { FixtureSourceAdapter } from "./fixture.ts";
import { SourceAdapterError, type SourceAdapterErrorCode } from "./contract.ts";

const now = new Date("2026-12-13T00:00:00.000Z");
const sourceId = "capability-fixture-release";
const scope = { project: "synthetic" };

function fixture(overrides: Partial<ConstructorParameters<typeof FixtureSourceAdapter>[0]> = {}) {
  return new FixtureSourceAdapter({
    sourceId,
    scope,
    observedAt: "2026-12-12T23:59:00.000Z",
    freshnessSeconds: 120,
    records: [
      { sourceEventId: "release-1", objectType: "release", objectRef: "r1", payload: { riskFlag: true } },
      { sourceEventId: "release-2", objectType: "release", objectRef: "r2", payload: { riskFlag: false } },
      { objectType: "release", objectRef: "r3", riskFlag: null },
    ],
    ...overrides,
  });
}

async function expectAdapterError(promise: Promise<unknown>, code: SourceAdapterErrorCode) {
  await expect(promise).rejects.toMatchObject({ name: "SourceAdapterError", code });
}

describe("FixtureSourceAdapter", () => {
  it("walks bounded pages in order and returns an opaque continuation cursor", async () => {
    const adapter = fixture();
    const first = await adapter.readPage({ sourceId, scope, cursor: null, limit: 2, now });
    expect(first.records.map((record) => record.sourceEventId)).toEqual(["release-1", "release-2"]);
    expect(first.nextCursor).toBeTruthy();
    expect(first.observedAt).toBe("2026-12-12T23:59:00.000Z");

    const second = await adapter.readPage({ sourceId, scope, cursor: first.nextCursor, limit: 2, now });
    expect(second.records.map((record) => record.sourceEventId)).toHaveLength(1);
    expect(second.records[0]).toMatchObject({
      objectType: "release",
      objectRef: "r3",
      payload: { riskFlag: null },
    });
    expect(second.nextCursor).toBeNull();
  });

  it("preserves valid source IDs and derives stable IDs from canonical record content", async () => {
    const left = fixture({ records: [{ z: 1, a: { y: 2, x: 3 } }] });
    const right = fixture({ records: [{ a: { x: 3, y: 2 }, z: 1 }] });
    const first = await left.readPage({ sourceId, scope, cursor: null, limit: 1, now });
    const second = await right.readPage({ sourceId, scope, cursor: null, limit: 1, now });
    expect(first.records[0]?.sourceEventId).toMatch(/^fixture-sha256-[a-f0-9]{64}$/);
    expect(first.records[0]?.sourceEventId).toBe(second.records[0]?.sourceEventId);

    const explicit = await fixture({ records: [{ sourceEventId: "stable-source-id", riskFlag: true }] })
      .readPage({ sourceId, scope, cursor: null, limit: 1, now });
    expect(explicit.records[0]?.sourceEventId).toBe("stable-source-id");
  });

  it("rejects malformed cursors, out-of-range cursors, and invalid page sizes", async () => {
    const adapter = fixture();
    await expectAdapterError(adapter.readPage({ sourceId, scope, cursor: "not-a-cursor", limit: 1, now }), "SOURCE_CURSOR_INVALID");
    await expectAdapterError(adapter.readPage({ sourceId, scope, cursor: Buffer.from("fixture-v1:99").toString("base64url"), limit: 1, now }), "SOURCE_CURSOR_INVALID");
    await expectAdapterError(adapter.readPage({ sourceId, scope, cursor: null, limit: 0, now }), "SOURCE_PAGE_SIZE_INVALID");
    await expectAdapterError(adapter.readPage({ sourceId, scope, cursor: null, limit: 101, now }), "SOURCE_PAGE_SIZE_INVALID");
  });

  it("reports and blocks a scope mismatch", async () => {
    const adapter = fixture();
    const result = await adapter.verify({ sourceId, scope: { project: "other" }, now });
    expect(result).toMatchObject({ status: "SCOPE_MISMATCH", reason: expect.any(String) });
    await expectAdapterError(adapter.readPage({ sourceId, scope: { project: "other" }, cursor: null, limit: 1, now }), "SOURCE_SCOPE_MISMATCH");
  });

  it("keeps stale and missing freshness information distinct from ready data", async () => {
    const stale = fixture({ observedAt: "2026-12-12T23:55:00.000Z", freshnessSeconds: 60 });
    await expect(stale.verify({ sourceId, scope, now })).resolves.toMatchObject({ status: "STALE" });
    await expectAdapterError(stale.readPage({ sourceId, scope, cursor: null, limit: 1, now }), "SOURCE_STALE");

    const unknown = fixture({ observedAt: null, freshnessSeconds: 60 });
    await expect(unknown.verify({ sourceId, scope, now })).resolves.toMatchObject({ status: "UNKNOWN" });
    await expectAdapterError(unknown.readPage({ sourceId, scope, cursor: null, limit: 1, now }), "SOURCE_NOT_READY");

    const thresholdUnknown = fixture({ observedAt: "2026-12-12T23:59:00.000Z", freshnessSeconds: null });
    await expect(thresholdUnknown.verify({ sourceId, scope, now })).resolves.toMatchObject({ status: "UNKNOWN" });
  });

  it("reports unavailable sources and rejects malformed configuration or records", async () => {
    const unavailable = fixture({ available: false });
    await expect(unavailable.verify({ sourceId, scope, now })).resolves.toMatchObject({ status: "UNAVAILABLE" });
    await expectAdapterError(unavailable.readPage({ sourceId, scope, cursor: null, limit: 1, now }), "SOURCE_UNAVAILABLE");
    expect(() => fixture({ records: [null] })).toThrowError(SourceAdapterError);
    expect(() => fixture({ records: [{ sourceEventId: "bad\nkey", value: 1 }] })).toThrowError(SourceAdapterError);
    expect(() => fixture({ sourceId: "" })).toThrowError(SourceAdapterError);
    expect(() => fixture({ observedAt: "not-a-date" })).toThrowError(SourceAdapterError);
  });

  it("does not guess source timestamps or freshness thresholds", async () => {
    const adapter = fixture({ observedAt: null, freshnessSeconds: null });
    await expect(adapter.verify({ sourceId, scope, now })).resolves.toMatchObject({
      status: "UNKNOWN",
      observedAt: null,
      freshnessSeconds: null,
    });
  });
});
