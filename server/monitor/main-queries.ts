import type { StoreTransaction } from "./store/types.ts";
import { SECRET } from "../routes/monitor/shared.ts";
import { acceptTask, personalChatSql } from "./tasks.ts";

const owner = (tx: StoreTransaction) => [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId];
const scope = "organization_id=$1 AND project_id=$2 AND user_id=$3";

// The router identifies a public lookup before submission. Older conversations may
// have only the executor's tool records. Never infer a task from words in the message.
const mainLookup = `c.organization_id=$1 AND c.project_id=$2 AND c.user_id=$3
  AND c.superseded_by IS NULL
  AND EXISTS (SELECT 1 FROM monitor_chats h WHERE ${scope} AND h.id=c.chat_id AND ${personalChatSql})
  AND c.routing->>'taskId' IS NULL
  AND (c.routing->>'action'='search'
    OR (c.routing->>'action'='amend' AND EXISTS (SELECT 1 FROM monitor_chat_turns prev
        WHERE ${scope} AND prev.chat_id=c.chat_id AND prev.id::text=c.routing->>'original' AND prev.superseded_by=c.id))
    OR (coalesce(c.routing->>'action','chat') IN ('chat','retry') AND (
      c.native_run->>'publicLookup'='true' OR c.native_run->'steps' @? '$[*] ? (@.tool == "web_search" || @.tool == "Fetch URL")'))) `;

interface Lookup {
  id: string;
  chat_id: string;
  original: string | null;
  spec: string;
  steps: unknown[] | null;
  status: string;
  answered: boolean;
  created_at: Date;
  updated_at: Date;
}

// The chat turn owns execution, polling and streaming. Commit its task view in
// the same transaction, after the version fence. No second send or notification.
export async function syncMainQuery(tx: StoreTransaction, turn: string) {
  const keys = owner(tx);
  const row = (await tx.query<Lookup>(`SELECT c.id,c.chat_id,c.status,c.created_at,c.updated_at,
      CASE WHEN c.routing->>'action'='amend' THEN c.routing->>'original' END AS original,
      coalesce(c.routing->>'lookupSpec',c.message) AS spec,c.native_run->'steps' AS steps,
      length(trim(c.answer))>0 AS answered
    FROM monitor_chat_turns c WHERE c.id=$4 AND ${mainLookup} FOR UPDATE OF c`, [...keys, turn])).rows[0];
  if (!row || !row.spec.trim() || row.spec.length > 20000 || SECRET.test(row.spec)) return;
  const status = row.status === "FAILED" || (row.status === "READY" && !row.answered) ? "FAILED"
    : row.status === "READY" ? "DONE" : "RUNNING";
  const summary = status === "DONE" ? "查询结果已发回原会话" : status === "FAILED" ? "查询未完成，请查看原会话"
    : row.status === "WAITING_APPROVAL" ? "等待授权" : "正在查询公开资料";
  const run = { mainTurn: turn, steps: Array.isArray(row.steps) ? row.steps : [] };
  const requestId = "main-query:" + turn;
  const task = (await tx.query<{ id: string; revision: number; source: string }>(`
    SELECT id,revision,native_run->>'mainTurn' AS source FROM monitor_tasks
    WHERE ${scope} AND parent_chat_id=$4 AND native_run->>'mainTurn' IN ($5,$6) FOR UPDATE`,
    [...keys, row.chat_id, turn, row.original])).rows[0];
  if (!task) {
    await acceptTask(tx, { requestId, message: row.spec, sessionId: row.chat_id }, null, undefined,
      { run, status, summary, createdAt: row.created_at, updatedAt: row.updated_at });
    return;
  }
  // Transfer ownership only once the replacement has been accepted. A rejected
  // replacement restores its predecessor and fails the superseded_by test above.
  const revision = task.revision + Number(task.source !== turn);
  if (revision !== task.revision) {
    await tx.query(`INSERT INTO monitor_task_revisions (organization_id,project_id,user_id,task_id,revision,spec,request_id,created_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [...keys, task.id, revision, row.spec, requestId, row.created_at]);
  }
  await tx.query(`UPDATE monitor_tasks SET status=$5,summary=$6,native_run=$7,revision=$8
    WHERE ${scope} AND id=$4 AND (status,summary,native_run) IS DISTINCT FROM ($5,$6,$7::jsonb)`,
    [...keys, task.id, status, summary, run, revision]);
}

export async function backfillMainQueries(tx: StoreTransaction) {
  const turns = await tx.query<{id: string}>(`SELECT c.id FROM monitor_chat_turns c
    WHERE c.status IN ('READY','FAILED') AND ${mainLookup}
      AND NOT EXISTS (SELECT 1 FROM monitor_tasks t WHERE ${scope}
        AND (t.native_run->>'mainTurn'=c.id::text OR t.request_id IN ('turn:'||c.id::text,'main-query:'||c.id::text)))
    ORDER BY c.seq`, owner(tx));
  for (const { id } of turns.rows) await syncMainQuery(tx, id);
}
