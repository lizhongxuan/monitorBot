// 飞轮 8.3 step 3: a read-only reconciliation from what the business tables already hold — acceptance results,
// task status history and result receipts — traced from the intake denominator to every outcome.
// Pure: read.ts SELECTs the rows (Facts); this turns them into verdicts, the check/rework account, the three
// gaps of design 5.5, the denominator losses of P1-05 and usage. Rows dated after asOf are ignored here too, so an
// old report can be rebuilt from what was known then.
import { corrections, DEFAULT_POLICY, ratio, tally, type Intake, type ItemEvidence, type ItemStatus, type Policy, type Row, type Tally, type Verdict } from "./outcome.ts";
import { gateTally, type GateItem, type GateReport } from "./gates.ts";
import { usageTally, type UsageReading, type UsageReport } from "./usage.ts";
import { learningTally, type LearningFacts, type LearningReport } from "./learning.ts";
import { childRequestId } from "../dispatch-keys.ts";

export interface Facts {
  asOf: Date;
  goals: { id: string; requestId: string; createdAt: Date }[];
  /** fallback: the current attempt was re-sent at the default thinking level (monitor_tasks.native_run.fallback). */
  tasks: { id: string; goalId: string; requestId: string; kind: string; createdAt: Date; cancelReason: string | null; fallback: boolean }[];
  /** monitor_task_events, in write order. */
  events: { taskId: string; revision: number; attempt: number; from: string | null; to: string; at: Date }[];
  revisions: { taskId: string; revision: number; createdAt: Date }[];
  /** The check kinds frozen for a revision (monitor_task_acceptance_criteria.checks[].kind). */
  criteria: { taskId: string; revision: number; kinds: string[] }[];
  verdicts: { taskId: string; revision: number; attempt: number; verdict: "PASSED" | "FAILED"; at: Date }[];
  /** RESULT reminders: a task revision's (status from its key) or a goal round's merged one (status null). */
  results: { taskId: string | null; revision: number | null; goalId: string | null; status: "DONE" | "FAILED" | null; createdAt: Date;
    shownAt: Date | null; readAt: Date | null }[];
  turns: { id: string; requestId: string; status: string; createdAt: Date; action: string | null; routedTask: string | null; routingState: string | null }[];
  /** What a sub-Bot said about an attempt (monitor_task_reports). */
  reports: { taskId: string; revision: number; attempt: number; status: string }[];
  runs: { kind: "task" | "trial" | "sample"; taskId: string | null; revision: number | null; attempt: number | null; thread: string | null; at: Date;
    input: number | null; output: number | null }[];
  estimates: { taskId: string; revision: number; attempt: number; tokens: number }[];
  versions: { botId: string; capability: string; version: number; status: string; createdAt: Date; promotedAt: Date | null;
    requiredSamples?: string[] | null | undefined }[];
  samples: { id: string; capability: string; createdAt: Date }[];
  checkRuns: { botId: string; version: number; kind: "trial" | "sample"; sampleId: string | null; status: string }[];
  /** Permission cards the owner denied. */
  denials: { taskId: string; at: Date }[];
  /** Planning exchanges (monitor_task_plans) that ran: they carry no usage reading. */
  plans: number;
  /** E · monitor_task_sources: who said each piece a revision added (without the words). */
  sources: { taskId: string; revision: number; speaker: string; role: string; supersedes: string[] }[];
  /** E · monitor_dispatch_children: the request of the turn a split item came from (follow-v1: "follow:<turn id>"). */
  children: { parent: string; child: string; protocol: string }[];
  /** B · monitor_lesson_hits from committed acceptances: one per failed check item. */
  lessonHits: LearningFacts["lessonHits"];
  /** The capability of each managed task (its sub-Bot's). */
  capabilities: LearningFacts["capabilities"];
  /** Each task's first committed acceptance and what it judged per check item (lessons.ts checkItems; true = clean). */
  firstDrafts: LearningFacts["firstDrafts"];
  /** R2b · monitor_context_deliveries: one per real submission, with the lessons it carried (ids only). */
  deliveries: (LearningFacts["deliveries"][number] & { seq: number; reason: string })[];
  /**
   * R2c · monitor_delivery_snapshots: what a told result found (A, S6): each judged file's sha256 at the passed verdict and when
   * the result was told (a single task's result, or a goal's merged one). The first one of a revision is what the owner got.
   */
  snapshots: { taskId: string; revision: number; attempt: number; told: "task" | "goal"; changed: boolean;
    files: { path: string; accepted: string; delivered: string | null }[]; at: Date }[];
}

/** One item of a hand-over, from its key back to the turn and forward to what the owner got. */
export interface TraceItem {
  taskId: string; requestId: string; turn: string | null; link: Link; status: string; revision: number;
  verdict: "PASSED" | "FAILED" | null; resultAt: Date | null; identity: "match" | "changed" | "unchecked";
}

export interface Gap { count: number; oldestWaitMs: number | null; items: { key: string; since: Date }[] }
export type Link = "linked" | "missing" | "unknown";
export interface Reconciliation {
  asOf: Date;
  policy: Policy;
  outcome: Tally;
  rows: (Row & { acceptedAt: Date; link: Link; trace: TraceItem[] })[];
  corrected: { key: string; was: Verdict; now: Verdict; mark: "已更正" }[];
  gates: GateReport;
  /** 受理回执 / 结果已生成 / 已展示 / 已读 / 办妥 are different facts; verification steps are counted apart. */
  pipeline: { accepted: number; notTriggered: number; structureOnly: number; blocked: number; repaired: number; late: number;
    resultRecorded: number; shown: number; read: number; done: number };
  gaps: { noResult: Gap; noAcceptance: Gap; noTrial: Gap };
  denominator: { serverTasks: number; monitorOnly: number; links: Record<Link, number>; clientNotAccepted: number; acceptedNoTask: number;
    rejected: number; cancelled: number; longOpen: number };
  usage: { tasks: UsageReport; trials: UsageReport; planningUnmetered: number };
  /** Design 3.3 学习: does a learned check item fail again the first time it applies to a new task. */
  learning: LearningReport;
}

// Server-made work is not a hand-over (design 5.1): patrol repairs, triage investigations and their runs.
const SERVER_REQUEST = /^(?:investigate:|fault:)/;
// Checks that look at content. file_exists / csv_header alone are "结构通过，内容未核对"; reply_contains is trial-only.
const CONTENT = new Set(["row_selection", "file_contains", "json_field", "test_report", "exit_code"]);
const SETTLED = new Set(["DONE", "FAILED", "CANCELLED"]);
const UNFINISHED = new Set(["QUEUED", "RUNNING", "PAUSING", "PAUSED", "NEEDS_CONFIRM", "CHECKING"]);
const ENDED_RUN = new Set(["CHECKING", "DONE"]);
const GAP_ITEMS = 20;

const by = <T, K>(rows: readonly T[], key: (r: T) => K) => {
  const m = new Map<K, T[]>();
  for (const r of rows) { const k = key(r); m.set(k, [...(m.get(k) ?? []), r]); }
  return m;
};

function gapOf(items: { key: string; since: Date }[], asOf: Date): Gap {
  const sorted = [...items].sort((a, b) => a.since.getTime() - b.since.getTime());
  return { count: sorted.length, oldestWaitMs: sorted[0] ? asOf.getTime() - sorted[0].since.getTime() : null, items: sorted.slice(0, GAP_ITEMS) };
}

export function reconcile(input: Facts, options: { policy?: Policy; previous?: readonly Row[] } = {}): Reconciliation {
  const policy = options.policy ?? DEFAULT_POLICY;
  const asOf = input.asOf, now = asOf.getTime();
  const seen = (d: Date | null) => !!d && d.getTime() <= now;
  const known = <T>(rows: readonly T[], when: (r: T) => Date) => rows.filter(r => when(r).getTime() <= now);
  const goals = known(input.goals, g => g.createdAt), tasks = known(input.tasks, t => t.createdAt);
  const events = known(input.events, e => e.at), revisions = known(input.revisions, r => r.createdAt);
  const verdicts = known(input.verdicts, v => v.at), results = known(input.results, r => r.createdAt);
  const turns = known(input.turns, t => t.createdAt), runs = known(input.runs, r => r.at), denials = known(input.denials, d => d.at);

  const eventsOf = by(events, e => e.taskId), verdictsOf = by(verdicts, v => v.taskId), revisionsOf = by(revisions, r => r.taskId);
  const ownResults = by(results.filter(r => r.taskId), r => r.taskId!), goalResults = by(results.filter(r => r.goalId), r => r.goalId!);
  const criteria = new Map(input.criteria.map(c => [`${c.taskId}:${c.revision}`, c.kinds]));
  const reportsOf = by(input.reports, r => `${r.taskId}:${r.revision}`);
  const sourcesOf = by(input.sources, s => `${s.taskId}:${s.revision}`);
  const deniedTasks = new Set(denials.map(d => d.taskId));
  const turnRequests = new Set(turns.map(t => t.requestId)), turnIds = new Set(turns.map(t => t.id));
  const server = (t: Facts["tasks"][number]) => t.kind === "triage.run" || SERVER_REQUEST.test(t.requestId);

  // E (P0-13): a split item's key resolves through monitor_dispatch_children to its turn's request (a routed split,
  // follow-v1, to "follow:<turn id>"); a card task's key is derived from its turn id, so it is recomputed per turn.
  const parentOf = new Map(input.children.map(c => [c.child, c]));
  // R2c: the turn itself, not only whether there is one, so every item names where it came from.
  const turnByRequest = new Map(turns.map(t => [t.requestId, t.id]));
  const cardTurns = new Map(turns.map(t => [childRequestId(t.id, "card", 1), t.id]));
  const found = (turn: string | undefined, absent: Link = "missing") => turn ? { link: "linked" as const, turn } : { link: absent, turn: null };
  const origin = (t: Facts["tasks"][number]): { link: Link; turn: string | null } => {
    const child = parentOf.get(t.requestId);
    if (child) {
      const routed = child.protocol === "follow-v1" ? /^follow:(.+)$/.exec(child.parent)?.[1] : undefined;
      return found(routed ? (turnIds.has(routed) ? routed : undefined) : turnByRequest.get(child.parent));
    }
    if (t.requestId.startsWith("dispatch-v1#card#")) return found(cardTurns.get(t.requestId));
    // A derived key with no map row cannot be traced to any turn.
    if (t.requestId.startsWith("dispatch-v1#")) return found(undefined);
    const split = /^(.*):t\d+$/.exec(t.requestId);
    if (split) return found(turnByRequest.get(split[1]!));
    // turn:<id> (an old card key), follow:<id> (a routed task) and follow:<id>:<i> (a routed split before 089).
    const card = /^(?:turn|follow):([^:]+)(?::\d+)?$/.exec(t.requestId);
    if (card) return found(turnIds.has(card[1]!) ? card[1] : undefined);
    return found(turnByRequest.get(t.requestId), "unknown");
  };
  const link = (t: Facts["tasks"][number]): Link => origin(t).link;
  // R2c: the delivery snapshot of a revision is the first told result's (A's S6 check); later ones do not rewrite it.
  const snapshotOf = new Map<string, Facts["snapshots"][number]>();
  for (const s of [...known(input.snapshots, s => s.at)].sort((a, b) => a.at.getTime() - b.at.getTime()))
    if (!snapshotOf.has(`${s.taskId}:${s.revision}`)) snapshotOf.set(`${s.taskId}:${s.revision}`, s);
  const identityOf = (taskId: string, revision: number): ItemEvidence["identity"] => {
    const s = snapshotOf.get(`${taskId}:${revision}`);
    if (!s) return "unchecked";
    return s.changed || s.files.some(f => f.delivered !== f.accepted) ? "changed" : s.files.length ? "match" : "unchecked";
  };

  interface Built { intake: Intake; tasks: Facts["tasks"]; evidence: ItemEvidence[]; gate: GateItem[]; link: Link; trace: TraceItem[] }
  const built: Built[] = [];
  let serverTasks = 0, monitorOnly = 0, acceptedNoTask = 0;
  const pipe = { notTriggered: 0, structureOnly: 0, blocked: 0, repaired: 0, resultRecorded: 0, shown: 0, read: 0 };
  const tasksOf = by(tasks, t => t.goalId);
  for (const goal of goals) {
    const all = tasksOf.get(goal.id) ?? [];
    serverTasks += all.filter(server).length;
    const mine = all.filter(t => !server(t)), items = mine.filter(t => t.kind === "task");
    if (!items.length) {
      if (mine.length) monitorOnly++;
      else if (!all.length) acceptedNoTask++;
      continue;
    }
    const acceptedAt = new Date(Math.min(goal.createdAt.getTime(), ...items.map(t => t.createdAt.getTime())));
    const dueAt = new Date(acceptedAt.getTime() + policy.dueMs);
    const evidence: ItemEvidence[] = [], gate: GateItem[] = [], trace: TraceItem[] = [];
    for (const t of items) {
      const evs = eventsOf.get(t.id) ?? [];
      const last = evs.at(-1);
      const status = (last?.to ?? "QUEUED") as ItemStatus, revision = last?.revision ?? 1;
      const revAt = (revisionsOf.get(t.id) ?? []).find(r => r.revision === revision)?.createdAt ?? t.createdAt;
      const mineV = (verdictsOf.get(t.id) ?? []), here = mineV.filter(v => v.revision === revision).sort((a, b) => a.attempt - b.attempt);
      const kinds = criteria.get(`${t.id}:${revision}`);
      const lastV = here.at(-1);
      const acceptance = lastV && kinds ? { verdict: lastV.verdict, coverage: kinds.some(k => CONTENT.has(k)) ? "content" as const : "structure" as const } : null;
      const rowsNow = [...(ownResults.get(t.id) ?? []).filter(r => r.revision === revision),
        ...(goalResults.get(t.goalId) ?? []).filter(r => r.createdAt.getTime() >= revAt.getTime())];
      const passing = status === "DONE" ? rowsNow.filter(r => r.status !== "FAILED").map(r => r.createdAt.getTime()) : [];
      const deliveredAt = passing.length ? new Date(Math.min(...passing)) : null;
      const earlier = [...(ownResults.get(t.id) ?? []), ...(goalResults.get(t.goalId) ?? [])];
      const reopened = (revisionsOf.get(t.id) ?? []).filter(r => r.revision > 1 && r.revision <= revision &&
        earlier.some(x => x.createdAt.getTime() <= r.createdAt.getTime() && (x.revision === null || x.revision < r.revision)));
      // E (P0-01): only the owner's own words that name what they replace (a corrected proxy answer) make a correction.
      // The owner's other words after a result cannot tell a correction from an addition, so they stay unknown, like
      // moni's reject and a revision nobody registered: never counted as a mere addition (that could inflate S).
      const corrected = reopened.some(r => (sourcesOf.get(`${t.id}:${r.revision}`) ?? []).some(s => s.speaker === "user" && s.supersedes.length > 0));
      const said = (reportsOf.get(`${t.id}:${revision}`) ?? []).sort((a, b) => a.attempt - b.attempt).at(-1)?.status;
      evidence.push({
        taskId: t.id, status, revision, acceptance,
        systemFailure: mineV.some(v => v.verdict === "FAILED") || evs.some(e => e.to === "FAILED" || e.to === "UNKNOWN"),
        result: rowsNow.length > 0, deliveredAt,
        revisedAfterResult: corrected ? "correction" : reopened.length ? "unknown" : "none",
        identity: identityOf(t.id, revision),
        cancel: status === "CANCELLED" ? "unknown" : null,
        deliveredTruth: "unknown",
        selfReport: said === "done" || said === "blocked" || said === "question" ? said : null,
      });
      trace.push({ taskId: t.id, requestId: t.requestId, ...origin(t), status, revision, verdict: lastV?.verdict ?? null, resultAt: deliveredAt,
        identity: evidence.at(-1)!.identity });
      // The check / rework account of the current revision.
      const ended = new Set(evs.filter(e => e.revision === revision && e.from === "RUNNING" && ENDED_RUN.has(e.to)).map(e => e.attempt));
      const first = here[0];
      const later = [...new Set([...here.map(v => v.attempt), ...ended])].filter(a => first ? a > first.attempt : false).sort((a, b) => a - b);
      gate.push({
        key: t.id,
        draft: first ? { truth: "unknown", verdict: first.verdict } : ended.size ? { truth: "unknown", verdict: null } : null,
        reworks: later.map(a => ({ outcome: here.find(v => v.attempt === a)?.verdict ?? "unverified", truth: "unknown", newErrors: null })),
        delivered: deliveredAt ? "unknown" : null,
        inTime: deliveredAt ? deliveredAt.getTime() <= dueAt.getTime() : null,
      });
      const ran = ended.size > 0 || status === "DONE";
      if (ran && !kinds) pipe.notTriggered++;
      if (kinds && !kinds.some(k => CONTENT.has(k))) pipe.structureOnly++;
      const failAt = here.findIndex(v => v.verdict === "FAILED");
      if (failAt >= 0) pipe.blocked++;
      if (failAt >= 0 && here.slice(failAt + 1).some(v => v.verdict === "PASSED")) pipe.repaired++;
      if (rowsNow.length) pipe.resultRecorded++;
      if (rowsNow.some(r => seen(r.shownAt) || seen(r.readAt))) pipe.shown++;
      if (rowsNow.some(r => seen(r.readAt))) pipe.read++;
    }
    const links = items.map(link);
    built.push({ intake: { key: goal.id, acceptedAt, dueAt, items: evidence, takeover: null, repeatedAsks: 0, exclusion: null }, tasks: items, evidence, gate,
      link: links.includes("missing") ? "missing" : links.every(l => l === "linked") ? "linked" : "unknown", trace });
  }

  const { rows, tally: outcome } = tally(built.map(b => b.intake), asOf, policy);
  const rowOf = new Map(rows.map(r => [r.key, r]));

  // Gap 1: every item settled, a non-cancelled one without a result record.
  const noResult = built.flatMap(b => b.evidence.every(e => SETTLED.has(e.status)) && b.evidence.some(e => e.status !== "CANCELLED" && !e.result)
    ? [{ key: b.intake.key, since: new Date(Math.max(...b.tasks.map(t => (eventsOf.get(t.id) ?? []).at(-1)?.at.getTime() ?? t.createdAt.getTime()))) }] : []);
  // Gap 2: an attempt finished running (to CHECKING or DONE) and no verdict names it; the one being checked now is not a gap.
  const verdictKeys = new Set(verdicts.map(v => `${v.taskId} r${v.revision} a${v.attempt}`));
  const noAcceptance = tasks.filter(t => !server(t)).flatMap(t => {
    const evs = eventsOf.get(t.id) ?? [], last = evs.at(-1);
    return evs.filter(e => e.from === "RUNNING" && ENDED_RUN.has(e.to)).flatMap(e => {
      const key = `${t.id} r${e.revision} a${e.attempt}`;
      const checking = last?.to === "CHECKING" && last.revision === e.revision && last.attempt === e.attempt;
      return verdictKeys.has(key) || checking ? [] : [{ key, since: e.at }];
    });
  });
  // Gap 3 follows the immutable suite, including its substitutes. A rollback updates
  // promoted_at but cannot add later samples to a version's original obligations.
  const passedRuns = new Set(input.checkRuns.filter(r => r.status === "PASSED").map(r => `${r.botId}:${r.version}:${r.kind}:${r.sampleId ?? ""}`));
  const noTrial = input.versions.flatMap(v => {
    const enabledAt = v.promotedAt ?? (v.status === "ACTIVE" || v.status === "RETIRED" ? v.createdAt : null);
    if (!enabledAt || enabledAt.getTime() > now) return [];
    const trial = passedRuns.has(`${v.botId}:${v.version}:trial:`);
    const due = v.requiredSamples === undefined
      ? input.samples.filter(s => s.capability === v.capability && s.createdAt < enabledAt).map(s => s.id)
      : v.requiredSamples;
    const complete = trial && due?.every(id => passedRuns.has(`${v.botId}:${v.version}:sample:${id}`));
    return complete ? [] : [{ key: `${v.botId} v${v.version}`, since: enabledAt }];
  });

  const currentOf = new Map(tasks.map(t => { const l = (eventsOf.get(t.id) ?? []).at(-1); return [t.id, `${l?.revision ?? 1}:${l?.attempt ?? 0}`]; }));
  const fallbackOf = new Map(tasks.map(t => [t.id, t.fallback]));
  // R2b (P1-03): an attempt with delivery rows says itself whether it was resent at the default thinking level.
  const sentOf = by(known(input.deliveries, d => d.at), d => `${d.taskId}:${d.revision}:${d.attempt}`);
  const reading = (r: Facts["runs"][number], i: number): UsageReading => {
    const key = r.taskId ? `${r.taskId}:${r.revision}:${r.attempt}` : `${r.kind}:${i}`;
    const sent = r.taskId ? sentOf.get(key) : undefined;
    return { key, thread: r.thread, at: r.at, input: r.input, output: r.output,
      // Without delivery rows (attempts before 089) only the current attempt keeps native_run.fallback.
      fallback: sent ? sent.some(d => d.reason === "level_fallback")
        : r.taskId && currentOf.get(r.taskId) === `${r.revision}:${r.attempt}` ? fallbackOf.get(r.taskId) ?? null : null };
  };
  const estimates = input.estimates.map(e => ({ key: `${e.taskId}:${e.revision}:${e.attempt}`, tokens: e.tokens }));

  return {
    asOf, policy, outcome,
    rows: built.map(b => ({ ...rowOf.get(b.intake.key)!, acceptedAt: b.intake.acceptedAt, link: b.link, trace: b.trace })),
    corrected: options.previous ? corrections(options.previous, rows) : [],
    gates: gateTally(built.flatMap(b => b.gate)),
    pipeline: { accepted: built.length, ...pipe, late: rows.filter(r => r.verdict === "F" && r.reasons.some(x => x.endsWith("逾期"))).length,
      done: outcome.S },
    gaps: { noResult: gapOf(noResult, asOf), noAcceptance: gapOf(noAcceptance, asOf), noTrial: gapOf(noTrial, asOf) },
    denominator: {
      serverTasks, monitorOnly,
      links: { linked: built.filter(b => b.link === "linked").length, missing: built.filter(b => b.link === "missing").length,
        unknown: built.filter(b => b.link === "unknown").length },
      clientNotAccepted: turns.filter(t => t.status === "FAILED" || t.status === "SUBMIT_UNKNOWN").length,
      acceptedNoTask: acceptedNoTask + turns.filter(t => t.routingState === "done" && t.action === "new" && !t.routedTask).length,
      rejected: built.filter(b => b.tasks.some(t => deniedTasks.has(t.id))).length,
      cancelled: built.filter(b => b.evidence.some(e => e.status === "CANCELLED")).length,
      longOpen: built.filter(b => now > b.intake.dueAt.getTime() && b.evidence.some(e => UNFINISHED.has(e.status))).length,
    },
    usage: {
      tasks: usageTally(runs.filter(r => r.kind === "task").map(reading), estimates),
      trials: usageTally(runs.filter(r => r.kind !== "task").map(reading), []),
      planningUnmetered: input.plans,
    },
    learning: learningTally({ asOf, tasks, lessonHits: input.lessonHits, capabilities: input.capabilities, firstDrafts: input.firstDrafts,
      deliveries: input.deliveries }),
  };
}

/** What the current tables cannot show; printed under every report. */
export const LIMITS = [
  "修订原因只认来源登记：交付后主人的话写明替代了哪一句（改正代答）记纠正（F）；主人别的改口分不清是纠正还是新增，和 moni 打回、没登记的一版一样记 U。",
  "本人接手（handled_by=owner）和重复打扰没有结构化记录：不能据此判 F，S 也没扣这两项。",
  "交付快照（091）只在告知结果时写：之前告知的结果、没有带摘要的验收（只查结构），S 的交付文件身份记未核对，单列件数。",
  "取消原因是自由文本：取消一律记 U；现有表没有可判 X 的依据。",
  "任务没有登记交付期限：统一按预登记值（受理后 1 天，再观察 7 天）。",
  "规划调用没有用量读数；监控调用表（035）不分成员，不进成员对账。",
  "有送达记录（089）的尝试按记录判思考强度回退；更早没有记录的尝试只有当前那次保留回退标记，其余配置记「未知」。",
  "学习只看服务端验收记下的检查项（monitor_lesson_hits）；moni 自己写的教训不进分母。",
  "学习没有「截断」一列：简报里的教训整行放得下才发，放不下就不发（算「没带上」），所以不会有截断送达。",
  "结果已读不等于业务采纳；客户端没送到服务端的请求现有表看不到。",
];

const days = (ms: number | null) => ms === null ? "—" : `${(ms / 86_400_000).toFixed(1)} 天`;

export function renderReconciliation(r: Reconciliation): string {
  const o = r.outcome, g = r.gates, p = r.pipeline, d = r.denominator;
  const usageRow = (name: string, u: UsageReport) =>
    `| ${name} | ${u.measured.tokens}（${u.measured.readings} 次读数，${u.measured.threads} 个线程） | ${u.estimated.tokens}（${u.estimated.attempts} 次尝试） | ` +
    `${u.unknown.readings}（无读数 ${u.unknown.noReading}，无线程 ${u.unknown.noThread}，0/0 ${u.unknown.noRow}，跨日 ${u.unknown.crossDay}，` +
    `回退 ${u.unknown.fallback}，倒退 ${u.unknown.nonMonotonic}） | ${u.configUnknown} |`;
  const gapRow = (name: string, x: Gap) => `| ${name} | ${x.count} | ${days(x.oldestWaitMs)} |`;
  const lines = [
    `# 只读对账（截至 ${r.asOf.toISOString()}）`,
    "",
    `受理后 ${days(r.policy.dueMs)}到期，再观察 ${days(r.policy.observeMs)}。只数已成熟的交办。`,
    "",
    "## 结果",
    "",
    "| 成熟 | S | F | U | X | N | 已确认 S/N | 覆盖 (S+F)/N | 上限 (S+U)/N | 未到期（其中已知 F） |",
    "|---:|---:|---:|---:|---:|---:|---|---|---|---|",
    `| ${o.matured} | ${o.S} | ${o.F} | ${o.U} | ${o.X} | ${o.N} | ${o.confirmed.text} | ${o.coverage.text} | ${o.upper.text} | ${o.pending}（${o.pendingKnownF}） |`,
    "",
    `S 中交付文件身份未核对：${o.sIdentityUnchecked} 件。` + (r.corrected.length ? ` 上次报告已更正：${r.corrected.map(c => `${c.key} ${c.was}→${c.now}`).join("，")}。` : ""),
    "",
    "## 三种事实和各步",
    "",
    "| 受理 | 验收未触发 | 只查结构 | 拦截 | 返工后通过 | 逾期 | 结果已生成 | 已展示 | 已读 | 办妥 (S) |",
    "|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
    `| ${p.accepted} | ${p.notTriggered} | ${p.structureOnly} | ${p.blocked} | ${p.repaired} | ${p.late} | ${p.resultRecorded} | ${p.shown} | ${p.read} | ${p.done} |`,
    "",
    "## 校验和返工",
    "",
    "| 项 | 值 |",
    "|---|---|",
    `| 首稿复发 | ${g.firstDraftRecurrence.text} |`,
    `| 未生成首稿 / 漏验 / 不可判定 | ${g.drafts.missing} / ${g.drafts.unchecked} / ${g.drafts.undecidable} |`,
    `| 拦截数 | ${g.blocked} |`,
    `| 错稿被拦 | ${g.wrongCaught.text} |`,
    `| 正确稿被误拦 | ${g.correctBlocked.text} |`,
    `| 漏检 | ${g.missed.text} |`,
    `| 返工修好并按时交付 | ${g.reworkFixed.text} |`,
    `| 首次返工修好 | ${g.firstReworkFixed.text} |`,
    `| 返工后通过同一检查器（不是独立依据） | ${g.passedAfterRework} |`,
    `| 返工调用 / 超时 / 返工件数 | ${g.rework.calls} / ${g.rework.timeouts} / ${g.rework.items} |`,
    `| 返工引入新错（中途 / 交付时） | ${g.newErrors.text} / ${g.newErrorsAtDelivery.text} |`,
    `| 正确初稿变坏 | ${g.correctToBad.text} |`,
    `| 正确交付 / 错误交付 / 未交付 / 交付对错未知 | ${g.correctDelivered.text} / ${g.wrongDelivered.text} / ${g.undelivered.text} / ${g.unknownDelivered.text} |`,
    "",
    "## 三类缺口",
    "",
    "| 缺口 | 件数 | 最老等待 |",
    "|---|---:|---:|",
    gapRow("受理了却没有结果关联", r.gaps.noResult),
    gapRow("执行结束却没有可归属的验收", r.gaps.noAcceptance),
    gapRow("变更已启用却没有完整试验依据", r.gaps.noTrial),
    "",
    "## 分母去向",
    "",
    "| 服务端自建（不算交办） | 只有监控 | 回合关联 已核实 / 缺失 / 未知 | 已发起未受理 | 受理未建任务 | 被本人拒绝授权 | 有取消 | 逾期未结束 |",
    "|---:|---:|---|---:|---:|---:|---:|---:|",
    `| ${d.serverTasks} | ${d.monitorOnly} | ${d.links.linked} / ${d.links.missing} / ${d.links.unknown} | ${d.clientNotAccepted} | ${d.acceptedNoTask} | ` +
      `${d.rejected} | ${d.cancelled} | ${d.longOpen} |`,
    "",
    "## 用量（token）",
    "",
    "| 范围 | 实测 | 估算 | 未知 | 实测但配置未知 |",
    "|---|---|---|---|---:|",
    usageRow("任务执行与返工", r.usage.tasks),
    usageRow("试跑与回归样本（共享）", r.usage.trials),
    `| 规划 | — | — | ${r.usage.planningUnmetered} 次无读数 | — |`,
    "",
    "## 学习",
    "",
    `首次适用时再犯：${r.learning.total.rate.text}（同一检查项学到以后，每件能查这一项的新任务看它第一次验收；后来修好仍算再犯）。`,
    "",
    ...(r.learning.items.length ? [
      "| 能力 | 检查项 | 学到于 | 能查这一项的新任务 | 首次再犯 | 完整送达 | 继承或送达不明 | 没带上 | 无送达记录 | 缺测 | 用错范围 | 原任务排除 |",
      "|---|---|---|---:|---|---:|---:|---:|---:|---:|---:|---:|",
      ...r.learning.items.map(i => `| ${i.capability} | ${i.checkKey} | ${i.learnedAt.toISOString()} | ${i.applicable} | ${i.rate.text} | ${i.delivered.complete} | ` +
        `${i.delivered.unclear} | ${i.delivered.notCarried} | ${i.delivered.unknown} | ${i.untested} | ${i.outOfScope} | ${i.excluded} |`),
    ] : ["还没有学到的检查项。"]),
    "",
    "## 逐件",
    "",
    ...(r.rows.length ? [
      "| 交办 | 受理 | 回合关联 | 成熟 | 判定 | 依据 |",
      "|---|---|---|---|---|---|",
      ...r.rows.slice(0, ROWS_SHOWN).map(x => `| ${x.key} | ${x.acceptedAt.toISOString()} | ${x.link} | ${x.matured ? "是" : "否"} | ${x.verdict} | ` +
        `${x.reasons.join("；").replaceAll("|", "/") || "—"} |`),
      ...(r.rows.length > ROWS_SHOWN ? ["", `另有 ${r.rows.length - ROWS_SHOWN} 件见同名 .json 的 rows。`] : []),
    ] : ["没有交办。"]),
    "",
    "## 追溯（请求键 → 回合 → 结果）",
    "",
    ...(r.rows.length ? [
      "| 交办 | 任务 | 请求键 | 回合 | 状态 | 最后验收 | 结果告知 | 交付身份 |",
      "|---|---|---|---|---|---|---|---|",
      ...r.rows.slice(0, ROWS_SHOWN).flatMap(x => x.trace.map(t => `| ${x.key} | ${t.taskId} r${t.revision} | ${t.requestId.replaceAll("|", "/")} | ` +
        `${t.turn ?? "—（" + t.link + "）"} | ${t.status} | ${t.verdict ?? "—"} | ${t.resultAt?.toISOString() ?? "—"} | ${IDENTITY[t.identity]} |`)),
    ] : ["没有交办。"]),
    "",
    "## 现有表看不到的",
    "",
    ...LIMITS.map(x => "- " + x),
    "",
  ];
  return lines.join("\n");
}
const ROWS_SHOWN = 300;
const IDENTITY: Record<TraceItem["identity"], string> = { match: "与验收时相同", changed: "验收后被改过", unchecked: "未核对" };

export { ratio };
