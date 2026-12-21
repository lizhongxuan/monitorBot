import { RESEARCH_NAME, researchOriginSql, researchTaskSql } from "./research-lookup.ts";
import { toolLabel } from "../../web/monitor/src/tool-labels.ts";
import { describeAction } from "../../web/monitor/src/action-text.ts";
import { reviewedCard, type ReviewRow } from "./review-history.ts";
import { taskGoal, taskInstruction } from "./task-handoff.ts";
// 2026-12-17 任务页按工作项（参考 Muse：任务 → 工作项 → 工作项详情）。
// One read model, from records the server already keeps; nothing here is written and nothing is guessed:
// - moni (the main Bot): taking the task, every planning try (and why one could not be used), naming it, the
//   acceptance verdicts, rework decisions, answers it gave a sub-Bot, the cards it put to the owner, the owner's
//   pause / resume / revise, and the result it reported.
// - each sub-Bot: its trial run, every recorded step of every attempt (monitor_task_attempt_steps for an earlier
//   attempt, native_run for the current one: the same steps the sub-session lists), its tool cards and its reports.
// The task list's second line (TaskView.work.latest) and the task page both come from workFor, so they agree.
import { interruptedPlan } from "./plan-outcome.ts";
import type { QueryResultRow } from "pg";
import type { StoreTransaction } from "./store/types.ts";
import type { ChatAction } from "../../web/monitor/src/chat-contract.ts";
import type {
  TaskConfirmationExplain, TaskStepView, TaskWorkView, WorkGroup, WorkItem, WorkLatest, WorkStatus,
} from "../../web/monitor/src/task-contract.ts";
import { stepView, timelineStepsSql, type TimelineSteps } from "./tasks.ts";

/** How many steps of one attempt the task page lists (the newest); the rest are counted as hidden. */
export const WORK_STEPS_MAX = 200;

const cut = (s: string, n: number) => { const t = s.replace(/\s+/g, " ").trim(); return t.length > n ? t.slice(0, n - 1) + "…" : t; };
const firstLine = (s: string | null | undefined) => (s ?? "").split("\n").map(l => l.trim()).find(Boolean) ?? "";
const iso = (d: Date | string) => new Date(d).toISOString();

/**
 * A planning try the validator refused, in plain words (the owner never reads "capability" or "JSON"; the raw
 * problems stay folded under 看原话). Matches the problem texts spec.ts writes.
 */
export function planProblemLine(problems: readonly string[]): string {
  const kinds: [RegExp, string][] = [
    [/模型服务没有登录|登录已过期|登录过期了/, "模型登录已失效或尚未登录"],
    [/subBot\.folder 必须包含任务工作区/, "子 Bot 的工作目录没有包含任务文件夹"],
    [/subBot\.capabilities 的第一个必须等于 capability/, "子 Bot 的首要能力与任务要求不一致"],
    [/brief 最多 4000 字/, "任务简报超过了 4000 字"],
    [/不能只有 file_exists/, "只检查了文件是否存在，还需要检查内容或运行结果"],
    [/JSON|json|解析|代码块/, "回复不是能读的安排"],
    [/title|标题/, "没给这件事起名"],
    [/brief/, "简报没写清要做什么、怎么算做完"],
    [/acceptance|checks|检查|验收|脚本|test_report|file_contains|exit_code|猜|原文/, "验收标准写得不对"],
    [/subBot|name 必填|duty|instructions|capabilit|model|tools|folder|limits|trial|moniTools|temporary|规格|子 Bot/, "子 Bot 的设置写得不对"],
    [/执行端|连接|拒绝/, "执行端没回应"],
  ];
  const hit: string[] = [];
  for (const p of problems) {
    // Older records contain the validator's message, with zero-based check indexes.
    const check = /^acceptance\.checks\[(\d+)\]:\s*(.*)$/s.exec(p);
    const problem = check?.[2] ?? "";
    const position = check ? `第 ${Number(check[1]) + 1} 项验收条件` : "";
    const literal = /^(?:file_contains 的 text|这项检查在找)「(.{1,60})」(?:，它)?在需求和输入文件里都没有原样出现/s.exec(problem);
    const k = literal ? `${position}要求逐字匹配「${cut(literal[1]!, 60)}」，但需求和输入文件中没有这段原文`
      : problem.startsWith("text 需要 1 到 200 字") ? `${position}要匹配的文字必须为 1 到 200 字`
      : problem.includes("脚本有语法错误") ? `${position}的脚本有语法错误，无法运行`
      : kinds.find(([re]) => re.test(p))?.[1] ?? "回复不能用";
    if (!hit.includes(k)) hit.push(k);
  }
  return hit.slice(0, 2).join("；") || "回复不能用";
}

const CARD_TOPIC: Record<string, string> = {
  "scope.expand": "扩大权限", "alert.criteria.change": "改提醒条件", "alert.recipient.change": "改提醒发给谁",
  "code.merge": "合并代码", "production.release": "上线发布", "bot.tools.widen": "给子 Bot 加工具",
};
const COMMAND_TITLE = { pause: "按你的话暂停", resume: "按你的话接着做" } as const;
const COMMAND_STATE: Record<string, [string, WorkStatus]> = {
  ACCEPTED: ["等执行端确认", "waiting"], APPLIED: ["已生效", "done"], REJECTED: ["没执行", "failed"],
  UNKNOWN: ["没确认结果", "failed"], SUPERSEDED: ["被后来的修改取代", "done"],
};

type TaskRow = {
  researched: boolean; main_query: boolean; query_result: string | null;
  id: string; title: string; created_at: Date; updated_at: Date; status: string; summary: string; revision: number; attempt: number;
  owner_kind: "main" | "sub"; managed_bot_id: string | null; kind: string; workspace_path: string | null;
  watch_state: { runs?: number; lastRunAt?: string; lastOk?: boolean; lastDetail?: string; brief?: { at: string }; digest?: { at: string } } | null;
  pending: ChatAction | null; timeline: TimelineSteps; ended_at: Date | null;
  approval: TaskConfirmationExplain | null;
};
type StepsRow = { task_id: string; task_revision: number; attempt: number; managed_bot_id: string | null; timeline: TimelineSteps; ended_at: Date };

/**
 * Work items of these tasks (the member's own; RLS and the owner columns both scope it). full=false (the task list)
 * reads only each attempt's newest step, so the list stays light; the totals are the same either way.
 */
export async function workFor(tx: StoreTransaction, taskIds: readonly string[], mainName: string, full = true): Promise<Map<string, TaskWorkView>> {
  const out = new Map<string, TaskWorkView>();
  if (!taskIds.length) return out;
  const keys = [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId, [...taskIds]];
  const own = "organization_id=$1 AND project_id=$2 AND user_id=$3 AND task_id=ANY($4::uuid[])";
  // The steps of one attempt: all of them (up to WORK_STEPS_MAX newest) on the task page, the last one in the list.
  const limit = full ? WORK_STEPS_MAX : 1;
  const q = <T extends QueryResultRow>(sql: string) => tx.query<T>(sql, keys).then(r => r.rows);
  // One after another: a transaction is one connection (pg warns on queued concurrent queries).
  const tasks = await q<TaskRow>(`SELECT t.id,t.title,t.created_at,t.updated_at,t.status,t.summary,t.revision,t.attempt,t.owner_kind,t.managed_bot_id,t.kind,t.workspace_path,
        t.native_run->'approval' AS approval,
        t.watch_state,t.native_run->'pending' AS pending,${timelineStepsSql("t.native_run->'steps'", limit)} AS timeline,
        ${researchOriginSql} AS researched,t.native_run->>'mainTurn' IS NOT NULL AS main_query,
        ${full ? `(SELECT c.answer FROM monitor_chat_turns c WHERE c.organization_id=t.organization_id
          AND c.project_id=t.project_id AND c.user_id=t.user_id AND c.chat_id=t.parent_chat_id
          AND (c.id=(t.native_run->>'mainTurn')::uuid OR (${researchTaskSql}
            AND t.request_id='follow:'||c.id::text AND c.routing->>'action'='lookup'
            AND c.routing->>'taskId'=t.id::text AND c.routing->>'published'='true')))` : "NULL"} AS query_result,
        NULL::timestamptz AS ended_at
      FROM monitor_tasks t WHERE t.organization_id=$1 AND t.project_id=$2 AND t.user_id=$3 AND t.id=ANY($4::uuid[])`);
  const revisions = await q<{ task_id: string; revision: number; spec: string; created_at: Date }>(`SELECT task_id,revision,left(spec,2000) AS spec,created_at
      FROM monitor_task_revisions WHERE ${own} ORDER BY revision`);
  const plans = await q<{ task_id: string; id: string; task_revision: number; purpose: string; round: number; seq: number; status: string; output: { value?: Record<string, unknown> } | null;
        offline: boolean; error: string | null; created_at: Date; updated_at: Date }>(`SELECT task_id,id,task_revision,purpose,round,seq,status,offline_since IS NOT NULL AS offline,
        CASE WHEN status='DONE' THEN output END AS output,error,created_at,updated_at
      FROM monitor_task_plans WHERE ${own} AND purpose IN ('assign','improve','title') ORDER BY created_at,seq`);
  const attempts = await q<StepsRow>(`SELECT task_id,task_revision,attempt,managed_bot_id,${timelineStepsSql("steps", limit)} AS timeline,ended_at
      FROM monitor_task_attempt_steps WHERE ${own} ORDER BY task_revision,attempt`);
  const reports = await q<{ task_id: string; task_revision: number; attempt: number; status: string; source: string; why: string; why_clipped: number; summary: string; clipped: number; artifacts: Record<string, string>; created_at: Date }>(
      `SELECT task_id,task_revision,attempt,status,source,why,why_clipped,summary,clipped,artifacts,created_at FROM monitor_task_reports WHERE ${own} AND source='block'`);
  const checks = await q<{ task_id: string; task_revision: number; attempt: number; verdict: "PASSED" | "FAILED"; checks: { name: string; ok: boolean; detail?: string }[]; checked_at: Date }>(
      `SELECT task_id,task_revision,attempt,verdict,checks,checked_at FROM monitor_task_acceptance_results WHERE ${own} ORDER BY checked_at`);
  const answers = await q<{ task_id: string; id: string; question: string; answer: string; source_label: string; quote: string; status: string; corrected: string | null;
        created_at: Date; voided_at: Date | null }>(`SELECT task_id,id,question,answer,source_label,quote,status,corrected,created_at,voided_at
      FROM monitor_proxy_answers WHERE ${own} ORDER BY created_at,id`);
  const cards = await q<ReviewRow & { task_id: string; action_digest: string; consumed_at: Date | null }>(
      `SELECT task_id,id,task_revision,action,action_digest,content_digest,state,decision,request,presentation,expires_at,created_at,
        CASE WHEN state='REVOKED' AND decision IS NOT NULL AND decision->>'answeredAt' IS NULL THEN
          (SELECT a.occurred_at FROM audit_log a WHERE a.organization_id=c.organization_id AND a.project_id=c.project_id
            AND a.user_id=c.user_id AND a.object_type='task' AND a.object_id=c.task_id::text
            AND a.action='confirmation.answered' AND a.authorization_ref=c.id::text LIMIT 1)
          ELSE decided_at END AS decided_at,consumed_at,void_reason
      FROM monitor_confirmations c WHERE ${own} ORDER BY created_at`);
  const commands = await q<{ task_id: string; id: string; kind: "pause" | "resume" | "revise"; status: string; requested_at: Date; acked_at: Date | null }>(
      `SELECT task_id,id,kind,status,requested_at,acked_at FROM monitor_task_commands WHERE ${own} AND kind<>'revise' ORDER BY requested_at`);
  const blocked = await q<{ task_id: string; id: string; status: string; tool: string | null; created_at: Date }>(`SELECT task_id,id,status,payload->>'tool' AS tool,created_at
      FROM monitor_setting_asks WHERE ${own} AND kind='tool.blocked' ORDER BY created_at`);
  const results = await q<{ task_id: string; to_status: string; at: Date }>(`SELECT task_id,to_status,max(at) AS at FROM monitor_task_events
      WHERE ${own} AND to_status IN ('DONE','FAILED','CANCELLED') GROUP BY task_id,to_status`);

  // Sub-Bot names (every bot any attempt or plan of these tasks used) and the trial runs of a sub-Bot created for them.
  const bots = (await tx.query<{ id: string; name: string; capability: string; creator_task_id: string | null }>(
    `SELECT id::text AS id,name,capability,creator_task_id::text AS creator_task_id FROM monitor_managed_bots
      WHERE organization_id=$1 AND project_id=$2 AND user_id=$3
        AND (creator_task_id=ANY($4::uuid[]) OR id::text IN (SELECT managed_bot_id FROM monitor_tasks WHERE organization_id=$1 AND project_id=$2
          AND user_id=$3 AND id=ANY($4::uuid[]) AND managed_bot_id IS NOT NULL)
        OR id::text IN (SELECT managed_bot_id FROM monitor_task_attempt_steps WHERE organization_id=$1 AND project_id=$2 AND user_id=$3
          AND task_id=ANY($4::uuid[]) AND managed_bot_id IS NOT NULL)
        OR capability IN (SELECT p.output->'value'->'plan'->>'capability' FROM monitor_task_plans p WHERE p.organization_id=$1 AND p.project_id=$2
          AND p.user_id=$3 AND p.task_id=ANY($4::uuid[]) AND p.purpose='assign' AND p.status='DONE'))`, keys)).rows;
  const trials = (await tx.query<{ managed_bot_id: string; creator: string; status: string; started_at: Date; finished_at: Date | null;
      evidence: { name: string; ok: boolean; detail?: string }[] | null }>(`SELECT r.managed_bot_id::text AS managed_bot_id,b.creator_task_id::text AS creator,
      r.status,r.started_at,r.finished_at,r.evidence FROM monitor_managed_bot_runs r JOIN monitor_managed_bots b ON b.id=r.managed_bot_id
      WHERE r.organization_id=$1 AND r.project_id=$2 AND r.user_id=$3 AND r.kind='trial' AND b.creator_task_id=ANY($4::uuid[]) ORDER BY r.started_at`, keys)).rows;
  const botName = (id: string | null) => bots.find(b => b.id === id)?.name ?? "子 Bot";
  const byCap = (cap: unknown) => bots.find(b => b.capability === cap);
  const of = <T extends { task_id: string }>(rows: T[], id: string) => rows.filter(r => r.task_id === id);

  for (const t of tasks) {
    const moni: WorkItem[] = [];
    // A built-in worker has its own session and steps, but no managed Bot archive.
    const researchKey = "research";
    const subs = new Map<string, { group: WorkGroup }>();
    const sub = (botId: string | null) => {
      // A task the main Bot runs itself (a concurrent session) has its steps under moni.
      if (!botId) return undefined;
      let g = subs.get(botId);
      if (!g) { g = { group: { actor: { kind: "sub", name: botId === researchKey ? RESEARCH_NAME : botName(botId), botId: botId === researchKey ? null : botId }, items: [], attempts: [] } }; subs.set(botId, g); }
      return g.group;
    };
    const into = (botId: string | null) => sub(botId)?.items ?? moni;
    const rev = of(revisions, t.id).map(r => ({ ...r, spec: taskInstruction(r.spec) }));
    // 1. moni takes the task (and every new version of what you asked).
    const first = rev.find(r => r.revision === 1);
    moni.push({ id: "accept", kind: "accept", at: iso(t.created_at), title: "接下这件事", line: cut(firstLine(first?.spec && taskGoal(t.title, first.spec)) || "（没有原话）", 120), status: "done",
      ...(first?.spec ? { detail: { text: first.spec } } : {}) });
    if (t.researched) {
      moni.push({ id: "research", kind: "plan", at: iso(t.created_at), title: `交给${RESEARCH_NAME}`, line: "查询公开资料，核对来源后回到原对话", status: "done" });
      sub(researchKey);
    }
    for (const r of rev.filter(r => r.revision > 1)) moni.push({ id: "revision:" + r.revision, kind: "revise", at: iso(r.created_at),
      title: `按你改的要求重做（第 ${r.revision} 版）`, line: cut(firstLine(r.spec), 120), status: "done", detail: { text: r.spec } });
    // 2. Planning: each try is one item; a refused one says why in plain words, its raw problems folded.
    const taskPlans = of(plans, t.id);
    for (const p of taskPlans) {
      const value = p.output?.value ?? {};
      const at = iso(p.updated_at);
      const n = p.seq;
      if (p.purpose === "title") {
        if (p.status === "DONE" && typeof value === "string") moni.push({ id: "plan:" + p.id, kind: "title", at, title: "给这件事起名", line: cut(String(value), 80), status: "done" });
        continue;
      }
      // SENDING can be just a reservation while all planning slots are busy.
      // Only a sent exchange for this revision can put the task in progress.
      if (p.status === "SENDING" || p.status === "SENT") {
        const kind = p.purpose === "improve" ? "improve" : "plan";
        if (p.task_revision !== t.revision) {
          moni.push({ id: "plan:" + p.id, kind, at, status: "done", title: `第 ${p.task_revision} 版安排已作废`, line: "要求已更新" });
          continue;
        }
        if (p.offline || p.status === "SENDING") {
          const title = p.offline ? "等待助手重新连接" : kind === "improve" ? "等待安排返工" : "等待安排";
          moni.push({ id: "plan:" + p.id, kind, at, status: "waiting", title, line: "" });
          continue;
        }
      }
      if (p.purpose === "improve") {
        const v = value as { kind?: string; message?: string; reason?: string; instructions?: string };
        if (p.status === "DONE") moni.push({ id: "plan:" + p.id, kind: "improve", at, status: "done",
          title: v.kind === "config" ? `验收没过，给子 Bot 换了做法（第 ${p.round} 次返工）` : `验收没过，让子 Bot 返工（第 ${p.round} 次）`,
          line: cut(firstLine(v.kind === "config" ? v.reason : v.message), 120), detail: { text: (v.kind === "config" ? v.instructions : v.message) ?? "" } });
        else if (p.status === "SENT") moni.push({ id: "plan:" + p.id, kind: "improve", at, status: "running",
          title: `正在想怎么返工（第 ${p.round} 次）`, line: "看验收没过的地方，决定返工还是换做法" });
        else moni.push(refused(p.id, at, `返工方案第 ${n} 次不能用`, p.error));
        continue;
      }
      // assign
      const round = p.round ? `重新设计第 ${p.round} 轮 · ` : "";
      if (p.status === "SENT") { moni.push({ id: "plan:" + p.id, kind: "plan", at, status: "running",
        title: `${round}正在安排怎么做（第 ${n} 次）`, line: "写简报、选子 Bot、定验收标准" }); continue; }
      if (p.status !== "DONE") {
        const reason = p.status === "INVALID" ? "方案未通过检查" : "规划未完成";
        const item = refused(p.id, at, `${round}第 ${n} 次${reason}`, p.error);
        // Only a valid replacement plan in the same revision and round resolves this attempt.
        const fixed = taskPlans.find(x => x.purpose === "assign" && x.task_revision === p.task_revision &&
          x.round === p.round && x.seq > n && x.status === "DONE" && x.output?.value?.plan);
        if (fixed) {
          item.title += "（已修正）";
          const nextRound = taskPlans.find(x => x.purpose === "assign" && x.task_revision === p.task_revision && x.round > p.round);
          const result = checks.findLast(c => c.task_id === t.id && c.task_revision === p.task_revision &&
            c.checked_at >= fixed.updated_at && (!nextRound || c.checked_at < nextRound.created_at));
          item.detail = { ...item.detail, text: `第 ${fixed.seq} 次方案通过了检查。`,
            ...(result?.checks.length ? { checks: result.checks } : {}) };
        }
        moni.push(item);
        continue;
      }
      if (typeof value.ask === "string") { moni.push({ id: "plan:" + p.id, kind: "plan_ask", at, status: "done",
        title: "信息不够，回主会话问你", line: cut(value.ask, 120), detail: { text: value.ask } }); continue; }
      const plan = (value.plan ?? {}) as { brief?: string; title?: string; capability?: string; checks?: { kind?: string; path?: string; text?: string }[] };
      const spec = value.spec as { name?: string } | null | undefined;
      // A proposed bot may fail its trial. Only the last candidate of a bound
      // revision was given the task, even if both candidates had the same name.
      const replaced = taskPlans.some(x => x.purpose === "assign" && x.task_revision === p.task_revision && x.round > p.round);
      const bound = p.task_revision === t.revision && t.owner_kind === "sub" ? t.managed_bot_id
        : attempts.find(a => a.task_id === t.id && a.task_revision === p.task_revision)?.managed_bot_id;
      const who = bound && !replaced ? botName(bound) : spec?.name ?? byCap(plan.capability)?.name ?? "子 Bot";
      const title = bound && !replaced ? `写好简报，交给「${who}」${spec ? "（新建）" : ""}`
        : spec ? `准备试跑「${who}」` : `准备交给「${who}」`;
      moni.push({ id: "plan:" + p.id, kind: "plan", at, status: "done", title,
        line: cut(firstLine(plan.brief).replace(/^要做什么：/, "") || plan.title || "", 120),
        detail: { ...(plan.brief ? { text: plan.brief } : {}),
          ...(plan.checks?.length ? { raw: plan.checks.map(c => [c.kind, c.path, c.text].filter(Boolean).join(" · ")).slice(0, 16) } : {}) } });
    }
    // 3. The trial of a sub-Bot created for this task (its own first run, before the task reaches it).
    const revisionStart = rev.find(r => r.revision === t.revision)?.created_at ?? t.created_at;
    for (const r of trials.filter(r => r.creator === t.id)) {
      const ok = r.status === "PASSED", live = r.status === "RUNNING";
      const trial = { id: "trial:" + r.managed_bot_id + ":" + iso(r.started_at), kind: "trial" as const, at: iso(r.finished_at ?? r.started_at) };
      if ((live || r.status === "SENDING") && r.started_at < revisionStart) {
        into(r.managed_bot_id).push({ ...trial, status: "done", title: "旧版试跑已作废", line: "要求已更新" });
        continue;
      }
      if (r.status === "SENDING") {
        into(r.managed_bot_id).push({ ...trial, status: "waiting", title: "等待试跑", line: "" });
        continue;
      }
      into(r.managed_bot_id).push({ ...trial,
        status: live ? "running" : ok ? "done" : "failed", title: live ? "正在试跑" : ok ? "试跑通过" : "试跑没通过",
        line: live ? "先做一个样例，过了才接这件事" : (r.evidence ?? []).filter(c => !c.ok).map(c => c.name).join("；") || `${(r.evidence ?? []).length} 项检查通过`,
        ...(r.evidence?.length ? { detail: { checks: r.evidence } } : {}) });
    }
    // 4. Steps of every attempt: earlier ones as recorded when they ended, the current one live.
    const executor = t.researched && t.revision===1 && !t.managed_bot_id ? researchKey : t.owner_kind === "sub" ? t.managed_bot_id : null;
    const runs: StepsRow[] = [...of(attempts, t.id),
      ...(t.timeline.count ? [{ task_id: t.id, task_revision: t.revision, attempt: t.attempt, managed_bot_id: executor,
        timeline: t.timeline, ended_at: t.updated_at }] : [])];
    const live = t.status === "RUNNING" && !t.pending;
    if (live) sub(executor); // The executor may have started but not reported its first step yet.
    for (const a of runs) {
      const { items: steps, count } = a.timeline;
      if (!count) continue;
      const g = sub(a.managed_bot_id ?? (a.task_revision === 1 && t.researched ? researchKey : null));
      g?.attempts!.push({ attempt: a.attempt, steps: count, hidden: count - steps.length });
      const current = a.task_revision === t.revision && a.attempt === t.attempt;
      steps.forEach(({ entry: raw, position: index }, i) => {
        const s = stepView(raw);
        if (!s) return;
        // Only an unfinished operation can be live. Receipts and progress messages are already recorded facts.
        const running = current && live && i === steps.length - 1 && (s.tool || s.target) && (!s.result || s.result === "未记录结果");
        const status = s.result === "失败" || s.result === "部分失败" ? "failed" : running ? "running" : "done";
        (g?.items ?? moni).push(stepItem(s, `step:${a.task_revision}:${a.attempt}:${index}`, a.attempt, !!stepLineId(raw), status));
      });
    }
    // 5. What the sub-Bot said about an attempt (its word, not the verdict).
    for (const r of of(reports, t.id)) {
      if (r.status === "none") continue;
      const botId = runs.find(a => a.task_revision === r.task_revision && a.attempt === r.attempt)?.managed_bot_id ?? (t.owner_kind === "sub" ? t.managed_bot_id : null);
      const said = r.status === "done" ? "汇报：做完了" : r.status === "blocked" ? "执行受阻" : "问了一个问题";
      const files = Object.entries(r.artifacts ?? {}).map(([label, path]) => ({ label, path: String(path) }));
      into(botId).push({ id: `report:${r.task_revision}:${r.attempt}`, kind: "report", at: iso(r.created_at), attempt: r.attempt,
        status: r.status === "blocked" ? "failed" : "done", title: said, line: cut(r.status === "done" ? r.summary : r.why || r.summary, 120),
        // The block keeps 300 / 500 characters; what was cut is said, and the whole text is in the sub-session.
        detail: { text: [r.why && r.why + clippedNote(r.why_clipped), r.summary && r.summary + clippedNote(r.clipped)].filter(Boolean).join("\n\n"),
          ...(files.length ? { files } : {}), selfReported: true } });
    }
    // 6. The server's verdict on each attempt, and a check running now.
    let currentBlocker: string | undefined;
    for (const c of of(checks, t.id)) {
      const passed = c.verdict === "PASSED";
      const failed = c.checks.filter(x => !x.ok);
      const report = !passed && of(reports, t.id).find(r =>
        r.task_revision === c.task_revision && r.attempt === c.attempt && r.status === "blocked");
      const reason = report && report.why ? report.why + clippedNote(report.why_clipped) : "";
      if (reason && c.task_revision === t.revision && c.attempt === t.attempt) currentBlocker = cut(reason, 120);
      const gaps = failed.map(x => [x.name, firstLine(x.detail)].filter(Boolean).join("，")).join("；");
      moni.push({ id: `check:${c.task_revision}:${c.attempt}`, kind: "check", at: iso(c.checked_at), attempt: c.attempt,
        status: passed ? "done" : "failed",
        title: passed ? `验收通过（${c.checks.length} 项）` : reason ? "暂时无法完成" : failed.length ? `还有 ${failed.length} 项未通过` : "验收未通过",
        line: passed ? "已按要求逐项核对" : cut(reason || gaps, 120),
        detail: { checks: c.checks, ...(reason ? { text: reason } : {}) } });
    }
    if (t.status === "CHECKING") moni.push({ id: "check:now", kind: "check", at: iso(t.updated_at), status: "running", title: "正在验收", line: "按验收标准查做出来的东西，不看子 Bot 自己怎么说" });
    // 7. moni's answers for the sub-Bot.
    for (const a of of(answers, t.id)) moni.push({ id: "answer:" + a.id, kind: "answer", at: iso(a.created_at), status: "done",
      title: a.status === "VOID" ? "替你答的被你改了" : "替你答了子 Bot 的问题", line: cut(`问：${a.question} 答：${a.status === "VOID" && a.corrected ? a.corrected : a.answer}`, 120),
      detail: { text: `子 Bot 问：${a.question}\n${mainName} 答：${a.answer}\n出处：${a.source_label}「${a.quote}」` + (a.status === "VOID" ? `\n你改成：${a.corrected ?? ""}` : ""),
        ...(a.status === "ACTIVE" ? { proxyId: a.id } : {}) } });
    // 8. Cards put to the owner. A tool permission is the sub-Bot's step; every other card is moni asking (D3: a sub-Bot never asks you itself).
    const now = Date.now();
    for (const c of of(cards, t.id)) {
      const open = c.state === "PENDING" && c.expires_at.getTime() > now;
      const pending = open && t.pending && t.pending.id === c.action_digest ? t.pending : null;
      if (open && c.action === "rework.extend") {
        moni.push({ id: "card:" + c.id, kind: "card", at: iso(c.created_at), status: "failed",
          title: "已停止自动返工", line: pending?.kind === "question"
            ? [pending.plain || currentBlocker || firstLine(pending.detail) || pending.title, c.presentation?.context].filter(Boolean).join(" · ") : "未通过验收" });
        continue;
      }
      const state = open ? "open" : c.state === "REVOKED" ? "voided" : c.state === "EXPIRED" || (["PENDING", "APPROVED"].includes(c.state) && c.expires_at.getTime() <= now) ? "expired"
        : c.state === "DENIED" || c.decision?.behavior === "deny" ? "rejected" : "approved";
      const topic = CARD_TOPIC[c.action];
      const review = reviewedCard(c, topic, c.task_revision === t.revision ? t.approval : null, now);
      const answered = review?.deliveryIssue ?? (review?.question ? (review.behavior === "answer" ? "已回答" : "已选择不回答")
        : { approved: "你同意了", rejected: "你没同意", expired: review ? "同意后已过期" : "过期没答", voided: "作废了", open: "待回复" }[state]);
      const permission = pending?.kind === "permission" ? describeAction(pending.tool, pending.input, botName(t.managed_bot_id)) : undefined;
      const ask = pending?.kind === "question" ? c.presentation?.title ?? pending.card?.title ?? pending.title : undefined;
      const title = c.action === "tool.permission" ? (open ? permission?.checkScript ? "等你允许运行检查脚本" : "等你确认这次操作" : toolLabel(review?.tool ?? "") ?? "操作授权") : topic ? `要你点头：${topic}` : ask ? `问你：${ask}` : "问你一件事";
      const reason = c.void_reason ?? review?.answer;
      const about = c.request?.target ?? (pending?.kind === "question" ? pending.plain ?? firstLine(pending.detail) : permission?.headline ?? "");
      const item: WorkItem = { id: "card:" + c.id, kind: "card", at: iso(open ? c.created_at : c.consumed_at ?? c.decided_at ?? c.created_at),
        status: open ? "ask" : state === "rejected" || review?.deliveryIssue ? "failed" : "done",
        title: cut(title, 80), line: open ? cut(about, 120) || "在下面直接答" : answered + (reason ? " · " + cut(reason, 80) : ""),
        detail: { card: { state, ...(reason ? { reason } : {}), ...(open ? { confirmationId: c.id } : {}), ...(review ? { review } : {}) } } };
      (c.action === "tool.permission" ? into(t.owner_kind === "sub" ? t.managed_bot_id : null) : moni).push(item);
    }
    for (const b of of(blocked, t.id)) into(t.owner_kind === "sub" ? t.managed_bot_id : null).push({ id: "blocked:" + b.id, kind: "card", at: iso(b.created_at),
      status: b.status === "OPEN" ? "ask" : "done", title: `要用的工具「${toolLabel(b.tool ?? "") ?? b.tool ?? "?"}」被你关了`, line: b.status === "OPEN" ? "打开它，或让它换个做法" : "你已经答了" });
    // 9. Your pause / resume (a revise is its own version above).
    for (const c of of(commands, t.id)) {
      const [state, status] = COMMAND_STATE[c.status] ?? ["没确认结果", "failed"];
      moni.push({ id: "command:" + c.id, kind: "command", at: iso(c.acked_at ?? c.requested_at), status, title: COMMAND_TITLE[c.kind as "pause" | "resume"], line: state });
    }
    // 10. Recurring checks and daily deliveries.
    const w = t.watch_state;
    const daily=w?.brief ?? w?.digest;
    if (t.kind === "monitor" && w?.runs) moni.push({ id: "watch", kind: "check", at: w.lastRunAt ?? iso(t.updated_at), status: w.lastOk === false ? "failed" : "done",
      ...(daily ? {
        title: w.lastOk === false ? "暂时无法发送简报" : w.brief ? "已送达资料简报" : "已送达提交简报",
        line: w.lastOk === false ? cut(w.lastDetail ?? "", 120) : "每天 " + daily.at + "（北京时间）"
      } : { title: `定时检查了 ${w.runs} 次`, line: cut(w.lastDetail ?? "", 120) || (w.lastOk === false ? "最近一次没过" : "最近一次通过") }) });
    // 11. What moni told you at the end.
    if (["DONE", "FAILED", "CANCELLED"].includes(t.status) && !(daily && t.status === "DONE")) {
      // Earlier versions used the retry limit for every failure, even if the model never started.
      const stoppedPlan = t.status === "FAILED" && /^(主 Bot )?6 次都没排出能执行的安排/.test(t.summary)
        ? of(plans, t.id).findLast(p => p.task_revision === t.revision && p.purpose === "assign") : undefined;
      const summary = stoppedPlan?.status === "FAILED" ? interruptedPlan(stoppedPlan.error ?? "") : t.summary;
      // A recovered query's task event records the import time, not when the user received the answer.
      const at = t.main_query ? t.updated_at : of(results, t.id).find(r => r.to_status === t.status)?.at ?? t.updated_at;
      moni.push({ id: "result", kind: "result", at: iso(at), status: t.status === "DONE" ? "done" : "failed",
        title: t.status === "DONE" ? "把结果告诉你" : t.status === "CANCELLED" ? "这件已取消" : "没做成，告诉你了", line: cut(summary, 120),
        detail: { text: t.query_result || summary, ...(t.workspace_path ? { files: [{ label: t.status === "DONE" ? "做好的文件在" : "工作文件夹", path: t.workspace_path }] } : {}) } });
    }
    const order = (a: WorkItem, b: WorkItem) => Date.parse(a.at) - Date.parse(b.at);
    const groups: WorkGroup[] = [{ actor: { kind: "main", name: mainName, botId: null }, items: moni.sort(order) },
      ...[...subs.values()].map(s => ({ ...s.group, items: s.group.items.sort(order) }))];
    // A step past WORK_STEPS_MAX (or not read for the list) still counts: the same number the sub-session shows.
    // The main Bot's own runs have no sub-session attempt headers.
    const hidden = runs.reduce((n, a) => n + a.timeline.count - a.timeline.items.length, 0);
    const total = groups.reduce((n, g) => n + g.items.length, 0) + hidden;
    // The list row's middle line: the item running now (or waiting for you), else the newest item; on a tie
    // (same millisecond) the one listed later, which is the later step of the record.
    let newest: { g: WorkGroup; i: WorkItem } | undefined, active: typeof newest;
    for (const g of groups) for (const i of g.items) {
      if (!newest || Date.parse(i.at) >= Date.parse(newest.i.at)) newest = { g, i };
      if ((i.status === "running" || i.status === "ask") && (!active || Date.parse(i.at) >= Date.parse(active.i.at))) active = { g, i };
    }
    // A title generated after a task ended (and stale running steps) must not replace its outcome.
    const result = moni.find(i => i.kind === "result");
    newest = result ? { g: groups[0]!, i: result } : active ?? newest;
    let latest: WorkLatest | undefined = newest && { actor: newest.g.actor.name, title: newest.i.title, line: newest.i.line, at: newest.i.at, status: newest.i.status };
    // Between calls, show the executor's state after the history without inventing a step or changing counts.
    if (live && !active) {
      const owner = executor ? groups.find(g => g.actor.kind === "sub" && g.actor.botId === (executor === researchKey ? null : executor))! : groups[0]!;
      owner.current = "正在执行";
      latest = { actor: owner.actor.name, title: owner.current, line: "", at: iso(t.updated_at), status: "running" };
    }
    out.set(t.id, { taskId: t.id, revision: t.revision, groups: groups.map(g => g.attempts?.length ? g : (({ attempts: _a, ...rest }) => rest)(g)),
      total, ...(latest ? { latest } : {}) });
  }
  return out;
}

/**
 * A step item ("step:<revision>:<attempt>:<n>") as stored: the sub-session thread and the hashed id of the upstream
 * line it came from, so its tool input / output can be read on demand (the stored step keeps neither, by design).
 * null: no such task for this member. undefined: not a step, or the record has no line id.
 */
export async function stepRecord(tx: StoreTransaction, taskId: string, workId: string): Promise<{ thread: string | null; line: string } | null | undefined> {
  const keys = [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId, taskId];
  const task = (await tx.query<{ thread_id: string | null; revision: number; attempt: number; steps: unknown }>(`
      SELECT CASE WHEN t.native_run->>'mainTurn' IS NOT NULL THEN h.thread_id ELSE t.thread_id END AS thread_id,
             t.revision,t.attempt,t.native_run->'steps' AS steps
      FROM monitor_tasks t
      -- A lookup executes on its originating chat turn. Never fall back to an unrelated task's thread.
      LEFT JOIN monitor_chat_turns c ON c.organization_id=t.organization_id AND c.project_id=t.project_id
        AND c.user_id=t.user_id AND c.chat_id=t.parent_chat_id AND c.id=(t.native_run->>'mainTurn')::uuid
      LEFT JOIN monitor_chats h ON h.organization_id=c.organization_id AND h.project_id=c.project_id
        AND h.user_id=c.user_id AND h.id=c.chat_id
      WHERE t.organization_id=$1 AND t.project_id=$2 AND t.user_id=$3 AND t.id=$4`, keys)).rows[0];
  if (!task) return null;
  const m = /^step:(\d{1,6}):(\d{1,6}):(\d{1,6})$/.exec(workId);
  if (!m) return undefined;
  const [revision, attempt, n] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const steps = revision === task.revision && attempt === task.attempt ? task.steps
    : (await tx.query<{ steps: unknown }>(`SELECT steps FROM monitor_task_attempt_steps WHERE organization_id=$1 AND project_id=$2 AND user_id=$3
        AND task_id=$4 AND task_revision=$5 AND attempt=$6`, [...keys, revision, attempt])).rows[0]?.steps;
  const line = Array.isArray(steps) && stepLineId(steps[n - 1]);
  return line ? { thread: task.thread_id, line } : undefined;
}

function stepLineId(raw: unknown) {
  const id = (raw as { id?: unknown } | null)?.id;
  return typeof id === "string" && /^[a-f0-9]{32}$/.test(id) ? id : undefined;
}

const clippedNote = (n: number) => n > 0 ? `…（已截去 ${n} 字，原文见子会话）` : "";

function refused(id: string, at: string, title: string, error: string | null): WorkItem {
  let problems: string[] = [];
  try { const p = JSON.parse(error ?? "[]"); problems = Array.isArray(p) ? p.map(String) : [String(p)]; } catch { problems = error ? [error] : []; }
  return { id: "plan:" + id, kind: "plan", at, status: "failed", title, line: planProblemLine(problems), ...(problems.length ? { detail: { raw: problems } } : {}) };
}

function stepItem(s: TaskStepView, id: string, attempt: number, recorded: boolean, status: WorkStatus): WorkItem {
  return { id, kind: "step", at: new Date(s.at).toISOString(), attempt, status, title: s.label === "调用工具" && s.tool ? toolLabel(s.tool) ?? s.label : s.label,
    line: cut(s.target || s.summary || (s.result && s.result !== "未记录结果" ? "结果：" + s.result : ""), 120),
    detail: { ...(recorded && (s.tool || s.target || s.result) ? { hasCall: true as const } : {}),
      ...(s.result ? { outcome: s.result } : {}), ...(s.summary ? { text: s.summary } : {}), ...(s.tool ? { tool: s.tool } : {}), ...(s.target ? { target: s.target } : {}) } };
}
