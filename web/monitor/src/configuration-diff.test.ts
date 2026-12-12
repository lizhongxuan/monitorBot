import { describe, expect, it } from "vitest";
import { diffConfiguration } from "./configuration-diff";

describe("configuration version preview diff", () => {
  it("shows changed, added, and removed fields in stable path order", () => {
    expect(diffConfiguration(
      { severity: "MEDIUM", definition: { checks: [{ field: "riskFlag" }], old: true } },
      { severity: "HIGH", definition: { checks: [{ field: "riskFlag" }], added: false } },
    )).toEqual([
      { path: "/definition/added", kind: "added", before: "（不存在）", after: "false" },
      { path: "/definition/old", kind: "removed", before: "true", after: "（不存在）" },
      { path: "/severity", kind: "changed", before: '"MEDIUM"', after: '"HIGH"' },
    ]);
  });

  it("treats arrays as a single reviewable change and encodes path segments", () => {
    expect(diffConfiguration({ "a/b": [1, 2] }, { "a/b": [1, 3] })).toEqual([
      { path: "/a~1b", kind: "changed", before: "[\n  1,\n  2\n]", after: "[\n  1,\n  3\n]" },
    ]);
  });

  it("caps the preview list for large versions", () => {
    const before = Object.fromEntries(Array.from({ length: 120 }, (_, index) => [`field-${index}`, index]));
    const after = Object.fromEntries(Array.from({ length: 120 }, (_, index) => [`field-${index}`, index + 1]));
    expect(diffConfiguration(before, after)).toHaveLength(100);
  });

  it("bounds deeply nested values without overflowing the preview", () => {
    const nested = (leaf: string) => {
      let value: unknown = leaf;
      for (let index = 0; index < 400; index += 1) value = { child: value };
      return value;
    };
    const changes = diffConfiguration({ nested: nested("before") }, { nested: nested("after") });
    expect(changes).toHaveLength(1);
    expect(changes[0]?.path.split("/").length).toBeLessThan(60);
    expect(changes[0]?.before).toContain("预览已截断");
  });
});
