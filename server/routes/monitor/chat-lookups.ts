import type { ChatPage, ChatReference, ChatTask } from "../../../web/monitor/src/chat-contract.ts";
import type { StoreTransaction } from "../../monitor/store/types.ts";

const kinds: Record<string, string> = {
  "request.trial": "监控需求试跑", "request.trial.inspect": "回查试跑结果",
  "source.event.evaluate": "监控事件研判", "source.event.bot_submit": "提交 Bot 研判",
  "source.event.inspect": "回查研判结果", "gap.recheck": "缺口复检",
  "collector.poll": "采集数据", "notification.deliver": "通知送达", "ticket.silence.expire": "静默到期",
};
const states: Record<string, string> = {
  QUEUED: "已排队", RUNNING: "执行中", DONE: "已完成", FAILED: "执行失败", SUBMITTING: "正在提交",
  WAITING_APPROVAL: "请在 OpenMausBot 原应用完成授权，再回查结果。", SUBMIT_UNKNOWN: "提交结果未知，请勿重复提交。",
};
const verdicts: Record<string, string> = { RISK: "风险", UNKNOWN: "待确认", PASS: "通过" };

export async function taskPage(tx: StoreTransaction, before?: string, id?: string, filter?: string, today = false): Promise<ChatPage<ChatTask>> {
  const { organizationId, projectId } = tx.scope;
  const selected = await tx.query<{
    id: string; kind: string; status: string; createdAt: Date; updatedAt: Date; subject: string | null;
    outcome: string | null; steps: ChatTask["steps"]; refs: ChatReference[];
  }>(
    `WITH page AS (
       SELECT id, operation_type, status, created_at, updated_at, result, input
       FROM operations WHERE organization_id=$1 AND project_id=$2 AND ($3::uuid IS NULL OR id=$3)
         AND ($4::uuid IS NULL OR (created_at,id) < (
           SELECT created_at,id FROM operations WHERE organization_id=$1 AND project_id=$2 AND id=$4))
         AND (NOT $6 OR updated_at>=date_trunc('day',now(),'Asia/Shanghai'))
         AND ($5::text IS NULL OR CASE WHEN $5='ended' THEN status IN ('DONE','FAILED')
              WHEN $5='active' THEN status NOT IN ('DONE','FAILED') ELSE status=$5 END)
       ORDER BY created_at DESC,id DESC LIMIT 26
     )
     SELECT p.id, p.operation_type AS kind, p.status, p.created_at AS "createdAt", p.updated_at AS "updatedAt",
       COALESCE(p.result->>'judgmentOutcome',p.result#>>'{results,0,outcome}') AS outcome, r.title AS subject,
       COALESCE((SELECT jsonb_agg(jsonb_build_object('title',j.kind,'status',j.status,'updatedAt',j.updated_at)
                         ORDER BY j.created_at,j.id)
         FROM jobs j WHERE j.organization_id=$1 AND j.project_id=$2 AND j.operation_id=p.id),'[]') AS steps,
       COALESCE((SELECT jsonb_agg(jsonb_build_object('id',e.id,'title',e.title,'kind','event'))
         FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p.result->'results')='array'
           THEN p.result->'results' ELSE '[]' END) item
         JOIN monitor_events e ON e.organization_id=$1 AND e.project_id=$2 AND
           e.id = CASE WHEN pg_input_is_valid(item->>'eventId','uuid') THEN (item->>'eventId')::uuid END),'[]') AS refs
     FROM page p LEFT JOIN monitor_requests r ON r.organization_id=$1 AND r.project_id=$2 AND r.id=CASE WHEN pg_input_is_valid(p.input->>'requestId','uuid') THEN (p.input->>'requestId')::uuid END
     ORDER BY p.created_at DESC,p.id DESC`, [organizationId, projectId, id, before, filter, today],
  );
  const items = selected.rows.slice(0, 25).map(row => ({
    id: row.id, title: [kinds[row.kind] ?? "项目任务", row.subject].filter(Boolean).join(" · "),
    status: row.status, createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(),
    summary: [states[row.status], verdicts[row.outcome ?? ""], row.refs.length ? `关联 ${row.refs.length} 条事件` : ""].filter(Boolean).join(" · "),
    steps: row.steps.map(step => ({ ...step, title: kinds[step.title] ?? "执行步骤" })), references: row.refs,
  }));
  return { items, ...(selected.rows.length > items.length ? { nextCursor: items.at(-1)!.id } : {}) };
}

interface Answer { content: string; references: ChatReference[] }
function answer(content: string, references: ChatReference[] = []): Answer {
  return { content, references };
}

const recordId = /\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b/i;
const formatDate = (date: Date) => date.toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false });

/** Only return live configuration names and version numbers, never drafts or connector metadata. */
async function liveRules(tx: StoreTransaction, user?: string): Promise<Answer> {
  const result = await tx.query<{ name: string; version: number; updated: Date; total: number }>(
    `SELECT r.name,r.running_version AS version,r.updated_at AS updated,count(*) OVER()::int AS total
       FROM rules r
       JOIN rule_versions rv ON rv.organization_id=r.organization_id AND rv.project_id=r.project_id
        AND rv.rule_id=r.id AND rv.version=r.running_version
       LEFT JOIN collector_versions cv ON cv.organization_id=r.organization_id AND cv.project_id=r.project_id
        AND cv.id=r.running_collector_version_id
       LEFT JOIN collectors c ON c.organization_id=cv.organization_id AND c.project_id=cv.project_id
        AND c.id=cv.collector_id AND c.running_version=cv.version
      WHERE r.organization_id=$1 AND r.project_id=$2 AND r.status='ACTIVE'
        AND (r.running_collector_version_id IS NULL OR c.status='ACTIVE')
        AND ($3::text IS NULL OR EXISTS (
          SELECT 1 FROM connection_trials t
           WHERE t.organization_id=$1 AND t.project_id=$2 AND t.rule_version_id=rv.id AND t.user_ref=$3))
      ORDER BY r.updated_at DESC,r.id DESC LIMIT 10`,
    [tx.scope.organizationId, tx.scope.projectId, user?.toLowerCase()],
  );
  const total = result.rows[0]?.total ?? 0;
  const lines = result.rows.map(row => `${row.name} · v${row.version} · 更新于 ${formatDate(row.updated)}`);
  return answer(`当前项目 · ${user ?? ""}运行中的监控共 ${total} 项${total > 10 ? "，显示最近更新的 10 项" : ""}（北京时间）`
    + (lines.length ? "\n" + lines.join("\n") : ""));
}

// Read only existing records. Never send enterprise lookup results to the model.
export async function readProjectData(tx: StoreTransaction, message: string, previous: ChatReference[]): Promise<Answer | null> {
  const code = message.match(recordId)?.[0]?.toLowerCase();
  const issue = message.match(/\bBUG-\d+\b/i)?.[0];
  const user = message.match(/\bdemo-user-\d+\b/i)?.[0];
  // Ordinary explanations and drafting requests belong to OpenMausBot, not the data lookup path.
  const conversational = /什么是|是什么|如何|怎么设置|解释一下.*概念|写一|撰写|润色|改写|翻译|举例|设计一|给.*建议|帮我理解/.test(message);
  if (!code && !issue && !user && conversational && !/第[一二三四五1-5][条个项]/.test(message)) return null;
  if (!code && !issue && !/告警|报警|事件|长任务|异常/.test(message)
    && /(?:运行中|正在运行|已启用|在运行).*监控|监控.*(?:运行|已启用)|有哪些监控|监控列表/.test(message)) {
    return liveRules(tx, user);
  }
  const digit = message.match(/第([一二三四五1-5])[条个项]/)?.[1];
  const index = digit ? (Number(digit) || "零一二三四五".indexOf(digit)) - 1 : /^这[条个项]/.test(message) ? 0 : -1;
  const ref = code ? previous.find(item => item.id === code) : previous[index];
  const wantsTask = ref?.kind === "task" || /长任务|任务进度|任务详情|任务列表|查.*任务|任务.*编号/.test(message);
  const wantsEvent = ref?.kind === "event" || !!issue || !!user || /告警|报警|异常记录|事件记录|风险事件|查.*异常|查.*事件/.test(message);
  if (!code && !wantsTask && !wantsEvent) return null;
  const id = code ?? ref?.id;
  if (index >= 0 && !id) return answer("请先查询列表，或提供要查看的记录编号。");
  if (!id && /上周|上月|昨天|本月|最近\s*\d|过去|小时内|分钟内/.test(message)) return answer("目前支持查询全部或今天的项目记录，暂不能按这个时间范围过滤。");
  if (wantsTask || (id && !wantsEvent)) {
    const filter = /已结束/.test(message) ? "ended" : /已完成/.test(message) ? "DONE" :
      /未完成|进行中/.test(message) ? "active" : /运行中/.test(message) ? "RUNNING" : undefined;
    const tasks = await taskPage(tx, undefined, id, filter, /今天|今日/.test(message));
    if (tasks.items.length) {
      const shown = tasks.items.slice(0, 5);
      const rows = shown.map(t => `${formatDate(new Date(t.updatedAt))} · ${t.title} · ${t.summary}`);
      return answer(`当前项目 · 长任务 · 最近 ${rows.length} 项（北京时间）\n` + rows.join("\n"),
        shown.map(t => ({ kind: "task", id: t.id, title: t.title })));
    }
    if (wantsTask) return answer("当前项目没有匹配的可见任务。");
  }
  const open = !/已关闭|已解决/.test(message) && /未关闭|未处理|未解决|待处理|未结束|当前|现在/.test(message);
  const group = /高风险/.test(message) ? "HIGH" : /待确认/.test(message) ? "UNKNOWN" : null;
  const resolved = /已关闭|已解决/.test(message);
  const connection = /连接失败/.test(message);
  const { organizationId, projectId } = tx.scope;
  const result = await tx.query<{
    id: string; title: string; status: string; outcome: string; reason: string | null; observed: Date; total: number;
  }>(
    `SELECT e.id,e.title,e.status,v.outcome,v.reason,e.last_seen_at AS observed,count(*) OVER()::int AS total
     FROM monitor_events e
     LEFT JOIN LATERAL (
       SELECT outcome,reason FROM verdicts
       WHERE organization_id=$1 AND project_id=$2 AND event_id=e.id ORDER BY created_at DESC,id DESC LIMIT 1
     ) v ON true
     WHERE e.organization_id=$1 AND e.project_id=$2 AND
       (CASE WHEN $3::uuid IS NOT NULL THEN e.id=$3 ELSE
         (NOT $4 OR e.status<>'RESOLVED') AND (NOT $5 OR e.status='RESOLVED')
         AND ($6::text IS NULL OR lower(e.object_ref)=lower($6))
         AND ($7::text IS NULL OR (e.title || ' ' || e.object_ref || ' ' || COALESCE(v.reason,'')) ~* ('\\m'||$7||'\\M'))
         AND (NOT $8 OR e.last_seen_at>=date_trunc('day',now(),'Asia/Shanghai'))
         AND ($9::text IS NULL OR ($9='HIGH' AND e.severity IN ('HIGH','CRITICAL')) OR ($9='UNKNOWN' AND COALESCE(v.outcome,'UNKNOWN')='UNKNOWN'))
         AND (NOT $10 OR e.object_type LIKE '%connection%' OR e.title LIKE '%连接%')
         AND (NOT $11 OR v.outcome IS DISTINCT FROM 'PASS')
       END)
     ORDER BY e.last_seen_at DESC,e.id DESC LIMIT 5`,
    [organizationId, projectId, id, open, resolved, user, issue, /今天|今日/.test(message), group, connection, /告警|报警/.test(message)],
  );
  const rows = result.rows;
  if (!rows.length) return answer("当前项目没有匹配的可见事件。这里只查询已入库的记录，无法据此判断数据源是否正常。");
  const lines = rows.map(row => {
    const status = row.status === "RESOLVED" ? "已关闭" : verdicts[row.outcome] ?? "待确认";
    const detail = id || rows.length === 1 || /原因|为什么|依据/.test(message) ? " · " + (row.reason?.slice(0, 500) || "暂无研判依据") : "";
    return `${formatDate(row.observed)} · ${row.title}（${status}）${detail}`;
  });
  const total = rows[0]!.total;
  return answer(`当前项目 · 事件记录 · 共 ${total} 条${total > 5 ? "，显示最近 5 条" : ""}（北京时间）\n` + lines.join("\n"),
    rows.map(row => ({ kind: "event", id: row.id, title: row.title })));
}
