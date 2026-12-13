import { describe, expect, it } from "vitest";

import { FixtureSourceAdapter } from "./fixture.ts";
import {
  SourceAdapterError,
  type SourceAdapterErrorCode,
  type SourceObjectReadInput,
} from "./contract.ts";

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

function objectReadInput(overrides: Partial<SourceObjectReadInput> = {}): SourceObjectReadInput {
  return {
    sourceId,
    scope,
    objectType: "release",
    objectRef: "r1",
    fields: ["release.inScope", "commit.merged"],
    now,
    ...overrides,
  };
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

  it("reads only the requested fields from one exact object and reports missing fields", async () => {
    const adapter = fixture({
      records: [{
        sourceEventId: "release-object-1",
        objectType: "release",
        objectRef: "r1",
        payload: {
          release: { inScope: true },
          commit: { merged: true, sha: "fixture-sha" },
          secret: "must not be returned",
        },
      }],
    });
    const result = await adapter.readObject!(objectReadInput({
      fields: ["release.inScope", "commit.merged", "candidate.association"],
    }));

    expect(result).toMatchObject({ status: "READY", verificationStatus: "READY" });
    expect(result.fields).toEqual({ release: { inScope: true }, commit: { merged: true } });
    expect(result.missingFields).toEqual(["candidate.association"]);
    expect(JSON.stringify(result)).not.toContain("must not be returned");
    expect(JSON.stringify(result)).not.toContain("fixture-sha");
  });

  it("returns NOT_FOUND when no object has the exact requested type and reference", async () => {
    const result = await fixture().readObject!(objectReadInput({ objectType: "build", objectRef: "r1" }));

    expect(result).toMatchObject({ status: "NOT_FOUND", verificationStatus: "READY", fields: {}, missingFields: [] });
  });

  it("returns UNKNOWN without object contents when the exact match is ambiguous", async () => {
    const adapter = fixture({
      records: [
        { sourceEventId: "duplicate-1", objectType: "release", objectRef: "r1", payload: { secret: "first" } },
        { sourceEventId: "duplicate-2", objectType: "release", objectRef: "r1", payload: { secret: "second" } },
      ],
    });
    const result = await adapter.readObject!(objectReadInput({ fields: ["secret"] }));

    expect(result).toMatchObject({ status: "UNKNOWN", verificationStatus: "READY", fields: {}, missingFields: [] });
    expect(JSON.stringify(result)).not.toContain("first");
    expect(JSON.stringify(result)).not.toContain("second");
  });

  it("reuses verification and returns no fields for mismatched or stale sources", async () => {
    const adapter = fixture();
    const mismatch = await adapter.readObject!(objectReadInput({ scope: { project: "other" } }));
    expect(mismatch).toMatchObject({
      status: "UNKNOWN", verificationStatus: "SCOPE_MISMATCH", fields: {}, missingFields: [],
    });

    const stale = fixture({ observedAt: "2026-12-12T23:55:00.000Z", freshnessSeconds: 60 });
    const staleResult = await stale.readObject!(objectReadInput({ fields: Array(51).fill("too.many") }));
    expect(staleResult).toMatchObject({ status: "UNKNOWN", verificationStatus: "STALE", fields: {}, missingFields: [] });
  });

  it("rejects excessive field counts, overlong or deep paths, and prototype paths", async () => {
    const adapter = fixture();
    await expectAdapterError(adapter.readObject!(objectReadInput({ fields: [] })), "SOURCE_FIELD_LIMIT_INVALID");
    await expectAdapterError(
      adapter.readObject!(objectReadInput({ fields: Array(51).fill("field") })),
      "SOURCE_FIELD_LIMIT_INVALID",
    );
    await expectAdapterError(
      adapter.readObject!(objectReadInput({ fields: ["x".repeat(201)] })),
      "SOURCE_FIELD_PATH_INVALID",
    );
    await expectAdapterError(
      adapter.readObject!(objectReadInput({ fields: [Array.from({ length: 33 }, (_, index) => `s${index}`).join(".")] })),
      "SOURCE_FIELD_PATH_INVALID",
    );
    for (const path of ["__proto__.polluted", "payload.constructor.name", "payload.prototype.key"]) {
      await expectAdapterError(adapter.readObject!(objectReadInput({ fields: [path] })), "SOURCE_FIELD_PATH_INVALID");
    }
  });
});
