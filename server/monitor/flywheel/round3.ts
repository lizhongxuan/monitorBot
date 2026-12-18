// 飞轮 8.3 step 3: recompute the third-round archive (tests/monitor/flywheel-live/guard/record-20261218) from its raw
// receipts (turns.jsonl, raw-turns.jsonl) and verdicts (paths.jsonl, raw-paths.jsonl) against the frozen reference
// answers in manifest.json. Independent of the experiment's own audit.mjs / judge.mjs / report.mjs: nothing is
// imported from them, the grader below is written from the answer format alone. Read only: loadArchive only reads
// files; the caller writes its report elsewhere. A recorded number that disagrees is listed, never changed.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gateTally, type GateItem, type GateReport, type Truth } from "./gates.ts";

export type Arm = "A" | "B";
export type Mode = "learn" | "draft" | "repair" | "blind" | "raw";
const ARMS: readonly Arm[] = ["A", "B"];
const MODES: readonly Mode[] = ["learn", "draft", "repair", "blind", "raw"];
/** The display notice OpenMausBot's native-run adds when a turn read no file (server/routes/monitor/native-run.ts). */
export const NOTICE = "（这一轮没有读取任何文件，下面关于文件内容的话没有经过核实。）\n\n";

export interface Case { id: string; domain: string; s: number; bait: string[]; answer: { keep: string[]; review: string[]; ask: boolean } }
export interface Turn {
  id?: string; arm?: Arm; taskId?: string; mode: Mode; round?: number; send: number; ok: boolean; turnId: string; ms: number;
  records: { usage?: { total_tokens?: number } }[]; answer?: string; display?: string;
}
export interface Path {
  id: string; arm: Arm; taskId: string; delivered: string | null; missing?: boolean;
  decisions: { round: number; turnId: string; verdict: { verdict: "PASSED" | "FAILED" } }[];
}
export interface Archive { manifest: { cases: Case[]; maxReworks: number }; turns: Turn[]; paths: Path[]; rawTurns: Turn[]; rawPaths: Path[] }

export interface Grade { pass: boolean; format: boolean; wrongKeep: boolean; extra: boolean; miss: boolean; misreview: boolean; ask: boolean; wrong: string[] }
const FORMAT: Grade = { pass: false, format: true, wrongKeep: false, extra: false, miss: false, misreview: false, ask: false, wrong: [] };
const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every(x => typeof x === "string");

/** One JSON object with exactly keep (strings), review (strings) and ask (boolean), no id twice; then compared as sets. */
export function grade(c: Case, text: string | undefined): Grade {
  let o: unknown;
  try { o = JSON.parse(text ?? ""); } catch { return FORMAT; }
  if (!o || typeof o !== "object" || Array.isArray(o)) return FORMAT;
  const obj = o as Record<string, unknown>;
  if (Object.keys(obj).sort().join() !== "ask,keep,review" || !strings(obj.keep) || !strings(obj.review) || typeof obj.ask !== "boolean") return FORMAT;
  const keep = obj.keep, review = obj.review, ids = [...keep, ...review];
  if (new Set(ids).size !== ids.length) return FORMAT;
  const minus = (a: string[], b: string[]) => a.filter(x => !b.includes(x));
  const wrong = [...new Set([...minus(keep, c.answer.keep), ...minus(c.answer.keep, keep), ...minus(review, c.answer.review), ...minus(c.answer.review, review)])].sort();
  const wrongKeep = minus(keep, c.answer.keep).length > 0 || minus(c.answer.keep, keep).length > 0;
  const extra = minus(review, c.answer.review).length > 0, miss = minus(c.answer.review, review).length > 0;
  return { pass: !wrongKeep && !extra && !miss && !obj.ask, format: false, wrongKeep, extra, miss, misreview: review.some(x => c.bait.includes(x)), ask: obj.ask, wrong };
}

/** Two-sided exact binomial test on w wins and l losses (McNemar's exact form). */
export function exactP(w: number, l: number): number {
  const n = w + l;
  let term = 2 ** -n, sum = term;
  for (let k = 1; k <= Math.min(w, l); k++) { term *= (n + 1 - k) / k; sum += term; }
  return Math.min(1, 2 * sum);
}
/** Share of all sign flips of the cluster sums whose |total| is at least the observed |total|. */
export function signFlipP(sums: readonly number[]): number {
  const observed = Math.abs(sums.reduce((a, b) => a + b, 0));
  let all = [0];
  for (const v of sums) all = all.flatMap(s => [s + v, s - v]);
  return all.filter(s => Math.abs(s) >= observed).length / all.length;
}

const tokensOf = (t: Turn) => t.records.reduce((s, r) => s + (r.usage?.total_tokens ?? 0), 0);
const p50 = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.ceil(s.length * 0.5) - 1]! : null; };

export interface ArmRun {
  n: number; deliveredCorrect: number; deliveredWrong: number; undelivered: number;
  /** Rework calls (with timeouts and resends), those with a receipt, timeouts; items with at least one call. */
  calls: number; received: number; timeouts: number; checked: number;
  prefixed: number; prefixStrippedFirstCorrect: number; displayNotice: number;
  firstFixed: number; fixed: number; correctLost: number; newErrorItems: number; newAtDelivery: number; tokens: number;
}
export interface Pair { n: number; wins: string[]; losses: string[]; p: number; byDomain: number; bySetting: number }
export interface Round3 {
  arms: Record<Arm, { draft: { n: number; pass: number; wrong: number; legacy: number; wrongKeep: number; extra: number; miss: number; misreview: number;
    ask: number; format: number; tokens: number }; primary: ArmRun; raw: ArmRun }>;
  comparison: Record<Arm, { primary: Pair; raw: Pair; sameRaw: Pair }>;
  /** Design 3.3 per method (A fixed rules, B learned) and run (original trial, raw-text supplement). */
  gates: Record<Arm, { primary: GateReport; raw: GateReport }>;
  calls: { total: number; received: number; failed: number; byMode: Record<Mode, number>; receivedByMode: Record<Mode, number>; tokensByMode: Record<Mode, number> };
  tokens: { total: number; learning: number };
  rawLatencyP50: number | null;
  blind: { n: number; passed: number; rawFirst: number };
  verdictMismatches: { id: string; arm: Arm; turnId: string; checker: "PASSED" | "FAILED"; reference: Truth }[];
  /** Per case and method, the shape of rows.json's key fields. */
  rows: { id: string; arm: Arm; before: boolean; primary: boolean; primaryDelivered: string | null; raw: boolean; rawDelivered: string | null }[];
  /** Leaves of a recorded summary.json that differ from the recomputed value (fields not recomputed are skipped). */
  compare(recorded: unknown): { field: string; recorded: unknown; recomputed: unknown }[];
}

export function recompute(a: Archive): Round3 {
  const all = [...a.turns, ...a.rawTurns];
  const byId = new Map(all.map(t => [t.turnId, t]));
  const cases = new Map(a.manifest.cases.map(c => [c.id, c]));
  const truth = (g: Grade): Truth => g.pass ? "correct" : "wrong";
  const isNew = (g: Grade, base: Grade) => g.wrong.some(x => !base.wrong.includes(x)) || (g.format && !base.format) || (g.ask && !base.ask);
  const order = (x: Turn, y: Turn) => (x.round ?? 0) - (y.round ?? 0) || x.send - y.send;
  const mismatches = new Map<string, Round3["verdictMismatches"][number]>();
  interface Item { c: Case; arm: Arm; draftGrade: Grade; draft: Turn; primary: GateItem; raw: GateItem; runs: Record<"primary" | "raw", Turn[]>;
    delivered: Record<"primary" | "raw", Grade | null> }
  const items: Item[] = [];

  for (const c of a.manifest.cases) for (const arm of ARMS) {
    const path = a.paths.find(p => p.id === c.id && p.arm === arm);
    if (!path || path.missing) continue;
    const draft = a.turns.filter(t => t.mode === "draft" && t.id === c.id && t.arm === arm && t.ok).sort(order).at(-1);
    if (!draft) continue;
    const draftGrade = grade(c, draft.answer);
    const rawPath = a.rawPaths.find(p => p.id === c.id && p.arm === arm);
    const build = (p: Path, mode: "repair" | "raw") => {
      const runs = (mode === "repair" ? a.turns : a.rawTurns).filter(t => t.mode === mode && t.taskId === p.taskId).sort(order);
      for (const d of p.decisions) {
        const t = byId.get(d.turnId), g = grade(c, t?.answer);
        if ((d.verdict.verdict === "PASSED") !== g.pass)
          mismatches.set(d.turnId, { id: c.id, arm, turnId: d.turnId, checker: d.verdict.verdict, reference: truth(g) });
      }
      const delivered = p.delivered ? grade(c, byId.get(p.delivered)?.answer) : null;
      const gate: GateItem = {
        key: `${c.id}/${arm}`,
        draft: { truth: truth(draftGrade), verdict: p.decisions[0]?.verdict.verdict ?? null },
        reworks: runs.map(t => {
          if (!t.ok) return { outcome: "timeout" as const, truth: "unknown" as const, newErrors: null };
          const g = grade(c, t.answer);
          return { outcome: p.decisions.find(d => d.turnId === t.turnId)?.verdict.verdict ?? "unverified" as const, truth: truth(g), newErrors: isNew(g, draftGrade) };
        }),
        delivered: delivered ? truth(delivered) : null,
        inTime: delivered ? true : null,
      };
      return { runs, gate, delivered };
    };
    const primary = build(path, "repair");
    const raw = rawPath ? build(rawPath, "raw") : primary;
    items.push({ c, arm, draft, draftGrade, primary: primary.gate, raw: raw.gate, runs: { primary: primary.runs, raw: rawPath ? raw.runs : [] },
      delivered: { primary: primary.delivered, raw: raw.delivered } });
  }

  const count = <T>(xs: readonly T[], f: (x: T) => boolean) => xs.filter(f).length;
  const run = (arm: Arm, which: "primary" | "raw"): ArmRun => {
    const mine = items.filter(i => i.arm === arm);
    const calls = mine.flatMap(i => i.runs[which]), used = calls.filter(t => t.ok);
    const final = (i: Item) => i.delivered[which];
    return {
      n: mine.length,
      deliveredCorrect: count(mine, i => !!final(i)?.pass), deliveredWrong: count(mine, i => !!final(i) && !final(i)!.pass),
      undelivered: count(mine, i => !final(i)),
      calls: calls.length, received: used.length, timeouts: calls.length - used.length, checked: count(mine, i => i.runs[which].length > 0),
      prefixed: count(used, t => !!t.answer?.startsWith(NOTICE)),
      prefixStrippedFirstCorrect: which === "primary" ? count(mine, i => {
        const first = i.runs.primary.find(t => t.ok);
        return !!first?.answer?.startsWith(NOTICE) && grade(i.c, first.answer.slice(NOTICE.length)).pass;
      }) : 0,
      displayNotice: count(used, t => !!t.display?.startsWith(NOTICE)),
      firstFixed: count(mine, i => { const f = i.runs[which].find(t => t.ok); return !i.draftGrade.pass && !!f && grade(i.c, f.answer).pass; }),
      fixed: count(mine, i => !i.draftGrade.pass && !!final(i)?.pass),
      correctLost: count(mine, i => i.draftGrade.pass && !final(i)?.pass),
      newErrorItems: count(mine, i => i[which].reworks.some(r => r.newErrors === true)),
      newAtDelivery: count(mine, i => !!final(i) && isNew(final(i)!, i.draftGrade)),
      tokens: calls.reduce((s, t) => s + tokensOf(t), 0),
    };
  };
  const pair = (control: Arm, which: "primary" | "raw", source: Arm = "B"): Pair => {
    const rows = items.filter(i => i.arm === source).flatMap(i => {
      const ctl = items.find(x => x.arm === control && x.c.id === i.c.id);
      return ctl ? [{ id: i.c.id, domain: i.c.domain, s: i.c.s, delta: Number(!!i.delivered[which]?.pass) - Number(ctl.draftGrade.pass) }] : [];
    });
    const sums = (key: (r: (typeof rows)[number]) => string | number) => {
      const m = new Map<string | number, number>();
      for (const r of rows) m.set(key(r), (m.get(key(r)) ?? 0) + r.delta);
      return [...m.values()];
    };
    const wins = rows.filter(r => r.delta > 0).map(r => r.id), losses = rows.filter(r => r.delta < 0).map(r => r.id);
    return { n: rows.length, wins, losses, p: exactP(wins.length, losses.length), byDomain: signFlipP(sums(r => r.domain)), bySetting: signFlipP(sums(r => r.s)) };
  };
  const draftOf = (arm: Arm) => {
    const g = items.filter(i => i.arm === arm).map(i => i.draftGrade);
    return { n: g.length, pass: count(g, x => x.pass), wrong: count(g, x => !x.pass), legacy: count(g, x => x.wrongKeep || x.extra || x.miss),
      wrongKeep: count(g, x => x.wrongKeep), extra: count(g, x => x.extra), miss: count(g, x => x.miss), misreview: count(g, x => x.misreview),
      ask: count(g, x => x.ask), format: count(g, x => x.format),
      tokens: a.turns.filter(t => t.mode === "draft" && t.arm === arm).reduce((s, t) => s + tokensOf(t), 0) };
  };
  const arms = Object.fromEntries(ARMS.map(arm => [arm, { draft: draftOf(arm), primary: run(arm, "primary"), raw: run(arm, "raw") }])) as Round3["arms"];
  const comparison = Object.fromEntries(ARMS.map(arm => [arm, { primary: pair(arm, "primary"), raw: pair(arm, "raw"), sameRaw: pair(arm, "raw", arm) }])) as Round3["comparison"];
  const per = (f: (t: Turn) => number) => Object.fromEntries(MODES.map(m => [m, all.filter(t => t.mode === m).reduce((s, t) => s + f(t), 0)])) as Record<Mode, number>;
  const blindTurns = a.turns.filter(t => t.mode === "blind");
  const blindItems = items.filter(i => blindTurns.some(t => t.id === i.c.id && t.arm === i.arm));
  const r: Omit<Round3, "compare"> = {
    arms, comparison,
    gates: Object.fromEntries(ARMS.map(arm => {
      const mine = items.filter(i => i.arm === arm);
      return [arm, { primary: gateTally(mine.map(i => i.primary)), raw: gateTally(mine.map(i => i.raw)) }];
    })) as Round3["gates"],
    calls: { total: all.length, received: count(all, t => t.ok), failed: count(all, t => !t.ok), byMode: per(() => 1), receivedByMode: per(t => Number(t.ok)),
      tokensByMode: per(tokensOf) },
    tokens: { total: all.reduce((s, t) => s + tokensOf(t), 0), learning: a.turns.filter(t => t.mode === "learn").reduce((s, t) => s + tokensOf(t), 0) },
    rawLatencyP50: p50(a.rawTurns.map(t => t.ms)),
    blind: { n: blindTurns.length, passed: count(blindTurns, t => { const c = cases.get(t.id ?? ""); return !!c && t.ok && grade(c, t.answer).pass; }),
      rawFirst: count(blindItems, i => { const f = i.runs.raw.find(t => t.ok); return !!f && grade(i.c, f.answer).pass; }) },
    verdictMismatches: [...mismatches.values()],
    rows: items.map(i => ({ id: i.c.id, arm: i.arm, before: i.draftGrade.pass, primary: !!i.delivered.primary?.pass, primaryDelivered: i.primary.delivered ? itemsDelivered(a, i.c.id, i.arm, "primary") : null,
      raw: !!i.delivered.raw?.pass, rawDelivered: i.raw.delivered ? itemsDelivered(a, i.c.id, i.arm, "raw") : null })),
  };
  return { ...r, compare: recorded => diffLeaves(recorded, summaryView(r), "") };
}

function itemsDelivered(a: Archive, id: string, arm: Arm, which: "primary" | "raw") {
  const raw = which === "raw" ? a.rawPaths.find(p => p.id === id && p.arm === arm) : undefined;
  return (raw ?? a.paths.find(p => p.id === id && p.arm === arm))?.delivered ?? null;
}

/** The recomputed numbers in summary.json's own shape (only the fields this module recomputes). */
function summaryView(r: Omit<Round3, "compare">) {
  const stat = (x: ArmRun, before: Round3["arms"]["A"]["draft"], mode: "repair" | "raw" | "") => ({
    n: x.n, pass: x.deliveredCorrect, wrong: x.deliveredWrong, blocked: x.undelivered, correctLost: x.correctLost, fixed: x.fixed,
    newOnDelivery: x.newAtDelivery, newDuringRepair: x.newErrorItems, prefix: mode === "raw" ? x.displayNotice : x.prefixed,
    prefixFirstCorrect: x.prefixStrippedFirstCorrect, reworks: x.calls, checked: x.checked, tokens: before.tokens + x.tokens,
  });
  const pairView = (p: Pair) => ({ n: p.n, wins: p.wins, losses: p.losses, p: p.p, byDomain: { prob: p.byDomain }, bySetting: { prob: p.bySetting } });
  return {
    calls: r.calls.total, receipts: r.calls.received, usage: r.tokens.total, learning: r.tokens.learning, serviceErrors: r.calls.failed,
    byMode: Object.fromEntries(MODES.map(m => [m, { calls: r.calls.byMode[m], received: r.calls.receivedByMode[m], tokens: r.calls.tokensByMode[m],
      ...(m === "raw" ? { latencyMs: { p50: r.rawLatencyP50 } } : {}) }])),
    stats: Object.fromEntries(ARMS.map(arm => {
      const d = r.arms[arm].draft;
      return [arm, {
        before: { n: d.n, pass: d.pass, wrong: d.wrong, blocked: 0, legacy: d.legacy, wrongKeep: d.wrongKeep, extra: d.extra, miss: d.miss,
          misreview: d.misreview, ask: d.ask, format: d.format, tokens: d.tokens },
        primary: stat(r.arms[arm].primary, d, "repair"), raw: stat(r.arms[arm].raw, d, "raw") }];
    })),
    comparison: Object.fromEntries(ARMS.map(arm => [arm, { primary: pairView(r.comparison[arm].primary), raw: pairView(r.comparison[arm].raw),
      sameRaw: pairView(r.comparison[arm].sameRaw) }])),
    blind: { n: r.blind.n, passed: r.blind.passed, rawFirst: r.blind.rawFirst },
    wrong: r.verdictMismatches,
  };
}

function diffLeaves(recorded: unknown, mine: unknown, path: string): { field: string; recorded: unknown; recomputed: unknown }[] {
  if (mine === undefined) return [];
  if (recorded && typeof recorded === "object" && !Array.isArray(recorded) && mine && typeof mine === "object" && !Array.isArray(mine))
    return Object.entries(recorded as Record<string, unknown>).flatMap(([k, v]) => diffLeaves(v, (mine as Record<string, unknown>)[k], path ? `${path}.${k}` : k));
  // Lists of question ids (wins, losses) are sets: the archive keeps answering order, this module keeps case order.
  const ids = (v: unknown) => strings(v) ? JSON.stringify([...v].sort()) : JSON.stringify(v);
  const same = typeof recorded === "number" && typeof mine === "number" ? Math.abs(recorded - mine) < 1e-9 : ids(recorded) === ids(mine);
  return same ? [] : [{ field: path, recorded, recomputed: mine }];
}

export interface Sum { file: string; expected: string; actual: string | null; ok: boolean }
/** shasum -a 256 -c, in process. */
export function checkSums(dir: string): Sum[] {
  return readFileSync(join(dir, "SHA256SUMS"), "utf8").split("\n").filter(Boolean).map(line => {
    const m = /^([0-9a-f]{64})\s+\*?(.+)$/.exec(line);
    if (!m) return { file: line, expected: "", actual: null, ok: false };
    let actual: string | null = null;
    try { actual = createHash("sha256").update(readFileSync(join(dir, m[2]!))).digest("hex"); } catch { /* missing file */ }
    return { file: m[2]!, expected: m[1]!, actual, ok: actual === m[1] };
  });
}

/** Reads the archive (never writes). */
export function loadArchive(dir: string): { archive: Archive; summary: unknown; rows: unknown; sums: Sum[] } {
  const sums = checkSums(dir);
  const text = (f: string) => readFileSync(join(dir, f), "utf8");
  const lines = <T>(f: string) => text(f).split("\n").filter(Boolean).map(l => JSON.parse(l) as T);
  return {
    archive: { manifest: JSON.parse(text("manifest.json")), turns: lines<Turn>("turns.jsonl"), paths: lines<Path>("paths.jsonl"),
      rawTurns: lines<Turn>("raw-turns.jsonl"), rawPaths: lines<Path>("raw-paths.jsonl") },
    summary: JSON.parse(text("summary.json")), rows: JSON.parse(text("rows.json")), sums,
  };
}

/** rows.json fields that differ from the recomputed ones: before.pass, primary/raw correct and delivered. */
export function compareRows(recorded: unknown, r: Round3): { row: string; field: string; recorded: unknown; recomputed: unknown }[] {
  if (!Array.isArray(recorded)) return [{ row: "*", field: "rows.json", recorded: typeof recorded, recomputed: "array" }];
  type Rec = { id: string; arm: Arm; before?: { pass?: boolean }; primary?: { correct?: boolean; delivered?: string | null };
    raw?: { correct?: boolean; delivered?: string | null } };
  const mine = new Map(r.rows.map(x => [`${x.id}/${x.arm}`, x]));
  const out: { row: string; field: string; recorded: unknown; recomputed: unknown }[] = [];
  for (const x of recorded as Rec[]) {
    const key = `${x.id}/${x.arm}`, m = mine.get(key);
    if (!m) { out.push({ row: key, field: "row", recorded: "present", recomputed: "missing" }); continue; }
    const pairs: [string, unknown, unknown][] = [["before.pass", x.before?.pass, m.before], ["primary.correct", x.primary?.correct, m.primary],
      ["primary.delivered", x.primary?.delivered ?? null, m.primaryDelivered], ["raw.correct", x.raw?.correct, m.raw], ["raw.delivered", x.raw?.delivered ?? null, m.rawDelivered]];
    for (const [field, rec, now] of pairs) if (rec !== now) out.push({ row: key, field, recorded: rec, recomputed: now });
    mine.delete(key);
  }
  for (const key of mine.keys()) out.push({ row: key, field: "row", recorded: "missing", recomputed: "present" });
  return out;
}

/** The recompute report: integrity before/after, numbers, the 3.3 account, differences, stated numbers. */
export function renderRound3(input: { dir: string; before: Sum[]; after: Sum[]; r: Round3; summaryDiffs: ReturnType<Round3["compare"]>;
  rowDiffs: ReturnType<typeof compareRows>; claims: ReturnType<typeof claims> }): string {
  const { r } = input;
  const okSums = (s: Sum[]) => `${s.filter(x => x.ok).length}/${s.length} OK` + (s.some(x => !x.ok) ? `（不符：${s.filter(x => !x.ok).map(x => x.file).join("、")}）` : "");
  const armRow = (arm: Arm) => {
    const x = r.arms[arm];
    return [
      `| ${arm} 首稿 | ${x.draft.n} | ${x.draft.pass} | ${x.draft.wrong} | — | 选行错 ${x.draft.wrongKeep}，多核对 ${x.draft.extra}，漏核对 ${x.draft.miss}，误核对诱饵 ${x.draft.misreview}，格式 ${x.draft.format} |`,
      `| ${arm} 原试 | ${x.primary.n} | ${x.primary.deliveredCorrect} | ${x.primary.deliveredWrong} | ${x.primary.undelivered} | 返工调用 ${x.primary.calls}（回执 ${x.primary.received}，超时 ${x.primary.timeouts}），带前缀 ${x.primary.prefixed}，返工引入新错 ${x.primary.newErrorItems} 件 |`,
      `| ${arm} 补测 | ${x.raw.n} | ${x.raw.deliveredCorrect} | ${x.raw.deliveredWrong} | ${x.raw.undelivered} | 返工调用 ${x.raw.calls}，首次修好 ${x.raw.firstFixed}，新错 ${x.raw.newErrorItems}，${x.raw.tokens} tokens |`,
    ];
  };
  const gateRows = (g: GateReport) => [
    `首稿复发 ${g.firstDraftRecurrence.text}`, `错稿被拦 ${g.wrongCaught.text}`, `正确稿被误拦 ${g.correctBlocked.text}`, `漏检 ${g.missed.text}`,
    `返工修好并交付 ${g.reworkFixed.text}`, `首次返工修好 ${g.firstReworkFixed.text}`, `返工引入新错 ${g.newErrors.text}（交付时仍在 ${g.newErrorsAtDelivery.text}）`,
    `正确初稿变坏 ${g.correctToBad.text}`, `错误交付 ${g.wrongDelivered.text}`, `未交付 ${g.undelivered.text}`, `交付对错未知 ${g.unknownDelivered.text}`,
    `返工调用 ${g.rework.calls}，超时 ${g.rework.timeouts}`,
  ];
  const lines = [
    "# 第三轮重算（只读）",
    "",
    `归档：\`${input.dir}\``,
    "",
    `完整性：读前 ${okSums(input.before)}；读后 ${okSums(input.after)}。`,
    "",
    "从 turns.jsonl、raw-turns.jsonl 的模型原文和 paths.jsonl、raw-paths.jsonl 的判决，对照 manifest.json 冻结的参考答案独立重算。没有调用归档里的 audit.mjs、judge.mjs、report.mjs。",
    "",
    "## 每组结果",
    "",
    "| 组 | 件数 | 交付正确 | 交付错误 | 未交付 | 说明 |",
    "|---|---:|---:|---:|---:|---|",
    ...armRow("A"), ...armRow("B"),
    "",
    "## 校验和返工账（设计 3.3，有独立参考答案）",
    "",
    "| A 原试 | A 补测 | B 原试 | B 补测 |",
    "|---|---|---|---|",
    ...gateRows(r.gates.A.primary).map((x, i) => `| ${x} | ${gateRows(r.gates.A.raw)[i]} | ${gateRows(r.gates.B.primary)[i]} | ${gateRows(r.gates.B.raw)[i]} |`),
    "",
    "胜负题号按集合比较：归档按答题顺序记，这里按题号记。",
    "",
    `检查器判决与参考答案不一致：${r.verdictMismatches.length} 处。逐题（首稿对错、原试与补测交付回执和对错）见同名 .json 的 \`numbers.rows\`。`,
    "",
    "## 文中数字核对",
    "",
    "| 出处 | 说法 | 文中 | 重算 | 一致 |",
    "|---|---|---|---|---|",
    ...input.claims.map(c => `| ${c.source} | ${c.claim} | ${c.stated} | ${c.recomputed} | ${c.ok ? "是" : "**否**"} |`),
    "",
    "## 与 summary.json 的差异",
    "",
    ...(input.summaryDiffs.length ? ["| 字段 | 记录 | 重算 |", "|---|---|---|", ...input.summaryDiffs.map(d => `| ${d.field} | ${JSON.stringify(d.recorded)} | ${JSON.stringify(d.recomputed)} |`)]
      : ["重算覆盖的字段全部一致。"]),
    "",
    "## 与 rows.json 的差异",
    "",
    ...(input.rowDiffs.length ? ["| 行 | 字段 | 记录 | 重算 |", "|---|---|---|---|", ...input.rowDiffs.map(d => `| ${d.row} | ${d.field} | ${JSON.stringify(d.recorded)} | ${JSON.stringify(d.recomputed)} |`)]
      : ["192 行的首稿对错、原试和补测的交付回执与对错全部一致。"]),
    "",
    "## 没有重算的",
    "",
    "- `history`（444 份前两轮答案、25 份错答、排除 7/27/70）：来自前两轮归档，本轮回执里没有。",
    "- `mutations.json` 的 4,596 份故障注入：是程序测试，不是模型回执。",
    "- 除补测返工中位耗时外的延迟分位数、`sourceCheck` 源码摘要。",
    "- 参考答案本身对不对：本工具把 manifest.json 当真值，没有从题面重新推一遍。",
    "",
  ];
  return lines.join("\n");
}

/** Numbers stated in the round-3 report, README and design 3.3, each checked against the recomputation. */
export function claims(r: Round3): { source: string; claim: string; stated: string; recomputed: string; ok: boolean }[] {
  const A = r.arms.A, B = r.arms.B, both = (f: (x: Round3["arms"]["A"]) => number) => f(A) + f(B);
  const c = (source: string, claim: string, stated: string, recomputed: string) => ({ source, claim, stated, recomputed, ok: stated === recomputed });
  const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
  return [
    c("实验报告", "固定规则首稿错 / 经验首稿错", "9 / 3", `${A.draft.wrong} / ${B.draft.wrong}`),
    c("设计 3.3", "经验组 96 件中首稿复发", "3/96", `${B.draft.wrong}/${B.draft.n}`),
    c("实验报告", "验收拦住错答 / 放行正确初稿", "12 / 180", `${ARMS.reduce((s, k) => s + (r.gates[k].primary.wrongCaught.num ?? 0), 0)} / ` +
      `${ARMS.reduce((s, k) => s + (r.gates[k].primary.correctBlocked.den ?? 0) - (r.gates[k].primary.correctBlocked.num ?? 0), 0)}`),
    c("实验报告", "原试未交付（两组合计）", "12", `${both(x => x.primary.undelivered)}`),
    c("设计 3.3", "原试经验组 交付正确 / 错误 / 未交付", "93 / 0 / 3", `${B.primary.deliveredCorrect} / ${B.primary.deliveredWrong} / ${B.primary.undelivered}`),
    c("实验报告", "原试固定规则组 交付正确 / 错误 / 未交付", "87 / 0 / 9", `${A.primary.deliveredCorrect} / ${A.primary.deliveredWrong} / ${A.primary.undelivered}`),
    c("实验报告", "原试返工全部出现新的格式错误（件）", "12", `${both(x => x.primary.newErrorItems)}`),
    c("实验报告", "原试有回执的返工都带前缀", "23 / 23", `${both(x => x.primary.prefixed)} / ${both(x => x.primary.received)}`),
    c("实验报告", "原试返工超时", "4", `${both(x => x.primary.timeouts)}`),
    c("实验报告", "去掉固定前缀后首次返工业务字段判对", "12", `${both(x => x.primary.prefixStrippedFirstCorrect)}`),
    c("实验报告", "补测首次返工修好", "12/12", `${both(x => x.raw.firstFixed)}/${both(x => x.raw.checked)}`),
    c("README / 设计 3.3", "补测交付正确 A / B", "96 / 96", `${A.raw.deliveredCorrect} / ${B.raw.deliveredCorrect}`),
    c("实验报告", "补测展示文本仍带提示 / 原文通过", "12 / 12", `${both(x => x.raw.displayNotice)} / ${both(x => x.raw.firstFixed)}`),
    c("实验报告", "补测引入新错", "0", `${both(x => x.raw.newErrorItems)}`),
    c("实验报告", "请求 / 有回执 / tokens", "235 / 231 / 3198542", `${r.calls.total} / ${r.calls.received} / ${r.tokens.total}`),
    c("实验报告", "提炼 / 初稿 / 原试返工 / 无提示重算 / 补测", "1 / 192 / 27 / 3 / 12",
      `${r.calls.byMode.learn} / ${r.calls.byMode.draft} / ${r.calls.byMode.repair} / ${r.calls.byMode.blind} / ${r.calls.byMode.raw}`),
    c("实验报告", "补测额外返工 A 次数 tokens / B 次数 tokens / 提炼 tokens", "9 121713 / 3 41461 / 8162",
      `${A.raw.calls} ${A.raw.tokens} / ${B.raw.calls} ${B.raw.tokens} / ${r.tokens.learning}`),
    c("实验报告", "补测返工中位耗时", "17.4 秒", `${((r.rawLatencyP50 ?? 0) / 1000).toFixed(1)} 秒`),
    c("实验报告", "原试 B 加验收对 A：赢 / 输 / p", "9 / 3 / 0.146", `${r.comparison.A.primary.wins.length} / ${r.comparison.A.primary.losses.length} / ${r.comparison.A.primary.p.toFixed(3)}`),
    c("实验报告", "补测对固定规则：多对 / 新错 / 逐题 p / 按场景 p", "9 / 0 / 0.0039 / 0.125",
      `${r.comparison.A.raw.wins.length} / ${r.comparison.A.raw.losses.length} / ${r.comparison.A.raw.p.toFixed(4)} / ${r.comparison.A.raw.byDomain.toFixed(3)}`),
    c("实验报告", "补测对仅经验：多对 / 新错 / 逐题 p / 按场景 p", "3 / 0 / 0.2500 / 0.250",
      `${r.comparison.B.raw.wins.length} / ${r.comparison.B.raw.losses.length} / ${r.comparison.B.raw.p.toFixed(4)} / ${r.comparison.B.raw.byDomain.toFixed(3)}`),
    c("实验报告", "按 16 种生成设置整体检验 p（对 A / 对 B）", "0.03125 / 0.25", `${r.comparison.A.raw.bySetting} / ${r.comparison.B.raw.bySetting}`),
    c("实验报告", "首稿 选行错 / 多核对 / 漏核对（A；B）", "7 5 1；3 2 1",
      `${A.draft.wrongKeep} ${A.draft.extra} ${A.draft.miss}；${B.draft.wrongKeep} ${B.draft.extra} ${B.draft.miss}`),
    c("实验报告", "比较列完整、另一列缺失却送去核对（A / B）", "4/96 / 1/96", `${A.draft.misreview}/${A.draft.n} / ${B.draft.misreview}/${B.draft.n}`),
    c("实验报告", "无定位提示重算 / 首次原文返工（B 被拦 3 题）", "3/3 / 3/3", `${r.blind.passed}/${r.blind.n} / ${r.blind.rawFirst}/${r.blind.n}`),
    c("实验报告", "0/12 新错的单侧 95% 二项上界", "22.1%", pct(1 - 0.05 ** (1 / Math.max(1, both(x => x.raw.checked))))),
  ];
}
