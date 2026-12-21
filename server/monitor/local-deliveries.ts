import { observeMerge } from "./merge-demo.ts";
import { createHash } from "node:crypto";
import type { StoreTransaction } from "./store/types.ts";
import { storeAttachment } from "./conversation-files.ts";
import {
  MAX_FILES,
  localTableHeaders,
  mergeLocalTables,
  verifyLocalTables,
  type LocalTableFile,
  type LocalTableRule,
} from "./local-tables.ts";
import {
  compareLocalQuotes,
  detectExpiringWinningOffer,
  verifyLocalComparison,
  type ComparisonFacts,
  type ComparisonSnapshot,
} from "./local-comparison.ts";
import { planDeadlines, type DeadlineStepInput } from "./deadline-plan.ts";
import { isBlockedByConstraint } from "./owner-constraints.ts";
import {
  identifyDirectory,
  readApprovedDirectory,
  readApprovedCollectionDirectory,
  type ApprovedDirectory,
  type ApprovedCollectionSnapshot,
} from "./local-directory.ts";
import { reconcileCollection, type CollectionRoster } from "./local-collection.ts";
import type { LocalChoice, LocalOperation } from "../routes/monitor/local-intent.ts";
import type {
  LocalDeliveryView,
  LocalCheckState,
  LocalReceipt,
  LocalSchedule,
} from "../../web/monitor/src/local-delivery-contract.ts";
import type { SendChatBody, AttachmentReference } from "../../web/monitor/src/chat-contract.ts";
import { isOff } from "./tool-prefs.ts";

const owner = (tx: StoreTransaction) => [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId];
const scope = "organization_id=$1 AND project_id=$2 AND user_id=$3";
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
function fail(statusCode: number, message: string): never {
  throw Object.assign(new Error(message), { statusCode });
}
const MAX_REWORK_RETRIES = 3;
type Plan = Exclude<LocalOperation, { method: "stop" }>;
type Case = {
  id: string;
  chat_id: string;
  inputs: string[];
  basis: string[] | null;
  revision: number;
  generation: number;
  plan: Plan | null;
  state: LocalCheckState;
  directory: ApprovedDirectory | null;
  signature: string | null;
  received_signature: string | null;
  snapshot: ComparisonSnapshot | null;
  due_at: Date | null;
  until_at: Date | null;
  next_at: Date | null;
  checked_at: Date | null;
  reminded_at: Date | null;
  problem: string | null;
  roster: CollectionRoster | null;
  collection_state: Record<string, unknown> | null;
  deadline_plan: Record<string, unknown> | null;
  read_retry_count: number;
  rework_retry_count: number;
  last_failure_digest: string | null;
};
export type LocalRef = { id: string; generation: number; quotedVersion?: number };
export async function localQuote(
  tx: StoreTransaction,
  chat: string,
  file: { deliveryId: string; index: number },
  text: string,
) {
  if (file.index !== 0) return false;
  return !!(
    await tx.query(
      `SELECT 1 FROM monitor_local_events e JOIN monitor_chat_files f
 ON (e.organization_id,e.project_id,e.user_id,e.file_id)=(f.organization_id,f.project_id,f.user_id,f.id)
 WHERE e.organization_id=$1 AND e.project_id=$2 AND e.user_id=$3 AND f.chat_id=$4 AND e.id=$5 AND '文件：'||f.filename=$6`,
      [...owner(tx), chat, file.deliveryId, text],
    )
  ).rowCount;
}
export async function acceptLocalInputs(
  tx: StoreTransaction,
  chat: string,
  turn: string,
  files: NonNullable<SendChatBody["attachments"]>,
  opts?: { directoryBacked?: boolean },
) {
  const minFiles = opts?.directoryBacked ? 0 : 2;
  if (
    files.length < minFiles ||
    files.length > MAX_FILES ||
    files.reduce((n, f) => n + Buffer.byteLength(f.data, "base64"), 0) > 8 * 1024 * 1024
  )
    fail(400, `请选择 ${minFiles} 到 ${MAX_FILES} 份文件，合计不超过 8 MB。`);
  const ids: string[] = [];
  for (const file of files) {
    if (
      !/\.(csv|tsv|json|xlsx)$/i.test(file.name) ||
      Object.keys(file).some((k) => !["name", "mime", "data"].includes(k))
    )
      fail(400, "请使用 CSV、TSV、单工作表 XLSX 或 JSON 文件。");
    ids.push(
      await storeAttachment(tx, chat, "group:" + turn + ":" + ids.length, {
        name: file.name,
        mime: file.mime,
        data: file.data,
      }),
    );
  }
  const headers: (string[] | null)[] = [];
  for (const f of files) {
    if (/\.json$/i.test(f.name)) {
      headers.push(null);
      continue;
    }
    try {
      headers.push((await localTableHeaders([{ name: f.name, bytes: Buffer.from(f.data, "base64") }]))[0]!);
    } catch {
      return fail(400, "没有读到有效的表头，请检查文件编码和列名。原文件未改动。");
    }
  }
  await tx.query(
    `INSERT INTO monitor_local_cases(organization_id,project_id,user_id,chat_id,id,inputs,headers)
 VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [...owner(tx), chat, turn, ids, JSON.stringify(headers)],
  );
}
export async function localCases(tx: StoreTransaction, chat: string, turn: string, delivery?: string) {
  // Ignore later sends and never give file data, paths, grants, or stored vendor snapshots to the planner.
  const rows = (
    await tx.query<
      LocalRef & { headers: (string[] | null)[]; state: string; plan: Plan | null; message: string; current: boolean }
    >(
      `
 SELECT c.id,c.generation,c.headers,c.state,COALESCE(e.evidence->'plan',c.plan) AS plan,t.message,t.id=$5 AS current,
 e.revision AS "quotedVersion"
 FROM monitor_local_cases c JOIN monitor_chat_turns t ON t.id=c.id AND t.chat_id=c.chat_id
 LEFT JOIN monitor_local_events e ON (e.organization_id,e.project_id,e.user_id,e.case_id)=(c.organization_id,c.project_id,c.user_id,c.id)
  AND e.id=$6 AND e.file_id IS NOT NULL
 WHERE c.organization_id=$1 AND c.project_id=$2 AND c.user_id=$3 AND c.chat_id=$4
 AND t.seq<=(SELECT seq FROM monitor_chat_turns WHERE id=$5)
 AND (e.id IS NOT NULL OR ($6 IS NULL AND (c.id=$5 OR c.state IN ('active','pending') OR t.created_at>clock_timestamp()-interval '7 days')))
 ORDER BY t.seq DESC LIMIT 4`,
      [...owner(tx), chat, turn, delivery ?? null],
    )
  ).rows;
  return {
    refs: rows.map(({ id, generation, quotedVersion }) => ({
      id,
      generation,
      ...(quotedVersion ? { quotedVersion } : {}),
    })),
    items: rows.map((r, i) => ({
      序号: i + 1,
      引用版本: r.quotedVersion,
      本条所附: r.current,
      表头: r.headers.map((h) => h?.slice(0, 60) ?? "结构化报价"),
      初次要求: r.message.slice(0, 1200),
      状态: r.state,
      已确认参数: r.plan,
    })),
  };
}

async function loadInputs(tx: StoreTransaction, c: Case, ids = c.basis ?? c.inputs): Promise<LocalTableFile[]> {
  const rows = (
    await tx.query<LocalTableFile>(
      `SELECT filename AS name,content AS bytes FROM monitor_chat_files WHERE ${scope}
 AND chat_id=$4 AND id=ANY($5::uuid[]) ORDER BY array_position($5::uuid[],id)`,
      [...owner(tx), c.chat_id, ids],
    )
  ).rows;
  if (rows.length !== ids.length) fail(409, "附件副本不完整，请重新添加原件。");
  return rows;
}
async function log(
  tx: StoreTransaction,
  c: Case,
  kind: string,
  fields: {
    at: Date;
    slot?: Date;
    file?: string;
    turn?: string;
    notice?: string;
    evidence?: unknown;
    decisionKey?: string;
    displayState?: "pending" | "displayed" | "failed";
  },
): Promise<string> {
  const res = await tx.query<{ id: string }>(
    `INSERT INTO monitor_local_events(organization_id,project_id,user_id,case_id,revision,kind,at,slot_at,file_id,turn_id,notice,evidence,decision_key,display_state)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
    [
      ...owner(tx),
      c.id,
      c.revision,
      kind,
      fields.at,
      fields.slot ?? null,
      fields.file ?? null,
      fields.turn ?? null,
      fields.notice ?? null,
      fields.evidence ?? {},
      fields.decisionKey ?? null,
      fields.displayState ?? "displayed",
    ],
  );
  return res.rows[0]!.id;
}
type Verified = {
  name: string;
  bytes: Buffer;
  receipt: LocalReceipt;
  signature: string;
  proof: unknown;
  snapshot?: ComparisonSnapshot;
  compared?: { facts: ComparisonFacts; vendors: string[] };
};
function comparison(
  files: LocalTableFile[],
  plan: Extract<Plan, { method: "compare" }>,
  now: Date,
  previous?: ComparisonSnapshot,
): Verified {
  const offset = now.getTimezoneOffset();
  const two = (n: number) => String(n).padStart(2, "0");
  const at =
    new Date(now.getTime() - offset * 60000).toISOString().slice(0, -1) +
    (offset <= 0 ? "+" : "-") +
    two(Math.floor(Math.abs(offset) / 60)) +
    ":" +
    two(Math.abs(offset) % 60);
  const v = compareLocalQuotes(files, plan.options, at, previous);
  if (!verifyLocalComparison(files, plan.options, at, v.bytes, previous))
    fail(409, "未能从原件核实对比结果，已保留上一版。");
  const label = (id: number) => v.vendors[id - 1]!;
  const winner =
    v.facts.recommended.length === 1 ? v.facts.rows.find((r) => r.id === v.facts.recommended[0]) : undefined;
  const pending = v.facts.rows.filter((r) => v.missingTax.includes(r.id));
  const tax = pending.filter((r) => r.issues.every((i) => i === "tax" || i === "fees" || i === "price"));
  const otherIssues = pending
    .filter((r) => !tax.includes(r))
    .map((r) => label(r.id) + (r.issues.includes("people") ? "的人数与活动要求不符。" : "的报价未能覆盖本次要求。"));
  return {
    name: "报价对比.csv",
    bytes: v.bytes,
    signature: v.digest,
    snapshot: v.snapshot,
    proof: v.facts,
    compared: { facts: v.facts, vendors: v.vendors },
    receipt: {
      type: "compare",
      recommended: v.facts.recommended.map(label),
      otherIssues,
      missing: tax.map((r) => label(r.id)),
      uncertain: v.unverified.map(label),
      against: v.facts.savingAgainst ? label(v.facts.savingAgainst) : null,
      total: winner?.totalCents ?? null,
      freeUntil: winner?.freeCancellation ? winner.freeUntil : null,
      thresholds: v.facts.rows.flatMap((r) =>
        r.additionalBelowCents == null ? [] : [{ name: label(r.id), below: r.additionalBelowCents }],
      ),
      savings: v.facts.savingCents,
      eligible: v.facts.rows.filter((r) => r.eligible).length,
      budget: plan.options.budget,
      preferFreeCancellation: plan.options.preferFreeCancellation,
    },
  };
}
async function produce(files: LocalTableFile[], plan: Plan, now: Date, c: Case): Promise<Verified> {
  if (plan.method === "compare") return comparison(files, plan, now, c.snapshot ?? undefined);
  const result = await mergeLocalTables(files, plan.options);
  const checked = await verifyLocalTables(files, plan.options, result.bytes);
  return {
    name: result.name,
    bytes: result.bytes,
    signature: checked.sha256,
    proof: checked.evidence,
    receipt: { type: "merge", ...checked.counts, latestBy: plan.options.latestBy },
  };
}
async function publish(
  tx: StoreTransaction,
  c: Case,
  v: Verified,
  files: LocalTableFile[],
  at: Date,
  turn?: string,
  opts?: { displayState?: "pending" | "displayed" | "failed" },
): Promise<string> {
  c.revision++;
  const key = "local-result:" + c.id + ":" + c.revision;
  const file = await storeAttachment(tx, c.chat_id, key, {
    name: v.name,
    mime: "text/csv",
    data: v.bytes.toString("base64"),
  });
  const persisted = await loadInputs(tx, c, [file]);
  if (!persisted[0]?.bytes.equals(v.bytes)) fail(409, "交付文件与验收结果不一致，未发布。");
  c.signature = v.signature;
  c.snapshot = v.snapshot ?? null;
  const eventId = await log(tx, c, "delivery", {
    at,
    file,
    ...(turn ? { turn } : {}),
    displayState: opts?.displayState ?? "displayed",
    evidence: {
      receipt: v.receipt,
      proof: v.proof,
      output: sha(v.bytes),
      sources: files.map((f) => sha(f.bytes)),
      plan: c.plan,
    },
  });
  if (turn && c.plan?.method === "merge" && c.revision === 1) await observeMerge(tx, c.chat_id, c.id, c.plan.options);
  return eventId;
}
function schedule(at: Date, track: LocalSchedule) {
  const wall = (s: string) => {
    const d = new Date(at);
    d.setHours(Number(s.slice(0, 2)), Number(s.slice(3)), 0, 0);
    return d;
  };
  return { due: wall(track.deadline), until: wall(track.end) };
}
async function save(tx: StoreTransaction, c: Case, changed = true) {
  await tx.query(
    `UPDATE monitor_local_cases SET revision=$5,plan=$6,state=$7,signature=$8,snapshot=$9,directory=$10,
 next_at=$11,until_at=$12,due_at=$13,checked_at=$14,reminded_at=$15,problem=$16,basis=$17,generation=generation+$18,received_signature=$19,
 roster=$20,collection_state=$21,deadline_plan=$22,read_retry_count=$23,rework_retry_count=$24,last_failure_digest=$25 WHERE ${scope} AND id=$4`,
    [
      ...owner(tx),
      c.id,
      c.revision,
      c.plan,
      c.state,
      c.signature,
      c.snapshot,
      c.directory,
      c.next_at,
      c.until_at,
      c.due_at,
      c.checked_at,
      c.reminded_at,
      c.problem,
      c.basis,
      changed ? 1 : 0,
      c.received_signature,
      c.roster ?? null,
      c.collection_state ?? null,
      c.deadline_plan ?? null,
      c.read_retry_count ?? 0,
      c.rework_retry_count ?? 0,
      c.last_failure_digest ?? null,
    ],
  );
}
const locked = async (tx: StoreTransaction, id: string) =>
  (await tx.query<Case>(`SELECT * FROM monitor_local_cases WHERE ${scope} AND id=$4 FOR UPDATE`, [...owner(tx), id]))
    .rows[0];
function stop(c: Case, state: "expired" | "declined" | "stopped") {
  c.state = state;
  c.next_at = null;
  c.directory = null;
}
export async function handleLocalChoice(
  tx: StoreTransaction,
  ref: LocalRef,
  chat: string,
  turn: string,
  choice: LocalChoice,
  requested: Date,
  now = new Date(),
): Promise<{ error?: string }> {
  const c = await locked(tx, ref.id);
  if (!c || c.chat_id !== chat || c.generation !== ref.generation)
    return { error: "这份材料的状态已变化，未覆盖最新进度。" };
  if (
    ref.quotedVersion &&
    ref.quotedVersion !== c.revision &&
    (c.plan?.method !== "merge" || choice.method !== "merge")
  )
    return { error: "引用的是较早版本，未更改最新报价或检查安排。请引用最新对比表。" };
  if (choice.method === "stop") {
    if (!["pending", "active"].includes(c.state)) return { error: "这份材料没有正在进行的检查。" };
    stop(c, "stopped");
    await log(tx, c, "stopped", { at: now, turn });
    await save(tx, c);
    return {};
  }
  if (await isOff(tx, "code_write")) return { error: "写文件工具已关闭，原件保留，未生成新文件。" };
  if (c.plan && choice.method !== c.plan.method)
    return { error: "处理方式与原任务不一致，已保留原件和已有成果。请另附要处理的材料。" };
  if (choice.method === "collect_merge") {
    if (c.state === "declined" || c.state === "stopped" || c.state === "expired")
      return { error: "这次跟进已拒绝、停止或到期。请重新发起新的收表跟进。" };
    const { due, until } = schedule(requested, choice.track);
    c.plan = {
      method: "collect_merge",
      options: choice.options,
      track: choice.track,
      roster: choice.roster,
      ...(choice.noRemind !== undefined ? { noRemind: choice.noRemind } : {}),
    };
    c.roster = choice.roster;
    c.deadline_plan = { ...choice.track, noRemind: Boolean(choice.noRemind) };
    c.due_at = due;
    c.until_at = until;
    c.next_at = null;
    c.directory = null;
    c.reminded_at = null;
    c.received_signature = null;
    c.checked_at = null;
    c.state = until <= now ? "expired" : "pending";
    c.problem = until <= now ? "约定的截止时间已过，未开始检查。" : null;
    await log(tx, c, "requested", { at: now, turn });
    await save(tx, c);
    return {};
  }
  const plan: Plan =
    choice.method === "merge"
      ? { method: "merge", options: choice.options }
      : { method: "compare", options: choice.options };
  if (
    (c.state === "active" || c.state === "pending") &&
    c.plan?.method === "compare" &&
    plan.method === "compare" &&
    (c.plan.options.date !== plan.options.date || c.plan.options.people !== plan.options.people)
  )
    return { error: "活动日期或人数已变，不能沿用之前的读取许可。原安排未改，请先停止原检查，再为新的活动选择报价。" };
  const files = await loadInputs(tx, c);
  let output: Verified;
  try {
    output = await produce(files, plan, now, c);
  } catch (e) {
    return {
      error:
        e instanceof Error && e.message.length < 180 && !("code" in e)
          ? e.message
          : "未能完整核实文件，原件和已有成果已保留。请检查数据格式后重试。",
    };
  }
  const old = c.plan?.method === "compare" ? c.plan.track : undefined;
  let scheduleChanged = false;
  if (plan.method === "compare" && choice.method === "compare") {
    const track = choice.track ?? old;
    if (track) plan.track = track;
    if (
      choice.track &&
      (!old ||
        old.minutes !== track?.minutes ||
        old.end !== track.end ||
        old.deadline !== track.deadline ||
        old.update !== track.update)
    ) {
      if (c.state === "declined" || c.state === "stopped")
        return { error: "这次跟进已拒绝或停止。请重新选择文件发起新的跟进。" };
      const { due, until } = schedule(requested, choice.track);
      c.due_at = due;
      c.until_at = until;
      c.next_at = null;
      c.directory = null;
      c.reminded_at = null;
      c.received_signature = null;
      c.checked_at = null;
      c.state = until <= now ? "expired" : "pending";
      scheduleChanged = true;
      c.problem = until <= now ? "约定的截止时间已过，未开始检查。" : null;
    }
  }
  c.plan = plan;
  if (c.state === "new") c.state = "done";
  if (c.signature !== output.signature) await publish(tx, c, output, files, now, turn);
  else await log(tx, c, scheduleChanged ? "requested" : "unchanged", { at: now, turn });
  await save(tx, c);
  return {};
}

function nextAfter(c: Case, at: Date, from: Date) {
  const plan = c.plan;
  const track = plan?.method === "compare" || plan?.method === "collect_merge" ? plan.track : undefined;
  if (!track || !c.due_at || !c.until_at) fail(409, "检查约定不完整。");
  const step = track.minutes * 60000;
  const next = from.getTime() + (1 + Math.floor((at.getTime() - from.getTime()) / step)) * step;
  return new Date(Math.min(next, c.due_at > at ? c.due_at.getTime() : Infinity, c.until_at.getTime()));
}

export interface SweepCollectionOptions {
  draftProducer?: (files: readonly LocalTableFile[], rule: LocalTableRule, attempt: number) => Promise<{ name: string; bytes: Buffer }>;
  displayState?: "pending" | "displayed" | "failed";
}

export async function controlLocalCase(
  tx: StoreTransaction,
  id: string,
  revision: number,
  generation: number,
  action: "allow" | "stop" | "decline",
  folder?: string,
  now = new Date(),
) {
  const c = await locked(tx, id);
  if (
    !c ||
    revision !== c.revision ||
    generation !== c.generation ||
    (c.plan?.method !== "compare" && c.plan?.method !== "collect_merge") ||
    !c.until_at ||
    !c.due_at
  )
    fail(409, "这份对比或检查安排已变化，请查看最新版本。");
  if (action === "stop" ? c.state !== "active" : c.state !== "pending") fail(409, "当前安排已经变化，请查看最新状态。");
  if (action === "stop" || action === "decline") {
    stop(c, action === "stop" ? "stopped" : "declined");
  } else if (c.plan.method === "collect_merge") {
    if (c.until_at <= now) fail(409, "检查时间已过，没有读取文件夹。");
    if (!folder || (await isOff(tx, "code_write"))) fail(409, "请检查文件夹和写入工具权限。");
    let grant: ApprovedDirectory, snapshot: ApprovedCollectionSnapshot;
    try {
      grant = await identifyDirectory(folder);
      snapshot = await readApprovedCollectionDirectory(grant, { now });
    } catch {
      return fail(400, "未能识别或读取这个文件夹。请确认它不含链接且有读取权限。");
    }
    c.directory = grant;
    c.state = "active";
    c.next_at = now;
    c.problem = null;
    await log(tx, c, c.state, { at: now, evidence: { revision, scope: grant.identity, plan: c.plan } });
    return inspectCollection(tx, c, now, snapshot);
  } else {
    if (c.until_at <= now) fail(409, "检查时间已过，没有读取文件夹。");
    if (!folder || (await isOff(tx, "code_write"))) fail(409, "请检查文件夹和写入工具权限。");
    let grant: ApprovedDirectory, files: LocalTableFile[];
    try {
      grant = await identifyDirectory(folder);
      files = await readApprovedDirectory(grant);
    } catch {
      return fail(400, "未能读全这个文件夹。请确认它只含本次报价，不含链接，且有读取权限。");
    }
    const originals = await loadInputs(tx, c);
    if (!originals.every((f) => files.some((g) => f.name === g.name && f.bytes.equals(g.bytes))))
      fail(409, "没有找到相同的原始报价，请核对文件夹或原件。未开启检查。");
    let output: Verified;
    try {
      output = comparison(files, c.plan, now, c.snapshot ?? undefined);
    } catch {
      return fail(409, "有文件无法按原报价核实。请核对格式和版本。");
    }
    if (output.receipt.type !== "compare" || output.receipt.uncertain.length)
      fail(409, "当前目录里有无法核实的报价版本，请确认版本关系后重试。");
    if (output.signature !== c.signature || now >= c.due_at) {
      c.directory = grant;
      c.state = "active";
      c.next_at = now;
      await log(tx, c, c.state, { at: now, evidence: { revision, scope: grant.identity, plan: c.plan } });
      return inspect(tx, c, now, { files, output });
    }
    c.directory = grant;
    c.checked_at = now;
    c.state = "active";
    c.next_at = nextAfter(c, now, now);
    c.problem = null;
  }
  await log(tx, c, c.state, { at: now, evidence: { revision, scope: c.directory?.identity, plan: c.plan } });
  await save(tx, c);
}
async function hasDecisionKey(tx: StoreTransaction, caseId: string, decisionKey: string, includeSuperseded = false) {
  const sql = includeSuperseded
    ? `SELECT 1 FROM monitor_local_events WHERE ${scope} AND case_id=$4 AND decision_key=$5 LIMIT 1`
    : `SELECT 1 FROM monitor_local_events WHERE ${scope} AND case_id=$4 AND decision_key=$5 AND superseded_at IS NULL LIMIT 1`;
  return !!(await tx.query(sql, [...owner(tx), caseId, decisionKey])).rowCount;
}

async function isRemindSuppressed(tx: StoreTransaction, c: Case, now: Date): Promise<boolean> {
  if (c.plan?.method === "collect_merge" && c.plan.noRemind) return true;
  if ((c.deadline_plan as { noRemind?: boolean } | null)?.noRemind) return true;
  const res = await tx.query(
    `SELECT 1 FROM monitor_owner_constraints
     WHERE ${scope}
       AND status = 'active'
       AND kind IN ('no_remind', 'stop_check', 'stop_follow')
       AND (expires_at IS NULL OR expires_at > $4)
       AND (scope_type = 'global' OR (scope_type = 'local_case' AND scope_ref = $5))
     LIMIT 1`,
    [...owner(tx), now, c.id],
  );
  return !!res.rowCount;
}

async function checkDeadlinePlanRisk(tx: StoreTransaction, c: Case, now: Date, slot: Date | null): Promise<void> {
  const rawPlan = c.deadline_plan;
  if (!rawPlan || typeof rawPlan !== "object") return;
  const rawSteps = (rawPlan as { steps?: unknown }).steps;
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) return;
  const targetAt = (rawPlan as { targetAt?: string | Date }).targetAt ?? c.until_at;
  if (!targetAt) return;
  const rawTz = (rawPlan as { timezone?: unknown }).timezone;
  const timezone = typeof rawTz === "string" && rawTz.trim() ? rawTz.trim() : "Asia/Shanghai";
  const earliestEvidenceAt = (rawPlan as { earliestEvidenceAt?: string | Date | null }).earliestEvidenceAt;
  let planResult;
  try {
    planResult = planDeadlines({
      targetAt,
      timezone,
      now,
      steps: rawSteps as DeadlineStepInput[],
      ...(earliestEvidenceAt !== undefined ? { earliestEvidenceAt } : {}),
      ...(c.next_at ? { nextCheckAt: c.next_at } : {}),
    });
  } catch {
    return;
  }
  if (planResult.status !== "impossible") return;
  const riskKey = "deadline_risk:" + c.id;
  if (await hasDecisionKey(tx, c.id, riskKey)) return;
  const shortfall = planResult.shortfallMinutes != null ? Math.ceil(planResult.shortfallMinutes) : null;
  const riskNotice = `按当前步骤倒推，最早完成时间为 ${planResult.earliestFinishAt ?? "未知"}，晚于目标时间 ${planResult.targetAt}${shortfall ? `（预计超出 ${shortfall} 分钟）` : ""}，按现有安排已无法按时完成，请决定是否调整时间或精简步骤。`;
  await log(tx, c, "deadline_risk", {
    at: now,
    ...(slot ? { slot } : {}),
    notice: riskNotice,
    decisionKey: riskKey,
    evidence: { deadlinePlan: planResult },
  });
}

async function inspectCollection(
  tx: StoreTransaction,
  c: Case,
  now: Date,
  baseline?: ApprovedCollectionSnapshot,
  opts?: SweepCollectionOptions,
) {
  if (!c.until_at || !c.due_at || c.plan?.method !== "collect_merge") return;
  const plan = c.plan;
  if (now >= c.until_at) {
    stop(c, "expired");
    const expiredKey = "expired:" + c.id;
    const already = await hasDecisionKey(tx, c.id, expiredKey, true);
    if (!already) {
      const state = c.collection_state as { formalCount?: number; expectedCount?: number | null; missingMembers?: string[] } | null;
      const missing = state?.missingMembers?.length ? `，仍缺：${state.missingMembers.join("、")}` : "";
      const summary = `已到截止时间，收表跟进自动停止${missing}。`;
      c.problem = summary;
      await log(tx, c, "expired", { at: now, notice: summary, decisionKey: expiredKey });
    }
    return save(tx, c);
  }
  const slot = c.next_at;
  if (c.state !== "active" || !slot || slot > now || !c.directory) return;
  c.next_at = nextAfter(c, now, slot);
  const blocked = await isOff(tx, "code_write");
  if (blocked) {
    const issue = "写文件工具已关闭，收表合表已停止，已有文件仍可打开。";
    await log(tx, c, "incomplete", { at: now, slot, ...(c.problem !== issue ? { notice: issue } : {}) });
    c.problem = issue;
    stop(c, "stopped");
    return save(tx, c, true);
  }

  // Re-verify directory identity & generation BEFORE reading.
  const verifyDirAndGen = async () => {
    if (!c.directory) return false;
    try {
      const current = await identifyDirectory(c.directory.root);
      if (current.root !== c.directory.root || current.identity !== c.directory.identity) return false;
    } catch {
      return false;
    }
    const fresh = (
      await tx.query<{ state: string; generation: number; directory: ApprovedDirectory | null }>(
        `SELECT state, generation, directory FROM monitor_local_cases WHERE ${scope} AND id=$4`,
        [...owner(tx), c.id],
      )
    ).rows[0];
    if (!fresh || fresh.generation !== c.generation) return false;
    return baseline ? fresh.state === "pending" : fresh.state === "active" && !!fresh.directory;
  };

  let snapshot: ApprovedCollectionSnapshot | undefined;
  let readErr: string | undefined;
  if (!(await verifyDirAndGen())) {
    readErr = "目录授权已变化或被替换，未查全，已停止本次发布。";
  } else {
    try {
      snapshot = baseline ?? (await readApprovedCollectionDirectory(c.directory, { now }));
    } catch {
      readErr = "未能识别或读取授权目录，未查全。";
    }
  }

  // Re-verify directory identity & generation AFTER reading so concurrent revocation/stop blocks publishing.
  if (!readErr && !(await verifyDirAndGen())) {
    readErr = "读取期间目录或授权状态发生变化，未查全，未发布。";
    snapshot = undefined;
  }

  if (readErr || !snapshot || !snapshot.coverageComplete) {
    const reason = readErr ?? snapshot?.incompleteReason ?? "本轮目录未查全，暂不判定缺失。";
    c.read_retry_count = (c.read_retry_count ?? 0) + 1;
    c.last_failure_digest = sha(Buffer.from(reason)).slice(0, 32);
    const notice = `本轮目录未查全，暂不判定任何对象缺失（${reason}），将继续按计划检查。`;
    await log(tx, c, "incomplete", { at: now, slot, ...(c.problem !== notice ? { notice } : {}) });
    c.problem = notice;
    return save(tx, c, false);
  }

  const roster = c.roster ?? plan.roster;
  const rec = reconcileCollection({
    roster,
    files: snapshot.files,
    coverageComplete: snapshot.coverageComplete,
    deadlineAt: c.due_at,
    now,
  });
  c.checked_at = now;
  c.problem = null;
  c.collection_state = {
    rosterIncomplete: rec.rosterIncomplete,
    coverageStatus: rec.coverageStatus,
    formalCount: rec.formalCount,
    expectedCount: rec.expectedCount,
    missingMembers: rec.missingMembers,
    draftOnlyMembers: rec.draftOnlyMembers,
    conflictMembers: rec.conflictMembers.map((m) => m.name),
    allFormalReady: rec.allFormalReady,
  };

  if (rec.conflictMembers.length > 0) {
    const conflictKey = "conflict:" + c.id;
    const names = rec.conflictMembers.map((m) => m.name).join("、");
    const notice = `${names} 存在多份内容不同且无明确替代关系的正式文件，系统不会按修改时间猜测版本，请确认应采用的版本。`;
    const already = await hasDecisionKey(tx, c.id, conflictKey);
    await log(tx, c, already ? "checked" : "conflict", {
      at: now,
      slot,
      ...(!already ? { notice, decisionKey: conflictKey } : {}),
      evidence: { collectionState: c.collection_state },
    });
    return save(tx, c, !!baseline);
  }

  if (rec.allFormalReady) {
    const byPath = new Map(snapshot.files.map((f) => [f.path, f]));
    const activeTableFiles: LocalTableFile[] = rec.activeFormalFiles.map((f) => ({
      name: f.name,
      bytes: byPath.get(f.path)!.bytes,
    }));

    // Merge + independent verification with persistent rework_retry_count cap. NEVER publish an unverified draft!
    let verified: Verified | undefined;
    let lastError: string | undefined;
    while ((c.rework_retry_count ?? 0) < MAX_REWORK_RETRIES) {
      const attempt = (c.rework_retry_count ?? 0) + 1;
      try {
        const draft = opts?.draftProducer
          ? await opts.draftProducer(activeTableFiles, plan.options, attempt)
          : await mergeLocalTables(activeTableFiles, plan.options);
        const checked = await verifyLocalTables(activeTableFiles, plan.options, draft.bytes);
        verified = {
          name: draft.name,
          bytes: draft.bytes,
          signature: checked.sha256,
          proof: checked.evidence,
          receipt: { type: "merge", ...checked.counts, latestBy: plan.options.latestBy },
        };
        break;
      } catch (e) {
        c.rework_retry_count = attempt;
        lastError = e instanceof Error ? e.message : "合表验收未通过";
        c.last_failure_digest = sha(Buffer.from(lastError)).slice(0, 32);
      }
    }

    if (!verified) {
      const notice = `已收齐全部 ${rec.formalCount} 份正式文件，但合表验收未通过（已重试 ${c.rework_retry_count} 次），未发布未核验草稿。`;
      c.problem = notice;
      await log(tx, c, "incomplete", { at: now, slot, notice, evidence: { lastError } });
      return save(tx, c, false);
    }

    // Final re-verification of directory identity & generation right before atomic publish.
    if (!(await verifyDirAndGen())) {
      const notice = "发布前目录授权已撤销或变化，已取消发布。";
      c.problem = notice;
      await log(tx, c, "incomplete", { at: now, slot, notice });
      return save(tx, c, false);
    }

    c.state = "done";
    c.next_at = null;
    c.directory = null;
    c.problem = null;
    c.basis = [];
    for (const f of activeTableFiles) {
      c.basis.push(
        await storeAttachment(tx, c.chat_id, "local-basis:" + c.id + ":" + c.revision + ":" + c.basis.length, {
          name: f.name,
          mime: /\.json$/i.test(f.name) ? "application/json" : "text/csv",
          data: f.bytes.toString("base64"),
        }),
      );
    }
    const deliveryEventId = await publish(tx, c, verified, activeTableFiles, now, undefined, {
      displayState: opts?.displayState ?? "displayed",
    });
    // Supersede any prior missing/conflict notice now that all formal files arrived and merged.
    await tx.query(
      `UPDATE monitor_local_events
       SET superseded_at = $5, superseded_by = $6, correction_reason = $7
       WHERE ${scope} AND case_id = $4 AND decision_key IN ($8, $9) AND superseded_at IS NULL`,
      [
        ...owner(tx),
        c.id,
        now,
        deliveryEventId,
        "全部正式文件已到齐并完成合表交付",
        "missing:" + c.id,
        "conflict:" + c.id,
      ],
    );
    return save(tx, c, true);
  }

  // Coverage complete, not yet all ready.
  await checkDeadlinePlanRisk(tx, c, now, slot);
  const missingKey = "missing:" + c.id;
  const shouldRemind =
    now >= c.due_at &&
    rec.canDeclareMissing &&
    rec.missingMembers.length > 0 &&
    !c.reminded_at &&
    !(await hasDecisionKey(tx, c.id, missingKey)) &&
    !(await isRemindSuppressed(tx, c, now));

  if (shouldRemind) {
    const names = rec.missingMembers.join("、");
    const notice = `截至本次查全（${now.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false })}），已收到 ${rec.formalCount}/${rec.expectedCount} 份正式文件，仍缺：${names}。将继续跟进至 ${c.until_at.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false })}。`;
    c.reminded_at = now;
    await log(tx, c, "missing", {
      at: now,
      slot,
      notice,
      decisionKey: missingKey,
      evidence: { collectionState: c.collection_state },
    });
  } else {
    await log(tx, c, "checked", {
      at: now,
      slot,
      evidence: { collectionState: c.collection_state },
    });
  }
  await save(tx, c, !!baseline);
}

// Serialize the bounded read with owner stop/revoke. Never run two slots to infer a missed historical result.
async function inspect(
  tx: StoreTransaction,
  c: Case,
  now: Date,
  baseline?: { files: LocalTableFile[]; output: Verified },
  opts?: SweepCollectionOptions,
) {
  if (c.plan?.method === "collect_merge") {
    return inspectCollection(tx, c, now, undefined, opts);
  }
  if (!c.until_at || !c.due_at || c.plan?.method !== "compare" || !c.plan.track) return;
  if (now >= c.until_at) {
    if (c.state === "active" && c.next_at && c.next_at < c.until_at && !c.problem)
      c.problem = "截止前有未能确认的检查时段，请以最后查全时间为准。";
    stop(c, "expired");
    await log(tx, c, "expired", { at: now, ...(c.problem ? { notice: c.problem } : {}) });
    return save(tx, c);
  }
  const slot = c.next_at;
  if (c.state !== "active" || !slot || slot > now || !c.directory) return;
  c.next_at = nextAfter(c, now, slot);
  let files: LocalTableFile[] | undefined, v: Verified | undefined;
  const blocked = await isOff(tx, "code_write");
  if (!blocked) {
    try {
      files = baseline?.files ?? (await readApprovedDirectory(c.directory));
      v = baseline?.output ?? comparison(files, c.plan, now, c.snapshot ?? undefined);
    } catch {
      /* A failed read cannot establish absence or replace an accepted result. */
    }
  }
  if (!v || !files || v.receipt.type !== "compare" || v.receipt.uncertain.length) {
    const issue = blocked
      ? "写文件工具已关闭，对比停止更新，已有文件仍可打开。"
      : "本轮未能完整核对报价，无法判断是否收到补价。已保留上一版，请核对文件夹和报价版本。";
    await log(tx, c, "incomplete", { at: now, slot, ...(c.problem !== issue ? { notice: issue } : {}) });
    c.problem = issue;
    if (blocked) stop(c, "stopped");
    return save(tx, c, blocked);
  }
  const previous = c.checked_at;
  const missed = now.getTime() - slot.getTime() >= c.plan.track.minutes * 60000;
  c.checked_at = now;
  c.problem =
    baseline && now > c.due_at
      ? "确认时已过提醒时间，无法追溯此前是否收到。"
      : missed
        ? "之前有检查未按时完成，结果以本轮实际读到的报价为准。"
        : null;
  const stamps = files.map((f) => sha(f.bytes));
  // OPT-05: early quote expiry warning before scheduled delivery (deduped, respects no_remind, never auto-books).
  if (v.compared && c.until_at) {
    const expiringAlert = detectExpiringWinningOffer(v.compared, c.until_at, now);
    if (expiringAlert.shouldWarnEarly && expiringAlert.earliestValidUntil) {
      const expiringKey = `expiring:${c.id}:${expiringAlert.earliestValidUntil}`;
      if (!(await hasDecisionKey(tx, c.id, expiringKey))) {
        const constraintCheck = await isBlockedByConstraint(tx, tx.scope, {
          kind: "no_remind",
          localCaseId: c.id,
          now,
        });
        if (!constraintCheck.blocked) {
          const vendorNames = expiringAlert.expiringVendors.length
            ? expiringAlert.expiringVendors.join("、")
            : "当前领先报价";
          const validUntilStr = new Date(expiringAlert.earliestValidUntil).toLocaleTimeString("zh-CN", {
            hour: "2-digit",
            minute: "2-digit",
            hour12: false,
          });
          const deliveryStr = c.until_at.toLocaleTimeString("zh-CN", {
            hour: "2-digit",
            minute: "2-digit",
            hour12: false,
          });
          const expiringNotice = `${vendorNames}的报价有效期将于 ${validUntilStr} 到期（早于计划截止时间 ${deliveryStr}）。系统不会自动预订，请确认是否提前锁单或按原计划继续等待。`;
          await log(tx, c, "expiring", {
            at: now,
            slot,
            notice: expiringNotice,
            decisionKey: expiringKey,
            evidence: { expiringAlert },
          });
        }
      }
    }
  }
  // OPT-05: backward deadline risk check when deadline_plan steps are present.
  await checkDeadlinePlanRisk(tx, c, now, slot);
  let notice: string | undefined;
  const pending = v.receipt.missing.length + v.receipt.otherIssues.length;
  if (now >= c.due_at && !c.reminded_at && pending) {
    const names = v.receipt.missing.join("、").slice(0, 120);
    notice =
      "截至本次查全（" +
      now.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false }) +
      "），" +
      (names ? names + " 的含税总价仍未核实。" : "") +
      v.receipt.otherIssues.join("") +
      (previous && previous < c.due_at && slot < c.due_at ? "中间有未覆盖的时段。" : "") +
      "已有对比仍可查看。" +
      (c.next_at < c.until_at
        ? "将继续检查至 " +
          c.until_at.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false }) +
          "。"
        : "截止前没有下一次检查。");
    c.reminded_at = now;
  }
  const update = c.plan.track.update && c.signature !== v.signature;
  if (!c.plan.track.update && !pending && c.signature !== v.signature && c.received_signature !== v.signature) {
    notice = "已收到符合本次核对范围的含税报价。按约只提醒，保留原对比表。";
    c.received_signature = v.signature;
  }
  if (update) {
    // Freeze the exact newly verified inputs so later budget edits never reopen a stopped folder.
    c.basis = [];
    for (const f of files) {
      c.basis.push(
        await storeAttachment(tx, c.chat_id, "local-basis:" + c.id + ":" + c.revision + ":" + c.basis.length, {
          name: f.name,
          mime: /\.json$/i.test(f.name) ? "application/json" : "text/csv",
          data: f.bytes.toString("base64"),
        }),
      );
    }
    await publish(tx, c, v, files, now);
  }
  await log(tx, c, notice ? (pending ? "missing" : "received") : "checked", {
    at: now,
    slot,
    evidence: { sources: stamps, digest: v.signature },
    ...(notice ? { notice } : {}),
  });
  await save(tx, c, update || !!baseline);
}
export async function sweepLocalCases(tx: StoreTransaction, now = new Date(), opts?: SweepCollectionOptions) {
  const rows = (
    await tx.query<Case>(
      `SELECT * FROM monitor_local_cases WHERE ${scope} AND state IN ('active','pending')
 AND (until_at<=$4 OR next_at<=$4) ORDER BY next_at LIMIT 8 FOR UPDATE SKIP LOCKED`,
      [...owner(tx), now],
    )
  ).rows;
  for (const c of rows) await inspect(tx, c, now, undefined, opts);
}

/**
 * X2 display-only recovery: transitions a persisted delivery/notice event from
 * 'pending' or 'failed' to 'displayed' without re-running mergeLocalTables or creating duplicate files.
 */
export async function retryPendingDisplay(
  tx: StoreTransaction,
  scopeOrEventId: string | { organizationId: string; projectId: string; userId: string },
  maybeEventId?: string,
): Promise<{ updated: boolean; eventId: string; displayState: "pending" | "displayed" | "failed" | null }> {
  let eventId: string;
  if (typeof scopeOrEventId === "string") {
    eventId = scopeOrEventId;
  } else {
    if (
      scopeOrEventId.organizationId !== tx.scope.organizationId ||
      scopeOrEventId.projectId !== tx.scope.projectId ||
      scopeOrEventId.userId !== tx.scope.userId
    ) {
      fail(403, "无权操作其他成员的展示状态。");
    }
    eventId = maybeEventId!;
  }
  const row = (
    await tx.query<{ id: string; file_id: string | null; display_state: "pending" | "displayed" | "failed" }>(
      `SELECT id, file_id, display_state FROM monitor_local_events WHERE ${scope} AND id=$4 FOR UPDATE`,
      [...owner(tx), eventId],
    )
  ).rows[0];
  if (!row) return { updated: false, eventId, displayState: null };
  if (row.display_state === "displayed") return { updated: false, eventId, displayState: "displayed" };
  if (row.file_id) {
    const exists = await tx.query(
      `SELECT 1 FROM monitor_chat_files WHERE ${scope} AND id=$4 LIMIT 1`,
      [...owner(tx), row.file_id],
    );
    if (!exists.rowCount) return { updated: false, eventId, displayState: row.display_state };
  }
  await tx.query(
    `UPDATE monitor_local_events SET display_state='displayed' WHERE ${scope} AND id=$4`,
    [...owner(tx), eventId],
  );
  return { updated: true, eventId, displayState: "displayed" };
}

export async function localCards(tx: StoreTransaction, chat: string, ids: string[]) {
  const inputs = new Map<string, AttachmentReference[]>(),
    results = new Map<string, LocalDeliveryView>();
  if (!ids.length) return { inputs, results };
  const fileRows = await tx.query<{ turn: string; id: string; name: string }>(
    `SELECT c.id AS turn,f.id,f.filename AS name FROM monitor_local_cases c
 CROSS JOIN LATERAL unnest(c.inputs) WITH ORDINALITY p(file,ord)
 JOIN monitor_chat_files f ON f.id=p.file AND (f.organization_id,f.project_id,f.user_id,f.chat_id)=(c.organization_id,c.project_id,c.user_id,c.chat_id)
 WHERE c.organization_id=$1 AND c.project_id=$2 AND c.user_id=$3 AND c.chat_id=$4 AND c.id=ANY($5::uuid[]) ORDER BY p.ord`,
    [...owner(tx), chat, ids],
  );
  for (const f of fileRows.rows) {
    const group = inputs.get(f.turn) ?? [];
    group.push({ id: "a-" + f.id, name: f.name, missing: false });
    inputs.set(f.turn, group);
  }
  const events = await tx.query<
    Omit<Case, "snapshot"> & {
      turn: string;
      request: string | null;
      version: number;
      filename: string;
      file_id: string;
      receipt: LocalReceipt;
    }
  >(
    `
 SELECT c.id,c.revision,c.state,c.generation,c.plan,c.checked_at,c.next_at,c.due_at,c.until_at,c.problem,
 req.turn_id AS request,coalesce(e.turn_id,e.id) AS turn,e.revision AS version,f.filename,e.file_id,e.evidence->'receipt' AS receipt
 FROM monitor_local_events e JOIN monitor_local_cases c ON c.id=e.case_id AND (c.organization_id,c.project_id,c.user_id)=(e.organization_id,e.project_id,e.user_id)
 JOIN monitor_chat_files f ON f.id=e.file_id AND (f.organization_id,f.project_id,f.user_id,f.chat_id)=(c.organization_id,c.project_id,c.user_id,c.chat_id)
 LEFT JOIN LATERAL (
   SELECT p.turn_id FROM monitor_local_events p WHERE p.organization_id=$1 AND p.project_id=$2 AND p.user_id=$3
     AND p.case_id=c.id AND p.kind='requested' AND p.revision=e.revision ORDER BY p.at DESC LIMIT 1
 ) req ON true
 WHERE c.organization_id=$1 AND c.project_id=$2 AND c.user_id=$3 AND c.chat_id=$4
 AND (coalesce(e.turn_id,e.id)=ANY($5::uuid[]) OR req.turn_id=ANY($5::uuid[]))`,
    [...owner(tx), chat, ids],
  );
  for (const row of events.rows) {
    const track = row.plan?.method === "compare" || row.plan?.method === "collect_merge" ? row.plan.track : undefined;
    const watch =
      track && row.version === row.revision && row.due_at && row.until_at
        ? {
            generation: row.generation,
            update: track.update,
            state: row.state,
            minutes: track.minutes,
            due: row.due_at.toISOString(),
            until: row.until_at.toISOString(),
            checked: row.checked_at?.toISOString() ?? null,
            next: row.next_at && row.next_at < row.until_at ? row.next_at.toISOString() : null,
            problem: row.problem,
          }
        : undefined;
    const result = {
      caseId: row.id,
      revision: row.version,
      file: { id: "a-" + row.file_id, name: row.filename },
      receipt: row.receipt,
    };
    results.set(row.turn, { ...result, ...(watch && !row.request ? { watch } : {}) });
    if (row.request && watch) results.set(row.request, { ...result, watchOnly: true, watch });
  }
  return { inputs, results };
}
