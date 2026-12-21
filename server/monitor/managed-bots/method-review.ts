import { taskGrants } from "../authorization.ts";
import { requestDigest } from "../request-digest.ts";
import { policyVersion } from "../assistant-policy.ts";
import type { StoreTransaction } from "../store/types.ts";
import { manifestStale, type CarriedLesson, type LessonBrief, type LessonManifest } from "./lessons.ts";
import { extractJson } from "./spec.ts";

// One optional tool-less turn after the assignment and acceptance criteria are fixed. Never let a model
// propose instructions, authorize a tool or replace a check here. It can select reviewed methods by name.
export interface MethodReview {
  capability: string;
  policyVersion: string;
  offered: CarriedLesson[];
  apply: string[] | null;
}

export function methodPrompt(capability: string, assignment: string, brief: LessonBrief) {
  return [
    "交办前核对本次自检方法。你是主助手。验收和授权均已固定，不能改写。下面是当前交办和同一能力下由服务端核实、按本次要求填入的方法。",
    "只选本次适用且不与当前要求冲突的方法，最重要的排在前面。服务端按你的选择交办，不要自行扩展范围。只回复一个 JSON 对象，apply 为选中的方法名数组，不适用就留空数组。",
    JSON.stringify({
      capability,
      assignment,
      methods: brief.manifest.carried.map((c, i) => ({ name: c.template, check: brief.lines[i] })),
    }),
  ].join("\n");
}

export function readMethodReview(capability: string, offered: CarriedLesson[], raw: string): MethodReview {
  const value = extractJson(raw);
  const names = value && typeof value === "object" && "apply" in value ? value.apply : undefined;
  const valid =
    Array.isArray(names) &&
    Object.keys(value as object).length === 1 &&
    names.length <= offered.length &&
    new Set(names).size === names.length &&
    names.every((name) => offered.some((c) => c.template === name));
  return { capability, policyVersion, offered, apply: valid ? names : null };
}

function sameMethod(a: CarriedLesson, b: CarriedLesson) {
  return (
    a.id === b.id &&
    a.version === b.version &&
    a.stateVersion === b.stateVersion &&
    a.template === b.template &&
    a.templateVersion === b.templateVersion
  );
}

// Invalid or absent responses have no effect on the normal brief. A stale decision cannot revive old methods,
// even if the owner invalidated and then restored one while the worker waited for a slot.
export function reviewedBrief(capability: string, fresh: LessonBrief, review?: MethodReview): LessonBrief {
  const manifest = { ...fresh.manifest, policyVersion };
  if (!Array.isArray(review?.apply) || review.capability !== capability || review.policyVersion !== policyVersion)
    return { lines: fresh.lines, manifest };
  const { carried, skipped } = fresh.manifest;
  const current = carried.filter((c) => review.offered.some((o) => sameMethod(c, o)));
  const ordered = review.apply.flatMap((name) => current.filter((c) => c.template === name));
  const omitted = current.filter((c) => !ordered.includes(c));
  const selected = [...ordered, ...carried.filter((c) => !current.includes(c))];
  return {
    lines: selected.map((c) => fresh.lines[carried.indexOf(c)]!),
    manifest: {
      ...manifest,
      carried: selected,
      skipped: [
        ...skipped,
        ...omitted.map((c) => ({ id: c.id, version: c.version, reason: "not_applicable" as const })),
      ],
    },
  };
}

// Never put grant scopes in a lesson. When the task's grants change, the original thread may still
// contain an old approval or its results. Start a new thread from the current assignment in that case.
export async function accessVersion(tx: StoreTransaction, taskId: string) {
  const grants = await taskGrants(tx, taskId);
  return grants.length ? requestDigest(grants.map((g) => [g.id, g.state, g.expiresAt])) : undefined;
}

// An executor thread cannot forget old material. A changed revision which carried a method must receive
// a fresh brief using its own fields. Preserve the workspace, pending amendment and attempt count.
export async function refreshThread(tx: StoreTransaction, taskId: string, revision: number, current: LessonManifest) {
  const previous = (
    await tx.query<{ revision: number; manifest: LessonManifest | null }>(
      `SELECT revision,manifest FROM monitor_context_deliveries
      WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND task_id=$4 AND carry='new'
        AND receipt_state IN ('accepted','queued') ORDER BY submitted_at DESC LIMIT 1`,
      [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId, taskId],
    )
  ).rows[0];
  const prior = previous?.manifest;
  if (!prior || prior.policyVersion !== policyVersion || !Array.isArray(prior.carried)) return true;
  if (prior.accessVersion !== current.accessVersion) return true;
  if (prior.preferences?.length!==current.preferences?.length ||
      prior.preferences?.some((p,i)=>p.id!==current.preferences?.[i]?.id || p.updatedAt!==current.preferences[i]?.updatedAt)) return true;
  if (prior.preferences?.length && await manifestStale(tx,prior)) return true;
  if (previous.revision !== revision) return Boolean(prior.carried.length || current.carried.length);
  if (!prior.carried.length) return false;
  return (
    !current.learning ||
    prior.carried.some((old) => !current.carried.some((c) => sameMethod(c, old))) ||
    (await manifestStale(tx, prior))
  );
}
