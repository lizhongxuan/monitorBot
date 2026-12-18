import { expect, it } from "vitest";
import { workSources } from "./work-sources";

const first = { title: "甲", url: "https://example.org/news", snippet: "含逗号, 和括号 }" };
const second = { title: "乙", url: "https://example.com/news", snippet: "未写完" };
const text = JSON.stringify({ results: [first, second] });

it("shows only complete fields and never reconstructs a partial URL", () => {
  const read = (end: number) => workSources("web_search", { text: text.slice(0, end), cut: 0, clipped: true });
  expect(read(text.indexOf("未写完") + 1)).toMatchObject([{ title: "甲", snippet: first.snippet }, { title: "乙", snippet: "" }]);
  expect(read(text.indexOf("example.com") + 5)).toHaveLength(1);
  expect(workSources("web_search", { text, cut: 0 })).toHaveLength(2);
  expect(workSources("other", { text, cut: 0 })).toEqual([]);
});

it("does not link credentials, masked addresses or unsafe protocols", () => {
  const results = ["https://me:password@a.test", "javascript:alert(1)", "https://example.org/?token=***", "/app"]
    .map(url => ({ ...first, url }));
  expect(workSources("web_search", { text: JSON.stringify({results}), cut: 0 })).toEqual([]);
});
