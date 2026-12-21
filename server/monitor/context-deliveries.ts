import { recordMemoryExposure, currentMemoryEpoch } from "./memory/memory-provenance.ts";
// 飞轮 P1-01 (design 5.3): what each real submission of a task attempt carried to the executor (migration 089,
// monitor_context_deliveries). The lessons a brief selected are not the lessons the sub-Bot got: a brief that is never
// sent carries nothing, a continuation in the same thread sends only the change (the earlier brief may still be in
// context, but that is not a new carry), and a submission nobody answered is unknown. Written by task-runner.ts in
// the transaction that crosses the send boundary; the executor's answer is added afterwards.
import type { NativeRun } from "../routes/monitor/native-run.ts";
import type { LessonManifest } from "./managed-bots/lessons.ts";
import type { StoreTransaction } from "./store/types.ts";
import type { TaskJobPayload } from "./tasks.ts";

export type ThreadMode = "fresh" | "same" | "resume";
export type DeliveryReason = "dispatch" | "resume" | "revise" | "rework" | "answer" | "relay" | "retry" | "resend" | "level_fallback";
export type ReceiptState = "submitted" | "accepted" | "queued" | "not_sent" | "unknown";
export interface Attempt { taskId: string; revision: number; attempt: number }
export interface Runtime { bot: string; instanceId?: string; model?: string; intensity?: string }
export interface Submission extends Attempt { holderSeq: number; sendId: string; mode: ThreadMode; reason: DeliveryReason; manifest?: LessonManifest;
  runtime: Runtime; assembledAt: Date }

const scoped = "organization_id=$1 AND project_id=$2 AND user_id=$3";
const owner = (tx: StoreTransaction) => [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId];

/** Why this dispatch job sends: a resend of an unanswered send, a retry after a failed boundary, else the job's reason. */
export const deliveryReason = (p: Pick<TaskJobPayload, "reason" | "retry" | "resend">): DeliveryReason =>
  p.resend ? "resend" : p.retry ? "retry" : p.reason === "skip" ? "resume" : p.reason ?? "dispatch";

/** The executor's answer to one submission (nativeSubmit's result). */
export function receiptOf(state: { status: string; run?: NativeRun | null }): { state: ReceiptState; ref?: string } {
  if (state.status === "WORKING") return state.run?.request ? { state: state.run.queued ? "queued" : "accepted", ref: state.run.request } : { state: "unknown" };
  return { state: state.status === "FAILED" ? "not_sent" : "unknown" };
}

/**
 * One physical submission, numbered within its attempt (parent: the one before it). carry is new only when this message
 * holds the brief (fresh or resume with a managed brief); a same-thread continuation records the newest brief this task
 * actually carried before as possibly inherited, never as a new carry. Returns the submission number.
 */
export async function recordSubmission(tx: StoreTransaction, s: Submission): Promise<number> {
  const keys = [...owner(tx), s.taskId, s.revision, s.attempt];
  const last = (await tx.query<{ n: number | null }>(`SELECT max(submission_seq)::int AS n FROM monitor_context_deliveries
    WHERE ${scoped} AND task_id=$4 AND revision=$5 AND attempt=$6`, keys)).rows[0]?.n ?? null;
  let manifest: LessonManifest | null = s.manifest ?? null;
  let carry: "new" | "inherited" | "none" = manifest ? "new" : "none";
  if (s.mode === "same") {
    manifest = (await tx.query<{ manifest: LessonManifest }>(`SELECT manifest FROM monitor_context_deliveries WHERE ${scoped} AND task_id=$4
      AND carry='new' AND receipt_state IN ('accepted','queued') ORDER BY submitted_at DESC LIMIT 1`, keys.slice(0, 4))).rows[0]?.manifest ?? null;
    carry = manifest ? "inherited" : "none";
  }
  const seq = (last ?? 0) + 1;
  await tx.query(`INSERT INTO monitor_context_deliveries (organization_id,project_id,user_id,task_id,revision,attempt,submission_seq,parent_seq,
      holder_seq,send_id,thread_mode,reason,carry,manifest,runtime,assembled_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15::jsonb,$16)`,
    [...keys, seq, last, s.holderSeq, s.sendId.slice(0, 200), s.mode, s.reason, carry, manifest ? JSON.stringify(manifest) : null,
      JSON.stringify(s.runtime), s.assembledAt]);
  return seq;
}

/**
 * How task-runner.ts writes these records: never stopping the owner's task (design P0-17, a statistic must not block
 * the work). A failed write is rolled back to its own savepoint and logged; the send or write-back goes on without the
 * row, which the reconciliation reads as an attempt whose delivery is unknown.
 */
export async function unblocking<T>(tx: StoreTransaction, work: () => Promise<T>): Promise<T | undefined> {
  await tx.query("SAVEPOINT context_delivery");
  try {
    const out = await work();
    await tx.query("RELEASE SAVEPOINT context_delivery");
    return out;
  } catch (e) {
    await tx.query("ROLLBACK TO SAVEPOINT context_delivery");
    process.stderr.write(`context delivery not recorded (the task goes on): ${e instanceof Error ? e.message : String(e)}\n`);
    return undefined;
  }
}

async function recordCarriedPreferences(tx:StoreTransaction,a:Attempt,manifest:LessonManifest|null|undefined) {
  const refs=manifest?.preferences;
  if (!refs?.length) return;
  const injected=refs.map(ref=>({...ref,attempt:a.attempt}));
  await recordMemoryExposure(tx,tx.scope,{targetType:"task_attempt",targetId:a.taskId,revision:a.revision,
    memoryEpoch:await currentMemoryEpoch(tx,tx.scope),candidates:injected,injected,cited:[]});
}

/** What the executor answered to submission `seq`. Only a still unanswered row changes, so a late answer cannot rewrite one. */
export async function recordReceipt(tx: StoreTransaction, a: Attempt & { seq: number }, state: { status: string; run?: NativeRun | null }): Promise<void> {
  const r = receiptOf(state);
  const updated=await tx.query<{manifest:LessonManifest|null;carry:string}>(`UPDATE monitor_context_deliveries SET receipt_state=$8,message_ref=$9,receipt_at=clock_timestamp()
    WHERE ${scoped} AND task_id=$4 AND revision=$5 AND attempt=$6 AND submission_seq=$7 AND receipt_state='submitted' RETURNING manifest,carry`,
    [...owner(tx), a.taskId, a.revision, a.attempt, a.seq, r.state, r.ref?.slice(0, 200) ?? null]);
  if ((r.state==="accepted" || r.state==="queued") && updated.rows[0]?.carry==="new")
    await recordCarriedPreferences(tx,a,updated.rows[0].manifest);
}

/** A send found in the thread after its answer was lost (task-runner's UNKNOWN check): the newest unanswered submission is accepted. */
export async function confirmSubmission(tx: StoreTransaction, a: Attempt, messageRef: string): Promise<void> {
  const updated=await tx.query<{manifest:LessonManifest|null;carry:string}>(`UPDATE monitor_context_deliveries SET receipt_state='accepted',message_ref=$7,receipt_at=clock_timestamp()
    WHERE ${scoped} AND task_id=$4 AND revision=$5 AND attempt=$6 AND receipt_state IN ('submitted','unknown') AND submission_seq=(
      SELECT max(submission_seq) FROM monitor_context_deliveries WHERE ${scoped} AND task_id=$4 AND revision=$5 AND attempt=$6) RETURNING manifest,carry`,
    [...owner(tx), a.taskId, a.revision, a.attempt, messageRef.slice(0, 200)]);
  if (updated.rows[0]?.carry==="new") await recordCarriedPreferences(tx,a,updated.rows[0].manifest);
}

/**
 * The executor resent the attempt's message at the default thinking level (native-run.ts levelFallback): one more
 * submission in the same thread with the same message, so its parent's lessons are inherited (counted once, by the
 * parent); recorded once per resend.
 */
export async function recordFallback(tx: StoreTransaction, a: Attempt & { holderSeq: number }, run: NativeRun): Promise<void> {
  if (!run.fallback) return;
  const keys = [...owner(tx), a.taskId, a.revision, a.attempt];
  const rows = (await tx.query<{ submission_seq: number; send_id: string; manifest: LessonManifest | null; carry: string; runtime: Runtime; assembled_at: Date }>(
    `SELECT submission_seq,send_id,manifest,carry,runtime,assembled_at FROM monitor_context_deliveries WHERE ${scoped} AND task_id=$4 AND revision=$5
      AND attempt=$6 ORDER BY submission_seq DESC`, keys)).rows;
  if (rows.some(r => r.send_id === run.fallback)) return;
  const parent = rows[0];
  const r = receiptOf({ status: "WORKING", run });
  await tx.query(`INSERT INTO monitor_context_deliveries (organization_id,project_id,user_id,task_id,revision,attempt,submission_seq,parent_seq,
      holder_seq,send_id,thread_mode,reason,carry,manifest,runtime,assembled_at,receipt_state,message_ref,receipt_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'same','level_fallback',$11,$12::jsonb,$13::jsonb,$14,$15,$16,clock_timestamp())`,
    [...keys, (parent?.submission_seq ?? 0) + 1, parent?.submission_seq ?? null, a.holderSeq, run.fallback.slice(0, 200),
      // P1-01 "同线程可能继承只记一次": the same brief again in the same thread is not a second carry.
      parent?.manifest ? "inherited" : "none", parent?.manifest ? JSON.stringify(parent.manifest) : null,
      JSON.stringify({ ...(parent?.runtime ?? {}), intensity: "" }), parent?.assembled_at ?? new Date(), r.state, r.ref?.slice(0, 200) ?? null]);
}
