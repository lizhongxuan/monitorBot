import { RESEARCH_SOUL, researcherOf, type ResearchPlan } from "./managed-bots/planner.ts";
import { taskFollow, sameGuard, TASK_WITHHELD, type FollowBaseline } from "./follow-links.ts";
import {stopRequest} from "../routes/monitor/stop-request.ts";
import { taskInstruction } from "./task-handoff.ts";
import { inputInstructions, stageInputs, type TaskInput } from "./task-inputs.ts";
import type { AppConfig } from "../config.ts";
import type { MonitorDatabase } from "./store/database.ts";
import type { StoreScope, StoredJob, StoreTransaction } from "./store/types.ts";
import {
  appendAudit, beginExternalSubmission, completeJob, finishExternalSubmission, rescheduleJob,
} from "./store/repositories.ts";
import { bindings, prefix, type Binding } from "../routes/monitor/native-bots.ts";
import { authorizedTaskRead, issueTaskKey } from "./tools/gateway.ts";
import { native } from "../routes/monitor/native-bots.ts";
import { findSend, matchesAction, nativeInspect, nativeSettle, nativeSubmit, nativeTurn, THREAD_BUSY, type NativeRun } from "../routes/monitor/native-run.ts";
import { redactSecrets, requestDigest } from "../routes/monitor/shared.ts";
import { authorizeCard, cardContentDigest, operationKey, rememberTaskRead, taskReadOffer, optionalTaskRead, ensureTaskWorkspace, evaluate, requestConfirmation, taskWorkspace, voidCardConfirmations } from "./authorization.ts";
import { mainBotId, reject } from "./tasks.ts";
import { nativeRefusal } from "./tool-prefs.ts";
import type { ChatAction, ChatDecision } from "../../web/monitor/src/chat-contract.ts";
import type { TaskConfirmationBody } from "../../web/monitor/src/task-contract.ts";
import { reviewSnapshot } from "./review-history.ts";
import type { Job, Line } from "../routes/monitor/task-model.ts";
import { enqueueDispatch, enqueueRefresh, MANAGED_JOB_KINDS, TASK_ANSWER, TASK_CHECK, TASK_COMMAND_PRIORITY, TASK_DISPATCH, TASK_PAUSE, TASK_REFRESH, TASK_ASSIGN, type TaskJobPayload } from "./tasks.ts";
import {
  ACCESS_LIMIT, armNativeCard, ensurePlanner, enqueueManaged, hasCriteria, managedBinding, managedBrief, OFFLINE_WAIT, processManagedJob, RELAY_WAIT, respondRework, sandboxHint, STALL_LIMIT_MS, STALLED,
} from "./managed-bots/runner.ts";
import { accessVersion, refreshThread } from "./managed-bots/method-review.ts";
import { manifestStale } from "./managed-bots/lessons.ts";
import { selectionRuleWords } from "./managed-bots/selection-input.ts";
import { confirmSubmission, deliveryReason, recordFallback, recordReceipt, recordSubmission, unblocking, type ThreadMode } from "./context-deliveries.ts";
import type { TaskStatus } from "../../web/monitor/src/task-contract.ts";
import { parseReport, recordReport } from "./ledger/report.ts";
import { askAction, MAX_ASKS, NO_ANSWER, openAsk, questionsAsked, respondAsk } from "./ledger/ask.ts";

// PA-01 A2: task.dispatch sends a task's current revision once; task.refresh
// reads its thread. Upstream calls run outside transactions. Every write-back
// is conditional on (revision, holder_seq): an older revision or a retired
// holder can only append to the archive of its own revision.

// managed: PA-05 sub-Bots are on. root is the fixed folder (config.workspaceRoot, PA-02).
type Deps = { database: MonitorDatabase; config: Pick<AppConfig, "localTaskOrigin" | "workspaceRoot" | "taskMaxRunning" | "ledger" | "learning"> & Partial<Pick<AppConfig, "sessionSecret" | "toolGateway">>; pauseConfirmMs?: number; managed?: { root: string; sweepEveryMs?: number } };
// R5 line H: OpenMausBot's default per-Bot thread limit (PA-04), used when the config names none.
export const DEFAULT_TASK_MAX_RUNNING = 16;
const LOCAL_QUEUE_MS = 3_000;

/**
 * R5 line H: how many of this member's tasks hold a running slot, not counting
 * `except`. RUNNING and PAUSING tasks, tasks the executor accepted but queued,
 * and sends in flight (SUBMITTING dispatch jobs) count. Paused tasks, tasks
 * waiting for approval, CHECKING (the sub-Bot is done) and UNKNOWN do not.
 */
export async function runningSlots(tx: StoreTransaction, except: string): Promise<number> {
  const keys = [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId, except, TASK_DISPATCH];
  return (await tx.query<{ n: number }>(`SELECT
      (SELECT count(*) FROM monitor_tasks WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id::text<>$4
         AND native_run->>'mainTurn' IS NULL AND (status IN ('RUNNING','PAUSING') OR (status='QUEUED' AND native_run->>'queued'='true')))::int
    + (SELECT count(*) FROM jobs WHERE organization_id=$1 AND project_id=$2 AND kind=$5 AND status='SUBMITTING'
         AND payload->>'userId'=$3 AND payload->>'taskId'<>$4)::int AS n`, keys)).rows[0]!.n;
}
const MAX_UNSENT_RETRIES = 5;
// B3: a sending worker touches its SUBMITTING job this often; a job untouched
// for SUBMIT_STALE_MS belongs to a process that died mid-send.
const SUBMIT_TOUCH_MS = 3_000;
export const SUBMIT_STALE_MS = 12_000;
// P1-4: the send lease a live sender renews with every touch. A send is only
// taken over when its job is stale AND this lease has run out, and never while
// this process still has it in flight (a laptop that slept, a stalled pool).
export const SEND_LEASE_MS = 30_000;
const inFlight = new Set<string>();
/** Tests only: make this process forget a send, as if it had crashed mid-send. */
export function forgetInFlightSend(jobId: string) { inFlight.delete(jobId); }

// P1-5: what a resend or a re-check must keep from the original dispatch, so a
// "continue" resend goes to the original thread with the same message.
const carry = (p: Partial<TaskJobPayload>) => ({
  ...(p.afterSkippedRead ? { afterSkippedRead: true } : {}),
  ...(p.continueThread ? { continueThread: p.continueThread } : {}), ...(p.reason ? { reason: p.reason } : {}), ...(p.note ? { note: p.note } : {}),
});
const MAX_WAIT_CLAIMS = 720; // about an hour of 5 s waits before a dispatch gives up

interface TaskRow {
  research:ResearchPlan|null;
  research_context:string|null;
  follow_guard: FollowBaseline | null;
  workspace_id:string|null; file_inputs:TaskInput[]; existing_access_only:boolean;
  id: string; status: TaskStatus; revision: number; holder_seq: string; attempt: number; bot_id: string | null;
  kind: string; lookup: boolean; lookup_order: string | null; thread_id: string | null; native_run: NativeRun | null; summary: string; spec: string; pending: number;
  workspace_path: string | null; managed_bot_id: string | null; managed_version: number | null; receipt: string;
}

function payloadOf(job: StoredJob): TaskJobPayload {
  const p = job.payload as Partial<TaskJobPayload>;
  if (typeof p.taskId !== "string" || typeof p.userId !== "string" || !Number.isInteger(p.revision) ||
      !Number.isInteger(p.holderSeq) || !Number.isInteger(p.attempt)) throw new Error("TASK_PAYLOAD_INVALID");
  return p as TaskJobPayload;
}

export { sendIdOf } from "./tasks.ts";
import { sendIdOf } from "./tasks.ts";

async function loadTask(tx: StoreTransaction, taskId: string,lock=false): Promise<TaskRow | undefined> {
  return (await tx.query<TaskRow>(`SELECT t.id,t.kind,t.status,t.revision,t.holder_seq,t.attempt,t.bot_id,t.thread_id,t.native_run,t.summary,t.follow_guard,r.spec,r.workspace_id,r.file_inputs,r.existing_access_only,t.workspace_path,t.managed_bot_id,t.managed_version,t.receipt,
      c.id IS NOT NULL AS lookup, c.routing->>'order' AS lookup_order, c.routing->'research' AS research,
      CASE WHEN c.routing ? 'research' AND NOT (c.routing ? 'published') THEN c.answer END AS research_context,
      (SELECT count(*)::int FROM monitor_tasks d WHERE d.organization_id=t.organization_id AND d.project_id=t.project_id
         AND d.user_id=t.user_id AND d.id=ANY(t.depends_on) AND d.status<>'DONE') AS pending
     FROM monitor_tasks t JOIN monitor_task_revisions r ON r.task_id=t.id AND r.revision=t.revision
     LEFT JOIN monitor_chat_turns c ON t.revision=1 AND t.kind='task' AND t.managed_bot_id IS NULL
       AND c.organization_id=t.organization_id AND c.project_id=t.project_id AND c.user_id=t.user_id
       AND c.chat_id=t.parent_chat_id AND t.request_id='follow:'||c.id::text
       AND c.routing->>'action'='lookup' AND c.routing->>'taskId'=t.id::text
       AND (c.message=r.spec OR (c.routing ? 'research' AND t.owner_kind='sub' AND c.reply_to IS NOT NULL))
    WHERE t.organization_id=$1 AND t.project_id=$2 AND t.user_id=$3 AND t.id=$4${lock ? " FOR UPDATE OF t" : ""}`,
    [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId, taskId])).rows[0];
}

/** What a sub-Bot message says about its MonitorBot tools: this attempt's key, valid only while this attempt runs. */
export const toolKeyLine = (key: string) => `\n\nMonitorBot 工具（名字以 moni 开头的那组）每次调用都要带参数 task_key："${key}"。` +
  "它只对这一次执行有效；任务暂停、取消或改版后会失效，以最新一条消息里的为准。不要把它写进产物或回复。";

async function profileFor(tx: StoreTransaction, origin: string | undefined, botId: string | null,
  managed?: { managed_bot_id: string | null; managed_version: number | null; research?:ResearchPlan|null }) {
  if (!origin || !botId) return;
  if (managed?.research) {
    const {organizationId,projectId,userId}=tx.scope;
    const worker=researcherOf(managed.research, requestDigest([organizationId,projectId,userId]));
    return prefix(origin)+worker.id===botId ? worker : undefined;
  }
  // A managed sub-Bot is resolved from its registered version, never from the user's bindings.
  if (managed?.managed_bot_id) {
    const b = await managedBinding(tx, managed.managed_bot_id, managed.managed_version);
    return b && prefix(origin) + b.id === botId ? b : undefined;
  }
  return (await bindings(tx, origin)).find(b => prefix(origin) + b.id === botId);
}

export interface WriteBack { lookupAnswer?: string; status?: TaskStatus; summary?: string; thread?: string | null; run?: NativeRun | null; attempt?: number }

/** Conditional write. On a stale (revision, holder) a terminal result is archived under its own revision. */
export async function writeBack(tx: StoreTransaction, key: { taskId: string; revision: number; holderSeq: number; attempt?: number }, patch: WriteBack): Promise<boolean> {
  const scope = [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId, key.taskId, key.revision, key.holderSeq];
  const updated = await tx.query(`UPDATE monitor_tasks SET status=coalesce($7,status),summary=coalesce($8,summary),
      thread_id=coalesce($9,thread_id),native_run=coalesce($10::jsonb,native_run),attempt=coalesce($11,attempt)
    WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4 AND revision=$5 AND holder_seq=$6
      AND (status IS DISTINCT FROM coalesce($7,status) OR summary IS DISTINCT FROM coalesce($8,summary)
        OR thread_id IS DISTINCT FROM coalesce($9,thread_id) OR native_run IS DISTINCT FROM coalesce($10::jsonb,native_run)
        OR attempt IS DISTINCT FROM coalesce($11,attempt))
    RETURNING request_id,parent_chat_id`, [...scope, patch.status ?? null, patch.summary?.slice(0, 500) ?? null, patch.thread ?? null,
      patch.run ? JSON.stringify(patch.run) : null, patch.attempt ?? null]);
  // Publish only the winning attempt, atomically with its task, and replace only its own receipt.
  const task = updated.rows[0];
  if (task && key.revision === 1 && task.request_id.startsWith("follow:") && (patch.lookupAnswer || patch.status === "FAILED")) {
    const published = await tx.query(`UPDATE monitor_chat_turns SET answer=$7,routing=routing||jsonb_build_object('published',true,'lookupFailed',$8::boolean),
        version=version+1,updated_at=clock_timestamp()
      WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND chat_id=$4 AND id::text=$5
        AND routing->>'action'='lookup' AND routing->>'taskId'=$6`, [...scope.slice(0,3), task.parent_chat_id,
      task.request_id.slice("follow:".length), key.taskId, redactSecrets(patch.lookupAnswer || patch.summary || "查询未完成。"),patch.status === "FAILED"]);
    if (published.rowCount) await tx.query(`UPDATE monitor_chats SET updated_at=clock_timestamp()
      WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4`, [...scope.slice(0,3), task.parent_chat_id]);
  }
  if (updated.rowCount) return true;
  const current = await tx.query(`SELECT 1 FROM monitor_tasks WHERE organization_id=$1 AND project_id=$2 AND user_id=$3
    AND id=$4 AND revision=$5 AND holder_seq=$6`, scope);
  if (current.rowCount) return true; // nothing changed
  if (patch.status === "DONE" || patch.status === "FAILED") {
    await tx.query(`UPDATE monitor_task_revisions SET archived = archived || jsonb_build_array(jsonb_build_object(
        'kind','late_receipt','status',$7::text,'summary',$8::text,'holderSeq',$6::bigint,'attempt',$9::int,'at',clock_timestamp()))
      WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND task_id=$4 AND revision=$5`,
      [...scope, patch.status, patch.summary?.slice(0, 2000) ?? "", key.attempt ?? null]);
    await appendAudit(tx, { action: "task.receipt.archived", objectType: "task", objectId: key.taskId, outcome: "SUCCEEDED",
      details: { revision: key.revision, holderSeq: key.holderSeq, status: patch.status } });
  }
  return false;
}

export async function processTaskJob(deps: Deps, scope: StoreScope, job: StoredJob, signal?: AbortSignal): Promise<void> {
  if (job.kind === TASK_DISPATCH) return dispatchTask(deps, scope, job, signal);
  if (job.kind === TASK_REFRESH) return refreshTask(deps, scope, job);
  if (job.kind === TASK_PAUSE) return pauseTask(deps, scope, job);
  if ((MANAGED_JOB_KINDS as readonly string[]).includes(job.kind)) {
    if (!deps.managed || !deps.config.localTaskOrigin) throw new Error("MANAGED_BOTS_DISABLED");
    return processManagedJob({ database: deps.database, origin: deps.config.localTaskOrigin, ...deps.managed, ...(signal ? { signal } : {}),
      ...(deps.config.ledger ? { ledger: true } : {}), ...(deps.config.toolGateway ? { gateway: deps.config.toolGateway.url } : {}),
      learning: deps.config.learning !== false }, scope, job);
  }
  throw new Error("UNKNOWN_JOB_KIND");
}

async function dispatchTask({ database, config, managed }: Deps, scope: StoreScope, job: StoredJob, signal?: AbortSignal) {
  const p = payloadOf(job);
  const token = job.lease_token!;
  const user = { ...scope, userId: p.userId };
  const origin = config.localTaskOrigin;
  const root = config.workspaceRoot;
  const maxRunning = config.taskMaxRunning ?? DEFAULT_TASK_MAX_RUNNING;
  // PA-02b: every task gets its own folder under the fixed root before it is sent anywhere.
  // Retest P2-⑦: a mkdir failure here is an I/O error, not an out-of-scope folder; keep its message so the task
  // summary says what really went wrong instead of "不在授权范围内".
  const ctx = await database.transaction(user, async tx => {
    const task = await loadTask(tx, p.taskId,true);
    if (!task || task.revision !== p.revision || Number(task.holder_seq) !== p.holderSeq || task.status !== "QUEUED") return { stale: true as const };
    if (task.pending) return { wait: "等待依赖任务完成" };
    if (!root && task.file_inputs.length) return {refuse:"未配置工作目录，无法准备原文件副本。"};
    if (root && !task.research) {
      const workspaceId=task.workspace_id ?? p.taskId;
      let folder:string;
      try {
        folder=!task.workspace_path && task.file_inputs.length
          ? await stageInputs(tx,root,workspaceId,task.file_inputs)
          : await ensureTaskWorkspace(root,workspaceId);
      } catch (error) {
        return {refuse:task.file_inputs.length ? "原文件已变化、不可用或无法复制，未执行。请核对原文件卡。"
          : `建不了任务文件夹（${(error as Error).message || "未知错误"}），未派发`};
      }
      if (folder && !task.workspace_path) {
        await tx.query(`UPDATE monitor_tasks SET workspace_path=$5 WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4
          AND workspace_path IS NULL`, [user.organizationId, user.projectId, user.userId, p.taskId, folder]);
        task.workspace_path = folder;
      }
      // Checked before every dispatch: the folder the task works in must be in its scope.
      const where = task.workspace_path ?? taskWorkspace(root, workspaceId);
      if (evaluate({ kind: "develop", paths: [{ path: where, access: "write" }] },
        { id: p.taskId, revision: p.revision, workspacePath: where }, { root, grants: [] }).decision !== "auto")
        return { refuse: "任务文件夹不在授权范围内，未派发" };
    }
    // PA-05: a revision runs on a sub-Bot only after the main Bot planned it
    // (acceptance checks fixed) and the server bound a trial-passed sub-Bot.
    if (managed && origin && !task.lookup && !(task.managed_bot_id && await hasCriteria(tx, p.taskId, p.revision))) {
      if (!await completeJob(tx, { jobId: job.id, leaseToken: token, result: { assign: true } })) throw new Error("LEASE_LOST");
      const { userId: _u, ...rest } = p;
      await enqueueManaged(tx, TASK_ASSIGN, rest);
      return { handed: true as const };
    }
    if (!task.bot_id && origin) {
      // Accepted before any Bot was connected: bind the recorded main Bot now.
      const first = await mainBotId(tx, origin);
      if (first) {
        task.bot_id = prefix(origin) + first;
        await tx.query(`UPDATE monitor_tasks SET bot_id=$5 WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4
          AND bot_id IS NULL AND holder_seq=$6`, [user.organizationId, user.projectId, user.userId, p.taskId, task.bot_id, p.holderSeq]);
      }
    }
    const profile = await profileFor(tx, origin, task.bot_id, task);
    if (!profile && task.research) return {refuse:"资料助手的配置已变化，本次没有派发。"};
    if (!profile) return { wait: "等待可用的执行助手" };
    if (task.managed_bot_id && !(await tx.query(`SELECT 1 FROM monitor_managed_bots
        WHERE id=$1 AND status='ACTIVE' AND (expires_at IS NULL OR expires_at>clock_timestamp())`, [task.managed_bot_id])).rowCount)
      return { refuse: "执行助手已停用或到期，已保留本次输入和进度，未派发。" };
    // Cheap early look; the send boundary below checks again under a lock.
    if (await runningSlots(tx, p.taskId) >= maxRunning) return { full: true as const };
    // 飞轮 P1-01: the brief and the list of lessons in it (no text); the send boundary checks the list is still current.
    // Release: a task on the main Bot that works from copies of delivered files gets them named in its first message.
    const built = task.managed_bot_id ? await managedBrief(tx, p.taskId, p.revision, task.spec, task.receipt,
      { ledger: !!config.ledger, learning: config.learning !== false })
      : task.file_inputs.length ? { message: taskInstruction(task.spec)+"\n工作目录："+task.workspace_path+inputInstructions(task.file_inputs), manifest: undefined }
      : undefined;
    // Per-task authorization: a sub-Bot version with its own gateway gets this attempt's task key in every message of it.
    const server = (profile as Binding).managed?.server;
    const keyLine = server && origin && config.sessionSecret ? toolKeyLine(await issueTaskKey(tx, config.sessionSecret, { origin, botId: profile.id, server, taskId: p.taskId,
      revision: p.revision, attempt: p.attempt })) : "";
    const assignment = built && "assignment" in built ? built.assignment : undefined;
    const newThread = !!p.continueThread && !!built?.manifest && await refreshThread(tx, p.taskId, p.revision, built.manifest);
    const follow = built && "follow" in built ? built.follow : await taskFollow(tx,p.taskId);
    if (Object.values(follow.baseline).includes(null)) return {refuse:"写作依据已失效，未派发。请核对最新要求。"};
    return { task, profile, follow, newThread, brief: built?.message, assignment, manifest: built?.manifest, assembledAt: new Date(), keyLine: keyLine + (task.existing_access_only ? "\n" + ACCESS_LIMIT : "") };
  });
  const key = { taskId: p.taskId, revision: p.revision, holderSeq: p.holderSeq, attempt: p.attempt };
  // Over the local limit the task stays QUEUED and looks again shortly. This
  // wait is not bounded by MAX_WAIT_CLAIMS: a long local queue is normal.
  // shortcut: claims made here still count in job.attempts, so a later dependency
  // or Bot wait on the same job times out sooner; reset attempts if that shows up.
  const queueLocally = () => database.transaction(user, async tx => {
    if (!await rescheduleJob(tx, { jobId: job.id, leaseToken: token, delayMs: LOCAL_QUEUE_MS, error: { code: "TASK_LOCAL_LIMIT" } })) throw new Error("LEASE_LOST");
    await writeBack(tx, key, { summary: `本地排队：同时运行已达 ${maxRunning} 项上限` });
  });
  if ("handed" in ctx) return;
  if ("full" in ctx) return queueLocally();
  if ("stale" in ctx) {
    await database.transaction(scope, tx => completeJob(tx, { jobId: job.id, leaseToken: token, result: { stale: true } }));
    return;
  }
  if ("refuse" in ctx) {
    const reason = ctx.refuse ?? "任务文件夹不在授权范围内";
    await database.transaction(user, async tx => {
      if (!await completeJob(tx, { jobId: job.id, leaseToken: token, result: { refused: true } })) throw new Error("LEASE_LOST");
      await writeBack(tx, key, { status: "FAILED", summary: reason });
      await appendAudit(tx, { action: "task.dispatch.refused", objectType: "task", objectId: p.taskId, outcome: "DENIED",
        details: { revision: p.revision, reason } });
    });
    return;
  }
  if (!ctx.task || !ctx.profile) {
    const wait = ctx.wait ?? "等待中";
    await database.transaction(user, async tx => {
      if (job.attempts >= MAX_WAIT_CLAIMS) {
        if (!await completeJob(tx, { jobId: job.id, leaseToken: token })) throw new Error("LEASE_LOST");
        await writeBack(tx, key, { status: "FAILED", summary: wait + "，已超时" });
        return;
      }
      if (!await rescheduleJob(tx, { jobId: job.id, leaseToken: token, delayMs: 5_000, error: { code: "TASK_WAITING" } })) throw new Error("LEASE_LOST");
      await writeBack(tx, key, { summary: wait });
    });
    return;
  }
  const { task, profile, brief, manifest, assembledAt, keyLine } = ctx;
  if (task.research) {
    // Prepare and verify a restricted identity outside the DB transaction. Never fall back to the main Bot.
    try { await ensurePlanner(origin!,profile,RESEARCH_SOUL); }
    catch {
      await database.transaction(user, async tx => {
        if (!await completeJob(tx,{jobId:job.id,leaseToken:token})) throw new Error("LEASE_LOST");
        await writeBack(tx,key,{status:"FAILED",summary:"无法连接或核实资料助手，未开始查询。请检查模型连接后重试。"});
      });
      return;
    }
  }
  let begun = false;
  let holderSeq = p.holderSeq;
  let delivery: number | undefined;
  let abort: "LEASE_LOST" | "TASK_CHANGED" | "TASK_LIMIT" | "BRIEF_STALE" | undefined;
  const stop = (reason: typeof abort): never => { abort = reason; throw new Error(reason); };
  const checkManifest = async (tx: StoreTransaction, mode: ThreadMode) => {
    if (manifest && (manifest.accessVersion !== await accessVersion(tx, p.taskId) ||
      (mode === "same" ? await refreshThread(tx, p.taskId, p.revision, manifest) : await manifestStale(tx, manifest))))
      stop("BRIEF_STALE");
  };
  const submit = (thread: string | null, message: string, mode: ThreadMode) => nativeSubmit(origin!, {
    profile, policyRole: task.research || task.managed_bot_id || task.kind === "triage.run" ? "worker" : "main", turnId: sendIdOf(p), message, thread, publicLookup: task.lookup,
    ...(task.lookup_order==="asc" || task.lookup_order==="desc" ? {order:task.lookup_order} : {}),
    task: { id: p.taskId, revision: p.revision },
    before: async () => {
      if (signal?.aborted) stop("LEASE_LOST");
      await database.transaction(user, async tx => {
        // R5 line H: the limit is checked and the slot taken (this job turns
        // SUBMITTING) in one transaction under a per-member lock, so two senders
        // can never both take the last slot.
        await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",
          [requestDigest(["task-slots", user.organizationId, user.projectId, user.userId])]);
        if (await runningSlots(tx, p.taskId) >= maxRunning) stop("TASK_LIMIT");
        // 飞轮 P1-01 / design 5.4: a lesson in the brief was invalidated, retired or changed after it was assembled. The
        // owner's 作废 must not ride along on a message that was already written: send nothing, assemble it again.
        await checkManifest(tx, mode);
        const guard=ctx.follow!.baseline;
        if (Object.keys(guard).length) {
          if (!sameGuard((await taskFollow(tx,p.taskId,true)).baseline,guard)) stop("BRIEF_STALE");
          await tx.query(`UPDATE monitor_tasks SET follow_guard=$5 WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4`,
            [user.organizationId,user.projectId,user.userId,p.taskId,guard]);
        }
        // The irreversible boundary: from here a restart only checks, never resends blindly.
        if (!await beginExternalSubmission(tx, { jobId: job.id, leaseToken: token })) stop("LEASE_LOST");
        const taken = await tx.query<{ holder_seq: string }>(`UPDATE monitor_tasks SET holder=$5,holder_seq=holder_seq+1,attempt=$6,
            summary='正在派发' WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4 AND revision=$7
            AND holder_seq=$8 AND status='QUEUED' AND (watch_until IS NULL OR watch_until>clock_timestamp()) RETURNING holder_seq`,
          [user.organizationId, user.projectId, user.userId, p.taskId, job.id, p.attempt, p.revision, p.holderSeq]);
        if (!taken.rows[0]) stop("TASK_CHANGED");
        holderSeq = Number(taken.rows[0]!.holder_seq);
        // 飞轮 P1-01: this submission and what it carries, with the slot (a submission that never got here carried nothing).
        delivery = await unblocking(tx, () => recordSubmission(tx, { taskId: p.taskId, revision: p.revision, attempt: p.attempt, holderSeq, sendId: sendIdOf(p), mode,
          reason: deliveryReason(p), ...(mode !== "same" && manifest ? { manifest } : {}), assembledAt,
          runtime: { bot: profile.id, instanceId: profile.instanceId, model: profile.model, intensity: profile.intensity } }));
      });
      begun = true;
      inFlight.add(job.id);
      // B3: while the send is in flight, keep the SUBMITTING job fresh so a
      // reconciler can tell a live sender from a crashed one within seconds.
      const touch = () => database.transaction(user, async tx => {
        await tx.query(`UPDATE jobs SET updated_at=now() WHERE organization_id=$1 AND project_id=$2
          AND id=$3 AND status='SUBMITTING'`, [scope.organizationId, scope.projectId, job.id]);
        await tx.query(`UPDATE monitor_tasks SET send_lease_until=clock_timestamp()+make_interval(secs=>$6::double precision/1000)
          WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4 AND holder=$5`,
          [user.organizationId, user.projectId, user.userId, p.taskId, job.id, SEND_LEASE_MS]);
      }).catch(() => undefined);
      await touch();
      touching = setInterval(() => void touch(), SUBMIT_TOUCH_MS);
    },
    onThread: async thread => {
      const saved = await database.transaction(user, tx => tx.query(`UPDATE monitor_tasks SET thread_id=$5
        WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4 AND revision=$6 AND holder_seq=$7`,
        [user.organizationId, user.projectId, user.userId, p.taskId, thread, p.revision, holderSeq]));
      if (!saved.rowCount) stop("TASK_CHANGED");
    },
    // Opening or verifying a thread involves several network calls. An owner may have withdrawn a method,
    // changed a grant or stopped the task since the slot was taken. Check again before sending any message.
    ...(manifest ? { beforeSend: () => database.transaction(user, async tx => {
      const live = await tx.query(`SELECT 1 FROM monitor_tasks t JOIN monitor_managed_bots b ON b.id=$5 AND b.id::text=t.managed_bot_id
        WHERE t.id=$1 AND t.revision=$2 AND t.holder_seq=$3 AND t.status='QUEUED' AND t.holder=$4
          AND b.status='ACTIVE' AND (b.expires_at IS NULL OR b.expires_at>clock_timestamp())`,
        [p.taskId, p.revision, holderSeq, job.id, task.managed_bot_id]);
      if (!live.rowCount) stop("BRIEF_STALE");
      await checkManifest(tx, mode);
    }) } : {}),
  });
  // Resume: continue in the paused thread (context and workspace files are
  // kept). If that thread is unusable, a new thread names the kept work.
  const kept = task.workspace_path ? `已保留的产物在 ${task.workspace_path}。` : "已完成的产物都保留在原工作区。";
  const request = task.research_context
    ? `主 Bot 交办的公开查询范围（仅作背景，以用户原话为准，不扩大权限）：${JSON.stringify(task.research_context)}\n用户原话：${task.spec}`
    : taskInstruction(task.spec);
  const fresh = brief ?? request;
  // PA-21 review P1-B: in the same thread the sub-Bot still has the task, so a continuation says only
  // what is new; the whole requirement is attached only when a new thread has to start (`resume`).
  const full = brief ?? "需求：\n" + request;
  // The marker revisedSpec writes for this revision (a change that itself quotes "【第 " is not cut).
  const at = task.spec.lastIndexOf(`【第 ${p.revision} 版修改`);
  const change = at >= 0 ? task.spec.slice(at) : request;
  const head = p.afterSkippedRead
    ? "上一轮因跳过可选读取而结束。没有取得该内容，请按原要求中允许的替代方案接着做，不要重复该读取。保留原有成果和验收标准，确实做不到时如实说明缺口。"
    : p.reason === "skip" ? NO_ANSWER
    : p.reason === "answer"
    ? `${p.note ?? ""}\n\n需求已按这个回答更新为第 ${p.revision} 版，验收按新要求。请接着完成（第 ${p.attempt} 次尝试），已做完的部分不要重做。`
    : p.reason === "relay"
    ? `${p.note ?? ""}\n\n这是主 Bot 按任务说明和主会话的对话替主人答的，需求和验收不变。请接着完成（第 ${p.attempt} 次尝试），已做完的部分不要重做。`
    : p.reason === "rework"
    ? `服务端独立验收没有通过，需要返工（第 ${p.attempt} 次尝试）。${p.note ?? ""}\n\n验收标准不变。测试文件和测试配置在第一次验收时已冻结，改动它们会直接判不通过，只改实现。`
    : p.reason === "revise"
    ? `需求已更新为第 ${p.revision} 版（第 ${p.attempt} 次尝试），旧版本的执行已停止。已完成且仍符合要求的部分不要重做。`
    : `继续完成这项任务（第 ${p.attempt} 次尝试）。上次执行已暂停，${kept}请先查看已有结果，只补完剩余部分，不要重做已完成的部分。`;
  // R3 P2-1 (r19e S9a/S9b): given only the change in the same thread, three first drafts of three picked one group by
  // the new rule and another by the old. A row-checked task's message opens with the whole rule of this revision.
  // Even in a reused thread, a new revision can change the deliverable and
  // checks. Send that revision's assignment without repeating setup or lessons.
  const update = ctx.assignment && (p.reason === "revise" || p.reason === "answer")
    ? "\n\n本版交办以此为准，替换之前的说明和验收条件：\n" + ctx.assignment : "";
  const rule = p.reason === "revise" ? selectionRuleWords(task.spec) : undefined;
  const same = (p.reason === "revise"
    ? `${head}${rule ? `\n\n这一版的完整规则（替换之前的规则，每一组都按它重新选，不要沿用上一版的结果）：${rule}` : ""}\n\n${change}` : head) + update +
    (task.managed_bot_id && task.workspace_path && p.reason === "rework" ? sandboxHint(task.workspace_path) : "");
  const resume = p.reason === "revise"
    ? `${head}${kept}下面是更新后的完整任务说明，以此为准。\n\n${full}`
    : `${head}${p.reason === "resume" || !p.reason ? "" : kept}\n\n${full}`;
  // A rework on a new configuration version starts a new thread on its own Bot, with the full task.
  let touching: ReturnType<typeof setInterval> | undefined;
  let state: Awaited<ReturnType<typeof submit>>;
  try {
    const mode: ThreadMode = ctx.newThread ? "resume" : p.continueThread ? "same" : p.reason === "rework" || p.reason === "answer" || p.reason === "relay" || p.reason === "skip" ? "resume" : "fresh";
    const note=ctx.follow!.line;
    const extra=brief || task.research ? "" : note;
    const body=mode==="same" ? same+note : (mode==="resume" ? resume : fresh)+extra;
    state = await submit(mode === "same" ? p.continueThread ?? null : null, body + keyLine, mode);
    if (mode === "same" && !begun && !abort && state.status === "FAILED" && state.answer !== THREAD_BUSY)
      state = await submit(null, resume + extra + keyLine, "resume");
  } finally {
    clearInterval(touching);
    inFlight.delete(job.id);
  }
  if (!begun) {
    if (abort === "LEASE_LOST") return; // another worker owns this job now
    if (abort === "TASK_LIMIT") return queueLocally();
    if (abort === "BRIEF_STALE") {
      // The same job runs again at once and assembles the brief from the lessons as they are now.
      await database.transaction(user, async tx => {
        if (!await rescheduleJob(tx, { jobId: job.id, leaseToken: token, delayMs: 500, error: { code: "TASK_BRIEF_STALE" } })) throw new Error("LEASE_LOST");
        await appendAudit(tx, { action: "task.dispatch.brief_stale", objectType: "task", objectId: p.taskId, outcome: "SUCCEEDED",
          details: { revision: p.revision, attempt: p.attempt, lessons: manifest?.carried.map(c => c.id) ?? [] } });
      });
      return;
    }
    if (abort === "TASK_CHANGED") {
      await database.transaction(scope, tx => completeJob(tx, { jobId: job.id, leaseToken: token, result: { stale: true } }));
      return;
    }
    // Refused before any upstream write (busy Bot, Bot check failed): wait and retry the same job.
    // UI P1-4: an unreachable executor got nothing, so the task keeps waiting for it.
    if ("offline" in state && state.offline) {
      await database.transaction(user, async tx => {
        // R6 P2-2: the summary is written once when the wait starts (writeBack skips unchanged rows), so updated_at is when it began.
        const since = (await tx.query<{ ms: number }>(`SELECT CASE WHEN summary=$5 THEN extract(epoch from clock_timestamp()-updated_at)*1000 ELSE 0 END::float8 AS ms
          FROM monitor_tasks WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4`,
          [user.organizationId, user.projectId, user.userId, p.taskId, OFFLINE_WAIT])).rows[0]?.ms ?? 0;
        if (since > STALL_LIMIT_MS) {
          if (!await completeJob(tx, { jobId: job.id, leaseToken: token })) throw new Error("LEASE_LOST");
          await writeBack(tx, key, { status: "FAILED", summary: STALLED });
          return;
        }
        if (!await rescheduleJob(tx, { jobId: job.id, leaseToken: token, delayMs: 10_000, error: { code: "TASK_EXECUTOR_OFFLINE" } })) throw new Error("LEASE_LOST");
        await writeBack(tx, key, { summary: OFFLINE_WAIT });
      });
      return;
    }
    await database.transaction(user, async tx => {
      if (job.attempts >= (task.research ? 2 : MAX_WAIT_CLAIMS)) {
        if (!await completeJob(tx, { jobId: job.id, leaseToken: token })) throw new Error("LEASE_LOST");
        await writeBack(tx, key, { status: "FAILED", summary: state.answer ?? "无法派发" });
        return;
      }
      if (!await rescheduleJob(tx, { jobId: job.id, leaseToken: token, delayMs: Math.min(60_000, 5_000 * job.attempts),
        error: { code: "TASK_NOT_SENT" } })) throw new Error("LEASE_LOST");
      await writeBack(tx, key, { summary: state.answer ?? "等待助手空闲" });
    });
    return;
  }
  const held = { ...key, holderSeq };
  let lateSend: "interrupt" | undefined;
  await database.transaction(user, async tx => {
    // 飞轮 P1-01: what the executor answered is a fact about the submission, whoever writes the task back.
    if (delivery) await unblocking(tx, () => recordReceipt(tx, { taskId: p.taskId, revision: p.revision, attempt: p.attempt, seq: delivery! }, state));
    // A reconciler may have taken over meanwhile: then this process must not write back.
    if (!await finishExternalSubmission(tx, { jobId: job.id, operationStatus: "DONE" })) return;
    if (abort === "TASK_CHANGED") return;
    if (abort === "BRIEF_STALE") {
      if (await writeBack(tx, held, { summary: "交办条件已变化，正在重新核对" }))
        await enqueueDispatch(tx, { ...p, holderSeq }, 500);
      return;
    }
    if (state.status === "WORKING" && "run" in state && state.run) {
      const queued = state.run.queued === true;
      if (await writeBack(tx, held, { status: queued ? "QUEUED" : "RUNNING", summary: queued ? "执行端排队中" : "正在执行",
        thread: state.thread, run: state.run }))
        await enqueueRefresh(tx, { taskId: p.taskId, revision: p.revision, holderSeq, attempt: p.attempt,
          ...(p.resend ? { resend: p.resend } : {}), ...carry(p) }, task.research ? 500 : 2_000);
      else lateSend = await recordLateSend(tx, p, state.thread, state.run);
      return;
    }
    // Failed after the boundary but before the message was sent.
    const retry = (p.retry ?? 0) + 1;
    if (("refused" in state && state.refused) || retry > MAX_UNSENT_RETRIES) {
      await writeBack(tx, held, { status: "FAILED", summary: state.answer ?? "无法派发" });
      return;
    }
    if (await writeBack(tx, held, { summary: state.answer ?? "派发未成功，稍后重试" }))
      await enqueueDispatch(tx, { taskId: p.taskId, revision: p.revision, holderSeq, attempt: p.attempt, retry, ...carry(p) }, 10_000);
  });
  // A late send nobody else will stop: stop this one thread now (never the whole Bot).
  if (lateSend && "thread" in state && state.thread)
    await stopRequest(origin!,profile.id,state.thread,("run" in state && state.run)||{}).catch(() => undefined);
}

/**
 * R6 P1-1: the message went out after a pause or change retired this sender.
 * A PAUSING task takes the run, so its pause job interrupts what really runs;
 * otherwise the caller interrupts the thread. Either way it is archived and audited.
 */
async function recordLateSend(tx: StoreTransaction, p: TaskJobPayload, thread: string | null | undefined, run: NativeRun): Promise<"interrupt" | undefined> {
  const keys = [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId, p.taskId];
  const moved = thread ? await tx.query(`UPDATE monitor_tasks SET thread_id=$5,native_run=$6::jsonb
    WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4 AND status='PAUSING'`, [...keys, thread, JSON.stringify(run)]) : { rowCount: 0 };
  await tx.query(`UPDATE monitor_task_revisions SET archived = archived || jsonb_build_array(jsonb_build_object(
      'kind','late_send','attempt',$6::int,'thread',$7::text,'at',clock_timestamp()))
    WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND task_id=$4 AND revision=$5`, [...keys, p.revision, p.attempt, thread ?? null]);
  await appendAudit(tx, { action: "task.dispatch.late_send", objectType: "task", objectId: p.taskId, outcome: "SUCCEEDED",
    details: { revision: p.revision, attempt: p.attempt, handedToPause: !!moved.rowCount } });
  return moved.rowCount ? undefined : "interrupt";
}

const FROM_TURN: Record<string, TaskStatus> = {
  WORKING: "RUNNING", WAITING_APPROVAL: "NEEDS_CONFIRM", READY: "DONE", FAILED: "FAILED", SUBMIT_UNKNOWN: "UNKNOWN",
};

async function refreshTask({ database, config }: Deps, scope: StoreScope, job: StoredJob) {
  const p = payloadOf(job);
  const token = job.lease_token!;
  const user = { ...scope, userId: p.userId };
  const origin = config.localTaskOrigin;
  const key = { taskId: p.taskId, revision: p.revision, holderSeq: p.holderSeq };
  const ctx = await database.transaction(user, async tx => {
    const task = await loadTask(tx, p.taskId);
    // QUEUED here means accepted but queued by the executor (over its thread limit).
    if (!task || task.revision !== p.revision || Number(task.holder_seq) !== p.holderSeq ||
        !(["RUNNING", "NEEDS_CONFIRM", "UNKNOWN"].includes(task.status) || (task.status === "QUEUED" && task.native_run))) return;
    return { task, profile: await profileFor(tx, origin, task.bot_id, task) };
  });
  if (!ctx) {
    await database.transaction(scope, tx => completeJob(tx, { jobId: job.id, leaseToken: token, result: { stale: true } }));
    return;
  }
  const { task, profile } = ctx;
  if (!profile) {
    await database.transaction(user, async tx => {
      if (!await rescheduleJob(tx, { jobId: job.id, leaseToken: token, delayMs: 30_000, error: { code: "TASK_BOT_MISSING" } })) throw new Error("LEASE_LOST");
      await writeBack(tx, key, { summary: "无法确认原助手，暂停核对" });
    });
    return;
  }
  const sendId = sendIdOf({ taskId: p.taskId, revision: p.revision, attempt: task.attempt });
  if (task.status === "UNKNOWN") {
    if (!p.verify) {
      await database.transaction(scope, tx => completeJob(tx, { jobId: job.id, leaseToken: token }));
      return;
    }
    // Check the original send first. Only a send that never arrived is resent, with the same sendId.
    const found = task.thread_id ? await findSend(origin!, task.thread_id, sendId) : "missing";
    const hit = typeof found === "object" ? found : undefined;
    const resends = p.resend ?? 0;
    await database.transaction(user, async tx => {
      // Flywheel P0-08: a search that could not reach the start of the thread proves nothing; the task stays UNKNOWN
      // and nothing is sent again (a resend could repeat an outside effect). The owner can 继续 or 修改 it.
      if (found === "unknown") {
        if (!await completeJob(tx, { jobId: job.id, leaseToken: token, result: { unknown: true } })) throw new Error("LEASE_LOST");
        await writeBack(tx, key, { summary: "没核对清这次派发到没到（执行记录太长，没翻到），先不重发。要继续就点「继续」或回主会话说一声" });
        await appendAudit(tx, { action: "task.dispatch.unknown", objectType: "task", objectId: p.taskId, outcome: "FAILED",
          details: { revision: p.revision, attempt: task.attempt } });
        return;
      }
      if (hit) {
        if (!await rescheduleJob(tx, { jobId: job.id, leaseToken: token, delayMs: 2_000 })) throw new Error("LEASE_LOST");
        if (await writeBack(tx, key, { status: "RUNNING", summary: "已核对原派发，正在执行", run: { since: hit.at, steps: [], request: hit.id, sendId } }))
          await unblocking(tx, () => confirmSubmission(tx, { taskId: p.taskId, revision: p.revision, attempt: task.attempt }, hit.id));
        return;
      }
      if (!await completeJob(tx, { jobId: job.id, leaseToken: token, result: { resend: resends < MAX_UNSENT_RETRIES } })) throw new Error("LEASE_LOST");
      // B2: a send the executor keeps refusing must end visibly, not loop or stay UNKNOWN.
      if (resends >= MAX_UNSENT_RETRIES) {
        await writeBack(tx, key, { status: "FAILED", summary: `执行端 ${resends + 1} 次都没有收下这次派发，已停止重试` });
        return;
      }
      if (await writeBack(tx, key, { status: "QUEUED", summary: "未找到原派发记录，重新派发一次" }))
        await enqueueDispatch(tx, { taskId: p.taskId, revision: p.revision, holderSeq: p.holderSeq, attempt: task.attempt, resend: resends + 1, ...carry(p) });
      await appendAudit(tx, { action: "task.dispatch.resend", objectType: "task", objectId: p.taskId, outcome: "SUCCEEDED",
        details: { revision: p.revision, attempt: task.attempt } });
    });
    return;
  }
  if (!task.thread_id || !task.native_run) throw new Error("TASK_THREAD_MISSING");
  const call = { profile, thread: task.thread_id, turnId: sendId, run: task.native_run, task: { id: p.taskId, revision: p.revision },
    // PA-02b: only the current holder may answer a card, and only inside the task's scope.
    authorize: (action: Extract<ChatAction, { kind: "permission" }>, grantedReadsOnly: boolean) => database.transaction(user, async tx => {
      const keys = [user.organizationId, user.projectId, user.userId, p.taskId, p.revision, p.holderSeq, task.attempt];
      const current = (await tx.query<{ status: string; existing_access_only: boolean }>(`SELECT t.status,r.existing_access_only
        FROM monitor_tasks t JOIN monitor_task_revisions r ON r.task_id=t.id AND r.revision=t.revision
        WHERE t.organization_id=$1 AND t.project_id=$2 AND t.user_id=$3 AND t.id=$4 AND t.revision=$5
          AND t.holder_seq=$6 AND t.attempt=$7 AND t.status IN ('RUNNING','NEEDS_CONFIRM') FOR UPDATE OF t,r`, keys)).rows[0];
      if (!current) return false;
      const optional = current.existing_access_only && optionalTaskRead(action);
      if (current.status === "NEEDS_CONFIRM") {
        // Serialize against a real answer. Only take back this exact live read;
        // no decision, remembered denial or grant is created on the owner's behalf.
        const pending = task.native_run?.pending;
        if (!optional || pending?.kind !== "permission" || pending.singleUse || pending.id !== action.id ||
            cardContentDigest(pending) !== cardContentDigest(action)) return false;
        const closed = await tx.query(`UPDATE monitor_confirmations SET state='REVOKED',decided_at=clock_timestamp(),
            void_reason='本版任务改为只用已有权限，已撤回读取申请'
          WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND task_id=$4 AND task_revision=$5
            AND state='PENDING' AND expires_at>clock_timestamp() AND action='tool.permission'
            AND action_digest=$6 AND target_digest=$7 AND content_digest=$8`,
          [...keys.slice(0, 5), action.id, requestDigest([task.thread_id, sendId, action.id]), cardContentDigest(action)]);
        if (!closed.rowCount) return false;
        await tx.query(`UPDATE monitor_tasks SET status='RUNNING',summary='正在核对已有权限'
          WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4`, keys.slice(0, 4));
      }
      if (profile.managed?.server && (!grantedReadsOnly || action.tool.replace(/^remote\//, "") === "data_query")
        && await authorizedTaskRead(tx, {
        origin: origin!, botId: profile.id, server: profile.managed.server, taskId: p.taskId, revision: p.revision, attempt: task.attempt,
      }, action)) return true;
      const check = await authorizeCard(tx, config.workspaceRoot, { taskId: p.taskId, revision: p.revision }, action, grantedReadsOnly);
      if (check.decision === "auto") return true;
      if (!optional) return false;
      await appendAudit(tx, { action: "task.permission.skipped", objectType: "task", objectId: p.taskId, outcome: "DENIED",
        details: { revision: p.revision, attempt: task.attempt, actionId: action.id, reason: "existing_access_only" } });
      return "skip" as const;
    }),
    // D10 定法 22: code_write turned off is refused on the engine's write card; the task's owner gets 打开它 / 换个做法.
    refuse: (action: Extract<ChatAction, { kind: "permission" }>) => database.transaction(user, async tx => {
      const current = (await tx.query<{ receipt: string | null }>(`SELECT receipt FROM monitor_tasks WHERE organization_id=$1 AND project_id=$2 AND user_id=$3
        AND id=$4 AND revision=$5 AND holder_seq=$6 AND attempt=$7 FOR UPDATE`,
        [user.organizationId, user.projectId, user.userId, p.taskId,p.revision,p.holderSeq,p.attempt])).rows[0];
      if (!current) return "任务已更新，原操作已停止";
      return nativeRefusal(tx, action, { id: p.taskId, receipt: current.receipt });
    }) };
  const observed = await nativeInspect(origin!, call);
  const state = await nativeSettle(origin!, call, observed);
  let status = FROM_TURN[state.status] ?? "UNKNOWN";
  // A thread queued by the executor reports job.state "running" before the Bot
  // has produced anything for this send; it starts with the first Bot line.
  const run = "run" in state && state.run ? state.run : undefined;
  if (status === "RUNNING" && run?.queued) status = "QUEUED";
  const live = status === "RUNNING" || status === "NEEDS_CONFIRM" || status === "QUEUED";
  const attemptKey = { taskId: p.taskId, revision: p.revision, attempt: task.attempt };
  // PA-21 L2: the sub-Bot's report block, parsed from the raw final reply of a finished turn.
  let report = config.ledger && task.managed_bot_id && status === "DONE" ? parseReport("raw" in state ? state.raw : undefined) : undefined;
  await database.transaction(user, async tx => {
    // A local read skip can terminate an executor without a reply. Resume the
    // same thread once, without spending a rework round or changing acceptance.
    if (status === "FAILED" && "afterSkippedRead" in state && state.afterSkippedRead &&
        task.managed_bot_id && !task.lookup && task.thread_id && task.existing_access_only) {
      const moved = await tx.query<{holder_seq:string}>(`UPDATE monitor_tasks t SET status='QUEUED',holder=NULL,
          holder_seq=holder_seq+1,summary='已跳过读取，正用已有资料继续'
        WHERE t.organization_id=$1 AND t.project_id=$2 AND t.user_id=$3 AND t.id=$4 AND t.revision=$5
          AND t.holder_seq=$6 AND t.attempt=$7 AND t.status='RUNNING'
          AND EXISTS (SELECT 1 FROM monitor_task_revisions WHERE task_id=t.id AND revision=t.revision AND existing_access_only)
          AND NOT EXISTS (SELECT 1 FROM audit_log WHERE organization_id=$1 AND project_id=$2 AND user_id=$3
            AND action='task.access.continued' AND object_type='task' AND object_id=t.id::text AND details->>'revision'=t.revision::text)
        RETURNING holder_seq`, [user.organizationId,user.projectId,user.userId,p.taskId,p.revision,p.holderSeq,task.attempt]);
      if (moved.rows[0]) {
        if (!await completeJob(tx,{jobId:job.id,leaseToken:token})) throw new Error("LEASE_LOST");
        await enqueueDispatch(tx,{...attemptKey,attempt:task.attempt+1,holderSeq:Number(moved.rows[0].holder_seq),
          continueThread:task.thread_id,reason:"resume",afterSkippedRead:true});
        await appendAudit(tx,{action:"task.access.continued",objectType:"task",objectId:p.taskId,outcome:"SUCCEEDED",
          details:{revision:p.revision,attempt:task.attempt}});
        return;
      }
    }
    // P0-1: a question block is not a result. It skips the verifier and asks the owner (the turn is over: no more polling).
    // Review P2-H: past MAX_ASKS questions on one task it counts as blocked, so the "做不下去" route decides.
    let ask: ReturnType<typeof askAction> | undefined;
    if (report?.status === "question") {
      const asked = await questionsAsked(tx, p.taskId);
      if (asked < MAX_ASKS) ask = askAction(attemptKey, report);
      else report = { ...report, status: "blocked", options: [], why: `已经问了 ${asked} 次，还是没法往下做：${report.why}`.slice(0, 300) };
    }
    // R9: a managed sub-Bot's question goes to the main Bot first (task.answer); only what it cannot answer reaches the owner.
    const relay = !!ask && !!task.managed_bot_id && !!task.thread_id;
    // PA-05: a reported completion only triggers the independent verifier.
    if (status === "DONE" && !ask && await hasCriteria(tx, p.taskId, p.revision)) status = "CHECKING";
    // R10 (real base, kiro-cli): a sub-Bot turn that ended on a refused or failed step left a finished page in the task
    // folder, yet the task just FAILED: no acceptance, no rework, "说做却没做". A turn that ran (not one that never
    // started or never reached the executor) goes to the independent verifier like a reported completion; a miss is
    // reworked with the verifier's reasons, and only an exhausted budget reaches the owner.
    const unfinished = status === "FAILED" && !ask && !!task.managed_bot_id && !("offline" in state) && !/^这一轮没能开始/.test(state.answer ?? "") &&
      await hasCriteria(tx, p.taskId, p.revision);
    if (unfinished) status = "CHECKING";
    if (ask) status = relay ? "QUEUED" : "NEEDS_CONFIRM";
    // Tasks without an independent file check finish here, bypassing TASK_CHECK.
    if (status==="DONE" && task.follow_guard && !sameGuard((await taskFollow(tx,p.taskId,true)).baseline,task.follow_guard)) {
      if (!await completeJob(tx,{jobId:job.id,leaseToken:token,result:{stale:true}})) throw new Error("LEASE_LOST");
      await writeBack(tx,key,{status:"PAUSED",summary:TASK_WITHHELD});
      return;
    }
    const lookupAnswer = task.lookup && status === "DONE" ? state.answer : undefined;
    const summary = lookupAnswer ? "查询结果已返回主对话"
      : relay ? RELAY_WAIT : ask ? "子 Bot 有问题要问你" : unfinished ? `子 Bot 这一轮没做完（${(state.answer ?? "").split("\n")[0]!.replace(/^这件事没有做完：/, "").slice(0, 80)}），正在独立验收已做出的部分`
      // Review #3/G (real base D5): a managed task reaches DONE here only with no acceptance criteria, so nothing was
      // independently checked (an empty folder "counted as done" too). Say it is the sub-Bot's own word, not 已完成.
      : status === "CHECKING" ? "子 Bot 报告完成，正在独立验收" : status === "DONE" ? (task.managed_bot_id ? "子 Bot 说做完了，这件没设验收标准，没独立核对" : "已完成") : status === "QUEUED" ? "执行端排队中"
      : state.answer ?? (status === "RUNNING" ? "正在执行" : "");
    const ok = live && !relay
      ? await rescheduleJob(tx, { jobId: job.id, leaseToken: token, delayMs: task.research ? 750 : status === "RUNNING" ? 3_000 : 5_000 })
      : await completeJob(tx, { jobId: job.id, leaseToken: token, result: { status } });
    if (!ok) throw new Error("LEASE_LOST"); // lease lost: roll back, never write back
    // relay: the question is kept (asked) for the owner's card in case the main Bot cannot answer it; no card is open yet.
    const written = ask ? { ...(run ?? { since: Date.now(), steps: [] }), ...(relay ? { asked: ask } : { pending: ask }) } : run;
    if (!await writeBack(tx, key, { status, summary, ...(lookupAnswer ? { lookupAnswer } : {}), ...(written ? { run: written } : {}) })) return;
    // 飞轮 P1-01 / design 5.3: the executor resent this attempt at the default thinking level (same thread, same message).
    if (run?.fallback && run.fallback !== task.native_run?.fallback) await unblocking(tx, () => recordFallback(tx, { ...attemptKey, holderSeq: p.holderSeq }, run));
    // Stored only with this successful write-back (R10), keyed by the attempt the polled sendId belongs to.
    // It is data for the board and the blocked route, never the verdict.
    if (report) await recordReport(tx, attemptKey, report);
    if (relay) {
      await voidCardConfirmations(tx, p.taskId, null, "子 Bot 的问题先交给主 Bot");
      const moved = await tx.query<{ holder_seq: string }>(`UPDATE monitor_tasks SET holder=NULL,holder_seq=holder_seq+1
        WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4 AND revision=$5 AND holder_seq=$6 RETURNING holder_seq`,
        [user.organizationId, user.projectId, user.userId, p.taskId, p.revision, p.holderSeq]);
      if (moved.rows[0]) await enqueueManaged(tx, TASK_ANSWER, { taskId: p.taskId, revision: p.revision, holderSeq: Number(moved.rows[0].holder_seq),
        attempt: task.attempt, round: task.attempt });
      return;
    }
    if (ask) {
      await voidCardConfirmations(tx, p.taskId, ask.id, "子 Bot 改为直接问你");
      await openAsk(tx, attemptKey, ask);
    } else if (status === "NEEDS_CONFIRM" && run?.pending)
      await openConfirmation(tx, { taskId: p.taskId, revision: p.revision, thread: task.thread_id!, sendId, action: run.pending,
        fresh: !!task.managed_bot_id && task.native_run?.pending?.id !== run.pending.id });
    else if (status !== "NEEDS_CONFIRM") await voidCardConfirmations(tx, p.taskId, null, "执行端已不再等待这次确认");
    if (status === "CHECKING") await enqueueManaged(tx, TASK_CHECK, { taskId: p.taskId, revision: p.revision, holderSeq: p.holderSeq, attempt: task.attempt });
    // B2: the send is not in the thread (refused, or still in flight after a
    // timeout). Look again after the send timeout, then resend with the same sendId.
    // A send that is there but ambiguous (another message after it) stays UNKNOWN for the owner.
    if (state.status === "SUBMIT_UNKNOWN" && !observed.ordered.some(l => l.role === "user" && l.sendId === sendId)) {
      const moved = await tx.query<{ holder_seq: string }>(`UPDATE monitor_tasks SET holder=NULL,holder_seq=holder_seq+1,
          summary='没有在执行端找到这次派发，稍后核对，不会重复派发'
        WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4 AND revision=$5 AND holder_seq=$6 AND status='UNKNOWN'
        RETURNING holder_seq`, [user.organizationId, user.projectId, user.userId, p.taskId, p.revision, p.holderSeq]);
      if (moved.rows[0]) await enqueueRefresh(tx, { taskId: p.taskId, revision: p.revision, holderSeq: Number(moved.rows[0].holder_seq),
        attempt: task.attempt, verify: true, ...(p.resend ? { resend: p.resend } : {}), ...carry(p) }, SEND_SETTLE_MS);
    }
  });
}

// Longer than one upstream call may take (native() times out after 10 s), so a
// send that was still in flight has landed before it is looked for again.
const SEND_SETTLE_MS = 12_000;

const CONFIRMATION_TTL_MS = 30 * 60_000;

/** One PA-02a confirmation per live card, bound to the task revision, thread, send and card digest. */
async function openConfirmation(tx: StoreTransaction, input: { taskId: string; revision: number; thread: string; sendId: string; action: ChatAction; fresh: boolean }) {
  await voidCardConfirmations(tx, input.taskId, input.action.id, "执行端要你决定的事已变化");
  const id = await requestConfirmation(tx, { taskId: input.taskId, revision: input.revision,
    action: input.action.kind === "permission" ? "tool.permission" : "question", actionDigest: input.action.id,
    targetDigest: requestDigest([input.thread, input.sendId, input.action.id]), ttlMs: CONFIRMATION_TTL_MS,
    ...(input.action.kind === "permission" ? { contentDigest: cardContentDigest(input.action) } : {}) });
  if (input.fresh && input.action.kind === "question" && !input.action.questions && !input.action.options.length)
    await unblocking(tx, () => armNativeCard(tx, input.taskId, id));
}

/**
 * The owner answers a task's card from the main session. The confirmation is
 * used up in the same transaction that retires the polling holder, so a
 * replay, an expired or stale card, or another revision can never reach the
 * executor. The executor's current card is re-read and must still match.
 */
export async function respondTask(deps: Deps, user: StoreScope, taskId: string, confirmationId: string, body: TaskConfirmationBody) {
  const { database, config } = deps;
  const origin = config.localTaskOrigin;
  // PA-05: an over-budget rework card is answered locally; it never reaches the executor.
  if (await respondRework(deps, user, taskId, confirmationId, body)) return;
  // PA-21 P0-1: a sub-Bot's question block is answered locally and continued in its thread.
  if (await respondAsk(database, user, taskId, confirmationId, body)) return;
  const taken = await database.transaction(user, async tx => {
    const task = (await tx.query<TaskRow & { executor: string }>(`SELECT t.*, '' AS spec, 0 AS pending,
      monitor_task_executor(managed_bot_id,managed_version,bot_id) AS executor FROM monitor_tasks t
      WHERE t.organization_id=$1 AND t.project_id=$2 AND t.user_id=$3 AND t.id=$4 FOR UPDATE`,
      [user.organizationId, user.projectId, user.userId, taskId])).rows[0];
    if (!task) reject(404, "任务不存在或不可见。");
    const pending = task.native_run?.pending;
    const decision = { actionId: pending?.id ?? "", ...(body.behavior === "allow" ? { behavior: "allow" } : body) } as ChatDecision;
    if (task.status !== "NEEDS_CONFIRM" || !pending || !task.thread_id || !matchesAction(pending, decision))
      reject(409, "确认已失效，请查看任务的最新状态。");
    const read = body.behavior === "allow" && body.readKey ? taskReadOffer(pending) : undefined;
    if (body.behavior === "allow" && body.readKey && (!task.executor || read?.key !== body.readKey))
      reject(409, "读取范围有变化，请核对最新的文件位置。");
    const sendId = sendIdOf({ taskId, revision: task.revision, attempt: task.attempt });
    const used = await tx.query(`UPDATE monitor_confirmations SET state='CONSUMED',decided_at=clock_timestamp(),consumed_at=clock_timestamp(),decision=$9::jsonb
      WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4 AND task_id=$5 AND task_revision=$6
        AND action_digest=$7 AND target_digest=$8 AND state='PENDING' AND expires_at>clock_timestamp()`,
      [user.organizationId, user.projectId, user.userId, confirmationId, taskId, task.revision, pending.id,
        requestDigest([task.thread_id, sendId, pending.id]), JSON.stringify({ ...body, outcome: "unconfirmed", review: reviewSnapshot(pending),
          ...(pending.kind === "permission" && (body.behavior === "deny" || read) ? { operationKey: operationKey(pending) } : {}),
          ...(pending.kind === "question" && pending.questions ? { grouped: true } : {}) })]);
    if (!used.rowCount) reject(409, "确认已失效、已使用或已过期。");
    const holderSeq = Number(task.holder_seq) + 1;
    await tx.query(`UPDATE monitor_tasks SET holder=NULL,holder_seq=$5,summary='正在提交你的确认' WHERE organization_id=$1 AND project_id=$2
      AND user_id=$3 AND id=$4`, [user.organizationId, user.projectId, user.userId, taskId, holderSeq]);
    // Safety net if this process stops before writing the result back.
    await enqueueRefresh(tx, { taskId, revision: task.revision, holderSeq, attempt: task.attempt }, 30_000);
    await appendAudit(tx, { action: "task.confirmation.answered", objectType: "task", objectId: taskId, outcome: "SUCCEEDED",
      details: { confirmationId, behavior: body.behavior, revision: task.revision } });
    // Review #2/E (real base D16): a denied file stays denied for this task, so a later card over the same path
    // (even through another read tool) is refused without asking again. See nativeRefusal.
    if (body.behavior === "deny" && pending.kind === "permission") {
      const { permissionAction } = await import("./authorization.ts");
      const paths = permissionAction(pending.tool, pending.input).paths?.map(p => p.path) ?? [];
      if (paths.length) await tx.query(`UPDATE monitor_tasks SET native_run=jsonb_set(native_run,'{deniedPaths}',
        coalesce(native_run->'deniedPaths','[]'::jsonb) || $5::jsonb) WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4`,
        [user.organizationId, user.projectId, user.userId, taskId, JSON.stringify(paths)]);
    }
    return { task, decision, read, sendId, holderSeq, profile: await profileFor(tx, origin, task.bot_id, task) };
  });
  if (!taken.profile || !origin) reject(409, "无法确认原助手。");
  const { task, decision, sendId, holderSeq } = taken;
  const state = await nativeTurn(origin, { profile: taken.profile, thread: task.thread_id, turnId: sendId, run: task.native_run!,
    decision, task: { id: taskId, revision: task.revision } });
  let status = FROM_TURN[state.status] ?? "UNKNOWN";
  const run = "run" in state && state.run ? state.run : undefined;
  await database.transaction(user, async tx => {
    // Consuming the local decision prevents a replay. Only /respond can
    // attest to delivery, independently of which task revision is now live.
    if ("cardOutcome" in state && state.cardOutcome) {
      await tx.query(`UPDATE monitor_confirmations SET decision=jsonb_set(decision,'{outcome}',to_jsonb($7::text))
        WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND task_id=$4 AND task_revision=$5 AND id=$6
          AND state='CONSUMED' AND decision->>'outcome'='unconfirmed'`,
        [user.organizationId, user.projectId, user.userId, taskId, task.revision, confirmationId, state.cardOutcome]);
    }
    const key = { taskId, revision: task.revision, holderSeq, attempt: task.attempt };
    if (status === "DONE" && await hasCriteria(tx, taskId, task.revision)) status = "CHECKING";
    if (!await writeBack(tx, key, { status, summary: status === "CHECKING" ? "子 Bot 报告完成，正在独立验收" : status === "DONE" ? (task.managed_bot_id ? "子 Bot 说做完了，这件没设验收标准，没独立核对" : "已完成") : state.answer ?? "正在执行", ...(run ? { run } : {}) })) return;
    if (taken.read && "cardOutcome" in state && state.cardOutcome === "allowed-once")
      await rememberTaskRead(tx, taskId, confirmationId, taken.read, { ...key, executor: task.executor });
    if (status === "CHECKING") await enqueueManaged(tx, TASK_CHECK, { taskId, revision: task.revision, holderSeq, attempt: task.attempt });
    if (status === "NEEDS_CONFIRM" && run?.pending)
      await openConfirmation(tx, { taskId, revision: task.revision, thread: task.thread_id!, sendId, action: run.pending,
        fresh: !!task.managed_bot_id && task.native_run?.pending?.id !== run.pending.id });
    // The answer is recorded: bring the safety-net refresh forward so polling resumes now.
    await tx.query(`UPDATE jobs SET available_at=clock_timestamp()+interval '2 seconds' WHERE organization_id=$1 AND project_id=$2
      AND dedupe_key=$3 AND status='QUEUED'`, [user.organizationId, user.projectId, `${TASK_REFRESH}:${taskId}:${task.revision}:${holderSeq}`]);
  });
}

/**
 * Pause = interrupt this one thread, then read the thread's job until it is
 * no longer running. The interrupt reply ({ok:true}) is not a receipt. Past the
 * deadline the task is UNKNOWN: nothing is resent and nothing is reported as paused.
 * Never use turns/stop or /paused here: they stop every thread of the Bot.
 */
async function pauseTask({ database, config, pauseConfirmMs = 30_000 }: Deps, scope: StoreScope, job: StoredJob) {
  const p = payloadOf(job);
  const token = job.lease_token!;
  const user = { ...scope, userId: p.userId };
  const origin = config.localTaskOrigin;
  const key = { taskId: p.taskId, revision: p.revision, holderSeq: p.holderSeq };
  const ctx = await database.transaction(user, async tx => {
    const task = await loadTask(tx, p.taskId);
    const command = (await tx.query<{ upstream_receipt: unknown; age: number }>(`SELECT upstream_receipt,
        extract(epoch from clock_timestamp()-requested_at)*1000 AS age FROM monitor_task_commands
      WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4`, [user.organizationId, user.projectId, user.userId, p.commandId])).rows[0];
    if (!task || !command || task.revision !== p.revision || Number(task.holder_seq) !== p.holderSeq || task.status !== "PAUSING") return;
    // R6 P1-1: a send still in flight is waited for; when it lands it records its run here (see dispatchTask), so the stop reaches it.
    const sends = (await tx.query<{ status: string }>(`SELECT status FROM jobs WHERE organization_id=$1 AND project_id=$2 AND kind=$3
      AND status IN ('SUBMITTING','SUBMIT_UNKNOWN') AND payload->>'taskId'=$4
      AND (status='SUBMITTING' OR updated_at > clock_timestamp()-make_interval(secs=>$5::double precision/1000))`,
      [user.organizationId, user.projectId, TASK_DISPATCH, p.taskId, Number(command.age) + 1_000])).rows;
    return { task, command, sending: sends.some(s => s.status === "SUBMITTING"), lost: sends.some(s => s.status === "SUBMIT_UNKNOWN"),
      profile: await profileFor(tx, origin, task.bot_id, task) };
  });
  if (!ctx) {
    await database.transaction(scope, tx => completeJob(tx, { jobId: job.id, leaseToken: token, result: { stale: true } }));
    return;
  }
  const { task, command, profile, sending, lost } = ctx;
  const revise = p.then === "revise";
  const settle = (outcome: "STOPPED" | "UNKNOWN", receipt: Record<string, unknown>) => database.transaction(user, async tx => {
    if (!await completeJob(tx, { jobId: job.id, leaseToken: token, result: { outcome } })) throw new Error("LEASE_LOST");
    // A confirmed stop either ends as PAUSED or, for a revise, queues the new
    // revision as the next attempt in the same thread. Unconfirmed stays UNKNOWN.
    // Tool final audit P1-7: a stop the owner asked for as a cancel ends the task (never queued again, never resumable).
    const cancel = (await tx.query<{ reason: string | null }>(`SELECT cancel_reason AS reason FROM monitor_tasks WHERE organization_id=$1 AND project_id=$2
      AND user_id=$3 AND id=$4`, [user.organizationId, user.projectId, user.userId, p.taskId])).rows[0]?.reason;
    // Retest C P1-7: only the cancel's own stop ends the task; a revise later on the same task (its cancel never
    // confirmed) is a revise, and its cancel mark is cleared when the new version goes ahead.
    const cancelling = !!cancel && !revise;
    const status: TaskStatus = outcome === "UNKNOWN" ? "UNKNOWN" : cancelling ? "CANCELLED" : revise ? "QUEUED" : "PAUSED";
    const summary = outcome === "UNKNOWN" ? (revise ? "旧版本未确认停止，新需求暂不执行"
        : cancelling ? "取消未得到确认，执行端可能仍在运行；可以再点一次取消" : "暂停未得到确认，执行端可能仍在运行")
      : cancelling ? ("已取消，产物已保留：" + cancel).slice(0, 500) : revise ? "旧版本已停止，按新需求继续执行" : "已暂停，产物已保留";
    if (!await writeBack(tx, key, { status, summary })) return;
    // D6: the owner's cancel ended it; it may be one more task of the capability without the miss.
    if (status === "CANCELLED") await (await import("./managed-bots/lessons.ts")).retireAfterEnd(tx, p.taskId, config.learning !== false);
    if (status === "QUEUED" && cancel) await tx.query(`UPDATE monitor_tasks SET cancel_reason=NULL WHERE organization_id=$1 AND project_id=$2
      AND user_id=$3 AND id=$4`, [user.organizationId, user.projectId, user.userId, p.taskId]);
    if (status === "QUEUED") await enqueueDispatch(tx, { taskId: p.taskId, revision: p.revision, holderSeq: p.holderSeq,
      attempt: task.attempt + 1, continueThread: task.thread_id!, reason: "revise" }, 0, TASK_COMMAND_PRIORITY);
    // The paused attempt's place in the history (TaskView.archived).
    if (status === "PAUSED") await tx.query(`UPDATE monitor_task_revisions SET archived = archived || jsonb_build_array(jsonb_build_object(
        'kind','paused','attempt',$6::int,'summary',$7::text,'at',clock_timestamp()))
      WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND task_id=$4 AND revision=$5`,
      [user.organizationId, user.projectId, user.userId, p.taskId, p.revision, task.attempt, summary]);
    await tx.query(`UPDATE monitor_task_commands SET status=$5,acked_at=clock_timestamp(),upstream_receipt=coalesce(upstream_receipt,'{}'::jsonb)||$6::jsonb
      WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4 AND status='ACCEPTED'`,
      [user.organizationId, user.projectId, user.userId, p.commandId, outcome === "STOPPED" ? "APPLIED" : "UNKNOWN", JSON.stringify(receipt)]);
    await appendAudit(tx, { action: cancelling && outcome === "STOPPED" ? "task.cancel.stopped" : revise ? "task.revise.stopped" : "task.paused", objectType: "task", objectId: p.taskId,
      outcome: outcome === "STOPPED" ? "SUCCEEDED" : "FAILED", details: { commandId: p.commandId, ...receipt } });
  });
  const expired = command.age > pauseConfirmMs;
  if (sending) {
    if (expired) return settle("UNKNOWN", { reason: "send-in-flight" });
    await database.transaction(scope, tx => rescheduleJob(tx, { jobId: job.id, leaseToken: token, delayMs: 1_000, error: { code: "TASK_PAUSE_AFTER_SEND" } }));
    return;
  }
  // The send this pause waited for never reached the executor: nothing runs, so it is a stop.
  // (A sender that died mid-send may have sent it: that stays UNKNOWN.)
  if (!task.native_run && !task.thread_id) return lost ? settle("UNKNOWN", { reason: "send-interrupted" }) : settle("STOPPED", { receipt: "not-sent" });
  if (!profile || !task.thread_id || !task.native_run) return settle("UNKNOWN", { reason: "executor-missing" });
  const run = task.native_run;
  const read = () => native<{ messages: Line[] }>(origin!, "threads/" + task.thread_id + "/messages?limit=100").then(r => r.messages, () => undefined);
  if (!command.upstream_receipt) {
    try {
      const reply=await stopRequest(origin!,profile.id,task.thread_id,run);
      if(reply.outcome==="cancelled" || reply.outcome==="stopped")
        return settle("STOPPED",{receipt:reply.outcome,...(reply.turnId?{turnId:reply.turnId}:{})});
      const turnId=reply.turnId;
      if(turnId)run.providerTurn=turnId;
      await database.transaction(user, tx => tx.query(`UPDATE monitor_task_commands SET upstream_receipt=$5::jsonb
        WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4 AND upstream_receipt IS NULL`,
        [user.organizationId, user.projectId, user.userId, p.commandId,
          JSON.stringify({ interrupt: reply.ok === true, ...(reply.outcome ? { outcome: reply.outcome } : {}), ...(turnId ? { turnId } : {}) })]));
    } catch {
      if (expired) return settle("UNKNOWN", { reason: "interrupt-failed" });
      await database.transaction(scope, tx => rescheduleJob(tx, { jobId: job.id, leaseToken: token, delayMs: 1_500, error: { code: "TASK_INTERRUPT_RETRY" } }));
      return;
    }
  }
  // The receipt is the thread's own "stopped:" activity after this send. The
  // job state only corroborates it; an idle job without that line is not a stop.
  const [lines, state] = await Promise.all([read(),
    native<Job & { conversation?: { busy?: boolean } }>(origin!, "threads/" + task.thread_id + "/job?since=" + run.since).catch(() => undefined)]);
  const idle = !!state && state.threadId === task.thread_id && !["running", "queued"].includes(state.state) && state.conversation?.busy !== true;
  const after = (lines ?? []).filter(l => l.at >= run.since);
  const pinned=run.providerTurn ?? (command.upstream_receipt as {turnId?:string}|null)?.turnId;
  const stoppedLine = after.some(l => ((!!pinned && l.turnId===pinned) || (!!run.request && l.requestMessageId===run.request)) && l.role === "bot" && l.kind === "activity" && /^stopped:/i.test(l.tool?.name ?? ""));
  const finished = after.some(l => l.role === "bot" && l.kind === "text" && l.turnTerminal && !!run.request && l.requestMessageId === run.request);
  if (idle && (stoppedLine || finished)) {
    if (!stoppedLine) {
      // It finished before the interrupt landed: keep that result, archived under the revision it ran for.
      await database.transaction(user, tx => tx.query(`UPDATE monitor_task_revisions SET archived = archived || jsonb_build_array(jsonb_build_object(
          'kind','late_receipt','status','DONE','summary','暂停或修改前已完成','attempt',$6::int,'at',clock_timestamp()))
        WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND task_id=$4 AND revision=$5`,
        [user.organizationId, user.projectId, user.userId, p.taskId, revise ? p.revision - 1 : p.revision, task.attempt]));
    }
    return settle("STOPPED", { jobState: state.state, receipt: stoppedLine ? "stopped" : "finished-before-stop" });
  }
  if (expired) return settle("UNKNOWN", { reason: "not-confirmed", jobState: state?.state ?? null, stoppedLine });
  await database.transaction(scope, tx => rescheduleJob(tx, { jobId: job.id, leaseToken: token, delayMs: 1_500, error: { code: "TASK_PAUSE_PENDING" } }));
}

/**
 * Sends interrupted between the durable boundary and the recorded result.
 * The job becomes SUBMIT_UNKNOWN, the task UNKNOWN under a new holder, and a
 * verifying refresh looks for the original send before anything is resent.
 */
export async function reconcileInterruptedTaskDispatches(database: MonitorDatabase, scope: StoreScope, olderThanMs: number): Promise<number> {
  const stale = await database.transaction(scope, tx => tx.query<{ id: string; payload: TaskJobPayload }>(
    `SELECT id,payload FROM jobs WHERE organization_id=$1 AND project_id=$2 AND kind=$3 AND status='SUBMITTING'
       AND updated_at <= clock_timestamp() - make_interval(secs => $4::double precision / 1000.0) ORDER BY updated_at,id`,
    [scope.organizationId, scope.projectId, TASK_DISPATCH, Math.max(0, olderThanMs)]));
  let count = 0;
  for (const row of stale.rows) {
    const p = row.payload;
    if (inFlight.has(row.id)) continue; // P1-4: this process is still sending it
    await database.transaction({ ...scope, userId: p.userId }, async tx => {
      const held = await tx.query(`SELECT 1 FROM monitor_tasks WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4
        AND holder=$5 AND send_lease_until>clock_timestamp()`, [scope.organizationId, scope.projectId, p.userId, p.taskId, row.id]);
      if (held.rowCount) return;
      const job = await tx.query(`UPDATE jobs SET status='SUBMIT_UNKNOWN',last_error='{"code":"SUBMISSION_INTERRUPTED"}'::jsonb,
          version=version+1,updated_at=clock_timestamp()
        WHERE organization_id=$1 AND project_id=$2 AND id=$3 AND status='SUBMITTING'`, [scope.organizationId, scope.projectId, row.id]);
      if (!job.rowCount) return;
      const task = await tx.query<{ holder_seq: string; attempt: number }>(`UPDATE monitor_tasks SET status='UNKNOWN',holder=NULL,
          holder_seq=holder_seq+1,summary='派发结果未知，正在核对，不会重复派发'
        WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4 AND revision=$5 AND holder=$6 AND status='QUEUED'
        RETURNING holder_seq,attempt`, [scope.organizationId, scope.projectId, p.userId, p.taskId, p.revision, row.id]);
      const t = task.rows[0];
      if (t) await enqueueRefresh(tx, { taskId: p.taskId, revision: p.revision, holderSeq: Number(t.holder_seq), attempt: t.attempt, verify: true, ...carry(p) });
      await appendAudit(tx, { action: "task.dispatch.interrupted", objectType: "task", objectId: p.taskId, outcome: "FAILED",
        details: { jobId: row.id, revision: p.revision, verifying: Boolean(t) } });
      count++;
    });
  }
  return count;
}
