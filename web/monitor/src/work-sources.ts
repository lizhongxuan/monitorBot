import type { WorkIoPart } from "./task-contract";

function searchResponse(part: WorkIoPart): unknown {
  const text = part.text.trimEnd();
  try { return JSON.parse(text); } catch {
    if (!part.clipped && !part.cut) return;
  }
  // The executor may stop mid-field. Keep only complete values. Never supply
  // missing characters of a link, title or snippet. Raw output stays untouched.
  for (let end = text.length, attempts = 0; end > 0 && attempts++ < 128; end = text.lastIndexOf(",", end - 1)) {
    const prefix = text.slice(0, end).trimEnd();
    if (!prefix.endsWith('"') && !prefix.endsWith("}")) continue;
    try { return JSON.parse(prefix + (prefix.endsWith("}") ? "]}" : "}]}")); } catch { /* earlier field */ }
  }
}

export function workSources(tool: string | undefined, output?: WorkIoPart) {
  if (tool !== "web_search" || !output) return [];
  const response = searchResponse(output) as { results?: unknown[] } | undefined;
  if (!Array.isArray(response?.results)) return [];
  return response.results.flatMap(value => {
    if (!value || typeof value !== "object") return [];
    const { title, url, snippet, publishedDate } = value as Record<string, unknown>;
    if (typeof title !== "string" || !title.trim() || typeof url !== "string" || url.includes("***")) return [];
    let link: URL;
    try { link = new URL(url); } catch { return []; }
    if (!link || !["http:", "https:"].includes(link.protocol) || link.username || link.password) return [];
    const time = typeof publishedDate === "number" ? new Date(publishedDate) : undefined;
    return [{ title, href: link.href, domain: link.hostname, snippet: typeof snippet === "string" ? snippet : "",
      date: time && Number.isFinite(time.getTime()) ? time.toLocaleDateString("zh-CN") : "" }];
  });
}
