import { canRetryBudget, recordBudgetFailure } from "../task-commitments.ts";
import { recordWatchCommitment, retireWatchCommitment } from "../task-commitments.ts";
import { REQUEST_START, samplePrefix, scopedBrief, taskInstruction } from "../task-handoff.ts";
import { interruptedPlan } from "../plan-outcome.ts";
import { randomUUID } from "node:crypto";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { sandboxDir, sandboxFallback, sandboxAvailable } from "../sandbox.ts";
import { taskBudgetLeft, taskBudgetNote } from "../model-budget.ts";
import type { MonitorDatabase } from "../store/database.ts";
import type { StoreScope, StoredJob, StoreTransaction } from "../store/types.ts";
import { appendAudit, completeJob, enqueueJob, rescheduleJob } from "../store/repositories.ts";
import { bindings, driverKindOf, engines, gatewayServer, memoryOff, native, prefix, verify as verifyUpstream, type Binding, type Upstream } from "../../routes/monitor/native-bots.ts";
import { issueToken, revokeBotTokens } from "../tools/gateway.ts";
import { versionTools } from "../tools/handlers.ts";
import { WIDENING_SUB_TOOLS } from "../tools/registry.ts";
import { requireListed } from "../../routes/monitor/kiro-models.ts";
import { findSend, matchesAction, nativeInspect, nativeSettle, nativeSubmit, type NativeRun } from "../../routes/monitor/native-run.ts";
import { redactSecrets, requestDigest } from "../../routes/monitor/shared.ts";
import {
  authorizationContext, evaluate, existingAccessOnly, taskGrants, permissionAction, requestConfirmation, ensureTaskGrant, taskSandbox, taskWorkspace as taskFolder, type Evaluation,
} from "../authorization.ts";
import { delegationFor, normalizePattern, patternDigest, recordDecision } from "../memory/decisions.ts";
import { briefPreferences } from "../memory/owner-memory.ts";
import { askCardId, blockedRoute, reportRule, verifiedBlocker } from "../ledger/report.ts";
import { NO_ANSWER, openAsk } from "../ledger/ask.ts";
import { reviewSnapshot } from "../review-history.ts";
import { prepareResearch, settleResearch, unavailableEdition } from "../scheduled-research.ts";
import { digestEnabled, prepareDigest, RestrictedRead, settleDigest } from "../github-digest.ts";
import { TASK_WITHHELD, WATCH_ENDED, endWatchIfDue, taskFollow, sameGuard, watchReminder, type FollowBrief, type FollowBaseline } from "../follow-links.ts";
import { CHOICE_CARD_PREFIX, plainFallback } from "../../../web/monitor/src/ledger-contract.ts";
import type { DecisionPattern } from "../../../web/monitor/src/memory-contract.ts";
import {
  getTask, TASK_CARD, cancelTask, DEFAULT_WATCH_MINUTES, enqueueDispatch, enqueueWatch, mainBotId, MANAGED_CREATE, MANAGED_SWEEP, PENDING_TITLE, sendIdOf, TASK_ANSWER, TASK_ASSIGN, TASK_CHECK, TASK_IMPROVE,
  TASK_JOB_MAX_ATTEMPTS, TASK_PLAIN, TASK_TITLE, TASK_WATCH, needsName, UNNAMED_TITLE, type TaskJobPayload, type WatchState,
} from "../tasks.ts";
import type { ChatAction, ChatDecision, QuestionCard } from "../../../web/monitor/src/chat-contract.ts";
import { taskCard, editTaskCard } from "../ledger/task-cards.ts";
import { QUESTION_CARD_GUIDE, readQuestionCard } from "../ledger/question-card.ts";
import { maskToolText } from "../../routes/monitor/shared.ts";
import { isOff, nativeRefusal } from "../tool-prefs.ts";
import type { TaskConfirmationBody } from "../../../web/monitor/src/task-contract.ts";
import {
  acceptedDir, CHANGED_AFTER_CHECK, checkKey, checkName, checksDirOf, freezeCheckFiles, INPUTS_CHANGED, inputChanges, keepAccepted, UNISOLATED, verificationInputs, verify as verifyArtifacts,
  type CheckResult, type Verdict, type VerifyOptions,
} from "./acceptance.ts";
import { ASK_CHECK, selectionClashes, selectionContract, selectionDelivery, selectionName, selectionRepair } from "./selection.ts";
import { selectionForTask, selectionRuleWords, selectionTable } from "./selection-input.ts";
import { authorizedScope, inputText, sampleWorkspace, sourceListing, taskWorkspace } from "./scope.ts";
import { PLANNER_SOUL, plannerOf, routerOf } from "./planner.ts";
import { inputInstructions, type TaskInput } from "../task-inputs.ts";
import { policyVersion } from "../assistant-policy.ts";
import { accessVersion, methodPrompt, readMethodReview, reviewedBrief, type MethodReview } from "./method-review.ts";
import { failedItems, FALLBACK_NOTE, manifestStale, lessonBrief, NO_LESSONS, recordReworkLesson, retireLessons, scorecardWords, type LessonManifest } from "./lessons.ts";
import { activate, caseRunnable, caseSendId, copyFrozenInputs, freezeSuite, INPUT_WORDS, recordCaseNotRun, rollbackTo, snapshotInputsChecked } from "./activation.ts";
import {
  extractJson, answerPrompt, guessedTexts, improvePrompt, triageProblems, OWNER_REQUIREMENTS_BRIEF, parseAnswer, parseImprovement, parsePlain, parsePlan, parseTitle, plainPrompt, planPrompt, titlePrompt, soulOf, specHash, upstreamModel, validateSpec, within,
  type Check, type CheckFile, type ExistingBot, type ModelChoice, type Plan, type ProxiedAnswer, type SubBotSpec,
} from "./spec.ts";
import { alwaysConfirmTopic, answerSources, MAX_PROXY, proxyCount, recordProxyAnswer } from "../proxy-answer.ts";
import { subjectProjectOf, taskSources } from "../provenance.ts";

// PA-05 job handlers. task.assign: the main Bot plans the revision (capability,
// sub-Bot spec, acceptance checks); the server reuses or creates the sub-Bot,
// trial-runs it, and only then binds the task. task.check: the independent
// verifier. task.improve: after a failed acceptance the main Bot chooses a
// rework or a new configuration version. managed.sweep: idle and temporary
// permission reclaim. Upstream calls always run outside transactions.

export { MANAGED_JOB_KINDS } from "../tasks.ts";

// signal: the job's lease; a lost lease stops a running check command (R6 P2-14).
// ledger: PA-21 on (MONITOR_LEDGER): a sub-Bot's "blocked" report may send a failed check to the owner.
export interface ManagedDeps { database: MonitorDatabase; origin: string; root: string; sweepEveryMs?: number; signal?: AbortSignal; ledger?: boolean;
  // Tool registry: the gateway URL a version with moniTools gets its own entry for.
  gateway?: string;
  // 飞轮 P1-06: AppConfig.learning (MONITOR_LEARNING). Off: no lesson is written, carried or retired.
  learning: boolean }

// UI P1-1: three tries in one planning thread, then three more in a fresh
// thread (a thread that went wrong tends to stay wrong). Only then does the
// task stop, with a plain line for the owner; the problems stay in the plan rows.
const FRESH_PLAN_SEQ = 4;
const MAX_PLAN_SEQ = 6;
export const PLANNER_REFUSED = "规划助手没能建起来（执行端拒绝：";
const clip = (s: string, n: number) => s.length > n ? s.slice(0, n) + "…）" : s + "）";
export const PLAN_FAILED = `${MAX_PLAN_SEQ} 次都没排出能执行的安排，这件事还没开始做。可以回主对话补充要求后重试。`;
const MAX_WAIT = 720; // ~1 hour of 5 s waits
// R6z (real base, PA-20): 4 made 22 hand-overs plan in six waves (the last started 23 s after the first, after
// the first had finished), so they never ran together. OpenMausBot runs 16 threads per Bot; 12 keeps 4 of the
// main Bot's threads for the main chat and improve rounds.
export const MAX_PLAN_THREADS = 12;
// Shared with the workbench (PA-21 review P0-2): it hides the text box of these choice cards.
const REWORK_CARD = CHOICE_CARD_PREFIX;
const owner = (tx: StoreTransaction) => [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId] as const;

interface TaskRow {
  file_inputs:TaskInput[];
  id: string; receipt: string; status: string; revision: number; holder_seq: string; attempt: number; bot_id: string | null;
  thread_id: string | null; native_run: NativeRun | null; workspace_path: string | null; managed_bot_id: string | null;
  managed_version: number | null; acceptance: string; spec: string; revision_at: Date; chat_id: string | null;
  follow_guard: FollowBaseline | null; kind: "task" | "monitor" | "triage.run"; watch_every_minutes: number | null; watch_until:Date|null; watch_state: WatchState | null; title: string;
}
/** D2: the capability every triage.run task is planned onto (a 核查助手 is built under it when there is none). */
export const TRIAGE_CAPABILITY = "triage";
/** R3 P1-2: the capability every row-checked task is planned onto, whatever the planner calls it. */
export const ROW_SELECTION_CAPABILITY = "row-selection";
interface BotRow { id: string; capability: string; name: string; duty: string; status: string; active_version: number | null;
  creator_task_id: string | null; idle_reclaim_minutes: number; last_used_at: Date }
interface VersionRow { managed_bot_id: string; version: number; upstream_bot_id: string; spec: SubBotSpec; spec_hash: string;
  status: string; parent_version: number | null; temporary_grant: { tools: string[]; expiresAt: string } | null }
interface Exchange { id: string; send_id: string; thread_id: string | null; native_run: NativeRun | null; status: string; errors: number }
interface PlanRow extends Exchange { seq: number; round: number; output: Record<string, unknown> | null; error: string | null }
interface RunRow extends Exchange { kind: string; sample_id: string | null; workspace_path: string | null; started_at: Date }

function payloadOf(job: StoredJob): TaskJobPayload {
  const p = job.payload as Partial<TaskJobPayload>;
  if (typeof p.taskId !== "string" || typeof p.userId !== "string" || !Number.isInteger(p.revision) ||
      !Number.isInteger(p.holderSeq) || !Number.isInteger(p.attempt)) throw new Error("TASK_PAYLOAD_INVALID");
  return p as TaskJobPayload;
}

async function loadTask(tx: StoreTransaction, taskId: string, lock = false): Promise<TaskRow | undefined> {
  return (await tx.query<TaskRow>(`SELECT t.id,t.receipt,t.status,t.revision,t.holder_seq,t.attempt,t.bot_id,t.thread_id,t.native_run,
      t.workspace_path,t.managed_bot_id,t.managed_version,t.acceptance,t.chat_id,r.spec,r.file_inputs,r.created_at AS revision_at,
      t.follow_guard,t.kind,t.watch_every_minutes,t.watch_until,t.watch_state,t.title
     FROM monitor_tasks t JOIN monitor_task_revisions r ON r.task_id=t.id AND r.revision=t.revision
    WHERE t.organization_id=$1 AND t.project_id=$2 AND t.user_id=$3 AND t.id=$4${lock ? " FOR UPDATE OF t" : ""}`, [...owner(tx), taskId])).rows[0];
}

const current = (t: TaskRow | undefined, p: TaskJobPayload, status: string) =>
  !!t && t.revision === p.revision && Number(t.holder_seq) === p.holderSeq && t.status === status;

/** Effective tool scope of a version: its spec, widened only by an unexpired temporary grant. */
export function effectiveTools(v: Pick<VersionRow, "spec" | "temporary_grant">, now = Date.now()) {
  const g = v.temporary_grant;
  const extra = g && Date.parse(g.expiresAt) > now ? g.tools : [];
  return { allow: [...new Set([...v.spec.tools.allow, ...extra])].sort(), deny: v.spec.tools.deny };
}

export function managedProfile(v: VersionRow, now = Date.now()): Binding {
  const soul = soulOf(v.spec);
  const scope = effectiveTools(v, now);
  // Tool registry: a version with moniTools has its own gateway entry (bound to this upstream Bot); fixed with the version.
  const server = v.spec.moniTools?.length ? gatewayServer(v.upstream_bot_id) : undefined;
  return { id: v.upstream_bot_id, name: upstreamName(v.spec, v.version), instanceId: v.spec.model.instanceId, model: v.spec.model.model,
    intensity: v.spec.model.intensity ?? "",
    managed: { toolScope: server ? { allow: [...scope.allow, `mcp:${server}:*`].sort(), deny: scope.deny } : scope, cwd: v.spec.folder,
      soulHash: createHash("sha256").update(soul).digest("hex"), ...(server ? { server } : {}) } };
}
const upstreamName = (spec: SubBotSpec, version: number) => `moni·${spec.name}·v${version}`.slice(0, 40);

async function version(tx: StoreTransaction, botId: string, v: number) {
  return (await tx.query<VersionRow>(`SELECT * FROM monitor_managed_bot_versions WHERE managed_bot_id=$1 AND version=$2`, [botId, v])).rows[0];
}

/** The binding a managed task runs on (task.managed_bot_id + managed_version). */
export async function managedBinding(tx: StoreTransaction, botId: string | null, v: number | null) {
  if (!botId || !v) return;
  const row = await version(tx, botId, v);
  return row && ["ACTIVE", "RETIRED"].includes(row.status) ? managedProfile(row) : undefined;
}

/** Acceptance applies to a revision once the main Bot fixed its checks. */
export async function hasCriteria(tx: StoreTransaction, taskId: string, revision: number) {
  return !!(await tx.query(`SELECT 1 FROM monitor_task_acceptance_criteria WHERE task_id=$1 AND task_revision=$2`, [taskId, revision])).rowCount;
}

/**
 * Flywheel S1 (real base, DeepSeek): a sub-Bot planned onto a plain chat engine (openai-compat) has no file tools in
 * its folder (it said "没有挂载任何文件读写工具"), so every trial failed and the task ended "子 Bot 试跑未通过".
 * Sub-Bots work in a folder, so only engines that act there are offered. Same rows as the executor's CHAT_ROW.
 */
export const CHAT_ONLY_ENGINES = new Set(["openai-compat", "grok", "minimax", "mistral", "cerebras", "groq", "greenference", "modelgo", "meta"]);
export function workEngines<T extends { id: string }>(list: T[], kindOf: (id: string) => string | undefined): T[] {
  const able = list.filter(e => !CHAT_ONLY_ENGINES.has(kindOf(e.id) ?? ""));
  // shortcut: with only chat engines connected the list is kept, and the trial says why it failed; a clearer
  // "connect an agent" card can come when a member really runs that way.
  return able.length ? able : list;
}

async function models(origin: string): Promise<ModelChoice[]> {
  // A first plan after start may wait for Kiro's model list (kiro-models.ts) rather than offer only its default.
  const list = await engines(origin, { waitKiroMs: 20_000 });
  const kinds = new Map<string, string | undefined>();
  for (const e of list) kinds.set(e.id, await driverKindOf(origin, e.id));
  return workEngines(list, id => kinds.get(id))
    .flatMap(e => e.models.flatMap(m => [{ instanceId: e.id, model: m.id }, ...m.levels.map(l => ({ instanceId: e.id, model: m.id, intensity: l }))]));
}

// ----- one request/response exchange with a Bot (plans, trials, samples) -----

// offline: the executor could not be reached at all. The work waits for it
// instead of failing (UI P1-4): nothing was sent, so nothing is lost.
// raw: the reply exactly as the Bot wrote it; text is the owner-facing copy, which may include a note about failed browser access.
type Outcome = { state: "pending"; offline?: true } | { state: "done"; text: string; raw?: string } | { state: "failed"; reason: string };
export const OFFLINE_WAIT = "本机助手服务暂时连不上，恢复后自动继续";
// R6 P2-2: waiting (offline executor, a trial that never ends) is bounded; past it the task ends with a plain line.
export const STALL_LIMIT_MS = 24 * 3_600_000;
export const STALLED = "超过 24 小时没有进展（本机助手服务可能一直连不上），已停止等待。可以回主对话重新交代。";


type Authorize = (action: Extract<ChatAction, { kind: "permission" }>) => Promise<boolean>;
type ReviewGuard = { current: () => Promise<boolean> };

/**
 * R6 P1-5: failures count per exchange (its errors column), not by the claims
 * of the job driving it: one assign or improve job polls a plan, a trial and
 * every sample, so its claim count was past 60 before the second sample and a
 * single transient error rejected a good version.
 */
async function converse(origin: string, ex: Exchange, profile: Binding, message: string, table: "monitor_task_plans" | "monitor_managed_bot_runs",
  db: { database: MonitorDatabase; user: StoreScope },
  save: (patch: { thread?: string; run?: NativeRun }) => Promise<boolean>, authorize?: Authorize, refuseAll = false, review?: ReviewGuard): Promise<Outcome> {
  const failure = async (limit: number, reason: string): Promise<Outcome> => {
    const errors = await db.database.transaction(db.user, tx => tx.query<{ errors: number }>(
      `UPDATE ${table} SET errors=errors+1 WHERE id=$1 RETURNING errors`, [ex.id])).then(r => r.rows[0]?.errors ?? limit);
    return errors < limit ? { state: "pending" } : { state: "failed", reason };
  };
  try {
    if (!ex.native_run) {
      if (ex.thread_id) {
        // A send whose result was never recorded: look for it before sending again.
        const hit = await findSend(origin, ex.thread_id, ex.send_id);
        if (typeof hit === "object") { await save({ run: { since: hit.at, steps: [], request: hit.id, sendId: ex.send_id } }); return { state: "pending" }; }
        // Flywheel P0-08: not proven missing, so not sent again; the exchange ends as a failure it can be retried from.
        if (hit === "unknown") return failure(1, "没能核对这次发出的消息是否已到（记录太长，没翻到），没有重发");
      }
      let withdrawn = false;
      const res = await nativeSubmit(origin, { profile, turnId: ex.send_id, message, thread: ex.thread_id, task: null,
        policyRole: table === "monitor_managed_bot_runs" ? "worker" : review ? "review" : "main",
        ...(review ? { beforeSend: async () => {
          if (!(await review.current())) { withdrawn = true; throw new Error("METHOD_CHANGED"); }
        } } : {}),
        onThread: async thread => { if (!await save({ thread })) throw new Error("EXCHANGE_CHANGED"); } });
      if (withdrawn) return { state: "failed", reason: "本次方法或任务已变更，跳过建议" };
      if (res.status === "WORKING" && "run" in res && res.run) { await save({ thread: res.thread!, run: res.run }); return { state: "pending" }; }
      if ("offline" in res && res.offline) return { state: "pending", offline: true };
      if("refused" in res && res.refused)return {state:"failed",reason:res.answer};
      return failure(10, res.answer ?? "无法发送");
    }
    const call = { profile, thread: ex.thread_id, turnId: ex.send_id, run: ex.native_run, task: null, ...(authorize ? { authorize } : {}),
      ...(refuseAll ? { refuseAll: true } : {}),
      // D10 定法 22: code_write turned off holds for plans, trials and samples too (moni and every sub-Bot).
      refuse: (action: Extract<ChatAction, { kind: "permission" }>) => db.database.transaction(db.user, tx => nativeRefusal(tx, action)) };
    const state = await nativeSettle(origin, call, await nativeInspect(origin, call));
    if (state.status === "READY") return { state: "done", text: state.answer ?? "", ...("raw" in state && typeof state.raw === "string" ? { raw: state.raw } : {}) };
    if (state.status === "WORKING") { if ("run" in state && state.run) await save({ run: state.run }); return { state: "pending" }; }
    if (state.status === "WAITING_APPROVAL") return { state: "failed", reason: "执行中请求了需要确认的操作，未自动批准" };
    return { state: "failed", reason: state.answer ?? "执行失败" };
  } catch (e) {
    if ((e as Error)?.message === "EXCHANGE_CHANGED") return { state: "pending" };
    if (offlineError(e)) return { state: "pending", offline: true };
    // A refusal the executor sent, or anything else that went wrong here, ends after 60 tries.
    return failure(60, "无法连接执行端：" + String((e as Error)?.message ?? e).slice(0, 120));
  }
}

const NETWORK_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "ENOTFOUND", "EHOSTUNREACH", "ENETUNREACH", "ETIMEDOUT", "EPIPE",
  "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET", "UND_ERR_HEADERS_TIMEOUT"]);
/**
 * R6 P2-1: only a failed connection (or a 503 from the executor) is "offline"
 * and waited for. A TypeError, a database error or a malformed reply was also
 * read as offline before and waited forever; now it counts as a failure.
 */
export function offlineError(e: unknown): boolean {
  const err = e as { statusCode?: number; name?: string; code?: string; cause?: { code?: string } };
  if (typeof err?.statusCode === "number") return err.statusCode === 503;
  if (err?.name === "AbortError" || err?.name === "TimeoutError") return true;
  return NETWORK_CODES.has(err?.code ?? "") || NETWORK_CODES.has(err?.cause?.code ?? "") ||
    (err?.name === "TypeError" && /fetch failed/i.test(String((e as Error).message)) && !!err.cause);
}

// ----- upstream sub-Bot lifecycle -----

/** Create the version's upstream Bot (idempotent by id) and read it back. */
async function ensureUpstream(deps: ManagedDeps, user: StoreScope, v: VersionRow): Promise<"ok" | "retry" | { failed: string }> {
  const origin = deps.origin;
  const profile = managedProfile(v);
  const server = profile.managed!.server;
  if (server) {
    // Tool registry: the version's own gateway entry, bound to its upstream Bot (review P0-B), with the version's tools only.
    // It is added switched off first (the add route drops bot) and then bound and switched on.
    if (!deps.gateway) return { failed: "这个子 Bot 要用 MonitorBot 工具，但工具网关没有开（MONITOR_TOOL_GATEWAY）" };
    try {
      const { token } = await deps.database.transaction(user, tx => issueToken(tx, { origin, botId: v.upstream_bot_id, server, role: "sub",
        tools: versionTools(v.spec.moniTools) }));
      const fields = { type: "http", url: deps.gateway, headers: { Authorization: "Bearer " + token } };
      await native(origin, "mcp/servers", { name: server, ...fields, enabled: false }).catch(e => {
        if ((e as { statusCode?: number }).statusCode !== 409) throw e;
      });
      await native(origin, "mcp/servers/" + server, { ...fields, bot: v.upstream_bot_id, enabled: true }, "PUT");
    } catch (e) {
      if ((e as { statusCode?: number }).statusCode === 503 || offlineError(e)) return "retry";
      return { failed: "执行端没接受子 Bot 的工具连接：" + String((e as Error)?.message ?? e).slice(0, 160) };
    }
  }
  const body = { id: v.upstream_bot_id, useDefaults: false,
    settings: { name: profile.name, soul: soulOf(v.spec), approvalMode: "ask", browser: false,
      toolScope: profile.managed!.toolScope, cwd: v.spec.folder },
    modelSelection: upstreamModel(v.spec.model), requireAvailableModel: requireListed(v.spec.model.instanceId, v.spec.model.model) };
  try {
    await native<{ bot: Upstream }>(origin, "bots", body);
  } catch (e) {
    const code = (e as { statusCode?: number }).statusCode;
    if (code === 503) return "retry";
    // R6z: the executor's own words are kept; without them a refused creation could not be told apart.
    if (code !== 409) return { failed: `执行端未接受子 Bot 配置（${code ?? "无状态码"}：${String((e as Error)?.message ?? e).slice(0, 160)}）` };
    // 409: the id already exists (an earlier attempt landed). Accept it only if it is exactly this version.
  }
  try {
    await verifyUpstream(origin, profile, null, "check");
    return "ok";
  } catch (e) {
    return (e as { statusCode?: number }).statusCode === 503 ? "retry" : { failed: "执行端的子 Bot 与登记的配置不一致" };
  }
}

async function deleteUpstream(origin: string, id: string): Promise<boolean> {
  // Its gateway entry, if it had one (best effort: its token is already revoked, and the entry only mounts on this Bot).
  await fetch(origin + "/api/mcp/servers/" + gatewayServer(id), { method: "DELETE", redirect: "error", credentials: "omit",
    signal: AbortSignal.timeout(10_000), headers: { Origin: origin } }).catch(() => undefined);
  try {
    const res = await fetch(origin + "/api/bots/" + encodeURIComponent(id), { method: "DELETE", redirect: "error", credentials: "omit",
      signal: AbortSignal.timeout(10_000), headers: { Origin: origin } });
    return res.ok || res.status === 404;
  } catch { return false; }
}

function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], cell = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (ch === '"') quoted = false; else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") { row.push(cell); cell = ""; }
    else if (ch === "\n") { row.push(cell); rows.push(row); row = []; cell = ""; }
    else if (ch !== "\r") cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

/** Tokens the executor's usage ledger recorded for one thread (today and yesterday, UTC). Unknown -> null. */
export async function threadTokens(origin: string, thread: string | null): Promise<{ input: number; output: number } | null> {
  if (!thread) return null;
  const day = (d: number) => new Date(Date.now() - d * 86_400_000).toISOString().slice(0, 10);
  try {
    const res = await fetch(`${origin}/api/usage.csv?from=${day(1)}&to=${day(0)}`, { redirect: "error", credentials: "omit",
      signal: AbortSignal.timeout(10_000), headers: { Origin: origin } });
    if (!res.ok) return null;
    const [head, ...rows] = parseCsv(await res.text());
    const at = (k: string) => head?.indexOf(k) ?? -1;
    const [t, i, o] = [at("thread"), at("input_tokens"), at("output_tokens")];
    if (t < 0 || i < 0 || o < 0) return null;
    let input = 0, output = 0, found = false;
    for (const r of rows) if (r[t] === thread) {
      const a = r[i]?.trim(), b = r[o]?.trim();
      if (!a || !b || !/^\d+$/.test(a) || !/^\d+$/.test(b)) return null;
      input += Number(a);
      output += Number(b);
      if (!Number.isSafeInteger(input) || !Number.isSafeInteger(output)) return null;
      found = true;
    }
    return found ? { input, output } : null;
  } catch { return null; }
}

// ----- trials and regression samples -----

// R6 P1-7 / 飞轮 P0-07: a miss sample's inputs, snapshotted with a listing (activation.snapshotInputsChecked) and copied
// into a run only when they match the frozen digest (activation.copyFrozenInputs).
// An older miss sample may carry the planner's transcript in its requirement: it runs with the task's own words.
const samplePrompt = (prompt: string) => prompt.startsWith(samplePrefix) ? samplePrefix + taskInstruction(prompt.slice(samplePrefix.length)) : prompt;
export const inputsDir = (taskId: string, revision: number) => join(sandboxDir(), "inputs", taskId, `r${revision}`);
/**
 * Flywheel P0-04: per check of earlier revisions, the files (sha256) it passed on in that revision's PASSED verdict.
 * A verdict lists its checks in the criteria's order (a token-cap line can only follow them).
 */
export function carriedFiles(rows: { checks: Check[]; results: CheckResult[] | null }[]): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const { checks, results } of rows) for (const [i, c] of checks.entries()) {
    const r = results?.[i];
    if (!r?.ok || !r.sha256 || r.name !== checkName(c)) continue;
    const key = checkKey(c);
    if (!out.has(key)) out.set(key, new Set());
    out.get(key)!.add(r.sha256);
  }
  return out;
}

/** P0-2: how a sub-Bot runs tests, builds and git without asking. */
export function sandboxHint(ws: string) {
  const profile = taskSandbox(ws);
  return profile ? `\n\n核对文件优先用文件读取工具。每次运行测试、构建、自检脚本或 git 命令时，在命令前加 \`sandbox-exec -f ${profile} \`（例如 \`sandbox-exec -f ${profile} npm test\`、` +
    `\`sandbox-exec -f ${profile} node .scratch/check.mjs\`），工作目录用 ${ws}。沙箱里只能写这个目录和临时目录，不能联网。不加前缀的命令需要用户确认。` : "";
}

/**
 * R10 (real base, kiro-cli): a sub-Bot put its check script in /tmp and ran long one-line `node -e` / `;`-chained
 * commands. A write outside the task folder always asks, and a command the card cuts short cannot be checked, so it
 * is refused: the work stopped half way. It is told where scratch files go and how to keep a command checkable.
 */
export const SCRATCH_RULE = "\n\n临时文件和自检脚本也写在工作目录里（放在 .scratch/ 子目录），不要写到 /tmp 或工作目录以外：工作目录外的写入每次都要主人同意。" +
  "每条命令只做一件事、写短（不用 ;、&&、管道串起很多步，不用很长的 node -e / python3 -c）：长的检查先用写文件工具写成脚本，再运行它。";
/**
 * P4 (docs/moni提示词-终版.md §2): the sub-Bot's own rules, in every task's first message after the report rule.
 * Not in soulOf: verify compares the upstream soul with its hash (native-bots.ts managedBot), so a new soul would
 * refuse every sub-Bot version made before it.
 */
export const SUB_BOT_RULES = "\n只做这一件。按本版交办的目标和限制完成工作，逐项自检。验收检查只覆盖列出的内容，不能代替其他要求。" +
  "\n区分已生成的产物和已实际生效的操作，后者要有可核对的回执。要求冲突或前提不成立就停下来报告，不要顺手去修，也不要编造结果。" +
  "\n不联系用户，也不把活派给别的 Bot。需要登录、验证码、付款、密钥时，问题里同时写上 sign in / password / payment。" +
  "\n合并、发布、扩权、改告警：不做，遇到了就停下说明。";
// R6 (real base, kiro-cli): without a sandbox every command a trial runs (even an inline check script) asks,
// and nobody can answer a trial's card, so the trial failed. Say so up front.
const runMessage = (prompt: string, ws: string) => `这是一次试跑。${prompt.replaceAll("{workspace}", ws)}\n\n工作目录：${ws}。所有产物写在这个目录里。` +
  (sandboxHint(ws) || "\n\n试跑时没人能点同意：只用文件读写工具完成，不运行命令。");

/**
 * Drive one version through creation and every sample (its trial, then every
 * miss the verifier caught). The first failure rejects the version.
 */
export async function driveVersion(deps: ManagedDeps, user: StoreScope, botId: string, v: number, taskId?: string): Promise<"pending" | "passed" | { failed: string; held?: true }> {
  const { database, origin, signal } = deps;
  let row = await database.transaction(user, tx => version(tx, botId, v));
  if (!row) return { failed: "配置版本不存在" };
  if (["REJECTED", "UNKNOWN", "RECLAIMED"].includes(row.status)) return { failed: "该版本已被拒绝或回收" };
  if (row.status === "ACTIVE" || row.status === "RETIRED") return "passed";
  if (row.status === "CREATING") {
    const made = await ensureUpstream(deps, user, row);
    // UI P1-4: an unreachable executor is waited for; nothing was created yet.
    if (made === "retry") return "pending";
    if (made !== "ok") {
      await database.transaction(user, tx => tx.query(`UPDATE monitor_managed_bot_versions SET status='UNKNOWN',reason=$3
        WHERE managed_bot_id=$1 AND version=$2 AND status='CREATING'`, [botId, v, made.failed]));
      return { failed: made.failed };
    }
    await database.transaction(user, async tx => {
      await tx.query(`UPDATE monitor_managed_bot_versions SET status='CANDIDATE' WHERE managed_bot_id=$1 AND version=$2 AND status='CREATING'`, [botId, v]);
      await appendAudit(tx, { action: "managed_bot.created", objectType: "managed_bot", objectId: botId, outcome: "SUCCEEDED",
        details: { version: v, upstreamBotId: row!.upstream_bot_id, specHash: row!.spec_hash } });
    });
    row = { ...row, status: "CANDIDATE" };
  }
  const profile = managedProfile(row);
  const frozen = await freezeSuite(database, user, botId, v);
  if ("gone" in frozen) return { failed: frozen.gone };
  const stored = await database.transaction(user, tx => tx.query<{ id: string; prompt: string; checks: Check[]; inputs_path: string | null; check_files: CheckFile[] | null }>(
    `SELECT id,prompt,checks,inputs_path,check_files FROM monitor_managed_bot_samples WHERE id=ANY($1::uuid[])`,
    [frozen.suite.cases.filter(c => c.sampleId).map(c => c.sampleId)])).then(r => r.rows);
  for (const c of frozen.suite.cases) {
    // A real sample with a made-up equivalent is run through the equivalent (its own case below).
    if (c.coveredBy) continue;
    const notRun = (why: string) => database.transaction(user, tx => recordCaseNotRun(tx, botId, v, c, why));
    const can = caseRunnable(c);
    if (!can.ok) { await notRun(can.why); continue; }
    const real = stored.find(r => r.id === c.sampleId);
    const s = c.layer === "trial" ? { key: "trial", kind: "trial" as const, sampleId: null, prompt: row.spec.trial.prompt, checks: row.spec.trial.checks,
        inputsPath: null as string | null, files: [] as CheckFile[] }
      : real && createHash("sha256").update(real.prompt).digest("hex") === c.promptDigest && requestDigest(real.checks) === c.checksDigest
        ? { key: c.key, kind: "sample" as const, sampleId: c.sampleId, prompt: samplePrompt(real.prompt), checks: real.checks, inputsPath: real.inputs_path, files: real.check_files ?? [] }
        : undefined;
    if (!s) { await notRun("样本已不在或和冻结时不一致"); continue; }
    // R6 P1-13: a trial or sample whose checks run commands needs the same approval without a sandbox.
    if (taskId && hasCommands(s.checks)) {
      const gate = await unisolatedGate(deps, user, taskId);
      if (gate === "wait") return "pending";
      if (gate !== "ok") return { failed: gate.denied };
    }
    const sendId = caseSendId(row.upstream_bot_id, c.key);
    let run = await database.transaction(user, tx => tx.query<RunRow>(`SELECT * FROM monitor_managed_bot_runs WHERE send_id=$1`, [sendId])).then(r => r.rows[0]);
    if (!run) {
      const id = randomUUID();
      const ws = await sampleWorkspace(deps.root, id).catch(() => undefined);
      if (!ws) { await notRun("无法建立独立的试跑目录，未执行"); continue; }
      if (c.inputs.state === "complete") {
        const copied = await copyFrozenInputs(s.inputsPath!, c.inputs.digest!, ws);
        if (!copied.ok) { await notRun(INPUT_WORDS[copied.state] + "：" + copied.detail); continue; }
      }
      if (s.files?.length) await freezeCheckFiles(ws, 0, s.files);
      await database.transaction(user, tx => tx.query(`INSERT INTO monitor_managed_bot_runs
          (organization_id,project_id,user_id,id,managed_bot_id,version,kind,sample_id,send_id,workspace_path,status)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'SENDING') ON CONFLICT (send_id) DO NOTHING`,
        [...owner(tx), id, botId, v, s.kind, s.sampleId, sendId, ws]));
      run = (await database.transaction(user, tx => tx.query<RunRow>(`SELECT * FROM monitor_managed_bot_runs WHERE send_id=$1`, [sendId]))).rows[0]!;
    }
    if (run.status === "PASSED" || run.status === "UNKNOWN") continue;
    if (run.status === "FAILED") return { failed: await rejectVersion(deps, user, botId, v, s.kind, run.id) };
    const ws = run.workspace_path!;
    const out = await converse(origin, run, profile, runMessage(s.prompt, ws), "monitor_managed_bot_runs", { database, user },
      patch => saveRun(database, user, run!.id, patch), sampleAuthorize(deps, user, botId, v, ws));
    if (out.state === "pending") return "pending";
    const files = s.files?.length ? { checkFiles: { dir: checksDirOf(ws, 0),
      hashes: Object.fromEntries(s.files.map(f => [f.name, createHash("sha256").update(f.content).digest("hex")])) } } : {};
    const verdict = out.state === "done"
      ? await verifyArtifacts(ws, s.checks, run.started_at.getTime(), out.text, { ...files, ...(signal ? { signal } : {}) })
      : { verdict: "FAILED" as const, checks: [{ name: "试跑执行", ok: false, detail: out.reason }] };
    const thread = run.thread_id ?? (await database.transaction(user, tx => tx.query<{ thread_id: string | null }>(
      `SELECT thread_id FROM monitor_managed_bot_runs WHERE id=$1`, [run!.id]))).rows[0]?.thread_id ?? null;
    const tokens = await threadTokens(origin, thread);
    await database.transaction(user, tx => tx.query(`UPDATE monitor_managed_bot_runs SET status=$2,evidence=$3::jsonb,finished_at=clock_timestamp(),
        duration_ms=(extract(epoch from clock_timestamp()-started_at)*1000)::bigint,input_tokens=$4,output_tokens=$5
      WHERE id=$1 AND status IN ('SENDING','RUNNING')`, [run.id, verdict.verdict, JSON.stringify(verdict.checks), tokens?.input ?? null, tokens?.output ?? null]));
    await database.transaction(user, tx => tx.query(`UPDATE monitor_managed_bot_versions SET trial=trial||$3::jsonb WHERE managed_bot_id=$1 AND version=$2`,
      [botId, v, JSON.stringify([{ sample: s.kind, sampleId: s.sampleId, runId: run!.id, verdict: verdict.verdict, checks: verdict.checks }])]));
    if (verdict.verdict === "FAILED") return { failed: await rejectVersion(deps, user, botId, v, s.kind, run.id) };
  }
  const a = await database.transaction(user, async tx => { const r = await activate(tx, botId, v); if (r.state === "activated") await armSweep(tx); return r; });
  if (a.state === "activated" || a.state === "already") return "passed";
  if (a.state === "pending") return "pending";
  return a.state === "held" ? { failed: a.reason, held: true } : { failed: a.reason };
}

/**
 * A trial or sample run asks like any task: a card inside the fixed folder is
 * answered (and audited) the way PA-02 answers a task's card; anything else
 * stays unanswered, which fails the run.
 */
export function sampleAuthorize(deps: ManagedDeps, user: StoreScope, botId: string, v: number, workspace: string): Authorize {
  return action => deps.database.transaction(user, async tx => {
    if (!action.canAllow) return false;
    const parsed = permissionAction(action.tool, action.input);
    const result = evaluate(parsed, { id: botId, revision: v, workspacePath: workspace }, { root: deps.root, grants: [], sandbox: taskSandbox(workspace) });
    if (result.decision !== "auto") return false;
    await appendAudit(tx, { action: "managed_bot.trial.permission.auto", objectType: "managed_bot", objectId: botId, outcome: "ALLOWED",
      details: { version: v, actionId: action.id, tool: action.tool, kind: parsed.kind, paths: (parsed.paths ?? []).map(p => p.path), reason: result.reason } });
    return true;
  });
}

async function saveRun(database: MonitorDatabase, user: StoreScope, id: string, patch: { thread?: string; run?: NativeRun }) {
  const r = await database.transaction(user, tx => tx.query(`UPDATE monitor_managed_bot_runs SET thread_id=coalesce($2,thread_id),
      native_run=coalesce($3::jsonb,native_run),status=CASE WHEN $3::jsonb IS NULL THEN status ELSE 'RUNNING' END
    WHERE id=$1 AND status IN ('SENDING','RUNNING')`, [id, patch.thread ?? null, patch.run ? JSON.stringify(patch.run) : null]));
  return !!r.rowCount;
}

async function rejectVersion(deps: ManagedDeps, user: StoreScope, botId: string, v: number, kind: string, runId: string) {
  return deps.database.transaction(user, async tx => {
    const ev = (await tx.query<{ evidence: CheckResult[] | null }>(`SELECT evidence FROM monitor_managed_bot_runs WHERE id=$1`, [runId])).rows[0]?.evidence ?? [];
    // R8 (real base): the raw check output (a node stack) reached the owner's card; one short line per check, as P2-C does.
    const why = (kind === "trial" ? "试跑未通过：" : "回归样本未通过：") + (ev.filter(c => !c.ok).map(c => `${c.name}（${shortDetail(c.detail) || "失败"}）`).join("；") || "未知");
    const r = await tx.query(`UPDATE monitor_managed_bot_versions SET status='REJECTED',reason=$3 WHERE managed_bot_id=$1 AND version=$2
      AND status IN ('CREATING','CANDIDATE')`, [botId, v, why.slice(0, 500)]);
    if (r.rowCount) {
      // Version 1 never became usable: the capability is free to be designed again.
      await tx.query(`UPDATE monitor_managed_bots SET status='TRIAL_FAILED',updated_at=clock_timestamp() WHERE id=$1 AND status IN ('CREATING','TRIAL')`, [botId]);
      await appendAudit(tx, { action: "managed_bot.version.rejected", objectType: "managed_bot", objectId: botId, outcome: "FAILED", details: { version: v, reason: why.slice(0, 300) } });
    }
    return why;
  });
}

/** One sweep job per member: re-armed when it had stopped because nothing was left. */
export async function armSweep(tx: StoreTransaction, delayMs = 60_000) {
  const dedupeKey = `${MANAGED_SWEEP}:${tx.scope.userId}`;
  const { inserted } = await enqueueJob(tx, { id: randomUUID(), kind: MANAGED_SWEEP, aggregateType: "managed_bot",
    dedupeKey, payload: { userId: tx.scope.userId }, maxAttempts: TASK_JOB_MAX_ATTEMPTS, availableAt: new Date(Date.now() + delayMs) });
  // An immediate sweep (bot_disable, a temporary Bot's expiry: delayMs 0) also brings a later-queued one forward.
  if (!inserted) await tx.query(`UPDATE jobs SET status='QUEUED',available_at=now()+make_interval(secs=>$4::double precision/1000),
      version=version+1,updated_at=now() WHERE organization_id=$1 AND project_id=$2 AND dedupe_key=$3 AND (status IN ('DONE','FAILED')
      OR ($4=0 AND status='QUEUED' AND available_at > now()))`,
    [tx.scope.organizationId, tx.scope.projectId, dedupeKey, delayMs]);
}

/** Roll back: point new tasks at an earlier kept version. Running tasks are untouched. */
export async function rollback(tx: StoreTransaction, botId: string, to: number, options?: { allowWidening?: boolean }) {
  // 飞轮 P0-06: the epoch counts up and every candidate made before expires (activation.ts).
  await rollbackTo(tx, botId, to, options);
}

// ----- main Bot planning -----

async function mainProfile(tx: StoreTransaction, origin: string) {
  const id = await mainBotId(tx, origin);
  return id ? (await bindings(tx, origin)).find(b => b.id === id) : undefined;
}

/**
 * Tool registry L1 (design P1-1, review F6): plans and improve rounds go to a
 * planning Bot with the main Bot's model and no tools, not to the main Bot
 * itself. The main Bot's tool list cost every plan request its bytes, and a
 * tool it reached for there failed the plan (WAITING_APPROVAL). API engines
 * take an empty allow list (no tools at all); CLI engines (kiro, codex, ...)
 * can only narrow MCP servers, so they keep their own native tools and no MCP.
 */
export { PLANNER_SOUL, plannerOf };

/** Only retire a scoped planner after its final state is durable. Never delete a shared or repurposed Bot. */
export async function retirePlanner(origin:string, main:Binding, profile:Binding, thread?:string|null) {
  if(!thread || profile.id===plannerOf(main).id || profile.id===routerOf(main).id || profile.id===main.id)return;
  try {
    const bot=await verifyUpstream(origin,profile,thread,"check");
    if(profile.managed?.shared) {
      const task=bot.tasks.find(t=>t.threadId===thread);
      if(bot.mainThreadId && bot.mainThreadId!==thread && task && !task.busy)
        await native(origin,"bots/"+profile.id+"/tasks/"+thread,{},"DELETE");
      return;
    }
    if(bot.tasks.some(t=>t.busy || (t.threadId!==thread && t.threadId!==bot.mainThreadId)))return;
    await native(origin,"bots/"+profile.id,{},"DELETE");
  } catch { /* An unavailable planner stays isolated. Cleanup must not replay completed work. */ }
}

/**
 * Concurrent attempts may create the same scoped Bot. Never take over an existing, changed Bot on a conflict.
 * The planning, review and public research roles must each use their own verified profile.
 */
export async function ensurePlanner(origin: string, p: Binding, soul: string = PLANNER_SOUL) {
  // A soul the profile does not expect would make a Bot verify refuses on every turn: refuse it before creating anything.
  if (createHash("sha256").update(soul).digest("hex") !== p.managed?.soulHash)
    throw Object.assign(new Error("规划助手的设定和登记的不一致"), { statusCode: 400 });
  try { await verifyUpstream(origin, p, null, "check"); return; } catch (e) { if (offlineError(e)) throw e; }
  const [kind, value] = (p.intensity ?? "").split(":");
  const modelSelection = { instanceId: p.instanceId, model: p.model, ...(kind && value ? { [kind]: value } : {}) };
  const settings = { name: p.name, soul, approvalMode: "ask", toolScope: p.managed!.toolScope,
    ...(p.managed!.guestRead ? { browser:true, browserProfile:"guest", computer:"browser" } : { browser:false }) };
  try {
    // Memory line L3: memoryEnabled is not a create setting (OpenMausBot answers 400); it is PATCHed off once made.
    await native(origin, "bots", { id: p.id, useDefaults: false, settings, modelSelection, requireAvailableModel: requireListed(p.instanceId, p.model) });
  } catch (e) {
    if ((e as { statusCode?: number }).statusCode !== 409) throw e;
    await verifyUpstream(origin, p, null, "check");
    return;
  }
  await memoryOff(origin, p.id);
}

async function existingBots(tx: StoreTransaction): Promise<ExistingBot[]> {
  // D7: the capability's scorecard goes along as words for moni to read; it never picks the sub-Bot by itself.
  const rows = await tx.query<{ capability: string; name: string; duty: string; version: number; spec: SubBotSpec;
    tasks: number | null; first_pass: number | null; reworks: number | null; last_failed_at: Date | null }>(
    `SELECT b.capability,b.name,b.duty,v.version,v.spec,s.tasks,s.first_pass,s.reworks,s.last_failed_at
       FROM monitor_managed_bots b JOIN monitor_managed_bot_versions v ON v.managed_bot_id=b.id AND v.version=b.active_version
       LEFT JOIN monitor_bot_scorecard s ON s.organization_id=b.organization_id AND s.project_id=b.project_id AND s.user_id=b.user_id
        AND s.capability=b.capability
      WHERE b.status='ACTIVE' AND v.status='ACTIVE' AND (b.expires_at IS NULL OR b.expires_at>clock_timestamp()) ORDER BY b.capability`);
  return rows.rows.map(r => ({ capability: r.capability, name: r.name, duty: r.duty, version: r.version, folder: r.spec.folder, tools: r.spec.tools.allow,
    scorecard: scorecardWords({ tasks: r.tasks ?? 0, firstPass: r.first_pass ?? 0, reworks: r.reworks ?? 0, lastFailedAt: r.last_failed_at?.toISOString() ?? null }) }));
}

// R9: answer = the main Bot looking at a sub-Bot's question first (round = the attempt that asked).
// plain (design round 11, migration 075): moni's one line on a "子 Bot 说做不下去" card (round = the card's rework count).
// title (2026-12-17, migration 077): moni names a task from its content (round = the naming try).
type PlanPurpose = "assign" | "improve" | "answer" | "plain" | "title" | "card" | "method";

async function latestPlan(tx: StoreTransaction, taskId: string, revision: number, purpose: PlanPurpose, round: number) {
  return (await tx.query<PlanRow>(`SELECT * FROM monitor_task_plans WHERE task_id=$1 AND task_revision=$2 AND purpose=$3 AND round=$4
    ORDER BY seq DESC LIMIT 1`, [taskId, revision, purpose, round])).rows[0];
}

async function newPlan(tx: StoreTransaction, taskId: string, revision: number, purpose: PlanPurpose, round: number, seq: number, thread: string | null) {
  const id = randomUUID();
  await tx.query(`INSERT INTO monitor_task_plans (organization_id,project_id,user_id,id,task_id,task_revision,purpose,round,seq,send_id,thread_id,status)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'SENDING') ON CONFLICT (task_id,task_revision,purpose,round,seq) DO NOTHING`,
    [...owner(tx), id, taskId, revision, purpose, round, seq, `plan_${id}`, thread]);
}

async function savePlan(database: MonitorDatabase, user: StoreScope, id: string, patch: { thread?: string; run?: NativeRun }) {
  const r = await database.transaction(user, tx => tx.query(`UPDATE monitor_task_plans SET thread_id=coalesce($2,thread_id),
      native_run=coalesce($3::jsonb,native_run),status=CASE WHEN $3::jsonb IS NULL THEN status ELSE 'SENT' END,updated_at=clock_timestamp()
    WHERE id=$1 AND status IN ('SENDING','SENT')`, [id, patch.thread ?? null, patch.run ? JSON.stringify(patch.run) : null]));
  return !!r.rowCount;
}

const correction = (problems: string[]) => `上一条回复不能使用：${problems.join("；")}。请按要求只回复一个 \`\`\`json 代码块。`;

/**
 * Drive the plan exchange one step. Returns the accepted output, "pending",
 * or a failure after MAX_PLAN_SEQ unusable replies.
 */
async function drivePlan<T>(deps: ManagedDeps, user: StoreScope, input: { taskId: string; revision: number; purpose: PlanPurpose; round: number;
  profile: Binding; review?: ReviewGuard; first: () => Promise<string>; parse: (text: string) => Promise<{ ok: T } | { problems: string[] }> })
  : Promise<{ state: "pending"; offline?: true; offlineMs?: number } | { state: "done"; value: T } | { state: "failed"; reason: string; exhausted?: boolean }> {
  const { database, origin } = deps;
  let plan = await database.transaction(user, async tx => {
    const found = await latestPlan(tx, input.taskId, input.revision, input.purpose, input.round);
    if (found) return found;
    await newPlan(tx, input.taskId, input.revision, input.purpose, input.round, 1, null);
    return latestPlan(tx, input.taskId, input.revision, input.purpose, input.round);
  });
  if (!plan) return { state: "pending" };
  if (plan.status === "DONE") return { state: "done", value: plan.output!.value as T };
  if (plan.status === "FAILED" || (plan.status === "INVALID" && plan.seq >= MAX_PLAN_SEQ)) return { state: "failed", exhausted: plan.status === "INVALID", reason: plan.error ?? "主 Bot 未给出可用的安排" };
  if (plan.status === "INVALID") {
    const prev = plan;
    plan = await database.transaction(user, async tx => {
      await newPlan(tx, input.taskId, input.revision, input.purpose, input.round, prev.seq + 1,
        prev.seq + 1 === FRESH_PLAN_SEQ ? null : prev.thread_id);
      return latestPlan(tx, input.taskId, input.revision, input.purpose, input.round);
    });
    if (!plan || plan.status !== "SENDING") return { state: "pending" };
  }
  // R6 P2-15: planning threads on the main Bot are not tasks, so runningSlots never counted them; at most
  // MAX_PLAN_THREADS of this member's plans wait on the main Bot at once (stale ones from stopped tasks do not count).
  if (!plan.native_run) {
    const busy = await database.transaction(user, tx => tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM monitor_task_plans
      WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND status='SENT' AND id<>$4
        AND updated_at > clock_timestamp()-interval '30 minutes'`, [...owner(tx), plan.id])).then(r => r.rows[0]!.n);
    if (busy >= MAX_PLAN_THREADS) return { state: "pending" };
  }
  // The message is only built when it still has to be sent, not on every poll.
  const message = plan.native_run ? "" : !plan.thread_id || plan.seq === 1 || plan.seq === FRESH_PLAN_SEQ ? await input.first() : correction(JSON.parse((await database.transaction(user, tx => tx.query<{ error: string }>(
    `SELECT error FROM monitor_task_plans WHERE task_id=$1 AND task_revision=$2 AND purpose=$3 AND round=$4 AND seq=$5`,
    [input.taskId, input.revision, input.purpose, input.round, plan.seq - 1]))).rows[0]?.error ?? "[]"));
  const p = plan;
  // L1: the plan goes to the tool-less planning Bot. A failure to set it up is counted by converse (its verify fails).
  // Keep corrections in their own exchange. A new revision, reviewer or retry from scratch gets no prior threads.
  const scope=[input.taskId,input.revision,input.purpose,input.round,plan.seq>=FRESH_PLAN_SEQ].join("/");
  const planner = plannerOf(input.profile, await driverKindOf(origin, input.profile.instanceId),
    plan.native_run && !plan.native_run.plannerId ? undefined : scope);
  if (!plan.native_run) {
    // Audit P0-1: a planning Bot the executor refuses ends the plan with the executor's own reason, not six
    // silent retries and "换个说法". An unreachable executor is still waited for (converse sees it).
    const refused = await ensurePlanner(origin, planner).then(() => undefined, e => offlineError(e) ? undefined
      : PLANNER_REFUSED + clip(String((e as Error)?.message ?? e), 160));
    if (refused) {
      await database.transaction(user, tx => tx.query(`UPDATE monitor_task_plans SET status='FAILED',error=$2,updated_at=clock_timestamp() WHERE id=$1`, [p.id, refused]));
      return { state: "failed", reason: refused };
    }
  }
  const out = await converse(origin, p, planner, message, "monitor_task_plans", { database, user }, patch => savePlan(database, user, p.id, patch.run ? {...patch,run:{...patch.run,plannerId:planner.id}} : patch), undefined, true, input.review);
  // R6 P2-2: how long this exchange has been waiting for an unreachable executor.
  const offline = await database.transaction(user, tx => tx.query<{ ms: number | null }>(`UPDATE monitor_task_plans
      SET offline_since=CASE WHEN $2 THEN coalesce(offline_since,clock_timestamp()) END WHERE id=$1
    RETURNING (extract(epoch from clock_timestamp()-offline_since)*1000)::float8 AS ms`, [p.id, out.state === "pending" && !!out.offline]))
    .then(r => r.rows[0]?.ms ?? 0);
  if (out.state === "pending") return out.offline ? { ...out, offlineMs: offline } : out;
  if (out.state === "failed") {
    await database.transaction(user, tx => tx.query(`UPDATE monitor_task_plans SET status='FAILED',error=$2,updated_at=clock_timestamp() WHERE id=$1`, [p.id, out.reason]));
    await retirePlanner(origin,input.profile,planner,p.thread_id);
    return out;
  }
  // Parse the raw plan so display-only notes cannot break its JSON or check script.
  const parsed = await input.parse(out.raw ?? out.text);
  if ("problems" in parsed) {
    await database.transaction(user, tx => tx.query(`UPDATE monitor_task_plans SET status='INVALID',error=$2,updated_at=clock_timestamp() WHERE id=$1`,
      [p.id, JSON.stringify(parsed.problems.slice(0, 12))]));
    if(p.seq>=MAX_PLAN_SEQ || p.seq+1===FRESH_PLAN_SEQ)await retirePlanner(origin,input.profile,planner,p.thread_id);
    return p.seq >= MAX_PLAN_SEQ ? { state: "failed", exhausted: true, reason: "主 Bot 的回复都不可用：" + parsed.problems.slice(0, 3).join("；") } : { state: "pending" };
  }
  await database.transaction(user, tx => tx.query(`UPDATE monitor_task_plans SET status='DONE',output=$2::jsonb,updated_at=clock_timestamp() WHERE id=$1`,
    [p.id, JSON.stringify({ value: parsed.ok })]));
  await retirePlanner(origin,input.profile,planner,p.thread_id);
  return { state: "done", value: parsed.ok };
}

// ----- job plumbing -----

async function wait(deps: ManagedDeps, user: StoreScope, job: StoredJob, delayMs: number, summary?: string, key?: TaskJobPayload) {
  await deps.database.transaction(user, async tx => {
    if (!await rescheduleJob(tx, { jobId: job.id, leaseToken: job.lease_token!, delayMs })) throw new Error("LEASE_LOST");
    if (summary && key) await tx.query(`UPDATE monitor_tasks SET summary=$5 WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4
      AND revision=$6 AND holder_seq=$7 AND summary IS DISTINCT FROM $5`, [...owner(tx), key.taskId, summary, key.revision, key.holderSeq]);
  });
}

/**
 * R6 P1-10: over the member's daily task budget, planning, trials and rework
 * wait (checked again every 10 minutes) and the owner is reminded once a day.
 * Returns true when the job was parked.
 */
/**
 * F1 (round 2): count the member's daily spend and reserve this plan row in ONE transaction under a per-member
 * advisory lock. Two concurrent assigns of the same member serialize on the lock, so the second counts the first's
 * reservation and sees no budget left — the daily cap can no longer be passed by both. Returns the budget as counted.
 */
export async function reserveTaskBudget(database: MonitorDatabase, user: StoreScope, taskId: string, revision: number, round: number, purpose: PlanPurpose):
  Promise<{ used: number; limit: number; left: number }> {
  return database.transaction(user, async tx => {
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [requestDigest(["task-budget", ...owner(tx)])]);
    const b = await taskBudgetLeft(tx);
    if (b.left > 0) await newPlan(tx, taskId, revision, purpose, round, 1, null);
    return b;
  });
}

async function parkedOverBudget(deps: ManagedDeps, user: StoreScope, job: StoredJob, p: TaskJobPayload, round: number, purpose: PlanPurpose): Promise<boolean> {
  const budget = await reserveTaskBudget(deps.database, user, p.taskId, p.revision, round, purpose);
  if (budget.left > 0) return false;
  const note = taskBudgetNote(budget);
  await wait(deps, user, job, 10 * 60_000, note, p);
  await deps.database.transaction(user, async tx => {
    const day = (await tx.query<{ day: string }>("SELECT to_char(clock_timestamp(),'YYYY-MM-DD') AS day")).rows[0]!.day;
    const r = await tx.query(`INSERT INTO monitor_reminders (id,organization_id,project_id,user_id,kind,dedupe_key,task_id,task_revision,title,body)
      VALUES ($1,$2,$3,$4,'RESULT',$5,$6,$7,$8,$9) ON CONFLICT (organization_id,project_id,user_id,dedupe_key) DO NOTHING`,
      [randomUUID(), ...owner(tx), `task-budget:${day}`, p.taskId, p.revision, "今天的任务调用已到上限", note]);
    if (r.rowCount) await appendAudit(tx, { action: "task.budget.exceeded", objectType: "task", objectId: p.taskId, outcome: "DENIED", details: budget });
  });
  return true;
}

async function finish(deps: ManagedDeps, scope: StoreScope, job: StoredJob, result?: unknown) {
  await deps.database.transaction(scope, tx => completeJob(tx, { jobId: job.id, leaseToken: job.lease_token!, ...(result ? { result } : {}) }));
}

/**
 * End the task for this revision without dispatching. Conditional on (revision, holder).
 * summary is what the owner reads; detail (internal reasons) goes to the audit log only.
 */
async function failTask(deps: ManagedDeps, user: StoreScope, job: StoredJob, p: TaskJobPayload, summary: string, from: string, detail?: string, blocker?: "query" | "budget") {
  await deps.database.transaction(user, async tx => {
    if (!await completeJob(tx, { jobId: job.id, leaseToken: job.lease_token! })) throw new Error("LEASE_LOST");
    const r = await tx.query(`UPDATE monitor_tasks SET status='FAILED',summary=$5 WHERE organization_id=$1 AND project_id=$2 AND user_id=$3
      AND id=$4 AND revision=$6 AND holder_seq=$7 AND status=$8`, [...owner(tx), p.taskId, summary.slice(0, 500), p.revision, p.holderSeq, from]);
    if (r.rowCount) await appendAudit(tx, { action: "task.managed.failed", objectType: "task", objectId: p.taskId, outcome: "FAILED",
      details: { revision: p.revision, reason: (detail ?? summary).slice(0, 300),
        ...(deps.learning && blocker ? { reviewItems: [blocker], attempt: p.attempt } : {}) } });
    // 2026-12-17: a task that stopped before moni named it (the model was down) still gets a name from its content.
    if (r.rowCount) await armTitle(tx, p.taskId);
  });
}

export async function processManagedJob(deps: ManagedDeps, scope: StoreScope, job: StoredJob): Promise<void> {
  if (job.kind === TASK_ASSIGN) return assign(deps, scope, job);
  if (job.kind === TASK_CHECK) return check(deps, scope, job);
  if (job.kind === TASK_IMPROVE) return improve(deps, scope, job);
  if (job.kind === TASK_ANSWER) return answer(deps, scope, job);
  if (job.kind === TASK_CARD) return presentCard(deps, scope, job);
  if (job.kind === TASK_PLAIN) return plainLine(deps, scope, job);
  if (job.kind === TASK_TITLE) return nameTask(deps, scope, job);
  if (job.kind === MANAGED_SWEEP) return sweepJob(deps, scope, job);
  if (job.kind === TASK_WATCH) return watch(deps, scope, job);
  if (job.kind === MANAGED_CREATE) return createVersion(deps, scope, job);
  throw new Error("UNKNOWN_JOB_KIND");
}

/**
 * managed.create (tool registry: bot_create, bot_configure): create and trial-run one version no task waits for.
 * Version 1 that fails frees its capability; a later version that fails is rejected and the active one stays.
 */
async function createVersion(deps: ManagedDeps, scope: StoreScope, job: StoredJob) {
  const p = job.payload as { userId?: unknown; botId?: unknown; version?: unknown };
  if (typeof p.userId !== "string" || typeof p.botId !== "string" || !Number.isInteger(p.version)) return finish(deps, scope, job, { invalid: true });
  const user = { ...scope, userId: p.userId };
  const driven = await driveVersion(deps, user, p.botId, p.version as number);
  if (driven === "pending") return wait(deps, user, job, 3_000);
  if (driven !== "passed" && p.version === 1) await deps.database.transaction(user, tx => creationFailed(tx, p.botId as string, driven.failed));
  return finish(deps, scope, job, driven === "passed" ? { passed: true } : { failed: driven.failed.slice(0, 300) });
}

/** One short line about a check run: what failed, or how many passed. */
export function watchDetail(checks: CheckResult[]): string {
  const failed = checks.filter(c => !c.ok);
  // A reminder names the command and what it returned; the sandbox note stays in the evidence.
  const line = (c: CheckResult) => `${c.name.replace(/ 退出码为 -?\d+$/, "")}：${(c.detail ?? "未通过").replace(UNISOLATED + "；", "").replace(/[；;\s]+$/, "")}`;
  return (failed.length ? failed.map(line).join("；") : `${checks.length} 项检查通过`).slice(0, 300);
}

// ----- task.watch: a passed monitor re-runs its frozen commands -----

export const WATCH_MAX_MS = 5 * 60_000;
export const WATCH_UNISOLATED = "这台电脑没有可用的沙箱，为安全起见不再定时重跑子 Bot 写的检查命令（它们会以你的权限、带网络运行）。监控已暂停；装好沙箱后点「继续监控」。";

/** R6 P1-13: pause the monitor with a plain reason and one reminder instead of re-running unisolated code on a timer. */
async function watchUnisolated(deps: ManagedDeps, user: StoreScope, job: StoredJob, p: TaskJobPayload, every: number) {
  await deps.database.transaction(user, async tx => {
    if (!await completeJob(tx, { jobId: job.id, leaseToken: job.lease_token!, result: { unisolated: true } })) throw new Error("LEASE_LOST");
    const locked = await loadTask(tx, p.taskId, true);
    if (!current(locked, p, "DONE")) return;
    const moved = await tx.query(`UPDATE monitor_tasks SET status='PAUSED',holder=NULL,holder_seq=holder_seq+1,summary=$5,
        watch_state=coalesce(watch_state,'{"runs":0}'::jsonb)||jsonb_build_object('paused',true,'lastDetail',$5::text)
      WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4`, [...owner(tx), p.taskId, WATCH_UNISOLATED.slice(0, 300)]);
    if (!moved.rowCount) return;
    await tx.query(`INSERT INTO monitor_reminders (id,organization_id,project_id,user_id,kind,dedupe_key,task_id,task_revision,title,body)
      VALUES ($1,$2,$3,$4,'RESULT',$5,$6,$7,$8,$9) ON CONFLICT (organization_id,project_id,user_id,dedupe_key) DO NOTHING`,
      [randomUUID(), ...owner(tx), `watch-unisolated:${p.taskId}:r${p.revision}`, p.taskId, p.revision,
        `${locked!.title.slice(0, 260)} · 监控已暂停`, WATCH_UNISOLATED]);
    await appendAudit(tx, { action: "task.watch.unisolated_paused", objectType: "task", objectId: p.taskId, outcome: "DENIED",
      details: { revision: p.revision, everyMinutes: every } });
  });
}

/**
 * No Bot is involved: the server re-runs the command checks the main Bot fixed
 * for this revision, in the task folder inside the sandbox, records the result
 * and reminds the owner only when it changes (failed, or recovered).
 */
// A deadline has its own durable job. Do not promise or schedule a later check.
function nextWatchAt(task:TaskRow,every:number) {
  const time=Date.now()+every*60_000;
  return task.watch_until && time>=task.watch_until.getTime() ? null : new Date(time).toISOString();
}

async function expireWatch(tx:StoreTransaction,id:string,learning:boolean) {
  const task=(await tx.query<{status:string}>(`SELECT status FROM monitor_tasks
    WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4 AND kind='monitor'
      AND watch_until<=clock_timestamp() FOR UPDATE`,[...owner(tx),id])).rows[0];
  if (!task) return false;
  if (!["DONE","CANCELLED","FAILED","PAUSING"].includes(task.status))
    await cancelTask(tx,id,{requestId:"deadline:"+id,reason:WATCH_ENDED,learning});
  if (task.status!=="FAILED" && task.status!=="CANCELLED") await endWatchIfDue(tx,id);
  return true;
}

async function watch(deps: ManagedDeps, scope: StoreScope, job: StoredJob) {
  const { database } = deps;
  const end=job.payload as {deadline?:boolean;taskId?:string;userId?:string};
  if (end.deadline && typeof end.taskId==="string" && typeof end.userId==="string") {
    const user={...scope,userId:end.userId};
    const id=end.taskId;
    await database.transaction(user,tx=>expireWatch(tx,id,deps.learning));
    return finish(deps,scope,job,{deadline:true});
  }
  const p = payloadOf(job);
  const user = { ...scope, userId: p.userId };
  const live = (t: TaskRow | undefined) => current(t, p, "DONE") && t!.kind === "monitor" && t!.acceptance === "PASSED" && !t!.watch_state?.paused
    && !t!.watch_state?.ended;
  const ctx = await database.transaction(user, async tx => {
    const task = await loadTask(tx, p.taskId);
    if (!live(task)) return;
    // Liveliness v1 (review P0-2): past the time the owner wrote, the check stops before its commands run again.
    if (await endWatchIfDue(tx, p.taskId)) return;
    const brief=task!.watch_state?.brief;
    if (brief) return {task:task!,brief};
    const digest = task!.watch_state?.digest;
    if (digest) return {task:task!, digest, enabled:await digestEnabled(tx,digest)};
    const criteria = (await tx.query<CriteriaRow>(`SELECT checks,workspace_path,task_revision,frozen_inputs,check_files FROM monitor_task_acceptance_criteria
      WHERE task_id=$1 AND task_revision=$2`, [p.taskId, p.revision])).rows[0];
    return criteria && { task: task!, criteria };
  });
  if (!ctx) return finish(deps, scope, job, { stale: true });
  if (ctx.brief) {
    const due=Date.parse(ctx.task.watch_state!.nextAt!);
    const edition=due>Date.now() ? undefined : await prepareResearch(deps,user,p,ctx.brief,due).catch(()=>unavailableEdition);
    return database.transaction(user,async tx=>{
      const locked=await loadTask(tx,p.taskId,true);
      const lease={jobId:job.id,leaseToken:job.lease_token!};
      const state=locked?.watch_state;
      if (!live(locked) || locked?.attempt!==p.attempt || !state?.brief || state.nextAt!==ctx.task.watch_state?.nextAt) {
        if (!await completeJob(tx,{...lease,result:{stale:true}})) throw new Error("LEASE_LOST");
        return;
      }
      const next=edition ? await settleResearch(tx,p.taskId,p.revision,locked.title,state,edition,Date.now(),job.id) : due;
      if (!await rescheduleJob(tx,{...lease,delayMs:Math.max(1000,next-Date.now())})) throw new Error("LEASE_LOST");
      await recordWatchCommitment(tx,user,p.taskId,p.revision,job.id);
    });
  }
  if (ctx.digest) {
    const due = Date.parse(ctx.task.watch_state!.nextAt!);
    const result = due>Date.now() ? undefined : !ctx.enabled ? {error:"数据源已停用。"} :
      await prepareDigest(database,user,deps.origin,p.taskId+":"+due,ctx.digest,ctx.digest.sha).catch((e:unknown)=>({
        error:e instanceof Error ? e.message.slice(0,200) : "未能读取提交记录。",
        ...(e instanceof RestrictedRead ? {failure:e.failure} : {})}));
    return database.transaction(user, async tx=>{
      const locked = await loadTask(tx,p.taskId,true);
      const lease = {jobId:job.id,leaseToken:job.lease_token!};
      const state = locked?.watch_state;
      if (!live(locked) || locked?.attempt!==p.attempt || !state?.digest || state.runs!==ctx.task.watch_state?.runs) {
        if (!await completeJob(tx,{...lease,result:{stale:true}})) throw new Error("LEASE_LOST");
        return;
      }
      const next = result ? await settleDigest(tx,p.taskId,p.revision,state,result,Date.now(),job.id) : due;
      if (!await rescheduleJob(tx,{...lease,delayMs:Math.max(1000,next-Date.now())})) throw new Error("LEASE_LOST");
      await recordWatchCommitment(tx,user,p.taskId,p.revision,job.id);
    });
  }
  const every = ctx.task.watch_every_minutes ?? DEFAULT_WATCH_MINUTES;
  // R6 P1-13: without a sandbox, code the sub-Bot wrote is not re-run on a timer
  // with this user's rights and network. The owner sees why and can run it by hand.
  if (!sandboxAvailable() && sandboxFallback()) return watchUnisolated(deps, user, job, p, every);
  // R6 P1-11: a re-run gets at most min(interval, 5 min) in total, so a slow
  // monitor cannot hold a check loop for 8 x 600 s.
  const budgetMs = Math.min(every * 60_000, WATCH_MAX_MS);
  const commands = ctx.criteria.checks.filter(c => c.kind === "exit_code" || c.kind === "test_report");
  // Files written by the first run stay valid evidence of the setup; only commands are re-run.
  const { verdict } = await verifyFrozen(ctx.criteria, 0, { deadline: Date.now() + budgetMs, ...(deps.signal ? { signal: deps.signal } : {}) },
    commands.length ? commands : ctx.criteria.checks);
  const ok = verdict.verdict === "PASSED";
  const detail = watchDetail(verdict.checks);
  await database.transaction(user, async tx => {
    const locked = await loadTask(tx, p.taskId, true);
    if (!live(locked) || locked?.watch_state?.runs !== ctx.task.watch_state?.runs || await endWatchIfDue(tx,p.taskId)) {
      if (!await completeJob(tx, { jobId: job.id, leaseToken: job.lease_token!, result: { stale: true } })) throw new Error("LEASE_LOST");
      return;
    }
    const nextAt=nextWatchAt(locked!,every);
    const lease={jobId:job.id,leaseToken:job.lease_token!};
    const saved=nextAt ? await rescheduleJob(tx,{...lease,delayMs:every*60_000}) :
      await completeJob(tx,{...lease,result:{lastBeforeDeadline:true}});
    if (!saved) throw new Error("LEASE_LOST");
    const prev = locked!.watch_state;
    const runs = (prev?.runs ?? 0) + 1;
    const state: WatchState = { runs, changeRun: prev?.lastOk===ok ? prev.changeRun ?? prev.runs : runs, lastRunAt: new Date().toISOString(), lastOk: ok, lastDetail: detail,
      ...(nextAt ? {nextAt} : {}) };
    await tx.query(`UPDATE monitor_tasks SET watch_state=$5::jsonb,summary=$6 WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4`,
      [...owner(tx), p.taskId, JSON.stringify(state), ok ? `监控中：最近一次检查通过，每 ${every} 分钟检查一次` : `监控中：最近一次检查未通过。${detail}`.slice(0, 500)]);
    if (nextAt) await recordWatchCommitment(tx,user,p.taskId,p.revision,job.id);
    else await retireWatchCommitment(tx,user,p.taskId,"done");
    // The same queue row is rescheduled. Preserve each check, even when no alert is needed.
    const changed=prev?.lastOk!==ok;
    await appendAudit(tx, { action: changed ? "task.watch.changed" : "task.watch.checked",
      objectType: "task", objectId: p.taskId, outcome: ok ? "SUCCEEDED" : "FAILED",
      details: { revision: p.revision, runs, ok, jobId:job.id, due:prev?.nextAt } });
    if (!changed) return;
    // The result changed: one reminder, named after the task (PA-15 RESULT reminders carry the task).
    const reminder = watchReminder(p.taskId, p.revision, runs, locked!.title, ok);
    await tx.query(`INSERT INTO monitor_reminders (id,organization_id,project_id,user_id,kind,dedupe_key,task_id,task_revision,title,body)
      VALUES ($1,$2,$3,$4,'RESULT',$5,$6,$7,$8,$9) ON CONFLICT (organization_id,project_id,user_id,dedupe_key) DO NOTHING`,
      [randomUUID(), ...owner(tx), reminder.dedupeKey, p.taskId, p.revision, reminder.title, detail]);
  });
}

export async function enqueueManaged(tx: StoreTransaction, kind: string, input: Omit<TaskJobPayload, "userId">, delayMs = 0) {
  const payload: TaskJobPayload = { ...input, userId: tx.scope.userId };
  await enqueueJob(tx, { id: randomUUID(), kind, aggregateType: "task", aggregateId: input.taskId,
    dedupeKey: `${kind}:${input.taskId}:${input.revision}:${input.holderSeq}:${input.attempt}:${input.round ?? 0}`, payload,
    maxAttempts: TASK_JOB_MAX_ATTEMPTS, ...(delayMs ? { availableAt: new Date(Date.now() + delayMs) } : {}) });
}

// ----- task.assign -----

// R9: { ask } when the main Bot could not tell what to do; nothing is sent to a sub-Bot then.
/**
 * Flywheel S1 (real base r05a): the rework fixed every row, and the task still went to the owner as "返工 2 次仍未
 * 通过验收": the thread's cumulative tokens (both attempts, 130825) were over the sub-Bot's cap (100000), which was
 * pushed as a failed check. A rework can only add tokens, so that check could never pass, and a correct result was
 * withheld. Usage is a cost limit, not correctness: it is recorded and said with the result, never fails it.
 * (Runaway use is stopped where it is spent, by the tool gateway's per-task budget.)
 */
export function overCap(tokens: { input: number; output: number } | null, cap: number | undefined) {
  const used = tokens ? tokens.input + tokens.output : 0;
  return cap && used > cap ? { used, cap, line: `用量超过子 Bot 的上限（${used} / ${cap} tokens）` } : undefined;
}

/** Flywheel S1 (r04): the planner is told up front which file the server judges and in what shape, so its own checks and brief agree. */
function rowCheckNote(kind: string, spec: string): string {
  if (kind === "monitor" || kind === "triage.run") return "";
  const s = selectionForTask(spec);
  // Flywheel S1 (real base r08b): the planner's own check.mjs read "缺失单行核对" as "any empty cell"; it is told the rule the server judges.
  const words = selectionRuleWords(spec);
  return s && "rows" in s ? `\n\n服务端会另加一项独立验收：${selectionContract(s.path)}${words ? "服务端按的规则：" + words : ""}你对 ${s.path} 的检查只写 file_exists 或 ${ASK_CHECK(s.path)}（这条算内容检查），不要判断或猜它的格式和行标，也不要写读它的检查脚本；不要求子 Bot 把需求原文或原表抄进别的文件再去检查；brief 里照这个规则和格式交代。这类活的 capability 固定是 ${ROW_SELECTION_CAPABILITY}（已有就复用，没有就按它写 subBot）。` : "";
}

/** Flywheel P0-19: the row check of this hand-over was installed, did not apply, or could not be read (and why). */
export type SelectionOutcome = "row_selection" | "none" | { unread: string };
type Assigned = { plan: Plan; spec: SubBotSpec | null; selection?: SelectionOutcome } | { ask: string; card?: QuestionCard; selection?: "ask" };

/** R9: the task's line when the main Bot asks the owner instead of sending a task it cannot describe. */
export const ASKED_IN_MAIN = "等你补充";

/** Concurrency round 1: moni's own question on a task it cannot describe yet, answered like a sub-Bot's question card. */
export const planAsk = (key: { taskId: string; revision: number; attempt: number }, question: string, card?: QuestionCard): Extract<ChatAction, { kind: "question" }> =>
  ({ kind: "question", id: askCardId(key), turnId: sendIdOf(key), title: question, plain: question, plainBy: "moni",
    detail: "", options: [], ...(card ? { card } : {}) });

// Never send tokens, confirmation payloads, raw commands or previous executors' grants to the planner.
export const ACCESS_LIMIT = "本版任务只用已有权限。优先用已授权的来源和已有材料，普通读取未获授权就跳过。不要申请新权限、转成提问或绕开限制。目标和验收标准不变，仍有缺口时保留已完成部分并报告阻碍与影响。";

async function currentAccess(tx: StoreTransaction, taskId: string, revision: number) {
  const active = (await taskGrants(tx, taskId)).filter(g => g.state === "active" && g.revision === revision);
  const lines = active.slice(0, 10).map(g => JSON.stringify({
    scope: "readKey" in g.scope ? { 已授权相同读取: g.scope.target } : g.scope, expiresAt: g.expiresAt }));
  if (active.length > lines.length) lines.push("其余授权已省略");
  return { grants: lines, ...(await existingAccessOnly(tx, taskId, revision) && { accessLimit: ACCESS_LIMIT }) };
}

async function assign(deps: ManagedDeps, scope: StoreScope, job: StoredJob) {
  const { database, origin } = deps;
  const p = payloadOf(job);
  const user = { ...scope, userId: p.userId };
  const ctx = await database.transaction(user, async tx => {
    const task = await loadTask(tx, p.taskId);
    if (!current(task, p, "QUEUED")) return;
    if (task!.kind==="monitor" && await expireWatch(tx,p.taskId,deps.learning)) return;
    const follow = task!.kind === "task" ? await taskFollow(tx, p.taskId) : undefined;
    return { task: task!, main: await mainProfile(tx, origin), follow };
  });
  if (!ctx) return finish(deps, scope, job, { stale: true });
  const { task, main, follow } = ctx;
  if (follow?.pending) return wait(deps, user, job, 3_000, "等待首次检查结果", p);
  if (!main) return job.attempts >= MAX_WAIT ? failTask(deps, user, job, p, "没有可用的主 Bot，无法安排子 Bot", "QUEUED")
    : wait(deps, user, job, 5_000, "等待主 Bot 连接", p);
  // 1. The main Bot plans this revision. Round n > 0 is a redesign after the sub-Bot of round n-1 failed its trial.
  // F1: the round is known before the budget claim, so the claim can reserve this round's plan row atomically.
  const round = await database.transaction(user, tx => tx.query<{ n: number }>(`SELECT coalesce(max(round),0)::int AS n FROM monitor_task_plans
    WHERE task_id=$1 AND task_revision=$2 AND purpose='assign'`, [p.taskId, p.revision])).then(r => r.rows[0]!.n);
  if (await parkedOverBudget(deps, user, job, p, round, "assign")) return;
  // A planner question is a completed exchange. On a skip, ask the planner
  // once more with the unchanged sources. Keep the original question for audit.
  if (p.reason==="skip" && !round) await database.transaction(user,async tx=>{
    const prior=await latestPlan(tx,p.taskId,p.revision,"assign",round);
    if (prior?.status!=="DONE" || !Object.hasOwn(prior.output?.value ?? {}, "ask")) return;
    const earlier=await tx.query(`SELECT 1 FROM monitor_task_plans WHERE task_id=$1 AND task_revision=$2
      AND purpose='assign' AND round=0 AND seq<$3 AND status='DONE'`,[p.taskId,p.revision,prior.seq]);
    if (!earlier.rowCount && prior.seq<MAX_PLAN_SEQ) await newPlan(tx,p.taskId,p.revision,"assign",round,prior.seq+1,null);
  });
  let workspace = task.workspace_path;
  if (!workspace) {
    if (task.file_inputs.length) return failTask(deps, user, job, p, "未准备好原文件副本，已停止派发", "QUEUED");
    workspace = await taskWorkspace(deps.root, task.id);
    await database.transaction(user, tx => tx.query(`UPDATE monitor_tasks SET workspace_path=$5 WHERE organization_id=$1 AND project_id=$2
      AND user_id=$3 AND id=$4 AND workspace_path IS NULL`, [...owner(tx), p.taskId, workspace]));
  }
  const scopeNow = await authorizedScope(deps.root);
  let allowed: ModelChoice[] | undefined;
  const allowedModels = async () => allowed ??= await models(origin).catch(() => []);
  // P0-01: the owner's registered words for this revision; only these may be quoted to the sub-Bot as 用户原话.
  const quotes = await database.transaction(user, tx => taskSources(tx, p.taskId, p.revision));
  const fixed = round ? await database.transaction(user, tx => assignmentFor(tx, p.taskId, p.revision)) : undefined;
  if (round && !fixed) return failTask(deps, user, job, p, "未找到本版的原始交办说明，已停止重新派发", "QUEUED");
  const planned = await drivePlan<Assigned>(deps, user, { taskId: p.taskId, revision: p.revision, purpose: "assign", round, profile: main,
    first: async () => planPrompt({ redesign: !!fixed, spec: task.spec+inputInstructions(task.file_inputs), revision: p.revision, workspace: workspace!, scope: scopeNow, models: await allowedModels(),
      quotes, subjectProject: subjectProjectOf(quotes), ...await database.transaction(user, tx => currentAccess(tx, p.taskId, p.revision)),
      // Memory line L3: the same list the sub-Bot's brief gets (managedBrief), so the brief and the checks agree.
      preferences: await database.transaction(user, tx => briefPreferences(tx, subjectProjectOf(quotes))),
      existing: await database.transaction(user, existingBots), sources: await sourceListing(deps.root, task.spec),
      ...(task.kind === "monitor" ? { monitor: { everyMinutes: task.watch_every_minutes ?? DEFAULT_WATCH_MINUTES } } : {}),
      ...(task.kind === "triage.run" ? { triage: { capability: TRIAGE_CAPABILITY } } : {}) }) +
      (fixed ? await database.transaction(user, tx => trialRedesignNote(tx, p.taskId, fixed)) : rowCheckNote(task.kind, task.spec)) +
      (p.reason==="skip" ? "\n"+NO_ANSWER : "") +
      (follow?.line ? follow.line + " 检查结论会由服务端在执行时另附给执行者。按来源区分用户提供的背景与实测范围，brief 和验收条件不得写死检查结论或预选方案。" : ""),
    parse: async text => {
      const parsed = parsePlan(text, quotes, fixed, task.kind === "monitor");
      if ("problems" in parsed) return parsed;
      if ("ask" in parsed) return { ok: parsed };
      // R9 + 2026-12-17: the main Bot always names the task from its content; the first clause of the message is only a draft.
      if (!parsed.plan.title) return { problems: ["title 必填：给主人看的短标题，概括这件事"] };
      if ((task.spec.startsWith(REQUEST_START) || parsed.plan.brief) && !scopedBrief(parsed.plan.brief))
        return { problems: ["请单独写出当前任务的 brief，保留必要的要求和验收条件，不能转发主会话记录。"] };
      if (parsed.plan.checks.some(c => "path" in c && task.file_inputs.some(i => !i.edit && i.path === c.path)))
        return { problems: ["输入副本不能作为新任务的交付物，请验收本次新生成的文件。"] };
      // D2: 例外研判 goes to the triage capability only (the server checks it; the brief alone is not enough).
      if (task.kind === "triage.run" && triageProblems(parsed.plan, TRIAGE_CAPABILITY).length) return { problems: triageProblems(parsed.plan, TRIAGE_CAPABILITY) };
      // Final review P1-1: a file_contains text must be quoted from the requirement or the inputs, never guessed.
      // Final verify P2-5: nor may any other check (or check script) look for a "could not do it" phrase.
      if (parsed.plan.checks.some(c => c.kind !== "file_exists" && c.kind !== "csv_header")) {
        const guessed = guessedTexts(parsed.plan.checks, task.spec + "\n" + await inputText(deps.root, task.spec, workspace!), parsed.plan.files);
        if (guessed.length) return { problems: guessed };
      }
      // Append after all command checks. The immutable revision, never the planner, supplies the input.
      // Flywheel P0-19: every hand-over records whether its row check was installed, could not be read, or did not apply.
      let selected: SelectionOutcome = "none";
      if (task.kind !== "monitor" && task.kind !== "triage.run") {
        const selection = selectionForTask(task.spec);
        if (selection && "error" in selection) return { ok: { ask: selection.error, selection: "ask" as const } };
        if (selection && "unread" in selection) selected = { unread: selection.unread };
        else if (selection) {
          if (!fixed) {
            if (parsed.plan.checks.length >= 16) return { problems: ["逐组去重需要预留一项服务端验收，其他检查最多 15 项"] };
            const clashes = selectionClashes(parsed.plan, selection.path, task.spec);
            if (clashes.length) return { problems: clashes };
            parsed.plan.checks.push(selection);
          }
          selected = "row_selection";
          // R3 P1-2 (r19g): the planner named two items of one hand-over, same rule, group-time-select and record-select,
          // so a lesson (capability + check item) learnt on one never reached the other. The server names it.
          // shortcut: one capability for every row-checked task; split it by rule shape if those ever need different Bots.
          parsed.plan.capability = ROW_SELECTION_CAPABILITY;
          const caps = (parsed.plan.subBot as { capabilities?: unknown } | null)?.capabilities;
          if (Array.isArray(caps) && caps.length) caps[0] = ROW_SELECTION_CAPABILITY;
        }
      }
      const live = await database.transaction(user, tx => tx.query<{ status: string }>(`SELECT status FROM monitor_managed_bots
        WHERE capability=$1 AND status IN ('CREATING','TRIAL','ACTIVE')`, [parsed.plan.capability])).then(r => r.rows[0]);
      if (live) return { ok: { plan: parsed.plan, spec: null, selection: selected } };
      if (!parsed.plan.subBot) return { problems: [`还没有主能力为 ${parsed.plan.capability} 的子 Bot，subBot 必须给出完整规格`] };
      const checked = validateSpec(parsed.plan.subBot, { scope: scopeNow, models: await allowedModels() });
      if ("problems" in checked) return checked;
      if (checked.spec.capabilities[0] !== parsed.plan.capability) return { problems: ["subBot.capabilities 的第一个必须等于 capability"] };
      if (!within(checked.spec.folder, workspace!)) return { problems: ["subBot.folder 必须包含任务工作区 " + workspace] };
      return { ok: { plan: parsed.plan, spec: checked.spec, selection: selected } };
    } });
  if (planned.state === "pending") return !planned.offline ? wait(deps, user, job, 2_000, "正在安排怎么做", p)
    : (planned.offlineMs ?? 0) > STALL_LIMIT_MS ? failTask(deps, user, job, p, STALLED, "QUEUED") : wait(deps, user, job, 10_000, OFFLINE_WAIT, p);
  if (planned.state === "failed") {
    if (!planned.reason.startsWith(PLANNER_REFUSED)) {
      const summary = planned.exhausted ? PLAN_FAILED : interruptedPlan(planned.reason);
      return failTask(deps, user, job, p, summary, "QUEUED", planned.reason);
    }
    const summary = planned.reason + "。这不是说法的问题：在「Bot 设置」里给主 Bot 换个模型，或检查本机助手服务，然后回主对话重试。";
    await failTask(deps, user, job, p, summary, "QUEUED", planned.reason);
    // Audit P2-10: the owner hears about it in the main session's reminders, once per task revision.
    await database.transaction(user, tx => tx.query(`INSERT INTO monitor_reminders (id,organization_id,project_id,user_id,kind,dedupe_key,task_id,task_revision,title,body)
      VALUES ($1,$2,$3,$4,'RESULT',$5,$6,$7,$8,$9) ON CONFLICT (organization_id,project_id,user_id,dedupe_key) DO NOTHING`,
      [randomUUID(), ...owner(tx), `planner-refused:${p.taskId}:${p.revision}`, p.taskId, p.revision, `${task.receipt} 没能开始`, summary.slice(0, 500)]));
    return;
  }
  if ("ask" in planned.value) {
    if (p.reason==="skip") return failTask(deps,user,job,p,"原要求暂时无法落实，仍缺少决定。"+redactSecrets(planned.value.ask).slice(0,300),"QUEUED");
    // Concurrency round 1 (P1/P9, G5): moni's question is a 等你决定 card on this task, not a failed task with a
    // reminder. It was FAILED + a "T-… 要你补充" line: not counted (3 waiting showed 1), and an answer typed in the
    // main session reached nothing. The owner's answer revises the task (respondAsk) and moni plans it again.
    const question = planned.value.ask.slice(0, 400);
    const presentation = planned.value.card;
    await database.transaction(user, async tx => {
      if (!await completeJob(tx, { jobId: job.id, leaseToken: job.lease_token! })) throw new Error("LEASE_LOST");
      const key = { taskId: p.taskId, revision: p.revision, attempt: task.attempt };
      const card = planAsk(key, question, presentation);
      const r = await tx.query(`UPDATE monitor_tasks SET status='NEEDS_CONFIRM',native_run=coalesce(native_run,'{}'::jsonb)||jsonb_build_object('pending',$8::jsonb),
          summary=$5 WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4 AND revision=$6 AND holder_seq=$7 AND status='QUEUED'`,
        [...owner(tx), p.taskId, `${ASKED_IN_MAIN}：${question}`.slice(0, 500), p.revision, p.holderSeq, JSON.stringify(card)]);
      if (!r.rowCount) return;
      await openAsk(tx, key, card);
      await armTitle(tx, p.taskId);
    });
    return;
  }
  // A resumed job may already have a redesign written by an older worker.
  const plan = fixed ? { ...fixed, capability: planned.value.plan.capability } : planned.value.plan;
  // Retest D P1-21: MonitorBot tools beyond the base ones widen what a sub-Bot can do, and a widening is the owner's
  // card (bot_configure / bot_create). The plan's sub-Bot is built without them; the owner is told what it asked for.
  const asked = (planned.value.spec?.moniTools ?? []).filter(t => WIDENING_SUB_TOOLS.includes(t));
  const spec = planned.value.spec && asked.length ? (({ moniTools: _dropped, ...rest }) => {
    const kept = (planned.value.spec!.moniTools ?? []).filter(t => !WIDENING_SUB_TOOLS.includes(t));
    return { ...rest, ...(kept.length ? { moniTools: kept } : {}) } as SubBotSpec;
  })(planned.value.spec) : planned.value.spec;
  // R9: the main Bot's short title replaces the placeholder (or the first clause of the message) everywhere the task is named.
  // R3b N1: a title already numbered for this plan's name stays (this step may run again for the same plan).
  if (plan.title && plan.title !== task.title.replace(/（\d+）$/u, ""))
    await database.transaction(user, async tx => renameTask(tx, p.taskId, await distinctTitle(tx, p.taskId, plan.title!)));
  // R6 P0-2: the main Bot's check files go where no sandboxed run can write; R6 P1-7: the
  // folder's inputs as they are before the sub-Bot starts, for a later regression sample.
  const checkFiles = plan.files?.length ? await freezeCheckFiles(workspace, p.revision, plan.files) : {};
  await snapshotInputsChecked(workspace, inputsDir(p.taskId, p.revision)).catch(() => undefined);
  // 2. Fix the revision's checks, then reuse or claim creation under a per-capability lock.
  const claim = await database.transaction(user, async tx => {
    await tx.query(`INSERT INTO monitor_task_acceptance_criteria (organization_id,project_id,user_id,task_id,task_revision,checks,rework_budget,workspace_path,check_files)
      VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9::jsonb) ON CONFLICT (task_id,task_revision) DO NOTHING`,
      [...owner(tx), p.taskId, p.revision, JSON.stringify(plan.checks), plan.reworkBudget, workspace, JSON.stringify(checkFiles)]);
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [requestDigest(["managed-bot", ...owner(tx), plan.capability])]);
    const live = (await tx.query<BotRow>(`SELECT * FROM monitor_managed_bots WHERE capability=$1 AND status IN ('CREATING','TRIAL','ACTIVE')`, [plan.capability])).rows[0];
    if (live) return live;
    if (!spec) return;
    const botId = randomUUID();
    await tx.query(`INSERT INTO monitor_managed_bots (organization_id,project_id,user_id,id,capability,name,duty,status,idle_reclaim_minutes,creator_task_id,expires_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,'CREATING',$8,$9,CASE WHEN $10::int IS NULL THEN NULL ELSE clock_timestamp()+make_interval(hours=>$10::int) END)`,
      [...owner(tx), botId, plan.capability, spec.name, spec.duty, spec.limits.idleReclaimMinutes, p.taskId, spec.temporary?.ttlHours ?? null]);
    await tx.query(`INSERT INTO monitor_managed_bot_versions (organization_id,project_id,user_id,managed_bot_id,version,upstream_bot_id,spec,spec_hash,status)
      VALUES ($1,$2,$3,$4,1,$5,$6::jsonb,$7,'CREATING')`, [...owner(tx), botId, randomUUID(), JSON.stringify(spec), specHash(spec)]);
    await tx.query(`UPDATE monitor_managed_bots SET status='TRIAL' WHERE id=$1`, [botId]);
    await appendAudit(tx, { action: "managed_bot.designed", objectType: "managed_bot", objectId: botId, outcome: "SUCCEEDED",
      details: { capability: plan.capability, taskId: p.taskId, specHash: specHash(spec), ...(asked.length ? { toolsNotGiven: asked } : {}) } });
    if (asked.length) await tx.query(`INSERT INTO monitor_reminders (id,organization_id,project_id,user_id,kind,dedupe_key,task_id,task_revision,title,body)
      VALUES ($1,$2,$3,$4,'NOTICE',$5,$6,$7,$8,$9) ON CONFLICT (organization_id,project_id,user_id,dedupe_key) DO NOTHING`,
      [randomUUID(), ...owner(tx), `bot-tools-asked:${botId}`, p.taskId, p.revision, `子 Bot「${spec.name}」想要更多 MonitorBot 工具`.slice(0, 300),
        `它想要：${asked.join("、")}。这些会扩大它能做的事，所以先没给。需要的话跟 moni 说给它加上（会出确认卡，你同意后才生效）。`.slice(0, 2000)]);
    return (await tx.query<BotRow>(`SELECT * FROM monitor_managed_bots WHERE id=$1`, [botId])).rows[0];
  });
  if (!claim) return failTask(deps, user, job, p, `没有主能力为 ${plan.capability} 的子 Bot，主 Bot 也没有给出规格`, "QUEUED");
  // 3. A new sub-Bot is created and trial-run by the task that claimed it; others wait.
  if (claim.status !== "ACTIVE") {
    // P1-1: a creator that stopped (paused, failed, revised away, deleted) hands creation to a waiting task.
    const mine = claim.creator_task_id === p.taskId || await database.transaction(user, tx => takeOverCreation(tx, claim.id, p.taskId));
    if (!mine) return job.attempts >= MAX_WAIT ? failTask(deps, user, job, p, "等待子 Bot 试跑超时", "QUEUED")
      : wait(deps, user, job, 3_000, "正在准备执行", p);
    const driven = await driveVersion(deps, user, claim.id, 1, p.taskId);
    if (driven === "pending") return wait(deps, user, job, 2_000, "正在试跑", p);
    if (driven !== "passed") {
      // P1-1: every failure frees the capability, so the next task can design it again.
      // R6z (real base): a trial check the main Bot guessed ("notes 含 判断") failed S2 for good. The main Bot now
      // gets the reason and designs once more (the task's own acceptance stays as frozen); a second failure ends it.
      const again = round < TRIAL_REDESIGNS;
      await database.transaction(user, async tx => {
        await creationFailed(tx, claim.id, driven.failed);
        if (again) await newPlan(tx, p.taskId, p.revision, "assign", round + 1, 1, null);
      });
      return again ? wait(deps, user, job, 1_000, "试跑未通过，正在重新安排", p)
        : failTask(deps, user, job, p, "试跑未通过，未派活。" + driven.failed, "QUEUED");
    }
  }
  if (deps.learning && await reviewingMethods(deps, user, p, task, plan, main, claim.id))
    return wait(deps, user, job, 1_000, "正在核对交付要求", p);
  return bind(deps, user, job, p, claim.id, undefined, "交给子 Bot");
}

// No pre-selection by words: the main Bot already chose a capability and the server froze its checks.
// Keep this additional review out of trials and rework. A failed or stale review cannot block the task,
// rewrite the brief or supply any new text. The worker reconstructs each line at the send boundary.
async function reviewingMethods(deps: ManagedDeps, user: StoreScope, p: TaskJobPayload, task: TaskRow, plan: Plan, main: Binding, botId: string) {
  const { database } = deps;
  const { taskId, revision } = p;
  const ctx = await database.transaction(user, async tx => {
    const prior = await latestPlan(tx, taskId, revision, "method", 0);
    if (prior && !["SENDING", "SENT"].includes(prior.status)) return;
    const frozen = (await tx.query<{ checks: Check[] }>(
      `SELECT checks FROM monitor_task_acceptance_criteria WHERE task_id=$1 AND task_revision=$2`, [taskId, revision])).rows[0];
    if (!frozen) return;
    // The model's verified column binding lives in the handover envelope. Only the extractor reads it.
    const brief = await lessonBrief(tx, plan.capability, { spec: task.spec, checks: frozen.checks }, true);
    if (!prior && !brief.lines.length) return;
    if (!prior) {
      // An optional review must not spend the last slot needed to actually do the task.
      await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [requestDigest(["task-budget", ...owner(tx)])]);
      if ((await taskBudgetLeft(tx)).left < 2) return;
      await newPlan(tx, taskId, revision, "method", 0, 1, null);
      await tx.query(`UPDATE monitor_task_plans SET output=$3::jsonb WHERE task_id=$1 AND task_revision=$2
        AND purpose='method' AND status='SENDING' AND output IS NULL`, [taskId, revision,
        JSON.stringify({ capability: plan.capability, policyVersion, offered: brief.manifest.carried })]);
    }
    const reserved = await latestPlan(tx, taskId, revision, "method", 0);
    if (!reserved?.output || !["SENDING", "SENT"].includes(reserved.status)) return;
    const offered = reserved.output.offered as MethodReview["offered"];
    if (reserved.output.policyVersion !== policyVersion || reserved.output.capability !== plan.capability ||
        requestDigest(offered) !== requestDigest(brief.manifest.carried)) {
      await tx.query(`UPDATE monitor_task_plans SET status='FAILED', error='本次方法已变更，跳过建议' WHERE id=$1 AND status IN ('SENDING','SENT')`, [reserved.id]);
      return;
    }
    return { brief, checks: frozen.checks, offered, id: reserved.id };
  });
  if (!ctx) return false;
  const review = await drivePlan<MethodReview>(deps, user, { taskId, revision, purpose: "method", round: 0, profile: main,
    first: async () => methodPrompt(plan.capability, assignmentNote(plan.brief, ctx.checks), ctx.brief),
    review: { current: () => database.transaction(user, async tx => {
      const live = await tx.query(`SELECT 1 FROM monitor_managed_bots WHERE id=$1 AND capability=$2 AND status='ACTIVE'
        AND (expires_at IS NULL OR expires_at>clock_timestamp())`, [botId, plan.capability]);
      return !!live.rowCount && current(await loadTask(tx, taskId), p, "QUEUED") && !await manifestStale(tx, ctx.brief.manifest);
    }) },
    parse: async raw => ({ ok: readMethodReview(plan.capability, ctx.offered, raw) }) });
  if (review.state !== "pending") return false;
  // Work continues with the server-vetted checks if the optional turn is unavailable or slow.
  const expired = await database.transaction(user, tx => tx.query(`UPDATE monitor_task_plans SET status='FAILED',error='自检建议暂不可用'
    WHERE id=$1 AND status IN ('SENDING','SENT') AND (created_at < clock_timestamp()-interval '60 seconds' OR $2)`, [ctx.id, !!review.offline]));
  return !expired.rowCount;
}

/** Hand creation of a sub-Bot still in CREATING/TRIAL to taskId when its creator is no longer waiting for it. */
async function takeOverCreation(tx: StoreTransaction, botId: string, taskId: string): Promise<boolean> {
  const r = await tx.query(`UPDATE monitor_managed_bots b SET creator_task_id=$5,updated_at=clock_timestamp()
    WHERE b.organization_id=$1 AND b.project_id=$2 AND b.user_id=$3 AND b.id=$4 AND b.status IN ('CREATING','TRIAL')
      AND NOT EXISTS (SELECT 1 FROM monitor_tasks t WHERE t.organization_id=b.organization_id AND t.project_id=b.project_id
        AND t.user_id=b.user_id AND t.id=b.creator_task_id AND t.status='QUEUED')`, [...owner(tx), botId, taskId]);
  if (r.rowCount) await appendAudit(tx, { action: "managed_bot.creation.taken_over", objectType: "managed_bot", objectId: botId,
    outcome: "SUCCEEDED", details: { taskId } });
  return !!r.rowCount;
}

/** R6z: how many times one task revision may redesign a sub-Bot whose trial failed. */
const TRIAL_REDESIGNS = 1;

function checksNote(checks: Check[]) {
  return checks.length ? "服务端独立验收会查：" + checks.map(checkName).join("；") : "";
}

function assignmentNote(brief: string | undefined, checks: Check[]) {
  return [scopedBrief(brief), checksNote(checks)].filter(Boolean).join("\n");
}

/** Only the candidate and its trial change. The original assignment is revision-scoped. */
async function trialRedesignNote(tx: StoreTransaction, taskId: string, plan: Plan): Promise<string> {
  const why = (await tx.query<{ reason: string | null }>(`SELECT v.reason FROM monitor_managed_bots b JOIN monitor_managed_bot_versions v
    ON v.managed_bot_id=b.id AND v.version=1 WHERE b.creator_task_id=$1 AND b.status='TRIAL_FAILED' ORDER BY b.updated_at DESC LIMIT 1`, [taskId]))
    .rows[0]?.reason ?? "未知";
  return `\n\n上一次你设计的子 Bot 没通过试跑（${why}）。请重新设计 subBot，主要改 trial：试跑 checks 只检查 prompt 里明确要求写出的文件和原样写明的文字，` +
    "不要猜子 Bot 的措辞。只返回 capability 和 subBot，样例数据不得带入正式任务。\n本版交办已固定：\n" +
    assignmentNote(plan.brief, plan.checks);
}

/** Version 1 never became usable (creation failed, unreadable, or its trial failed): free the capability. */
async function creationFailed(tx: StoreTransaction, botId: string, reason: string) {
  const r = await tx.query(`UPDATE monitor_managed_bots SET status='TRIAL_FAILED',updated_at=clock_timestamp() WHERE id=$1 AND status IN ('CREATING','TRIAL')`, [botId]);
  if (r.rowCount) {
    await tx.query(`UPDATE monitor_managed_bot_versions SET status='UNKNOWN',reason=coalesce(reason,$2) WHERE managed_bot_id=$1 AND status='CREATING'`,
      [botId, reason.slice(0, 500)]);
    await appendAudit(tx, { action: "managed_bot.creation.failed", objectType: "managed_bot", objectId: botId, outcome: "FAILED",
      details: { reason: reason.slice(0, 300) } });
    await armSweep(tx);
  }
}

/**
 * Put the task on the bot's active version (or the given one) and dispatch.
 * Respects the version's concurrency limit. A retired holder can't bind.
 */
async function bind(deps: ManagedDeps, user: StoreScope, job: StoredJob, p: TaskJobPayload, botId: string, pinned: number | undefined, why: string,
  next?: Partial<TaskJobPayload>) {
  const { database, origin } = deps;
  const status = await database.transaction(user, async tx => {
    const task = await loadTask(tx, p.taskId, true);
    if (!current(task, p, "QUEUED")) {
      if (!await completeJob(tx, { jobId: job.id, leaseToken: job.lease_token!, result: { stale: true } })) throw new Error("LEASE_LOST");
      return "stale";
    }
    const bot = (await tx.query<BotRow>(`SELECT * FROM monitor_managed_bots WHERE id=$1 AND status='ACTIVE'
      AND (expires_at IS NULL OR expires_at>clock_timestamp())`, [botId])).rows[0];
    const v = pinned ?? bot?.active_version;
    if (!bot || !v) return "gone";
    // Serialize binds per version so two tasks never both take the last slot. Bound
    // tasks that wait for dispatch or a rework count too (conservative). The sweep
    // takes the same lock to mark a version RECLAIMING, so the status is read after it.
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [requestDigest(["managed-bind", botId, v])]);
    const row = await version(tx, botId, v);
    if (!row || !(pinned ? ["ACTIVE", "RETIRED"] : ["ACTIVE"]).includes(row.status)) return "gone";
    if (!task!.workspace_path || !row.spec.folder || !within(row.spec.folder, task!.workspace_path)) return "outside";
    const busy = (await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM monitor_tasks WHERE organization_id=$1 AND project_id=$2 AND user_id=$3
      AND managed_bot_id=$4 AND managed_version=$5 AND id<>$6 AND status IN ('QUEUED','RUNNING','NEEDS_CONFIRM','PAUSING','CHECKING','UNKNOWN')
      AND NOT (status='NEEDS_CONFIRM' AND coalesce(native_run->'pending'->>'id','') LIKE $7)`,
      // R6 (real base): a task whose rework budget ran out waits for the owner with no executor turn; it held the
      // sub-Bot's only slot, so every later task of that capability queued ("并发已满") until the owner answered.
      [...owner(tx), botId, v, p.taskId, REWORK_CARD + "%"])).rows[0]!.n;
    if (busy >= row.spec.limits.concurrency) return "full";
    const botKey = prefix(origin) + row.upstream_bot_id;
    // Allocate an execution transcript only after binding a real worker. Reuse it on retries.
    const chatId = task!.chat_id ?? randomUUID();
    if (!task!.chat_id) {
      await tx.query(`INSERT INTO monitor_chats (organization_id,project_id,user_id,id,title,kind,task_id,owner_bot,parent_chat_id)
        SELECT organization_id,project_id,user_id,$5,title,'sub',id,$6,parent_chat_id FROM monitor_tasks
        WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4`, [...owner(tx), p.taskId, chatId, botId]);
    }
    const updated = await tx.query<{ holder_seq: string }>(`UPDATE monitor_tasks SET chat_id=$11,owner_kind='sub',managed_bot_id=$5,managed_version=$6,bot_id=$7,
        holder=NULL,holder_seq=holder_seq+1,summary=$8
      WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4 AND revision=$9 AND holder_seq=$10 AND status='QUEUED' RETURNING holder_seq`,
      [...owner(tx), p.taskId, botId, v, botKey, `${why}「${bot.name}」（v${v}）`, p.revision, p.holderSeq, chatId]);
    const holderSeq = Number(updated.rows[0]!.holder_seq);
    if (task!.chat_id) await tx.query(`UPDATE monitor_chats SET owner_bot=$5 WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND task_id=$4`, [...owner(tx), p.taskId, botId]);
    await tx.query(`UPDATE monitor_managed_bots SET last_used_at=clock_timestamp() WHERE id=$1`, [botId]);
    if (!await completeJob(tx, { jobId: job.id, leaseToken: job.lease_token! })) throw new Error("LEASE_LOST");
    // A thread belongs to one upstream Bot: continue it only on the same Bot.
    const same = task!.bot_id === botKey && task!.thread_id;
    const { userId: _u, holderSeq: _h, ...rest } = p;
    const keep = same ? rest : (({ continueThread: _c, ...r }) => r)(rest);
    await enqueueDispatch(tx, { ...keep, ...next, holderSeq });
    await appendAudit(tx, { action: "task.managed.bound", objectType: "task", objectId: p.taskId, outcome: "SUCCEEDED",
      details: { managedBotId: botId, version: v, revision: p.revision, attempt: next?.attempt ?? p.attempt } });
    return "bound";
  });
  if (status === "full") return wait(deps, user, job, 5_000, "子 Bot 并发已满，排队中", p);
  if (status === "outside") return failTask(deps, user, job, p, "执行助手的目录不包含本次工作区，已保留输入，未派发。", "QUEUED");
  if (status === "gone") return failTask(deps, user, job, p, "子 Bot 已不可用，未派活", "QUEUED");
}

export const UNISOLATED_NOTE = "（这次检查没有可用沙箱，是直接在任务目录里运行的。）";
/** First line of a check's detail, at most 80 characters, "…" when cut. */
export function shortDetail(detail: string | undefined): string {
  // Final review P2-6: the "未隔离运行" note is said once for the whole card (unisolatedNote), not in each reason.
  if (detail?.startsWith(UNISOLATED)) detail = detail.slice(UNISOLATED.length).replace(/^；/, "") || undefined;
  const line = (detail ?? "失败").split(/\r?\n/).map(l => l.trim()).find(Boolean) ?? "失败";
  const chars = [...line];
  return chars.length > 80 || (detail !== undefined && detail.trim() !== line) ? chars.slice(0, 80).join("") + "…" : line;
}

/** PA-21: the engine (model.instanceId, e.g. "kiro") of the sub-Bot version a task is bound to. */
async function subBotEngine(tx: StoreTransaction, taskId: string): Promise<string | null> {
  return (await tx.query<{ engine: string | null }>(`SELECT v.spec->'model'->>'instanceId' AS engine FROM monitor_tasks t
    JOIN monitor_managed_bot_versions v ON v.managed_bot_id::text=t.managed_bot_id AND v.version=t.managed_version WHERE t.id=$1`, [taskId])).rows[0]?.engine ?? null;
}

async function assignmentFor(tx: StoreTransaction, taskId: string, revision: number) {
  const plan = (await tx.query<{ output: { value: Assigned } }>(`SELECT output FROM monitor_task_plans WHERE task_id=$1 AND task_revision=$2
    AND purpose='assign' AND status='DONE' AND output->'value'->'plan' IS NOT NULL
    ORDER BY round,seq DESC LIMIT 1`, [taskId, revision])).rows[0];
  return plan && "plan" in plan.output.value ? plan.output.value.plan : undefined;
}

/** What a managed task's first message says: the brief, verified checks and execution boundaries. */
export async function managedMessage(tx: StoreTransaction, taskId: string, revision: number, spec: string, receipt: string,
  options: { ledger?: boolean; learning: boolean }) {
  return (await managedBrief(tx, taskId, revision, spec, receipt, options))?.message;
}

/**
 * 飞轮 P1-01: the first message, and a list of the lessons in it without their text (id, version, characters,
 * template, mode). Only the reviewed templates of the capability's live lessons go in, filled from this revision's own
 * requirement and frozen checks (P0-02): never an old task's rework letter, field, path, remaining rounds or grant.
 */
export async function managedBrief(tx: StoreTransaction, taskId: string, revision: number, spec: string, receipt: string,
  { ledger = false, learning }: { ledger?: boolean; learning: boolean }): Promise<{ message: string; assignment: string; manifest: LessonManifest; follow: FollowBrief } | undefined> {
  const c = (await tx.query<{ workspace_path: string; checks: Check[]; file_inputs: TaskInput[] }>(`SELECT a.workspace_path,a.checks,r.file_inputs
    FROM monitor_task_acceptance_criteria a JOIN monitor_task_revisions r ON r.task_id=a.task_id AND r.revision=a.task_revision
    WHERE a.task_id=$1 AND a.task_revision=$2`, [taskId, revision])).rows[0];
  if (!c) return;
  const planned = await assignmentFor(tx, taskId, revision);
  const description = scopedBrief(planned?.brief);
  // A new workspace starts a new thread, without the previous conversation.
  // Carry the user's exact correction even when the plan shortened the brief.
  const change = spec.lastIndexOf(`【第 ${revision} 版修改`);
  const amendment = description && change >= 0 && c.file_inputs.some(i => i.edit) ? "\n" + spec.slice(change) : "";
  // R9: the brief's "怎么算做完" and the verifier read the same checks: the sub-Bot sees the list the verifier runs.
  const rows = c.checks.find(c => c.kind === "row_selection");
  const rule = rows && selectionRuleWords(spec);
  const brief = [description && `说明：${description}`, rows && selectionDelivery(rows.path),
    rule && `这一版按以下完整规则选行：${rule}`,
    c.checks.some(c => c.kind === "svg_image") && "图片请写成带有效 viewBox 和图形的独立 SVG。服务端会直接解析图片，不要为此编写或运行检查脚本。",
    checksNote(c.checks)].filter(Boolean).join("\n");
  const cap = (await tx.query<{ capability: string }>(`SELECT b.capability FROM monitor_tasks t JOIN monitor_managed_bots b ON b.id::text=t.managed_bot_id
    WHERE t.id=$1`, [taskId])).rows[0]?.capability;
  const requirement = taskInstruction(spec);
  // R3b 2.2: with a brief the requirement is not attached, so a row-checked task depended on the planner copying the
  // table. The table the server judges goes along as the owner pasted it unless it already appears intact and in order, including empty cells.
  const judged = rows && description ? selectionTable(spec) : undefined;
  const table = judged && !("\n" + description + "\n").includes("\n" + judged + "\n") ? `\n\n需求里的表（服务端原样附上，按它选行）：\n${judged}` : "";
  const fresh = cap ? await lessonBrief(tx, cap, { spec, checks: c.checks }, learning) : NO_LESSONS(learning);
  const review = fresh.lines.length ? await latestPlan(tx, taskId, revision, "method", 0) : undefined;
  const lessons = reviewedBrief(cap ?? "", fresh, review?.status === "DONE" ? review.output?.value as MethodReview : undefined);
  const access = await accessVersion(tx,taskId);
  if (access) lessons.manifest.accessVersion = access;
  // Memory line L3 (design §4): the owner's delivery preferences for this task's business project, picked by the server
  // as for the plan; no name, focus, life habit or private item (D6).
  const references:{id:string;updatedAt:string}[]=[];
  const standing = await briefPreferences(tx, subjectProjectOf(await taskSources(tx, taskId, revision)),references);
  if (references.length) lessons.manifest.preferences=references;
  const follow = await taskFollow(tx,taskId);
  const message = `新任务 ${receipt}（第 ${revision} 版）。工作目录：${c.workspace_path}。所有产物写在这个目录里，完成后说明产物位置。` +
    inputInstructions(c.file_inputs) +
    (brief ? `\n\n${brief}\n` : "") + table +
    "\n执行本次明确交办的内容，不把旧任务的决定当作授权。工作目录内的实现细节和自检自行安排。只使用本次任务已有权限，不要用澄清问题向主人索取权限，缺权限向主助手报告具体缺口。" +
    sandboxHint(c.workspace_path) + SCRATCH_RULE + (ledger ? "\n" + reportRule(await subBotEngine(tx, taskId)) : "") + SUB_BOT_RULES +
    (standing.length ? `\n\n${OWNER_REQUIREMENTS_BRIEF}\n${standing.map(l => "- " + l).join("\n")}` : "") +
    (lessons.lines.length ? `\n\n交付前按这次的要求自检：\n${lessons.lines.map(l => "- " + l).join("\n")}` : "") +
    // Liveliness v1: only while a result of this chat depends on a check that is not passing; the spec text is unchanged.
    follow.line +
    (description ? amendment : `\n\n需求：\n${requirement}`);
  return { message, assignment: assignmentNote(description, c.checks), manifest: lessons.manifest, follow };
}

// ----- R6 P1-13: running sub-Bot code without the sandbox asks the owner -----

export const UNISOLATED_WAIT = "这台电脑没有可用沙箱：验收要在沙箱外、以你的权限运行子 Bot 写的命令，请在任务卡上同意一次（只对这一版需求有效）";
export const UNISOLATED_DENIED = "你没有同意在沙箱外运行子 Bot 写的命令，验收命令没有运行，判不通过";
const hasCommands = (checks: Check[]) => checks.some(c => c.kind === "test_report" || c.kind === "exit_code");

/**
 * With MONITOR_SANDBOX_FALLBACK=unisolated and no sandbox, a command check
 * runs code the sub-Bot wrote with this user's rights and network: that is a
 * wider scope, so it needs the owner's scope.expand approval (an action grant
 * "test" for this task revision and executor), asked once per revision.
 */
export async function unisolatedGate(deps: ManagedDeps, user: StoreScope, taskId: string): Promise<"ok" | "wait" | { denied: string }> {
  if (sandboxAvailable() || !sandboxFallback()) return "ok";
  return deps.database.transaction(user, async tx => {
    const loaded = await authorizationContext(tx, deps.root, taskId);
    if (!loaded) return { denied: "任务不存在" };
    const folder = loaded.task.workspacePath ?? taskFolder(deps.root, taskId);
    const ev = evaluate({ kind: "test", executes: true, paths: [{ path: folder, access: "write" }] }, loaded.task, { ...loaded.ctx, sandbox: null });
    if (ev.decision === "auto" && ev.grantIds.length) return "ok";
    const result = await ensureTaskGrant(tx, { taskId, kind: "action", scope: { action: "test" } });
    if (result.refused) return { denied: UNISOLATED_DENIED };
    // Even a live test grant cannot override a path or workspace failure.
    if (result.grant) return { denied: ev.reason };
    return "wait";
  });
}

// ----- task.check: the independent verifier -----

interface CriteriaRow { checks: Check[]; workspace_path: string; task_revision: number; frozen_inputs: Record<string, string> | null;
  check_files: Record<string, string> | null }

/**
 * R6 P0-2: run the checks against what was frozen. The first check of a
 * revision freezes the test files and configs its commands depend on; every
 * later one (a rework, a monitor re-run) fails at once when one of them was
 * changed or removed, or a config was added. inputs is what to merge into
 * frozen_inputs: everything the first time, later only new test files.
 */
/** The main Bot's check files of a revision, read back for a regression sample. */
async function sampleCheckFiles(criteria: CriteriaRow): Promise<CheckFile[]> {
  const names = Object.keys(criteria.check_files ?? {});
  if (!names.length) return [];
  const dir = checksDirOf(await realpath(criteria.workspace_path).catch(() => criteria.workspace_path), criteria.task_revision);
  const out: CheckFile[] = [];
  for (const name of names) { const content = await readFile(join(dir, name), "utf8").catch(() => undefined); if (content) out.push({ name, content }); }
  return out;
}

export async function verifyFrozen(criteria: CriteriaRow, since: number, options: VerifyOptions = {}, checks = criteria.checks)
  : Promise<{ verdict: Verdict; inputs?: Record<string, string> }> {
  const commands = checks.some(c => c.kind === "test_report" || c.kind === "exit_code");
  const now = commands ? await verificationInputs(criteria.workspace_path, checks).catch(() => undefined) : undefined;
  const hashes = criteria.check_files ?? {};
  const opts: VerifyOptions = { ...options, ...(Object.keys(hashes).length
    ? { checkFiles: { dir: checksDirOf(await realpath(criteria.workspace_path).catch(() => criteria.workspace_path), criteria.task_revision), hashes } } : {}) };
  if (now && criteria.frozen_inputs) {
    const changes = inputChanges(criteria.frozen_inputs, now);
    if (changes.length) return { verdict: { verdict: "FAILED", checks: [{ name: INPUTS_CHANGED, ok: false,
      detail: changes.slice(0, 6).join("、").slice(0, 280) + "。测试和配置在第一次验收时已冻结，改它们不能让验收通过。" }] } };
    const added = Object.fromEntries(Object.entries(now).filter(([k]) => !(k in criteria.frozen_inputs!)));
    return { verdict: await verifyArtifacts(criteria.workspace_path, checks, since, undefined, opts), ...(Object.keys(added).length ? { inputs: added } : {}) };
  }
  return { verdict: await verifyArtifacts(criteria.workspace_path, checks, since, undefined, opts), ...(now ? { inputs: now } : {}) };
}

// Record the independently judged items once, before the owner or planner decides
// on a retry. Keep the verdict and the developer evidence even if the Bot's
// learning store is unavailable. A rollback of the attempt discards both.
async function learnFromFailure(tx: StoreTransaction, task: TaskRow, operationId: string, checks: Check[], results: CheckResult[]) {
  await tx.query("SAVEPOINT failed_items");
  try {
    const bot = task.managed_bot_id && (await tx.query<{ capability: string }>(`SELECT capability FROM monitor_managed_bots
      WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4`, [...owner(tx), task.managed_bot_id])).rows[0];
    if (bot) {
      const hits = await recordReworkLesson(tx, { capability: bot.capability, taskId: task.id, revision: task.revision,
        attempt: task.attempt, operationId, learning: true });
      if (hits.length) return hits.map(h => h.checkKey);
    }
  } catch {
    await tx.query("ROLLBACK TO SAVEPOINT failed_items");
    process.stderr.write("Could not record failed checks. Keeping the acceptance verdict.\n");
  } finally {
    await tx.query("RELEASE SAVEPOINT failed_items");
  }
  // If there is no capability record, the review can still count the symptom.
  try { return failedItems(checks, results); } catch { return []; }
}

async function check(deps: ManagedDeps, scope: StoreScope, job: StoredJob) {
  const { database, origin } = deps;
  const p = payloadOf(job);
  const user = { ...scope, userId: p.userId };
  const ctx = await database.transaction(user, async tx => {
    const task = await loadTask(tx, p.taskId);
    if (!current(task, p, "CHECKING")) return;
    if (task!.kind==="monitor" && await expireWatch(tx,p.taskId,deps.learning)) return;
    const blocker = deps.ledger && await verifiedBlocker(tx, { ...p, attempt: task!.attempt });
    if (blocker) return { blocker, limited: blocker === "query" && await existingAccessOnly(tx, p.taskId, p.revision) } as const;
    const criteria = (await tx.query<CriteriaRow & { rework_budget: number; rework_granted: number }>(
      `SELECT * FROM monitor_task_acceptance_criteria WHERE task_id=$1 AND task_revision=$2`, [p.taskId, p.revision])).rows[0];
    const v = task!.managed_bot_id && task!.managed_version ? await version(tx, task!.managed_bot_id, task!.managed_version) : undefined;
    // R6 P1-6: checks an earlier revision already had keep accepting its (kept) files. Flywheel P0-04: only the very
    // file (sha256) that check passed on in that revision's PASSED verdict; a failed attempt never vouches for a file.
    const earlier = await tx.query<{ checks: Check[]; results: CheckResult[] | null }>(`SELECT c.checks,
        (SELECT r.checks FROM monitor_task_acceptance_results r WHERE r.task_id=c.task_id AND r.task_revision=c.task_revision
          AND r.verdict='PASSED' ORDER BY r.attempt DESC LIMIT 1) AS results
      FROM monitor_task_acceptance_criteria c WHERE c.task_id=$1 AND c.task_revision<$2`, [p.taskId, p.revision]);
    return criteria && { task: task!, criteria, version: v, carried: carriedFiles(earlier.rows), inputs: existsSync(inputsDir(p.taskId, p.revision)) };
  });
  if (!ctx) return finish(deps, scope, job, { stale: true });
  if ("blocker" in ctx) return failTask(deps, user, job, p, ctx.blocker === "budget" ?
    "这项任务已达到用量上限，已停止重试。可在主对话中缩小任务范围后重新交办。" :
    ctx.limited ? "已有权限无法读取所需的监控记录，未申请新权限。可提供记录副本后继续核对。" :
    "未能读取监控记录，已停止重试。请让主助手申请对应数据源的只读权限后再继续。", "CHECKING", undefined, ctx.blocker);
  const { task, criteria } = ctx;
  if (hasCommands(criteria.checks)) {
    const gate = await unisolatedGate(deps, user, p.taskId);
    if (gate === "wait") return wait(deps, user, job, 5_000, UNISOLATED_WAIT, p);
    if (gate !== "ok") return failTask(deps, user, job, p, gate.denied, "CHECKING");
  }
  // Artifacts must be newer than this revision: an older revision's output never passes.
  // P0-04: a file carried over must still be the bytes an earlier revision passed on; a file input that has to change
  // (release: an edit of a delivered file) is never carried.
  const { verdict, inputs } = await verifyFrozen(criteria, task.revision_at.getTime(), {
    carried: (c, sum) => !!ctx.carried.get(checkKey(c))?.has(sum) && !("path" in c && task.file_inputs.some(i => i.requireChange && i.path === c.path)),
    ...(deps.signal ? { signal: deps.signal } : {}) });
  // Flywheel S6: what passed is copied out of the task folder at once; a file changed since it was judged fails here.
  if (verdict.verdict === "PASSED") {
    const changed = await keepAccepted(criteria.workspace_path, verdict.checks, acceptedDir(p.taskId, p.revision, task.attempt));
    if (changed.length) {
      verdict.verdict = "FAILED";
      verdict.checks.push({ name: CHANGED_AFTER_CHECK, ok: false, detail: `验收读过之后又变了：${changed.join("、")}`.slice(0, 280) });
    }
  }
  const tokens = await threadTokens(origin, task.thread_id);
  const over = overCap(tokens, ctx.version?.spec.limits.maxTokensPerTask);
  const since = task.native_run?.since ?? Date.now();
  const sendId = sendIdOf({ taskId: p.taskId, revision: p.revision, attempt: task.attempt });
  await database.transaction(user, async tx => {
    const locked = await loadTask(tx, p.taskId, true);
    const applicable = current(locked, p, "CHECKING");
    // File checks alone cannot certify a draft whose business decision changed.
    const stale = !applicable || !!locked!.follow_guard &&
      !sameGuard((await taskFollow(tx,p.taskId,true)).baseline, locked!.follow_guard);
    if (!await completeJob(tx, { jobId: job.id, leaseToken: job.lease_token!,
      result: stale ? { stale:true } : { verdict: verdict.verdict } })) throw new Error("LEASE_LOST");
    if (!applicable) return;
    if (stale) {
      await tx.query(`UPDATE monitor_tasks SET status='PAUSED',summary=$5
        WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4`,[...owner(tx),p.taskId,TASK_WITHHELD]);
      await appendAudit(tx,{action:"follow.delivery.withheld",objectType:"task",objectId:p.taskId,outcome:"FAILED",
        details:{revision:p.revision,attempt:p.attempt}});
      return;
    }
    if (inputs) await tx.query(`UPDATE monitor_task_acceptance_criteria SET frozen_inputs=coalesce(frozen_inputs,'{}'::jsonb)||$3::jsonb
      WHERE task_id=$1 AND task_revision=$2`, [p.taskId, p.revision, JSON.stringify(inputs)]);
    await tx.query(`INSERT INTO monitor_task_acceptance_results (organization_id,project_id,user_id,id,task_id,task_revision,attempt,managed_bot_id,managed_version,verdict,checks)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb) ON CONFLICT (task_id,task_revision,attempt) DO NOTHING`,
      [...owner(tx), randomUUID(), p.taskId, p.revision, task.attempt, task.managed_bot_id, task.managed_version, verdict.verdict, JSON.stringify(verdict.checks)]);
    const recorded = (await tx.query<{ verdict: "PASSED" | "FAILED"; checks: CheckResult[] }>(`SELECT verdict,checks FROM monitor_task_acceptance_results
      WHERE task_id=$1 AND task_revision=$2 AND attempt=$3`, [p.taskId, p.revision, task.attempt])).rows[0]!;
    const rework = (await tx.query<{ n: number }>(`SELECT count(DISTINCT round)::int AS n FROM monitor_task_plans WHERE task_id=$1 AND task_revision=$2 AND purpose='improve'`,
      [p.taskId, p.revision])).rows[0]!.n;
    if (task.managed_bot_id && task.managed_version) await tx.query(`INSERT INTO monitor_managed_bot_runs
        (organization_id,project_id,user_id,id,managed_bot_id,version,kind,task_id,task_revision,attempt,send_id,thread_id,workspace_path,status,rework,
         started_at,finished_at,duration_ms,input_tokens,output_tokens,evidence)
      VALUES ($1,$2,$3,$4,$5,$6,'task',$7,$8,$9,$10,$11,$12,$13,$14,to_timestamp($15::double precision/1000),clock_timestamp(),
        greatest(0,(extract(epoch from clock_timestamp())*1000)::bigint-$15::bigint),$16,$17,$18::jsonb) ON CONFLICT (send_id) DO NOTHING`,
      [...owner(tx), randomUUID(), task.managed_bot_id, task.managed_version, p.taskId, p.revision, task.attempt, sendId, task.thread_id,
        criteria.workspace_path, recorded.verdict, rework, since, tokens?.input ?? null, tokens?.output ?? null, JSON.stringify(recorded.checks)]);
    const where = `organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4 AND revision=$5 AND holder_seq=$6 AND status='CHECKING'`;
    const key = [...owner(tx), p.taskId, p.revision, p.holderSeq];
    await tx.query(`UPDATE monitor_task_revisions SET acceptance=$6 WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND task_id=$4 AND revision=$5`,
      [...owner(tx), p.taskId, p.revision, recorded.verdict]);
    // A closed set of check keys for the local engineering review. Never use
    // the human-readable failed names below (they can contain task data).
    const reviewItems = deps.learning && recorded.verdict === "FAILED"
      ? await learnFromFailure(tx, task, job.id, criteria.checks, recorded.checks) : undefined;
    await appendAudit(tx, { action: "task.acceptance." + recorded.verdict.toLowerCase(), objectType: "task", objectId: p.taskId,
      outcome: recorded.verdict === "PASSED" ? "SUCCEEDED" : "FAILED", details: { revision: p.revision, attempt: task.attempt,
        ...(reviewItems ? { reviewItems: reviewItems.length ? reviewItems : ["other"] } : {}),
        failed: recorded.checks.filter(c => !c.ok).map(c => c.name).slice(0, 8) } });
    if (over) await appendAudit(tx, { action: "task.tokens.over", objectType: "task", objectId: p.taskId, outcome: "FAILED",
      details: { revision: p.revision, attempt: task.attempt, used: over.used, cap: over.cap } });
    if (recorded.verdict === "PASSED") {
      // D6: one more task of this capability passed; lessons not seen for 30 tasks in a row retire (told at once).
      const bot = task.managed_bot_id ? (await tx.query<{ id: string; name: string; capability: string }>(
        `SELECT id::text AS id,name,capability FROM monitor_managed_bots WHERE id=$1::uuid`, [task.managed_bot_id])).rows[0] : undefined;
      if (bot) await retireLessons(tx, bot.capability, deps.learning, { id: bot.id, name: bot.name });
      if (task.kind === "monitor") {
        // R5 line U: from now on the server re-runs the frozen commands; no Bot is involved.
        const every = task.watch_every_minutes ?? DEFAULT_WATCH_MINUTES;
        const nextAt = nextWatchAt(task,every);
        const moved = await tx.query<{ holder_seq: string }>(`UPDATE monitor_tasks SET status='DONE',acceptance='PASSED',summary=$7,
            watch_state=jsonb_build_object('runs',1,'lastRunAt',clock_timestamp(),'lastOk',true,'lastDetail',$8::text,'nextAt',$9::text)
          WHERE ${where} RETURNING holder_seq`, [...key, `首次检查通过，之后每 ${every} 分钟自动检查一次`, watchDetail(recorded.checks), nextAt]);
        // Liveliness v1 (review P2-11): a check that passed only after the owner's deadline is not scheduled at all.
        if (moved.rows[0] && !await endWatchIfDue(tx, p.taskId) && nextAt) await enqueueWatch(tx, { taskId: p.taskId, revision: p.revision,
          holderSeq: Number(moved.rows[0].holder_seq), attempt: task.attempt }, every * 60_000);
        return;
      }
      await tx.query(`UPDATE monitor_tasks SET status='DONE',acceptance='PASSED',summary=$7 WHERE ${where}`,
        [...key, `独立验收通过（${recorded.checks.length} 项检查）` + (over ? "；" + over.line : "")]);
      return;
    }
    const failed = recorded.checks.filter(c => !c.ok);
    // PA-21 review P2-C: cards and summaries get the check and one short line; raw output (stacks)
    // stays in the acceptance evidence of the sub-session.
    const why = failed.map(c => `${c.name}：${shortDetail(c.detail)}`).join("；").slice(0, 300) +
      (failed.some(c => c.detail?.startsWith(UNISOLATED)) ? "\n" + UNISOLATED_NOTE : "");
    // The miss becomes a regression sample every later configuration must pass.
    // R6 P1-7: with the folder's inputs from before the sub-Bot ran and the main Bot's check files; P2-16: secrets masked.
    const files = await sampleCheckFiles(criteria);
    if (task.managed_bot_id) await tx.query(`INSERT INTO monitor_managed_bot_samples (organization_id,project_id,user_id,id,managed_bot_id,kind,prompt,checks,source_task_id,source_revision,capability,
        inputs_path,check_files,checks_hash)
      SELECT $1,$2,$3,$4,$5::uuid,'miss',$6,$7::jsonb,$8,$9,b.capability,$10,$11::jsonb,$12 FROM monitor_managed_bots b WHERE b.id=$5::uuid
      ON CONFLICT (managed_bot_id,source_task_id,source_revision) DO NOTHING`,
      [...owner(tx), randomUUID(), task.managed_bot_id, samplePrefix + redactSecrets(scopedBrief((await assignmentFor(tx, p.taskId, p.revision))?.brief) ?? taskInstruction(task.spec)),
        JSON.stringify(criteria.checks), p.taskId, p.revision, ctx.inputs ? inputsDir(p.taskId, p.revision) : null, JSON.stringify(files),
        requestDigest(criteria.checks)]);
    // Give the main Bot a chance to fix a blocked attempt. Repeating the same failed artifact
    // needs an owner's decision, even if the automatic retry budget has room left.
    const blocked = deps.ledger ? await blockedRoute(tx, { taskId: p.taskId, revision: p.revision, attempt: task.attempt }, failed) : undefined;
    const budget = { taskId:p.taskId, kind:"rework" as const, approvedLimit:criteria.rework_budget,
      // Only identical independent evidence proves an unchanged failure. A
      // missing file or a new version trial still needs its own verdict.
      hasNewEvidence: !blocked?.unchanged,
      failureDigest:requestDigest({checks:failed, revision:p.revision}) };
    const remaining = await canRetryBudget(tx,tx.scope,budget);
    const allowed = remaining.allowed ? criteria.rework_budget + criteria.rework_granted : rework;
    if (blocked && (rework >= allowed || blocked.unchanged)) {
      await appendAudit(tx, { action: "task.blocked.routed", objectType: "task", objectId: p.taskId, outcome: "SUCCEEDED",
        details: { revision: p.revision, attempt: task.attempt, unchanged: blocked.unchanged } });
      return askOwner(tx, deps.root, task, where, key, rework, why, blocked.why);
    }
    if (rework < allowed) {
      await recordBudgetFailure(tx,tx.scope,budget);
      const moved = await tx.query<{ holder_seq: string }>(`UPDATE monitor_tasks SET status='QUEUED',acceptance='FAILED',holder=NULL,holder_seq=holder_seq+1,summary=$7
        WHERE ${where} RETURNING holder_seq`, [...key, `验收未通过（${why}），正在安排返工`]);
      if (moved.rows[0]) await enqueueManaged(tx, TASK_IMPROVE, { taskId: p.taskId, revision: p.revision, holderSeq: Number(moved.rows[0].holder_seq),
        attempt: task.attempt, round: rework + 1, ...(blocked ? { note: blocked.why.slice(0, 1000) } : {}) });
      return;
    }
    await askOwner(tx, deps.root, task, where, key, rework, why);
  });
}

// PA-08 (R4 integration): the over-budget card is a decision pattern. The
// matter is the task revision, so the rounds of one revision count once; the
// pattern is the sub-Bot's capability. "再返工一次" runs the sub-Bot again in
// the task's own folder, so it may only be delegated when evaluate() puts a
// write to that folder inside the authorized scope. A revision is delegated at
// most once, so a delegated rework can never loop on its own.
const REWORK_AGAIN = "再返工一次", REWORK_END = "按现状结束";
// R6 (real base): rework_granted is capped at 10 by the table (025); the 11th "再返工一次" broke the CHECK and
// answered 500. The card offers only "按现状结束" once the cap is reached, and the answer is refused plainly.
const REWORK_GRANT_MAX = 10;
async function grantsExhausted(tx: StoreTransaction, taskId: string, revision: number) {
  return ((await tx.query<{ n: number }>(`SELECT rework_granted AS n FROM monitor_task_acceptance_criteria WHERE task_id=$1 AND task_revision=$2`,
    [taskId, revision])).rows[0]?.n ?? 0) >= REWORK_GRANT_MAX;
}
const reworkItem = (task: Pick<TaskRow, "id" | "revision">) => `${task.id}:r${task.revision}`;
async function reworkPattern(tx: StoreTransaction, task: Pick<TaskRow, "managed_bot_id">): Promise<DecisionPattern> {
  const capability = task.managed_bot_id ? (await tx.query<{ capability: string }>(
    `SELECT capability FROM monitor_managed_bots WHERE id=$1`, [task.managed_bot_id])).rows[0]?.capability : undefined;
  return { project: capability || "personal", action: "rework.extend", conditions: {}, impact: "task-folder" };
}

/** Over the rework budget: the owner decides, through a PA-02a confirmation bound to this revision. */
// blocked: PA-21, the sub-Bot said it cannot go on (its words, as data). The owner always sees that card:
// it is never delegated, and "再返工一次" grants the round it uses, so no rework budget is spent.
async function askOwner(tx: StoreTransaction, root: string, task: TaskRow, where: string, key: unknown[], rework: number, why: string, blocked?: string) {
  const pattern = await reworkPattern(tx, task);
  const itemRef = reworkItem(task);
  const delegatedBefore = blocked !== undefined || (await tx.query(`SELECT 1 FROM monitor_decisions WHERE organization_id=$1 AND project_id=$2 AND user_id=$3
    AND pattern_digest=$4 AND item_ref=$5 AND source='delegated'`, [...owner(tx), patternDigest(normalizePattern(pattern)), itemRef])).rowCount;
  const exhausted = await grantsExhausted(tx, task.id, task.revision);
  if (!delegatedBefore && !exhausted) {
    const loaded = await authorizationContext(tx, root, task.id);
    const folder = task.workspace_path ?? loaded?.task.workspacePath ?? null;
    const evaluation: Evaluation = loaded && folder && loaded.task.revision === task.revision
      ? evaluate({ kind: "develop", paths: [{ path: folder, access: "write" }] }, loaded.task, loaded.ctx)
      : { decision: "ask", reason: "任务版本已变化或没有任务文件夹", grantIds: [] };
    const d = await delegationFor(tx, evaluation, { action: { kind: "develop" }, pattern, itemRef, taskId: task.id });
    if (d.delegate && (d.choice === REWORK_AGAIN || d.choice === REWORK_END)) {
      const again = d.choice === REWORK_AGAIN;
      // R8 (real base): the basis read as raw "<uuid>:r1"; name the earlier tasks by their receipts.
      const ids = d.basis.map(b => b.itemRef.split(":r")[0]!);
      const receipts = new Map((await tx.query<{ id: string; receipt: string }>(`SELECT id::text, receipt FROM monitor_tasks
        WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id::text = ANY($4::text[])`, [...owner(tx), ids])).rows.map(r => [r.id, r.receipt]));
      const summary = `${d.reason}（依据：${d.basis.map(b => receipts.get(b.itemRef.split(":r")[0]!) ?? b.itemRef).join("、")} 的决定）`.slice(0, 300);
      const moved = await tx.query<{ holder_seq: string }>(`UPDATE monitor_tasks SET status=$7,acceptance='FAILED',holder=NULL,holder_seq=holder_seq+1,summary=$8
        WHERE ${where} RETURNING holder_seq`, [...key, again ? "QUEUED" : "FAILED", summary]);
      if (!moved.rows[0]) return;
      if (again) {
        await tx.query(`UPDATE monitor_task_acceptance_criteria SET rework_granted=rework_granted+1 WHERE task_id=$1 AND task_revision=$2`, [task.id, task.revision]);
        await enqueueManaged(tx, TASK_IMPROVE, { taskId: task.id, revision: task.revision, holderSeq: Number(moved.rows[0].holder_seq), attempt: task.attempt, round: rework + 1 });
      } else await dropUnreachedSamples(tx, task.id, task.revision);
      await appendAudit(tx, { action: "task.rework.delegated", objectType: "task", objectId: task.id, outcome: "SUCCEEDED",
        details: { revision: task.revision, choice: d.choice, basis: d.basis.map(b => b.id), decisionId: d.recordId } });
      return;
    }
  }
  const id = `${REWORK_CARD}${task.id}:${task.revision}:${rework}${blocked !== undefined ? ":blocked" : ""}`;
  const action: ChatAction = { kind: "question", id, turnId: sendIdOf({ taskId: task.id, revision: task.revision, attempt: task.attempt }),
    ...(blocked !== undefined
      // Design round 11: the card shows one plain line. moni writes it (task.plain); until then, and if it cannot,
      // the line is the first sentence of the sub-Bot's words, so the card never waits on a model.
      ? { title: "子 Bot 说做不下去", detail: `子 Bot 说：${blocked || "没有说原因"}\n验收没通过：${why}`.slice(0, 600),
        plain: plainFallback(blocked), plainBy: "first-sentence" as const }
      : { title: `已返工 ${rework} 次仍未通过验收`, detail: exhausted ? `${why}\n已追加 ${REWORK_GRANT_MAX} 次返工，不能再加；请结束，或在主会话里修改需求。` : why }),
    options: exhausted ? [REWORK_END] : [REWORK_AGAIN, REWORK_END] };
  const run = { ...(task.native_run ?? { since: Date.now(), steps: [] }), pending: action };
  const moved = await tx.query(`UPDATE monitor_tasks SET status='NEEDS_CONFIRM',acceptance='FAILED',native_run=$7::jsonb,summary=$8 WHERE ${where}`,
    [...key, JSON.stringify(run), blocked !== undefined ? plainFallback(blocked) : `返工 ${rework} 次仍未通过验收`]);
  if (!moved.rowCount) return;
  if (blocked !== undefined) await enqueueManaged(tx, TASK_PLAIN, { taskId: task.id, revision: task.revision, holderSeq: Number(task.holder_seq),
    attempt: task.attempt, round: rework, cardId: id, since: Date.now() });
  await requestConfirmation(tx, { taskId: task.id, revision: task.revision, action: "rework.extend", actionDigest: id,
    targetDigest: requestDigest([task.id, task.revision, id]), ttlMs: 24 * 3_600_000 });
}

/**
 * R8 (real base): a revision that ended "按现状结束" never passed, often because it could not (a link that does not
 * resolve). Its miss sample would be a bar no later configuration can clear, so every improvement of that sub-Bot
 * was rejected ("回归样本未通过：文件存在 f.csv"). Only misses a later attempt could fix stay as regression samples.
 */
async function dropUnreachedSamples(tx: StoreTransaction, taskId: string, revision: number) {
  const dropped = await tx.query(`DELETE FROM monitor_managed_bot_samples WHERE organization_id=$1 AND project_id=$2 AND user_id=$3
    AND source_task_id=$4 AND source_revision=$5 AND kind='miss'`, [...owner(tx), taskId, revision]);
  if (dropped.rowCount) await appendAudit(tx, { action: "managed_bot.sample.dropped", objectType: "task", objectId: taskId, outcome: "SUCCEEDED",
    details: { revision, reason: "ended_without_pass", samples: dropped.rowCount } });
}

/**
 * The owner's answer to an over-budget card, consumed once in the same
 * transaction. "再返工一次" grants one more round; anything else ends the revision FAILED.
 * Returns false when the task's live card is not a local rework card.
 */
export async function respondRework(deps: Pick<ManagedDeps, "database">, user: StoreScope, taskId: string, confirmationId: string, body: TaskConfirmationBody): Promise<boolean> {
  return deps.database.transaction(user, async tx => {
    const task = await loadTask(tx, taskId, true);
    const pending = task?.native_run?.pending;
    if (!task || !pending?.id.startsWith(REWORK_CARD)) return false;
    // PA-21 review P2-E: the owner's own choice is recorded as actor "person" in task events.
    await tx.query("SELECT set_config('app.actor','person',true)");
    const decision = { actionId: pending.id, ...body } as ChatDecision;
    if (task.status !== "NEEDS_CONFIRM" || !matchesAction(pending, decision)) throw Object.assign(new Error("确认已失效，请查看任务的最新状态。"), { statusCode: 409 });
    const used = await tx.query(`UPDATE monitor_confirmations SET state='CONSUMED',decided_at=clock_timestamp(),consumed_at=clock_timestamp(),decision=$9::jsonb
      WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4 AND task_id=$5 AND task_revision=$6
        AND action_digest=$7 AND target_digest=$8 AND state='PENDING' AND expires_at>clock_timestamp()`,
      [...owner(tx), confirmationId, taskId, task.revision, pending.id, requestDigest([taskId, task.revision, pending.id]),
        JSON.stringify({ ...body, review: reviewSnapshot(pending) })]);
    if (!used.rowCount) throw Object.assign(new Error("确认已失效、已使用或已过期。"), { statusCode: 409 });
    // Review P0-2: this card is a choice, not a question. Free text would silently end the task and lose
    // the words, so anything but one of the offered options is refused (the transaction rolls back, the card stays open);
    // a change of plan goes through 修改 (a new revision), which keeps the owner's words on record.
    if (body.behavior === "answer" && !(pending.kind === "question" && pending.options.includes(body.message.trim())))
      throw Object.assign(new Error(`请在${(pending.kind === "question" ? pending.options : [REWORK_AGAIN, REWORK_END]).map(o => `「${o}」`).join("和")}里选一个。要换做法，请在主会话里说「修改」。`), { statusCode: 409 });
    const again = body.behavior === "answer" && body.message.trim() === REWORK_AGAIN;
    if (again && await grantsExhausted(tx, taskId, task.revision))
      throw Object.assign(new Error(`已追加 ${REWORK_GRANT_MAX} 次返工，不能再加。请选「${REWORK_END}」，或在主会话里修改需求。`), { statusCode: 409 });
    // PA-08: the owner's own answer to this matter counts towards delegation.
    await recordDecision(tx, { pattern: await reworkPattern(tx, task), itemRef: reworkItem(task), choice: again ? REWORK_AGAIN : REWORK_END, taskId });
    const { native_run: run } = task;
    const { pending: _p, ...rest } = run!;
    // X7 (J4/H5): the owner chose to end it here, so it is their decision — but the result must still name why it
    // did not pass and give a next step, not just "按你的决定结束". The failed checks are on the task's acceptance
    // evidence (the result card shows them); the summary is the one plain line.
    const endSummary = "没做成：返工后仍没通过验收，你选了结束。要换个做法，在主会话说「修改」或重新交代。";
    const moved = await tx.query<{ holder_seq: string }>(`UPDATE monitor_tasks SET status=$5,native_run=$6::jsonb,holder=NULL,holder_seq=holder_seq+1,summary=$7
      WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4 RETURNING holder_seq`,
      [...owner(tx), taskId, again ? "QUEUED" : "FAILED", JSON.stringify(rest), again ? "按你的决定再返工一次" : endSummary]);
    if (again) {
      const rounds = (await tx.query<{ n: number }>(`SELECT count(DISTINCT round)::int AS n FROM monitor_task_plans WHERE task_id=$1 AND task_revision=$2 AND purpose='improve'`,
        [taskId, task.revision])).rows[0]!.n;
      // An unchanged artifact can pause us before the budget runs out. Use the
      // existing round then, so "再返工一次" cannot silently grant an extra one.
      await tx.query(`UPDATE monitor_task_acceptance_criteria SET rework_granted=rework_granted+1
        WHERE task_id=$1 AND task_revision=$2 AND rework_budget+rework_granted<=$3`, [taskId, task.revision, rounds]);
      await enqueueManaged(tx, TASK_IMPROVE, { taskId, revision: task.revision, holderSeq: Number(moved.rows[0]!.holder_seq), attempt: task.attempt, round: rounds + 1 });
    }
    if (!again) await dropUnreachedSamples(tx, taskId, task.revision);
    await appendAudit(tx, { action: "task.rework." + (again ? "granted" : "declined"), objectType: "task", objectId: taskId, outcome: "SUCCEEDED",
      details: { confirmationId, revision: task.revision } });
    return true;
  });
}

// ----- task.answer (R9): the main Bot answers a sub-Bot's question first -----

export const RELAY_WAIT = "子 Bot 问了个问题，主 Bot 先看能不能从任务说明和对话里答";

async function answer(deps: ManagedDeps, scope: StoreScope, job: StoredJob) {
  const { database, origin } = deps;
  const p = payloadOf(job);
  const user = { ...scope, userId: p.userId };
  const ctx = await database.transaction(user, async tx => {
    const task = await loadTask(tx, p.taskId);
    if (!current(task, p, "QUEUED") || task!.attempt !== p.attempt || !task!.native_run?.asked || !task!.managed_bot_id) return;
    const plan = await assignmentFor(tx, p.taskId, p.revision);
    const asked = task!.native_run.asked;
    // D3: never for an ALWAYS_CONFIRM matter (红线 1), and at most MAX_PROXY answers per task (no back-and-forth between moni and the sub-Bot).
    const topic = asked.kind === "question" ? alwaysConfirmTopic(asked.title, asked.options) : undefined;
    const proxied = await proxyCount(tx, p.taskId);
    const skip = topic ? `涉及${topic}，每次都要你自己定` : proxied >= MAX_PROXY ? `这个任务已经替你答了 ${proxied} 次，之后的都问你` : undefined;
    return { task: task!, asked, brief: plan?.brief,
      main: skip ? undefined : await mainProfile(tx, origin), skip, sources: await answerSources(tx,
        // P0-01: the task's registered words for this revision, and the question with its options (checkQuote holds the answer to them).
        { taskId: p.taskId, revision: p.revision, ...(asked.kind === "question" ? { asked: { title: asked.title, options: asked.options } } : {}) }) };
  });
  if (!ctx) return finish(deps, scope, job, { stale: true });
  const { task, asked, brief, main, skip, sources } = ctx;
  if (asked.kind !== "question") return finish(deps, scope, job, { stale: true });
  // No main Bot (or it cannot answer in time): the owner gets the card, as before R9. D3: nor when moni may not answer it.
  const planned = skip ? { state: "done" as const, value: { owner: skip } }
    : main ? await drivePlan<ProxiedAnswer | { answer: string } | { owner: string; card?: QuestionCard }>(deps, user, { taskId: p.taskId, revision: p.revision, purpose: "answer",
      round: p.attempt, profile: main, first: async () => answerPrompt({ spec: task.spec, ...(brief ? { brief } : {}), question: asked.title, options: asked.options, sources,
        ...await database.transaction(user, tx => currentAccess(tx, p.taskId, p.revision)) }),
      parse: async text => parseAnswer(text, sources, asked.options) }) : { state: "failed" as const, reason: "没有可用的主 Bot" };
  if (planned.state === "pending" && !("offline" in planned && planned.offline)) return wait(deps, user, job, 2_000, RELAY_WAIT, p);
  // Roles review P2-7: the answer itself is checked as well (a question that read harmless can still be answered with a
  // merge or a release); one hit sends it to the owner.
  const answered = planned.state === "done" && "source" in planned.value ? planned.value : undefined;
  const touched = answered && alwaysConfirmTopic([asked.title, asked.detail ?? "", answered.answer].join("\n"), asked.options);
  const proxy = touched ? undefined : answered;
  if (touched) Object.assign(planned, { value: { owner: `答案涉及${touched}，每次都要你自己定` } });
  const said = proxy?.answer;
  await database.transaction(user, async tx => {
    const locked = await loadTask(tx, p.taskId, true);
    if (!current(locked, p, "QUEUED") || locked!.attempt !== p.attempt || !locked!.native_run?.asked) {
      if (!await completeJob(tx, { jobId: job.id, leaseToken: job.lease_token!, result: { stale: true } })) throw new Error("LEASE_LOST");
      return;
    }
    const { asked: _a, ...rest } = locked!.native_run;
    if (said) {
      // Same revision and checks (R3: only the owner changes the measure); the sub-Bot continues its thread.
      if (!await completeJob(tx, { jobId: job.id, leaseToken: job.lease_token! })) throw new Error("LEASE_LOST");
      const moved = await tx.query<{ holder_seq: string }>(`UPDATE monitor_tasks SET native_run=$5::jsonb,holder=NULL,holder_seq=holder_seq+1,attempt=attempt+1,summary=$6
        WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4 RETURNING holder_seq`,
        [...owner(tx), p.taskId, JSON.stringify(rest), "主 Bot 答了子 Bot 的问题，子 Bot 接着做"]);
      await enqueueDispatch(tx, { taskId: p.taskId, revision: p.revision, holderSeq: Number(moved.rows[0]!.holder_seq), attempt: p.attempt + 1,
        reason: "relay", note: `你问：${asked.title}\n主 Bot 的回答：${said}（出处：${proxy!.source.label}「${proxy!.quote}」）`,
        ...(locked!.thread_id ? { continueThread: locked!.thread_id } : {}) });
      // D3: recorded with its source and told at once (one line per task); the owner can put it right in the sub-session.
      await recordProxyAnswer(tx, { taskId: p.taskId, revision: p.revision, attempt: p.attempt, question: asked.title, proxied: proxy!, title: locked!.title });
      await appendAudit(tx, { action: "task.question.answered_by_main", objectType: "task", objectId: p.taskId, outcome: "SUCCEEDED",
        details: { revision: p.revision, attempt: p.attempt } });
      return;
    }
    // The owner answers: the card opens as it did before R9, with the main Bot's reason when it gave one.
    if (!await completeJob(tx, { jobId: job.id, leaseToken: job.lease_token! })) throw new Error("LEASE_LOST");
    const why = planned.state === "done" && "owner" in planned.value ? planned.value.owner : undefined;
    const presentation = planned.state === "done" && "card" in planned.value ? planned.value.card : undefined;
    const card = { ...asked, ...(presentation ? { card: presentation } : {}), ...(why ? { detail: `${asked.detail}（主 Bot：${why}）`.slice(0, 600) } : {}) };
    await tx.query(`UPDATE monitor_tasks SET status='NEEDS_CONFIRM',native_run=$5::jsonb,summary=$6
      WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4`,
      [...owner(tx), p.taskId, JSON.stringify({ ...rest, pending: card }), "子 Bot 有问题要问你"]);
    await openAsk(tx, { taskId: p.taskId, revision: p.revision, attempt: p.attempt }, card);
  });
}

// ----- task.plain (design round 11): moni writes the one plain line of a "子 Bot 说做不下去" card -----

/** How long moni has to write the line; after that the card keeps the first sentence of the sub-Bot's words. */
export const PLAIN_WAIT_MS = 90_000;

// Native questions are immediately usable. Give the tool-less main planner a
// bounded chance to offer concrete answers, without polling or holding up the task.
export async function armNativeCard(tx: StoreTransaction, taskId: string, id: string) {
  const t = await getTask(tx, taskId);
  const c = t?.confirmation;
  if (!t || !c || c.id !== id || c.presentation || await isOff(tx, "task_card_edit")) return;
  const view = taskCard(t, c);
  if (view.kind !== "native" || !view.fields.includes("choices")) return;
  const { rows } = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM monitor_confirmations
    WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND task_id=$4 AND task_revision=$5
    AND request IS NULL AND action='question'`, [...owner(tx), taskId, t.revision]);
  const round = rows[0]!.n;
  if (round > 2) return;
  await enqueueManaged(tx, TASK_CARD, { taskId, revision: t.revision, attempt: t.attempt, holderSeq: 0,
    round, cardId: id, cardVersion: view.version, since: Date.parse(c.createdAt ?? t.createdAt) });
}

async function presentCard(deps: ManagedDeps, scope: StoreScope, job: StoredJob) {
  const p = payloadOf(job);
  const user = { ...scope, userId: p.userId };
  const { taskId, revision, cardVersion, round } = p;
  if (!round || !cardVersion) return finish(deps, scope, job, { stale: true });
  const ctx = await deps.database.transaction(user, async tx => {
    const t = await getTask(tx, taskId);
    const c = t?.confirmation;
    if (!t || !c || c.id !== p.cardId || t.revision !== revision || t.attempt !== p.attempt || c.presentation ||
        await isOff(tx, "task_card_edit")) return;
    const view = taskCard(t, c);
    if (view.version !== cardVersion || view.kind !== "native" || !view.fields.includes("choices")) return;
    const main = await mainProfile(tx, deps.origin);
    if (main) return { main, title: maskToolText(t.title), view, reserved: !!await latestPlan(tx, taskId, revision, "card", round) };
  });
  if (!ctx || Date.now() - (p.since ?? 0) > PLAIN_WAIT_MS) {
    await deps.database.transaction(user, tx => tx.query(`UPDATE monitor_task_plans SET status='FAILED',error='保留原卡'
      WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND task_id=$4 AND task_revision=$5
        AND purpose='card' AND round=$6 AND status IN ('SENDING','SENT')`, [...owner(tx), taskId, revision, round]));
    return finish(deps, scope, job, { stale: true });
  }
  if (!ctx.reserved && !(await reserveTaskBudget(deps.database, user, taskId, revision, round, "card")).left)
    return finish(deps, scope, job, { skipped: true });
  const { original, detail } = ctx.view;
  const plan = await drivePlan<QuestionCard | null>(deps, user, { taskId, revision, purpose: "card", round, profile: ctx.main,
    first: async () => `整理一张正在等用户回答的卡片。原题保持显示。题目列出可选方案却没有按钮时，提取这些方案作为可直接点击的完整回答。只输出 JSON {"card":{"choices":["回答一","回答二"]}} 或 {"card":{"placeholder":"填写示例"}}。无需补充、含授权或没有把握就输出 {"card":null}。不要回答问题。
${QUESTION_CARD_GUIDE}
${JSON.stringify({ task: ctx.title, original, detail })}`,
    parse: async text => {
      const raw = extractJson(text) as { card?: unknown } | null;
      const card = readQuestionCard(raw?.card);
      // No correction loop for optional presentation. Never persist arbitrary model text.
      if (!card || !(card.choices || card.placeholder) ||
          maskToolText(JSON.stringify(card)) !== JSON.stringify(card)) return { ok: null };
      // Project to the single capability requested, even if a valid card also
      // includes a redundant title or explanation. Original facts stay visible.
      return { ok: card.choices ? { choices: card.choices } : { placeholder: card.placeholder! } };
    } });
  if (plan.state === "pending") return wait(deps, user, job, 2_000);
  if (plan.state !== "done" || !plan.value) return finish(deps, scope, job, { skipped: true });
  await deps.database.transaction(user, async tx => {
    const result = await editTaskCard(tx, taskId, cardVersion, plan.value);
    if (!await completeJob(tx, { jobId: job.id, leaseToken: job.lease_token!, result: { result } })) throw new Error("LEASE_LOST");
  });
}

async function plainLine(deps: ManagedDeps, scope: StoreScope, job: StoredJob) {
  const { database, origin } = deps;
  const p = payloadOf(job);
  const user = { ...scope, userId: p.userId };
  const open = (task: TaskRow | undefined) => !!task && task.status === "NEEDS_CONFIRM" && task.revision === p.revision
    && task.native_run?.pending?.id === p.cardId && task.native_run?.pending?.kind === "question";
  const ctx = await database.transaction(user, async tx => {
    const task = await loadTask(tx, p.taskId);
    if (!open(task)) return;
    return { task: task!, main: await mainProfile(tx, origin) };
  });
  if (!ctx) return finish(deps, scope, job, { stale: true });
  const pending = ctx.task.native_run!.pending as Extract<ChatAction, { kind: "question" }>;
  const said = /^子 Bot 说：(.*)$/m.exec(pending.detail)?.[1] ?? "";
  const why = /^验收没通过：(.*)$/m.exec(pending.detail)?.[1] ?? "";
  const keep = async (reason: string) => {
    await database.transaction(user, tx => appendAudit(tx, { action: "task.plain.fallback", objectType: "task", objectId: p.taskId, outcome: "FAILED",
      details: { revision: p.revision, reason: reason.slice(0, 300) } }));
    return finish(deps, scope, job, { fallback: reason.slice(0, 300) });
  };
  if (!ctx.main) return keep("没有可用的主 Bot");
  const planned = await drivePlan<string>(deps, user, { taskId: p.taskId, revision: p.revision, purpose: "plain", round: p.round ?? 0, profile: ctx.main,
    first: async () => plainPrompt({ title: ctx.task.title, said, why }), parse: async text => parsePlain(text) });
  if (planned.state === "pending") {
    if (Date.now() - (p.since ?? 0) > PLAIN_WAIT_MS) return keep("主 Bot 没在 " + PLAIN_WAIT_MS / 1000 + " 秒内写好");
    return wait(deps, user, job, 2_000);
  }
  if (planned.state === "failed") return keep(planned.reason);
  await database.transaction(user, async tx => {
    const locked = await loadTask(tx, p.taskId, true);
    if (open(locked)) {
      const run = { ...locked!.native_run!, pending: { ...locked!.native_run!.pending!, plain: planned.value, plainBy: "moni" } };
      await tx.query(`UPDATE monitor_tasks SET native_run=$5::jsonb WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4`,
        [...owner(tx), p.taskId, JSON.stringify(run)]);
      await appendAudit(tx, { action: "task.plain.written", objectType: "task", objectId: p.taskId, outcome: "SUCCEEDED", details: { revision: p.revision } });
    }
    if (!await completeJob(tx, { jobId: job.id, leaseToken: job.lease_token! })) throw new Error("LEASE_LOST");
  });
}

// ----- task.title (2026-12-17): moni names a task from its content when the plan did not -----

/** How long one naming try waits on moni; after that the task keeps its draft name (a neutral one for a bare reply). */
export const TITLE_WAIT_MS = 5 * 60_000;
/** A new naming try for an unnamed task waits this long after the last one (a model that was down may be back). */
export const TITLE_RETRY_MS = 10 * 60_000;

/** The one place a task is renamed: the task, its sub-session and its own one-item goal. */
async function renameTask(tx: StoreTransaction, taskId: string, title: string) {
  await tx.query(`UPDATE monitor_tasks SET title=$5 WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4`, [...owner(tx), taskId, title]);
  await tx.query(`UPDATE monitor_chats SET title=$5 WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND task_id=$4`, [...owner(tx), taskId, title]);
  await tx.query(`UPDATE monitor_work_goals SET title=$5 WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4`, [...owner(tx), taskId, title]);
}

/**
 * R3b N1 (probe Pb): three tasks in one conversation were all named 「客户最新记录筛选」, so neither the list nor a later
 * 「同一张表」 could tell them apart. A title moni gives is numbered when another task of the member's last 24 hours
 * already has it: 「客户最新记录筛选（2）」.
 * shortcut: compared over the last 24 hours of the member's tasks; widen if owners revisit older ones by name.
 */
async function distinctTitle(tx: StoreTransaction, taskId: string, title: string): Promise<string> {
  const taken = (await tx.query<{ n: number | null }>(`SELECT max(CASE WHEN title=$5 THEN 1 ELSE substring(title from '（([0-9]+)）$')::int END) AS n
    FROM monitor_tasks WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id<>$4
      AND created_at > clock_timestamp()-interval '24 hours'
      AND (title=$5 OR (left(title,length($5))=$5 AND substring(title from length($5)+1) ~ '^（[0-9]+）$'))`,
    [...owner(tx), taskId, title])).rows[0]?.n;
  return taken ? `${title}（${taken + 1}）` : title;
}

/** Whether the task's current title is one moni wrote (in a plan or a naming try; R3b N1: numbered or not). */
async function namedByMoni(tx: StoreTransaction, taskId: string): Promise<boolean> {
  return (await tx.query<{ named: boolean }>(`SELECT EXISTS (SELECT 1 FROM monitor_task_plans pl JOIN monitor_tasks t ON t.id=pl.task_id
      WHERE pl.task_id=$1 AND pl.status='DONE' AND ((pl.purpose='title' AND pl.output->>'value' IN (t.title, regexp_replace(t.title,'（[0-9]+）$','')))
        OR (pl.purpose='assign' AND pl.output->'value'->'plan'->>'title' IN (t.title, regexp_replace(t.title,'（[0-9]+）$',''))))) AS named`, [taskId])).rows[0]!.named;
}

/**
 * Queue a naming try for a task moni has not named, unless one is open. retryMs: skip when the last try is
 * more recent than that (a main-session message re-arms the unnamed ones; a stopped task arms at once).
 */
export async function armTitle(tx: StoreTransaction, taskId: string, retryMs = 0): Promise<boolean> {
  const task = (await tx.query<{ revision: number }>(`SELECT revision FROM monitor_tasks WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4`,
    [...owner(tx), taskId])).rows[0];
  if (!task || await namedByMoni(tx, taskId)) return false;
  const open = await tx.query(`SELECT 1 FROM jobs WHERE organization_id=$1 AND project_id=$2 AND kind=$3 AND aggregate_id=$4 AND status NOT IN ('DONE','FAILED') LIMIT 1`,
    [tx.scope.organizationId, tx.scope.projectId, TASK_TITLE, taskId]);
  if (open.rowCount) return true;
  const last = (await tx.query<{ round: number | null; recent: boolean }>(`SELECT max(round) AS round,
      coalesce(max(updated_at) > clock_timestamp()-make_interval(secs=>$2::double precision/1000),false) AS recent
    FROM monitor_task_plans WHERE task_id=$1 AND purpose='title'`, [taskId, retryMs])).rows[0]!;
  if (retryMs && last.recent) return false;
  await enqueueManaged(tx, TASK_TITLE, { taskId, revision: task.revision, holderSeq: 0, attempt: 0, round: last.round === null ? 0 : last.round + 1 });
  return true;
}

/** On a main-session message: a naming try for each of the member's recent tasks still named by a placeholder or a bare reply. */
export async function armTitles(tx: StoreTransaction): Promise<number> {
  const rows = (await tx.query<{ id: string; title: string }>(`SELECT id,title FROM monitor_tasks WHERE organization_id=$1 AND project_id=$2 AND user_id=$3
    ORDER BY created_at DESC LIMIT 50`, owner(tx))).rows;
  let armed = 0;
  for (const r of rows) if (needsName(r.title) && await armTitle(tx, r.id, TITLE_RETRY_MS)) armed++;
  return armed;
}

async function nameTask(deps: ManagedDeps, scope: StoreScope, job: StoredJob) {
  const { database, origin } = deps;
  const p = payloadOf(job);
  const user = { ...scope, userId: p.userId };
  const round = p.round ?? 0;
  const ctx = await database.transaction(user, async tx => {
    const task = await loadTask(tx, p.taskId);
    if (!task || await namedByMoni(tx, p.taskId)) return;
    const brief = (await assignmentFor(tx, p.taskId, task.revision))?.brief;
    return { task, brief, main: await mainProfile(tx, origin) };
  });
  if (!ctx) return finish(deps, scope, job, { stale: true });
  const keep = async (reason: string) => {
    await database.transaction(user, async tx => {
      // Never the user's bare reply: a neutral name until moni can write one (the next main-session message tries again).
      const locked = await loadTask(tx, p.taskId, true);
      if (locked && needsName(locked.title) && locked.title !== UNNAMED_TITLE) await renameTask(tx, p.taskId, UNNAMED_TITLE);
      await appendAudit(tx, { action: "task.title.fallback", objectType: "task", objectId: p.taskId, outcome: "FAILED", details: { round, reason: reason.slice(0, 300) } });
    });
    return finish(deps, scope, job, { fallback: reason.slice(0, 300) });
  };
  if (!ctx.main) return keep("没有可用的主 Bot");
  const planned = await drivePlan<string>(deps, user, { taskId: p.taskId, revision: p.revision, purpose: "title", round, profile: ctx.main,
    first: async () => titlePrompt({ spec: ctx.task.spec, ...(ctx.brief ? { brief: ctx.brief } : {}) }), parse: async text => parseTitle(text) });
  if (planned.state === "pending") {
    const waited = await database.transaction(user, tx => tx.query<{ ms: number | null }>(`SELECT (extract(epoch from clock_timestamp()-min(created_at))*1000)::float8 AS ms
      FROM monitor_task_plans WHERE task_id=$1 AND purpose='title' AND round=$2`, [p.taskId, round])).then(r => r.rows[0]?.ms ?? 0);
    if ((waited ?? 0) > TITLE_WAIT_MS) return keep("主 Bot 没在 " + TITLE_WAIT_MS / 60_000 + " 分钟内起好名字");
    return wait(deps, user, job, planned.offline ? 10_000 : 2_000);
  }
  if (planned.state === "failed") return keep(planned.reason);
  await database.transaction(user, async tx => {
    const locked = await loadTask(tx, p.taskId, true);
    if (locked && !await namedByMoni(tx, p.taskId) && locked.title !== planned.value) {
      await renameTask(tx, p.taskId, await distinctTitle(tx, p.taskId, planned.value));
      await appendAudit(tx, { action: "task.title.written", objectType: "task", objectId: p.taskId, outcome: "SUCCEEDED", details: { round } });
    }
    if (!await completeJob(tx, { jobId: job.id, leaseToken: job.lease_token! })) throw new Error("LEASE_LOST");
  });
}

// ----- task.improve: the main Bot corrects a miss -----

const evidenceText = (failed: CheckResult[]) => failed.map(c => `${c.name}：${c.detail ?? "失败"}`).join("；");
export function reworkNote(message: string, failed: CheckResult[]): string {
  return `${message}\n\n验收证据：${evidenceText(failed)}`;
}

async function improve(deps: ManagedDeps, scope: StoreScope, job: StoredJob) {
  const { database, origin } = deps;
  const p = payloadOf(job);
  const user = { ...scope, userId: p.userId };
  const round = p.round ?? 1;
  const ctx = await database.transaction(user, async tx => {
    const task = await loadTask(tx, p.taskId);
    if (!current(task, p, "QUEUED") || !task!.managed_bot_id || !task!.managed_version) return;
    const v = await version(tx, task!.managed_bot_id, task!.managed_version);
    const result = (await tx.query<{ checks: CheckResult[] }>(`SELECT checks FROM monitor_task_acceptance_results WHERE task_id=$1 AND task_revision=$2
      ORDER BY checked_at DESC LIMIT 1`, [p.taskId, p.revision])).rows[0];
    const criteria = (await tx.query<{ checks: Check[]; rework_budget: number; rework_granted: number }>(`SELECT checks,rework_budget,rework_granted FROM monitor_task_acceptance_criteria
      WHERE task_id=$1 AND task_revision=$2`, [p.taskId, p.revision])).rows[0];
    const brief = (await assignmentFor(tx, p.taskId, p.revision))?.brief;
    return v && criteria && { task: task!, v, assignment: assignmentNote(brief, criteria.checks), evidence: result?.checks ?? [], left: criteria.rework_budget + criteria.rework_granted - round, main: await mainProfile(tx, origin) };
  });
  if (!ctx) return finish(deps, scope, job, { stale: true });
  const { task, v, evidence, main } = ctx;
  if (!main) return job.attempts >= MAX_WAIT ? failTask(deps, user, job, p, "没有可用的主 Bot，无法安排返工", "QUEUED") : wait(deps, user, job, 5_000, "等待主 Bot 连接", p);
  if (await parkedOverBudget(deps, user, job, p, round, "improve")) return;
  const failedEvidence = evidence.filter(c => !c.ok);
  // A row discrepancy has a bounded local repair. Keep the reserved round, lease,
  // same bot, original checks and audit path. Never rewrite a sent or completed plan.
  if (!p.note && failedEvidence.length === 1 && failedEvidence[0]!.name === selectionName) {
    const rule = selectionRuleWords(task.spec);
    await database.transaction(user, tx => tx.query(`UPDATE monitor_task_plans SET status='DONE',output=$4::jsonb,updated_at=clock_timestamp()
      WHERE task_id=$1 AND task_revision=$2 AND purpose='improve' AND round=$3 AND seq=1 AND status='SENDING' AND native_run IS NULL`,
    [p.taskId, p.revision, round, JSON.stringify({ value: { kind: "rework", message: selectionRepair + (rule ? "规则：" + rule : "") }, source: "row_selection" })]));
  }
  const planned = await drivePlan<{ kind: "rework"; message: string } | { kind: "config"; instructions: string; reason: string; version?: number }>(deps, user, {
    taskId: p.taskId, revision: p.revision, purpose: "improve", round, profile: main,
    first: async () => improvePrompt({ assignment: ctx.assignment, spec: task.spec, revision: p.revision, attempt: task.attempt, evidence: failedEvidence, bot: v.spec, version: v.version, left: Math.max(0, ctx.left),
      ...(p.note ? { blocked: p.note } : {}) }),
    parse: async text => {
      const r = parseImprovement(text);
      if ("problems" in r) return r;
      if (r.improvement.kind === "rework") return { ok: r.improvement };
      const checked = validateSpec({ ...v.spec, instructions: r.improvement.instructions }, { scope: await authorizedScope(deps.root),
        models: [{ ...v.spec.model }] });
      return "problems" in checked ? checked : { ok: r.improvement };
    } });
  if (planned.state === "pending") return wait(deps, user, job, 2_000, "正在分析漏检并安排改进", p);
  // An unusable answer still leaves the evidence: rework with it, the checks unchanged.
  const fix = planned.state === "done" ? planned.value : { kind: "rework" as const, message: FALLBACK_NOTE };
  if (fix.kind === "rework") return bind(deps, user, job, p, task.managed_bot_id!, task.managed_version!, `第 ${round} 次返工，交给子 Bot`, {
    attempt: task.attempt + 1, reason: "rework", note: reworkNote(fix.message, failedEvidence),
    ...(task.thread_id ? { continueThread: task.thread_id } : {}) });
  // A new configuration version on its own upstream Bot; the old version keeps serving.
  const next = await database.transaction(user, async tx => {
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [requestDigest(["managed-version", task.managed_bot_id])]);
    const plan = await latestPlan(tx, p.taskId, p.revision, "improve", round);
    const recorded = (plan?.output?.value as { version?: number } | undefined)?.version;
    if (recorded) return recorded;
    const n = (await tx.query<{ n: number }>(`SELECT coalesce(max(version),0)::int+1 AS n FROM monitor_managed_bot_versions WHERE managed_bot_id=$1`, [task.managed_bot_id])).rows[0]!.n;
    const spec = { ...v.spec, instructions: fix.instructions };
    await tx.query(`INSERT INTO monitor_managed_bot_versions (organization_id,project_id,user_id,managed_bot_id,version,upstream_bot_id,parent_version,spec,spec_hash,status,reason)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,'CREATING',$10)`, [...owner(tx), task.managed_bot_id, n, randomUUID(), v.version, JSON.stringify(spec), specHash(spec), fix.reason.slice(0, 500)]);
    await tx.query(`UPDATE monitor_task_plans SET output=jsonb_set(output,'{value,version}',to_jsonb($2::int)) WHERE id=$1`, [plan!.id, n]);
    await appendAudit(tx, { action: "managed_bot.version.proposed", objectType: "managed_bot", objectId: task.managed_bot_id!, outcome: "SUCCEEDED",
      details: { version: n, parent: v.version, reason: fix.reason.slice(0, 200), taskId: p.taskId } });
    return n;
  });
  const driven = await driveVersion(deps, user, task.managed_bot_id!, next, p.taskId);
  if (driven === "pending") return wait(deps, user, job, 2_000, `新配置 v${next} 正在用样本试跑`, p);
  if (driven !== "passed") {
    // B2: a candidate that could not be tried on the old misses (缺测) is held; one that failed them is rejected. Either
    // way v stays active and (flywheel R2c, real base r14b: two rejected candidates used up both rounds and the task never
    // ran again) this round reworks at once on v, so no rework is spent with nothing run. Design 7.5 step 2.
    // A version that never got created is unreadable, so the sweep removes whatever upstream has.
    if (!driven.held) await database.transaction(user, tx => tx.query(`UPDATE monitor_managed_bot_versions SET status='UNKNOWN',reason=coalesce(reason,$3)
      WHERE managed_bot_id=$1 AND version=$2 AND status='CREATING'`, [task.managed_bot_id, next, driven.failed.slice(0, 500)]));
    return bind(deps, user, job, p, task.managed_bot_id!, task.managed_version!,
      driven.held ? `新配置 v${next} 缺测没启用，按 v${v.version} 返工` : `新配置 v${next} 未通过样本，已保留 v${v.version}，按 v${v.version} 返工`, {
      attempt: task.attempt + 1, reason: "rework", note: reworkNote(FALLBACK_NOTE, failedEvidence),
      ...(task.thread_id ? { continueThread: task.thread_id } : {}) });
  }
  return bind(deps, user, job, p, task.managed_bot_id!, next, `按新配置重做，交给子 Bot`, {
    attempt: task.attempt + 1, reason: "rework", note: `子 Bot 已更新到 v${next}。上次验收证据：${evidenceText(failedEvidence)}` });
}

// ----- reclaim -----

// Design P2-1: grantTemporaryTools (a temporary widening of a version's toolScope) is gone: it could only grant what
// native:* already covered, and widening a running Bot crosses tasks (design P0-2). A grant is per task now (task keys
// and PA-02 grants); the sweep still clears a temporary_grant an older install left behind.

// P1-2: a replaced version stays available for rollback this long, and the
// newest replaced version is always kept.
export const RETIRED_KEEP_MS = 24 * 3_600_000;
// Trial and sample folders are removed this long after their run finished.
const SAMPLE_KEEP_MS = 3_600_000;

/**
 * Revoke expired temporary grants and delete idle, retired (past the rollback
 * window), rejected or unreadable upstream Bots, and old trial folders.
 * A version is marked RECLAIMING under the bind lock before its upstream Bot
 * is deleted, so no task can be bound to it meanwhile. Returns what changed.
 */
export async function sweepManaged(deps: ManagedDeps, user: StoreScope) {
  const { database, origin } = deps;
  const done = { revoked: 0, reclaimed: 0, live: 0 };
  const versions = await database.transaction(user, tx => tx.query<VersionRow & { bot_status: string; active_version: number | null; idle: boolean;
    keep_retired: boolean }>(
    `SELECT v.*,b.status AS bot_status,b.active_version,
        b.last_used_at < clock_timestamp()-make_interval(mins=>b.idle_reclaim_minutes) AS idle,
        (v.status='RETIRED' AND (v.retired_at IS NULL OR v.retired_at > clock_timestamp()-make_interval(secs=>$1::double precision/1000)
          OR NOT EXISTS (SELECT 1 FROM monitor_managed_bot_versions n WHERE n.managed_bot_id=v.managed_bot_id AND n.status='RETIRED'
            AND n.retired_at > v.retired_at))) AS keep_retired
      FROM monitor_managed_bot_versions v JOIN monitor_managed_bots b ON b.id=v.managed_bot_id
     WHERE v.status IN ('ACTIVE','RETIRED','REJECTED','CANDIDATE','UNKNOWN','RECLAIMING')`, [RETIRED_KEEP_MS])).then(r => r.rows);
  for (const v of versions) {
    if (v.temporary_grant && Date.parse(v.temporary_grant.expiresAt) <= Date.now() && ["ACTIVE", "RETIRED", "CANDIDATE"].includes(v.status)) {
      const ok = await native(origin, "bots/" + v.upstream_bot_id, { toolScope: effectiveTools({ spec: v.spec, temporary_grant: null }) }, "PATCH").then(() => true, () => false);
      if (ok) {
        await database.transaction(user, async tx => {
          await tx.query(`UPDATE monitor_managed_bot_versions SET temporary_grant=NULL WHERE managed_bot_id=$1 AND version=$2`, [v.managed_bot_id, v.version]);
          await appendAudit(tx, { action: "managed_bot.grant.revoked", objectType: "managed_bot", objectId: v.managed_bot_id, outcome: "SUCCEEDED",
            details: { version: v.version, tools: v.temporary_grant!.tools } });
        });
        done.revoked++;
      }
    }
    // A candidate still in its trial is never reclaimed here.
    const candidate = v.status === "RECLAIMING" || v.status === "REJECTED" || v.status === "UNKNOWN" ||
      (v.status === "RETIRED" && !v.keep_retired) || (v.status === "ACTIVE" && v.idle);
    if (!candidate) { if (v.status === "ACTIVE") done.live++; continue; }
    const marked = v.status === "RECLAIMING" || await database.transaction(user, async tx => {
      // The same lock bind() takes: a task is either bound before this, or sees RECLAIMING and is refused.
      await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [requestDigest(["managed-bind", v.managed_bot_id, v.version])]);
      const live = (await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM monitor_tasks t WHERE t.organization_id=$1 AND t.project_id=$2
        AND t.user_id=$3 AND t.managed_bot_id=$4 AND t.managed_version=$5 AND t.status NOT IN ('DONE','FAILED','CANCELLED')`,
        [...owner(tx), v.managed_bot_id, v.version])).rows[0]!.n;
      if (live) return false;
      const r = await tx.query(`UPDATE monitor_managed_bot_versions SET status='RECLAIMING',reason=coalesce(reason,$4)
        WHERE managed_bot_id=$1 AND version=$2 AND status=$3`, [v.managed_bot_id, v.version, v.status, "回收前状态 " + v.status]);
      if (!r.rowCount) return false;
      // An idle active version takes its Bot with it: the next task of this capability designs a new one.
      if (v.status === "ACTIVE") await tx.query(`UPDATE monitor_managed_bots SET status='RECLAIMED',updated_at=clock_timestamp() WHERE id=$1 AND active_version=$2`,
        [v.managed_bot_id, v.version]);
      return true;
    });
    if (!marked) { if (v.status === "ACTIVE") done.live++; continue; }
    // A failed delete stays RECLAIMING and is retried by the next sweep.
    if (!await deleteUpstream(origin, v.upstream_bot_id)) continue;
    await database.transaction(user, async tx => {
      const r = await tx.query(`UPDATE monitor_managed_bot_versions SET status='RECLAIMED',reclaimed_at=clock_timestamp() WHERE managed_bot_id=$1 AND version=$2 AND status='RECLAIMING'`,
        [v.managed_bot_id, v.version]);
      if (!r.rowCount) return;
      await revokeBotTokens(tx, [v.upstream_bot_id], "reclaimed");
      await appendAudit(tx, { action: "managed_bot.reclaimed", objectType: "managed_bot", objectId: v.managed_bot_id, outcome: "SUCCEEDED",
        details: { version: v.version, from: v.status } });
    });
    done.reclaimed++;
  }
  await removeSampleFolders(deps, user);
  return done;
}

/** Delete finished trial/sample folders under <root>/.moni-samples (evidence stays in the run row). */
async function removeSampleFolders(deps: ManagedDeps, user: StoreScope) {
  const base = join(await realpath(deps.root).catch(() => resolve(deps.root)), ".moni-samples");
  const runs = await deps.database.transaction(user, tx => tx.query<{ id: string; workspace_path: string }>(`SELECT id,workspace_path
    FROM monitor_managed_bot_runs WHERE kind IN ('trial','sample') AND status IN ('PASSED','FAILED','UNKNOWN') AND workspace_path IS NOT NULL
      AND finished_at < clock_timestamp()-make_interval(secs=>$1::double precision/1000) LIMIT 200`, [SAMPLE_KEEP_MS])).then(r => r.rows);
  for (const r of runs) {
    // Only a folder this server created: <root>/.moni-samples/<run id>.
    if (r.workspace_path === join(base, r.id)) await rm(r.workspace_path, { recursive: true, force: true }).catch(() => undefined);
    await deps.database.transaction(user, tx => tx.query(`UPDATE monitor_managed_bot_runs SET workspace_path=NULL WHERE id=$1`, [r.id]));
  }
}

async function sweepJob(deps: ManagedDeps, scope: StoreScope, job: StoredJob) {
  const userId = (job.payload as { userId?: unknown }).userId;
  if (typeof userId !== "string") throw new Error("SWEEP_PAYLOAD_INVALID");
  const user = { ...scope, userId };
  const result = await sweepManaged(deps, user);
  await deps.database.transaction(user, async tx => {
    // Keep sweeping while anything can still be reclaimed; stop when nothing is left.
    const left = (await tx.query(`SELECT 1 FROM monitor_managed_bot_versions WHERE status IN ('ACTIVE','RETIRED','REJECTED','CANDIDATE','UNKNOWN','RECLAIMING') LIMIT 1`)).rowCount;
    const ok = left ? await rescheduleJob(tx, { jobId: job.id, leaseToken: job.lease_token!, delayMs: deps.sweepEveryMs ?? 10 * 60_000 })
      : await completeJob(tx, { jobId: job.id, leaseToken: job.lease_token!, result });
    if (!ok) throw new Error("LEASE_LOST");
  });
}
