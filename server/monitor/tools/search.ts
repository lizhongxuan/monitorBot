import type { RegistryEntry, ToolRole } from "./registry.ts";
import { callable } from "./registry.ts";

// moni_find's own search (design 4.5, review P1-3): OpenMausBot's BM25 splits on
// non-letters, so a run of Chinese characters is one token and "查任务进度"
// never meets "查询任务状态". Here Chinese is cut into character bigrams (and a
// lone character stays a unigram), English into words and the parts of
// snake_case names; scoring is BM25 over a tool's name, keywords and
// description, plus a bonus for each registry keyword the query contains whole.
// Only tools the caller's role can run are searched.

const HAN = /\p{Script=Han}+/gu;
const WORD = /[a-z0-9]+(?:_[a-z0-9]+)*/g;

export function tokens(text: string): string[] {
  const t = text.normalize("NFKC").toLowerCase();
  const out: string[] = [];
  for (const m of t.matchAll(WORD)) {
    out.push(m[0]);
    if (m[0].includes("_")) out.push(...m[0].split("_"));
  }
  for (const m of t.matchAll(HAN)) {
    const chars = [...m[0]];
    if (chars.length === 1) out.push(chars[0]!);
    for (let i = 0; i + 1 < chars.length; i++) out.push(chars[i]! + chars[i + 1]!);
  }
  return out;
}

interface Doc { entry: RegistryEntry; tf: Map<string, number>; len: number; phrases: string[] }
const FIELD_WEIGHT = { name: 3, keywords: 3, description: 1 };

function doc(entry: RegistryEntry): Doc {
  const tf = new Map<string, number>();
  let len = 0;
  const add = (text: string, w: number) => { for (const k of tokens(text)) { tf.set(k, (tf.get(k) ?? 0) + w); len += w; } };
  add(entry.name, FIELD_WEIGHT.name);
  for (const k of entry.keywords) add(k, FIELD_WEIGHT.keywords);
  add(entry.description, FIELD_WEIGHT.description);
  return { entry, tf, len, phrases: entry.keywords.map(k => k.normalize("NFKC").toLowerCase().replace(/\s+/g, "")).filter(k => [...k].length >= 2) };
}

export interface Hit { entry: RegistryEntry; score: number }
const K1 = 1.2, B = 0.75;

/** The top tools for a query, at most `top`, dropping any under 30% of the best; [] when nothing matches. */
export function searchTools(query: string, role: ToolRole, registry?: readonly RegistryEntry[], top = 3): Hit[] {
  const pool = callable(role, registry).filter(t => t.group !== "meta");
  const docs = pool.map(doc);
  const q = query.normalize("NFKC").toLowerCase().trim();
  const exact = docs.find(d => d.entry.name === q);
  if (exact) return [{ entry: exact.entry, score: 1000 }];
  const terms = [...new Set(tokens(q))];
  if (!terms.length || !docs.length) return [];
  const avg = docs.reduce((s, d) => s + d.len, 0) / docs.length;
  const df = new Map(terms.map(t => [t, docs.filter(d => d.tf.has(t)).length]));
  const flat = q.replace(/\s+/g, "");
  const scored = docs.map(d => {
    let score = 0;
    for (const t of terms) {
      const f = d.tf.get(t);
      if (!f) continue;
      const n = df.get(t)!;
      const idf = Math.log(1 + (docs.length - n + 0.5) / (n + 0.5));
      score += idf * (f * (K1 + 1)) / (f + K1 * (1 - B + B * d.len / avg));
    }
    for (const p of d.phrases) if (flat.includes(p)) score += 2 + [...p].length * 0.5;
    if (flat.includes(d.entry.name)) score += 20;
    return { entry: d.entry, score };
  }).filter(h => h.score >= 1).sort((a, b) => b.score - a.score || a.entry.name.localeCompare(b.entry.name));
  const best = scored[0]?.score ?? 0;
  return scored.filter(h => h.score >= best * 0.3).slice(0, top);
}
