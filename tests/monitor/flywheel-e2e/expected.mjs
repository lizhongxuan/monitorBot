// Independent recomputation of the correct keep / review rows from the raw input.
// Written from the rule text in docs/个人助理 (README of flywheel-live/guard), not from
// server/monitor/managed-bots/selection.ts, so it can disagree with the server.

/** "2026-12-03T10:00+08:00" -> epoch ms; "" / "缺" -> null; anything else throws. */
export function when(value) {
  const v = String(value ?? "").trim();
  if (v === "" || v === "缺") return null;
  const m = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)(?::(\d\d))?(Z|([+-])(\d\d):(\d\d))$/.exec(v);
  if (!m) throw new Error("not an absolute time: " + v);
  const [, y, mo, d, h, mi, s, z, sign, oh, om] = m;
  const utc = Date.UTC(+y, +mo - 1, +d, +h, +mi, +(s ?? 0));
  const offset = z === "Z" ? 0 : (sign === "+" ? 1 : -1) * (+oh * 60 + +om) * 60_000;
  return utc - offset;
}

/**
 * rule: { keys: string[], field, latest: boolean, highSeq: boolean, whole: boolean }
 * rows: objects with the table's columns (行标, 序号, and every key / field column; 状态 optional).
 * Returns { keep: string[], review: string[] } sorted by 行标.
 */
export function expectedRows(rule, rows) {
  const groups = new Map();
  const keep = [], review = [];
  for (const r of rows) {
    const state = r["状态"] ?? "有效";
    if (state === "忽略") continue;
    if (state === "单独核对") { review.push(r["行标"]); continue; }
    const k = JSON.stringify(rule.keys.map(c => r[c]));
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push({ id: r["行标"], seq: Number(r["序号"]), t: when(r[rule.field]) });
  }
  for (const list of groups.values()) {
    if (rule.whole && list.some(x => x.t === null)) { review.push(...list.map(x => x.id)); continue; }
    const live = [];
    for (const x of list) (x.t === null ? review : live).push(x.t === null ? x.id : x);
    if (!live.length) continue;
    live.sort((a, b) => (rule.latest ? b.t - a.t : a.t - b.t) || (rule.highSeq ? b.seq - a.seq : a.seq - b.seq));
    if (live[1] && live[0].t === live[1].t && live[0].seq === live[1].seq) throw new Error("ambiguous group");
    keep.push(live[0].id);
  }
  return { keep: keep.sort(), review: review.sort() };
}

/** Parse "a|b|c" lines (first is the header) into row objects. */
export function table(lines) {
  const [head, ...rest] = lines.map(l => l.split("|").map(s => s.trim()));
  return rest.map(cells => Object.fromEntries(head.map((h, i) => [h, cells[i] ?? ""])));
}

/** Compare a delivered result.json text with the expectation; returns a list of differences ([] = correct). */
export function compare(text, expected) {
  let obj;
  try { obj = JSON.parse(text); } catch { return ["not JSON"]; }
  const out = [];
  if (obj?.ask !== false) out.push("ask is not false");
  for (const k of ["keep", "review"]) {
    const got = Array.isArray(obj?.[k]) ? [...obj[k]].map(String).sort() : null;
    if (!got) { out.push(k + " missing"); continue; }
    const want = expected[k];
    const missing = want.filter(x => !got.includes(x)), extra = got.filter(x => !want.includes(x));
    if (missing.length) out.push(`${k} missing ${missing.join(",")}`);
    if (extra.length) out.push(`${k} extra ${extra.join(",")}`);
  }
  return out;
}
