import { isDeepStrictEqual } from "node:util";
import { CRITICAL, type TaskConfirmation, type TaskView } from "../../../web/monitor/src/task-contract.ts";
import { isChoiceCard } from "../../../web/monitor/src/ledger-contract.ts";
import { toolLabel } from "../../../web/monitor/src/tool-labels.ts";
import { maskToolText } from "../../routes/monitor/shared.ts";
import { alwaysConfirmTopic } from "../proxy-answer.ts";
import { isOff } from "../tool-prefs.ts";
import { requestDigest } from "../request-digest.ts";
import { appendAudit } from "../store/repositories.ts";
import type { StoreTransaction } from "../store/types.ts";
import { getTask } from "../tasks.ts";
import { editableQuestion, editQuestion } from "./edit-question.ts";
import { readQuestionCard } from "./question-card.ts";

const clean = (s: string) => {
  const safe = maskToolText(s);
  return safe.length > 320 ? safe.slice(0, 310) + "…（已截断）" : safe;
};
const open = (t: TaskView) => t.confirmations ?? (t.confirmation ? [t.confirmation] : []);

// This projection is shared by discovery, the turn planner and the background
// writer. Do not expose native tool arguments or grant payloads to the model.
export function taskCard(t: TaskView, c: TaskConfirmation) {
  const a = c.action;
  const local = c.id === t.confirmation?.id ? editableQuestion(t) : undefined;
  const category = c.category === "question" ? undefined : c.category;
  const kind = a.kind === "permission" ? category ?? "permission"
    : category ?? (isChoiceCard(a.id) ? "stopped" : a.questions ? "form" : local ? "question" : "native");
  const single = a.kind === "question" && (kind === "native" || kind === "question");
  const options = single ? a.options.map(clean) : [];
  const original = a.kind === "question" ? clean(a.title)
    : c.explain ? clean(c.explain.what) : c.queryScope ? clean(c.queryScope)
    : (c.category && CRITICAL[c.category]) || toolLabel(a.tool) || "操作审核";
  const protectedTopic = single && alwaysConfirmTopic([a.title, a.detail].join("\n"), a.options);
  const incomplete = single && (original !== a.title || (a.detail && clean(a.detail) !== a.detail)
    || options.some((option, i) => option !== a.options[i]));
  const fields = single && !protectedTopic && !incomplete ? ["title", "context", "placeholder", ...(!options.length ? ["choices"] : [])] : ["context"];
  const version = local?.version ?? requestDigest([t.id, t.revision, c]);
  const stored = local?.card ?? c.presentation;
  const card = stored ? {
    ...(stored.title && { title: clean(stored.title) }), ...(stored.context && { context: clean(stored.context) }),
    ...(stored.choices && { choices: stored.choices.map(clean) }), ...(stored.placeholder && { placeholder: clean(stored.placeholder) }),
  } : null;
  const view = { version, kind, original, fields, options, card,
    ...(c.optionalRead && { optionalRead: true }),
    ...(a.kind === "question" && a.questions ? { questions: a.questions.map(q => clean(q.question)) } : {}),
    ...(a.kind === "question" && !a.questions && a.detail ? { detail: clean(a.detail) } : {}) };
  // A large form cannot be safely understood from a few options. Keep its
  // version available, but disable edits in every path, including the worker.
  return Buffer.byteLength(JSON.stringify(view)) > 7000
    ? { ...view, options: [], questions: [], fields: [] as string[], detail: "原卡较长，请在任务里查看。" }
    : view;
}

export function taskCards(t: TaskView) {
  return open(t).map(c => taskCard(t, c));
}

export const CARD_GUIDE = "每张卡只能改 fields 中允许的展示字段。审核、扩权、表单、未完成报告只可补 card.context，一句话讲清任务目的或缺什么，保留原事实和所有按钮。不要引导授权、声称已执行、复述技术参数或编造依据。拿不准就保持原卡。";

// The version identifies one specific card, including its current contents.
// Lock task first, just like answer/revision handling, then re-read and bind
// the confirmation. A late model reply cannot revive or transfer a decision.
export async function editTaskCard(tx: StoreTransaction, taskId: string, version: string, proposed: unknown) {
  const keys = [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId, taskId];
  const locked = await tx.query(`SELECT id FROM monitor_tasks WHERE organization_id=$1 AND project_id=$2
    AND user_id=$3 AND id=$4 FOR UPDATE`, keys);
  if (!locked.rowCount) return "stale";
  const t = await getTask(tx, taskId);
  if (!t) return "stale";
  const c = open(t).find(c => taskCard(t, c).version === version);
  if (!c || c.revision !== t.revision) return "stale";
  const view = taskCard(t, c);
  if (await isOff(tx, "task_card_edit")) return "disabled";
  const patch = readQuestionCard(proposed, view.options);
  if (!patch || Object.keys(patch).some(k => !view.fields.includes(k)) ||
      maskToolText(JSON.stringify(patch)) !== JSON.stringify(patch)) return "invalid";
  if (patch.choices && alwaysConfirmTopic("", patch.choices)) return "invalid";
  const stored = view.kind === "question" && c.action.kind === "question" ? c.action.card : c.presentation;
  const card = { ...stored, ...patch };
  if (isDeepStrictEqual(card, stored)) return "unchanged";
  if (view.kind === "question") return editQuestion(tx, t, version, patch);
  const saved = await tx.query(`UPDATE monitor_confirmations SET presentation=$7::jsonb
    WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND task_id=$4 AND id=$5 AND task_revision=$6
      AND state='PENDING' AND expires_at>clock_timestamp() AND presentation IS NOT DISTINCT FROM $8::jsonb
      AND (request IS NOT NULL OR action_digest=$9)`,
    [...keys, c.id, t.revision, JSON.stringify(card), c.presentation ? JSON.stringify(c.presentation) : null, c.action.id]);
  if (!saved.rowCount) return "stale";
  // Publish through the existing task change cursor. Preserve card timestamps.
  await tx.query(`UPDATE monitor_tasks SET updated_at=clock_timestamp()
    WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4`, keys);
  await appendAudit(tx, { action: "task.card.edited", objectType: "task", objectId: taskId, outcome: "SUCCEEDED",
    details: { revision: t.revision, confirmationId: c.id, kind: view.kind, fields: Object.keys(patch) } });
  return "edited";
}
