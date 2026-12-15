import type { AppConfig } from "../config.ts";
import type { MonitorDatabase } from "./store/database.ts";
import type { StoreScope, StoredJob, StoreTransaction } from "./store/types.ts";
import {
  appendAudit, beginExternalSubmission, completeJob, finishExternalSubmission, rescheduleJob,
} from "./store/repositories.ts";
import { bindings, prefix } from "../routes/monitor/native-bots.ts";
import { native } from "../routes/monitor/native-bots.ts";
import { findSend, nativeInspect, nativeSettle, nativeSubmit, THREAD_BUSY, type NativeRun } from "../routes/monitor/native-run.ts";
import type { Job } from "../routes/monitor/task-model.ts";
import { enqueueDispatch, enqueueRefresh, TASK_DISPATCH, TASK_PAUSE, TASK_REFRESH, type TaskJobPayload } from "./tasks.ts";
import type { TaskStatus } from "../../web/monitor/src/task-contract.ts";

// PA-01 A2: task.dispatch sends a task's current revision once; task.refresh
// reads its thread. Upstream calls run outside transactions. Every write-back
// is conditional on (revision, holder_seq): an older revision or a retired
// holder can only append to the archive of its own revision.

type Deps = { database: MonitorDatabase; config: Pick<AppConfig, "localTaskOrigin">; pauseConfirmMs?: number };
const MAX_UNSENT_RETRIES = 5;
const MAX_WAIT_CLAIMS = 720; // about an hour of 5 s waits before a dispatch gives up

interface TaskRow {
  id: string; status: TaskStatus; revision: number; holder_seq: string; attempt: number; bot_id: string | null;
  thread_id: string | null; native_run: NativeRun | null; summary: string; spec: string; pending: number;
  workspace_path: string | null;
}

function payloadOf(job: StoredJob): TaskJobPayload {
  const p = job.payload as Partial<TaskJobPayload>;
  if (typeof p.taskId !== "string" || typeof p.userId !== "string" || !Number.isInteger(p.revision) ||
      !Number.isInteger(p.holderSeq) || !Number.isInteger(p.attempt)) throw new Error("TASK_PAYLOAD_INVALID");
  return p as TaskJobPayload;
}

export const sendIdOf = (p: Pick<TaskJobPayload, "taskId" | "revision" | "attempt">) => `${p.taskId}:${p.revision}:${p.attempt}`;

async function loadTask(tx: StoreTransaction, taskId: string): Promise<TaskRow | undefined> {
  return (await tx.query<TaskRow>(`SELECT t.id,t.status,t.revision,t.holder_seq,t.attempt,t.bot_id,t.thread_id,t.native_run,t.summary,r.spec,t.workspace_path,
      (SELECT count(*)::int FROM monitor_tasks d WHERE d.organization_id=t.organization_id AND d.project_id=t.project_id
         AND d.user_id=t.user_id AND d.id=ANY(t.depends_on) AND d.status<>'DONE') AS pending
     FROM monitor_tasks t JOIN monitor_task_revisions r ON r.task_id=t.id AND r.revision=t.revision
    WHERE t.organization_id=$1 AND t.project_id=$2 AND t.user_id=$3 AND t.id=$4`,
    [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId, taskId])).rows[0];
}

async function profileFor(tx: StoreTransaction, origin: string | undefined, botId: string | null) {
  if (!origin || !botId) return;
  return (await bindings(tx, origin)).find(b => prefix(origin) + b.id === botId);
}

export interface WriteBack { status?: TaskStatus; summary?: string; thread?: string | null; run?: NativeRun | null; attempt?: number }

/** Conditional write. On a stale (revision, holder) a terminal result is archived under its own revision. */
export async function writeBack(tx: StoreTransaction, key: { taskId: string; revision: number; holderSeq: number }, patch: WriteBack): Promise<boolean> {
  const scope = [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId, key.taskId, key.revision, key.holderSeq];
  const updated = await tx.query(`UPDATE monitor_tasks SET status=coalesce($7,status),summary=coalesce($8,summary),
      thread_id=coalesce($9,thread_id),native_run=coalesce($10::jsonb,native_run),attempt=coalesce($11,attempt)
    WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4 AND revision=$5 AND holder_seq=$6
      AND (status IS DISTINCT FROM coalesce($7,status) OR summary IS DISTINCT FROM coalesce($8,summary)
        OR thread_id IS DISTINCT FROM coalesce($9,thread_id) OR native_run IS DISTINCT FROM coalesce($10::jsonb,native_run)
        OR attempt IS DISTINCT FROM coalesce($11,attempt))
    RETURNING id`, [...scope, patch.status ?? null, patch.summary?.slice(0, 500) ?? null, patch.thread ?? null,
      patch.run ? JSON.stringify(patch.run) : null, patch.attempt ?? null]);
  if (updated.rowCount) return true;
  const current = await tx.query(`SELECT 1 FROM monitor_tasks WHERE organization_id=$1 AND project_id=$2 AND user_id=$3
    AND id=$4 AND revision=$5 AND holder_seq=$6`, scope);
  if (current.rowCount) return true; // nothing changed
  if (patch.status === "DONE" || patch.status === "FAILED") {
    await tx.query(`UPDATE monitor_task_revisions SET archived = archived || jsonb_build_array(jsonb_build_object(
        'kind','late_receipt','status',$7::text,'summary',$8::text,'holderSeq',$6::bigint,'at',clock_timestamp()))
      WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND task_id=$4 AND revision=$5`,
      [...scope, patch.status, patch.summary?.slice(0, 2000) ?? ""]);
    await appendAudit(tx, { action: "task.receipt.archived", objectType: "task", objectId: key.taskId, outcome: "SUCCEEDED",
      details: { revision: key.revision, holderSeq: key.holderSeq, status: patch.status } });
  }
  return false;
}

export async function processTaskJob(deps: Deps, scope: StoreScope, job: StoredJob, signal?: AbortSignal): Promise<void> {
  if (job.kind === TASK_DISPATCH) return dispatchTask(deps, scope, job, signal);
  if (job.kind === TASK_REFRESH) return refreshTask(deps, scope, job);
  if (job.kind === TASK_PAUSE) return pauseTask(deps, scope, job);
  throw new Error("UNKNOWN_JOB_KIND");
}

async function dispatchTask({ database, config }: Deps, scope: StoreScope, job: StoredJob, signal?: AbortSignal) {
  const p = payloadOf(job);
  const token = job.lease_token!;
  const user = { ...scope, userId: p.userId };
  const origin = config.localTaskOrigin;
  const ctx = await database.transaction(user, async tx => {
    const task = await loadTask(tx, p.taskId);
    if (!task || task.revision !== p.revision || Number(task.holder_seq) !== p.holderSeq || task.status !== "QUEUED") return { stale: true as const };
    if (task.pending) return { wait: "等待依赖任务完成" };
    if (!task.bot_id && origin) {
      // Accepted before any Bot was connected: bind the main Bot (first binding) now.
      const first = (await bindings(tx, origin))[0];
      if (first) {
        task.bot_id = prefix(origin) + first.id;
        await tx.query(`UPDATE monitor_tasks SET bot_id=$5 WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4
          AND bot_id IS NULL AND holder_seq=$6`, [user.organizationId, user.projectId, user.userId, p.taskId, task.bot_id, p.holderSeq]);
      }
    }
    const profile = await profileFor(tx, origin, task.bot_id);
    if (!profile) return { wait: "等待可用的执行助手" };
    return { task, profile };
  });
  const key = { taskId: p.taskId, revision: p.revision, holderSeq: p.holderSeq };
  if ("stale" in ctx) {
    await database.transaction(scope, tx => completeJob(tx, { jobId: job.id, leaseToken: token, result: { stale: true } }));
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
  const { task, profile } = ctx;
  let begun = false;
  let holderSeq = p.holderSeq;
  let abort: "LEASE_LOST" | "TASK_CHANGED" | undefined;
  const stop = (reason: typeof abort): never => { abort = reason; throw new Error(reason); };
  const submit = (thread: string | null, message: string) => nativeSubmit(origin!, {
    profile, turnId: sendIdOf(p), message, thread,
    task: { id: p.taskId, revision: p.revision },
    before: async () => {
      if (signal?.aborted) stop("LEASE_LOST");
      await database.transaction(user, async tx => {
        // The irreversible boundary: from here a restart only checks, never resends blindly.
        if (!await beginExternalSubmission(tx, { jobId: job.id, leaseToken: token })) stop("LEASE_LOST");
        const taken = await tx.query<{ holder_seq: string }>(`UPDATE monitor_tasks SET holder=$5,holder_seq=holder_seq+1,attempt=$6,
            summary='正在派发' WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4 AND revision=$7
            AND holder_seq=$8 AND status='QUEUED' RETURNING holder_seq`,
          [user.organizationId, user.projectId, user.userId, p.taskId, job.id, p.attempt, p.revision, p.holderSeq]);
        if (!taken.rows[0]) stop("TASK_CHANGED");
        holderSeq = Number(taken.rows[0]!.holder_seq);
      });
      begun = true;
    },
    onThread: async thread => {
      const saved = await database.transaction(user, tx => tx.query(`UPDATE monitor_tasks SET thread_id=$5
        WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4 AND revision=$6 AND holder_seq=$7`,
        [user.organizationId, user.projectId, user.userId, p.taskId, thread, p.revision, holderSeq]));
      if (!saved.rowCount) stop("TASK_CHANGED");
    },
  });
  // Resume: continue in the paused thread (context and workspace files are
  // kept). If that thread is unusable, a new thread names the kept work.
  const kept = task.workspace_path ? `已保留的产物在 ${task.workspace_path}。` : "已完成的产物都保留在原工作区。";
  const resume = `继续完成这项任务（第 ${p.attempt} 次尝试）。上次执行已暂停，${kept}请先查看已有结果，只补完剩余部分，不要重做已完成的部分。\n\n需求：\n${task.spec}`;
  let state = await submit(p.continueThread ?? null, p.continueThread ? resume : task.spec);
  if (p.continueThread && !begun && !abort && state.status === "FAILED" && state.answer !== THREAD_BUSY)
    state = await submit(null, resume);
  if (!begun) {
    if (abort === "LEASE_LOST") return; // another worker owns this job now
    if (abort === "TASK_CHANGED") {
      await database.transaction(scope, tx => completeJob(tx, { jobId: job.id, leaseToken: token, result: { stale: true } }));
      return;
    }
    // Refused before any upstream write (busy Bot, Bot check failed): wait and retry the same job.
    await database.transaction(user, async tx => {
      if (job.attempts >= MAX_WAIT_CLAIMS) {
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
  await database.transaction(user, async tx => {
    // A reconciler may have taken over meanwhile: then this process must not write back.
    if (!await finishExternalSubmission(tx, { jobId: job.id, operationStatus: "DONE" })) return;
    if (abort === "TASK_CHANGED") return;
    if (state.status === "WORKING" && "run" in state && state.run) {
      const queued = state.run.queued === true;
      if (await writeBack(tx, held, { status: queued ? "QUEUED" : "RUNNING", summary: queued ? "执行端排队中" : "正在执行",
        thread: state.thread, run: state.run }))
        await enqueueRefresh(tx, { taskId: p.taskId, revision: p.revision, holderSeq, attempt: p.attempt }, 2_000);
      return;
    }
    // Failed after the boundary but before the message was sent.
    const retry = (p.retry ?? 0) + 1;
    if (retry > MAX_UNSENT_RETRIES) {
      await writeBack(tx, held, { status: "FAILED", summary: state.answer ?? "无法派发" });
      return;
    }
    if (await writeBack(tx, held, { summary: state.answer ?? "派发未成功，稍后重试" }))
      await enqueueDispatch(tx, { taskId: p.taskId, revision: p.revision, holderSeq, attempt: p.attempt, retry }, 10_000);
  });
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
    return { task, profile: await profileFor(tx, origin, task.bot_id) };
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
    // Check the original send first. Only a send that never arrived is resent, once, with the same sendId.
    const hit = task.thread_id ? await findSend(origin!, task.thread_id, sendId) : undefined;
    await database.transaction(user, async tx => {
      if (hit) {
        if (!await rescheduleJob(tx, { jobId: job.id, leaseToken: token, delayMs: 2_000 })) throw new Error("LEASE_LOST");
        await writeBack(tx, key, { status: "RUNNING", summary: "已核对原派发，正在执行", run: { since: hit.at, steps: [], request: hit.id } });
        return;
      }
      if (!await completeJob(tx, { jobId: job.id, leaseToken: token, result: { resend: true } })) throw new Error("LEASE_LOST");
      if (await writeBack(tx, key, { status: "QUEUED", summary: "未找到原派发记录，重新派发一次" }))
        await enqueueDispatch(tx, { taskId: p.taskId, revision: p.revision, holderSeq: p.holderSeq, attempt: task.attempt });
      await appendAudit(tx, { action: "task.dispatch.resend", objectType: "task", objectId: p.taskId, outcome: "SUCCEEDED",
        details: { revision: p.revision, attempt: task.attempt } });
    });
    return;
  }
  if (!task.thread_id || !task.native_run) throw new Error("TASK_THREAD_MISSING");
  const call = { profile, thread: task.thread_id, turnId: sendId, run: task.native_run, task: { id: p.taskId, revision: p.revision } };
  const observed = await nativeInspect(origin!, call);
  const state = await nativeSettle(origin!, call, observed);
  let status = FROM_TURN[state.status] ?? "UNKNOWN";
  // A thread queued by the executor reports job.state "running" before the Bot
  // has produced anything for this send; it starts with the first Bot line.
  const run = "run" in state && state.run ? state.run : undefined;
  if (status === "RUNNING" && run?.queued) {
    if (observed.ordered.some(l => l.role === "bot" && l.requestMessageId === run.request)) delete run.queued;
    else status = "QUEUED";
  }
  const live = status === "RUNNING" || status === "NEEDS_CONFIRM" || status === "QUEUED";
  const summary = status === "DONE" ? "已完成，待验收" : status === "QUEUED" ? "执行端排队中"
    : state.answer ?? (status === "RUNNING" ? "正在执行" : "");
  await database.transaction(user, async tx => {
    const ok = live
      ? await rescheduleJob(tx, { jobId: job.id, leaseToken: token, delayMs: status === "RUNNING" ? 3_000 : 5_000 })
      : await completeJob(tx, { jobId: job.id, leaseToken: token, result: { status } });
    if (!ok) throw new Error("LEASE_LOST"); // lease lost: roll back, never write back
    await writeBack(tx, key, { status, summary, ...(run ? { run } : {}) });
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
    return { task, command, profile: await profileFor(tx, origin, task.bot_id) };
  });
  if (!ctx) {
    await database.transaction(scope, tx => completeJob(tx, { jobId: job.id, leaseToken: token, result: { stale: true } }));
    return;
  }
  const { task, command, profile } = ctx;
  const settle = (status: "PAUSED" | "UNKNOWN", receipt: Record<string, unknown>) => database.transaction(user, async tx => {
    if (!await completeJob(tx, { jobId: job.id, leaseToken: token, result: { status } })) throw new Error("LEASE_LOST");
    if (!await writeBack(tx, key, { status, summary: status === "PAUSED" ? "已暂停，产物已保留" : "暂停未得到确认，执行端可能仍在运行" })) return;
    await tx.query(`UPDATE monitor_task_commands SET status=$5,acked_at=clock_timestamp(),upstream_receipt=coalesce(upstream_receipt,'{}'::jsonb)||$6::jsonb
      WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4`,
      [user.organizationId, user.projectId, user.userId, p.commandId, status === "PAUSED" ? "APPLIED" : "UNKNOWN", JSON.stringify(receipt)]);
    await appendAudit(tx, { action: "task.paused", objectType: "task", objectId: p.taskId, outcome: status === "PAUSED" ? "SUCCEEDED" : "FAILED",
      details: { commandId: p.commandId, ...receipt } });
  });
  const expired = command.age > pauseConfirmMs;
  if (!profile || !task.thread_id || !task.native_run) return settle("UNKNOWN", { reason: "executor-missing" });
  if (!command.upstream_receipt) {
    try {
      const reply = await native<{ ok?: boolean }>(origin!, "bots/" + profile.id + "/interrupt", { threadId: task.thread_id });
      await database.transaction(user, tx => tx.query(`UPDATE monitor_task_commands SET upstream_receipt=$5::jsonb
        WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4 AND upstream_receipt IS NULL`,
        [user.organizationId, user.projectId, user.userId, p.commandId, JSON.stringify({ interrupt: reply.ok === true })]));
    } catch {
      if (expired) return settle("UNKNOWN", { reason: "interrupt-failed" });
      await database.transaction(scope, tx => rescheduleJob(tx, { jobId: job.id, leaseToken: token, delayMs: 1_500, error: { code: "TASK_INTERRUPT_RETRY" } }));
      return;
    }
  }
  const state = await native<Job & { conversation?: { busy?: boolean } }>(origin!, "threads/" + task.thread_id + "/job?since=" + task.native_run.since)
    .catch(() => undefined);
  const stopped = !!state && state.threadId === task.thread_id && !["running", "queued"].includes(state.state) && state.conversation?.busy !== true;
  if (stopped) return settle("PAUSED", { jobState: state.state });
  if (expired) return settle("UNKNOWN", { reason: "not-confirmed", jobState: state?.state ?? null });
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
    await database.transaction({ ...scope, userId: p.userId }, async tx => {
      const job = await tx.query(`UPDATE jobs SET status='SUBMIT_UNKNOWN',last_error='{"code":"SUBMISSION_INTERRUPTED"}'::jsonb,
          version=version+1,updated_at=clock_timestamp()
        WHERE organization_id=$1 AND project_id=$2 AND id=$3 AND status='SUBMITTING'`, [scope.organizationId, scope.projectId, row.id]);
      if (!job.rowCount) return;
      const task = await tx.query<{ holder_seq: string; attempt: number }>(`UPDATE monitor_tasks SET status='UNKNOWN',holder=NULL,
          holder_seq=holder_seq+1,summary='派发结果未知，正在核对，不会重复派发'
        WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4 AND revision=$5 AND holder=$6 AND status='QUEUED'
        RETURNING holder_seq,attempt`, [scope.organizationId, scope.projectId, p.userId, p.taskId, p.revision, row.id]);
      const t = task.rows[0];
      if (t) await enqueueRefresh(tx, { taskId: p.taskId, revision: p.revision, holderSeq: Number(t.holder_seq), attempt: t.attempt, verify: true });
      await appendAudit(tx, { action: "task.dispatch.interrupted", objectType: "task", objectId: p.taskId, outcome: "FAILED",
        details: { jobId: row.id, revision: p.revision, verifying: Boolean(t) } });
      count++;
    });
  }
  return count;
}
