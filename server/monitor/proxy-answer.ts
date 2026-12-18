// D3 提问经 moni (roles plan): a sub-Bot's question reaches moni first. moni answers it only from three places the
// owner already said things in (the task's requirement text, a preference, a decision pattern already 'auto') and
// must quote the place it used; anything that touches an ALWAYS_CONFIRM action, anything without a source it can be
// checked against, and every question after the third answer on one task goes to the owner. Every answer is told at
// once (D1 NOTICE "替你答了 N 个问题"), shown in the sub-session with its source, and can be put right by the owner
// ("不对", or the D5 revoke card): the owner's answer becomes a new revision and the old one is marked 已作废.
import { randomUUID } from "node:crypto";
import type { ProxyAnswerView } from "../../web/monitor/src/task-contract.ts";
import { ALWAYS_CONFIRM, type AlwaysConfirmAction } from "./authorization.ts";
import type { AnswerSource, ProxiedAnswer } from "./managed-bots/spec.ts";
import { listDecisions } from "./memory/decisions.ts";
import { preferencesFor } from "./memory/preferences.ts";
import { tellNotice } from "./notice-reminders.ts";
import { appendAudit } from "./store/repositories.ts";
import type { StoreTransaction } from "./store/types.ts";
import { assistantName, commandTask } from "./tasks.ts";
import { citable, recordSources, renderSources, squash, subjectProjectOf, taskSources } from "./provenance.ts";

/** Review P2-2: at most this many answers by moni per task; after that every question goes to the owner. */
export const MAX_PROXY = 3;

const owner = (tx: StoreTransaction) => [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId];
const scoped = "organization_id=$1 AND project_id=$2 AND user_id=$3";
const fail = (statusCode: number, message: string): never => { throw Object.assign(new Error(message), { statusCode }); };
const cut = (s: string, n: number) => s.length > n ? s.slice(0, n - 1) + "…" : s;

// Roles review P2-7: two checks, either one sends the question to the owner: these word lists over the question, its
// options and moni's answer (no model), and moni's own "touches" in its reply (spec.ts parseAnswer). A false hit only
// sends a question to the owner (safe side); whatever slips past both still meets the gateway's own card when the
// sub-Bot acts (红线 1).
const TOPICS: Readonly<Record<AlwaysConfirmAction, RegExp>> = {
  "scope.expand": /扩权|权限|授权|目录外|别的目录|其他目录|sudo|管理员|root|chmod|访问.{0,4}(全部|整个|所有)/i,
  "alert.criteria.change": /告警(条件|标准|阈值|规则|线)|提醒(条件|标准|阈值|线|规则)|阈值|报警条件|多少.{0,4}(才|就)(提醒|告警|报警)/,
  "alert.recipient.change": /(通知|提醒|告警|报警).{0,6}(发给|发到|接收|收件|谁)|接收人|收件人|抄送/,
  "code.merge": /合并|合入|并入|\bmerge\b|\bPR\b|拉取请求|推到\s*(main|master|主干|主分支)|\bpush\b.{0,10}\b(main|master)\b/i,
  "production.release": /发布|发版|上线|部署|生产环境|正式环境|线上环境|\brelease\b|\bdeploy\b|\bpublish\b|打\s*tag/i,
  "bot.tools.widen": /(加|开|添|多给).{0,4}工具/,
};
const TOPIC_NAMES: Record<AlwaysConfirmAction, string> = {
  "scope.expand": "扩权限", "alert.criteria.change": "改提醒条件", "alert.recipient.change": "改提醒发给谁",
  "code.merge": "合并代码", "production.release": "上线发布", "bot.tools.widen": "给子 Bot 加工具",
};

/** The ALWAYS_CONFIRM action a question touches, as a plain name, or undefined. Such a question is never answered by moni (红线 1). */
export function alwaysConfirmTopic(question: string, options: readonly string[] = []): string | undefined {
  const text = [question, ...options].join("\n");
  const hit = ALWAYS_CONFIRM.find(a => TOPICS[a].test(text));
  return hit && TOPIC_NAMES[hit];
}

/** Which task revision a proxy answer is for (runner passes it; see answerSources). */
export interface AnswerFor { taskId: string; revision: number; asked?: { title: string; options: readonly string[] } }

/**
 * shortcut: runner.ts calls answerSources(tx, task.spec) without naming the task; until it passes `task` (E-handover
 * wiring), the task is the one whose current requirement is exactly this text and which waits for this answer. Two
 * such tasks: neither is used (no spec source, the owner answers).
 */
async function waitingTask(tx: StoreTransaction, spec: string): Promise<AnswerFor | undefined> {
  const rows = (await tx.query<{ id: string; revision: number; asked: { title?: unknown; options?: unknown } | null }>(`SELECT t.id,t.revision,
      t.native_run->'asked' AS asked FROM monitor_tasks t JOIN monitor_task_revisions r ON r.task_id=t.id AND r.revision=t.revision
    WHERE t.organization_id=$1 AND t.project_id=$2 AND t.user_id=$3 AND r.spec=$4 AND t.native_run ? 'asked' LIMIT 2`, [...owner(tx), spec])).rows;
  const [row] = rows;
  if (rows.length !== 1 || !row) return;
  const title = typeof row.asked?.title === "string" ? row.asked.title : "";
  const options = Array.isArray(row.asked?.options) ? row.asked.options.filter((o): o is string => typeof o === "string") : [];
  return { taskId: row.id, revision: row.revision, ...(title ? { asked: { title, options } } : {}) };
}

/**
 * The three places moni may answer from, as the prompt lists them. P0-01 (design 4.3): the requirement source is the
 * owner's own registered words for this task (provenance.ts), never the requirement text, which mixes in moni's
 * replies and was cut at 4000 characters. A task without registered words (made before this, or by an entry that does
 * not register them) gets no requirement source: moni cannot answer from it. Preferences and decisions are those of
 * the business project the owner named for the task, and with none named only the general ones (no project's).
 */
export async function answerSources(tx: StoreTransaction, spec: string, task?: AnswerFor): Promise<AnswerSource[]> {
  const out: AnswerSource[] = [];
  const target = task ?? await waitingTask(tx, spec);
  const pieces = target ? await taskSources(tx, target.taskId, target.revision) : [];
  const project = subjectProjectOf(pieces);
  if (citable(pieces).length) out.push({ kind: "spec", id: "spec", label: "你交代任务时的原话", text: renderSources(pieces, 4000).text, pieces,
    ...(target?.asked ? { asked: target.asked } : {}) });
  for (const p of (await preferencesFor(tx, project)).slice(0, 30))
    out.push({ kind: "preference", id: p.id, label: `偏好「${cut(p.topic, 60)}」`, text: `${p.topic}：${p.value}` });
  // Only what decisions.ts already decides on the owner's behalf ('auto': three same answers, never ALWAYS_CONFIRM),
  // and only the decisions of this task's project: every pattern names one, so an unknown project borrows none.
  for (const d of (await listDecisions(tx)).items.filter(d => d.streak.ready && !d.alwaysConfirm && d.streak.choice && !!project && d.pattern.project === project).slice(0, 20)) {
    const when = Object.entries(d.pattern.conditions).map(([k, v]) => `${k}=${v}`).join("，");
    out.push({ kind: "decision", id: d.digest.slice(0, 16), label: `以前的决定（${cut(d.pattern.action, 40)}）`,
      text: `${d.pattern.action}${when ? `（${when}）` : ""}：你连续 ${d.streak.count} 次选了「${d.streak.choice}」` });
  }
  return out;
}

export async function proxyCount(tx: StoreTransaction, taskId: string): Promise<number> {
  return (await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM monitor_proxy_answers WHERE ${scoped} AND task_id=$4`,
    [...owner(tx), taskId])).rows[0]!.n;
}

/** Record moni's answer and tell the owner at once (one line per task, "替你答了 N 个问题"). */
export async function recordProxyAnswer(tx: StoreTransaction, input: { taskId: string; revision: number; attempt: number; question: string;
  proxied: ProxiedAnswer; title: string }): Promise<string> {
  const id = randomUUID();
  const { answer, source, quote } = input.proxied;
  await tx.query(`INSERT INTO monitor_proxy_answers (organization_id,project_id,user_id,id,task_id,task_revision,attempt,question,answer,
      source_kind,source_ref,source_label,quote,source_text) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
    [...owner(tx), id, input.taskId, input.revision, input.attempt, cut(input.question, 400), cut(answer, 1000), source.kind, cut(source.id, 100),
      cut(source.label, 200), cut(quote, 200), cut(source.text, 4000)]);
  await tellNotice(tx, { event: "MONI_ANSWERED", target: { type: "task", id: input.taskId, name: input.title }, version: id,
    detail: `问：${cut(input.question, 300)}\n答：${cut(answer, 300)}\n出处：${source.label}「${cut(quote, 100)}」` });
  await appendAudit(tx, { action: "task.question.proxied", objectType: "task", objectId: input.taskId, outcome: "SUCCEEDED",
    details: { proxyId: id, revision: input.revision, attempt: input.attempt, sourceKind: source.kind, sourceRef: source.id } });
  return id;
}

interface Row {
  id: string; task_id: string; task_revision: number; attempt: number; question: string; answer: string; source_kind: AnswerSource["kind"];
  source_ref: string; source_label: string; quote: string; source_text: string; status: "ACTIVE" | "VOID"; corrected: string | null;
  corrected_revision: number | null; created_at: Date; voided_at: Date | null;
}
const view = (r: Row, n: number): ProxyAnswerView => ({
  id: r.id, taskId: r.task_id, revision: r.task_revision, attempt: r.attempt, question: r.question, answer: r.answer, nth: n, max: MAX_PROXY,
  source: { kind: r.source_kind, label: r.source_label, quote: r.quote, text: r.source_text }, status: r.status,
  ...(r.corrected ? { corrected: r.corrected } : {}), ...(r.corrected_revision ? { correctedRevision: r.corrected_revision } : {}),
  at: r.created_at.toISOString(), ...(r.voided_at ? { voidedAt: r.voided_at.toISOString() } : {}),
});

export async function listProxyAnswers(tx: StoreTransaction, taskId: string): Promise<{ items: ProxyAnswerView[] }> {
  const rows = (await tx.query<Row>(`SELECT * FROM monitor_proxy_answers WHERE ${scoped} AND task_id=$4 ORDER BY created_at, id LIMIT 50`,
    [...owner(tx), taskId])).rows;
  return { items: rows.map((r, i) => view(r, i + 1)) };
}

export async function proxyAnswer(tx: StoreTransaction, id: string): Promise<(ProxyAnswerView & { title: string }) | undefined> {
  const r = (await tx.query<Row & { title: string; n: number }>(`SELECT p.*, t.title,
      (SELECT count(*)::int FROM monitor_proxy_answers q WHERE q.organization_id=p.organization_id AND q.project_id=p.project_id
        AND q.user_id=p.user_id AND q.task_id=p.task_id AND (q.created_at, q.id) <= (p.created_at, p.id)) AS n
    FROM monitor_proxy_answers p JOIN monitor_tasks t ON t.organization_id=p.organization_id AND t.project_id=p.project_id
      AND t.user_id=p.user_id AND t.id=p.task_id
    WHERE p.organization_id=$1 AND p.project_id=$2 AND p.user_id=$3 AND p.id=$4`, [...owner(tx), id])).rows[0];
  return r && { ...view(r, r.n), title: r.title };
}

/**
 * "不对": the owner's own answer replaces moni's. It goes the way every answer of the owner goes (a new revision of
 * the task; a running sub-Bot is stopped first and continues its thread), and moni's answer is marked 已作废 (定法 6).
 */
export async function correctProxyAnswer(tx: StoreTransaction, id: string, input: { answer: unknown; requestId: string }) {
  const answer = typeof input.answer === "string" ? input.answer.normalize("NFC").trim() : "";
  if (!answer || answer.length > 1000 || answer.includes("\0")) fail(400, "请写下正确的答案（最多 1000 字）。");
  const row = (await tx.query<Row>(`SELECT * FROM monitor_proxy_answers WHERE ${scoped} AND id=$4 FOR UPDATE`, [...owner(tx), id])).rows[0]
    ?? fail(404, "没有这条代答。");
  if (row.status !== "ACTIVE") fail(409, "这条代答已经改过了。");
  const task = (await tx.query<{ revision: number; status: string }>(`SELECT revision,status FROM monitor_tasks WHERE ${scoped} AND id=$4`,
    [...owner(tx), row.task_id])).rows[0] ?? fail(404, "任务不存在或不可见。");
  if (task.status === "CANCELLED") fail(409, "任务已取消，改答案没有用了；要做就新交代一件事。");
  // The owner's own change of the measure (R3), recorded as actor "person".
  await tx.query("SELECT set_config('app.actor','person',true)");
  const name = await assistantName(tx);
  const message = `你问我：${row.question}\n${name} 替我答的「${row.answer}」不对，作废。\n我的回答：${answer}\n请按这个答案重做这一步。`;
  const out = await commandTask(tx, row.task_id, { requestId: input.requestId, kind: "revise", expectedRevision: task.revision, message });
  // P0-01: the owner's answer is their own words for the new revision; it replaces moni's answer and the clause it
  // quoted, so the same quote cannot answer this again.
  await recordSources(tx, row.task_id, out.task.revision, [{ kind: "proxy_correction", id, speaker: "user", role: "requirement", body: answer,
    supersedes: [`proxy_answer:${id}`, `quote:${squash(row.quote)}`] }]);
  await tx.query(`UPDATE monitor_proxy_answers SET status='VOID',corrected=$5,corrected_revision=$6,voided_at=clock_timestamp()
    WHERE ${scoped} AND id=$4`, [...owner(tx), id, answer, out.task.revision]);
  await appendAudit(tx, { action: "task.question.proxy_corrected", objectType: "task", objectId: row.task_id, outcome: "SUCCEEDED",
    details: { proxyId: id, revision: out.task.revision } });
  return { ...out, proxy: (await proxyAnswer(tx, id))! };
}
