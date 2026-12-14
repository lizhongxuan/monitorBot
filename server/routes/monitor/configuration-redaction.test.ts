import { describe, expect, it } from "vitest";
import { redactVersionFields } from "./configuration-redaction.ts";

describe("configuration version response redaction", () => {
  it("removes private fields from nested version snapshots without changing the source", () => {
    const item = {
      id: "collector-1",
      versions: [
        { version: 1, credentialRef: "secret://internal", skillSnapshot: { content: "private Skill text" }, definition: { source: "fixture" } },
        { version: 2, credentialRef: null, definition: { source: "fixture" } },
      ],
    };

    expect(redactVersionFields(item, ["credentialRef", "skillSnapshot"])).toEqual({
      id: "collector-1",
      versions: [
        { version: 1, definition: { source: "fixture" } },
        { version: 2, definition: { source: "fixture" } },
      ],
    });
    expect(item.versions[0]?.credentialRef).toBe("secret://internal");
  });

  it("leaves rows without version arrays unchanged", () => {
    const item = { id: "rule-1", status: "ACTIVE" };
    expect(redactVersionFields(item, ["skillRef"])).toBe(item);
  });
});
