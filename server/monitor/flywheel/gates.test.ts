import { describe, expect, it } from "vitest";
import { gateTally, type GateItem } from "./gates.ts";

// Synthetic drafts and reworks. truth = what an independent reference says; verdict = what the server checker said.
const g = (key: string, over: Partial<GateItem>): GateItem => ({
  key, draft: { truth: "correct", verdict: "PASSED" }, reworks: [], delivered: "correct", inTime: true, ...over,
});

describe("without an independent reference: only the block count, misses and false blocks stay 未知", () => {
  const items = [
    g("a", { draft: { truth: "unknown", verdict: "FAILED" }, reworks: [{ outcome: "PASSED", truth: "unknown", newErrors: null }], delivered: "unknown" }),
    g("b", { draft: { truth: "unknown", verdict: "PASSED" }, delivered: "unknown" }),
    g("c", { draft: { truth: "unknown", verdict: "FAILED" }, reworks: [{ outcome: "timeout", truth: "unknown", newErrors: null }], delivered: null, inTime: null }),
  ];
  const r = gateTally(items);
  it("blocks are counted", () => expect(r.blocked).toBe(2));
  it("the checker cannot prove itself right", () => {
    expect(r.wrongCaught.value).toBeNull();
    expect(r.correctBlocked.value).toBeNull();
    expect(r.missed.value).toBeNull();
    expect(r.wrongCaught.text).toMatch(/^未知/);
  });
  it("a rework that passed the same checker is reported as such, not as fixed", () => {
    expect(r.reworkFixed.value).toBeNull();
    expect(r.passedAfterRework).toBe(1);
  });
  it("timeouts, undelivered and unknown deliveries are kept apart", () => {
    expect(r.rework).toMatchObject({ calls: 2, timeouts: 1, items: 1 });
    expect(r.undelivered.text).toBe("1/3（33.33%）");
    expect(r.unknownDelivered.text).toBe("2/3（66.67%）");
    expect(r.wrongDelivered.text).toBe("0/3（0%）");
    expect(r.firstDraftRecurrence.text).toBe("证据不足");
    expect(r.drafts.undecidable).toBe(3);
  });
});

describe("with an independent reference", () => {
  const items = [
    g("caught-fixed", { draft: { truth: "wrong", verdict: "FAILED" }, reworks: [{ outcome: "PASSED", truth: "correct", newErrors: false }] }),
    g("clean", {}),
    g("false-block", { draft: { truth: "correct", verdict: "FAILED" }, reworks: [{ outcome: "PASSED", truth: "correct", newErrors: false }] }),
    g("missed", { draft: { truth: "wrong", verdict: "PASSED" }, delivered: "wrong" }),
  ];
  const r = gateTally(items);
  it("first-draft recurrence counts a wrong draft even when it was repaired later", () => expect(r.firstDraftRecurrence.text).toBe("2/4（50%）"));
  it("catch rate and false-block rate are separate shares", () => {
    expect(r.wrongCaught.text).toBe("1/2（50%）");
    expect(r.correctBlocked.text).toBe("1/2（50%）");
    expect(r.missed.num).toBe(1);
  });
  it("fixed = correctly blocked AND delivered correct in time", () => {
    expect(r.reworkFixed.text).toBe("1/1（100%）");
    expect(r.firstReworkFixed.num).toBe(1);
  });
  it("what the owner got: 1 wrong delivery out of 4", () => {
    expect(r.wrongDelivered.text).toBe("1/4（25%）");
    expect(r.correctDelivered.text).toBe("3/4（75%）");
    expect(r.correctToBad.num).toBe(0);
  });
});

describe("neighbours", () => {
  it("a fix delivered after the limit is not counted as fixed", () => {
    const r = gateTally([g("late", { draft: { truth: "wrong", verdict: "FAILED" }, reworks: [{ outcome: "PASSED", truth: "correct", newErrors: false }], inTime: false })]);
    expect(r.reworkFixed.text).toBe("0/1（0%）");
  });
  it("a rework that broke a correct part counts as a new error, mid-way and at delivery separately", () => {
    const r = gateTally([
      g("broke-then-fixed", { draft: { truth: "wrong", verdict: "FAILED" },
        reworks: [{ outcome: "FAILED", truth: "wrong", newErrors: true }, { outcome: "PASSED", truth: "correct", newErrors: false }] }),
      g("broke-delivered", { draft: { truth: "wrong", verdict: "FAILED" }, reworks: [{ outcome: "PASSED", truth: "wrong", newErrors: true }], delivered: "wrong" }),
    ]);
    expect(r.newErrors.text).toBe("2/2（100%）");
    expect(r.newErrorsAtDelivery.text).toBe("1/2（50%）");
    expect(r.reworkFixed.text).toBe("1/2（50%）");
  });
  it("blocking everything lowers wrong deliveries but not correct ones", () => {
    const r = gateTally([
      g("w1", { draft: { truth: "wrong", verdict: "FAILED" }, reworks: [{ outcome: "timeout", truth: "unknown", newErrors: null }], delivered: null, inTime: null }),
      g("w2", { draft: { truth: "wrong", verdict: "FAILED" }, reworks: [{ outcome: "FAILED", truth: "wrong", newErrors: false }], delivered: null, inTime: null }),
    ]);
    expect(r.wrongDelivered.text).toBe("0/2（0%）");
    expect(r.correctDelivered.text).toBe("0/2（0%）");
    expect(r.undelivered.text).toBe("2/2（100%）");
  });
  it("no draft and an unchecked draft are listed, and stay out of the catch rate", () => {
    const r = gateTally([g("none", { draft: null, delivered: null, inTime: null }), g("unchecked", { draft: { truth: "wrong", verdict: null }, delivered: "wrong" })]);
    expect(r.drafts).toEqual({ missing: 1, unchecked: 1, undecidable: 0 });
    expect(r.firstDraftRecurrence.text).toBe("1/1（100%）");
    expect(r.wrongCaught.text).toBe("证据不足");
    expect(r.wrongDelivered.text).toBe("1/2（50%）");
  });
  it("one draft without a reference makes the catch rate 未知 even if others have one", () => {
    const r = gateTally([g("k", { draft: { truth: "wrong", verdict: "FAILED" }, delivered: null, inTime: null }), g("u", { draft: { truth: "unknown", verdict: "PASSED" } })]);
    expect(r.wrongCaught.value).toBeNull();
    expect(r.firstDraftRecurrence.text).toBe("1/1（100%）");
  });
  it("a correct draft that ended undelivered counts as correct turned bad", () => {
    const r = gateTally([g("lost", { draft: { truth: "correct", verdict: "FAILED" }, reworks: [{ outcome: "FAILED", truth: "wrong", newErrors: true }], delivered: null, inTime: null })]);
    expect(r.correctToBad.num).toBe(1);
  });
  it("no items: every share is 证据不足", () => {
    const r = gateTally([]);
    expect([r.wrongDelivered.text, r.firstDraftRecurrence.text, r.wrongCaught.text]).toEqual(["证据不足", "证据不足", "证据不足"]);
  });
  it("does not credit unverified, incorrect or late delivery and reports cancellations separately",()=>{
    const r=gateTally([g("a",{delivered:"unknown"}),g("b",{delivered:"wrong"}),g("c",{inTime:false}),
      g("d",{proactiveCancelled:true}),g("e",{})].map(i=>({...i,due:true,unpromptedOnTime:true})));
    expect(r.unpromptedOnTimeRate.text).toBe("1/4（25%）");
    expect(r.proactiveCancelled).toBe(1);
  });

  it("OPT-18: tallies proactive on-time, auto-advance, phase breakdowns, false positives/negatives, late reminders, and extra user ops", () => {
    const r = gateTally([
      g("p1", { phase: "judgment", due: true, unpromptedOnTime: true, conditionMet: true, autoAdvanced: true, extraUserOps: 0 }),
      g("p2", { phase: "execution", due: true, unpromptedOnTime: false, lateReminder: true, falseNegative: true, delivered: "wrong", extraUserOps: 2 }),
      g("p3", { phase: "follow_up", conditionMet: true, autoAdvanced: false, proactiveCancelled: true, falsePositive: true, delivered: null, inTime: null, extraUserOps: 1 }),
    ]);
    expect(r.unpromptedOnTimeRate.text).toBe("1/2（50%）");
    expect(r.autoAdvanceRate.text).toBe("1/1（100%）");
    expect(r.proactiveCancelled).toBe(1);
    expect(r.falsePositives).toBe(1);
    expect(r.falseNegatives).toBe(1);
    expect(r.lateReminders).toBe(1);
    expect(r.extraUserOps).toBe(3);
    expect(r.byPhase.judgment?.correctDelivered.text).toBe("1/1（100%）");
    expect(r.byPhase.execution?.wrongDelivered.text).toBe("1/1（100%）");
    expect(r.byPhase.follow_up?.undelivered.text).toBe("1/1（100%）");
  });
});
