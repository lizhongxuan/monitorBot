import { createHash } from "node:crypto";
import { SaxesParser } from "saxes";
import type { ChatReference } from "../../../web/monitor/src/chat-contract.ts";

type Article = Extract<ChatReference, {kind:"news"}>;
const feeds = {
  综合: "https://www.chinanews.com.cn/rss/scroll-news.xml",
  国内: "https://www.chinanews.com.cn/rss/china.xml",
  国际: "https://www.chinanews.com.cn/rss/world.xml",
  财经: "https://www.chinanews.com.cn/rss/finance.xml",
  科技: "https://www.ithome.com/rss/",
} as const;
type Channel = keyof typeof feeds;
type Query = { day: "今天" | "昨天" | "最近"; channel?: Channel; keyword: string };

// Only route a request to read headlines. Writing, monitoring and project lookups
// must not become searches just because the input mentions news.
export function newsQuery(raw: string): Query | undefined {
  const text = raw.normalize("NFKC").trim();
  if (!/新闻|快讯|头条|资讯/.test(text) || text.length > 120 ||
    /不要|不用|无需|别搜|不想|监控|告警|工单|任务|提醒|定时|订阅|写|翻译|如何|怎么|为什么|什么是|是什么|解释|总结|分析|改编|第[一二三四五\d]+条|https?:/.test(text)) return;
  const request = text.replace(/\s+/g,"").replace(/[?？!！。，,吗呢呀啊吧]+$/,"");
  const polite = /^(?:你能不能|能不能|你可以|可以|能否|请问|帮我|给我|我想|你能|帮忙|麻烦|请)+/;
  const verb = /^(?:搜索|搜一下|搜一搜|搜|查询|查一下|查一查|查|找一下|找|看看|看一下|看|了解|读|列出|告诉我|推荐)(?:一下)?/;
  const detail = request.replace(polite,"");
  const explicit = verb.test(detail) || /有什么|有哪些|有没有/.test(detail);
  // A mention in a sentence such as “我今天读新闻时...” should stay in chat.
  if (!explicit && !/^(?:今天|今日|昨天|昨日|最新|最近|实时|热门|国内|国际|科技|财经|综合|的)*(?:新闻|资讯|快讯|头条)$/.test(detail)) return;
  const channel = Object.keys(feeds).find(k => detail.includes(k)) as Channel | undefined;
  const keyword = detail.replace(verb,"")
    .replace(/有没有|有哪些|有什么|发生了|几条|[一二三四五\d]+条|关于|方面|相关|今天|今日|昨天|昨日|最新|最近|实时|热门|热点|头条|新闻|快讯|资讯|[，,：:]/g,"")
    .replace(channel ?? "", "").replace(/^的|的$/g,"");
  return {
    day: /昨[天日]/.test(text) ? "昨天" : /今天|今日/.test(text) ? "今天" : "最近",
    ...(channel ? {channel} : {}), keyword,
  };
}

export function parseFeed(xml: string, channel: Channel): Article[] {
  const parser = new SaxesParser();
  const site = new URL(feeds[channel]);
  const items: Article[] = [];
  let item: Record<string,string> | undefined;
  let field = "";
  parser.on("doctype", () => { throw new Error("No DTD in news feeds"); });
  parser.on("opentag", tag => {
    if (tag.name === "item") item = {};
    field = ["title","link","pubDate"].includes(tag.name) ? tag.name : "";
  });
  const read = (part:string) => { if (item && field) item[field] = (item[field] ?? "") + part; };
  parser.on("text", read);
  parser.on("cdata", read);
  parser.on("closetag", tag => {
    field = "";
    if (tag.name !== "item" || !item) return;
    const {title,link,pubDate} = item;
    item = undefined;
    const url = link && URL.parse(link);
    const at = Date.parse(pubDate ?? "");
    if (!title?.trim() || !url || url.origin !== site.origin || url.username || url.password ||
        url.href.length > 1024 || !Number.isFinite(at)) return;
    items.push({kind:"news", id:createHash("sha256").update(url.href).digest("hex").slice(0,24),
      title:title.trim().slice(0,240), url:url.href, publishedAt:new Date(at).toISOString(),
      source:channel === "科技" ? "IT之家" : "中国新闻网"});
  });
  parser.write(xml).close();
  if (!items.length) throw new Error("No valid articles");
  return items;
}

// Keep requests constant. No keyword, user identifier, model prompt or conversation
// leaves the service. Cache only the public feed and coalesce concurrent refreshes.
async function readFeed(channel: Channel) {
  const res = await fetch(feeds[channel], {redirect:"error", signal:AbortSignal.timeout(5000)});
  if (!res.ok || !res.body) throw new Error("Feed unavailable");
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    bytes += part.value.length;
    if (bytes > 1024 * 1024) {
      await reader.cancel();
      throw new Error("Feed too large");
    }
    chunks.push(part.value);
  }
  return parseFeed(Buffer.concat(chunks).toString("utf8"),channel);
}

const dayAt = (at:number) => new Date(at + 8 * 3600000).toISOString().slice(0,10);
export function createNewsReader(load = readFeed) {
  const cache = new Map<Channel,{until:number; items:Promise<Article[]>}>();
  function cached(channel:Channel) {
    const entry = cache.get(channel);
    if (entry && entry.until > Date.now()) return entry.items;
    const next = {until:Date.now()+120000, items:load(channel)};
    next.items.catch(() => { next.until = Date.now()+15000; });
    cache.set(channel,next);
    return next.items;
  }
  return async (query:Query) => {
    const channels: Channel[] = query.channel ? [query.channel] : Object.keys(feeds) as Channel[];
    const results = await Promise.allSettled(channels.map(cached));
    const failures = results.filter(result => result.status === "rejected").length;
    if (failures === channels.length) return {content:"暂时无法读取公开新闻源，请稍后重试。",references:[]};
    const now = Date.now();
    const day = dayAt(now - (query.day === "昨天" ? 86400000 : 0));
    const matches = new Map<string,Article>();
    for (const result of results) if (result.status === "fulfilled") for (const article of result.value) {
      const at = Date.parse(article.publishedAt);
      if (at > now || (query.day === "最近" ? now - at > 48*3600000 : dayAt(at) !== day)) continue;
      if (!article.title.normalize("NFKC").replace(/\s+/g, "").toLowerCase().includes(query.keyword.toLowerCase())) continue;
      matches.set(article.id,article);
    }
    const references = [...matches.values()].sort((a,b) => b.publishedAt.localeCompare(a.publishedAt)).slice(0,5);
    const scope = (query.day === "最近" ? "近 48 小时" : day) + " · " + (query.channel ?? "") + "新闻";
    const content = (references.length ? scope + " · 最新 " + references.length + " 条（北京时间）"
      : scope + " · 当前公开订阅中没有匹配的标题。可换个关键词或扩大时间范围。")
      + (failures ? "\n部分新闻源暂时不可用，仅展示已获取的结果。" : "");
    return {content, references};
  };
}
