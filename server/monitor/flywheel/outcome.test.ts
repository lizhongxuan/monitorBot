import { describe, expect, it } from "vitest";
import { classify, corrections, ratio, tally, type Intake, type ItemEvidence } from "./outcome.ts";

// Synthetic intakes only. One mandatory item unless a test says otherwise.
const T0 = new Date("2026-12-01T00:00:00Z");
const DAY = 86_400_000;
const policy = { dueMs: DAY, observeMs: 7 * DAY };
const matured = new Date(T0.getTime() + 9 * DAY);

const item = (over: Partial<ItemEvidence> = {}): ItemEvidence => ({
  taskId: "t1", status: "DONE", revision: 1, acceptance: { verdict: "PASSED", coverage: "content" }, systemFailure: false,
  result: true, deliveredAt: new Date(T0.getTime() + 3_600_000), revisedAfterResult: "none", identity: "unchecked",
  cancel: null, deliveredTruth: "unknown", selfReport: null, ...over,
});
const intake = (over: Partial<Intake> = {}, items: ItemEvidence[] = [item()]): Intake => ({
  key: "g1", acceptedAt: T0, dueAt: new Date(T0.getTime() + DAY), items, takeover: null, repeatedAsks: 0, exclusion: null, ...over,
});
const verdict = (i: Intake) => classify(i, matured).verdict;

describe("ratio: 0/0 is 证据不足, never 0%", () => {
  it("empty denominator", () => {
    expect(ratio(0, 0)).toEqual({ num: 0, den: 0, value: null, text: "证据不足" });
  });
  it("ordinary and whole numbers", () => {
    expect(ratio(6, 10).text).toBe("6/10（60%）");
    expect(ratio(87, 96).text).toBe("87/96（90.63%）");
    expect(ratio(0, 5).text).toBe("0/5（0%）");
  });
});

describe("S needs independent evidence, not a claim", () => {
  it("accepted on content, result recorded, no correction: S", () => {
    expect(verdict(intake())).toBe("S");
  });
  it("the sub-Bot said done, no acceptance: U", () => {
    const c = classify(intake({}, [item({ acceptance: null, selfReport: "done" })]), matured);
    expect(c.verdict).toBe("U");
    expect(c.reasons.join()).toMatch(/子 Bot 自述/);
  });
  it("only a file name / header was checked: U (结构通过，内容未核对)", () => {
    const c = classify(intake({}, [item({ acceptance: { verdict: "PASSED", coverage: "structure" } })]), matured);
    expect(c.verdict).toBe("U");
    expect(c.reasons.join()).toMatch(/内容未核对/);
  });
  it("read by the owner and no complaint, but no acceptance: U", () => {
    expect(verdict(intake({}, [item({ acceptance: null })]))).toBe("U");
  });
  it("accepted but no result record reached the owner: U", () => {
    expect(verdict(intake({}, [item({ result: false, deliveredAt: null })]))).toBe("U");
  });
  it("the artifact changed after acceptance: U, not S", () => {
    expect(verdict(intake({}, [item({ identity: "changed" })]))).toBe("U");
  });
  it("a quiet rework that passed in time is still S (the failure is counted in the gate report)", () => {
    expect(verdict(intake({}, [item({ systemFailure: true })]))).toBe("S");
  });
  it("every mandatory item must pass: one of two missing acceptance makes U", () => {
    expect(verdict(intake({}, [item(), item({ taskId: "t2", acceptance: null })]))).toBe("U");
  });
});

describe("F is judged first", () => {
  it("a FAILED item: F even if the other passed", () => {
    expect(verdict(intake({}, [item(), item({ taskId: "t2", status: "FAILED", acceptance: { verdict: "FAILED", coverage: "content" } })]))).toBe("F");
  });
  it("delivered after the due time: F", () => {
    expect(verdict(intake({}, [item({ deliveredAt: new Date(T0.getTime() + 2 * DAY) })]))).toBe("F");
  });
  it("delivered exactly at the due time: not late", () => {
    expect(verdict(intake({}, [item({ deliveredAt: new Date(T0.getTime() + DAY) })]))).toBe("S");
  });
  it("still running past the due time: F (逾期)", () => {
    const c = classify(intake({}, [item({ status: "RUNNING", acceptance: null, result: false, deliveredAt: null })]), matured);
    expect(c.verdict).toBe("F");
    expect(c.reasons.join()).toMatch(/逾期/);
  });
  it("paused or waiting for the owner past the due time is late too; a status nobody knows is U", () => {
    expect(verdict(intake({}, [item({ status: "PAUSED", acceptance: null, result: false, deliveredAt: null })]))).toBe("F");
    expect(verdict(intake({}, [item({ status: "NEEDS_CONFIRM", acceptance: null, result: false, deliveredAt: null })]))).toBe("F");
    expect(verdict(intake({}, [item({ status: "UNKNOWN", acceptance: null, result: false, deliveredAt: null })]))).toBe("U");
  });
  it("a confirmed correction after delivery: F even though the next version passed", () => {
    expect(verdict(intake({}, [item({ revisedAfterResult: "correction" })]))).toBe("F");
  });
  it("a correction whose reason is unknown: U, never F and never S", () => {
    expect(verdict(intake({}, [item({ revisedAfterResult: "unknown" })]))).toBe("U");
  });
  it("reopened by a revision of unknown reason and open past the first due time: U (the new version's due time is unknown)", () => {
    expect(verdict(intake({}, [item({ revisedAfterResult: "unknown", status: "RUNNING", acceptance: null, result: false, deliveredAt: null })]))).toBe("U");
  });
  it("an added requirement after delivery, then passed: S", () => {
    expect(verdict(intake({}, [item({ revisedAfterResult: "addition" })]))).toBe("S");
  });
  it("owner took over because of a system fault: F", () => {
    expect(verdict(intake({ takeover: "system_fault" }))).toBe("F");
  });
  it("the same decision asked again: F", () => {
    expect(verdict(intake({ repeatedAsks: 1 }))).toBe("F");
  });
  it("a verified wrong delivery: F", () => {
    expect(verdict(intake({}, [item({ deliveredTruth: "wrong" })]))).toBe("F");
  });
  it("F beats an exclusion: a failed attempt cannot be excluded afterwards", () => {
    expect(verdict(intake({ exclusion: "changed_goal" }, [item({ status: "FAILED", acceptance: null })]))).toBe("F");
  });
});

describe("X needs structured evidence and comes before S", () => {
  it("owner changed the goal: X", () => {
    expect(verdict(intake({ exclusion: "changed_goal" }))).toBe("X");
  });
  it("an unrelated cancel of the only item: X", () => {
    expect(verdict(intake({}, [item({ status: "CANCELLED", acceptance: null, result: false, deliveredAt: null, cancel: "unrelated" })]))).toBe("X");
  });
  it("a cancel with free-text or no reason: U", () => {
    expect(verdict(intake({}, [item({ status: "CANCELLED", acceptance: null, result: false, deliveredAt: null, cancel: "unknown" })]))).toBe("U");
  });
  it("an 'unrelated' cancel after a system failure is not excluded: U", () => {
    expect(verdict(intake({}, [item({ status: "CANCELLED", acceptance: null, result: false, deliveredAt: null, cancel: "unrelated", systemFailure: true })])))
      .toBe("U");
  });
  it("an unrelated cancel of one of two items leaves the other to decide: S", () => {
    expect(verdict(intake({}, [item(), item({ taskId: "t2", status: "CANCELLED", acceptance: null, result: false, deliveredAt: null, cancel: "unrelated" })])))
      .toBe("S");
  });
  it("owner took over after a plan change with no fault: X; reason unclear: U", () => {
    expect(verdict(intake({ takeover: "plan_change" }))).toBe("X");
    expect(verdict(intake({ takeover: "unknown" }))).toBe("U");
    expect(verdict(intake({ takeover: "plan_change" }, [item({ systemFailure: true })]))).toBe("U");
  });
});

describe("tally: N = S+F+U, matured only", () => {
  it("the design's 12-case example: 已确认 60%, 上限 80%, 覆盖 80%", () => {
    const make = (n: number, over: Partial<Intake>, it: ItemEvidence = item()) =>
      Array.from({ length: n }, (_, i) => intake({ ...over, key: `${JSON.stringify(over)}-${i}` }, [it]));
    const all = [...make(6, {}), ...make(2, { takeover: "system_fault" }), ...make(2, {}, item({ acceptance: null })), ...make(2, { exclusion: "changed_goal" })];
    const { tally: t } = tally(all, matured, policy);
    expect([t.matured, t.S, t.F, t.U, t.X, t.N]).toEqual([12, 6, 2, 2, 2, 10]);
    expect(t.confirmed.text).toBe("6/10（60%）");
    expect(t.upper.text).toBe("8/10（80%）");
    expect(t.coverage.text).toBe("8/10（80%）");
  });
  it("nothing matured: every share is 证据不足", () => {
    const { tally: t } = tally([intake()], new Date(T0.getTime() + 2 * DAY), policy);
    expect(t.matured).toBe(0);
    expect(t.pending).toBe(1);
    expect([t.confirmed.text, t.coverage.text, t.upper.text]).toEqual(["证据不足", "证据不足", "证据不足"]);
  });
  it("only exclusions: N = 0, 证据不足 rather than 0% or 100%", () => {
    const { tally: t } = tally([intake({ exclusion: "changed_goal" })], matured, policy);
    expect(t.N).toBe(0);
    expect(t.confirmed.text).toBe("证据不足");
  });
  it("an intake still in its observation window is pending even if it looks done; a known failure there is listed", () => {
    const early = new Date(T0.getTime() + 2 * DAY);
    const { tally: t } = tally([intake(), intake({ key: "g2" }, [item({ status: "FAILED" })])], early, policy);
    expect([t.matured, t.pending, t.pendingKnownF]).toEqual([0, 2, 1]);
  });
  it("the observation window ends exactly at due + observe", () => {
    const edge = new Date(T0.getTime() + 8 * DAY);
    expect(tally([intake()], edge, policy).tally.matured).toBe(1);
    expect(tally([intake()], new Date(edge.getTime() - 1), policy).tally.matured).toBe(0);
  });
  it("S whose delivered file identity was not checked is counted aside", () => {
    expect(tally([intake()], matured, policy).tally.sIdentityUnchecked).toBe(1);
    expect(tally([intake({}, [item({ identity: "match" })])], matured, policy).tally.sIdentityUnchecked).toBe(0);
  });
});

describe("corrections: a later fact marks the old report 已更正", () => {
  it("an S that became F after a late correction is listed; unchanged rows are not", () => {
    const old = tally([intake(), intake({ key: "g2" })], matured, policy).rows;
    const now = tally([intake({}, [item({ revisedAfterResult: "correction" })]), intake({ key: "g2" })], matured, policy).rows;
    expect(corrections(old, now)).toEqual([{ key: "g1", was: "S", now: "F", mark: "已更正" }]);
  });
  it("a row that only matured later is not a correction", () => {
    const old = tally([intake()], new Date(T0.getTime() + 2 * DAY), policy).rows;
    const now = tally([intake()], matured, policy).rows;
    expect(corrections(old, now)).toEqual([]);
  });
});
