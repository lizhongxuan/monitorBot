import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";

import type { MonitorDatabase } from "../store/database.ts";
import { appendAudit } from "../store/repositories.ts";
import type { StoreScope, StoreTransaction } from "../store/types.ts";
import { requestDigest } from "../../routes/monitor/shared.ts";
import type { CheckResult } from "./acceptance.ts";
import { buildEquivalent, SAMPLE_PREFIX } from "./equivalent.ts";
import { failedItems } from "./lessons.ts";
import { selectionForTask } from "./selection-input.ts";
import { selectionName } from "./selection.ts";
import type { Check, CheckFile, SubBotSpec } from "./spec.ts";

// 数据飞轮第四版 §7.5 and review P0-06, P0-07: a candidate sub-Bot version is tried on a list frozen when it is first
// driven, and is switched in only inside one short transaction that checks it was made against the version and epoch
// still in service. Every change of the active version counts the epoch up (migration 087 trigger), rollbacks included,
// so a late sibling or a candidate from before a rollback can never come back into service.

/** Bump when the selection below changes: a list frozen under another policy is never mixed with this one. */
// 2 (B2): historical cases are required only when replacing a version in service; a made-up equivalent covers its real sample.
export const SUITE_POLICY_VERSION = 2;
/** shortcut: acceptance.ts has no version of its own; bump this when the verifier's judgement changes. */
export const VERIFIER_VERSION = 1;
/** Required cases over this pause the activation (they are never dropped to fit). */
export const MAX_SUITE_CASES = 12;
/** The same limits as runner.copyTreeInto. */
export const INPUT_LIMIT = { files: 2_000, bytes: 50 * 1024 * 1024 };
export const INPUTS_MANIFEST = ".moni-inputs.json";
const SKIP_DIRS = new Set(["node_modules", ".git", ".venv", "venv", "__pycache__", "target", "dist", ".next"]);

const owner = (tx: StoreTransaction) => [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId];
const sha = (b: string | Buffer) => createHash("sha256").update(b).digest("hex");

// ----- inputs: complete or not, by a listing written when they were copied -----

/** 无需输入、完整、缺失、超限、读取失败、摘要不符 (design 7.5 step 3). */
export type InputState = "none" | "complete" | "missing" | "over_limit" | "unreadable" | "digest_mismatch";
export const INPUT_WORDS: Record<InputState, string> = {
  none: "无需输入", complete: "输入完整", missing: "输入缺失", over_limit: "输入超出上限", unreadable: "输入读取失败", digest_mismatch: "输入和冻结时不一致",
};
interface Listing { version: 1; files: { path: string; size: number; sha256: string }[]; skipped: { path: string; why: "limit" | "link" | "unreadable" }[]; bytes: number }
export interface InputCheck { state: InputState; digest?: string; files?: number; bytes?: number; detail?: string }

const listingDigest = (files: Listing["files"]) => requestDigest(files.map(f => [f.path, f.size, f.sha256]).sort());
const rel = (root: string, full: string) => relative(root, full).split(sep).join("/");

async function walk(root: string, visit: (full: string, kind: "file" | "link" | "error") => Promise<void>): Promise<void> {
  const go = async (dir: string): Promise<void> => {
    let entries;
    try { entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0); }
    catch { await visit(dir, "error"); return; }
    for (const e of entries) {
      const full = join(dir, e.name);
      if (dir === root && e.name === INPUTS_MANIFEST) continue;
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) await go(full); continue; }
      await visit(full, e.isFile() ? "file" : e.isSymbolicLink() ? "link" : "error");
    }
  };
  await go(root);
}

/**
 * Copy a task folder's inputs (regular files, no links, no dependency folders, within INPUT_LIMIT) and write next to
 * them what was copied and what was left out (R6 P1-7 copied silently: a 50 MiB file just went missing). The state says
 * whether the copy is the whole input.
 */
export async function snapshotInputsChecked(from: string, to: string): Promise<InputCheck> {
  await rm(to, { recursive: true, force: true });
  await mkdir(to, { recursive: true, mode: 0o700 });
  const listing: Listing = { version: 1, files: [], skipped: [], bytes: 0 };
  // No task folder yet is no input, not an unreadable one.
  if (await lstat(from).then(() => true, e => (e as NodeJS.ErrnoException).code !== "ENOENT")) await walk(from, async (full, kind) => {
    const path = rel(from, full);
    if (kind !== "file") { listing.skipped.push({ path, why: kind === "link" ? "link" : "unreadable" }); return; }
    try {
      const size = (await lstat(full)).size;
      if (listing.files.length + 1 > INPUT_LIMIT.files || listing.bytes + size > INPUT_LIMIT.bytes) { listing.skipped.push({ path, why: "limit" }); return; }
      const body = await readFile(full);
      await mkdir(dirname(join(to, path)), { recursive: true, mode: 0o700 });
      await writeFile(join(to, path), body, { mode: 0o600 });
      listing.files.push({ path, size: body.length, sha256: sha(body) });
      listing.bytes += body.length;
    } catch { listing.skipped.push({ path, why: "unreadable" }); }
  });
  await writeFile(join(to, INPUTS_MANIFEST), JSON.stringify(listing), { mode: 0o600 });
  return inspectInputs(to);
}

/** Read a snapshot against its listing. A snapshot without one (made before 087) cannot be shown complete. */
export async function inspectInputs(dir: string | null): Promise<InputCheck> {
  if (!dir) return { state: "none" };
  let listing: Listing;
  try { listing = JSON.parse(await readFile(join(dir, INPUTS_MANIFEST), "utf8")) as Listing; }
  catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === "ENOENT" ? { state: "missing", detail: "没有输入清单" } : { state: "unreadable", detail: code ?? "清单读不了" };
  }
  if (!Array.isArray(listing.files) || !Array.isArray(listing.skipped)) return { state: "unreadable", detail: "清单格式不对" };
  if (listing.skipped.some(s => s.why === "limit")) return { state: "over_limit", detail: `${listing.skipped.filter(s => s.why === "limit").length} 个文件超出上限没有复制` };
  if (listing.skipped.some(s => s.why === "unreadable")) return { state: "unreadable", detail: "有文件当时读不了" };
  if (!listing.files.length) return { state: "none" };
  const seen = new Set<string>();
  let state: InputState = "complete", detail: string | undefined;
  const worse = (s: InputState, d: string) => { if (state === "complete") { state = s; detail = d; } };
  await walk(dir, async (full, kind) => {
    const path = rel(dir, full);
    seen.add(path);
    const want = listing.files.find(f => f.path === path);
    if (kind === "error") return worse("unreadable", `${path} 读不了`);
    if (!want || kind !== "file") return worse("digest_mismatch", `多出 ${path}`);
    try {
      const body = await readFile(full);
      if (body.length !== want.size || sha(body) !== want.sha256) worse("digest_mismatch", `${path} 变了`);
    } catch { worse("unreadable", `${path} 读不了`); }
  });
  for (const f of listing.files) if (!seen.has(f.path)) worse("missing", `少了 ${f.path}`);
  if (state !== "complete") return { state, ...(detail ? { detail } : {}) };
  return { state, digest: listingDigest(listing.files), files: listing.files.length, bytes: listing.bytes };
}

/**
 * Copy a frozen case's inputs into its run folder: the snapshot must match the frozen digest before and after the
 * copy, and every copied file is checked again where it landed.
 */
export async function copyFrozenInputs(dir: string, digest: string, to: string): Promise<{ ok: true } | { ok: false; state: InputState; detail: string }> {
  const before = await inspectInputs(dir);
  if (before.state !== "complete" || before.digest !== digest)
    return { ok: false, state: before.state === "complete" ? "digest_mismatch" : before.state, detail: before.detail ?? "和冻结时的输入不一致" };
  const listing = JSON.parse(await readFile(join(dir, INPUTS_MANIFEST), "utf8")) as Listing;
  for (const f of listing.files) {
    const body = await readFile(join(dir, f.path));
    if (sha(body) !== f.sha256) return { ok: false, state: "digest_mismatch", detail: `${f.path} 在复制时变了` };
    await mkdir(dirname(join(to, f.path)), { recursive: true, mode: 0o700 });
    const handle = await open(join(to, f.path), "wx", 0o600).catch(() => undefined);
    if (!handle) return { ok: false, state: "unreadable", detail: `${f.path} 写不进试跑目录` };
    try { await handle.writeFile(body); } finally { await handle.close(); }
  }
  const after = await inspectInputs(dir);
  if (after.state !== "complete" || after.digest !== digest) return { ok: false, state: "digest_mismatch", detail: "复制后输入变了" };
  return { ok: true };
}

// ----- the frozen list -----

export type CaseLayer = "trial" | "regression" | "normal";
export interface SuiteCase {
  /** "trial", or the sample id: the key driveVersion derives a run's send_id from (caseSendId). */
  key: string;
  layer: CaseLayer;
  sampleId: string | null;
  /** When the sample was made (samples are never edited) and the task revision it came from. */
  sampleAt: string | null;
  source: { taskId: string | null; revision: number | null } | null;
  promptDigest: string;
  checksDigest: string;
  checkFilesDigest: string | null;
  inputs: InputCheck;
  /** 历史样本默认不拿去二次执行: only a sample marked isolated_replay (a verified made-up equivalent) may be sent to a runtime. */
  replay: "allowed" | "forbidden";
  /**
   * Must pass before the switch. A case that can run always is. A historical case that cannot run is required only
   * when the candidate would replace a version in service (B2 policy 2); with nothing in service it is a gap written
   * down, not a stop (policy 1, design 7.3 无安全旧版时退到基础流程). A real sample with a made-up equivalent is covered by it.
   */
  required: boolean;
  /** Why it cannot run (the reason no equivalent could be made, or 历史样本默认不拿去二次执行). */
  why: string | null;
  /** The made-up equivalent standing in for this real sample, or the real sample this one stands in for. */
  coveredBy: string | null;
  equivalentOf: string | null;
}
export interface Suite {
  policyVersion: number; verifierVersion: number; baseVersion: number | null; baseEpoch: number; specHash: string; toolsDigest: string;
  cases: SuiteCase[];
  /** Required cases over MAX_SUITE_CASES (kept, not dropped): the activation is held. */
  overBudget: number;
}

interface SampleRow { id: string; kind: "normal" | "miss"; prompt: string; checks: Check[]; inputs_path: string | null; check_files: CheckFile[] | null;
  replay_use: "origin_only" | "local_check" | "isolated_replay"; source_task_id: string | null; source_revision: number | null; created_at: Date;
  equivalent_of: string | null }

const NOT_REPLAYED = "历史样本默认不拿去二次执行";

/**
 * 7.5 step 2 for row selection: every real sample of the capability that may not be replayed and has a failed
 * row_selection check gets one made-up equivalent (equivalent.ts), made by local code from its frozen requirement and
 * the failed items of the committed acceptance it came from, kept only when its three checks pass. The real sample is
 * never changed. Returns, per real sample, why none could be made (a sample with one is not listed).
 */
export async function ensureEquivalents(tx: StoreTransaction, capability: string): Promise<Map<string, string>> {
  const why = new Map<string, string>();
  const real = (await tx.query<SampleRow & { managed_bot_id: string; has: boolean }>(`SELECT s.id,s.kind,s.prompt,s.checks,s.source_task_id,s.source_revision,s.managed_bot_id,
      EXISTS (SELECT 1 FROM monitor_managed_bot_samples e WHERE e.equivalent_of=s.id) AS has
    FROM monitor_managed_bot_samples s WHERE s.organization_id=$1 AND s.project_id=$2 AND s.user_id=$3 AND s.capability=$4
      AND s.equivalent_of IS NULL AND s.replay_use<>'isolated_replay' ORDER BY s.created_at,s.id`, [...owner(tx), capability])).rows;
  for (const s of real) {
    if (s.has) continue;
    const frozen = s.checks.find(c => c.kind === "row_selection");
    if (!frozen) { why.set(s.id, NOT_REPLAYED + "（不是选行检查，不造虚构等价样本）"); continue; }
    if (!s.prompt.startsWith(SAMPLE_PREFIX) || !s.source_task_id) { why.set(s.id, NOT_REPLAYED + "（样本没有来源验收，造不出虚构等价样本）"); continue; }
    // The stored sample prompt can be a shortened planner brief. Reconstruct locally from the exact
    // revision, and require its row decisions to match before a synthetic case may stand in for it.
    const failed = (await tx.query<{ checks: CheckResult[]; spec: string }>(`SELECT a.checks,r.spec
      FROM monitor_task_acceptance_results a JOIN monitor_task_revisions r ON
        r.organization_id=a.organization_id AND r.project_id=a.project_id AND r.user_id=a.user_id
        AND r.task_id=a.task_id AND r.revision=a.task_revision
      WHERE a.organization_id=$1 AND a.project_id=$2 AND a.user_id=$3 AND a.task_id=$4 AND a.task_revision=$5
        AND a.verdict='FAILED' ORDER BY a.attempt LIMIT 1`, [...owner(tx), s.source_task_id, s.source_revision])).rows[0];
    if (!failed) { why.set(s.id, NOT_REPLAYED + "（找不到它来源的失败验收）"); continue; }
    const row = selectionForTask(failed.spec);
    if (!row || !("rows" in row) || requestDigest(row) !== requestDigest(frozen)) {
      why.set(s.id, NOT_REPLAYED + "（来源需求与冻结的选行检查不一致）");
      continue;
    }
    const items = failedItems(s.checks, failed.checks);
    const miss = failed.checks.find(c => c.name === selectionName && !c.ok);
    const firstRow = miss?.selection?.firstRow;
    const made = buildEquivalent(failed.spec, { items, detail: miss?.detail ?? "", ...(firstRow ? { firstRow } : {}) });
    if ("why" in made) { why.set(s.id, NOT_REPLAYED + "（" + made.why + "）"); continue; }
    const id = randomUUID();
    const added = await tx.query(`INSERT INTO monitor_managed_bot_samples (organization_id,project_id,user_id,id,managed_bot_id,kind,prompt,checks,capability,
        checks_hash,replay_use,equivalent_of,equivalent)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,'isolated_replay',$11,$12::jsonb) ON CONFLICT (equivalent_of) WHERE equivalent_of IS NOT NULL DO NOTHING`,
      [...owner(tx), id, s.managed_bot_id, s.kind, made.prompt, JSON.stringify([made.check]), capability, requestDigest([made.check]), s.id,
        JSON.stringify({ version: made.version, covers: made.covers, verified: ["wrong_fails", "right_passes", "order_free"] })]);
    if (added.rowCount) await appendAudit(tx, { action: "managed_bot.sample.equivalent", objectType: "managed_bot", objectId: s.managed_bot_id,
      outcome: "SUCCEEDED", details: { sample: s.id, equivalent: id, covers: made.covers, version: made.version } });
  }
  return why;
}

const filesDigest = (files: CheckFile[] | null | undefined) => files?.length
  ? requestDigest(files.map(f => [f.name, sha(f.content)]).sort()) : null;
// A stored spec may lack deny or allow (written by an older path or by hand): read as empty, never throw.
const list = (v: unknown) => Array.isArray(v) ? (v as string[]) : [];
export const toolsDigest = (spec: Pick<SubBotSpec, "tools" | "folder" | "moniTools">) =>
  requestDigest({ allow: [...list(spec.tools?.allow)].sort(), deny: [...list(spec.tools?.deny)].sort(), moniTools: [...list(spec.moniTools)].sort(),
    folder: spec.folder ?? null });

/** Deterministic per (version Bot, case) and within OpenMausBot's sendId format; the same formula driveVersion uses. */
export const caseSendId = (upstreamBotId: string, key: string) => "trial_" + createHash("sha256").update(upstreamBotId + ":" + key).digest("hex").slice(0, 40);

/**
 * Freeze the list a candidate is tried on, once (design 7.5 steps 1-4). Every sample of the capability is a case: the
 * same checks with another requirement or other inputs is another case; only an identical one is left out. Nothing is
 * dropped to fit (MAX_SUITE_CASES holds the activation instead), and a sample added later goes to the next candidate.
 * Input folders are read outside any transaction. A second call returns the stored list.
 */
export async function freezeSuite(database: MonitorDatabase, user: StoreScope, botId: string, v: number): Promise<{ suite: Suite } | { gone: string }> {
  type Row = { spec: SubBotSpec; spec_hash: string; base_version: number | null; base_epoch: string | null; suite: Suite | null };
  const read = await database.transaction(user, async (tx): Promise<{ suite: Suite } | { gone: string } | { row: Row; samples: SampleRow[]; why: Map<string, string> }> => {
    const row = (await tx.query<Row>(
      `SELECT spec,spec_hash,base_version,base_epoch,suite FROM monitor_managed_bot_versions WHERE managed_bot_id=$1 AND version=$2`, [botId, v])).rows[0];
    if (!row) return { gone: "配置版本不存在" };
    if (row.suite) return { suite: row.suite };
    if (row.base_epoch === null) return { gone: "这个版本在 087 之前创建，没有启用依据" };
    if (!row.spec?.trial || !row.spec.tools) return { gone: "这个版本的配置缺试跑或工具范围" };
    const capability = (await tx.query<{ capability: string }>(`SELECT capability FROM monitor_managed_bots WHERE id=$1`, [botId])).rows[0]?.capability;
    if (!capability) return { gone: "子 Bot 不存在" };
    const why = await ensureEquivalents(tx, capability);
    const samples = (await tx.query<SampleRow>(`SELECT id,kind,prompt,checks,inputs_path,check_files,replay_use,source_task_id,source_revision,created_at,equivalent_of
      FROM monitor_managed_bot_samples WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND capability=$4 ORDER BY created_at,id`,
      [...owner(tx), capability])).rows;
    return { row, samples, why };
  });
  if (!("row" in read)) return read;
  const { row, samples, why } = read;
  const replacing = row.base_version !== null;
  const cases: SuiteCase[] = [{ key: "trial", layer: "trial", sampleId: null, sampleAt: null, source: null, promptDigest: sha(row.spec.trial.prompt),
    checksDigest: requestDigest(row.spec.trial.checks), checkFilesDigest: null, inputs: { state: "none" }, replay: "allowed", required: true,
    why: null, coveredBy: null, equivalentOf: null }];
  const same = new Set<string>();
  const coveredBy = new Map(samples.filter(s => s.equivalent_of).map(s => [s.equivalent_of!, s.id]));
  for (const s of samples) {
    const inputs = await inspectInputs(s.inputs_path);
    const replay = s.replay_use === "isolated_replay" ? "allowed" as const : "forbidden" as const;
    const cover = coveredBy.get(s.id) ?? null;
    const c: SuiteCase = { key: s.id, layer: s.kind === "miss" ? "regression" : "normal", sampleId: s.id, sampleAt: s.created_at.toISOString(),
      source: { taskId: s.source_task_id, revision: s.source_revision }, promptDigest: sha(s.prompt), checksDigest: requestDigest(s.checks),
      checkFilesDigest: filesDigest(s.check_files), inputs, replay, coveredBy: cover, equivalentOf: s.equivalent_of,
      required: !cover && (replay === "allowed" || replacing),
      why: cover ? "由虚构等价样本代测" : replay === "forbidden" ? why.get(s.id) ?? NOT_REPLAYED : null };
    const identity = JSON.stringify([c.promptDigest, c.checksDigest, c.checkFilesDigest, inputs.state, inputs.digest ?? null]);
    if (same.has(identity)) continue;
    same.add(identity);
    cases.push(c);
  }
  const required = cases.filter(c => c.required).length;
  const suite: Suite = { policyVersion: SUITE_POLICY_VERSION, verifierVersion: VERIFIER_VERSION, baseVersion: row.base_version, baseEpoch: Number(row.base_epoch),
    specHash: row.spec_hash, toolsDigest: toolsDigest(row.spec), cases, overBudget: Math.max(0, required - MAX_SUITE_CASES) };
  return database.transaction(user, async tx => {
    const set = await tx.query(`UPDATE monitor_managed_bot_versions SET suite=$3::jsonb,suite_digest=$4,policy_version=$5
      WHERE managed_bot_id=$1 AND version=$2 AND suite IS NULL`, [botId, v, JSON.stringify(suite), requestDigest(suite), SUITE_POLICY_VERSION]);
    const stored = (await tx.query<{ suite: Suite | null }>(`SELECT suite FROM monitor_managed_bot_versions WHERE managed_bot_id=$1 AND version=$2`, [botId, v])).rows[0];
    if (!stored?.suite) return { gone: "配置版本不存在" };
    if (set.rowCount) await appendAudit(tx, { action: "managed_bot.version.frozen", objectType: "managed_bot", objectId: botId, outcome: "SUCCEEDED",
      details: { version: v, suiteDigest: requestDigest(suite), cases: cases.length, overBudget: suite.overBudget,
        forbidden: cases.filter(c => c.replay === "forbidden").length } });
    return { suite: stored.suite };
  });
}

/** Whether a frozen case may be sent to a runtime at all. A refused one is recorded with recordCaseNotRun, never skipped. */
export function caseRunnable(c: SuiteCase): { ok: true } | { ok: false; why: string } {
  if (c.replay === "forbidden") return { ok: false, why: c.why ?? NOT_REPLAYED };
  if (c.inputs.state !== "none" && c.inputs.state !== "complete") return { ok: false, why: INPUT_WORDS[c.inputs.state] + (c.inputs.detail ? `（${c.inputs.detail}）` : "") };
  return { ok: true };
}

/**
 * A case that is not run (refused, or its inputs failed copyFrozenInputs) is written into the version's trial list as
 * NOT_RUN with the reason, once per case, so the verdict says 缺测 and why, never 通过. It is not a run row: nothing was
 * sent, so it takes nothing of the day's task budget (model-budget.taskBudgetLeft counts run rows).
 */
export async function recordCaseNotRun(tx: StoreTransaction, botId: string, v: number, c: SuiteCase, why: string) {
  await tx.query(`UPDATE monitor_managed_bot_versions SET trial=trial||jsonb_build_array(jsonb_build_object('sample',$3::text,'sampleId',$4::text,
      'key',$5::text,'verdict','NOT_RUN','why',$6::text))
    WHERE managed_bot_id=$1 AND version=$2 AND NOT trial @> jsonb_build_array(jsonb_build_object('key',$5::text,'verdict','NOT_RUN'))`,
    [botId, v, c.layer === "trial" ? "trial" : "sample", c.sampleId, c.key, why.slice(0, 300)]);
}

export type CaseOutcome = "passed" | "failed" | "not_run" | "unknown" | "pending";
export interface CaseGap { key: string; source: { taskId: string | null; revision: number | null } | null; why: string }
export interface SuiteVerdict { state: "pass" | "fail" | "held" | "pending"; reason: string; cases: { key: string; outcome: CaseOutcome; why?: string }[];
  /** Cases not run that did not have to be (a first version's historical cases, B2 policy 1): written down, never a pass of their own. */
  gaps: CaseGap[]; missing: CaseGap[] }

/** "样本 1a2b3c4d（任务 5e6f7a8b 第 1 版）历史样本……": which case, from where, and why, for a version's reason. */
const caseWords = (g: CaseGap) => `样本 ${g.key.slice(0, 8)}${g.source?.taskId ? `（任务 ${g.source.taskId.slice(0, 8)} 第 ${g.source.revision ?? "?"} 版）` : ""}${g.why}`;
const listWords = (gaps: readonly CaseGap[], room = 420) => {
  let out = "";
  for (const [i, g] of gaps.entries()) {
    const next = (i ? "；" : "") + caseWords(g);
    if (out.length + next.length > room) return out + `；另 ${gaps.length - i} 例`;
    out += next;
  }
  return out;
};

/**
 * Pass only when every required case of the frozen list has a committed PASSED run. Failed, not run, unknown and
 * still running stay apart; a missing required case is never read as a pass (缺测不能通过). A failed run fails the
 * candidate whether or not the case was required.
 */
export async function suiteVerdict(tx: StoreTransaction, botId: string, v: number): Promise<SuiteVerdict> {
  const row = (await tx.query<{ suite: Suite | null; suite_digest: string | null }>(`SELECT suite,suite_digest FROM monitor_managed_bot_versions
    WHERE managed_bot_id=$1 AND version=$2`, [botId, v])).rows[0];
  if (!row?.suite) return { state: "held", reason: "没有冻结的试跑清单", cases: [], gaps: [], missing: [] };
  if (requestDigest(row.suite) !== row.suite_digest) return { state: "held", reason: "试跑清单和冻结时的摘要不一致", cases: [], gaps: [], missing: [] };
  const runs = (await tx.query<{ kind: string; sample_id: string | null; status: string; evidence: { detail?: string }[] | null }>(
    `SELECT kind,sample_id,status,evidence FROM monitor_managed_bot_runs WHERE managed_bot_id=$1 AND version=$2 AND kind IN ('trial','sample')`, [botId, v])).rows;
  const notRun = (await tx.query<{ trial: { key?: string; verdict?: string; why?: string }[] | null }>(`SELECT trial FROM monitor_managed_bot_versions
    WHERE managed_bot_id=$1 AND version=$2`, [botId, v])).rows[0]?.trial?.filter(t => t.verdict === "NOT_RUN") ?? [];
  const present = new Set((await tx.query<{ id: string }>(`SELECT id FROM monitor_managed_bot_samples WHERE id=ANY($1::uuid[])`,
    [row.suite.cases.filter(c => c.sampleId).map(c => c.sampleId)])).rows.map(r => r.id));
  const cases = row.suite.cases.map(c => {
    const run = runs.find(r => c.layer === "trial" ? r.kind === "trial" : r.sample_id === c.sampleId);
    if (run?.status === "PASSED") return { key: c.key, outcome: "passed" as const };
    if (run?.status === "FAILED") return { key: c.key, outcome: "failed" as const };
    if (run?.status === "UNKNOWN") return { key: c.key, outcome: "unknown" as const, why: run.evidence?.[0]?.detail ?? "结果不明" };
    if (run) return { key: c.key, outcome: "pending" as const };
    const skipped = notRun.find(t => t.key === c.key);
    if (skipped) return { key: c.key, outcome: "not_run" as const, why: skipped.why ?? "未执行" };
    const can = caseRunnable(c);
    if (!can.ok) return { key: c.key, outcome: "not_run" as const, why: can.why };
    if (c.sampleId && !present.has(c.sampleId)) return { key: c.key, outcome: "not_run" as const, why: "样本已不在" };
    return { key: c.key, outcome: "pending" as const };
  });
  const frozen = new Map(row.suite.cases.map(c => [c.key, c]));
  const gapOf = (c: { key: string; why?: string }): CaseGap => ({ key: c.key, source: frozen.get(c.key)?.source ?? null, why: c.why ?? "结果不明" });
  const open = (c: { outcome: CaseOutcome }) => c.outcome === "not_run" || c.outcome === "unknown";
  const missing = cases.filter(c => open(c) && frozen.get(c.key)?.required).map(gapOf);
  // A covered real sample is not a gap: its made-up equivalent is the case that runs.
  const gaps = cases.filter(c => open(c) && !frozen.get(c.key)?.required && !frozen.get(c.key)?.coveredBy).map(gapOf);
  const required = row.suite.cases.filter(c => c.required).length;
  const failed = cases.filter(c => c.outcome === "failed").length;
  if (failed) return { state: "fail", reason: `${failed} 个样本没通过`, cases, gaps, missing };
  if (row.suite.overBudget) return { state: "held", reason: `必测样本 ${required} 个，超过上限 ${MAX_SUITE_CASES} 个`, cases, gaps, missing };
  if (missing.length) return { state: "held", cases, gaps, missing, reason: `缺测 ${missing.length} 例（${row.suite.baseVersion !== null
    ? "替换在用版本前必须测过" : "能跑的必测样本没有跑成"}）：${listWords(missing)}`.slice(0, 500) };
  if (cases.some(c => c.outcome === "pending" && frozen.get(c.key)?.required)) return { state: "pending", reason: "还有样本在跑", cases, gaps, missing };
  return { state: "pass", reason: `${required} 个必测样本全部通过`, cases, gaps, missing };
}

// ----- the switch -----

export type Activation =
  | { state: "activated"; previous: number | null; epoch: number; expired: number[] }
  | { state: "already" }
  | { state: "expired"; reason: string }
  | { state: "held"; reason: string }
  | { state: "failed"; reason: string }
  | { state: "pending" };

interface BotLock { status: string; active_version: number | null; activation_epoch: string }
interface VersionLock { status: string; base_version: number | null; base_epoch: string | null; spec: SubBotSpec; promoted_at: Date | null;
  expired_at: Date | null; held_at: Date | null; reason: string | null; suite_digest: string | null }

/** Pure: the candidate can do more than the version in service (tools, MonitorBot tools, folder). */
export function widens(base: Pick<SubBotSpec, "tools" | "folder" | "moniTools">, next: Pick<SubBotSpec, "tools" | "folder" | "moniTools">): boolean {
  const all = (a: readonly string[], b: readonly string[]) => a.every(x => b.includes(x));
  return !all(list(next.tools?.allow), list(base.tools?.allow)) || !all(list(base.tools?.deny), list(next.tools?.deny))
    || !all(list(next.moniTools), list(base.moniTools)) || next.folder !== base.folder;
}

async function expireCandidates(tx: StoreTransaction, botId: string, keep: number | null, reason: string, only?: number): Promise<number[]> {
  const gone = (await tx.query<{ version: number }>(`UPDATE monitor_managed_bot_versions SET status='REJECTED',expired_at=clock_timestamp(),reason=$3
    WHERE managed_bot_id=$1 AND status IN ('CANDIDATE','CREATING') AND ($2::int IS NULL OR version<>$2) AND ($4::int IS NULL OR version=$4)
    RETURNING version`, [botId, keep, reason.slice(0, 500), only ?? null])).rows.map(r => r.version).sort((a, b) => a - b);
  if (gone.length) await appendAudit(tx, { action: "managed_bot.version.expired", objectType: "managed_bot", objectId: botId, outcome: "FAILED",
    details: { versions: gone, reason: reason.slice(0, 300) } });
  return gone;
}

/**
 * Switch a candidate in (design 7.5 step 5), in the caller's transaction: lock the logical Bot and the candidate, check
 * the candidate was made against the version and epoch in service now, that its frozen list passed in full and that it
 * can do no more than the version it replaces; then switch, retire the old one, count the epoch up (trigger), expire
 * every other candidate and audit, all in this transaction. Zero rows switched is never a success. Calling it again
 * for a version it already switched in answers "already" and changes nothing.
 */
export async function activate(tx: StoreTransaction, botId: string, v: number, opts: { allowWidening?: boolean } = {}): Promise<Activation> {
  const bot = (await tx.query<BotLock>(`SELECT status,active_version,activation_epoch FROM monitor_managed_bots WHERE id=$1 FOR UPDATE`, [botId])).rows[0];
  if (!bot) return { state: "expired", reason: "子 Bot 不存在" };
  const cand = (await tx.query<VersionLock>(`SELECT status,base_version,base_epoch,spec,promoted_at,expired_at,held_at,reason,suite_digest
    FROM monitor_managed_bot_versions WHERE managed_bot_id=$1 AND version=$2 FOR UPDATE`, [botId, v])).rows[0];
  if (!cand) return { state: "expired", reason: "配置版本不存在" };
  if (cand.status === "ACTIVE" || (cand.status === "RETIRED" && cand.promoted_at)) return { state: "already" };
  if (cand.status === "REJECTED" && cand.expired_at) return { state: "expired", reason: cand.reason ?? "已过期" };
  if (cand.status === "REJECTED" && cand.held_at) return { state: "held", reason: cand.reason ?? "缺测" };
  const expire = async (reason: string): Promise<Activation> => { await expireCandidates(tx, botId, null, reason, v); return { state: "expired", reason }; };
  if (!["TRIAL", "ACTIVE", "CREATING"].includes(bot.status)) return expire("子 Bot 已停用或回收");
  if (cand.status !== "CANDIDATE") return { state: "failed", reason: `这个版本现在是 ${cand.status}，不能启用` };
  if (cand.base_epoch === null) return expire("这个版本在 087 之前创建，没有启用依据：重新生成一版");
  if (Number(cand.base_epoch) !== Number(bot.activation_epoch) || cand.base_version !== bot.active_version)
    return expire(`它生成之后子 Bot 已换过版本（现在是 ${bot.active_version ? "v" + bot.active_version : "没有在用的版本"}）`);
  const verdict = await suiteVerdict(tx, botId, v);
  if (verdict.state === "fail") return { state: "failed", reason: verdict.reason };
  if (verdict.state === "pending") return { state: "pending" };
  if (verdict.state === "held") {
    // B2 policy 2: nothing will ever run the missing cases of this candidate, so it is rejected with them named; the
    // sweep reclaims its upstream Bot, the samples stay as they are, the version in service keeps serving.
    await tx.query(`UPDATE monitor_managed_bot_versions SET status='REJECTED',held_at=clock_timestamp(),reason=$3
      WHERE managed_bot_id=$1 AND version=$2 AND status='CANDIDATE'`, [botId, v, verdict.reason]);
    await appendAudit(tx, { action: "managed_bot.version.held", objectType: "managed_bot", objectId: botId, outcome: "FAILED",
      details: { version: v, reason: verdict.reason, missing: verdict.missing } });
    return { state: "held", reason: verdict.reason };
  }
  if (bot.active_version && !opts.allowWidening) {
    const base = (await tx.query<{ spec: SubBotSpec }>(`SELECT spec FROM monitor_managed_bot_versions WHERE managed_bot_id=$1 AND version=$2`, [botId, bot.active_version])).rows[0];
    // A version whose tools cannot be compared is treated as wider (never let in without the owner).
    if (!base?.spec?.tools || !cand.spec?.tools || widens(base.spec, cand.spec))
      return { state: "failed", reason: "新版本能做的比现在多（工具或目录），要主人确认" };
  }
  const moved = await tx.query(`UPDATE monitor_managed_bot_versions SET status='ACTIVE',promoted_at=clock_timestamp()
    WHERE managed_bot_id=$1 AND version=$2 AND status='CANDIDATE'`, [botId, v]);
  if (moved.rowCount !== 1) throw new Error("ACTIVATION_LOST");
  if (bot.active_version) await tx.query(`UPDATE monitor_managed_bot_versions SET status='RETIRED',retired_at=clock_timestamp()
    WHERE managed_bot_id=$1 AND version=$2 AND status='ACTIVE'`, [botId, bot.active_version]);
  const switched = (await tx.query<{ activation_epoch: string }>(`UPDATE monitor_managed_bots SET status='ACTIVE',active_version=$2,updated_at=clock_timestamp()
    WHERE id=$1 AND activation_epoch=$3 RETURNING activation_epoch`, [botId, v, bot.activation_epoch])).rows[0];
  if (!switched) throw new Error("ACTIVATION_LOST");
  const expired = await expireCandidates(tx, botId, v, `v${v} 已启用，它不再是基于在用版本的候选`);
  if (verdict.gaps.length) {
    // B2 policy 1: nothing was in service, so the historical cases it could not run did not stop it; they are written down.
    const note = `首版启用，缺测 ${verdict.gaps.length} 例历史样本（没有在用版本，不挡启用）：${listWords(verdict.gaps)}`;
    await tx.query(`UPDATE monitor_managed_bot_versions SET reason=left(coalesce(reason||'；','')||$3,500) WHERE managed_bot_id=$1 AND version=$2`, [botId, v, note]);
    await appendAudit(tx, { action: "managed_bot.version.gaps", objectType: "managed_bot", objectId: botId, outcome: "SUCCEEDED",
      details: { version: v, missing: verdict.gaps } });
  }
  await appendAudit(tx, { action: "managed_bot.version.promoted", objectType: "managed_bot", objectId: botId, outcome: "SUCCEEDED",
    details: { version: v, previous: bot.active_version, epoch: Number(switched.activation_epoch), suiteDigest: cand.suite_digest, expired,
      ...(verdict.gaps.length ? { gaps: verdict.gaps.length } : {}) } });
  return { state: "activated", previous: bot.active_version, epoch: Number(switched.activation_epoch), expired };
}

/**
 * Roll back (design 7.5 step 6): point new tasks at an earlier kept version. The epoch counts up like any switch, so
 * a candidate made before (even one based on the version rolled back to) can never come in later; all of them expire.
 */
export async function rollbackTo(
  tx: StoreTransaction,
  botId: string,
  to: number,
  opts: { allowWidening?: boolean } = {},
): Promise<{ from: number | null; to: number; epoch: number; expired: number[] }> {
  const bot = (await tx.query<BotLock>(`SELECT status,active_version,activation_epoch FROM monitor_managed_bots WHERE id=$1 FOR UPDATE`, [botId])).rows[0];
  const target = (await tx.query<{ status: string; spec: SubBotSpec }>(`SELECT status,spec FROM monitor_managed_bot_versions WHERE managed_bot_id=$1 AND version=$2 FOR UPDATE`, [botId, to])).rows[0];
  if (!bot || !target || !["RETIRED", "ACTIVE"].includes(target.status)) throw Object.assign(new Error("只能回退到仍保留的已验证版本。"), { statusCode: 409 });
  if (bot.active_version === to) return { from: to, to, epoch: Number(bot.activation_epoch), expired: [] };
  if (bot.active_version && !opts.allowWidening) {
    const current = (await tx.query<{ spec: SubBotSpec }>(`SELECT spec FROM monitor_managed_bot_versions WHERE managed_bot_id=$1 AND version=$2`, [botId, bot.active_version])).rows[0];
    // Never silently restore wider tools or folder permissions when rolling back.
    if (current?.spec && target.spec && widens(current.spec, target.spec))
      throw Object.assign(new Error("目标版本比当前版本权限更宽（工具或目录），不能直接回退，需主人确认。"), { statusCode: 409 });
  }
  await tx.query(`UPDATE monitor_managed_bot_versions SET status='RETIRED',retired_at=clock_timestamp() WHERE managed_bot_id=$1 AND version=$2 AND status='ACTIVE'`,
    [botId, bot.active_version]);
  await tx.query(`UPDATE monitor_managed_bot_versions SET status='ACTIVE',promoted_at=clock_timestamp(),retired_at=NULL WHERE managed_bot_id=$1 AND version=$2`, [botId, to]);
  const epoch = Number((await tx.query<{ activation_epoch: string }>(`UPDATE monitor_managed_bots SET active_version=$2,status='ACTIVE',updated_at=clock_timestamp()
    WHERE id=$1 RETURNING activation_epoch`, [botId, to])).rows[0]!.activation_epoch);
  const expired = await expireCandidates(tx, botId, to, `已回退到 v${to}，回退前生成的候选不再启用`);
  await appendAudit(tx, { action: "managed_bot.version.rollback", objectType: "managed_bot", objectId: botId, outcome: "SUCCEEDED",
    details: { from: bot.active_version, to, epoch, expired } });
  return { from: bot.active_version, to, epoch, expired };
}
