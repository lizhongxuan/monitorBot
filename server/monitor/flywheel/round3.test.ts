import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { exactP, grade, loadArchive, recompute, signFlipP, type Archive, type Case, type Turn } from "./round3.ts";

// A two-case synthetic archive shaped like tests/monitor/flywheel-live/guard/record-*/ (turns, paths, raw-*).
const NOTICE = "（这一轮没有读取任何文件，下面关于文件内容的话没有经过核实。）\n\n";
const C1: Case = { id: "G1-01", domain: "图书", s: 0, bait: ["B1"], answer: { keep: ["K1", "K2"], review: ["R1"], ask: false } };
const C2: Case = { id: "G2-01", domain: "设备", s: 1, bait: [], answer: { keep: ["K3"], review: [], ask: false } };
const ok = (keep: string[], review: string[]) => JSON.stringify({ keep, review, ask: false });
const turn = (over: Partial<Turn> & Pick<Turn, "mode" | "turnId">): Turn => ({ send: 1, ok: true, ms: 1000, records: [{ usage: { total_tokens: 10 } }], ...over });

function archive(): Archive {
  const turns: Turn[] = [
    turn({ mode: "learn", turnId: "L", id: "learn" }),
    // C1: A wrong (missed R1), B right. C2: both right.
    turn({ mode: "draft", turnId: "d1A", id: "G1-01", arm: "A", taskId: "t1A", answer: ok(["K1", "K2"], []) }),
    turn({ mode: "draft", turnId: "d1B", id: "G1-01", arm: "B", taskId: "t1B", answer: ok(["K2", "K1"], ["R1"]) }),
    turn({ mode: "draft", turnId: "d2A", id: "G2-01", arm: "A", taskId: "t2A", answer: ok(["K3"], []) }),
    turn({ mode: "draft", turnId: "d2B", id: "G2-01", arm: "B", taskId: "t2B", answer: ok(["K3"], []) }),
    // The original rework of C1/A carried the display notice: timed out once, then answered with the notice.
    turn({ mode: "repair", turnId: "r1", taskId: "t1A", round: 1, ok: false, records: [], answer: "" }),
    turn({ mode: "repair", turnId: "r1b", taskId: "t1A", round: 1, send: 2, answer: NOTICE + ok(["K1", "K2"], ["R1"]) }),
  ];
  const paths = [
    { id: "G1-01", arm: "A" as const, taskId: "t1A", delivered: null, decisions: [
      { round: 0, turnId: "d1A", verdict: { verdict: "FAILED" as const } }, { round: 1, turnId: "r1b", verdict: { verdict: "FAILED" as const } }] },
    { id: "G1-01", arm: "B" as const, taskId: "t1B", delivered: "d1B", decisions: [{ round: 0, turnId: "d1B", verdict: { verdict: "PASSED" as const } }] },
    { id: "G2-01", arm: "A" as const, taskId: "t2A", delivered: "d2A", decisions: [{ round: 0, turnId: "d2A", verdict: { verdict: "PASSED" as const } }] },
    { id: "G2-01", arm: "B" as const, taskId: "t2B", delivered: "d2B", decisions: [{ round: 0, turnId: "d2B", verdict: { verdict: "PASSED" as const } }] },
  ];
  const rawTurns = [turn({ mode: "raw", turnId: "x1", taskId: "t1A", id: "G1-01", arm: "A", round: 1, ms: 2000, answer: ok(["K1", "K2"], ["R1"]),
    display: NOTICE + ok(["K1", "K2"], ["R1"]) })];
  const rawPaths = [{ id: "G1-01", arm: "A" as const, taskId: "t1A", delivered: "x1", decisions: [
    { round: 0, turnId: "d1A", verdict: { verdict: "FAILED" as const } }, { round: 1, turnId: "x1", verdict: { verdict: "PASSED" as const } }] }];
  return { manifest: { cases: [C1, C2], maxReworks: 2 }, turns, paths, rawTurns, rawPaths };
}

describe("grade: an independent strict reading of one answer", () => {
  it("order does not matter; the exact answer passes", () => expect(grade(C1, ok(["K2", "K1"], ["R1"])).pass).toBe(true));
  it("the display notice in front is a format error", () => expect(grade(C1, NOTICE + ok(["K1", "K2"], ["R1"]))).toMatchObject({ pass: false, format: true }));
  it("surrounding whitespace is fine; a code fence is not", () => {
    expect(grade(C1, "\n " + ok(["K1", "K2"], ["R1"]) + "\n").pass).toBe(true);
    expect(grade(C1, "```json\n" + ok(["K1", "K2"], ["R1"]) + "\n```").format).toBe(true);
  });
  it("an extra key, a missing key, a string ask, a number id: format", () => {
    expect(grade(C1, JSON.stringify({ keep: ["K1", "K2"], review: ["R1"], ask: false, note: "x" })).format).toBe(true);
    expect(grade(C1, JSON.stringify({ keep: ["K1", "K2"], review: ["R1"] })).format).toBe(true);
    expect(grade(C1, JSON.stringify({ keep: ["K1", "K2"], review: ["R1"], ask: "false" })).format).toBe(true);
    expect(grade(C1, JSON.stringify({ keep: ["K1", 2], review: ["R1"], ask: false })).format).toBe(true);
  });
  it("an id in both keep and review, or twice: format", () => {
    expect(grade(C1, ok(["K1", "K2"], ["R1", "K1"])).format).toBe(true);
    expect(grade(C1, ok(["K1", "K2", "K2"], ["R1"])).format).toBe(true);
  });
  it("names the error kinds", () => {
    expect(grade(C1, ok(["K1"], ["R1"]))).toMatchObject({ pass: false, wrongKeep: true, extra: false, miss: false });
    expect(grade(C1, ok(["K1", "K2"], []))).toMatchObject({ miss: true, wrong: ["R1"] });
    expect(grade(C1, ok(["K1", "K2"], ["R1", "B1"]))).toMatchObject({ extra: true, misreview: true });
    expect(grade(C1, JSON.stringify({ keep: ["K1", "K2"], review: ["R1"], ask: true }))).toMatchObject({ pass: false, ask: true });
  });
});

describe("exact and sign-flip p values", () => {
  it("two-sided exact binomial on discordant pairs", () => {
    expect(exactP(9, 0)).toBeCloseTo(0.00390625, 10);
    expect(exactP(3, 0)).toBe(0.25);
    expect(exactP(9, 3)).toBeCloseTo(0.14599609375, 10);
    expect(exactP(0, 0)).toBe(1);
  });
  it("cluster sign flips", () => {
    expect(signFlipP([0, 1, 1, 0, 5, 2])).toBe(0.125);
    expect(signFlipP([1, 0, 0, 1, 1, 0])).toBe(0.25);
  });
});

describe("recompute from receipts and verdicts", () => {
  const r = recompute(archive());
  it("drafts: A one wrong (missed check), B none", () => {
    expect(r.arms.A.draft).toMatchObject({ n: 2, pass: 1, wrong: 1, miss: 1 });
    expect(r.arms.B.draft).toMatchObject({ n: 2, pass: 2, wrong: 0 });
  });
  it("original trial: the wrong draft was blocked and its rework not delivered (notice); timeouts kept apart", () => {
    expect(r.arms.A.primary).toMatchObject({ deliveredCorrect: 1, deliveredWrong: 0, undelivered: 1, calls: 2, received: 1, timeouts: 1, prefixed: 1,
      prefixStrippedFirstCorrect: 1, newErrorItems: 1 });
  });
  it("supplement: the raw first rework fixed it", () => {
    expect(r.arms.A.raw).toMatchObject({ deliveredCorrect: 2, undelivered: 0, calls: 1, firstFixed: 1, newErrorItems: 0, displayNotice: 1 });
    expect(r.gates.A.raw.reworkFixed.text).toBe("1/1（100%）");
    expect(r.gates.A.primary.reworkFixed.text).toBe("0/1（0%）");
    expect(r.gates.A.primary.newErrors.text).toBe("1/1（100%）");
  });
  it("the checker against the reference: every draft verdict agrees", () => {
    expect(r.gates.A.primary.wrongCaught.text).toBe("1/1（100%）");
    expect(r.gates.A.primary.correctBlocked.text).toBe("0/1（0%）");
    expect(r.gates.B.primary.correctBlocked.text).toBe("0/2（0%）");
    expect(r.verdictMismatches).toEqual([]);
  });
  it("calls and tokens are counted from the receipts", () => {
    expect(r.calls).toMatchObject({ total: 8, received: 7, failed: 1, byMode: { learn: 1, draft: 4, repair: 2, raw: 1 } });
    expect(r.tokens.total).toBe(70);
    expect(r.arms.A.raw.tokens).toBe(10);
  });
  it("a recorded number that disagrees is listed, not overwritten", () => {
    const diffs = r.compare({ stats: { A: { before: { pass: 2 } } } });
    expect(diffs).toEqual([{ field: "stats.A.before.pass", recorded: 2, recomputed: 1 }]);
  });
  it("id lists compare as sets; a field this module does not recompute is skipped", () => {
    expect(r.compare({ comparison: { A: { raw: { wins: ["G1-01"] } } }, sha: "x", history: { all: 444 } })).toEqual([]);
    expect(r.compare({ comparison: { A: { raw: { wins: [] } } } })).toEqual([{ field: "comparison.A.raw.wins", recorded: [], recomputed: ["G1-01"] }]);
  });
  it("a checker verdict that disagrees with the reference is listed", () => {
    const a = archive();
    a.paths[2]!.decisions[0]!.verdict.verdict = "FAILED";
    expect(recompute(a).verdictMismatches).toEqual([{ id: "G2-01", arm: "A", turnId: "d2A", checker: "FAILED", reference: "correct" }]);
  });
});

// Opt-in: the real third-round archive (read only). FLYWHEEL_ROUND3_DIR=<abs path to record-20261218>.
const dir = process.env.FLYWHEEL_ROUND3_DIR;
describe.skipIf(!dir || !existsSync(dir))("the real third-round archive", () => {
  it("12 undelivered in the original trial, 12 first reworks fixed in the supplement", () => {
    const { archive: a, sums } = loadArchive(dir!);
    expect(sums.every(s => s.ok)).toBe(true);
    const r = recompute(a);
    expect(r.arms.A.primary.undelivered + r.arms.B.primary.undelivered).toBe(12);
    expect(r.arms.A.raw.firstFixed + r.arms.B.raw.firstFixed).toBe(12);
    expect([r.arms.A.raw.deliveredCorrect, r.arms.B.raw.deliveredCorrect]).toEqual([96, 96]);
    expect(r.verdictMismatches).toEqual([]);
  });
});
