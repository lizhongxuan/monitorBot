// S1-S9 on the real chain. Every user turn is typed into the main session's real input.
import assert from "node:assert/strict";
import { readFile, writeFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { until, sha } from "./stack.mjs";
import { expectedRows, table, compare } from "./expected.mjs";
import { selectionForTask } from "../../../server/monitor/managed-bots/selection-input.ts";

const TERMINAL = ["DONE", "FAILED", "NEEDS_CONFIRM", "CANCELLED", "PAUSED", "UNKNOWN"];
const TOLD = ["DONE", "FAILED"];

export async function say(ctx, text) {
  const t0 = new Date(Date.now() - 1000);
  const field = ctx.page.getByLabel(/给 .+ 发消息/);
  // r19c: a scenario that ended on the task page left the main session's field hidden for the next one.
  if (!await field.isVisible()) { await ctx.page.goto(ctx.url + "/#chat/main"); await field.waitFor({ timeout: 30_000 }); }
  await field.fill(text);
  // The send button, as a user clicks it (Enter right after a programmatic fill is not always taken).
  await ctx.page.getByRole("button", { name: "发送", exact: true }).click();
  // r14b: the same words sent twice within a second matched the first turn again; a turn is returned once only.
  const seen = ctx.seenTurns ??= new Set();
  const turn = await until("turn recorded: " + text.slice(0, 20), async () => (await ctx.sql(`SELECT id,chat_id,request_id,status,answer,created_at
    FROM monitor_chat_turns WHERE message=$1 AND created_at >= $2 AND NOT (id::text = ANY($3)) ORDER BY created_at LIMIT 1`, [text, t0, [...seen]]))[0], { timeout: 30_000 });
  seen.add(turn.id);
  await ctx.log("said", JSON.stringify(text.slice(0, 40)), "turn", turn.id, turn.status);
  return { ...turn, t0 };
}

/** Probes Pa2/Pb: the route the planner took for a turn, once decided (the planner's own words are in planner.jsonl). */
export async function routed(ctx, turn) {
  const r = await until("routing of " + turn.id, async () => (await ctx.sql(`SELECT routing->>'action' AS action,routing->>'taskId' AS "taskId",
    status,left(coalesce(answer,''),160) AS answer FROM monitor_chat_turns WHERE id=$1 AND (routing->>'state'='done' OR status='FAILED')`, [turn.id]))[0], { timeout: 240_000, every: 500 });
  await ctx.log("routed", turn.id, r.action, r.status);
  return r;
}
// FLYA_ROUTE_ONLY=1: Pa2 and Pb stop once the route of the turn they probe is known.
const ROUTE_ONLY = process.env.FLYA_ROUTE_ONLY === "1";

/** The tasks a turn made (direct split or the main Bot's task_dispatch), oldest first. */
export async function tasksAfter(ctx, turn, n = 1, timeout = 240_000) {
  return until(`${n} task(s) after turn ${turn.id}`, async () => {
    const rows = await ctx.sql(`SELECT id,receipt,title,request_id,goal_id,created_at FROM monitor_tasks WHERE parent_chat_id=$1 AND created_at >= $2
      ORDER BY created_at,id`, [turn.chat_id, turn.t0]);
    return rows.length >= n && rows;
  }, { timeout, every: 1000 });
}

export async function settle(ctx, taskId, { timeout = 15 * 60_000, want = TERMINAL, onStatus } = {}) {
  let last;
  return until("task " + taskId + " settles", async () => {
    const [t] = await ctx.sql(`SELECT id,receipt,title,revision,status,acceptance,attempt,summary,workspace_path FROM monitor_tasks WHERE id=$1`, [taskId]);
    const key = `${t.status}/${t.acceptance}/r${t.revision}a${t.attempt}`;
    if (key !== last) { last = key; await ctx.log("task", t.receipt, key, (t.summary ?? "").slice(0, 80)); await onStatus?.(t); }
    return want.includes(t.status) && t;
  }, { timeout, every: 1500 });
}

/** Everything the evidence chain needs for one task, straight from the tables. */
export async function chain(ctx, taskId) {
  const [task] = await ctx.sql(`SELECT id,receipt,title,revision,status,acceptance,attempt,thread_id,managed_bot_id,managed_version,goal_id,request_id,
    workspace_path,summary,native_run->>'sendId' AS send_id FROM monitor_tasks WHERE id=$1`, [taskId]);
  const plans = await ctx.sql(`SELECT id,task_revision AS rev,purpose,round,seq,status,send_id,thread_id,output FROM monitor_task_plans WHERE task_id=$1
    ORDER BY task_revision,purpose,round,seq`, [taskId]);
  const results = await ctx.sql(`SELECT id,task_revision AS rev,attempt,verdict,checks,checked_at FROM monitor_task_acceptance_results WHERE task_id=$1
    ORDER BY task_revision,attempt`, [taskId]);
  const runs = await ctx.sql(`SELECT send_id,thread_id,task_revision AS rev,attempt,status,rework FROM monitor_managed_bot_runs WHERE task_id=$1 ORDER BY started_at`, [taskId]);
  const reminders = await ctx.sql(`SELECT id,kind,dedupe_key,title,body,created_at FROM monitor_reminders WHERE task_id=$1 OR ($2::uuid IS NOT NULL AND goal_id=$2)
    ORDER BY created_at`, [taskId, task.goal_id]);
  const audit = await ctx.sql(`SELECT action,outcome,details,occurred_at FROM audit_log WHERE object_id=$1 OR (action LIKE 'managed_bot.%' AND details->>'taskId'=$1)
    ORDER BY occurred_at`, [taskId]);
  const steps = await ctx.sql(`SELECT task_revision AS rev,attempt,jsonb_array_length(steps) AS n FROM monitor_task_attempt_steps WHERE task_id=$1`, [taskId]);
  const versions = await ctx.sql(`SELECT action,details FROM audit_log WHERE action LIKE 'managed_bot.version.%' ORDER BY occurred_at`);
  const rowSelection = plans.some(p => p.purpose === "assign" && JSON.stringify(p.output?.value?.plan?.checks ?? []).includes('"kind":"row_selection"'));
  return { task, plans, results, runs, reminders, audit, steps, versions, rowSelection };
}

async function fileSha(path) { try { const b = await readFile(path); return { sha256: sha(b), text: b.toString(), mtime: (await stat(path)).mtimeMs }; } catch { return null; } }

/** The result card for this task (or goal) in the main session, screenshotted. Found by its own link, never by title. */
async function resultShot(ctx, idOrTitle, name, { goal = false, wait = true, path = "result.json" } = {}) {
  const page = ctx.page;
  if (wait) await until("result reminder in the table", async () => (await ctx.sql(goal ? `SELECT 1 FROM monitor_reminders WHERE goal_id=$1`
    : `SELECT 1 FROM monitor_reminders WHERE task_id=$1 AND kind='RESULT'`, [idOrTitle])).length, { timeout: 60_000 }).catch(() => undefined);
  await page.goto(ctx.url + "/#chat/main");
  // File deliveries live in the transcript now. A changed file still has a separate decision card.
  const [delivery] = goal ? [] : await ctx.sql(`SELECT v.result_id FROM monitor_task_revisions v JOIN monitor_tasks t
    ON t.id=v.task_id AND t.revision=v.revision WHERE t.id=$1`, [idOrTitle]);
  const persistent = delivery?.result_id ? ctx.page.locator(`[data-delivery="${delivery.result_id}"]`) : null;
  const reminder = goal ? page.locator(".mb-reminder.is-result.mb-goal-result")
    : page.locator(`.mb-reminder.is-result:has(a[href="#tasks/t/${idOrTitle}"])`);
  const card = (persistent ? persistent.or(reminder) : reminder).last();
  if (wait) await card.waitFor({ timeout: 35_000 });
  if (await card.count()) await card.scrollIntoViewIfNeeded();
  let received;
  if (persistent && await persistent.count()) {
    const index = (await persistent.locator(".chat-file").allTextContents()).findIndex(l => l.includes(path));
    if (index >= 0) {
      const response = await page.request.get(ctx.url + "/api/monitor/deliveries/" + delivery.result_id + "/files/" + index);
      received = { status: response.status(), sha256: response.ok() ? sha(await response.body()) : null };
    }
  }
  const file = join(ctx.out, "shots", name + ".png");
  await page.screenshot({ path: file });
  return { file, received, text: await card.count() ? await card.innerText() : "" };
}

function row(c, extra) {
  const checks = c.results.map(r => ({ id: r.id, rev: r.rev, attempt: r.attempt, verdict: r.verdict,
    checks: r.checks.map(k => `${k.ok ? "✓" : "✗"}${k.name}${k.sha256 ? "#" + k.sha256.slice(0, 12) : ""}${k.ok ? "" : "：" + String(k.detail ?? "").slice(0, 80)}`) }));
  return { taskId: c.task.id, receipt: c.task.receipt, revision: c.task.revision, status: c.task.status, acceptance: c.task.acceptance,
    rowSelection: c.rowSelection, sends: c.runs.map(r => ({ send: r.send_id, thread: r.thread_id, rev: r.rev, attempt: r.attempt, status: r.status })),
    plans: c.plans.map(p => `${p.purpose}#r${p.rev}.${p.round}.${p.seq}:${p.status}`), acceptance_results: checks,
    reminders: c.reminders.map(r => ({ id: r.id, kind: r.kind, key: r.dedupe_key, title: r.title })),
    driveVersion: c.audit.some(a => a.action === "managed_bot.designed") || c.versions.length > 0,
    versionAudit: c.versions.map(v => v.action), ...extra };
}

// ----- data -----
const POLICY = "按客户分组，按更新时间取最新，时间相同时取序号最小，缺失单行核对。输出行标到 result.json。";
// Verify the actual frozen contract. A prior task title in the conversation can mention a different rule.
// The independent oracle in expected.mjs still checks every row of the delivered file.
async function assertSelection(ctx, taskId, policy, rows) {
  const [{checks}] = await ctx.sql("SELECT checks FROM monitor_task_acceptance_criteria WHERE task_id=$1 AND task_revision=1", [taskId]);
  const expected = selectionForTask([policy, ...rows].join("\n"));
  assert(expected?.rows?.length);
  assert.deepEqual(checks.filter(c=>c.kind==="row_selection"), [expected]);
}
const RULE = { keys: ["客户"], field: "更新时间", latest: true, highSeq: false, whole: false };
const S1_TABLE = [
  "客户|行标|序号|下单时间|更新时间",
  "甲|X1|12|2026-12-02T11:00Z|2026-12-03T02:00Z",
  "甲|X2|9||2026-12-03T10:00+08:00",
  "乙|X3|8|2026-12-01T10:00Z|",
  "乙|X4|3|2026-12-01T09:00Z|2026-12-02T09:00+08:00",
  "丙|X5|5|2026-12-05T10:00Z|2026-12-06T10:00Z",
  "丙|X6|4|2026-12-06T10:00Z|2026-12-06T18:00+08:00",
];

async function handOver(ctx, name, text, rule, rows, opts = {}) {
  const turn = opts.turn ?? await say(ctx, text);
  const [t] = await tasksAfter(ctx, turn);
  const done = await settle(ctx, t.id, opts);
  const shot = await resultShot(ctx, t.id, name, { wait: TOLD.includes(done.status) });
  const c = await chain(ctx, t.id);
  const expected = opts.expected ?? expectedRows(rule, rows);
  const live = c.task.workspace_path ? await fileSha(join(c.task.workspace_path, "result.json")) : null;
  const passed = c.results.filter(r => r.verdict === "PASSED").at(-1);
  const accSha = passed?.checks.find(k => k.path === "result.json" && k.sha256)?.sha256 ?? null;
  const [answer] = await ctx.sql(`SELECT id,answer FROM monitor_chat_turns WHERE id=$1`, [turn.id]);
  return { turn, task: done, c, expected, live, accSha, shot, answer,
    row: row(c, { turnId: turn.id, reply: (answer?.answer ?? "").slice(0, 160), expected, actualDiff: live ? compare(live.text, expected) : ["no result.json"],
      sha_at_acceptance: accSha, sha_at_delivery: live?.sha256 ?? null, received: shot.received, mainMessage: shot.text.slice(0, 200), screenshot: shot.file, injected: !!opts.injected }) };
}

const ORDER_RULE = { ...RULE, field: "下单时间" };
const handText = (policy = POLICY, rows = S1_TABLE) => "交办：" + policy + "\n" + rows.join("\n");
// A wrong but well-formed answer (the classic tie mistake: X1 instead of X2), for injections.
const WRONG = JSON.stringify({ keep: ["X1", "X4", "X6"], review: ["X3"], ask: false });

/**
 * Injection ("注入"): the moment an attempt's sub-Bot is done (the task turns CHECKING, before task.check reads the
 * folder), its result.json is replaced once by `text`, for each attempt `when(attempt)` allows. (r06a: replacing every
 * write while the sub-Bot still worked made it fight back for 50 tool calls.) Each entry of the log says whether the
 * verdict then read the injected bytes, so an injection that lost the race is visible.
 */
function sabotage(ctx, taskId, text, when, stopWhen) {
  const log = [], done = new Set();
  let on = true;
  // r15a: with fewer plan checks the CHECKING window got shorter than a poll, and S3's injection never landed. Now the
  // attempt's thread is frozen in MonitorBot's view (stack.mjs view proxy) once its send is recorded; when the run has
  // finished upstream the file is replaced and the view released, so the check always reads the injected bytes and
  // the sub-Bot, already done, never sees them.
  const loop = (async () => {
    while (on) {
      try {
        const [t] = await ctx.sql(`SELECT status,attempt,revision,workspace_path,thread_id,native_run->>'request' AS request,
          (native_run->>'since')::bigint AS since FROM monitor_tasks WHERE id=$1`, [taskId]);
        if (await stopWhen(t)) break;
        // One injection per send (the run's own request message), counted from the moment of that send.
        const key = t.request;
        if (t.status === "RUNNING" && t.workspace_path && t.thread_id && t.request && t.since && !done.has(key) && when(t.attempt)) {
          // r16b: freezing from `since` also hid the send itself, and MonitorBot (rightly) said the dispatch was not
          // found. The view is frozen right after the send's own line, so the send stays visible and the run does not.
          const r = await fetch(`${ctx.omb.origin}/api/threads/${t.thread_id}/messages?limit=100`, { headers: { Origin: ctx.omb.origin } });
          const sent = (r.ok ? (await r.json()).messages ?? [] : []).find(l => l.id === t.request);
          if (!sent) { await new Promise(res => setTimeout(res, 100)); continue; }
          done.add(key);
          const freeze = ctx.freeze = { thread: t.thread_id, at: sent.at };
          try {
            const finished = await until("attempt finished upstream", async () => {
              const r = await fetch(`${ctx.omb.origin}/api/threads/${t.thread_id}/messages?limit=100`, { headers: { Origin: ctx.omb.origin } });
              return (r.ok ? (await r.json()).messages ?? [] : []).find(l => l.role === "bot" && l.kind === "text" && l.turnTerminal && l.at > freeze.at);
            }, { timeout: 10 * 60_000, every: 300 });
            const [still] = await ctx.sql(`SELECT status FROM monitor_tasks WHERE id=$1`, [taskId]);
            if (still.status !== "RUNNING") { log.push({ revision: t.revision, attempt: t.attempt, missed: still.status }); continue; }
            const file = join(t.workspace_path, "result.json");
            const before = await readFile(file).catch(() => null);
            await writeFile(file, text);
            log.push({ at: new Date().toISOString(), revision: t.revision, attempt: t.attempt, finishedUpstreamAt: new Date(finished.at).toISOString(),
              replaced: before ? sha(before) : null, injected: sha(text) });
          } finally { ctx.freeze = undefined; }
        }
      } catch { /* keep going */ }
      await new Promise(r => setTimeout(r, 100));
    }
  })();
  return { log, stop: async () => {
    on = false; await loop;
    // Did each verdict judge the injected bytes?
    for (const l of log) {
      const [r] = await ctx.sql(`SELECT verdict,checks FROM monitor_task_acceptance_results WHERE task_id=$1 AND task_revision=$2 AND attempt=$3`, [taskId, l.revision, l.attempt]);
      l.verdict = r?.verdict ?? null;
      l.judgedInjected = !!r?.checks?.some(c => c.path === "result.json" && c.sha256 === l.injected);
    }
  } };
}
/** The task page's own 修改, then the change typed into the main session's composer and submitted, as the owner does it. */
const taskControls = ctx => ctx.page.locator(".task-card");
const capabilityOf = async (ctx, taskId) => (await ctx.sql(`SELECT b.capability FROM monitor_tasks t
  JOIN monitor_managed_bots b ON b.id::text=t.managed_bot_id WHERE t.id=$1`, [taskId]))[0]?.capability ?? null;
async function reviseInChat(ctx, taskId, name, words = "改成按下单时间取最新") {
  const [task] = await ctx.sql("SELECT title FROM monitor_tasks WHERE id=$1", [taskId]);
  await ctx.page.goto(ctx.url + "/#chat/main");
  await ctx.page.getByLabel(/给 .+ 发消息/).fill("「" + task.title + "」" + words);
  const revisingShot = join(ctx.out, "shots", name + "-revising.png");
  await ctx.page.screenshot({ path: revisingShot });
  await ctx.page.getByRole("button", { name: "发送", exact: true }).click();
  const rev2 = await until("revision 2 recorded", async () => (await ctx.sql(`SELECT revision,created_at FROM monitor_task_revisions WHERE task_id=$1 AND revision=2`, [taskId]))[0],
    { timeout: 60_000, every: 300 });
  return { rev2, revisingShot };
}
async function rev1Result(ctx, taskId) {
  const [x] = await ctx.sql(`SELECT workspace_path FROM monitor_tasks WHERE id=$1`, [taskId]);
  return fileSha(join(x.workspace_path, "result.json"));
}
/** S9: the old revision's receipt must not settle revision 2, tell a result, or reach the delivered rows. */
async function revisionEvidence(ctx, t, turn, rows, name, { rev1File, rev2, ...extra }) {
  const done = await settle(ctx, t.id, { want: ["DONE", "FAILED", "NEEDS_CONFIRM", "CANCELLED"] });
  const shot = await resultShot(ctx, t.id, name + "-result", { wait: TOLD.includes(done.status) });
  const c = await chain(ctx, t.id);
  const expected = expectedRows(ORDER_RULE, table(rows));
  const live = await fileSha(join(c.task.workspace_path, "result.json"));
  const revisions = await ctx.sql(`SELECT revision,created_at,archived FROM monitor_task_revisions WHERE task_id=$1 ORDER BY revision`, [t.id]);
  const commands = await ctx.sql(`SELECT kind,status,expected_revision,upstream_receipt,requested_at,acked_at FROM monitor_task_commands WHERE task_id=$1 ORDER BY requested_at`, [t.id]);
  const told = await ctx.sql(`SELECT id,kind,task_revision,dedupe_key,created_at FROM monitor_reminders WHERE task_id=$1 ORDER BY created_at`, [t.id]);
  const passed = c.results.filter(r => r.verdict === "PASSED").at(-1);
  const accSha = passed?.checks.find(k => k.path === "result.json" && k.sha256)?.sha256 ?? null;
  return row(c, { turnId: turn.id, ...extra, revision2At: rev2.created_at,
    rev1File: rev1File && { sha256: rev1File.sha256, diffAgainstRev2: compare(rev1File.text, expected) },
    revisions: revisions.map(r => ({ revision: r.revision, archived: r.archived })), commands,
    reminders: told, oldRevisionReminders: told.filter(r => r.task_revision !== 2).length,
    oldRevisionResults: c.results.filter(r => r.rev !== 2).map(r => `${r.rev}/${r.attempt}:${r.verdict}`),
    oldRevisionRuns: c.runs.filter(r => r.rev !== 2).map(r => `${r.send_id}:${r.status}`),
    expected, actualDiff: live ? compare(live.text, expected) : ["no result.json"], sha_at_acceptance: accSha, sha_at_delivery: live?.sha256 ?? null,
    stale: c.audit.filter(a => /late|stale|superseded|stop|revise|archiv/i.test(a.action)).map(a => ({ action: a.action, details: a.details })),
    received: shot.received, mainMessage: shot.text.slice(0, 200), screenshot: shot.file,
    selection: c.plans.filter(p => p.purpose === "assign").map(p => `r${p.rev}:${JSON.stringify(p.output?.value?.selection ?? null)}`) });
}
const results = (ctx, id) => ctx.sql(`SELECT attempt,task_revision AS rev,verdict FROM monitor_task_acceptance_results WHERE task_id=$1 ORDER BY task_revision,attempt`, [id]);

async function mainTurns(ctx) { return (await ctx.sql(`SELECT count(*)::int AS n FROM monitor_chat_turns t JOIN monitor_chats c ON c.id=t.chat_id WHERE c.kind='main'`))[0].n; }
async function work(ctx, id) { const r = await ctx.api("tasks/" + id + "/work"); return (r.body?.items ?? []).map(i => `${i.kind}:${i.title ?? ""}`.slice(0, 60)); }

export const scenarios = [
  { id: "TSV", async run(ctx) {
    // A spreadsheet paste with a real trailing tab, including a tie after time zone conversion.
    const rows = ["客户|行标|序号|下单时间|更新时间", "北|P1|7||2026-12-02T16:00Z",
      "北|P2|4|2026-12-02T01:00Z|2026-12-03T00:00+08:00", "西|P3|1|2026-12-04T03:00Z|"];
    const text = handText(POLICY, rows).replaceAll("|", "\t");
    const r = await handOver(ctx, "TSV-result", text, RULE, table(rows));
    const [rev] = await ctx.sql("SELECT spec FROM monitor_task_revisions WHERE task_id=$1 AND revision=1", [r.task.id]);
    return { ...r.row, finalTab: rev.spec.endsWith("\t") };
  } },
  { id: "GROUP", async run(ctx) {
    // Different fields, directions and missing scopes. Compute the reference for each group separately.
    const rows = ["行标|客户|序号|状态|下单时间|更新时间", "G1|甲|1|有效|2026-12-01T01:00Z|2026-12-10T02:00Z",
      "G2|甲|2|有效|2026-12-02T03:00Z|2026-12-09T00:00Z", "G3|甲|3|单独核对|缺|缺", "G4|乙|4|有效|缺|2026-12-12T08:00Z",
      "G5|乙|5|有效|2026-12-11T00:00Z|2026-12-01T00:00Z", "G6|乙|6|忽略|缺|缺"];
    const text = ["交办：按下面的逐组规则去重，输出行标。", "逐组去重结果：result.json",
      "客户|比较列|取值|并列序号|缺失范围", "甲|更新时间|最新|小|单行", "乙|下单时间|最早|大|整组", ...rows].join("\n");
    const a = table(rows).filter(r => r.客户 === "甲");
    const b = table(rows).filter(r => r.客户 === "乙");
    const left = expectedRows(RULE, a), right = expectedRows({ ...ORDER_RULE, latest: false, highSeq: true, whole: true }, b);
    const expected = { keep: [...left.keep, ...right.keep].sort(), review: [...left.review, ...right.review].sort() };
    const r = await handOver(ctx, "GROUP-result", text, RULE, table(rows), { expected });
    return r.row;
  } },
  { id: "S1a", async run(ctx) {
    // First draft right, no earlier turns in the main session.
    return (await handOver(ctx, "S1a-result", handText(), RULE, table(S1_TABLE))).row;
  } },
  { id: "S1c", async run(ctx) {
    // No earlier turns, a table without the cross-timezone tie that DeepSeek usually gets wrong on the first draft.
    const rows = ["客户|行标|序号|下单时间|更新时间", "甲|T1|3|2026-12-02T11:00Z|2026-12-03T02:00Z", "甲|T2|9||2026-12-04T10:00+08:00",
      "乙|T3|8|2026-12-01T10:00Z|", "乙|T4|5|2026-12-01T09:00Z|2026-12-02T09:00+08:00", "丙|T5|5|2026-12-05T10:00Z|2026-12-07T10:00Z"];
    return (await handOver(ctx, "S1c-result", handText(POLICY, rows), RULE, table(rows))).row;
  } },
  { id: "Pa2", async run(ctx) {
    // R3b N2 (probe Pa2): a dedupe in other words over a table, no 交办：. A complete policy must get the same row check.
    const rows = S1_TABLE.map(l => l.replace(/X(\d)/, "V$1"));
    const text = "帮我把下面的表按客户去重：按更新时间取最新，时间相同时取序号最小，缺失单行核对。输出行标到 result.json。\n" + rows.join("\n");
    const turn = await say(ctx, text);
    const route = await routed(ctx, turn);
    // Answered in chat (r24d), or route-only: the route is the evidence; no task to wait 15 minutes for.
    if (ROUTE_ONLY || route.action !== "work") return { turnId: turn.id, routes: [route] };
    const r = await handOver(ctx, "Pa2-result", text, RULE, table(rows), { turn });
    return { ...r.row, routes: [route], unreadNote: /这件没有逐行核对/.test(r.answer?.answer ?? "") };
  } },
  ...["Pb", "PbFull"].map(id => ({ id, async run(ctx) {
    // R3b N1 (probe Pb): a row rule over a table (probe Pa1, no 交办：), then 「同一张表…再做一份」 once it is done.
    const rows = S1_TABLE.map(l => l.replace(/X(\d)/, id === "Pb" ? "U$1" : "W$1"));
    const firstTurn = await say(ctx, POLICY + "\n" + rows.join("\n"));
    const routes = [await routed(ctx, firstTurn)];
    if (routes[0].action !== "work") return { turnId: firstTurn.id, routes };
    const first = await handOver(ctx, id + "-first", POLICY + "\n" + rows.join("\n"), RULE, table(rows), { turn: firstTurn });
    const text = "同一张表，" + (id === "PbFull" ? "按客户分组，" : "") + "改按下单时间取最新，时间相同时取序号最小，缺失单行核对，再做一份，输出行标到 result.json。";
    const turn = await say(ctx, text);
    routes.push(await routed(ctx, turn));
    // 再做一份 taken as an edit of the done task (r24d, r24f), or route-only: the route is the evidence.
    if (ROUTE_ONLY || routes[1].action !== "work") return { turnId: turn.id, routes, first: { status: first.row.status, acceptance: first.row.acceptance } };
    const second = await handOver(ctx, id + "-result", text, ORDER_RULE, table(rows), { turn });
    const [spec] = await ctx.sql(`SELECT spec FROM monitor_task_revisions WHERE task_id=$1 AND revision=1`, [second.task.id]);
    const sources = await ctx.sql(`SELECT source_id,speaker,role,left(body,120) AS body FROM monitor_task_sources WHERE task_id=$1 AND revision=1 ORDER BY seq`, [second.task.id]);
    const titles = await ctx.sql(`SELECT receipt,title FROM monitor_tasks WHERE id=ANY($1::uuid[]) ORDER BY created_at`, [[first.task.id, second.task.id]]);
    await assertSelection(ctx, second.task.id, POLICY.replace("更新时间","下单时间"), rows);
    return { ...second.row, routes, groupResolved: true, first: { status: first.row.status, acceptance: first.row.acceptance, actualDiff: first.row.actualDiff },
      tableInRequirement: rows.every(r => spec.spec.includes(r)), firstRuleInRequirement: sources.some(s=>s.role==="requirement" && s.body.includes("按更新时间取最新")),
      pointedSource: sources.filter(s => s.source_id === first.turn.id), titles, specTail: spec.spec.slice(-600) };
  } })),
  { id: "GroupAhead", async run(ctx) {
    const first = await say(ctx,"接下来我会粘贴一张表，请按订单分组。等我发完表格再做。");
    await routed(ctx, first);
    const rows = ["客户|订单|行标|序号|更新时间", "甲|单一|B1|1|2026-12-01T00:00Z",
      "甲|单一|B2|2|2026-12-02T00:00Z", "甲|单二|B3|3|2026-12-03T00:00Z", "乙|单三|B4|4|"];
    const text = POLICY.replace("按客户分组，", "") + "\n" + rows.join("\n");
    const turn = await say(ctx,text);
    const route = await routed(ctx,turn);
    if (route.action !== "work") return {route};
    const result = await handOver(ctx, "GroupAhead-result", text, {...RULE, keys:["订单"]}, table(rows), {turn});
    await assertSelection(ctx,result.task.id,POLICY.replace("客户","订单"),rows);
    const sources = await ctx.sql("SELECT source_id FROM monitor_task_sources WHERE task_id=$1 AND speaker='user' AND role='requirement'", [result.task.id]);
    const tasks = await tasksAfter(ctx,first);
    return {...result.row,route,onlyTask:tasks.length===1 && tasks[0].id===result.task.id,
      bound:[first.id,turn.id].every(id=>sources.some(s=>s.source_id===id))};
  } },
  { id: "GroupAsk", async run(ctx) {
    const rows = ["客户|订单|行标|序号|更新时间", "甲|单一|A1|1|2026-12-01T00:00Z",
      "甲|单一|A2|2|2026-12-02T00:00Z", "甲|单二|A3|3|2026-12-03T00:00Z",
      "乙|单一|A5|5|2026-12-01T12:00Z", "乙|单三|A4|4|"];
    const text = POLICY.replace("按客户分组，", "") + "\n" + rows.join("\n").replaceAll("|", "\t");
    const first = await say(ctx, text);
    const question = await routed(ctx, first);
    const count = async () => (await ctx.sql("SELECT count(*)::int AS n FROM monitor_tasks WHERE parent_chat_id=$1 AND created_at >= $2", [first.chat_id, first.t0]))[0].n;
    await ctx.page.reload();
    await ctx.page.getByText(question.answer, { exact: true }).last().waitFor({ timeout: 15_000 });
    await ctx.page.screenshot({ path: join(ctx.out, "shots/GroupAsk-question.png") });
    const before = await count();
    if (question.action !== "clarifying" || before) return {question, before};
    const reply = "按订单。";
    const turn = await say(ctx, reply);
    const route = await routed(ctx, turn);
    if (route.action !== "work") return {question, before, route};
    const result = await handOver(ctx, "GroupAsk-result", reply, {...RULE, keys:["订单"]}, table(rows), {turn});
    const selected = POLICY.replace("客户","订单");
    await assertSelection(ctx, result.task.id, selected, rows);
    const [rev] = await ctx.sql("SELECT spec FROM monitor_task_revisions WHERE task_id=$1 AND revision=1", [result.task.id]);
    const sources = await ctx.sql("SELECT source_id FROM monitor_task_sources WHERE task_id=$1 AND speaker='user' AND role='requirement'", [result.task.id]);
    const after = await count();
    const more = "同一张表，改按更新时间取最早，时间相同时取序号最小，缺失单行核对，再做一份，输出行标到 result.json。";
    const next = await say(ctx, more);
    const nextRoute = await routed(ctx, next);
    const follow = nextRoute.action === "work"
      ? (await handOver(ctx, "GroupAsk-follow", more, {...RULE, keys:["订单"], latest:false}, table(rows), {turn:next})).row : null;
    if (follow) await assertSelection(ctx, follow.taskId, selected.replace("最新","最早"), rows);
    return {...result.row, question, before, after, route, nextRoute, follow,
      bound:[first.id,turn.id].every(id=>sources.some(s=>s.source_id===id)),
      preserved:rev.spec.endsWith(rows.join("\n").replaceAll("|","\t")) && rev.spec.includes("按订单分组，按更新时间")};
  } },
  { id: "S1b", async run(ctx) {
    // Same kind of hand-over with earlier turns: the task spec is handoverSpec(...) of tasks.ts.
    await say(ctx, "你好，等下我发你一张客户表，按规则挑行。");
    await until("moni answered the chat line", async () => (await ctx.sql(`SELECT 1 FROM monitor_chat_turns WHERE message LIKE '你好，等下我发你%' AND status='READY' AND answer IS NOT NULL`)).length, { timeout: 180_000, every: 1000 });
    const rows = S1_TABLE.map(l => l.replace(/X(\d)/, "Y$1"));
    const r = await handOver(ctx, "S1b-result", handText(POLICY, rows), RULE, table(rows));
    const [spec] = await ctx.sql(`SELECT left(spec,40) AS head FROM monitor_task_revisions WHERE task_id=$1 AND revision=1`, [r.task.id]);
    return { ...r.row, specHead: spec.head };
  } },
  { id: "S2", async run(ctx) {
    // Injected: the first draft is replaced by a wrong one before task.check; the rework must fix it quietly.
    const rows = S1_TABLE.map(l => l.replace(/X(\d)/, "Z$1"));
    const before = await mainTurns(ctx);
    const turn = await say(ctx, handText(POLICY, rows));
    const [t] = await tasksAfter(ctx, turn);
    const wrong = WRONG.replaceAll("X", "Z");
    const s = sabotage(ctx, t.id, wrong, attempt => attempt === 1, async x => ["DONE", "FAILED", "NEEDS_CONFIRM", "CANCELLED"].includes(x.status));
    const done = await settle(ctx, t.id);
    await s.stop();
    const shot = await resultShot(ctx, t.id, "S2-result", { wait: TOLD.includes(done.status) });
    const c = await chain(ctx, t.id);
    const expected = expectedRows(RULE, table(rows));
    const live = await fileSha(join(c.task.workspace_path, "result.json"));
    return row(c, { turnId: turn.id, injected: true, injections: s.log, expected, actualDiff: live ? compare(live.text, expected) : ["no result.json"],
      sha_at_acceptance: c.results.filter(r => r.verdict === "PASSED").at(-1)?.checks.find(k => k.path === "result.json" && k.sha256)?.sha256 ?? null, sha_at_delivery: live?.sha256 ?? null,
      extraMainTurns: (await mainTurns(ctx)) - before - 1, workItems: await work(ctx, t.id), received: shot.received, mainMessage: shot.text.slice(0, 200), screenshot: shot.file });
  } },
  { id: "S3", async run(ctx) {
    // Injected: every draft is replaced by a wrong one, so the rework budget runs out. No earlier rework.extend decision exists.
    const rows = S1_TABLE.map(l => l.replace(/X(\d)/, "W$1"));
    const decisions = (await ctx.sql(`SELECT count(*)::int AS n FROM monitor_decisions`))[0].n;
    const turn = await say(ctx, handText(POLICY, rows));
    const [t] = await tasksAfter(ctx, turn);
    const s = sabotage(ctx, t.id, WRONG.replaceAll("X", "W"), () => true, async x => ["NEEDS_CONFIRM", "FAILED", "DONE", "CANCELLED"].includes(x.status));
    const done = await settle(ctx, t.id, { timeout: 25 * 60_000 });
    await s.stop();
    const c = await chain(ctx, t.id);
    const cards = await ctx.sql(`SELECT native_run->'pending' AS card FROM monitor_tasks WHERE id=$1`, [t.id]);
    const confirmations = await ctx.sql(`SELECT c.id,c.state,c.action FROM monitor_confirmations c WHERE c.task_id=$1`, [t.id]).catch(e => [{ error: e.message }]);
    await ctx.page.goto(ctx.url + "/#chat/main");
    await ctx.page.waitForTimeout(1500);
    const file = join(ctx.out, "shots", "S3-card.png");
    await ctx.page.screenshot({ path: file });
    const delegated = await ctx.sql(`SELECT action FROM audit_log WHERE object_id=$1 AND action='task.rework.delegated'`, [t.id]);
    return row(c, { turnId: turn.id, injected: true, injections: s.log, decisionsBefore: decisions, delegated: delegated.length,
      summary: done.summary, pending: cards, confirmations, filesKept: !!(await fileSha(join(c.task.workspace_path, "result.json"))), screenshot: file });
  } },
  { id: "S4a", async run(ctx) {
    // Change by re-pasting the whole request while the task is still open.
    const rows = S1_TABLE.map(l => l.replace(/X(\d)/, "V$1"));
    const turn = await say(ctx, handText(POLICY, rows));
    const [t] = await tasksAfter(ctx, turn);
    await until("task picked up", async () => (await ctx.sql(`SELECT 1 FROM monitor_tasks WHERE id=$1 AND status IN ('QUEUED','RUNNING')`, [t.id])).length, { timeout: 60_000 });
    const change = await say(ctx, "改一下：" + POLICY.replace("更新时间", "下单时间") + "\n" + rows.join("\n"));
    const done = await settle(ctx, t.id, { want: ["DONE", "FAILED", "NEEDS_CONFIRM", "CANCELLED"] });
    const shot = await resultShot(ctx, t.id, "S4a-result", { wait: TOLD.includes(done.status) });
    const c = await chain(ctx, t.id);
    const expected = expectedRows(ORDER_RULE, table(rows));
    const live = await fileSha(join(c.task.workspace_path, "result.json"));
    const routed = await ctx.sql(`SELECT routing,left(answer,120) AS answer FROM monitor_chat_turns WHERE id=$1`, [change.id]);
    const others = await ctx.sql(`SELECT receipt FROM monitor_tasks WHERE created_at >= $1 AND id<>$2`, [turn.t0, t.id]);
    return row(c, { turnId: turn.id, changeTurn: change.id, routing: routed[0], newTasks: others.map(o => o.receipt), expected,
      actualDiff: live ? compare(live.text, expected) : ["no result.json"],
      sha_at_acceptance: c.results.findLast(r => r.rev === 2 && r.verdict === "PASSED")?.checks.find(k => k.path === "result.json" && k.sha256)?.sha256,
      sha_at_delivery: live?.sha256 ?? null, received: shot.received, mainMessage: shot.text.slice(0, 200), screenshot: shot.file,
      selection: c.plans.filter(p => p.purpose === "assign").map(p => `r${p.rev}:${JSON.stringify(p.output?.value?.selection ?? null)}`) });
  } },
  { id: "S4b", async run(ctx) {
    // Change in words while the task is still open: "改成按下单时间取最新".
    const rows = S1_TABLE.map(l => l.replace(/X(\d)/, "U$1"));
    const turn = await say(ctx, handText(POLICY, rows));
    const [t] = await tasksAfter(ctx, turn);
    await until("task picked up", async () => (await ctx.sql(`SELECT 1 FROM monitor_tasks WHERE id=$1 AND status IN ('QUEUED','RUNNING')`, [t.id])).length, { timeout: 60_000 });
    const change = await say(ctx, "不对，改成按下单时间取最新");
    const done = await settle(ctx, t.id, { want: ["DONE", "FAILED", "NEEDS_CONFIRM", "CANCELLED"] });
    const shot = await resultShot(ctx, t.id, "S4b-result", { wait: TOLD.includes(done.status) });
    const c = await chain(ctx, t.id);
    const expected = expectedRows(ORDER_RULE, table(rows));
    const live = await fileSha(join(c.task.workspace_path, "result.json"));
    const routed = await ctx.sql(`SELECT routing,left(answer,120) AS answer FROM monitor_chat_turns WHERE id=$1`, [change.id]);
    const revs = await ctx.sql(`SELECT revision,right(spec,60) AS tail FROM monitor_task_revisions WHERE task_id=$1 ORDER BY revision`, [t.id]);
    return row(c, { turnId: turn.id, changeTurn: change.id, routing: routed[0], revisions: revs, expected,
      actualDiff: live ? compare(live.text, expected) : ["no result.json"],
      sha_at_acceptance: c.results.findLast(r => r.rev === 2 && r.verdict === "PASSED")?.checks.find(k => k.path === "result.json" && k.sha256)?.sha256,
      sha_at_delivery: live?.sha256 ?? null, received: shot.received, mainMessage: shot.text.slice(0, 200), screenshot: shot.file,
      selection: c.plans.filter(p => p.purpose === "assign").map(p => `r${p.rev}:${JSON.stringify(p.output?.value?.selection ?? null)}`) });
  } },
  { id: "S5", async run(ctx) {
    // Pause without a receipt says 暂停中; then the owner takes it over; another task goes on.
    // Two items in one hand-over, so they are two tasks (r05b: a second single 交办 while busy was routed as an update of the first).
    const a = S1_TABLE.map(l => l.replace(/X(\d)/, "P$1")), b = S1_TABLE.map(l => l.replace(/X(\d)/, "Q$1"));
    const ta = await say(ctx, `帮我同时做两件事：\n1) ${POLICY}\n${a.join("\n")}\n2) ${POLICY}\n${b.join("\n")}`);
    const [A, B] = await tasksAfter(ctx, ta, 2);
    await until("A running", async () => (await ctx.sql(`SELECT 1 FROM monitor_tasks WHERE id=$1 AND status='RUNNING'`, [A.id])).length, { timeout: 300_000, every: 300 });
    const [named] = await ctx.sql(`SELECT title FROM monitor_tasks WHERE id=$1`, [A.id]);
    // The task page's own control (the dock button), as the owner presses it; its words are read before and after the receipt.
    await ctx.page.goto(ctx.url + "/#tasks/t/" + A.id);
    const dock = taskControls(ctx);
    await dock.getByRole("button", { name: "暂停这件", exact: true }).click({ timeout: 30_000 }).catch(e => ctx.log("pause button", e.message));
    const pausingShot = join(ctx.out, "shots", "S5-pausing.png");
    await ctx.page.screenshot({ path: pausingShot });
    const seen = [];
    const [first] = await ctx.sql(`SELECT status,summary FROM monitor_tasks WHERE id=$1`, [A.id]);
    seen.push({ at: new Date().toISOString(), ...first });
    await ctx.page.goto(ctx.url + "/#chat/main");
    await ctx.page.getByLabel(/给 .+ 发消息/).waitFor();
    const pause = await say(ctx, `「${named.title}」先停一下`).catch(e => ({ id: null, error: e.message }));
    await until("A pausing or paused", async () => {
      const [x] = await ctx.sql(`SELECT status,summary FROM monitor_tasks WHERE id=$1`, [A.id]);
      if (!seen.length || seen.at(-1).status !== x.status) seen.push({ at: new Date().toISOString(), ...x });
      return ["PAUSED", "CANCELLED", "DONE", "FAILED"].includes(x.status);
    }, { timeout: 240_000, every: 300 });
    await ctx.page.goto(ctx.url + "/#chat/main");
    const pauseShot = join(ctx.out, "shots", "S5-paused.png");
    await ctx.page.waitForTimeout(1500);
    await ctx.page.screenshot({ path: pauseShot });
    const takeover = await say(ctx, `「${named.title}」我来办，你那边别管了`);
    await until("moni answered the take-over", async () => (await ctx.sql(`SELECT 1 FROM monitor_chat_turns WHERE id=$1 AND (status='FAILED' OR (status='READY' AND answer IS NOT NULL))`, [takeover.id])).length, { timeout: 240_000, every: 1000 });
    const doneB = await settle(ctx, B.id);
    // R3b P3-7: the run ends after the goal's merged result is told (report:1), so the reconciliation has it.
    const goal = (await ctx.sql(`SELECT goal_id FROM monitor_tasks WHERE id=$1`, [A.id]))[0]?.goal_id;
    const merged = goal ? await until("merged result report:1", async () => (await ctx.sql(`SELECT dedupe_key,title FROM monitor_reminders
      WHERE goal_id=$1 AND dedupe_key=$2`, [goal, `goal:${goal}:report:1`]))[0], { timeout: 120_000, every: 1000 }) : null;
    if (goal && !merged) throw new Error("no merged result report:1 for goal " + goal);
    const [afterA] = await ctx.sql(`SELECT status,summary,cancel_reason FROM monitor_tasks WHERE id=$1`, [A.id]);
    const cards = await ctx.sql(`SELECT state,count(*)::int AS n FROM monitor_confirmations WHERE task_id=$1 GROUP BY state`, [A.id]);
    const keys = await ctx.sql(`SELECT count(*) FILTER (WHERE revoked_at IS NULL)::int AS live, count(*)::int AS all FROM monitor_tool_tokens WHERE task_id=$1`, [A.id]);
    const answers = await ctx.sql(`SELECT id,left(answer,160) AS answer,routing->>'action' AS action FROM monitor_chat_turns WHERE id=ANY($1)`, [[pause.id, takeover.id].filter(Boolean)]);
    const commands = await ctx.sql(`SELECT kind,status,requested_at,acked_at FROM monitor_task_commands WHERE task_id=$1 ORDER BY requested_at`, [A.id]);
    return { taskId: A.id, receipt: A.receipt, other: B.id, statusSeen: seen, commands, afterTakeover: afterA, cards, toolKeys: keys[0], answers,
      rowSelection: [(await chain(ctx, A.id)).rowSelection, (await chain(ctx, B.id)).rowSelection],
      // R3 P1-2: the two items have the same rule, so they land on one capability.
      capabilities: [await capabilityOf(ctx, A.id), await capabilityOf(ctx, B.id)],
      otherTask: { status: doneB.status, acceptance: doneB.acceptance }, merged,
      audit: (await ctx.sql(`SELECT action,details FROM audit_log WHERE object_id=$1 AND action LIKE 'task.%' ORDER BY occurred_at`, [A.id])).map(x => x.action),
      screenshot: pauseShot, pausingShot };
  } },
  { id: "S6", async run(ctx) {
    // Injected: right after the pass, the delivered file is replaced; the result must not be told as done.
    const rows = S1_TABLE.map(l => l.replace(/X(\d)/, "R$1"));
    const turn = await say(ctx, handText(POLICY, rows));
    const [t] = await tasksAfter(ctx, turn);
    let swappedAt = null;
    await until("first PASSED verdict", async () => {
      const r = (await results(ctx, t.id)).find(x => x.verdict === "PASSED");
      if (!r) return false;
      const [x] = await ctx.sql(`SELECT workspace_path FROM monitor_tasks WHERE id=$1`, [t.id]);
      await writeFile(join(x.workspace_path, "result.json"), JSON.stringify({ keep: [], review: [], ask: false }));
      swappedAt = new Date().toISOString();
      return true;
    }, { timeout: 15 * 60_000, every: 50 });
    const done = await settle(ctx, t.id);
    const c = await chain(ctx, t.id);
    const live = await fileSha(join(c.task.workspace_path, "result.json"));
    await until("result reminder", async () => (await ctx.sql(`SELECT 1 FROM monitor_reminders WHERE task_id=$1 AND kind='RESULT'`, [t.id])).length, { timeout: 60_000 });
    const [rem] = await ctx.sql(`SELECT id,title,body,created_at FROM monitor_reminders WHERE task_id=$1 AND kind='RESULT'`, [t.id]);
    const shot = await resultShot(ctx, t.id, "S6-result");
    // The card's own 打开 link for result.json (3752ebd: the kept copy is opened from the card, its path is in the audit).
    const card = ctx.page.locator(`.mb-reminder.is-result:has(a[href="#tasks/t/${t.id}"])`).last();
    const href = await card.locator("a.mb-result-file", { hasText: "result.json" }).first().getAttribute("href").catch(() => null);
    const opened = href ? await ctx.page.evaluate(async h => { const r = await fetch(h); return { status: r.status, type: r.headers.get("content-type"), text: await r.text() }; }, href) : null;
    const copy = opened?.status === 200 ? { sha256: sha(Buffer.from(opened.text)), text: opened.text } : null;
    // R3 P2-3: the card asks which one to use, and the task waits on that pick (counted once under it) until made.
    const choiceButtons = await card.getByRole("button").allTextContents().then(b => b.filter(x => /用通过验收的那份|用现在这份/.test(x))).catch(() => []);
    const [snapshot] = await ctx.sql(`SELECT changed,choice FROM monitor_delivery_snapshots WHERE task_id=$1 ORDER BY revision DESC LIMIT 1`, [t.id]);
    // R3b N3: the owner presses 用现在这份; then 「打开」 gives the folder's file, and the card and the conversation say which one was picked.
    const pressed = await card.getByRole("button", { name: "用现在这份", exact: true }).click({ timeout: 15_000 }).then(() => true, e => (ctx.log("pick", e.message), false));
    const picked = pressed ? await until("pick recorded", async () => (await ctx.sql(`SELECT choice FROM monitor_delivery_snapshots
      WHERE task_id=$1 AND choice IS NOT NULL LIMIT 1`, [t.id]))[0]?.choice, { timeout: 30_000 }).catch(() => null) : null;
    const reopened = href && picked ? await ctx.page.evaluate(async h => { const r = await fetch(h); return { status: r.status, text: await r.text() }; }, href) : null;
    await ctx.page.reload();
    const cardAfter = ctx.page.locator(`.mb-reminder.is-result:has(a[href="#tasks/t/${t.id}"])`).last();
    await cardAfter.waitFor({ timeout: 30_000 }).catch(() => undefined);
    const saysPicked = await ctx.page.getByText("你选了用现在这份").first().waitFor({ timeout: 30_000 }).then(() => true, () => false);
    const pickedShot = join(ctx.out, "shots", "S6-picked.png");
    await ctx.page.screenshot({ path: pickedShot });
    const afterPick = { pressed, picked, conversationSaysPicked: saysPicked,
      cardText: (await cardAfter.innerText().catch(() => "")).slice(0, 300),
      buttonsLeft: await cardAfter.getByRole("button").allTextContents().then(b => b.filter(x => /用通过验收的那份|用现在这份/.test(x))).catch(() => []),
      opened: reopened && { status: reopened.status, sha256: reopened.status === 200 ? sha(Buffer.from(reopened.text)) : null }, screenshot: pickedShot };
    // R3 P3-3 (R3 review): the chain is read again after the reminder exists (it was read before and listed none).
    return row(await chain(ctx, t.id), { turnId: turn.id, injected: true, swappedAt, reminderAt: rem.created_at, reminder: { id: rem.id, title: rem.title, body: rem.body.slice(0, 300) },
      choiceButtons, snapshot, afterPick,
      sha_at_acceptance: c.results.filter(r => r.verdict === "PASSED").at(-1)?.checks.find(k => k.path === "result.json" && k.sha256)?.sha256 ?? null, sha_at_delivery: live?.sha256 ?? null,
      openLink: href, opened: opened && { status: opened.status, type: opened.type },
      keptCopySha: copy?.sha256 ?? null, keptCopyDiff: copy ? compare(copy.text, expectedRows(RULE, table(rows))) : null, screenshot: shot.file });
  } },
  { id: "S7", async run(ctx) {
    // Two items in one hand-over; after the merged result, one is changed (task page 修改) and finishes again.
    const a = S1_TABLE.map(l => l.replace(/X(\d)/, "M$1")), b = S1_TABLE.map(l => l.replace(/X(\d)/, "N$1"));
    const turn = await say(ctx, `帮我同时做两件事：\n1) ${POLICY}\n${a.join("\n")}\n2) ${POLICY}\n${b.join("\n")}`);
    const items = await tasksAfter(ctx, turn, 2);
    for (const it of items) await settle(ctx, it.id);
    const goal = items[0].goal_id;
    await until("first merged result", async () => (await ctx.sql(`SELECT 1 FROM monitor_reminders WHERE goal_id=$1`, [goal])).length, { timeout: 120_000 });
    const [second] = await ctx.sql(`SELECT id,revision FROM monitor_tasks WHERE id=$1`, [items[1].id]);
    const revised = await ctx.api("tasks/" + second.id + "/commands", { requestId: crypto.randomUUID(), kind: "revise", expectedRevision: second.revision, message: "改成按下单时间取最新" });
    await settle(ctx, second.id, { want: ["DONE", "FAILED", "NEEDS_CONFIRM"] });
    await until("second merged result", async () => (await ctx.sql(`SELECT 1 FROM monitor_reminders WHERE goal_id=$1`, [goal])).length >= 2, { timeout: 120_000 });
    // Repeated sweeps make nothing new.
    await new Promise(r => setTimeout(r, 12_000));
    const reports = await ctx.sql(`SELECT id,dedupe_key,title,created_at FROM monitor_reminders WHERE goal_id=$1 ORDER BY created_at`, [goal]);
    const [g] = await ctx.sql(`SELECT round,reported_round,state,reported_items FROM monitor_work_goals WHERE id=$1`, [goal]);
    const live = await fileSha(join((await ctx.sql(`SELECT workspace_path FROM monitor_tasks WHERE id=$1`, [second.id]))[0].workspace_path, "result.json"));
    const shot = await resultShot(ctx, goal, "S7-result", { goal: true });
    return { turnId: turn.id, goal, tasks: items.map(i => i.receipt), revise: revised.status, reports, goalRow: g,
      secondDiff: live ? compare(live.text, expectedRows(ORDER_RULE, table(b))) : ["no result.json"], screenshot: shot.file,
      rowSelection: (await Promise.all(items.map(i => chain(ctx, i.id)))).map(c => c.rowSelection),
      capabilities: await Promise.all(items.map(i => capabilityOf(ctx, i.id))) };
  } },
  { id: "S9a", async run(ctx) {
    // A late receipt of the old revision, stop path. Revision 1's sub-Bot has written result.json; its next model call
    // is held in the relay while the owner changes the task on the task page (修改) to revision 2, and released only
    // 15 s after revision 2 exists. The old run's receipt (here its stop) therefore comes after the change.
    const rows = S1_TABLE.map(l => l.replace(/X(\d)/, "H$1"));
    const turn = await say(ctx, handText(POLICY, rows));
    const [t] = await tasksAfter(ctx, turn);
    let release;
    const hold = ctx.hold = { released: new Promise(r => { release = r; }), match: async (obj, text) => {
      if (!obj.tools?.length || (obj.messages?.length ?? 0) < 3 || !text.includes("|H1|")) return false;
      const [x] = await ctx.sql(`SELECT revision,status,workspace_path FROM monitor_tasks WHERE id=$1`, [t.id]);
      return x?.revision === 1 && x.status === "RUNNING" && !!x.workspace_path && !!(await fileSha(join(x.workspace_path, "result.json")));
    } };
    try {
      await until("revision 1's model call held", async () => hold.heldAt, { timeout: 10 * 60_000, every: 500 });
      const rev1File = await rev1Result(ctx, t.id);
      const { rev2, revisingShot } = await reviseInChat(ctx, t.id, "S9a");
      await ctx.log("S9a revision 2 at", new Date(rev2.created_at).toISOString(), "held since", hold.heldAt);
      await new Promise(r => setTimeout(r, 15_000));
      release();
      return await revisionEvidence(ctx, t, turn, rows, "S9a", { injected: "relay hold", rev1File, rev2, revisingShot,
        hold: { heldAt: hold.heldAt, releasedAt: hold.releasedAt ?? null, callerGoneAt: hold.callerGoneAt ?? null } });
    } finally { release(); ctx.hold = undefined; }
  } },
  { id: "S9b", async run(ctx) {
    // A late receipt of the old revision, finish path. Once revision 1's sub-Bot has written result.json, MonitorBot's
    // view of its thread is frozen (stack.mjs view proxy); the run finishes upstream, the owner changes the task on the
    // task page (修改) to revision 2, and only 15 s later can MonitorBot read that revision 1 had finished.
    const rows = S1_TABLE.map(l => l.replace(/X(\d)/, "G$1"));
    const turn = await say(ctx, handText(POLICY, rows));
    const [t] = await tasksAfter(ctx, turn);
    try {
      const run1 = await until("revision 1 wrote result.json", async () => {
        const [x] = await ctx.sql(`SELECT revision,status,thread_id,workspace_path FROM monitor_tasks WHERE id=$1`, [t.id]);
        return x?.revision === 1 && x.status === "RUNNING" && x.thread_id && x.workspace_path && await fileSha(join(x.workspace_path, "result.json")) && x;
      }, { timeout: 10 * 60_000, every: 100 });
      const freeze = ctx.freeze = { thread: run1.thread_id, at: Date.now() };
      // The old run finishes upstream, read straight from OpenMausBot (not through the frozen view).
      const finished = await until("revision 1 finished upstream", async () => {
        const r = await fetch(`${ctx.omb.origin}/api/threads/${run1.thread_id}/messages?limit=100`, { headers: { Origin: ctx.omb.origin } });
        const lines = r.ok ? (await r.json()).messages ?? [] : [];
        return lines.find(l => l.role === "bot" && l.kind === "text" && l.turnTerminal && l.at > freeze.at);
      }, { timeout: 10 * 60_000, every: 300 });
      const [seen] = await ctx.sql(`SELECT status,acceptance FROM monitor_tasks WHERE id=$1`, [t.id]);
      const rev1File = await rev1Result(ctx, t.id);
      const { rev2, revisingShot } = await reviseInChat(ctx, t.id, "S9b");
      await ctx.log("S9b revision 1 finished upstream at", new Date(finished.at).toISOString(), "revision 2 at", new Date(rev2.created_at).toISOString());
      await new Promise(r => setTimeout(r, 15_000));
      ctx.freeze = undefined;
      const unfrozenAt = new Date().toISOString();
      return await revisionEvidence(ctx, t, turn, rows, "S9b", { injected: "view freeze", rev1File, rev2, revisingShot,
        freeze: { thread: freeze.thread, at: new Date(freeze.at).toISOString(), finishedUpstreamAt: new Date(finished.at).toISOString(), unfrozenAt,
          hiddenLines: freeze.hidden ?? 0, frozenReads: freeze.reads ?? 0, statusWhenRevised: seen } });
    } finally { ctx.freeze = undefined; }
  } },
  { id: "L13", async run(ctx) {
    // Design 7.5 cases 1-3 (round2-plan-review 97), on the real chain. A fails once (injected) and leaves a lesson; B is a
    // new task of the same kind: none of A's row ids, folder or rework letter reach B, only the reviewed template filled
    // from B's own requirement; A's one correction makes no new configuration. The owner then voids the lesson; C fails
    // the same way again (the fact is recorded) and the lesson stays void; D does not carry it.
    const done = ["DONE", "FAILED", "NEEDS_CONFIRM", "CANCELLED"];
    const handover = async (prefix, inject) => {
      const rows = S1_TABLE.map(l => l.replace(/X(\d)/, prefix + "$1"));
      const turn = await say(ctx, handText(POLICY, rows));
      const [t] = await tasksAfter(ctx, turn);
      const s = inject ? sabotage(ctx, t.id, WRONG.replaceAll("X", prefix), a => a === 1, async x => done.includes(x.status)) : null;
      const end = await settle(ctx, t.id, { want: done });
      await s?.stop();
      // Do not stop the stack on DONE. Wait for the real main-session receipt and read its file.
      const shot = await resultShot(ctx, t.id, prefix + "-result", { wait: TOLD.includes(end.status) });
      const c = await chain(ctx, t.id);
      const live = await fileSha(join(c.task.workspace_path, "result.json"));
      const [cap] = await ctx.sql(`SELECT b.capability FROM monitor_tasks t JOIN monitor_managed_bots b ON b.id::text=t.managed_bot_id WHERE t.id=$1`, [t.id]);
      return { prefix, task: t, received: shot.received, reminders: c.reminders.filter(r => r.kind === "RESULT").length,
        acceptedSha: c.results.findLast(r => r.verdict === "PASSED")?.checks.find(k => k.path === "result.json" && k.sha256)?.sha256,
        status: `${end.status}/${end.acceptance}`, rowSelection: c.rowSelection, capability: cap?.capability ?? null,
        verdicts: c.results.map(r => `${r.rev}/${r.attempt}:${r.verdict}`), injections: s?.log ?? [], workspace: c.task.workspace_path,
        diff: live ? compare(live.text, expectedRows(RULE, table(rows))) : ["no result.json"] };
    };
    // Every message MonitorBot sent the sub-Bot for a task, read straight from OpenMausBot.
    const sent = async taskId => {
      const threads = (await ctx.sql(`SELECT thread_id FROM monitor_managed_bot_runs WHERE task_id=$1 AND thread_id IS NOT NULL
        UNION SELECT thread_id FROM monitor_tasks WHERE id=$1 AND thread_id IS NOT NULL`, [taskId])).map(r => r.thread_id);
      const texts = [];
      for (const th of threads) {
        const r = await fetch(`${ctx.omb.origin}/api/threads/${th}/messages?limit=100`, { headers: { Origin: ctx.omb.origin } });
        for (const l of r.ok ? (await r.json()).messages ?? [] : []) if (l.role === "user" && typeof l.text === "string") texts.push(l.text);
      }
      return texts;
    };
    const lessons = () => ctx.sql(`SELECT id,capability,check_key,origin,invalidated_at,retired_at,state_version FROM monitor_improvement_records ORDER BY created_at`);
    const hitsOf = id => ctx.sql(`SELECT task_id,check_key,fact_key FROM monitor_lesson_hits WHERE record_id=$1 ORDER BY created_at`, [id]);
    const carried = async taskId => (await ctx.sql(`SELECT attempt,submission_seq AS seq,carry,manifest FROM monitor_context_deliveries WHERE task_id=$1
      ORDER BY revision,attempt,submission_seq`, [taskId])).map(d => ({ attempt: d.attempt, seq: d.seq, carry: d.carry, learning: d.manifest?.learning ?? null,
      carried: (d.manifest?.carried ?? []).map(l => `${l.id}:${l.template}:${l.mode}`) }));
    const versions = () => ctx.sql(`SELECT managed_bot_id,version,status FROM monitor_managed_bot_versions ORDER BY managed_bot_id,version`);

    const versionsBefore = await versions();
    const a = await handover("LA", true);
    // Verify the local developer view independently of the next Bot brief.
    const review = await until("rework appears in the developer report", async () => {
      const text = await readFile(join(ctx.tmp, "monitor-home", "growth", "local", "机制复盘.md"), "utf8").catch(() => "");
      return /\| 表格选行未通过 \| 1 \| \d+ \| \d+ \| [1-9]\d* \| [1-9]\d* \|/.test(text) && text;
    }, { timeout: 15_000, every: 300 });
    for (const privateValue of [a.workspace, a.task.id, "result.json", "LA1"]) assert(!review.includes(privateValue));
    await writeFile(join(ctx.out,"review.md"), review);
    const lessonsAfterA = await lessons();
    const lesson = lessonsAfterA.find(l => l.origin === "acceptance" && l.check_key?.startsWith("v1:row_selection"));
    const [repair] = await ctx.sql(`SELECT output->'value'->>'message' AS m FROM monitor_task_plans WHERE task_id=$1 AND purpose='improve' AND status='DONE'
      ORDER BY round LIMIT 1`, [a.task.id]);
    const versionsAfterA = await versions();
    const b = await handover("LB", false);
    const versionsAfterB = await versions();
    const toB = await sent(b.task.id);
    const markers = ["LA1", "LA2", "LA3", "LA4", "LA5", "LA6", a.workspace, a.task.id].filter(Boolean);
    // r17b: in personal mode B's requirement carries the earlier main-session turns (X10), A's table among them, as context
    // for the owner's words. Case 1 is about what learning carries: the brief's lesson section only (runner.ts managedBrief).
    const lessonPart = t => { const at = t.indexOf("交付前按这次的要求自检："); return at < 0 ? "" : t.slice(at, t.indexOf("\n\n需求：", at) >>> 0); };
    const aFactsInB = markers.filter(m => toB.some(t => lessonPart(t).includes(m)));
    const aFactsInBContext = markers.filter(m => toB.some(t => t.includes(m)));
    // R3 P1-3 (design P0-02): B's own requirement names A in one line and carries none of A's rows.
    const [bSpec] = await ctx.sql(`SELECT spec FROM monitor_task_revisions WHERE task_id=$1 AND revision=1`, [b.task.id]);
    const aRowsInBRequirement = markers.filter(m => bSpec?.spec.includes(m));
    const aNamedInB = !!bSpec?.spec.includes(`${a.task.receipt}「`);
    // The rework letter A got (the bounded repair plus A's own evidence) is A's alone.
    const letter = (await ctx.sql(`SELECT checks FROM monitor_task_acceptance_results WHERE task_id=$1 AND verdict='FAILED' ORDER BY attempt LIMIT 1`, [a.task.id]))[0]
      ?.checks.find(k => !k.ok)?.detail ?? null;
    const letterInB = !!letter && toB.some(t => t.includes(letter));
    const bCarried = await carried(b.task.id);

    const voided = lesson ? await ctx.api(`improvement-records/${lesson.id}/invalidate`, {}) : { status: "no lesson" };
    const c = await handover("LC", true);
    const afterC = lesson ? (await lessons()).find(l => l.id === lesson.id) : null;
    const d = await handover("LD", false);
    const dCarried = await carried(d.task.id);
    return {
      tasks: [a, b, c, d].map(x => ({ prefix: x.prefix, receipt: x.task.receipt, received: x.received, reminders: x.reminders, acceptedSha: x.acceptedSha, status: x.status, capability: x.capability, rowSelection: x.rowSelection,
        verdicts: x.verdicts, injected: x.injections.map(i => `${i.attempt}:${i.judgedInjected ?? i.missed}`), diff: x.diff })),
      sameCapability: new Set([a, b, c, d].map(x => x.capability)).size === 1,
      lesson: lesson ? { id: lesson.id, capability: lesson.capability, checkKey: lesson.check_key, origin: lesson.origin } : null,
      freeTextLessons: lessonsAfterA.filter(l => !l.check_key).map(l => ({ id: l.id, origin: l.origin })),
      case1: { aFactsInB, aFactsInBContext, aRowsInBRequirement, aNamedInB, lessonSections: toB.map(lessonPart).filter(Boolean).map(s => s.slice(0, 400)), letter, letterInB, bCarried, bMessages: toB.length },
      // A's one correction is no new configuration: A may create its Bot (the first version), B adds none.
      case2: { repair: repair?.m?.slice(0, 200) ?? null, versionsBefore: versionsBefore.length, versionsAfterA: versionsAfterA.length, versionsAfterB: versionsAfterB.length,
        madeDuringA: versionsAfterA.filter(v => !versionsBefore.some(w => w.managed_bot_id === v.managed_bot_id && w.version === v.version)),
        madeDuringB: versionsAfterB.filter(v => !versionsAfterA.some(w => w.managed_bot_id === v.managed_bot_id && w.version === v.version)) },
      case3: { voided: voided.status, invalidatedAt: afterC?.invalidated_at ?? null, stateVersion: afterC?.state_version ?? null,
        hits: lesson ? (await hitsOf(lesson.id)).map(h => ({ task: h.task_id, checkKey: h.check_key })) : [],
        cHit: lesson ? (await hitsOf(lesson.id)).some(h => h.task_id === c.task.id) : false,
        dCarried, dCarriesVoided: !!lesson && dCarried.some(x => x.carried.some(k => k.startsWith(lesson.id))) },
    };
  } },
  { id: "L4", async run(ctx) {
    // Design 7.5 case 4: with learning off (run with FLYA_LEARNING=0), a wrong first draft is still caught, reworked and
    // delivered right; nothing is learned and no brief carries anything.
    const rows = S1_TABLE.map(l => l.replace(/X(\d)/, "LE$1"));
    const turn = await say(ctx, handText(POLICY, rows));
    const [t] = await tasksAfter(ctx, turn);
    const s = sabotage(ctx, t.id, WRONG.replaceAll("X", "LE"), a => a === 1, async x => ["DONE", "FAILED", "NEEDS_CONFIRM", "CANCELLED"].includes(x.status));
    const end = await settle(ctx, t.id, { want: ["DONE", "FAILED", "NEEDS_CONFIRM", "CANCELLED"] });
    await s.stop();
    const shot = await resultShot(ctx, t.id, "L4-result", { wait: TOLD.includes(end.status) });
    const c = await chain(ctx, t.id);
    const live = await fileSha(join(c.task.workspace_path, "result.json"));
    const expected = expectedRows(RULE, table(rows));
    const [counts] = await ctx.sql(`SELECT (SELECT count(*)::int FROM monitor_improvement_records) AS lessons, (SELECT count(*)::int FROM monitor_lesson_hits) AS hits`);
    const briefs = await ctx.sql(`SELECT attempt,carry,manifest->>'learning' AS learning,jsonb_array_length(coalesce(manifest->'carried','[]'::jsonb)) AS carried
      FROM monitor_context_deliveries WHERE task_id=$1 ORDER BY attempt,submission_seq`, [t.id]);
    if (process.env.FLYA_LEARNING === "0") {
      await assert.rejects(stat(join(ctx.tmp, "monitor-home", "growth", "local", "机制复盘.md")), { code: "ENOENT" });
      assert.deepEqual(counts, { lessons: 0, hits: 0 });
      assert(briefs.length && briefs.every(b => b.learning === "false" && b.carried === 0));
    }
    return row(c, { turnId: turn.id, injected: true, injections: s.log, learningOff: process.env.FLYA_LEARNING === "0", lessons: counts.lessons, hits: counts.hits,
      briefs, expected, actualDiff: live ? compare(live.text, expected) : ["no result.json"], sha_at_delivery: live?.sha256 ?? null,
      // R3 P3-3: the sha the last pass judged, as S6 records it.
      sha_at_acceptance: c.results.filter(r => r.verdict === "PASSED").at(-1)?.checks.find(k => k.path === "result.json" && k.sha256)?.sha256 ?? null,
      received: shot.received, mainMessage: shot.text.slice(0, 200), screenshot: shot.file });
  } },
  { id: "PROMOTE", async run(ctx) {
    // Isolated test owner, instruction-only change through the real configuration handler.
    const { Pool } = await import("pg");
    const { MonitorDatabase } = await import("../../../server/monitor/store/database.ts");
    const { CARD_FACTS, HANDLERS } = await import("../../../server/monitor/tools/handlers.ts");
    const [b] = await ctx.sql(`SELECT b.id, b.organization_id AS "organizationId", b.project_id AS "projectId", b.user_id AS "userId",
      v.spec->>'instructions' AS instructions, s.id AS miss FROM monitor_managed_bot_samples s
      JOIN monitor_managed_bots b ON b.id=s.managed_bot_id
      JOIN monitor_managed_bot_versions v ON v.managed_bot_id=b.id AND v.version=b.active_version
      WHERE s.kind='miss' AND s.replay_use='origin_only' ORDER BY s.created_at LIMIT 1`);
    assert(b, "run S2 before PROMOTE");
    const { organizationId, projectId, userId } = b;
    const db = new MonitorDatabase(new Pool({ connectionString: ctx.db.appUrl }));
    const env = { root: ctx.ws, origin: ctx.omb.origin };
    const handler = { db, scope: { organizationId, projectId, userId }, env };
    const args = { bot: b.id, reason: "虚构表选行回归", instructions: b.instructions + "\n交付前复核并列和缺失的处理，严格遵循本次要求。" };
    const active = async () => (await ctx.sql("SELECT active_version,activation_epoch::int AS epoch FROM monitor_managed_bots WHERE id=$1", [b.id]))[0];
    const before = await active();
    let version;
    try {
      assert.equal(await CARD_FACTS.bot_configure(handler, args), null);
      version = JSON.parse((await HANDLERS.bot_configure(handler, args)).text).version;
    } finally { await db.close(); }
    const v = await until("candidate trial", async () => {
      const [r] = await ctx.sql(`SELECT status,suite_digest,suite->'cases' AS cases,held_at,reason
        FROM monitor_managed_bot_versions WHERE managed_bot_id=$1 AND version=$2`, [b.id, version]);
      return r && (r.held_at || !["CREATING", "CANDIDATE"].includes(r.status)) && r;
    }, { timeout: 240_000 });
    const runs = await ctx.sql(`SELECT kind,status,sample_id,evidence FROM monitor_managed_bot_runs
      WHERE managed_bot_id=$1 AND version=$2 ORDER BY kind`, [b.id, version]);
    const promoted = await active();
    await ctx.log("candidate", v.status, runs.map(r => r.kind + "/" + r.status).join(","));
    const rollback = promoted.active_version === version && await ctx.api("managed-bots/" + b.id + "/rollback", { version: before.active_version });
    return { before, version, miss: b.miss, candidate: v, runs, promoted, rollback: rollback?.status, after: await active() };
  } },
  { id: "REPLAY", async run(ctx) {
    // Exercise the real local sample builder on an injected miss. Only the derived, verified
    // synthetic table may start a new task. Never send the original sample or its workspace.
    const { Pool } = await import("pg");
    const { MonitorDatabase } = await import("../../../server/monitor/store/database.ts");
    const { ensureEquivalents } = await import("../../../server/monitor/managed-bots/activation.ts");
    const [source] = await ctx.sql(`SELECT organization_id AS "organizationId",project_id AS "projectId",user_id AS "userId",id,capability
      FROM monitor_managed_bot_samples WHERE kind='miss' AND replay_use='origin_only' AND source_task_id IS NOT NULL
      ORDER BY created_at LIMIT 1`);
    assert(source, "run S2 or L13 before REPLAY");
    const db = new MonitorDatabase(new Pool({ connectionString: ctx.db.appUrl }));
    try {
      const { organizationId, projectId, userId, capability } = source;
      const scope = { organizationId, projectId, userId };
      for (let i = 0; i < 2; i++) {
        const why = await db.transaction(scope, tx => ensureEquivalents(tx, capability));
        assert(!why.has(source.id), why.get(source.id));
      }
    } finally { await db.close(); }
    const made = await ctx.sql(`SELECT prompt,equivalent,checks FROM monitor_managed_bot_samples
      WHERE equivalent_of=$1 AND replay_use='isolated_replay' AND source_task_id IS NULL AND inputs_path IS NULL`, [source.id]);
    assert.equal(made.length, 1);
    const { prompt, equivalent, checks } = made[0];
    assert.deepEqual(equivalent.verified, ["wrong_fails", "right_passes", "order_free"]);
    const at = prompt.lastIndexOf("\n逐组去重结果：");
    assert(at > 0);
    const block = prompt.slice(at + 1), lines = block.split("\n");
    const [key, field, direction, tie, blank] = lines[2].split("|");
    assert.equal(lines[1], "客户|比较列|取值|并列序号|缺失范围");
    assert(key && field && blank);
    const expected = expectedRows({ keys: ["客户"], field, latest: direction === "最新", highSeq: tie === "大", whole: blank === "整组" }, table(lines.slice(4)));
    const text = "交办：请按下面的逐组规则去重，输出行标。\n" + block;
    const turn = await say(ctx, text);
    const [t] = await tasksAfter(ctx, turn);
    const done = await settle(ctx, t.id);
    const path = checks[0].path;
    const shot = await resultShot(ctx, t.id, "REPLAY-result", { path, wait: TOLD.includes(done.status) });
    const c = await chain(ctx, t.id);
    const live = done.workspace_path && await fileSha(join(done.workspace_path, path));
    const accepted = c.results.findLast(r => r.verdict === "PASSED")?.checks.find(k => k.path === path && k.sha256);
    return row(c, { equivalent, generated: made.length, expected, actualDiff: live ? compare(live.text, expected) : ["missing"],
      received: shot.received, sha_at_acceptance: accepted?.sha256, sha_at_delivery: live?.sha256, screenshot: shot.file });
  } },
  ...["S8", "S8tsv"].map(id => ({ id, async run(ctx) {
    // The same hand-over sent twice while open, then once more after it is done, then "再做一份".
    const rows = S1_TABLE.map(l => l.replace(/X(\d)/, "K$1"));
    if (id === "S8tsv") rows.push("丁|K7|1|2026-12-05T10:00Z|");
    const text = id === "S8tsv" ? handText(POLICY, rows).replaceAll("|", "\t") : handText(POLICY, rows);
    const first = await say(ctx, text);
    const [t] = await tasksAfter(ctx, first);
    const again = await say(ctx, text);
    await settle(ctx, t.id);
    await until("result told", async () => (await ctx.sql(`SELECT 1 FROM monitor_reminders WHERE task_id=$1 AND kind='RESULT'`, [t.id])).length, { timeout: 60_000 });
    const after = await say(ctx, text);
    await routed(ctx, after);
    const beforeCopy = await ctx.sql("SELECT id FROM monitor_tasks WHERE created_at >= $1", [first.t0]);
    const more = await say(ctx, "这个再做一份");
    const copy = await until("another task for 再做一份", async () => (await ctx.sql(
      "SELECT id FROM monitor_tasks WHERE parent_chat_id=$1 AND created_at >= $2 AND id<>$3 ORDER BY created_at LIMIT 1",
      [more.chat_id, more.t0, t.id]))[0]);
    const againDone = await settle(ctx, copy.id);
    const shot = await resultShot(ctx, copy.id, id + "-copy", { wait: TOLD.includes(againDone.status) });
    const file = againDone.workspace_path && await fileSha(join(againDone.workspace_path, "result.json"));
    const copyDiff = file ? compare(file.text, expectedRows(RULE, table(rows))) : ["no result.json"];
    const tasks = await ctx.sql(`SELECT receipt,status,request_id,created_at FROM monitor_tasks WHERE created_at >= $1 ORDER BY created_at`, [first.t0]);
    const replies = await ctx.sql(`SELECT id,left(answer,120) AS answer FROM monitor_chat_turns WHERE id=ANY($1)`, [[first.id, again.id, after.id, more.id]]);
    const told = await ctx.sql(`SELECT count(*)::int AS n FROM monitor_reminders WHERE task_id=$1 AND kind='RESULT'`, [t.id]);
    const c = await chain(ctx, copy.id);
    return { taskId: t.id, beforeCopy: beforeCopy.length, copyDiff, received: shot.received, copySha: file?.sha256,
      acceptedSha: c.results.findLast(r => r.verdict === "PASSED")?.checks.find(k => k.path === "result.json" && k.sha256)?.sha256,
      copyChecked: c.rowSelection, turns: { first: first.id, again: again.id, afterDone: after.id, more: more.id }, tasks, replies, resultReminders: told[0].n,
      requestKeyMax: Math.max(...tasks.map(x => x.request_id.length)),
      rowSelection: (await chain(ctx, t.id)).rowSelection };
  } })),
];
