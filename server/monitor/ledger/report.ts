// PA-21 L2: what a sub-Bot says about one attempt, from a fenced block at the
// very end of its final reply:
//   ```moni-report
//   {"status":"blocked","why":"..."}
//   ```
// The block is data, never an instruction (plan v2 R1): it names no task (the
// report is bound to the sendId's attempt by the caller), and it never changes
// the verdict (R2). Anything wrong voids the whole block; nothing is half-read.
import { TASK_QUESTION_PREFIX, taskQuestionId } from "../../../web/monitor/src/chat-contract.ts";
import type { CheckResult } from "../managed-bots/acceptance.ts";
import type { StoreTransaction } from "../store/types.ts";

export const REPORT_INFO = "moni-report";
export const MAX_BLOCK_BYTES = 8 * 1024;
export const MAX_SUMMARY = 500;
export const MAX_WHY = 300;
export const MAX_OPTIONS = 12;
export const MAX_OPTION = 80;
export const MAX_ARTIFACTS = 16;

const BLOCK_ASK = "```moni-report\n{\"status\":\"question\",\"question\":\"问题\",\"options\":[\"选项\"]}\n```";
const BLOCK_STOP = "```moni-report\n{\"status\":\"blocked\",\"why\":\"原因\"}\n```";
/**
 * The rule the sub-Bot gets with each managed task (managedMessage), by engine
 * (review P0-1): kiro has no tool that asks and waits, so it always asks with
 * the block; other engines use their ask tool and keep the block as a fallback.
 * Kept short on purpose (prompts stay lean).
 */
export function reportRule(engine: string | null | undefined): string {
  return (engine === "kiro" ? "要我决定时，在回复最后单独写：\n" : "要我决定时，有提问工具就用它问；没有就在回复最后单独写：\n") +
    BLOCK_ASK + "\n做不下去时，最后写：\n" + BLOCK_STOP;
}

export interface ParsedReport {
  status: "done" | "blocked" | "question" | "none";
  source: "block" | "missing" | "invalid";
  /** blocked: why it cannot go on; question: the question. */
  why: string;
  /** Characters of why cut off (shown as "已截去 N 字"). */
  whyClipped: number;
  /** question only: the choices offered (at most 12). */
  options: string[];
  summary: string;
  /** Characters of summary cut off; the full text stays in the sub-session. */
  clipped: number;
  artifacts: Record<string, string>;
  notes: string[];
}

const none = (source: "missing" | "invalid", notes: string[] = []): ParsedReport =>
  ({ status: "none", source, why: "", whyClipped: 0, options: [], summary: "", clipped: 0, artifacts: {}, notes });
/** "…（已截去 N 字，原文见子会话）" after a clipped text. */
export const clippedNote = (n: number) => n > 0 ? `…（已截去 ${n} 字，原文见子会话）` : "";
// Control characters (except line breaks and tabs) are dropped: stored text cannot fake structure.
const clean = (s: string) => s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, "").trim();

interface Fence { info: string; body: string; end: number; closed: boolean }

/**
 * Top-level fenced code blocks, CommonMark style: a fence is 3+ backticks or
 * tildes indented at most 3 spaces; it closes on a line of the same character,
 * at least as long, with nothing after it. Anything inside a fence (a shorter
 * fence, a quoted moni-report) is that block's content, not a block.
 */
export function fences(text: string): Fence[] {
  const lines = text.split("\n");
  const out: Fence[] = [];
  let offset = 0;
  let open: { char: string; len: number; info: string; start: number; body: string[] } | undefined;
  for (const line of lines) {
    const lineEnd = offset + line.length;
    if (!open) {
      const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      // A backtick fence's info string may not contain a backtick.
      if (m && !(m[1]![0] === "`" && m[2]!.includes("`"))) open = { char: m[1]![0]!, len: m[1]!.length, info: m[2]!.trim(), start: offset, body: [] };
    } else {
      const m = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (m && m[1]![0] === open.char && m[1]!.length >= open.len) {
        out.push({ info: open.info, body: open.body.join("\n"), end: lineEnd, closed: true });
        open = undefined;
      } else open.body.push(line);
    }
    offset = lineEnd + 1;
  }
  if (open) out.push({ info: open.info, body: open.body.join("\n"), end: text.length, closed: false });
  return out;
}

const SAFE_PATH = /^(?!\/)(?![A-Za-z]:)(?!~)[^\u0000-\u001f\\]{1,512}$/;
const safePath = (v: string) => SAFE_PATH.test(v) && !v.split("/").some(p => p === "..");

/** Parse the final reply's raw text (never the checkedAnswer-edited text). Pure: no I/O, never throws. */
export function parseReport(raw: string | null | undefined): ParsedReport {
  try {
    if (typeof raw !== "string" || !raw.includes(REPORT_INFO)) return none("missing");
    const text = raw.replace(/\r\n?/g, "\n");
    const all = fences(text);
    const reports = all.filter(f => f.info === REPORT_INFO);
    const last = all.at(-1);
    const trailing = !!last && !text.slice(last.end).trim();
    // Only inside another block (a longer fence quoting one): that inner block is content, not a report.
    if (!reports.length) return all.some(f => new RegExp("^ {0,3}(`{3,}|~{3,})" + REPORT_INFO + "\\s*$", "m").test(f.body))
      ? none("invalid", ["invalid:nested"]) : none("missing");
    if (!last || last.info !== REPORT_INFO || !trailing) return none("invalid", ["invalid:not_trailing"]);
    if (!last.closed) return none("invalid", ["invalid:unclosed"]);
    const notes = reports.length > 1 ? [`multiple:${reports.length}`] : [];
    if (Buffer.byteLength(last.body) > MAX_BLOCK_BYTES) return none("invalid", [...notes, "invalid:oversize"]);
    let value: unknown;
    try { value = JSON.parse(last.body); } catch { return none("invalid", [...notes, "invalid:schema"]); }
    if (!value || typeof value !== "object" || Array.isArray(value)) return none("invalid", [...notes, "invalid:schema"]);
    const v = value as Record<string, unknown>;
    const keys = Object.keys(v);
    const asking = v.status === "question";
    if (keys.some(k => !["status", "why", "summary", "artifacts", ...(asking ? ["question", "options"] : [])].includes(k))
      || (v.status !== "done" && v.status !== "blocked" && !asking)
      || (v.why !== undefined && typeof v.why !== "string")
      || (v.question !== undefined && typeof v.question !== "string")
      || (v.summary !== undefined && typeof v.summary !== "string")
      || (v.options !== undefined && (!Array.isArray(v.options) || v.options.length > MAX_OPTIONS || v.options.some(o => typeof o !== "string")))
      || (v.artifacts !== undefined && (!v.artifacts || typeof v.artifacts !== "object" || Array.isArray(v.artifacts))))
      return none("invalid", [...notes, "invalid:schema"]);
    const why = clean(String((asking ? v.question ?? v.why : v.why) ?? ""));
    // A question with nothing to ask is no question.
    if (asking && !why) return none("invalid", [...notes, "invalid:schema"]);
    const options = asking ? [...new Set((v.options as string[] | undefined ?? []).map(o => [...clean(o)].slice(0, MAX_OPTION).join("")).filter(Boolean))] : [];
    const summaryFull = clean(String(v.summary ?? ""));
    const summary = [...summaryFull].slice(0, MAX_SUMMARY).join("");
    const artifacts: Record<string, string> = {};
    const rejected: string[] = [];
    for (const [k, value] of Object.entries((v.artifacts ?? {}) as Record<string, unknown>)) {
      const key = clean(k);
      if (Object.keys(artifacts).length < MAX_ARTIFACTS && key && key.length <= 64 && typeof value === "string" && safePath(value.trim()))
        artifacts[key] = value.trim();
      else rejected.push(key.slice(0, 64));
    }
    if (rejected.length) notes.push(`artifacts_rejected:${rejected.slice(0, 8).join(",")}`.slice(0, 200));
    const whyClipped = Math.max(0, [...why].length - MAX_WHY);
    return { status: v.status as ParsedReport["status"], source: "block", why: [...why].slice(0, MAX_WHY).join(""), whyClipped, options, summary,
      clipped: [...summaryFull].length - [...summary].length, artifacts, notes };
  } catch {
    return none("invalid", ["invalid:parser"]);
  }
}

/**
 * Store the report of one attempt, first one wins. The caller writes it in the
 * transaction whose write-back succeeded (R10), keyed by the attempt the
 * sendId was made for, so a late reply never lands on a newer attempt.
 */
export async function recordReport(tx: StoreTransaction, key: { taskId: string; revision: number; attempt: number }, report: ParsedReport) {
  await tx.query(`INSERT INTO monitor_task_reports (organization_id,project_id,user_id,task_id,task_revision,attempt,status,source,why,why_clipped,options,summary,clipped,artifacts,notes)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13,$14::jsonb,$15::text[]) ON CONFLICT (task_id,task_revision,attempt) DO NOTHING`,
    [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId, key.taskId, key.revision, key.attempt, report.status, report.source,
      report.why, report.whyClipped, JSON.stringify(report.options), report.summary, report.clipped, JSON.stringify(report.artifacts),
      report.notes.map(n => n.slice(0, 200)).slice(0, 8)]);
}

/** PA-21 P0-1: the owner card for a sub-Bot's question block, answered locally and continued in the same thread. */
export const ASK_CARD = TASK_QUESTION_PREFIX;
export const askCardId = (key: { taskId: string; revision: number; attempt: number }) => taskQuestionId(key.taskId, key.revision, key.attempt);

/** A missing grant or exhausted budget cannot be fixed by rewriting a file.
 * Require both a blocked report and an independent receipt for this attempt.
 * A later successful read supersedes a denial. Never classify the model's prose. */
// Shared by the live decision and the retrospective for pre-review attempts.
// $1..$3 scope all sources. The caller binds a single row called subject.
const scope = "organization_id=$1 AND project_id=$2 AND user_id=$3";
const attempt = scope+" AND task_id=subject.task_id AND task_revision=subject.task_revision AND attempt=subject.attempt";
export const verifiedBlockerSql = `WITH calls AS (
      SELECT tool,outcome,error_code,at FROM monitor_tool_calls WHERE ${attempt}
    )
    SELECT CASE
      WHEN EXISTS (SELECT 1 FROM calls denied WHERE denied.error_code='TOKEN_BUDGET_EXCEEDED'
        AND NOT EXISTS (SELECT 1 FROM calls ok WHERE ok.tool=denied.tool AND ok.outcome='OK' AND ok.at>denied.at))
        THEN 'budget'
      WHEN NOT EXISTS (SELECT 1 FROM calls WHERE tool='data_query' AND outcome='OK') AND (
        EXISTS (SELECT 1 FROM calls WHERE tool='data_query' AND error_code='PERMISSION_DENIED')
        OR EXISTS (SELECT 1 FROM audit_log WHERE ${scope} AND action='task.query.denied' AND object_type='task'
           AND object_id=subject.task_id::text AND outcome='DENIED'
           AND details @> jsonb_build_object('revision',subject.task_revision,'attempt',subject.attempt))
      ) THEN 'query' END AS reason
    FROM monitor_task_reports WHERE ${attempt} AND status='blocked'`;

export async function verifiedBlocker(tx: StoreTransaction, key: { taskId: string; revision: number; attempt: number }) {
  const result = await tx.query<{reason:"budget"|"query"|null}>(`
    SELECT reason FROM (SELECT $4::uuid AS task_id, $5::int AS task_revision, $6::int AS attempt) subject
    CROSS JOIN LATERAL (${verifiedBlockerSql}) blocker`,
    [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId, key.taskId, key.revision, key.attempt]);
  return result.rows[0]?.reason ?? undefined;
}

/** Keep the current reason. Stop a retry loop only with consecutive, independently verified file evidence. */
export async function blockedRoute(tx: StoreTransaction, key: { taskId: string; revision: number; attempt: number }, failed: CheckResult[]) {
  const [current, previous] = (await tx.query<{ attempt: number; why: string; why_clipped: number; checks: CheckResult[] }>(`
    SELECT r.attempt,r.why,r.why_clipped,a.checks
    FROM monitor_task_reports r JOIN monitor_task_acceptance_results a
      USING (organization_id,project_id,user_id,task_id,task_revision,attempt)
    WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND task_id=$4 AND task_revision=$5
      AND r.status='blocked' AND a.verdict='FAILED' AND r.attempt BETWEEN $6::integer-1 AND $6::integer
    ORDER BY r.attempt DESC`, [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId, key.taskId, key.revision, key.attempt])).rows;
  if (current?.attempt !== key.attempt) return;
  const prior = previous?.checks.filter(c => !c.ok) ?? [];
  const unchanged = failed.length > 0 && failed.length === prior.length && failed.every((c, i) =>
    c.path && c.sha256 && c.name === prior[i]?.name && c.path === prior[i]?.path && c.sha256 === prior[i]?.sha256);
  return { why: current.why + clippedNote(current.why_clipped), unchanged };
}
