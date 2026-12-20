import { askCardId } from "./report.ts";
import { readQuestionCard } from "./question-card.ts";
import { requestDigest } from "../request-digest.ts";
import type { TaskView } from "../../../web/monitor/src/task-contract.ts";
import type { StoreTransaction } from "../store/types.ts";
import { appendAudit } from "../store/repositories.ts";

// Only MonitorBot's own unanswered, single free-form questions can be edited.
// Native approvals, grouped forms, grants and rework decisions keep their own
// controls. Neither the original prompt nor a submitted answer is editable.
export function editableQuestion(t: TaskView) {
  const c = t.confirmation;
  const a = c?.action;
  if (t.status !== "NEEDS_CONFIRM" || !c || (c.category && c.category !== "question") || c.revision !== t.revision || a?.kind !== "question" || a.questions ||
      a.id !== askCardId({ taskId: t.id, revision: t.revision, attempt: t.attempt })) return;
  return { version: requestDigest([t.id, t.revision, c.id, a]), original: a.title, options: a.options, card: a.card ?? null };
}

export async function editQuestion(tx: StoreTransaction, t: TaskView, version: string, proposed: unknown) {
  const question = editableQuestion(t);
  if (!question || question.version !== version) return "stale";
  const patch = readQuestionCard(proposed, question.options);
  if (!patch) return "invalid";
  // Changing a title or adding context must not silently remove working choices.
  const card = { ...question.card, ...patch };
  const c = t.confirmation!;
  // Compare the complete original pending value under UPDATE's row lock. A
  // competing edit, revision, decision or timeout must not reopen the card.
  const saved = await tx.query(`UPDATE monitor_tasks t SET native_run=jsonb_set(native_run, '{pending,card}', $8::jsonb)
    WHERE t.organization_id=$1 AND t.project_id=$2 AND t.user_id=$3 AND t.id=$4 AND t.revision=$5
      AND t.status='NEEDS_CONFIRM' AND t.native_run->'pending'=$6::jsonb
      AND EXISTS (SELECT 1 FROM monitor_confirmations c WHERE c.organization_id=t.organization_id AND c.project_id=t.project_id
        AND c.user_id=t.user_id AND c.task_id=t.id AND c.task_revision=t.revision AND c.id=$7
        AND c.action='question' AND c.request IS NULL AND c.action_digest=t.native_run->'pending'->>'id'
        AND c.state='PENDING' AND c.expires_at>clock_timestamp())`,
    [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId, t.id, t.revision, JSON.stringify(c.action), c.id, JSON.stringify(card)]);
  if (!saved.rowCount) return "stale";
  await appendAudit(tx, { action: "task.question.edited", objectType: "task", objectId: t.id, outcome: "SUCCEEDED",
    details: { revision: t.revision, confirmationId: c.id, choices: card.choices?.length ?? question.options.length } });
  return "edited";
}
