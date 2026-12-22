import { describe, expect, it } from "vitest";
import { composeOmbMessageText } from "./omb-api";

describe("OpenMausBot wire message composition", () => {
  it("formats uploaded images and files as XML-escaped inline tags matching OpenMausBot", () => {
    const out = composeOmbMessageText("帮我看看这两份资料", [
      { kind: "image", path: "/tmp/a&b.png", mime: "image/png", name: 'shot "1".png', bytes: 100 },
      { kind: "file", path: "/tmp/report<2>.csv", mime: "text/csv", name: "report.csv", bytes: 200 },
    ]);
    expect(out).toBe(
      '<attached-image path="/tmp/a&amp;b.png" name="shot &quot;1&quot;.png" />\n' +
      '<attached-file path="/tmp/report&lt;2&gt;.csv" name="report.csv" />\n\n' +
      "帮我看看这两份资料",
    );
  });

  it("handles text-only and attachment-only payloads cleanly", () => {
    expect(composeOmbMessageText("  你好  ", [])).toBe("你好");
    expect(composeOmbMessageText("", [{ kind: "file", path: "/a/b.txt", mime: "text/plain", name: "b.txt", bytes: 10 }]))
      .toBe('<attached-file path="/a/b.txt" name="b.txt" />');
  });
});
