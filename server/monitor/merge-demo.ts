import { createHash } from "node:crypto";
import type { StoreTransaction } from "./store/types.ts";
import { appendAudit } from "./store/repositories.ts";
import { storeAttachment } from "./conversation-files.ts";
import { mergeLocalTables, verifyLocalTables, type LocalTableFile, type LocalTableRule } from "./local-tables.ts";
import { SECRET } from "../routes/monitor/shared.ts";
import { isBlockedByConstraint } from "./owner-constraints.ts";
import { isOff } from "./tool-prefs.ts";
import type { DemoDecision, MergeDemo } from "../../web/monitor/src/merge-demo-contract.ts";

const scope = "organization_id=$1 AND project_id=$2 AND user_id=$3 AND chat_id=$4";
const member = (tx: StoreTransaction) => [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId];
const owner = (tx: StoreTransaction, chat: string) => [...member(tx), chat];
const hash = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
function fail(statusCode: number, message: string): never {
  throw Object.assign(new Error(message), { statusCode });
}
function stale(): never {
  return fail(409, "合表规则或授权已经变化，请核对当前状态后再操作。");
}
type Trial = NonNullable<MergeDemo["trial"]> & { digest: string; access: string | null };
type DemoRow = {
  session_id: string;
  revision: number;
  state: "off" | "observing" | "draft" | "unsafe";
  observe_until: Date | null;
  now: Date;
  evidence_ids: string[] | null;
  options: LocalTableRule | null;
  trial: Trial | null;
  result_id: string | null;
};
type Source = {
  id: string;
  at: Date;
  case_id: string;
  revision: number;
  rows: number;
  options: LocalTableRule;
  sources: string[];
};
// Column labels are the only strings eligible for learning. Exclude free text,
// identifiers with embedded numbers, contact information and credential-like labels.
function safe(rule: LocalTableRule) {
  return (
    !rule.earliest && rule.groupBy !== rule.latestBy &&
    [rule.groupBy, rule.latestBy].every(
      (k) =>
        typeof k === "string" &&
        k.trim() === k &&
        /^[\p{L}\p{M} _（）()-]{1,40}$/u.test(k) &&
        !SECRET.test(k) &&
        !/(?:密码|口令|密钥|令牌|password|passwd|token|secret|api[ _-]?key)/i.test(k),
    ) &&
    typeof rule.sourceFirst === "boolean"
  );
}
async function record(tx: StoreTransaction, chat: string, action: string, details: Record<string, unknown>) {
  await appendAudit(tx, {
    action: "merge.demo." + action,
    objectType: "merge_demo",
    objectId: chat,
    outcome: "SUCCEEDED",
    details,
  });
}

// Called in the delivery transaction, including while the browser is closed. No reads
// of the user's words, file names, file contents, input events, or other applications.
export async function observeMerge(tx: StoreTransaction, chat: string, caseId: string, rule: LocalTableRule) {
  const options = safe(rule) ? { groupBy: rule.groupBy, latestBy: rule.latestBy, sourceFirst: rule.sourceFirst } : null;
  const result = await tx.query(
    `UPDATE monitor_merge_demo d
    SET state=CASE WHEN $6::jsonb IS NULL THEN 'unsafe' ELSE 'draft' END,
        revision=d.revision+1, options=$6, evidence_ids=CASE WHEN $6 IS NOT NULL THEN ARRAY[e.id] END,
        started_at=NULL, observe_until=NULL
    FROM monitor_chat_turns t JOIN monitor_local_events e
      ON (e.organization_id,e.project_id,e.user_id,e.case_id)=(t.organization_id,t.project_id,t.user_id,t.id)
    WHERE d.organization_id=$1 AND d.project_id=$2 AND d.user_id=$3 AND d.chat_id=$4 AND d.state='observing'
      AND (t.organization_id,t.project_id,t.user_id,t.chat_id)=(d.organization_id,d.project_id,d.user_id,d.chat_id)
      AND t.id=$5 AND t.created_at>=d.started_at AND t.forgotten_at IS NULL AND d.observe_until>clock_timestamp()
      AND e.revision=1 AND e.turn_id IS NOT NULL AND e.file_id IS NOT NULL AND e.evidence->'plan'->>'method'='merge'
    RETURNING d.revision`,
    [...owner(tx, chat), caseId, options],
  );
  if (result.rowCount)
    await record(tx, chat, options ? "captured" : "discarded", { revision: result.rows[0]!.revision });
}
async function current(tx: StoreTransaction, chat: string, lock = false) {
  return (
    await tx.query<DemoRow>(
      `SELECT *,clock_timestamp() AS now FROM monitor_merge_demo WHERE ${scope}${lock ? " FOR UPDATE" : ""}`,
      owner(tx, chat),
    )
  ).rows[0];
}

// Use only the most recent accepted revision of each independent case. Same inputs,
// corrections and retries are not separate examples. Forgotten or replaced evidence expires.
async function sources(tx: StoreTransaction, chat: string, ids: string[] | null) {
  return (
    await tx.query<Source>(
      `SELECT e.id,e.at,e.case_id,e.revision,
    (e.evidence->'receipt'->>'inputRows')::int AS rows,e.evidence->'plan'->'options' AS options,e.evidence->'sources' AS sources
    FROM monitor_local_cases c JOIN monitor_local_events e
      ON (c.organization_id,c.project_id,c.user_id,c.id,c.revision)=(e.organization_id,e.project_id,e.user_id,e.case_id,e.revision)
    JOIN monitor_chat_turns t ON t.id=c.id AND t.chat_id=c.chat_id
    JOIN monitor_chat_turns u ON u.id=e.turn_id AND u.chat_id=c.chat_id
    WHERE c.organization_id=$1 AND c.project_id=$2 AND c.user_id=$3 AND c.chat_id=$4
      AND t.forgotten_at IS NULL AND u.forgotten_at IS NULL AND e.file_id IS NOT NULL
      AND e.evidence->'plan'->>'method'='merge' AND e.evidence->'plan'=c.plan
      AND (CASE WHEN $5::uuid[] IS NULL THEN e.at>clock_timestamp()-interval '30 days' ELSE e.id=ANY($5) END)
    ORDER BY e.at DESC, e.id LIMIT 2`,
      [...owner(tx, chat), ids],
    )
  ).rows;
}
function repeated(pair: Source[]) {
  const [a, b] = pair;
  return (
    a &&
    b &&
    a.case_id !== b.case_id &&
    safe(a.options) && safe(b.options) &&
    a.options.groupBy === b.options.groupBy &&
    a.options.latestBy === b.options.latestBy &&
    a.options.sourceFirst === b.options.sourceFirst &&
    !a.sources.some((d) => b.sources.includes(d))
  );
}
export async function mergeDemo(tx: StoreTransaction, chat: string): Promise<MergeDemo> {
  if (
    !(
      await tx.query(
        `SELECT 1 FROM monitor_chats WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND id=$4 AND kind='main'`,
        owner(tx, chat),
      )
    ).rowCount
  )
    fail(404, "找不到本机主对话。");
  const d = await current(tx, chat);
  const base = d ? { revision: d.revision, session: d.session_id } : { revision: 0 };
  if (d?.state === "observing")
    return {
      ...base,
      state: d.observe_until! > d.now ? "observing" : "expired",
      until: d.observe_until!.toISOString(),
    };
  if (d && d.state !== "draft") return { ...base, state: d.state };
  const rows = await sources(tx, chat, d?.evidence_ids ?? null);
  if (!d && (!repeated(rows) || (await isBlockedByConstraint(tx,tx.scope,{kind:"no_suggest",topic:"merge_demo",localCaseId:rows[0]!.case_id})).blocked)) return { ...base, state: "off" };
  const file = d?.result_id ? { file: { id: "a-" + d.result_id, name: "合并表.csv" } } : {};
  if (d && d.evidence_ids!.length !== rows.length) return { ...base, ...file, state: "stale" };
  const trial = d?.trial;
  return {
    ...base,
    ...file,
    state: d ? "draft" : "suggestion",
    options: d?.options ?? rows[0]!.options,
    evidence: rows.map((r) => ({
      id: r.id,
      at: r.at.toISOString(),
      rows: r.rows,
      caseId: r.case_id,
      version: r.revision,
    })),
    ...(trial && Date.parse(trial.until) > d!.now.getTime()
      ? {
          trial: {
            until: trial.until,
            inputRows: trial.inputRows,
            keptRows: trial.keptRows,
            droppedRows: trial.droppedRows,
            reviewRows: trial.reviewRows,
            reviewGroups: trial.reviewGroups,
          },
        }
      : {}),
  };
}
function decodeFiles(input: DemoDecision["files"]) {
  if (!input || input.length < 2 || input.length > 8) fail(400, "请选择 2 至 8 份新表。");
  let size = 0;
  return input.map(({ name, data }) => {
    const bytes = Buffer.from(data, "base64");
    size += bytes.length;
    if (!bytes.length || size > 8 * 1024 * 1024 || bytes.toString("base64") !== data || SECRET.test(name))
      fail(400, "请检查文件名和内容，选择非空表格，合计不超过 8 MB。");
    return { name, bytes };
  });
}
async function verify(files: LocalTableFile[], rule: LocalTableRule) {
  try {
    const result = await mergeLocalTables(files, rule);
    const checked = await verifyLocalTables(files, rule, result.bytes);
    const digest = hash(
      JSON.stringify([
        rule.groupBy,
        rule.latestBy,
        rule.sourceFirst,
        files.map((f) => [f.name, hash(f.bytes)]),
        checked.sha256,
      ]),
    );
    return { result, checked, digest };
  } catch (e) {
    fail(
      400,
      e instanceof Error && e.message.length < 180 && !("code" in e)
        ? e.message
        : "无法完整核对表格。请检查各表的列名和格式后重新试跑。",
    );
  }
}
async function accessVersion(tx: StoreTransaction) {
  if (await isOff(tx, "code_write")) fail(403, "写文件工具已关闭，未保存新文件。");
  return (
    (
      await tx.query<{ id: string }>(
        `SELECT id FROM monitor_setting_changes WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND object_type='tool' AND object_key='code_write' ORDER BY created_at DESC,id LIMIT 1`,
        member(tx),
      )
    ).rows[0]?.id ?? null
  );
}

export async function decideMergeDemo(tx: StoreTransaction, chat: string, b: DemoDecision): Promise<MergeDemo> {
  const view = await mergeDemo(tx, chat);
  const { action, revision } = b;
  const args = owner(tx, chat);
  let examples: MergeDemo["examples"];
  if (
    (b.options !== undefined) !== (action === "try") ||
    (b.files !== undefined) !== ["try", "confirm"].includes(action) ||
    (b.evidence !== undefined) !== (action === "adopt")
  )
    fail(400, "请按当前步骤操作，未记录或保存任何文件。");
  if (view.session !== b.session || (view.revision !== revision && action !== "stop")) stale();
  if (action === "stop" && view.state === "off") return view;
  if (!view.session) {
    if (!["observe", "stop", "adopt"].includes(action)) stale();
    await tx.query(
      `INSERT INTO monitor_merge_demo (organization_id,project_id,user_id,chat_id)
      VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
      args,
    );
  }
  const lock = async () => {
    const d = await current(tx, chat, true);
    if (!d || d.revision !== revision || (view.session && view.session !== d.session_id)) stale();
    return d;
  };
  if (action === "stop") {
    // A stop racing with capture, trial or publication wins for that same
    // session, but a stale tab can never cancel a later authorization.
    const result = await tx.query(
      `UPDATE monitor_merge_demo SET state='off',revision=revision+1,started_at=NULL,
      observe_until=NULL,evidence_ids=NULL,options=NULL,trial=NULL,result_id=NULL
      WHERE ${scope} AND (session_id=$5::uuid OR ($5 IS NULL AND revision=0)) RETURNING revision`,
      [...args, b.session ?? null],
    );
    if (!result.rowCount) stale();
  } else if (action === "observe") {
    if (!["off", "expired", "unsafe", "stale", "suggestion"].includes(view.state)) stale();
    await lock();
    await tx.query(
      `UPDATE monitor_merge_demo SET state='observing',session_id=gen_random_uuid(),revision=revision+1,
      started_at=clock_timestamp(),observe_until=clock_timestamp()+interval '30 minutes',evidence_ids=NULL,options=NULL,trial=NULL,result_id=NULL WHERE ${scope}`,
      args,
    );
  } else if (action === "adopt") {
    if (view.state !== "suggestion" || JSON.stringify(view.evidence?.map((e) => e.id)) !== JSON.stringify(b.evidence))
      stale();
    await lock();
    await tx.query(
      `UPDATE monitor_merge_demo SET state='draft',revision=revision+1,evidence_ids=$5,options=$6 WHERE ${scope}`,
      [...args, b.evidence, view.options],
    );
  } else {
    if (view.state !== "draft") stale();
    if (action === "edit") {
      await lock();
      await tx.query(`UPDATE monitor_merge_demo SET trial=NULL,revision=revision+1 WHERE ${scope}`, args);
    } else if (action === "try" || action === "confirm") {
      const rule = action === "try" ? b.options : view.options;
      if (!rule || !safe(rule)) fail(400, "请使用两个不同的简短列名，不要填写敏感信息。");
      if (action === "confirm" && !view.trial) fail(409, "试跑已失效，请重新选择文件试跑。");
      if (action === "try" && view.trial) fail(409, "请先取消当前试跑，再更改文件或规则。");
      const files = decodeFiles(b.files);
      await accessVersion(tx);
      // No source files or output bytes are persisted by a trial. Compute before
      // taking the row lock so that a concurrent stop can invalidate this request.
      const { result, checked, digest } = await verify(files, rule);
      const d = await lock();
      const proof = await sources(tx, chat, d.evidence_ids);
      if (proof.length !== d.evidence_ids!.length) stale();
      if (files.some((f) => proof.some((p) => p.sources.includes(hash(f.bytes)))))
        fail(400, "新表里仍有示范或建议时的原表。请换一组新表试跑。");
      const access = await accessVersion(tx);
      if (action === "try") {
        // The local verifier supplies at most one witness for each outcome.
        // Only file indexes and row numbers are returned, never cell contents.
        examples = [];
        for (const row of checked.evidence) {
          if (!examples.some((e) => e.decision === row.decision)) examples.push(row);
          if (examples.length === 3) break;
        }
        const trial: Trial = {
          ...checked.counts,
          digest,
          access,
          until: new Date(d.now.getTime() + 10 * 60_000).toISOString(),
        };
        await tx.query(`UPDATE monitor_merge_demo SET revision=revision+1,options=$5,trial=$6 WHERE ${scope}`, [
          ...args,
          rule,
          trial,
        ]);
      } else {
        if (
          !d.trial ||
          d.trial.digest !== digest ||
          d.trial.access !== access ||
          Date.parse(d.trial.until) <= d.now.getTime()
        )
          fail(409, "文件、权限或有效期已变化，未生成文件。请重新试跑。");
        const file = await storeAttachment(tx, chat, "merge-demo:" + d.session_id + ":" + revision, {
          name: result.name,
          mime: result.mime,
          data: result.bytes.toString("base64"),
        });
        if (
          !(
            await tx.query(`SELECT 1 FROM monitor_chat_files WHERE ${scope} AND id=$5 AND content=$6`, [
              ...args,
              file,
              result.bytes,
            ])
          ).rowCount
        )
          fail(409, "保存的副本与核验结果不一致，未发布。");
        await tx.query(
          `INSERT INTO monitor_merge_results(organization_id,project_id,user_id,file_id,session_id,revision,output_digest)
          VALUES($1,$2,$3,$4,$5,$6,$7)`,
          [...member(tx), file, d.session_id, revision, checked.sha256],
        );
        await tx.query(`UPDATE monitor_merge_demo SET revision=revision+1,result_id=$5,trial=NULL WHERE ${scope}`, [
          ...args,
          file,
        ]);
        await record(tx, chat, "verified", { revision, output: checked.sha256, file, counts: checked.counts });
      }
    } else stale();
  }
  const next = await mergeDemo(tx, chat);
  await record(tx, chat, action, { revision: next.revision, session: next.session });
  return examples ? { ...next, examples } : next;
}
