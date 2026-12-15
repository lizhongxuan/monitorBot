// PA-21 review P0-1: a sub-Bot without an ask tool (kiro) asks the owner with a
// question block at the end of its turn. The turn is not a result: it skips the
// verifier and becomes a local question card. The owner's answer is the next
// attempt in the same thread; no rework is spent and the verdict is untouched (R2).
import { requestDigest } from "../../routes/monitor/shared.ts";
import { matchesAction } from "../../routes/monitor/native-run.ts";
import { appendAudit } from "../store/repositories.ts";
import type { MonitorDatabase } from "../store/database.ts";
import type { StoreScope, StoreTransaction } from "../store/types.ts";
import { requestConfirmation } from "../authorization.ts";
import { enqueueDispatch, sendIdOf } from "../tasks.ts";
import type { ChatAction, ChatDecision } from "../../../web/monitor/src/chat-contract.ts";
import type { TaskConfirmationBody } from "../../../web/monitor/src/task-contract.ts";
import { ASK_CARD, askCardId, clippedNote, type ParsedReport } from "./report.ts";

export const ASK_TTL_MS = 24 * 3_600_000;
/** What a "deny" on a question card tells the sub-Bot. */
export const NO_ANSWER = "主人没有回答，请按最稳妥的做法自己决定，并在结果里写明你的选择。";

/** The card the owner sees for a question block. The sub-Bot's words are data, shown as text. */
export function askAction(key: { taskId: string; revision: number; attempt: number }, report: ParsedReport): Extract<ChatAction, { kind: "question" }> {
  return { kind: "question", id: askCardId(key), turnId: sendIdOf(key), title: (report.why + clippedNote(report.whyClipped)).slice(0, 400),
    detail: "子 Bot 在问你。回答后它在同一个子会话里接着做。", options: report.options };
}

/** Open the card's confirmation (bound to this revision and card, expires in 24 h). */
export async function openAsk(tx: StoreTransaction, key: { taskId: string; revision: number; attempt: number }, action: ChatAction) {
  await requestConfirmation(tx, { taskId: key.taskId, revision: key.revision, action: "question", actionDigest: action.id,
    targetDigest: requestDigest([key.taskId, key.revision, action.id]), ttlMs: ASK_TTL_MS });
  await appendAudit(tx, { action: "task.question.asked", objectType: "task", objectId: key.taskId, outcome: "SUCCEEDED",
    details: { revision: key.revision, attempt: key.attempt, options: action.kind === "question" ? action.options.length : 0 } });
}

interface Row { id: string; status: string; revision: number; attempt: number; thread_id: string | null; native_run: { pending?: ChatAction } & Record<string, unknown> | null }

/**
 * The owner's answer, used once in the transaction that queues the next
 * attempt in the same thread. Returns false when the task's live card is not a
 * local question card (then it is the executor's own card).
 */
export async function respondAsk(database: MonitorDatabase, user: StoreScope, taskId: string, confirmationId: string, body: TaskConfirmationBody): Promise<boolean> {
  return database.transaction(user, async tx => {
    const keys = [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId, taskId];
    const task = (await tx.query<Row>(`SELECT id,status,revision,attempt,thread_id,native_run FROM monitor_tasks
      WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4 FOR UPDATE`, keys)).rows[0];
    const pending = task?.native_run?.pending;
    if (!task || !pending?.id.startsWith(ASK_CARD) || pending.kind !== "question") return false;
    const decision = { actionId: pending.id, ...body } as ChatDecision;
    if (task.status !== "NEEDS_CONFIRM" || !matchesAction(pending, decision)) throw Object.assign(new Error("确认已失效，请查看任务的最新状态。"), { statusCode: 409 });
    const used = await tx.query(`UPDATE monitor_confirmations SET state='CONSUMED',decided_at=clock_timestamp(),consumed_at=clock_timestamp(),decision=$9::jsonb
      WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$5 AND task_id=$4 AND task_revision=$6
        AND action_digest=$7 AND target_digest=$8 AND state='PENDING' AND expires_at>clock_timestamp()`,
      [...keys, confirmationId, task.revision, pending.id, requestDigest([taskId, task.revision, pending.id]), JSON.stringify(body)]);
    if (!used.rowCount) throw Object.assign(new Error("确认已失效、已使用或已过期。"), { statusCode: 409 });
    const answer = body.behavior === "answer" ? body.message.trim().slice(0, 4000) : NO_ANSWER;
    const { pending: _p, ...run } = task.native_run!;
    const attempt = task.attempt + 1;
    const moved = await tx.query<{ holder_seq: string }>(`UPDATE monitor_tasks SET status='QUEUED',native_run=$5::jsonb,holder=NULL,holder_seq=holder_seq+1,
        summary='已收到你的回答，接着做' WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4 RETURNING holder_seq`,
      [...keys, JSON.stringify(run)]);
    await enqueueDispatch(tx, { taskId, revision: task.revision, holderSeq: Number(moved.rows[0]!.holder_seq), attempt, reason: "answer",
      note: `你问我：${pending.title}\n我的回答：${answer}`, ...(task.thread_id ? { continueThread: task.thread_id } : {}) });
    await appendAudit(tx, { action: "task.question.answered", objectType: "task", objectId: taskId, outcome: "SUCCEEDED",
      details: { confirmationId, revision: task.revision, behavior: body.behavior } });
    return true;
  });
}
