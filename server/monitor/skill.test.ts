import { describe, expect, it } from "vitest";
import { makeSkillSnapshot, parseSkillSnapshot, skillContentError } from "./skill.ts";

describe("versioned Skill content", () => {
  it("accepts bounded plain text and rejects empty, oversized, and control-character content", () => {
    expect(skillContentError("Use the approved checks.\nKeep evidence references." )).toBeNull();
    expect(skillContentError("  ")).toBe("Skill 正文不能为空");
    expect(skillContentError("x".repeat(4_001))).toContain("最多 4000");
    expect(skillContentError("safe\u0000unsafe")).toContain("控制字符");
  });

  it("verifies the immutable content hash and capability version", () => {
    const snapshot = makeSkillSnapshot({
      skillRef: "fixture://review",
      capabilityId: "skill-capability-v1",
      capabilityVersion: 2,
      content: "Use the approved evidence only.",
    });
    expect(parseSkillSnapshot(snapshot)).toEqual(snapshot);
    expect(parseSkillSnapshot({ ...snapshot, content: "Changed after approval." })).toBeNull();
    expect(parseSkillSnapshot({ ...snapshot, capabilityVersion: 0 })).toBeNull();
  });
});
