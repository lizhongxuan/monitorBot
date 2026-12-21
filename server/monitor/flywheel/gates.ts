// 飞轮 design 3.3「校验和返工怎样单独记账」: first drafts, each check, each rework and the delivery, counted apart.
// A checker never proves itself right: catch rate, false blocks and misses need an independent truth for every
// checked draft, else they are 未知 and only the block count is reported. Pure.
import { ratio, unknownRatio, type Ratio } from "./outcome.ts";

export type Truth = "correct" | "wrong" | "unknown";
export type GatePhase = "judgment" | "execution" | "follow_up";
export interface GateItem {
  key: string;
  /** The first draft: its independent truth and the server checker's verdict (null = not checked). null = no draft. */
  draft: { truth: Truth; verdict: "PASSED" | "FAILED" | null } | null;
  /** Each rework in order: what the checker said (timeout = no reply; unverified = reply but no verdict). */
  reworks: { outcome: "PASSED" | "FAILED" | "timeout" | "unverified"; truth: Truth; newErrors: boolean | null }[];
  /** Independent truth of what reached the owner; null = nothing was delivered. */
  delivered: Truth | null;
  /** Delivered within the limit; null when not delivered. */
  inTime: boolean | null;
  /** Optional OPT-18 phase classification for phase-level breakdowns. */
  phase?: GatePhase;
  /** Optional OPT-18 proactive metrics. */
  due?: boolean;
  unpromptedOnTime?: boolean;
  conditionMet?: boolean;
  autoAdvanced?: boolean;
  proactiveCancelled?: boolean;
  falsePositive?: boolean;
  falseNegative?: boolean;
  lateReminder?: boolean;
  extraUserOps?: number;
}

export interface GatePhaseSummary {
  items: number;
  correctDelivered: Ratio;
  wrongDelivered: Ratio;
  undelivered: Ratio;
}

export interface GateReport {
  items: number;
  /** 未生成首稿, 漏验 (draft never checked), 不可判定 (no independent truth). */
  drafts: { missing: number; unchecked: number; undecidable: number };
  firstDraftRecurrence: Ratio;
  blocked: number;
  wrongCaught: Ratio;
  correctBlocked: Ratio;
  missed: Ratio;
  reworkFixed: Ratio;
  firstReworkFixed: Ratio;
  /** Ended PASSED by the same checker after a rework. Not independent evidence of a fix. */
  passedAfterRework: number;
  rework: { calls: number; timeouts: number; items: number };
  newErrors: Ratio;
  newErrorsAtDelivery: Ratio;
  correctToBad: Ratio;
  wrongDelivered: Ratio; undelivered: Ratio; unknownDelivered: Ratio; correctDelivered: Ratio;
  /** OPT-18 proactive & phase-level metrics. */
  unpromptedOnTimeRate: Ratio;
  autoAdvanceRate: Ratio;
  byPhase: Partial<Record<GatePhase, GatePhaseSummary>>;
  proactiveCancelled: number;
  falsePositives: number;
  falseNegatives: number;
  lateReminders: number;
  extraUserOps: number;
}

const NO_TRUTH = "没有独立参考答案";

export function gateTally(items: readonly GateItem[]): GateReport {
  const n = items.length;
  const drafts = items.flatMap(i => i.draft ? [i.draft] : []);
  const decidable = drafts.filter(d => d.truth !== "unknown");
  const checked = drafts.filter(d => d.verdict !== null);
  // Every checked draft needs a truth, or a subset with truth would stand for all of them.
  const judged = checked.every(d => d.truth !== "unknown");
  const wrong = checked.filter(d => d.truth === "wrong"), right = checked.filter(d => d.truth === "correct");
  const caught = items.filter(i => i.draft?.verdict === "FAILED" && i.draft.truth === "wrong");
  const reworked = items.filter(i => i.reworks.some(r => r.outcome !== "timeout"));
  const lastReply = (i: GateItem) => i.reworks.filter(r => r.outcome !== "timeout").at(-1);
  const knownNew = reworked.every(i => i.reworks.every(r => r.outcome === "timeout" || r.newErrors !== null));
  const correctDrafts = items.filter(i => i.draft?.truth === "correct");
  const delivered = (t: Truth | null) => items.filter(i => i.delivered === t).length;
  const dueItems = items.filter(i => i.due === true && !i.proactiveCancelled);
  const condItems = items.filter(i => i.conditionMet === true && !i.proactiveCancelled);
  const byPhase: Partial<Record<GatePhase, GatePhaseSummary>> = {};
  for (const phase of ["judgment", "execution", "follow_up"] as const) {
    const sub = items.filter(i => i.phase === phase);
    if (!sub.length) continue;
    byPhase[phase] = {
      items: sub.length,
      correctDelivered: ratio(sub.filter(i => i.delivered === "correct").length, sub.length),
      wrongDelivered: ratio(sub.filter(i => i.delivered === "wrong").length, sub.length),
      undelivered: ratio(sub.filter(i => i.delivered === null).length, sub.length),
    };
  }
  return {
    items: n,
    drafts: { missing: n - drafts.length, unchecked: drafts.length - checked.length, undecidable: drafts.length - decidable.length },
    firstDraftRecurrence: ratio(decidable.filter(d => d.truth === "wrong").length, decidable.length),
    blocked: checked.filter(d => d.verdict === "FAILED").length,
    wrongCaught: judged ? ratio(wrong.filter(d => d.verdict === "FAILED").length, wrong.length) : unknownRatio(NO_TRUTH),
    correctBlocked: judged ? ratio(right.filter(d => d.verdict === "FAILED").length, right.length) : unknownRatio(NO_TRUTH),
    missed: judged ? ratio(wrong.filter(d => d.verdict === "PASSED").length, wrong.length) : unknownRatio(NO_TRUTH),
    reworkFixed: judged ? ratio(caught.filter(i => i.delivered === "correct" && i.inTime !== false).length, caught.length) : unknownRatio(NO_TRUTH),
    firstReworkFixed: judged ? ratio(caught.filter(i => i.reworks.find(r => r.outcome !== "timeout")?.truth === "correct").length, caught.length)
      : unknownRatio(NO_TRUTH),
    passedAfterRework: reworked.filter(i => lastReply(i)?.outcome === "PASSED").length,
    rework: { calls: items.reduce((s, i) => s + i.reworks.length, 0), timeouts: items.reduce((s, i) => s + i.reworks.filter(r => r.outcome === "timeout").length, 0),
      items: reworked.length },
    newErrors: knownNew ? ratio(reworked.filter(i => i.reworks.some(r => r.newErrors === true)).length, reworked.length) : unknownRatio("返工前后没逐项比较"),
    newErrorsAtDelivery: knownNew ? ratio(reworked.filter(i => i.delivered !== null && lastReply(i)?.newErrors === true).length, reworked.length)
      : unknownRatio("返工前后没逐项比较"),
    correctToBad: drafts.every(d => d.truth !== "unknown") ? ratio(correctDrafts.filter(i => i.delivered !== "correct").length, correctDrafts.length)
      : unknownRatio(NO_TRUTH),
    wrongDelivered: ratio(delivered("wrong"), n), undelivered: ratio(delivered(null), n),
    unknownDelivered: ratio(delivered("unknown"), n), correctDelivered: ratio(delivered("correct"), n),
    unpromptedOnTimeRate: ratio(dueItems.filter(i => i.unpromptedOnTime === true && i.delivered === "correct" && i.inTime === true).length, dueItems.length),
    autoAdvanceRate: ratio(condItems.filter(i => i.autoAdvanced === true).length, condItems.length),
    byPhase,
    proactiveCancelled: items.filter(i => i.proactiveCancelled === true).length,
    falsePositives: items.filter(i => i.falsePositive === true).length,
    falseNegatives: items.filter(i => i.falseNegative === true).length,
    lateReminders: items.filter(i => i.lateReminder === true).length,
    extraUserOps: items.reduce((s, i) => s + (typeof i.extraUserOps === "number" && i.extraUserOps > 0 ? i.extraUserOps : 0), 0),
  };
}
