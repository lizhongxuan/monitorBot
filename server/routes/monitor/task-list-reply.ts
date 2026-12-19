import type { StoreTransaction } from "../../monitor/store/types.ts";
import { watchingSql } from "../../monitor/tasks.ts";
import { redactSecrets } from "./shared.ts";

// Keep the list and the model's shorter context on the same definition of running.
export const taskPhaseSql = `CASE
  WHEN ${watchingSql("t")} THEN 'WATCHING'
  WHEN t.status='RUNNING' AND t.native_run->>'mainTurn' IS NOT NULL THEN
    coalesce((SELECT CASE WHEN c.status='WAITING_APPROVAL' THEN 'NEEDS_CONFIRM'
      WHEN c.status='WORKING' AND c.native_run IS NOT NULL THEN 'RUNNING' ELSE 'UNKNOWN' END
      FROM monitor_chat_turns c WHERE c.organization_id=t.organization_id AND c.project_id=t.project_id
        AND c.user_id=t.user_id AND c.chat_id=t.parent_chat_id AND c.id::text=t.native_run->>'mainTurn'),'UNKNOWN')
  WHEN t.status='RUNNING' AND (t.thread_id IS NULL OR t.native_run IS NULL) THEN 'UNKNOWN'
  ELSE t.status END`;
const labels = {
  QUEUED:"排队中", RUNNING:"执行中", CHECKING:"验收中", NEEDS_CONFIRM:"等你决定",
  PAUSING:"暂停中", PAUSED:"已暂停", UNKNOWN:"状态未知", WATCHING:"定时检查中",
};
const pageSize=100;
type Snapshot = { heading:string; remaining:string[] };
export type ListPage = { source:string; offset:number; snapshot?:Snapshot };

// Only the first page stores the overflow, limited to the same fields visible
// in chat. The model never supplies a chat id, cursor, offset or snapshot.
export async function taskListReply(tx:StoreTransaction, chat:string, turn:string, next:boolean):
    Promise<{answer:string; page?:ListPage}> {
  const s=tx.scope;
  const keys=[s.organizationId,s.projectId,s.userId,chat];
  if (next) {
    const previous=(await tx.query<{source:string;offset:number;snapshot:Snapshot|null}>(`
      SELECT p.routing->'listPage'->>'source' AS source,
        (p.routing->'listPage'->>'offset')::int AS "offset",f.routing->'listPage'->'snapshot' AS snapshot
      FROM monitor_chat_turns p LEFT JOIN monitor_chat_turns f
        ON f.organization_id=p.organization_id AND f.project_id=p.project_id AND f.user_id=p.user_id
        AND f.chat_id=p.chat_id AND f.id=(p.routing->'listPage'->>'source')::uuid AND f.routing->>'action'='list'
      WHERE p.organization_id=$1 AND p.project_id=$2 AND p.user_id=$3 AND p.chat_id=$4
        AND p.routing->>'action'='list' ORDER BY p.seq DESC LIMIT 1`,keys)).rows[0];
    if (!previous?.snapshot) return {answer:"上次的待办列表没有可继续显示的项目。"};
    const {source,offset,snapshot:{heading,remaining}}=previous;
    const lines=remaining.slice(offset,offset+pageSize);
    const end=offset+lines.length;
    const range=lines.length===1 ? String(pageSize+end) : `${pageSize+offset+1} 至 ${pageSize+end}`;
    return {
      answer:[`上次查询时${heading}这里列出第 ${range} 件。`,...lines].join("\n"),
      ...(end<remaining.length ? {page:{source,offset:end}} : {}),
    };
  }
  // One read for the totals, the first page and all further pages. Concurrent
  // changes can only appear in a fresh query.
  const {rows}=await tx.query<{title:string;phase:keyof typeof labels}>(`
    SELECT title,phase FROM (
      SELECT t.id,t.title,t.updated_at,${taskPhaseSql} AS phase FROM monitor_tasks t
      WHERE t.organization_id=$1 AND t.project_id=$2 AND t.user_id=$3
        AND (t.parent_chat_id=$4 OR (t.chat_id=$4 AND t.owner_kind='sub'))
    ) tasks WHERE phase NOT IN ('DONE','FAILED','CANCELLED') ORDER BY updated_at DESC,id`,keys);
  if (!rows.length) return {answer:"共 0 件。当前没有进行中或暂停的任务。"};
  const counts=new Map<string,number>();
  const lines=rows.map(({title,phase})=>{
    const label=labels[phase] ?? labels.UNKNOWN;
    counts.set(label,(counts.get(label) ?? 0)+1);
    return "「"+redactSecrets(title)+"」"+label;
  });
  const heading=[`共 ${rows.length} 件`,...[...counts].map(([label,count])=>`${label} ${count} 件`)].join("，")+"。";
  if (rows.length<=pageSize) return {answer:[heading,...lines].join("\n")};
  return {
    answer:[heading+`先列前 ${pageSize} 件，还有 ${rows.length-pageSize} 件可以接着看。`,...lines.slice(0,pageSize)].join("\n"),
    page:{source:turn,offset:0,snapshot:{heading,remaining:lines.slice(pageSize)}},
  };
}
