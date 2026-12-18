import type { ChatPage, ChatReference, ChatTask, ChatGoal } from "../../../web/monitor/src/chat-contract.ts";
import type { StoreTransaction } from "../../monitor/store/types.ts";

const kinds: Record<string, string> = {
  "request.trial": "监控需求试跑", "request.trial.inspect": "回查试跑结果",
  "source.event.evaluate": "监控异常研判", "source.event.bot_submit": "提交 Bot 研判",
  "source.event.inspect": "回查研判结果", "gap.recheck": "缺口复检",
  "collector.poll": "采集数据", "notification.deliver": "通知送达", "ticket.silence.expire": "静默到期",
};
const states: Record<string, string> = {
  QUEUED: "已排队", RUNNING: "执行中", DONE: "已完成", FAILED: "执行失败", SUBMITTING: "正在提交",
  WAITING_APPROVAL: "任务等待确认，尚未继续执行。", SUBMIT_UNKNOWN: "提交结果未知，请勿重复提交。",
};
// A stopped task can still receive an upstream result. Never conflate the two states.
type GoalFields = Omit<ChatGoal,"canRefresh"|"canStop"> & { stoppedAt?: string; hasThread: boolean; upstreamAt: string };
function goalTask(row: { id: string; status: string; createdAt: Date; updatedAt: Date }, fields: GoalFields): ChatTask {
  const { stoppedAt, hasThread, upstreamAt, ...snapshot } = fields;
  const upstream = snapshot.upstreamStatus;
  const terminal = ["DONE","FAILED"].includes(upstream);
  const pending = !terminal && hasThread && upstream !== "SUBMITTING";
  const local = stoppedAt ? "本地已停止。未取消上游请求。" : "";
  const summary = upstream === "DONE" ? "核验已返回结果"
    : stoppedAt && upstream === "WAITING_APPROVAL" ? "上游仍待授权。"
    : states[upstream] ?? "上游状态待核实";
  return {
    id: row.id, title: "目标核验 · " + [...snapshot.target].slice(0, 64).join(""),
    status: row.status, createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(),
    summary: local + summary, references: [],
    goal: { ...snapshot, canRefresh: pending, canStop: !stoppedAt && !terminal },
    steps: [
      { title: "登记目标并固定 Bot 配置", status: "DONE", updatedAt: row.createdAt.toISOString() },
      ...(stoppedAt ? [{ title: "停止本地后续步骤", status: "STOPPED", updatedAt: stoppedAt }] : []),
      { title: "助手单次核验", status: upstream, updatedAt: upstreamAt },
    ].sort((a,b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt)),
  };
}

// Retest P2-N11: an undecided outcome reads 判不了 for the owner (待确认 appears nowhere user-visible).
const verdicts: Record<string, string> = { RISK: "风险", UNKNOWN: "判不了", PASS: "通过" };

export async function taskPage(tx: StoreTransaction, before?: string, id?: string, filter?: string, today = false,
  lookup = false, options?: {kind?: "goal"; chatId?: string}): Promise<ChatPage<ChatTask> & { total?: number }> {
  const { organizationId, projectId } = tx.scope;
  const selected = await tx.query<{
    id: string; kind: string; status: string; createdAt: Date; updatedAt: Date; subject: string | null;
    outcome: string | null; steps: ChatTask["steps"]; refs: ChatReference[]; total: number; goal: GoalFields | null;
  }>(
    `WITH visible AS NOT MATERIALIZED (
       SELECT id,operation_type,status,created_at,updated_at,result,input
         FROM operations WHERE organization_id=$1 AND project_id=$2 AND NOT $8 AND $9::uuid IS NULL
       UNION ALL
       SELECT id,'goal.verify',CASE WHEN stopped_at IS NOT NULL THEN 'STOPPED'
         WHEN upstream_status='SUBMITTING' AND created_at < now()-interval '45 seconds' THEN 'SUBMIT_UNKNOWN'
         ELSE upstream_status END,created_at,GREATEST(updated_at,stopped_at),NULL,NULL
         FROM monitor_goal_runs WHERE organization_id=$1 AND project_id=$2 AND user_id=$7
           AND ($9::uuid IS NULL OR chat_id=$9)
     ), page AS (
       SELECT *,${lookup ? "count(*) OVER()::int" : "NULL"} AS total
       FROM visible WHERE ($3::uuid IS NULL OR id=$3)
         AND ($4::uuid IS NULL OR (created_at,id) < (
           SELECT created_at,id FROM visible WHERE id=$4))
         AND (NOT $6 OR updated_at>=date_trunc('day',now(),'Asia/Shanghai'))
         AND ($5::text IS NULL OR CASE WHEN $5='ended' THEN status IN ('DONE','FAILED','STOPPED')
              WHEN $5='attention' THEN operation_type='goal.verify' AND status IN ('WAITING_APPROVAL','SUBMIT_UNKNOWN')
              WHEN $5='active' THEN status NOT IN ('DONE','FAILED','STOPPED') ELSE status=$5 END)
       ORDER BY created_at DESC,id DESC LIMIT ${lookup ? 5 : 26}
     )
     SELECT p.id, p.operation_type AS kind, p.status, p.created_at AS "createdAt", p.updated_at AS "updatedAt",
       CASE WHEN g.id IS NOT NULL THEN jsonb_strip_nulls(jsonb_build_object(
         'chatId',g.chat_id,'target',g.target,'botId',g.bot_id,'configVersion',g.config_version,
         'version',g.revision + (g.stopped_at IS NOT NULL)::int, 'stoppedAt',g.stopped_at,
         'hasThread',g.thread_id IS NOT NULL, 'upstreamAt',g.updated_at,
         'upstreamStatus',CASE WHEN g.upstream_status='SUBMITTING' AND g.created_at < now()-interval '45 seconds'
           THEN 'SUBMIT_UNKNOWN' ELSE g.upstream_status END,
         'answer',CASE WHEN $3::uuid IS NOT NULL THEN g.answer END,
         'thread',CASE WHEN $3::uuid IS NOT NULL THEN g.thread_id END)) END AS goal,
       p.total, CASE WHEN p.result->'results' @> '[{"outcome":"RISK"}]' THEN 'RISK'
         WHEN p.result->>'judgmentOutcome'='UNKNOWN' OR p.result->'results' @> '[{"outcome":"UNKNOWN"}]' THEN 'UNKNOWN'
         ELSE COALESCE(p.result#>>'{results,0,outcome}',p.result->>'judgmentOutcome') END AS outcome,
       COALESCE(r.title, '连接记录 · ' || t.user_ref) AS subject,
       COALESCE((SELECT jsonb_agg(jsonb_build_object('title',j.kind,'status',j.status,'updatedAt',j.updated_at)
                         ORDER BY j.created_at,j.id)
         FROM jobs j WHERE j.organization_id=$1 AND j.project_id=$2 AND j.operation_id=p.id),'[]') AS steps,
       COALESCE((SELECT jsonb_agg(jsonb_build_object('id',e.id,'title',e.title,'kind','event'))
         FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p.result->'results')='array'
           THEN p.result->'results' ELSE '[]' END) item
         JOIN monitor_events e ON e.organization_id=$1 AND e.project_id=$2 AND
           e.id = CASE WHEN pg_input_is_valid(item->>'eventId','uuid') THEN (item->>'eventId')::uuid END),'[]') AS refs
     FROM page p LEFT JOIN monitor_goal_runs g ON p.operation_type='goal.verify' AND g.id=p.id
       AND g.organization_id=$1 AND g.project_id=$2 AND g.user_id=$7
     LEFT JOIN monitor_requests r ON r.organization_id=$1 AND r.project_id=$2 AND r.id=CASE WHEN pg_input_is_valid(p.input->>'requestId','uuid') THEN (p.input->>'requestId')::uuid END
     LEFT JOIN source_events s ON s.organization_id=$1 AND s.project_id=$2 AND s.id=CASE WHEN pg_input_is_valid(p.input->>'sourceEventId','uuid') THEN (p.input->>'sourceEventId')::uuid END
     LEFT JOIN connection_trials t ON t.organization_id=$1 AND t.project_id=$2 AND t.collector_version_id=s.collector_version_id
     ORDER BY p.created_at DESC,p.id DESC`, [organizationId, projectId, id, before, filter, today, tx.scope.userId, options?.kind === "goal", options?.chatId],
  );
  const items = selected.rows.slice(0, 25).map(row => row.goal ? goalTask(row, row.goal) : ({
    id: row.id, title: [kinds[row.kind] ?? "任务", row.subject].filter(Boolean).join(" · "),
    status: row.status, createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(),
    summary: [states[row.status], verdicts[row.outcome ?? ""], row.refs.length ? `关联 ${row.refs.length} 条异常` : ""].filter(Boolean).join(" · "),
    steps: row.steps.map(step => ({ ...step, title: kinds[step.title] ?? "执行步骤" })), references: row.refs,
  }));
  return { items, ...(lookup ? { total: selected.rows[0]?.total ?? 0 } : {}),
    ...(selected.rows.length > items.length ? { nextCursor: items.at(-1)!.id } : {}) };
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
  return answer(`${user ?? ""}运行中的监控共 ${total} 项${total > 10 ? "，显示最近更新的 10 项" : ""}（北京时间）`
    + (lines.length ? "\n" + lines.join("\n") : ""));
}

const ordinal = /第([一二三四五六七八九十]+|\d+)[条个项]/;
const unavailable = "找不到这个编号对应的记录，或你无权查看。";
const unsupported = "你要查哪类记录？比如今天的异常，或正在运行的监控。";

// A follow-up returns only one link. For a second ordinal question use the IDs
// from the original list, never a new sort or an older unrelated list.
export async function lookupReferences(tx: StoreTransaction, chatId: string, message: string, previous: ChatReference[]) {
  if (previous.length !== 1 || !ordinal.test(message)) return previous;
  const history = await tx.query<{ message: string; refs: ChatReference[] }>(
    `SELECT message,refs FROM monitor_chat_turns
      WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND chat_id=$4 ORDER BY seq DESC LIMIT 25`,
    [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId, chatId]);
  for (const row of history.rows) {
    if (!ordinal.test(row.message) || !row.refs.length) return row.refs;
  }
  return [];
}

async function emptyEvents(tx: StoreTransaction, connection: boolean, user?: string) {
  const sources = await tx.query<{ active: boolean; registered: boolean }>(
    `SELECT coalesce(bool_or(status='ACTIVE'),false) AS active, count(*)>0 AS registered
       FROM capabilities WHERE organization_id=$1 AND project_id=$2 AND source_type='DATA_SOURCE'
         AND (NOT $3 OR object_type='connection_attempt')
         AND ($4::text IS NULL OR lower(scope->>'userId')=lower($4))`,
    [tx.scope.organizationId, tx.scope.projectId, connection, user]);
  const state = sources.rows[0]!;
  const scope = [user, connection ? "连接记录" : ""].filter(Boolean).join(" · ");
  const status = state.active ? "没有匹配的异常。仅覆盖已接入的数据。"
    : state.registered ? "没有匹配的异常，相关数据源当前不可用。" : "尚未接入相关数据源，无法判断是否出现异常。";
  // Design wording: 「异常」, never 「事件」.
  return answer(`异常记录 · ${scope ? scope + " · " : ""}共 0 条\n${status}`);
}

// Keep simulated attempts separate from incidents. Only project a timestamp, outcome and origin.
async function connectionRecords(tx: StoreTransaction, message: string, user: string) {
  const today = /今天|今日/.test(message);
  const result = /失败/.test(message) === /成功/.test(message) ? null : /失败/.test(message) ? "failed" : "success";
  const { rows } = await tx.query<{ at: Date; outcome: string; scheduled: boolean; total: number }>(
    `WITH attempts AS (
       SELECT s.happened_at AS at, s.source_event_id LIKE 'connection-%' AS scheduled,
         CASE WHEN s.payload->'complete'='true'::jsonb THEN s.payload->>'result' END AS outcome
       FROM source_events s
       WHERE s.organization_id=$1 AND s.project_id=$2 AND s.payload->>'userId'=$3
         AND s.payload->>'objectType'='connection_attempt' AND s.payload->'synthetic'='true'::jsonb
         AND s.happened_at IS NOT NULL AND (NOT $4 OR s.happened_at>=date_trunc('day',now(),'Asia/Shanghai'))
         AND EXISTS (
           SELECT 1 FROM connection_trials t WHERE t.organization_id=$1 AND t.project_id=$2 AND t.user_ref=$3
             AND t.verified_at IS NOT NULL AND t.capability_id::text=s.source_id AND t.capability_version=s.capability_version
             AND t.collector_version_id=s.collector_version_id AND t.rule_version_id=ANY(s.running_rule_version_ids)
         )
     )
     SELECT *,count(*) OVER()::int AS total FROM attempts
       WHERE $5::text IS NULL OR outcome=$5 ORDER BY at DESC,scheduled DESC,outcome LIMIT 5`,
    [tx.scope.organizationId,tx.scope.projectId,user,today,result]);
  const total = rows[0]?.total ?? 0;
  const title = [user, today ? "今日模拟连接" : "模拟连接", result === "failed" ? "仅失败" : result === "success" ? "仅成功" : "",
    "共 " + total + " 条" + (total > 5 ? "，显示最近 5 条" : "")].filter(Boolean).join(" · ");
  if (!total) return answer(title + "\n暂无匹配记录。可在「监控」页检查是否已启用并收到数据。");
  return answer(title + "（北京时间）\n" + rows.map(row => [
    formatDate(row.at), row.outcome === "success" ? "成功" : row.outcome === "failed" ? "失败" : "结果未知",
    row.scheduled ? "定时采集" : "示例操作",
  ].join(" · ")).join("\n"));
}

// Read only existing records. Never send enterprise lookup results to the model.
export async function readProjectData(tx: StoreTransaction, message: string, previous: ChatReference[], canReadSamples = false): Promise<Answer | null> {
  const code = message.match(recordId)?.[0]?.toLowerCase();
  const issue = message.match(/\bBUG-\d+\b/i)?.[0];
  const user = message.match(/\bdemo-user-\d+\b/i)?.[0];
  // “只看” can narrow an ordinary question. A record id, explicit local
  // scope or local record type still keeps the lookup on this device.
  const localScope = /本机|本地|这台电脑|项目|记录|告警|报警|监控|异常|任务|工单|连接失败|不要联网|别联网/.test(message);
  if (!code && !issue && !user && !localScope && /新闻|头条|快讯|要闻|大事件|公开报道/.test(message)) return null;
  const localOnly = /只查|只看|仅查|仅看/.test(message.replace(/[只仅](?:查询?|看)\s*公开网页/g,""));
  const explicitLookup = localOnly || /查一下|帮我查|查一查|查询|查看|列出/.test(message);
  const conversational = /什么是|是什么|如何|怎么设置|解释一下.*概念|写一|撰写|润色|改写|翻译|举例|设计一|给.*建议|帮我理解/.test(message);
  if (!code && !issue && !user && conversational && !ordinal.test(message)
    && !localOnly && (!explicitLookup || /如何查|怎么查/.test(message))) return null;
  if (!code && !issue && !/告警|报警|事件|长任务|异常/.test(message)
    && /(?:运行中|正在运行|已启用|在运行).*监控|监控.*(?:运行|已启用)|有哪些监控|监控列表/.test(message)) {
    return liveRules(tx, user);
  }
  const digit = message.match(ordinal)?.[1];
  const singleFollowUp = previous.length === 1 && previous[0]?.kind === "event" && !issue && !user
    && /^(?:具体|那|请问|到底|能否|请|帮我|看下|看看|是)*(?:哪几次失败|哪几次连接失败|失败时间|失败了几次|几点失败|什么时候失败|为什么告警|为什么触发|有哪些证据|查看证据|有何依据|证据呢|查看依据)[？?。！!]*$/.test(message.trim());
  const index = digit ? (Number(digit) || "零一二三四五".indexOf(digit)) - 1 : singleFollowUp || /^这[条个项]/.test(message) ? 0 : -1;
  const match = code ? previous.find(item => item.id === code) : previous[index];
  if (match?.kind === "news" && !code && !issue && !user && !/告警|长任务|任务进度|异常记录/.test(message)) {
    return answer("这是上次查询中的报道。可打开原文核对内容。", [match]);
  }
  const ref = match?.kind === "news" ? undefined : match;
  const records = /连接(?:失败|成功)?(?:记录|明细|数据|情况|次数)|(?:成功|失败)的连接记录/.test(message)
    && !/告警|报警|事件|工单|长任务/.test(message) && (explicitLookup || !!user || /^(查|看看)|有哪些|有几次|多少次/.test(message));
  const connection = /连接失败|连接记录/.test(message);
  const goalQuery = /目标任务|核验任务|目标核验/.test(message);
  const taskQuery = goalQuery || /长任务|任务进度|任务详情|任务列表|查.*任务|任务.*编号/.test(message);
  const eventQuery = /告警|报警|异常记录|事件记录|风险事件|查.*异常|查.*事件/.test(message)
    || (connection && (explicitLookup || /^查/.test(message)));
  const wantsTask = taskQuery || ref?.kind === "task";
  const wantsEvent = records || eventQuery || ref?.kind === "event" || !!issue || !!user;
  if (!code && !wantsTask && !wantsEvent) {
    return (localOnly && localScope) || /查.*(?:项目记录|监控数据|监控记录)/.test(message) ? answer(unsupported) : null;
  }
  if (!code && ref && ((ref.kind === "task" && eventQuery) || (ref.kind === "event" && taskQuery))) {
    return answer("上一条列表的记录类型不匹配，请先查询对应列表或提供编号。");
  }
  const id = code ?? ref?.id;
  if ((digit || index >= 0) && !id) return answer("请先查询列表，或提供要查看的记录编号。");
  if (!id && /编号|[a-z]+-\d+/i.test(message) && !user && !issue) return answer("请提供完整的任务或异常编号。");
  if (!id && /上周|上月|昨天|本月|最近\s*\d|过去|小时内|分钟内/.test(message)) return answer("暂不能按这个时间段筛选。可以查今天的记录，或查看全部。");
  if (records && !id && !issue && !wantsTask) {
    if (!canReadSamples) return answer("这里无法查看模拟连接明细。你可以在「异常」页查看已收到的提醒。");
    if (!user || !/^demo-user-0[12]$/i.test(user) || new Set(message.toLowerCase().match(/demo-user-\d+/g)).size !== 1)
      return answer("请指定一位模拟用户，例如“查一下 demo-user-01 最近的连接记录”。");
    return connectionRecords(tx, message, user.toLowerCase());
  }
  if (wantsTask || (id && !wantsEvent)) {
    const filter = /已停止|本地停止/.test(message) ? "STOPPED" : /等待授权|待授权|审批中/.test(message) ? "WAITING_APPROVAL" : /提交未知|结果未知/.test(message) ? "SUBMIT_UNKNOWN" :
      /已结束/.test(message) ? "ended" : /已完成/.test(message) ? "DONE" : /失败/.test(message) ? "FAILED" :
      /未完成|进行中/.test(message) ? "active" : /运行中/.test(message) ? "RUNNING" : undefined;
    const tasks = await taskPage(tx, undefined, id, id ? undefined : filter, !id && /今天|今日/.test(message), true, goalQuery ? {kind: "goal"} : undefined);
    if (tasks.items.length) {
      const rows = tasks.items.map(t => `${formatDate(new Date(t.updatedAt))} · ${t.title} · ${t.summary}`);
      return answer(`任务记录 · 共 ${tasks.total} 项${tasks.total! > 5 ? "，按创建顺序显示最近 5 项" : ""}（更新时间，北京时间）\n` + rows.join("\n"),
        tasks.items.map(t => ({ kind: "task", id: t.id, title: t.title })));
    }
    if (wantsTask) return answer(id ? unavailable : `任务记录 · 共 0 项（北京时间 ${formatDate(new Date())}）。没找到符合条件的任务。`);
  }
  const open = !/已关闭|已解决/.test(message) && /未关闭|未处理|未解决|待处理|未结束|当前|现在/.test(message);
  const group = /高风险/.test(message) ? "HIGH" : /判不了|待确认/.test(message) ? "UNKNOWN" : null;
  const resolved = /已关闭|已解决/.test(message);

  const { organizationId, projectId } = tx.scope;
  const result = await tx.query<{
    id: string; title: string; status: string; outcome: string; reason: string | null; observed: Date; total: number;
    historical: boolean; failures: string[] | null; sources: string[] | null; captured: Date | null; expired: boolean; disabled: boolean;
  }>(
    `WITH page AS (
     SELECT e.id,e.title,e.status,e.object_type,v.outcome,v.reason,v.evidence_ids,e.last_seen_at AS observed,count(*) OVER()::int AS total
     FROM monitor_events e
     LEFT JOIN LATERAL (
       SELECT outcome,reason,evidence_ids FROM verdicts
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
         AND (NOT $11 OR v.outcome IS DISTINCT FROM 'PASS' OR
           (e.status='RESOLVED' AND EXISTS (
             SELECT 1 FROM verdicts prior WHERE prior.organization_id=$1 AND prior.project_id=$2
               AND prior.event_id=e.id AND prior.outcome IN ('RISK','UNKNOWN')
           )))
       END)
     ORDER BY e.last_seen_at DESC,e.id DESC LIMIT 5
     )
     SELECT p.*,proof.*,triggering.evidence_ids IS NOT NULL AS historical FROM page p
     LEFT JOIN LATERAL (
       SELECT evidence_ids FROM verdicts WHERE organization_id=$1 AND project_id=$2 AND event_id=p.id
         AND p.object_type='connection_attempt' AND p.outcome IS DISTINCT FROM 'RISK'
         AND outcome='RISK' ORDER BY created_at DESC,id DESC LIMIT 1
     ) triggering ON true
     LEFT JOIN LATERAL (
       SELECT array_agg(DISTINCT c.name ORDER BY c.name) FILTER (WHERE c.name IS NOT NULL) AS sources,
              array_agg(ev.content#>>'{attempt,observed}' ORDER BY ev.content#>>'{attempt,observed}')
                FILTER (WHERE p.object_type='connection_attempt' AND ev.content#>>'{attempt,result}'='failed'
                  AND ev.content#>>'{attempt,observed}' IS NOT NULL) AS failures,
              max(ev.captured_at) AS captured, bool_or(c.status <> 'ACTIVE') AS disabled,
              bool_or(COALESCE(ev.stale_at,ev.captured_at+c.refresh_seconds*interval '1 second')<=now()) AS expired
       FROM evidence ev LEFT JOIN capabilities c
         ON c.organization_id=$1 AND c.project_id=$2 AND c.id::text=ev.source_id
       WHERE ev.organization_id=$1 AND ev.project_id=$2 AND ev.event_id=p.id AND ev.id=ANY(COALESCE(triggering.evidence_ids,p.evidence_ids))
     ) proof ON true ORDER BY p.observed DESC,p.id DESC`,
    [organizationId, projectId, id, open, resolved, user, issue, /今天|今日/.test(message), group, connection, /告警|报警/.test(message)],
  );
  const rows = result.rows;
  if (!rows.length) return id ? answer(unavailable) : emptyEvents(tx, connection, user);
  const lines = rows.map((row, i) => {
    const status = row.status === "RESOLVED" ? "已关闭" : verdicts[row.outcome] ?? "判不了";
    const details = id || rows.length === 1 || /原因|为什么|依据|证据/.test(message);
    const reason = row.reason?.trim().slice(0,500);
    const title = (rows.length > 1 ? (i+1)+". " : "") + row.title + "（" + status + "）";
    const parts = [title];
    if (details && reason && !row.title.includes(reason)) parts.push(reason);
    const failures = (row.failures ?? []).map(t=>new Date(t)).filter(t=>Number.isFinite(t.getTime()));
    if (details && failures.length) {
      const day = formatDate(row.captured ?? row.observed).split(" ")[0];
      const labels = failures.slice(-5).map(t => {
        const stamp = formatDate(t);
        return stamp.startsWith(day + " ") ? stamp.split(" ").pop() : stamp;
      });
      parts.push((row.historical ? "原告警依据 · " : "本次依据 · ") + failures.length + " 次连接失败" + (failures.length>5 ? "，最近 5 次" : "") + " · " + labels.join("、"));
    }
    const source = row.sources?.filter(name=>!row.title.includes(name)).slice(0,3).join("、");
    const when = row.captured ? (row.historical ? "告警证据采集于 " : "采集于 ") + formatDate(row.captured) : "记录于 " + formatDate(row.observed);
    parts.push([details && source && "来源 " + source, when, row.expired && "证据已过期，仅供历史核对", row.disabled && "来源当前不可用"].filter(Boolean).join(" · "));
    return parts.join("\n");
  });
  const total = rows[0]!.total;
  return answer(`异常记录 · 共 ${total} 条${total > 5 ? "，显示最近 5 条" : ""}（北京时间）\n` + lines.join("\n"),
    rows.map(row => ({ kind: "event", id: row.id, title: row.title })));
}
