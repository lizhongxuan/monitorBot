// 飞轮 8.3 step 3 (design 3.2): one verdict per independent hand-over, from evidence only.
// Pure: the reader (read.ts) turns business rows into this evidence; nothing here touches a database.
// Order is fixed by the design: known failure (F) first, then a grounded exclusion (X), then success (S); the rest is U.

export type Verdict = "S" | "F" | "U" | "X";
/** A share with its count. den = 0 is 证据不足 (never 0%); num/den = null is a share that cannot be known. */
export interface Ratio { num: number | null; den: number | null; value: number | null; text: string }
export type ItemStatus = "QUEUED" | "RUNNING" | "PAUSING" | "PAUSED" | "NEEDS_CONFIRM" | "CHECKING" | "DONE" | "FAILED" | "UNKNOWN" | "CANCELLED";

/** One mandatory deliverable (a task) of a hand-over, as it stood at the report's as-of time. */
export interface ItemEvidence {
  taskId: string;
  status: ItemStatus;
  revision: number;
  /** The latest server verdict on the current revision; coverage "structure" = only file/header checks. null = none. */
  acceptance: { verdict: "PASSED" | "FAILED"; coverage: "content" | "structure" } | null;
  /** A known system failure on this item before it ended (a FAILED verdict or a FAILED/UNKNOWN status, any revision). */
  systemFailure: boolean;
  /** A result record (reminder) exists for the current revision. */
  result: boolean;
  /** When the passing result was recorded for the owner; null = no delivery. */
  deliveredAt: Date | null;
  /** A revision made after an earlier result reached the owner, by its reason. */
  revisedAfterResult: "none" | "correction" | "addition" | "unknown";
  /** Artifact at delivery vs at acceptance. "unchecked" until a delivery snapshot exists (A's branch). */
  identity: "match" | "changed" | "unchecked";
  /** Why it was cancelled; null = not cancelled. Free text counts as "unknown". */
  cancel: "unrelated" | "unknown" | null;
  /** Independent truth of what was delivered (reference answer, verified correction). Production: unknown. */
  deliveredTruth: "correct" | "wrong" | "unknown";
  /** What the sub-Bot said about itself (data only, never evidence of success). */
  selfReport: "done" | "blocked" | "question" | null;
}

export interface Intake {
  key: string;
  acceptedAt: Date;
  /** The pre-registered objective limit for this kind of hand-over. */
  dueAt: Date;
  items: ItemEvidence[];
  /** Verified owner take-over (handled_by=owner) and its cause; null = none known. */
  takeover: "system_fault" | "plan_change" | "unknown" | null;
  /** Verified repeated asks of one decision. */
  repeatedAsks: number;
  /** A structured, verified exclusion; free text never sets it. */
  exclusion: "changed_goal" | "stopped_authorization" | null;
}

export interface Classified { key: string; verdict: Verdict; reasons: string[] }
export interface Row extends Classified { matured: boolean }
export interface Policy { dueMs: number; observeMs: number }

const DAY = 86_400_000;
// shortcut: no task kind has a registered delivery limit yet; one day for every hand-over, 7 days of watching for
// corrections (design 3.2's first-round value). Replace with per-kind limits once tasks carry a due time.
export const DEFAULT_POLICY: Policy = { dueMs: DAY, observeMs: 7 * DAY };

const pct = (v: number) => `${Number((v * 100).toFixed(2))}%`;
export function ratio(num: number, den: number): Ratio {
  if (den === 0) return { num, den, value: null, text: "证据不足" };
  return { num, den, value: num / den, text: `${num}/${den}（${pct(num / den)}）` };
}
export function unknownRatio(why: string): Ratio { return { num: null, den: null, value: null, text: "未知：" + why }; }

// Late = delivered after the due time, or still not finished at it. Finished without a result record is a
// missing receipt (U and gap 1), not a late delivery.
const UNFINISHED: readonly ItemStatus[] = ["QUEUED", "RUNNING", "PAUSING", "PAUSED", "NEEDS_CONFIRM", "CHECKING"];
// After a revision on a delivered result the due time of the new version is not recorded, so lateness is not judged
// there (the revision itself decides: correction F, reason unknown U).
const late = (i: Intake, t: ItemEvidence, asOf: Date) => t.revisedAfterResult === "none" &&
  (t.deliveredAt ? t.deliveredAt.getTime() > i.dueAt.getTime() : UNFINISHED.includes(t.status) && asOf.getTime() > i.dueAt.getTime());

/** Design 3.2: F first, then X, then S; U is whatever the evidence cannot decide. */
export function classify(i: Intake, asOf: Date): Classified {
  const failed: string[] = [];
  for (const t of i.items) {
    if (t.status === "FAILED") failed.push(`${t.taskId} 未办妥（FAILED）`);
    if (t.deliveredTruth === "wrong") failed.push(`${t.taskId} 错误交付`);
    if (t.revisedAfterResult === "correction") failed.push(`${t.taskId} 交付后被纠正`);
    if (late(i, t, asOf)) failed.push(`${t.taskId} 逾期`);
  }
  if (i.takeover === "system_fault") failed.push("系统出错后本人接手");
  if (i.repeatedAsks > 0) failed.push(`同一决定重复问了 ${i.repeatedAsks} 次`);
  if (failed.length) return { key: i.key, verdict: "F", reasons: failed };

  const fault = i.items.some(t => t.systemFailure);
  if (i.exclusion) return { key: i.key, verdict: "X", reasons: [i.exclusion === "changed_goal" ? "本人换了目标" : "本人停止授权"] };
  if (i.takeover === "plan_change" && !fault) return { key: i.key, verdict: "X", reasons: ["本人改了计划，与故障无关"] };
  // An unrelated cancel drops that item from what had to be delivered; a cancel after a failure is never excluded.
  const dropped = i.items.filter(t => t.status === "CANCELLED" && t.cancel === "unrelated" && !t.systemFailure);
  const due = i.items.filter(t => !dropped.includes(t));
  if (!due.length) return { key: i.key, verdict: "X", reasons: ["取消与系统无关"] };

  const unsure: string[] = [];
  if (i.takeover === "unknown" || (i.takeover === "plan_change" && fault)) unsure.push("本人接手，原因不清");
  for (const t of due) {
    const why = itemDoubt(t);
    if (why) unsure.push(`${t.taskId} ${why}`);
  }
  if (unsure.length) return { key: i.key, verdict: "U", reasons: unsure };
  return { key: i.key, verdict: "S", reasons: due.some(t => t.identity === "unchecked") ? ["交付文件身份未核对"] : [] };
}

/** Why one item cannot count as independently done; undefined = it can. */
function itemDoubt(t: ItemEvidence): string | undefined {
  if (t.status === "CANCELLED") return t.systemFailure ? "失败后被取消，原因不清" : "取消原因不清";
  if (t.status === "UNKNOWN") return "状态未知";
  if (t.status !== "DONE") return `还没结束（${t.status}）`;
  if (!t.acceptance) return t.selfReport === "done" ? "只有子 Bot 自述完成，没有独立验收" : "没有独立验收";
  if (t.acceptance.verdict !== "PASSED") return "最后一次验收没通过";
  if (t.acceptance.coverage === "structure") return "结构通过，内容未核对";
  if (!t.result || !t.deliveredAt) return "没有给本人的结果记录";
  if (t.revisedAfterResult === "unknown") return "交付后又改了，原因不清";
  if (t.identity === "changed") return "验收后产物变了";
  return undefined;
}

export interface Tally {
  /** Hand-overs whose due time plus observation window has passed. */
  matured: number; pending: number; pendingKnownF: number;
  S: number; F: number; U: number; X: number; N: number;
  confirmed: Ratio; coverage: Ratio; upper: Ratio;
  sIdentityUnchecked: number;
}

/** Design 3.2: matured = S+F+U+X, N = S+F+U; confirmed S/N, coverage (S+F)/N, upper (S+U)/N. */
export function tally(all: readonly Intake[], asOf: Date, p: Policy = DEFAULT_POLICY): { rows: Row[]; tally: Tally } {
  const rows: Row[] = all.map(i => ({ ...classify(i, asOf), matured: asOf.getTime() >= i.dueAt.getTime() + p.observeMs }));
  const done = rows.filter(r => r.matured);
  const n = (v: Verdict) => done.filter(r => r.verdict === v).length;
  const S = n("S"), F = n("F"), U = n("U"), X = n("X"), N = S + F + U;
  return { rows, tally: {
    matured: done.length, pending: rows.length - done.length, pendingKnownF: rows.filter(r => !r.matured && r.verdict === "F").length,
    S, F, U, X, N, confirmed: ratio(S, N), coverage: ratio(S + F, N), upper: ratio(S + U, N),
    sIdentityUnchecked: done.filter(r => r.verdict === "S" && r.reasons.includes("交付文件身份未核对")).length,
  } };
}

/** Design 5.6: a later fact changes a matured verdict; the earlier report keeps its numbers and is marked 已更正. */
export function corrections(old: readonly Row[], now: readonly Row[]): { key: string; was: Verdict; now: Verdict; mark: "已更正" }[] {
  const later = new Map(now.map(r => [r.key, r]));
  return old.flatMap(r => {
    const n = later.get(r.key);
    return r.matured && n?.matured && n.verdict !== r.verdict ? [{ key: r.key, was: r.verdict, now: n.verdict, mark: "已更正" as const }] : [];
  });
}
