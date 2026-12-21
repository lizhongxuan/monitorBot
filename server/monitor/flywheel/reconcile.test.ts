import { describe, expect, it } from "vitest";
import { reconcile, renderReconciliation, type Facts } from "./reconcile.ts";
import { childRequestId } from "../dispatch-keys.ts";
import { requiredSamples } from "./read.ts";
import { requestDigest } from "../../routes/monitor/shared.ts";
import type { Suite } from "../managed-bots/activation.ts";

// Synthetic business rows, shaped like what read.ts SELECTs. Hours from T0.
const T0 = new Date("2026-12-01T00:00:00Z");
const at = (h: number) => new Date(T0.getTime() + h * 3_600_000);
const LATER = at(24 * 10);
const empty = (): Facts => ({ asOf: LATER, goals: [], tasks: [], events: [], revisions: [], criteria: [], verdicts: [], results: [], turns: [],
  reports: [], runs: [], estimates: [], versions: [], samples: [], checkRuns: [], denials: [], plans: 0,
  sources: [], children: [], lessonHits: [], capabilities: [], firstDrafts: [], deliveries: [], snapshots: [] });
const turn = (id: string, requestId: string, h = 0) => ({ id, requestId, status: "READY", createdAt: at(h), action: null, routedTask: null, routingState: null });

/** A small builder: each call adds the rows the server would have written for that step. */
class World {
  f = empty();
  goal(id: string, h = 0, requestId = "task:" + id) { this.f.goals.push({ id, requestId, createdAt: at(h) }); return this; }
  task(id: string, goalId: string, requestId: string, h = 0, kind = "task") {
    if (!this.f.goals.some(g => g.id === goalId)) this.goal(goalId, h);
    this.f.tasks.push({ id, goalId, requestId, kind, createdAt: at(h), cancelReason: null, fallback: false });
    this.f.revisions.push({ taskId: id, revision: 1, createdAt: at(h) });
    this.f.events.push({ taskId: id, revision: 1, attempt: 0, from: null, to: "QUEUED", at: at(h) });
    return this;
  }
  move(taskId: string, from: string, to: string, h: number, revision = 1, attempt = 1) {
    this.f.events.push({ taskId, revision, attempt, from, to, at: at(h) }); return this;
  }
  checks(taskId: string, kinds: string[], revision = 1) { this.f.criteria.push({ taskId, revision, kinds }); return this; }
  verdict(taskId: string, verdict: "PASSED" | "FAILED", h: number, attempt = 1, revision = 1) {
    this.f.verdicts.push({ taskId, revision, attempt, verdict, at: at(h) }); return this;
  }
  result(taskId: string, status: "DONE" | "FAILED", h: number, revision = 1, shown?: number, read?: number) {
    this.f.results.push({ taskId, revision, goalId: null, status, createdAt: at(h), shownAt: shown === undefined ? null : at(shown),
      readAt: read === undefined ? null : at(read) });
    return this;
  }
  /** Ran once, checked on content, passed, result recorded. */
  passed(id: string, goalId = id, requestId = "rq-" + id, h = 0) {
    return this.task(id, goalId, requestId, h).move(id, "QUEUED", "RUNNING", h + 1).move(id, "RUNNING", "CHECKING", h + 2)
      .checks(id, ["row_selection"]).verdict(id, "PASSED", h + 2).move(id, "CHECKING", "DONE", h + 2).result(id, "DONE", h + 3, 1, h + 4);
  }
}

describe("the queue: one row per independent hand-over", () => {
  it("one hand-over split into two tasks is one intake; reworks and revisions add nothing", () => {
    const w = new World().goal("G", 0, "chat:R").passed("a", "G", "R:t1").passed("b", "G", "R:t2");
    w.verdict("a", "FAILED", 1.5, 1).verdict("a", "PASSED", 2, 2);
    w.f.revisions.push({ taskId: "b", revision: 2, createdAt: at(1) });
    w.f.turns.push({ id: "turn-1", requestId: "R", status: "READY", createdAt: at(0), action: null, routedTask: null, routingState: null });
    const r = reconcile(w.f);
    expect(r.outcome.matured).toBe(1);
    expect(r.rows.map(x => x.key)).toEqual(["G"]);
    expect(r.rows[0]!.link).toBe("linked");
  });
  it("patrol, triage and investigation tasks are not hand-overs; a monitor-only goal is counted aside", () => {
    const w = new World().passed("p", "p", "fault:c1:stale:1").passed("i", "i", "investigate:x");
    w.task("t", "t", "rq-t", 0, "triage.run").task("m", "m", "rq-m", 0, "monitor");
    const r = reconcile(w.f);
    expect(r.outcome.matured + r.outcome.pending).toBe(0);
    expect(r.denominator.serverTasks).toBe(3);
    expect(r.denominator.monitorOnly).toBe(1);
  });
  it("a hand-over task whose originating turn is missing is a missing link; an API task is an unknown link", () => {
    const r = reconcile(new World().passed("a", "a", "R:t1").passed("b", "b", "turn:dead").passed("c", "c", "plain-request").f);
    expect(r.denominator.links).toEqual({ linked: 0, missing: 2, unknown: 1 });
  });
  it("the busy path (task request id = the turn's request id) links", () => {
    const w = new World().passed("a", "a", "R2");
    w.f.turns.push({ id: "t2", requestId: "R2", status: "READY", createdAt: at(0), action: null, routedTask: null, routingState: null });
    expect(reconcile(w.f).denominator.links.linked).toBe(1);
  });
});

describe("R2b: E's split map and derived keys link a task back to its turn (C handover 5)", () => {
  it("a split item, a card task and a routed split item link through monitor_dispatch_children or the derived key; an unmapped derived key is missing", () => {
    const card = childRequestId("turn-c", "card", 1);
    const w = new World().passed("a", "a", "dispatch-v1#task#aaa").passed("c", "c", card).passed("f", "f", "follow:turn-f:1")
      .passed("x", "x", "dispatch-v1#task#orphan").passed("old", "old", "follow:turn-old:0");
    w.f.turns.push(turn("turn-a", "client-request-a"), turn("turn-c", "client-c"), turn("turn-f", "client-f"), turn("turn-old", "client-old"));
    w.f.children.push({ parent: "client-request-a", child: "dispatch-v1#task#aaa", protocol: "dispatch-v1" },
      { parent: "follow:turn-f", child: "follow:turn-f:1", protocol: "follow-v1" });
    const r = reconcile(w.f);
    expect(Object.fromEntries(r.rows.map(x => [x.key, x.link]))).toEqual({ a: "linked", c: "linked", f: "linked", x: "missing", old: "linked" });
  });
});

describe("R2c: the delivery snapshot checks what was told, and each item traces back to its turn", () => {
  const snap = (taskId: string, h: number, delivered: string, told: "task" | "goal" = "task") =>
    ({ taskId, revision: 1, attempt: 1, told, changed: delivered !== "aaa", files: [{ path: "result.json", accepted: "aaa", delivered }], at: at(h) });
  it("the file told is the file that passed: S with nothing unchecked; changed after the pass: U; no snapshot: S, identity unchecked", () => {
    const w = new World().passed("a").passed("b").passed("c");
    w.f.snapshots = [snap("a", 3, "aaa"), snap("b", 3, "bbb"), snap("a", 30, "zzz", "goal")];
    const r = reconcile(w.f);
    const rowOf = (k: string) => r.rows.find(x => x.key === k)!;
    expect(rowOf("a")).toMatchObject({ verdict: "S", reasons: [] });
    expect(rowOf("b")).toMatchObject({ verdict: "U", reasons: ["b 验收后产物变了"] });
    expect(rowOf("c")).toMatchObject({ verdict: "S", reasons: ["交付文件身份未核对"] });
    expect(r.outcome.sIdentityUnchecked).toBe(1);
    // A snapshot written after as-of is not known yet.
    expect(reconcile({ ...w.f, asOf: at(2.5) }).rows.find(x => x.key === "b")?.reasons).not.toContain("b 验收后产物变了");
  });
  it("a card task, a split item and a routed split item each name their turn, status, verdict, result and identity", () => {
    const card = childRequestId("turn-c", "card", 1);
    const w = new World().goal("G", 0, "chat:R").passed("a", "G", "dispatch-v1#task#aaa").passed("c", "c", card).passed("f", "f", "follow:turn-f:1")
      .passed("x", "x", "dispatch-v1#task#orphan");
    w.f.turns.push(turn("turn-a", "client-request-a"), turn("turn-c", "client-c"), turn("turn-f", "client-f"));
    w.f.children.push({ parent: "client-request-a", child: "dispatch-v1#task#aaa", protocol: "dispatch-v1" },
      { parent: "follow:turn-f", child: "follow:turn-f:1", protocol: "follow-v1" });
    w.f.snapshots = [snap("c", 3, "aaa")];
    const r = reconcile(w.f);
    const trace = Object.fromEntries(r.rows.flatMap(x => x.trace).map(t => [t.taskId, t]));
    expect(trace.a).toMatchObject({ requestId: "dispatch-v1#task#aaa", turn: "turn-a", link: "linked", status: "DONE", verdict: "PASSED", resultAt: at(3), identity: "unchecked" });
    expect(trace.c).toMatchObject({ requestId: card, turn: "turn-c", link: "linked", identity: "match" });
    expect(trace.f).toMatchObject({ requestId: "follow:turn-f:1", turn: "turn-f", link: "linked" });
    expect(trace.x).toMatchObject({ turn: null, link: "missing" });
    expect(renderReconciliation(r)).toContain("turn-c");
  });
});

describe("R2b: who changed a delivered result comes from E's source rows", () => {
  const delivered = () => {
    const w = new World().passed("a");
    w.f.revisions.push({ taskId: "a", revision: 2, createdAt: at(5) });
    w.move("a", "DONE", "QUEUED", 5, 2, 1).move("a", "QUEUED", "RUNNING", 6, 2, 1).move("a", "RUNNING", "CHECKING", 7, 2, 1).checks("a", ["row_selection"], 2)
      .verdict("a", "PASSED", 7, 1, 2).move("a", "CHECKING", "DONE", 7, 2, 1).result("a", "DONE", 8, 2);
    return w;
  };
  it("the owner's words replacing what moni answered for them is a correction: F", () => {
    const w = delivered();
    w.f.sources.push({ taskId: "a", revision: 1, speaker: "user", role: "requirement", supersedes: [] },
      { taskId: "a", revision: 2, speaker: "user", role: "requirement", supersedes: ["proxy_answer:p1"] });
    const r = reconcile(w.f);
    expect(r.rows[0]).toMatchObject({ verdict: "F", reasons: ["a 交付后被纠正"] });
  });
  it("the owner's words without what they replace, moni's reject and a revision nobody registered stay U (never counted as a mere addition)", () => {
    for (const piece of [{ speaker: "user", role: "requirement", supersedes: [] }, { speaker: "assistant", role: "context", supersedes: [] }, undefined]) {
      const w = delivered();
      if (piece) w.f.sources.push({ taskId: "a", revision: 2, ...piece });
      const r = reconcile(w.f);
      expect(r.rows[0]!.verdict).toBe("U");
      expect(r.rows[0]!.reasons.join()).toMatch(/交付后又改/);
    }
  });
});

describe("R2b: the configuration each attempt really ran comes from the delivery record", () => {
  it("an earlier attempt resent at the default level is a fallback; one recorded without it is a known configuration", () => {
    const f = new World().passed("a").f;
    f.runs = [
      { kind: "task", taskId: "a", revision: 1, attempt: 1, thread: "th", at: at(2), input: 50, output: 50 },
      { kind: "task", taskId: "a", revision: 1, attempt: 2, thread: "th", at: at(3), input: 60, output: 60 },
      { kind: "task", taskId: "a", revision: 1, attempt: 3, thread: "th", at: at(4), input: 80, output: 60 },
    ];
    f.events.push({ taskId: "a", revision: 1, attempt: 3, from: "RUNNING", to: "DONE", at: at(4) });
    const sent = (attempt: number, seq: number, reason: string) => ({ taskId: "a", revision: 1, attempt, seq, reason, carry: "none", receipt: "accepted", at: at(attempt), lessons: [] });
    f.deliveries = [sent(1, 1, "dispatch"), sent(1, 2, "level_fallback"), sent(2, 1, "rework")];
    const u = reconcile(f).usage.tasks;
    expect(u.unknown.fallback).toBe(1);
    // Attempt 3 has no delivery row (made before 089) and is the current one: its native_run flag (false) is read as before.
    expect(u.configUnknown).toBe(0);
  });
});

describe("R2b: 学习 (design 3.3): does the same check item fail again the first time it applies to a new task", () => {
  const CSV = "v1:csv_header", KEEP = "v1:row_selection.keep";
  const world = () => {
    const w = new World();
    const managed = (id: string, h: number, cap = "orders") => { w.passed(id, id, "rq-" + id, h); w.f.capabilities.push({ taskId: id, capability: cap }); };
    const draft = (taskId: string, h: number, items: Record<string, boolean>, attempt = 1) => w.f.firstDrafts.push({ taskId, revision: 1, attempt, at: at(h), items });
    const sent = (taskId: string, h: number, carry: string, receipt: string, lessons: string[]) =>
      w.f.deliveries.push({ taskId, revision: 1, attempt: 1, seq: 1, reason: "dispatch", carry, receipt, at: at(h), lessons: lessons.map(id => ({ id })) });
    // Task old (before the lesson) and A (its source): A's first draft got the CSV header wrong, a lesson L is learned at hour 2.
    managed("old", 0); draft("old", 0.5, { [CSV]: false });
    managed("A", 1); draft("A", 2, { [CSV]: false });
    w.f.lessonHits.push({ recordId: "L", capability: "orders", checkKey: CSV, taskId: "A", at: at(2) });
    // New tasks of the same capability after that.
    managed("B", 3); draft("B", 4, { [CSV]: false }); sent("B", 3, "new", "accepted", ["L"]);           // applies, fails again (a later fix still counts)
    w.f.lessonHits.push({ recordId: "L", capability: "orders", checkKey: CSV, taskId: "B", at: at(4) });
    managed("C", 5); draft("C", 6, { [CSV]: true }); sent("C", 5, "inherited", "accepted", ["L"]);      // applies, clean; delivery only inherited
    managed("D", 7); sent("D", 7, "new", "accepted", ["L"]);                                            // no acceptance yet: 缺测
    managed("E", 8); draft("E", 9, { [KEEP]: true }); sent("E", 8, "new", "accepted", ["L"]);          // cannot check CSV: L went where it does not apply
    managed("F", 10); draft("F", 11, { [CSV]: true }); sent("F", 10, "new", "accepted", []);            // applies, clean, L not carried
    managed("G", 12); draft("G", 13, { [CSV]: true });                                                  // applies, no delivery row (before 089)
    managed("other", 3, "invoices"); draft("other", 4, { [CSV]: false });                                // another capability
    return w;
  };
  it("counts the first applicable draft of each new task, with delivery, missing tests, scope and the excluded source apart", () => {
    const l = reconcile(world().f).learning;
    expect(l.items).toEqual([expect.objectContaining({ capability: "orders", checkKey: CSV, learnedAt: at(2), applicable: 4, recurred: 1,
      delivered: { complete: 1, unclear: 1, notCarried: 1, unknown: 1, ineffective: 1 }, untested: 1, outOfScope: 1, excluded: 1 })]);
    // No 截断 count: a lesson line is sent whole or not at all (lessons.ts fitTemplates), so it could never be non-zero.
    expect(Object.keys(l.items[0]!.delivered)).not.toContain("clipped");
    expect(l.items[0]!.rate.text).toBe("1/4（25%）");
    expect(l.total).toMatchObject({ applicable: 4, recurred: 1 });
  });
  it("as-of hides what was not known yet; no lesson or no applicable task says 证据不足", () => {
    const w = world();
    expect(reconcile({ ...w.f, asOf: at(4.5) }).learning.items[0]).toMatchObject({ applicable: 1, recurred: 1 });
    expect(reconcile({ ...w.f, asOf: at(1.5) }).learning.items).toEqual([]);
    expect(reconcile(empty()).learning.total.rate.text).toBe("证据不足");
    expect(renderReconciliation(reconcile(w.f))).toMatch(/## 学习/);
  });
});

describe("verdicts from rows", () => {
  it("passed on content, result recorded: S once matured", () => {
    const r = reconcile(new World().passed("a").f);
    expect([r.outcome.S, r.outcome.N]).toEqual([1, 1]);
  });
  it("only file checks: U", () => {
    const w = new World().passed("a");
    w.f.criteria = [{ taskId: "a", revision: 1, kinds: ["file_exists", "csv_header"] }];
    expect(reconcile(w.f).outcome.U).toBe(1);
  });
  it("the sub-Bot reported done, no acceptance ever: U with the reason", () => {
    const w = new World().task("a", "a", "rq").move("a", "QUEUED", "RUNNING", 1).move("a", "RUNNING", "DONE", 2).result("a", "DONE", 3);
    w.f.reports.push({ taskId: "a", revision: 1, attempt: 1, status: "done" });
    const r = reconcile(w.f);
    expect(r.outcome.U).toBe(1);
    expect(r.rows[0]!.reasons.join()).toMatch(/子 Bot 自述/);
  });
  it("revised after its result was out: U (reason not recorded), never S", () => {
    const w = new World().passed("a");
    w.f.revisions.push({ taskId: "a", revision: 2, createdAt: at(5) });
    w.move("a", "DONE", "QUEUED", 5, 2, 1).move("a", "QUEUED", "RUNNING", 6, 2, 1).move("a", "RUNNING", "CHECKING", 7, 2, 1).checks("a", ["row_selection"], 2)
      .verdict("a", "PASSED", 7, 1, 2).move("a", "CHECKING", "DONE", 7, 2, 1).result("a", "DONE", 8, 2);
    const r = reconcile(w.f);
    expect(r.outcome.U).toBe(1);
    expect(r.rows[0]!.reasons.join()).toMatch(/交付后又改/);
  });
  it("FAILED in the end: F; still running past the due time: F", () => {
    const w = new World().task("a", "a", "rq").move("a", "QUEUED", "RUNNING", 1).move("a", "RUNNING", "FAILED", 2).result("a", "FAILED", 3);
    w.task("b", "b", "rq-b").move("b", "QUEUED", "RUNNING", 1);
    expect(reconcile(w.f).outcome.F).toBe(2);
  });
  it("facts after as-of are not read (no peeking at later results)", () => {
    const w = new World().task("a", "a", "rq").move("a", "QUEUED", "RUNNING", 1).move("a", "RUNNING", "CHECKING", 2).checks("a", ["row_selection"])
      .verdict("a", "PASSED", 30).move("a", "CHECKING", "DONE", 30).result("a", "DONE", 31);
    w.f.asOf = at(20);
    const r = reconcile({ ...w.f, asOf: at(20) });
    expect(r.rows[0]!.verdict).not.toBe("S");
    expect(r.pipeline.resultRecorded).toBe(0);
  });
});

describe("未触发、拦截、修复、送达 stay separate; 受理 / 送达 / 办妥 are three facts", () => {
  it("counts each step on its own", () => {
    const w = new World().passed("ok").task("none", "none", "rq-none").move("none", "QUEUED", "RUNNING", 1).move("none", "RUNNING", "DONE", 2)
      .result("none", "DONE", 3).task("fix", "fix", "rq-fix").move("fix", "QUEUED", "RUNNING", 1).move("fix", "RUNNING", "CHECKING", 2)
      .checks("fix", ["row_selection"]).verdict("fix", "FAILED", 2, 1).move("fix", "CHECKING", "QUEUED", 2, 1, 1).move("fix", "QUEUED", "RUNNING", 3, 1, 2)
      .move("fix", "RUNNING", "CHECKING", 4, 1, 2).verdict("fix", "PASSED", 4, 2).move("fix", "CHECKING", "DONE", 4, 1, 2).result("fix", "DONE", 5, 1, undefined, 6);
    const p = reconcile(w.f).pipeline;
    expect(p).toMatchObject({ accepted: 3, notTriggered: 1, structureOnly: 0, blocked: 1, repaired: 1, resultRecorded: 3, shown: 2, read: 1, done: 2 });
  });
  it("a result stored but never shown is not 已送达", () => {
    const w = new World().passed("a");
    w.f.results[0]!.shownAt = null;
    expect(reconcile(w.f).pipeline).toMatchObject({ resultRecorded: 1, shown: 0, done: 1 });
  });
});

describe("design 5.5 gaps: count and oldest wait", () => {
  it("finished without a result record", () => {
    const w = new World().task("a", "a", "rq").move("a", "QUEUED", "RUNNING", 1).move("a", "RUNNING", "CHECKING", 2).checks("a", ["row_selection"])
      .verdict("a", "PASSED", 2).move("a", "CHECKING", "DONE", 2);
    const g = reconcile(w.f).gaps.noResult;
    expect(g.count).toBe(1);
    expect(g.oldestWaitMs).toBe(LATER.getTime() - at(2).getTime());
  });
  it("a cancelled single task needs no result record; a running one is not finished", () => {
    const w = new World().task("a", "a", "rq").move("a", "QUEUED", "CANCELLED", 1).task("b", "b", "rq-b").move("b", "QUEUED", "RUNNING", 1);
    expect(reconcile(w.f).gaps.noResult.count).toBe(0);
  });
  it("a two-item goal is linked by its merged reminder", () => {
    const w = new World().goal("G", 0, "chat:R").passed("a", "G", "R:t1").passed("b", "G", "R:t2");
    w.f.results = [{ taskId: null, revision: null, goalId: "G", status: null, createdAt: at(5), shownAt: at(6), readAt: null }];
    const r = reconcile(w.f);
    expect(r.gaps.noResult.count).toBe(0);
    expect(r.outcome.S).toBe(1);
  });
  it("execution ended without an attributable acceptance; one being checked right now is not a gap", () => {
    const w = new World().task("a", "a", "rq").move("a", "QUEUED", "RUNNING", 1).move("a", "RUNNING", "DONE", 2)
      .task("b", "b", "rq-b").move("b", "QUEUED", "RUNNING", 1).move("b", "RUNNING", "CHECKING", 3);
    const g = reconcile(w.f).gaps.noAcceptance;
    expect(g.count).toBe(1);
    expect(g.oldestWaitMs).toBe(LATER.getTime() - at(2).getTime());
  });
  it("an enabled version without a passing trial, or with an earlier miss sample never run on it", () => {
    const f = empty();
    f.versions = [
      { botId: "b1", capability: "dedup", version: 1, status: "ACTIVE", createdAt: at(0), promotedAt: at(1) },
      { botId: "b2", capability: "csv", version: 1, status: "RETIRED", createdAt: at(0), promotedAt: at(2) },
      { botId: "b2", capability: "csv", version: 2, status: "ACTIVE", createdAt: at(10), promotedAt: at(12) },
      { botId: "b3", capability: "csv2", version: 1, status: "CANDIDATE", createdAt: at(0), promotedAt: null },
    ];
    f.samples = [{ id: "s1", capability: "csv", createdAt: at(5) }, { id: "s2", capability: "csv", createdAt: at(13) }];
    f.checkRuns = [
      { botId: "b2", version: 1, kind: "trial", sampleId: null, status: "PASSED" },
      { botId: "b2", version: 2, kind: "trial", sampleId: null, status: "PASSED" },
    ];
    const g = reconcile(f).gaps.noTrial;
    expect(g.items.map(i => i.key).sort()).toEqual(["b1 v1", "b2 v2"]);
    expect(g.oldestWaitMs).toBe(LATER.getTime() - at(1).getTime());
  });
  it("audits the frozen replacement and rollback without ever requiring the original row data to be replayed", () => {
    const f = empty();
    const base = { sampleAt: null, source: null, promptDigest: "p", checksDigest: "c", checkFilesDigest: null,
      inputs: { state: "none" as const }, why: null, coveredBy: null, equivalentOf: null };
    const suite: Suite = { policyVersion: 1, verifierVersion: 1, baseVersion: 1, baseEpoch: 1, specHash: "spec", toolsDigest: "t", overBudget: 0, cases: [
      { ...base, key: "trial", layer: "trial", required: true, replay: "allowed", sampleId: null },
      { ...base, key: "original", layer: "regression", sampleId: "original", required: false, replay: "forbidden", coveredBy: "derived" },
      { ...base, key: "derived", layer: "regression", sampleId: "derived", required: true, replay: "allowed", equivalentOf: "original" },
    ] };
    const required = requiredSamples(suite, requestDigest(suite));
    expect(required).toEqual(["derived"]);
    f.versions = [
      { botId: "b", capability: "pick", version: 1, status: "ACTIVE", createdAt: at(0), promotedAt: at(8), requiredSamples: [] },
      { botId: "b", capability: "pick", version: 2, status: "RETIRED", createdAt: at(3), promotedAt: at(6), requiredSamples: required },
    ];
    f.samples = ["original", "derived", "later"].map((id, i) => ({ id, capability: "pick", createdAt: at(2 + i * 2) }));
    f.checkRuns = [1, 2].map(version => ({ botId: "b", version, kind: "trial", sampleId: null, status: "PASSED" }));
    const missing = () => reconcile(f).gaps.noTrial.items.map(i => i.key);
    expect(missing()).toEqual(["b v2"]);
    f.checkRuns.push({ botId: "b", version: 2, kind: "sample", sampleId: "derived", status: "PASSED" });
    expect(missing()).toEqual([]);
    f.versions[1]!.requiredSamples = requiredSamples(suite, "changed");
    expect(missing()).toEqual(["b v2"]);
    suite.cases.pop();
    expect(requiredSamples(suite, requestDigest(suite))).toBeNull();
  });
  it("no gap at all reports 0 and no wait", () => {
    expect(reconcile(new World().passed("a").f).gaps.noResult).toEqual({ count: 0, oldestWaitMs: null, items: [] });
  });
});

describe("P1-05: nothing leaves the denominator unseen", () => {
  it("each kind of loss is counted on its own", () => {
    const w = new World().passed("ok").task("c", "c", "rq-c").move("c", "QUEUED", "CANCELLED", 1).task("o", "o", "rq-o").move("o", "QUEUED", "RUNNING", 1);
    w.goal("empty", 0, "chat:E");
    w.f.denials.push({ taskId: "ok", at: at(1) });
    w.f.turns.push(
      { id: "f1", requestId: "F1", status: "FAILED", createdAt: at(0), action: null, routedTask: null, routingState: null },
      { id: "f2", requestId: "F2", status: "SUBMIT_UNKNOWN", createdAt: at(0), action: null, routedTask: null, routingState: null },
      { id: "n1", requestId: "N1", status: "READY", createdAt: at(0), action: "new", routedTask: null, routingState: "done" });
    const d = reconcile(w.f).denominator;
    expect(d).toMatchObject({ clientNotAccepted: 2, acceptedNoTask: 2, rejected: 1, cancelled: 1, longOpen: 1 });
  });
  it("a late correction marks the earlier report 已更正", () => {
    const w = new World().passed("a");
    const before = reconcile(w.f);
    w.f.revisions.push({ taskId: "a", revision: 2, createdAt: at(24 * 9) });
    w.move("a", "DONE", "QUEUED", 24 * 9, 2, 1);
    const after = reconcile(w.f, { previous: before.rows });
    expect(after.corrected).toEqual([{ key: "a", was: "S", now: "U", mark: "已更正" }]);
  });
});

describe("usage from runs: tasks and trials apart, planning unknown", () => {
  it("cumulative readings on one thread are differenced; trials are their own column", () => {
    const f = new World().passed("a").f;
    f.runs = [
      { kind: "task", taskId: "a", revision: 1, attempt: 1, thread: "th", at: at(2), input: 50, output: 50 },
      { kind: "task", taskId: "a", revision: 1, attempt: 2, thread: "th", at: at(3), input: 60, output: 60 },
      { kind: "trial", taskId: null, revision: null, attempt: null, thread: "tr", at: at(1), input: 10, output: 0 },
    ];
    f.plans = 2;
    const u = reconcile(f).usage;
    expect(u.tasks.measured.tokens).toBe(120);
    expect(u.trials.measured.tokens).toBe(10);
    expect(u.planningUnmetered).toBe(2);
  });
});

describe("render", () => {
  it("prints 证据不足 for an empty member, and the limits", () => {
    const md = renderReconciliation(reconcile(empty()));
    expect(md).toMatch(/证据不足/);
    expect(md).toMatch(/现有表看不到/);
    expect(md).not.toMatch(/0%）\s*\|\s*已确认/);
    expect(md).toMatch(/没有交办/);
  });
  it("lists every intake with its verdict and grounds", () => {
    const md = renderReconciliation(reconcile(new World().passed("a").task("b", "b", "rq-b").move("b", "QUEUED", "RUNNING", 1).f));
    expect(md).toMatch(/\| a \| .* \| S \|/);
    expect(md).toMatch(/\| b \| .* \| F \| b 逾期 \|/);
  });
});
