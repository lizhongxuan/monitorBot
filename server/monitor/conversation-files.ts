import { createHash } from "node:crypto";
import { basename } from "node:path";
import type { StoreTransaction } from "./store/types.ts";
import type { ChatAttachment } from "../../web/monitor/src/chat-contract.ts";
import type { FileChange, FileVersion } from "../../web/monitor/src/file-contract.ts";
import { checkedPaths, deliveryFile, readDelivery, readResultBytes, type FileCheck } from "./task-files.ts";
import { deliveryKinds } from "./verified-files-sql.ts";
import { acceptedDir } from "./managed-bots/acceptance.ts";
import { taskWorkspace } from "./authorization.ts";
import { realpath } from "node:fs/promises";

const owner = (tx: StoreTransaction) => [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId];
const scope = "organization_id=$1 AND project_id=$2 AND user_id=$3";
const hash = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
function fail(statusCode: number, message: string): never {
  throw Object.assign(new Error(message), { statusCode });
}
export async function storeAttachment(tx: StoreTransaction, chat: string | null, key: string, file: ChatAttachment) {
  const bytes = Buffer.from(file.data, "base64");
  if (
    !file.name.trim() ||
    /[\x00-\x1f/\\]/.test(file.name) ||
    !bytes.length ||
    bytes.length > 8 * 1024 * 1024 ||
    bytes.toString("base64") !== file.data
  )
    fail(400, "请选择非空且不超过 8 MB 的文件。");
  if (chat && !(await tx.query(`SELECT 1 FROM monitor_chats WHERE ${scope} AND id=$4`, [...owner(tx), chat])).rowCount)
    fail(404, "找不到对话。");
  // Reattaching an explicitly saved copy must match its actual bytes. Never trust the client id alone.
  if (file.savedId) {
    const old = await tx.query(
      `SELECT 1 FROM monitor_chat_files f WHERE ${scope} AND id=$4 AND filename=$5 AND content=$6 AND mime=$8
      AND (chat_id=$7 OR (chat_id IS NULL AND EXISTS(SELECT 1 FROM monitor_chats WHERE ${scope} AND id=$7 AND kind='main')))`,
      [...owner(tx), file.savedId, file.name, bytes, chat, file.mime]
    );
    if (!old.rowCount) fail(409, "本机副本已变化，请重新打开。");
    return file.savedId;
  }
  const res = await tx.query<{ id: string }>(
    `INSERT INTO monitor_chat_files AS f
    (organization_id,project_id,user_id,chat_id,request_id,filename,mime,content)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
    ON CONFLICT (organization_id,project_id,user_id,request_id) DO UPDATE SET request_id=f.request_id
      WHERE f.filename=EXCLUDED.filename AND f.mime=EXCLUDED.mime AND f.content=EXCLUDED.content AND f.chat_id IS NOT DISTINCT FROM EXCLUDED.chat_id
    RETURNING id`,
    [...owner(tx), chat, key, file.name, file.mime, bytes]
  );
  return res.rows[0]?.id ?? fail(409, "这次添加的内容已变化，请重新选择。");
}

type VersionRow = {
  id: string;
  gid: string;
  filename: string;
  title: string | null;
  task: string | null;
  version: number | null;
  based_on: number | null;
  at: Date;
  delivery: string | null;
  idx: number;
  state: FileVersion["state"];
  message: string | null;
  size: number | null;
  alias: string;
  starred: boolean;
  archived: boolean;
  revision: number;
  count: number;
  path: string | null;
  attempt: number;
  workspace: string;
  workspace_id: string | null;
  digest: string | null;
  checks: FileCheck[] | null;
};
export function describeFile(r: VersionRow): FileVersion {
  return {
    id: r.id,
    groupId: r.gid,
    name: basename(r.filename),
    source: r.task || r.delivery || r.digest ? "delivery" : "mine",
    at: r.at.toISOString(),
    ...(r.size != null ? { size: r.size } : {}),
    ...(r.title ? { task: r.title } : {}),
    ...(r.task ? { taskId: r.task } : {}),
    ...(r.version ? { version: r.version } : {}),
    ...(r.based_on ? { basedOn: r.based_on } : {}),
    ...(r.message ? { messageId: r.message } : {}),
    ...(r.delivery && r.state === "ready" ? { delivery: { deliveryId: r.delivery, index: r.idx } } : {}),
    state: r.state,
    count: r.count,
    alias: r.alias,
    starred: r.starred,
    archived: r.archived,
    revision: r.revision,
  };
}

// Only verified paths of the recorded attempt. Never turn a path in Markdown or a tool log into a grant.
// A reminder without a chat delivery can expose its verified copy, never an arbitrary workspace file.
const catalog = `WITH ctx AS (
  SELECT id, kind='main' AS main FROM monitor_chats WHERE ${scope} AND
    (CASE WHEN $4::uuid IS NULL THEN kind='main' ELSE id=$4 END)
  UNION ALL SELECT NULL::uuid,true WHERE $4 IS NULL AND NOT EXISTS (SELECT FROM monitor_chats WHERE ${scope} AND kind='main')
), files AS (
  SELECT 'a-'||f.id AS id,CASE WHEN e.id IS NULL THEN 'a-'||f.id ELSE
    'g-'||encode(sha256(convert_to('local/'||e.case_id,'UTF8')),'hex') END AS gid,
    f.filename,NULL::text AS title,NULL::uuid AS task,e.revision AS version,NULL::integer AS based_on,
    coalesce(e.at,m.created_at,f.created_at) AS at,e.id AS delivery,0 AS idx,'ready' AS state,
    coalesce(e.turn_id::text||'-reply',e.id::text,m.id::text,c.id::text) AS message,octet_length(f.content) AS size,
    NULL::text AS path,NULL::int AS attempt,NULL::text AS workspace,NULL::uuid AS workspace_id,coalesce(e.evidence->>'output',d.output_digest,partial.digest) AS digest,NULL::jsonb AS checks
  FROM monitor_chat_files f JOIN ctx ON f.chat_id=ctx.id OR (f.chat_id IS NULL AND ctx.main)
  LEFT JOIN monitor_local_events e ON (e.organization_id,e.project_id,e.user_id,e.file_id)=(f.organization_id,f.project_id,f.user_id,f.id)
  LEFT JOIN LATERAL (
    SELECT p.evidence->>'output' AS digest FROM monitor_local_events p
    WHERE f.request_id LIKE 'local-partial:%' AND p.kind='partial_ready'
      AND (p.organization_id,p.project_id,p.user_id)=(f.organization_id,f.project_id,f.user_id)
      AND p.evidence->>'draft'=f.id::text ORDER BY p.at DESC LIMIT 1
  ) partial ON true
  LEFT JOIN monitor_merge_results d ON (d.organization_id,d.project_id,d.user_id,d.file_id)=(f.organization_id,f.project_id,f.user_id,f.id)
  LEFT JOIN monitor_local_cases c ON (c.organization_id,c.project_id,c.user_id,c.chat_id)=(f.organization_id,f.project_id,f.user_id,f.chat_id)
    AND f.id=ANY(c.inputs)
  LEFT JOIN LATERAL (SELECT id,created_at FROM monitor_chat_turns WHERE ${scope} AND attached_file_id=f.id AND chat_id=ctx.id
    ORDER BY created_at DESC LIMIT 1) m ON true
  WHERE f.organization_id=$1 AND f.project_id=$2 AND f.user_id=$3 AND f.request_id NOT LIKE 'local-basis:%'
  UNION ALL
  SELECT 'l-'||m.id,'l-'||m.id,m.native_run->>'filename',NULL,NULL,NULL,NULL,m.created_at,NULL,0,'missing',m.id::text,NULL,
    NULL,NULL,NULL,NULL,NULL,NULL FROM monitor_chat_turns m JOIN ctx ON m.chat_id=ctx.id
  WHERE m.organization_id=$1 AND m.project_id=$2 AND m.user_id=$3 AND m.attached_file_id IS NULL AND m.native_run->>'filename' IS NOT NULL
  UNION ALL
  SELECT 'v-'||v.task_id||'-'||v.revision||'-'||ar.attempt||'-'||p.idx||'-'||coalesce(s.choice,CASE WHEN s.changed THEN 'ask' ELSE 'done' END),
    'g-'||encode(sha256(convert_to(v.task_id::text||'/'||p.path,'UTF8')),'hex'),regexp_replace(p.path,'^.*/',''),
    coalesce(v.result_title,t.title),v.task_id,v.revision,
    (SELECT (i->>'revision')::int FROM jsonb_array_elements(v.file_inputs) i
      WHERE i->>'edit'='true' AND i->>'path'=p.path AND i->>'revision' ~ '^[0-9]{1,9}$' LIMIT 1),
    coalesce(v.result_at,s.checked_at),
    v.result_id,p.idx,CASE WHEN s.changed THEN coalesce(s.choice,'decide') WHEN v.result_id IS NULL THEN 'passed' ELSE 'ready' END,
    CASE WHEN v.result_chat_id=ctx.id OR (v.reply_chat_id IS NULL AND t.parent_chat_id=ctx.id) THEN v.result_id::text END,NULL,
    p.path,ar.attempt,ac.workspace_path,v.workspace_id,
    (SELECT a->>'sha256' FROM jsonb_array_elements(ar.checks) a WHERE a->>'path'=p.path AND a->>'ok'='true' LIMIT 1),ac.checks
  FROM monitor_task_revisions v JOIN monitor_tasks t ON t.organization_id=$1 AND t.project_id=$2 AND t.user_id=$3 AND t.id=v.task_id
  LEFT JOIN LATERAL (SELECT changed,choice,checked_at,attempt FROM monitor_delivery_snapshots
    WHERE ${scope} AND task_id=v.task_id AND revision=v.revision ORDER BY changed DESC,checked_at LIMIT 1) s ON true
  JOIN ctx ON v.result_chat_id=ctx.id OR (v.reply_chat_id IS NULL AND t.parent_chat_id=ctx.id)
    OR (ctx.main AND s.checked_at IS NOT NULL AND v.reply_chat_id IS NULL AND t.parent_chat_id IS NULL)
  JOIN monitor_task_acceptance_criteria ac ON ac.organization_id=$1 AND ac.project_id=$2 AND ac.user_id=$3 AND ac.task_id=v.task_id AND ac.task_revision=v.revision
  JOIN monitor_task_acceptance_results ar ON ar.organization_id=$1 AND ar.project_id=$2 AND ar.user_id=$3 AND ar.task_id=v.task_id
    AND ar.task_revision=v.revision AND ar.attempt=coalesce(v.result_attempt,s.attempt) AND ar.verdict='PASSED'
  CROSS JOIN LATERAL (SELECT c->>'path' AS path,(row_number() OVER (ORDER BY min(n))-1)::int AS idx
    FROM jsonb_array_elements(ac.checks) WITH ORDINALITY x(c,n) WHERE c->>'kind' IN
      (${deliveryKinds.map(k => `'${k}'`).join(",")}) AND c->>'path' IS NOT NULL GROUP BY c->>'path') p
  WHERE v.organization_id=$1 AND v.project_id=$2 AND v.user_id=$3 AND
    ((v.result_id IS NOT NULL AND v.result_status='DONE') OR (v.result_id IS NULL AND s.checked_at IS NOT NULL))
), ranked AS (
  SELECT f.*,coalesce(l.alias,'') AS alias,coalesce(l.starred,false) AS starred,
    coalesce(l.archived_at>=max(f.at) OVER (PARTITION BY f.gid),false) AS archived,coalesce(l.revision,0) AS revision,
    (count(*) OVER (PARTITION BY f.gid))::int AS count,row_number() OVER(PARTITION BY f.gid ORDER BY f.at DESC,f.id DESC) AS pos
  FROM files f LEFT JOIN monitor_file_labels l ON l.organization_id=$1 AND l.project_id=$2 AND l.user_id=$3 AND l.group_id=f.gid
) `;

export type FileFilter = {
  chat?: string;
  view?: "recent" | "starred" | "archived";
  source?: "mine" | "delivery";
  q?: string;
  before?: string;
};
export async function listFiles(tx: StoreTransaction, q: FileFilter) {
  const before = q.before?.split("|");
  const rows = (
    await tx.query<VersionRow>(
      catalog +
        `SELECT * FROM ranked WHERE pos=1 AND archived=($5='archived')
    AND ($5<>'starred' OR starred) AND ($6::text IS NULL OR (task IS NULL AND delivery IS NULL AND digest IS NULL)=($6='mine'))
    AND gid IN (SELECT gid FROM ranked WHERE strpos(lower(concat_ws(' ',filename,alias,title,
      alias||substring(filename from '[.][^.]+$'))),lower($7))>0)
    AND ($8::text IS NULL OR (date_trunc('milliseconds',at),gid)<($8::timestamptz,$9))
    ORDER BY date_trunc('milliseconds',at) DESC,gid DESC LIMIT 21`,
      [
        ...owner(tx),
        q.chat ?? null,
        q.view ?? "recent",
        q.source ?? null,
        q.q?.trim() ?? "",
        before?.[0] ?? null,
        before?.[1] ?? null,
      ]
    )
  ).rows;
  const last = rows[19];
  return {
    items: rows.slice(0, 20).map(describeFile),
    ...(rows.length > 20 && last ? { next: last.at.toISOString() + "|" + last.gid } : {}),
  };
}

export type PickFile = {
  chat?: string;
  id?: string;
  group?: string;
  deliveryId?: string;
  index?: number;
  task?: string;
  version?: number;
  path?: string;
};
export async function findFiles(tx: StoreTransaction, p: PickFile) {
  const rows = (
    await tx.query<VersionRow & { selected: boolean }>(
      catalog +
        `, picked AS (
    SELECT id AS picked_id,gid FROM ranked WHERE id=$5 OR (gid=$6 AND pos=1) OR (delivery=$7 AND idx=$8)
      OR (task=$9 AND version=$10 AND path=$11)
  ) SELECT r.*, (r.id=p.picked_id) AS selected FROM ranked r JOIN picked p USING(gid) ORDER BY r.at DESC,r.id DESC`,
      [
        ...owner(tx),
        p.chat ?? null,
        p.id ?? null,
        p.group ?? null,
        p.deliveryId ?? null,
        p.index ?? null,
        p.task ?? null,
        p.version ?? null,
        p.path ?? null,
      ]
    )
  ).rows;
  const selected = rows.find((row) => row.selected);
  if (!selected) fail(404, "这份文件不存在或已不可见。");
  return { selected, rows };
}

export async function versionContent(tx: StoreTransaction, root: string | undefined, id: string, chat?: string) {
  return readSelection(tx, root, { id, ...(chat ? { chat } : {}) });
}

export async function readSelection(tx: StoreTransaction, root: string | undefined, pick: PickFile) {
  const { selected: r } = await findFiles(tx, pick);
  let bytes: Buffer | undefined, mime: string | undefined;
  if (r.id.startsWith("a-")) {
    const stored = (
      await tx.query<{ content: Buffer; mime: string }>(
        `SELECT content,mime FROM monitor_chat_files WHERE ${scope} AND id=$4`,
        [...owner(tx), r.id.slice(2)]
      )
    ).rows[0];
    if(r.digest && (!stored || hash(stored.content)!==r.digest))fail(409,"此版本的文件与验收记录不一致。");
    bytes = stored?.content;
    mime = stored?.mime;
  } else if (r.path && r.task && r.version && checkedPaths(r.checks ?? [])[r.idx] === r.path) {
    if (r.state === "ready" && r.delivery && root) {
      const file = await deliveryFile(tx, r.delivery, r.idx, pick.chat);
      if (file?.path === r.path) bytes = (await readDelivery(root, file).catch(() => undefined))?.bytes;
    } else if (r.state === "current") {
      if (!root) fail(404, "当前任务目录不可用。");
      const base = await realpath(root).catch(() => undefined);
      if (base && taskWorkspace(base, r.workspace_id ?? r.task) === r.workspace)
        bytes = (await readResultBytes(r.workspace, r.path).catch(() => undefined))?.bytes;
    } else if (r.digest && r.state !== "ready") {
      bytes = (await readResultBytes(acceptedDir(r.task, r.version, r.attempt), r.path).catch(() => undefined))?.bytes;
    }
    if (bytes && r.digest && r.state !== "current" && hash(bytes) !== r.digest) bytes = undefined;
  }
  if (!bytes) fail(404, "此版本已更改、移走或不可用，请从原消息核对。");
  return { bytes, mime, digest: hash(bytes), name: basename(r.filename), state: r.state };
}

export async function changeLabel(
  tx: StoreTransaction,
  group: string,
  chat: string | undefined,
  change: FileChange,
  revision: number,
  requestId: string
) {
  const { selected: r } = await findFiles(tx, { group, ...(chat ? { chat } : {}) });
  const alias = "alias" in change ? change.alias.trim() : r.alias;
  const star = "starred" in change ? change.starred : r.starred;
  const archive = "archived" in change ? change.archived : r.archived;
  const params = [...owner(tx), group, alias, star, archive, revision, requestId];
  const wrote = await tx.query(
    `INSERT INTO monitor_file_labels AS l
    (organization_id,project_id,user_id,group_id,alias,starred,archived_at,revision,last_request)
    SELECT $1,$2,$3,$4,$5,$6,CASE WHEN $7 THEN clock_timestamp() END,1,$9 WHERE $8::int=0
    ON CONFLICT DO NOTHING`,
    params
  );
  if (!wrote.rowCount && revision > 0)
    await tx.query(
      `UPDATE monitor_file_labels SET alias=$5,starred=$6,
    archived_at=CASE WHEN $7 THEN coalesce(archived_at,clock_timestamp()) END,revision=revision+1,last_request=$9
    WHERE ${scope} AND group_id=$4 AND revision=$8 AND last_request<>$9`,
      params
    );
  const latest = (
    await tx.query<{ last_request: string }>(
      `SELECT last_request FROM monitor_file_labels WHERE ${scope} AND group_id=$4`,
      params.slice(0, 4)
    )
  ).rows[0];
  if (latest?.last_request !== requestId) fail(409, "文件记录已更新，请刷新后再试。");
  return describeFile((await findFiles(tx, { group, ...(chat ? { chat } : {}) })).selected);
}
