import { expect, it, vi } from "vitest";
import { createNewsReader, newsQuery, parseFeed } from "./public-news.ts";

it("recognizes headline requests without taking over ordinary writing and project lookups", () => {
  expect(newsQuery("你能搜索今天有什么新闻吗？")).toEqual({day:"今天",keyword:""});
  expect(newsQuery("帮我查一下今天关于 AI 的科技新闻")).toEqual({day:"今天",channel:"科技",keyword:"AI"});
  for (const input of ["写一篇新闻稿","如何搜索新闻？","什么是新闻？","我今天读新闻时想到了一个问题","查看新闻系统的告警","不要搜索今天的新闻","监控头条更新并提醒我"]) {
    expect(newsQuery(input), input).toBeUndefined();
  }
});

const xml = (host:string,at:string) => `<rss><channel><item>
  <title><![CDATA[AI & 新品]]></title><link>https://${host}/item</link><pubDate>${at}</pubDate>
</item></channel></rss>`;

it("accepts only publisher links and valid dates, rejects external entity declarations", () => {
  const at = new Date().toUTCString();
  expect(parseFeed(xml("www.ithome.com",at),"科技")[0]?.title).toBe("AI & 新品");
  expect(() => parseFeed(xml("www.ithome.com.example.org",at),"科技")).toThrow();
  expect(() => parseFeed(xml("www.ithome.com","invalid"),"科技")).toThrow();
  expect(() => parseFeed('<!DOCTYPE rss SYSTEM "http://invalid.example/">' + xml("www.ithome.com",at),"科技")).toThrow();
});

it("uses Beijing calendar days, deduplicates and shares cached feeds, never labels stale data as current", async () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date("2026-12-14T16:01:00Z"));
    const load = vi.fn(async () => [
      ...parseFeed(xml("www.ithome.com","2026-12-14T16:00:30Z"),"科技"),
      ...parseFeed(xml("www.ithome.com","2026-12-14T15:59:59Z"),"科技"),
      ...parseFeed(xml("www.ithome.com","2026-12-14T17:00:00Z"),"科技"),
    ]);
    const read = createNewsReader(load);
    const [a,b] = await Promise.all([read(newsQuery("查今天新闻")!),read(newsQuery("查昨天新闻")!)]);
    expect(load).toHaveBeenCalledTimes(5);
    expect(a.references.map(item => item.publishedAt)).toEqual(["2026-12-14T16:00:30.000Z"]);
    expect(b.references.map(item => item.publishedAt)).toEqual(["2026-12-14T15:59:59.000Z"]);
    expect((await read(newsQuery("查今天足球新闻")!)).references).toHaveLength(0);
    vi.advanceTimersByTime(125000);
    await read(newsQuery("今日新闻")!);
    expect(load).toHaveBeenCalledTimes(10);
  } finally { vi.useRealTimers(); }
});

it("shows source failure instead of inventing a headline", async () => {
  const read = createNewsReader(async channel => {
    if (channel === "综合") return [];
    throw new Error("offline");
  });
  expect((await read(newsQuery("查今日新闻")!)).content).toContain("部分新闻源");
  expect((await read(newsQuery("查今日财经新闻")!)).content).toContain("暂时无法读取");
});
