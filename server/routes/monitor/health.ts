import type { FastifyInstance } from "fastify";

import { readGapSql } from "../../monitor/incident.ts";
import type { MonitorDatabase } from "../../monitor/store/database.ts";
import { getHealthSummary, listAudit, listNotifications, notificationKind } from "../../monitor/store/repositories.ts";
import { reminderReceipts } from "../../monitor/local-reminders.ts";
import type { StoreTransaction } from "../../monitor/store/types.ts";
import { denyRole, requestActor, requireRoles, storeScope } from "./shared.ts";
import { executorStatus } from "./native-bots.ts";
import type { AppConfig } from "../../config.ts";

function summaryRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  return {};
}

function textSummary(value: unknown, fallback = "监控通知"): string {
  if (typeof value === "string") return value.slice(0, 500);
  const summary = summaryRecord(value).summary;
  return typeof summary === "string" ? summary.slice(0, 500) : fallback.slice(0, 500);
}

function safeNotificationText(value: unknown, maxLength = 700): string | null {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, maxLength) : null;
}

function notificationTime(value: unknown): string | null {
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.toISOString();
  if (typeof value === "string" && Number.isFinite(Date.parse(value))) return new Date(value).toISOString();
  return null;
}

export function buildNotificationListItem(row: Record<string, unknown>) {
  const summary = summaryRecord(row.summary);
  const eventId = safeNotificationText(row.eventId, 80);
  const severity = ["INFO", "LOW", "MEDIUM", "HIGH", "CRITICAL"].includes(String(row.severity))
    ? String(row.severity) : "UNKNOWN";
  const status = row.status === "SENDING" ? "PENDING" : String(row.status ?? "UNKNOWN");
  return {
    id: String(row.id ?? ""),
    eventId: eventId ?? "",
    title: textSummary(summary, safeNotificationText(row.eventTitle, 500) ?? "监控通知"),
    objectType: safeNotificationText(row.objectType, 120) ?? "",
    objectRef: safeNotificationText(row.objectRef, 500) ?? "",
    severity,
    reason: safeNotificationText(summary.reason, 700) ?? safeNotificationText(row.verdictReason, 700),
    evidenceAt: notificationTime(summary.evidenceAt),
    detailsAvailable: Boolean(eventId),
    channel: row.channel==="in-app" ? "站内通知" : "其他通道",
    // 076 (design 「通知」 column): 风险告警 / 人工复核提醒 / 恢复通知.
    kind: ["RISK_ALERT", "REVIEW_REMINDER", "RECOVERY"].includes(String(row.kind)) ? String(row.kind) : notificationKind(summary),
    status,
    createdAt: notificationTime(row.createdAt),
  };
}

type HealthIssue = { id: string; title: string; message: string; severity: "error" | "warning" | "unknown"; status: string };

function count(summary: Record<string, unknown>, key: string): number {
  const value = Number(summary[key] ?? 0);
  return Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

function percentage(summary: Record<string, unknown>, key: string): number | null {
  const raw = summary[key];
  if (raw === null || raw === undefined) return null;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
}

/** Build the operator-facing health view from scoped, persisted metrics only. */
export function buildHealthResponse(
  summary: Record<string, unknown>,
  recentAudit: Record<string, unknown>[],
  // UI P1-3 / P1-6: the local executor's reachability and the member's failed tasks.
  local: { assistant?: "online" | "offline" | "not_configured"; failedTasks24h?: number } = {},
) {
  const activeDataSources = count(summary, "activeDataSources");
  const freshDataSources = count(summary, "freshDataSources");
  const staleDataSources = count(summary, "staleDataSources");
  const unknownFreshnessDataSources = count(summary, "unknownFreshnessDataSources");
  const currentInvalidSourceCredentials = count(summary, "currentInvalidSourceCredentials");
  const currentUnavailableBots = count(summary, "currentUnavailableBots");
  const botConnectivity = currentUnavailableBots > 0 ? "UNAVAILABLE" as const : "UNKNOWN" as const;
  const sourceFreshness = staleDataSources > 0 ? "STALE"
    : activeDataSources > 0 && unknownFreshnessDataSources === 0 ? "FRESH" : "UNKNOWN";
  const metrics = {
    sourceEvents: count(summary, "sourceEventCount"),
    latestSourceEventAt: summary.latestSourceEventAt ?? null,
    activeDataSources,
    freshDataSources,
    staleDataSources,
    unknownFreshnessDataSources,
    collectorPollJobs24h: count(summary, "collectorPollJobs24h"),
    successfulCollectorPollJobs24h: count(summary, "successfulCollectorPollJobs24h"),
    failedCollectorPollJobs24h: count(summary, "failedCollectorPollJobs24h"),
    currentCollectorPollFailures: count(summary, "currentCollectorPollFailures"),
    currentInvalidSourceCredentials,
    collectorSuccessRate24h: percentage(summary, "collectorSuccessRate24h"),
    queuedJobs: count(summary, "queuedJobs"),
    scheduledJobs: count(summary, "scheduledJobs"),
    oldestReadyJobWaitSeconds: count(summary, "oldestReadyJobWaitSeconds"),
    botRateLimitedJobs: count(summary, "botRateLimitedJobs"),
    botRateLimitEvents24h: count(summary, "botRateLimitEvents24h"),
    botNextRetryAt: summary.botNextRetryAt ?? null,
    currentUnavailableBots,
    runningJobs: count(summary, "runningJobs"),
    expiredLeases: count(summary, "expiredLeases"),
    failedJobs: count(summary, "failedJobs"),
    activeOperations: count(summary, "activeOperations"),
    unknownBotSubmissions: count(summary, "unknownSubmissions"),
    failedOperations: count(summary, "failedOperations"),
    failedOperations24h: count(summary, "failedOperations24h"),
    notifications24h: count(summary, "notifications24h"),
    deliveredNotifications24h: count(summary, "deliveredNotifications24h"),
    pendingNotifications: count(summary, "pendingNotifications"),
    failedNotifications: count(summary, "failedNotifications"),
    unknownNotifications: count(summary, "unknownNotifications"),
    openTickets: count(summary, "openTickets"),
    openGaps: count(summary, "openGaps"),
    affectedRules: count(summary, "affectedRules"),
    // Only a persisted explicit service failure proves unavailability; no observation remains UNKNOWN.
    botConnectivity,
    // Connectivity and credentials need explicit probes; freshness uses each active source's configured refresh period.
    sourceConnectivity: "UNKNOWN" as const,
    credentialValidity: currentInvalidSourceCredentials > 0 ? "INVALID" as const : "UNKNOWN" as const,
    sourceFreshness,
    lastAuditAt: recentAudit[0]?.occurredAt ?? null,
    failedTasks24h: local.failedTasks24h ?? 0,
    ...(local.assistant && local.assistant !== "not_configured" ? { assistantService: local.assistant === "online" ? "ONLINE" as const : "OFFLINE" as const } : {}),
  };

  const issues: HealthIssue[] = [];
  const offline = local.assistant === "offline";
  if (offline) issues.push({
    id: "assistant-offline", title: "本机助手服务离线",
    message: "连不上本机助手服务。新交代的事会先排队，服务恢复后自动继续；对话里的提问要等恢复后再发。",
    severity: "error", status: "OFFLINE",
  });
  if (metrics.failedTasks24h > 0) issues.push({
    id: "failed-tasks", title: "有任务没完成",
    message: `最近 24 小时有 ${metrics.failedTasks24h} 个任务没完成。打开任务详情查看原因，回主对话可以补充要求或重试。`,
    severity: "warning", status: "FAILED",
  });
  if (metrics.failedJobs > 0) issues.push({
    id: "failed-jobs", title: "后台任务失败",
    message: `${metrics.failedJobs} 项任务失败，查看任务和关联审计记录。`,
    severity: "error", status: "FAILED",
  });
  if (metrics.failedOperations > 0) issues.push({
    id: "failed-operations", title: "业务操作失败",
    message: `${metrics.failedOperations} 项操作失败，按操作 ID 查看结果与失败原因。`,
    severity: "error", status: "FAILED",
  });
  if (metrics.failedNotifications > 0) issues.push({
    id: "failed-notifications", title: "通知发送失败",
    message: `${metrics.failedNotifications} 项站内通知发送失败，需检查投递任务和错误记录。`,
    severity: "error", status: "FAILED",
  });
  if (metrics.currentCollectorPollFailures > 0) issues.push({
    id: "collector-poll-failures", title: "采集器最近一次轮询失败",
    message: `${metrics.currentCollectorPollFailures} 个采集器最近一次轮询未能完整读取；已提交的分页游标和样本会保留，后续轮询将继续尝试。检查来源连通性、凭证和采集器配置。`,
    severity: "warning", status: "SOURCE_UNAVAILABLE",
  });
  if (currentInvalidSourceCredentials > 0) issues.push({
    id: "source-credentials-invalid", title: "数据源凭证无效",
    message: `${currentInvalidSourceCredentials} 个采集器最近一次轮询明确因凭证无效失败；修复对应来源凭证后，后续轮询会继续采集。`,
    severity: "warning", status: "INVALID",
  });
  if (staleDataSources > 0) issues.push({
    id: "stale-data-sources", title: "来源数据已过刷新周期",
    message: `${staleDataSources} 个已启用来源超过登记的刷新周期；检查采集器、来源连接和最近成功时间。`,
    severity: "warning", status: "STALE",
  });
  if (activeDataSources > 0 && unknownFreshnessDataSources > 0) issues.push({
    id: "unknown-data-freshness", title: "来源新鲜度未能判定",
    message: `${unknownFreshnessDataSources} 个已启用来源没有刷新周期或尚无成功样本；补充刷新周期并完成首次采集。`,
    severity: "unknown", status: "UNKNOWN",
  });
  if (metrics.expiredLeases > 0) issues.push({
    id: "expired-leases", title: "后台任务卡住了",
    message: `${metrics.expiredLeases} 项运行中的后台任务超时没有回应；检查后台服务（worker）是否还在运行。`,
    severity: "warning", status: "EXPIRED",
  });
  if (metrics.queuedJobs > 0) issues.push({
    id: "queued-jobs", title: "后台任务排队中",
    message: `${metrics.queuedJobs} 项任务正在排队；当前最久的可执行任务已等待 ${metrics.oldestReadyJobWaitSeconds} 秒。未配置等待时长阈值，单凭数量不能判定为处理故障。`,
    severity: "warning", status: "QUEUED",
  });
  if (metrics.botRateLimitedJobs > 0) issues.push({
    id: "bot-rate-limited", title: "助手请求在排队",
    message: `${metrics.botRateLimitedJobs} 项任务因为请求太频繁在等待；到时间后会自动继续。`,
    severity: "warning", status: "RATE_LIMITED",
  });
  if (metrics.openGaps > 0) issues.push({
    id: "open-gaps", title: "能力缺口等你决定",
    message: `${metrics.openGaps} 项数据/权限/能力缺口仍未关闭。`,
    severity: "warning", status: "OPEN",
  });
  if (metrics.unknownBotSubmissions > 0 || metrics.unknownNotifications > 0) issues.push({
    id: "unknown-results", title: "存在未知回执",
    message: "外部提交或通知结果未知；系统不会自动假定成功。", severity: "warning", status: "UNKNOWN",
  });
  issues.push(currentUnavailableBots > 0 ? {
    id: "bot-connectivity", title: "助手服务连接",
    message: `${currentUnavailableBots} 个 Bot 最近一次明确服务响应表明不可用；检查本机助手服务。已经失败的操作不会自动重发；之后调用成功，这条提示会自己消失。`,
    severity: "warning", status: "UNAVAILABLE",
  } : {
    id: "bot-connectivity", title: "助手服务连接",
    message: "当前没有可用于判断 Bot 连接状态的明确服务失败记录；连接状态未知。", severity: "unknown", status: "UNKNOWN",
  });
  issues.push({
    id: "source-readiness", title: "数据源、凭证和新鲜度",
    message: currentInvalidSourceCredentials > 0
      ? `当前未执行完整的数据源连接探测；已发现 ${currentInvalidSourceCredentials} 个来源凭证无效，其他凭证状态仍未知，新鲜度按登记的刷新周期单独计算。`
      : "当前未执行数据源连接和凭证有效性探测；连接与凭证状态保持未知，新鲜度按登记的刷新周期单独计算。",
    severity: "unknown", status: "UNKNOWN",
  });

  const failedCount = metrics.failedJobs + metrics.failedOperations + metrics.failedNotifications + (offline ? 1 : 0);
  const warningCount = metrics.failedTasks24h + metrics.expiredLeases + metrics.queuedJobs + metrics.openGaps
    + metrics.unknownBotSubmissions + metrics.unknownNotifications + staleDataSources
    + metrics.botRateLimitedJobs + currentInvalidSourceCredentials + currentUnavailableBots;
  const status = failedCount > 0 ? "error"
    : warningCount + metrics.currentCollectorPollFailures > 0 ? "warning" : "unknown";
  return { status, observedAt: summary.observedAt ?? null, metrics, issues };
}

const recoveryCategories = ["credential", "source", "unknown", "failed", "limited", "due", "future"] as const;
type RecoveryCategory = typeof recoveryCategories[number];
interface RecoveryRow {
  category: RecoveryCategory;
  id: string;
  operationId: string | null;
  kind: string;
  subject: string | null;
  updatedAt: Date;
  scheduledAt: Date | null;
  expectedVersion: number | null;
  ruleVersions: number[] | null;
  total: number;
  observedAt: Date;
}

// Bucket each queued job once. A rate limited job whose delay has elapsed is due,
// not still awaiting a future time. Existing health counters keep their original definitions.
async function recoverySnapshot(tx: StoreTransaction, admin: boolean, category?: RecoveryCategory, offset = 0) {
  const result = await tx.query<RecoveryRow>(`
    WITH latest AS (
      SELECT DISTINCT ON (object_id) object_id,outcome,occurred_at,details->>'errorCode' AS reason
        FROM audit_log WHERE organization_id=$1 AND project_id=$2 AND action='collector.poll'
          AND outcome IN ('SUCCEEDED','FAILED')
        ORDER BY object_id,occurred_at DESC,id DESC
    ), issues AS (
      SELECT CASE WHEN j.available_at<=now() THEN 'due'
                  WHEN j.last_error->>'code'='BOT_API_RATE_LIMITED' THEN 'limited' ELSE 'future' END AS category,
             j.id::text AS id,j.operation_id,j.kind,coalesce(req.title,col.name,src.object_ref) AS subject,
             j.updated_at, j.available_at AS scheduled_at,NULL::integer AS retry_version,NULL::jsonb AS versions
        FROM jobs j
        LEFT JOIN monitor_requests req ON req.organization_id=$1 AND req.project_id=$2
          AND j.aggregate_type='request' AND req.id=j.aggregate_id
        LEFT JOIN collectors col ON col.organization_id=$1 AND col.project_id=$2
          AND j.aggregate_type='collector' AND col.id=j.aggregate_id
        LEFT JOIN source_events src ON src.organization_id=$1 AND src.project_id=$2
          AND j.aggregate_type='source_event' AND src.id=j.aggregate_id
       WHERE j.organization_id=$1 AND j.project_id=$2 AND j.status='QUEUED'
      UNION ALL
      SELECT CASE WHEN l.reason='SOURCE_CREDENTIAL_INVALID' THEN 'credential' ELSE 'source' END,
             l.object_id,NULL,'collector.poll',col.name,l.occurred_at,
             (SELECT min(available_at) FROM jobs j WHERE j.organization_id=$1 AND j.project_id=$2
               AND j.aggregate_type='collector' AND j.aggregate_id=col.id AND j.kind='collector.poll' AND j.status='QUEUED'),
             NULL,NULL
        FROM latest l LEFT JOIN collectors col ON col.organization_id=$1 AND col.project_id=$2 AND col.id::text=l.object_id
       WHERE l.outcome='FAILED'
      UNION ALL
      SELECT CASE WHEN op.status='SUBMIT_UNKNOWN' THEN 'unknown' ELSE 'failed' END,
             op.id::text,op.id,op.operation_type,coalesce(req.title,src.object_ref),op.updated_at,NULL,
             CASE WHEN $3 AND op.status='FAILED' AND op.operation_type='source.event.evaluate'
               AND op.error->>'code' IN ('BOT_BOT_FAILED','BOT_UNAVAILABLE')
               AND op.result->>'sourceEventId'=src.id::text AND op.result#>>'{judgmentPlan,sourceEventId}'=src.id::text
               AND op.result#>>'{judgmentPlan,sourceId}'=src.source_id
               AND op.result#>>'{judgmentPlan,objectRef}'=src.object_ref AND src.object_ref<>''
               AND op.result#>>'{judgmentPlan,objectType}'=src.payload->>'objectType'
               AND op.result#>'{judgmentPlan,targets,0}' IS NOT NULL
               AND EXISTS (SELECT 1 FROM capabilities c WHERE c.organization_id=$1 AND c.project_id=$2
                    AND c.id::text=src.source_id AND c.object_type=src.payload->>'objectType'
                    AND c.source_type IN ('DATA_SOURCE','API') AND c.status='ACTIVE')
               AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.organization_id=$1 AND j.project_id=$2
                    AND j.operation_id=op.id AND j.kind='source.event.bot_submit' AND j.status IN ('QUEUED','RUNNING'))
               THEN op.version END,
             jsonb_path_query_array(op.result,'$.judgmentPlan.targets[*].ruleVersion ? (@.type() == "number")')
        FROM operations op
        LEFT JOIN monitor_requests req ON req.organization_id=$1 AND req.project_id=$2 AND req.id::text=op.input->>'requestId'
        LEFT JOIN source_events src ON src.organization_id=$1 AND src.project_id=$2 AND src.id::text=op.input->>'sourceEventId'
       WHERE op.organization_id=$1 AND op.project_id=$2 AND op.status IN ('SUBMIT_UNKNOWN','FAILED')
    ), ranked AS (
      SELECT *,count(*) OVER(PARTITION BY category)::integer AS total,
             row_number() OVER(PARTITION BY category ORDER BY scheduled_at ASC NULLS LAST,updated_at DESC,id) AS rn
        FROM issues
    )
    SELECT category,id,operation_id AS "operationId",kind,left(subject,180) AS subject,
           updated_at AS "updatedAt",scheduled_at AS "scheduledAt",retry_version AS "expectedVersion",
           versions AS "ruleVersions",total,now() AS "observedAt"
      FROM ranked
     WHERE rn=1 OR rn BETWEEN (CASE WHEN category=$4 THEN $5::integer ELSE 0 END)+1
                       AND (CASE WHEN category=$4 THEN $5::integer ELSE 0 END)+10
     ORDER BY category,rn`, [tx.scope.organizationId, tx.scope.projectId, admin, category, offset]);
  const groups = recoveryCategories.map(key => {
    const rows = result.rows.filter(row => row.category === key);
    const skip = key === category ? offset : 0;
    const items = rows.slice(skip ? 1 : 0).map(row => ({
      id: row.id, operationId: row.operationId, kind: row.kind, subject: row.subject,
      updatedAt: row.updatedAt, scheduledAt: row.scheduledAt,
      expectedVersion: row.expectedVersion, ruleVersions: row.ruleVersions ?? [],
    }));
    return { category: key, total: rows[0]?.total ?? 0, offset: skip, items };
  });
  return { groups, observedAt: result.rows[0]?.observedAt ?? new Date() };
}

/**
 * Design (health 「发现与送达时延」): for the latest alerts of the last 24 hours, when each stage happened:
 * 源头发生 (the source's own time), 采集 (we received it), 触发 (the 异常 was raised), 研判 (first verdict),
 * 送达 (the notice was delivered) and 展示 (the open window showed it). 发生 → 发现 is 触发 − 源头发生, 发现 → 通知
 * is 送达 − 触发. A stage with no time says why instead of a number.
 */
export type LatencyRow = {
  eventId: string; title: string; mode: string;
  happenedAt: string | null; receivedAt: string | null; triggeredAt: string | null; judgedAt: string | null;
  deliveredAt: string | null; shownAt: string | null;
  occurToFindMs: number | null; findToNotifyMs: number | null; missing: string[];
};
export function latencyRow(row: Record<string, unknown>): LatencyRow {
  const t = (v: unknown) => v instanceof Date ? v : typeof v === "string" && v ? new Date(v) : null;
  const iso = (v: unknown) => t(v)?.toISOString() ?? null;
  const happened = t(row.happenedAt), triggered = t(row.triggeredAt), delivered = t(row.deliveredAt);
  const missing: string[] = [];
  if (!happened) missing.push("来源没给发生时间，算不出发生 → 发现");
  if (!delivered) missing.push(row.status === "SILENCED" ? "已静默，没有送达" : row.status === "FAILED" ? "送达失败" : "还没送达");
  if (!t(row.receivedAt)) missing.push("这条异常不是从数据来源采集的（旧数据没有采集时间）");
  const cadence = Number(row.cadenceSeconds);
  return {
    eventId: String(row.eventId), title: String(row.title ?? "").slice(0, 300),
    mode: Number.isFinite(cadence) && cadence > 0 ? (cadence % 60 === 0 ? `定时 ${cadence / 60} 分钟` : `定时 ${cadence} 秒`) : row.collectorVersionId ? "对方推送" : "—",
    happenedAt: iso(row.happenedAt), receivedAt: iso(row.receivedAt), triggeredAt: iso(row.triggeredAt), judgedAt: iso(row.judgedAt),
    deliveredAt: iso(row.deliveredAt), shownAt: iso(row.shownAt),
    occurToFindMs: happened && triggered ? Math.max(0, triggered.getTime() - happened.getTime()) : null,
    findToNotifyMs: triggered && delivered ? Math.max(0, delivered.getTime() - triggered.getTime()) : null,
    missing,
  };
}
async function latencyRows(tx: StoreTransaction): Promise<LatencyRow[]> {
  const result = await tx.query(
    `SELECT e.id AS "eventId", e.title, e.first_seen_at AS "triggeredAt", e.collector_version_id AS "collectorVersionId",
            s.happened_at AS "happenedAt", s.received_at AS "receivedAt", cv.cadence_seconds AS "cadenceSeconds",
            (SELECT min(v.created_at) FROM verdicts v WHERE v.organization_id=e.organization_id AND v.project_id=e.project_id AND v.event_id=e.id) AS "judgedAt",
            n.sent_at AS "deliveredAt", n.status,
            (SELECT min(r.shown_at) FROM monitor_reminders r WHERE r.organization_id=n.organization_id AND r.project_id=n.project_id AND r.notification_id=n.id) AS "shownAt"
       FROM notifications n
       JOIN tickets k ON k.organization_id=n.organization_id AND k.project_id=n.project_id AND k.id=n.ticket_id
       JOIN monitor_events e ON e.organization_id=k.organization_id AND e.project_id=k.project_id AND e.id=k.event_id
       LEFT JOIN source_events s ON s.organization_id=e.organization_id AND s.project_id=e.project_id AND s.id=e.source_event_id
       LEFT JOIN collector_versions cv ON cv.organization_id=e.organization_id AND cv.project_id=e.project_id AND cv.id=e.collector_version_id
      WHERE n.organization_id=$1 AND n.project_id=$2 AND n.kind<>'RECOVERY' AND NOT ${readGapSql('e')} AND n.created_at >= now() - interval '24 hours'
      ORDER BY n.created_at DESC, n.id LIMIT 5`, [tx.scope.organizationId, tx.scope.projectId]);
  return result.rows.map(latencyRow);
}

async function reliability(tx: StoreTransaction, origin?: string) {
  const { organizationId, projectId, userId } = tx.scope;
  const owner = [organizationId, projectId, userId];
  const gateway = (await tx.query<{ failedAt: string; reason: string; recoveredAt: string | null }>(
    `SELECT b.gateway_failed_at AS "failedAt", b.gateway_failure AS reason, b.gateway_recovered_at AS "recoveredAt"
      FROM monitor_native_bots b JOIN monitor_assistant_profiles a ON a.organization_id=b.organization_id AND a.project_id=b.project_id
        AND a.user_id=b.user_id AND a.main_bot_id=b.bot_id
      WHERE b.organization_id=$1 AND b.project_id=$2 AND b.user_id=$3 AND b.origin=$4 AND b.gateway_failed_at IS NOT NULL`,
    [...owner, origin ?? null])).rows[0];
  const sends = (await tx.query(`SELECT ref,plugin_id AS channel,outcome,attempts,created_at AS "createdAt",sent_at AS "acceptedAt",
      CASE WHEN activated_at IS NOT NULL THEN detail ELSE '历史记录，未核对归属' END AS reason
    FROM monitor_channel_sends WHERE organization_id=$1 AND project_id=$2 AND user_id=$3
    ORDER BY (outcome IN ('UNKNOWN','FAILED')) DESC,created_at DESC LIMIT 20`, owner)).rows;
  const actions = (await tx.query(`SELECT c.tool,c.at,c.task_revision AS revision,c.attempt,t.receipt
    FROM monitor_tool_calls c LEFT JOIN monitor_tasks t ON t.organization_id=c.organization_id AND t.project_id=c.project_id
      AND t.user_id=c.user_id AND t.id=c.task_id
    WHERE c.organization_id=$1 AND c.project_id=$2 AND c.user_id=$3 AND c.outcome='UNKNOWN' AND c.risk IN ('write','confirm')
    ORDER BY c.at DESC LIMIT 20`, owner)).rows;
  const sources = (await tx.query(`SELECT c.name,p.last_success_at AS "completeAt",p.last_source_observed_at AS "observedAt",
      p.last_error_code AS error FROM collector_poll_cursors p JOIN collectors c ON c.organization_id=p.organization_id
        AND c.project_id=p.project_id AND p.collector_id=c.id AND p.collector_version=c.running_version
    WHERE p.organization_id=$1 AND p.project_id=$2 AND c.status='ACTIVE'
    ORDER BY (p.last_error_code IS NOT NULL) DESC,p.updated_at DESC LIMIT 20`, owner.slice(0, 2))).rows;
  return { gateway, sends, actions, sources };
}

export async function registerHealthRoutes(app: FastifyInstance, deps: { database: MonitorDatabase; config?: AppConfig }): Promise<void> {
  app.get<{ Querystring: { category?: RecoveryCategory; offset?: number } }>("/api/monitor/health/issues", {
    schema: {
      querystring: {
        type: "object", properties: {
          category: { type: "string", enum: recoveryCategories }, offset: { type: "integer", minimum: 0, maximum: 10_000_000 },
        }
      }
    },
  }, async (request, reply) => {
    const actor = requestActor(request);
    reply.header("Cache-Control", "no-store");
    if (!requireRoles(actor, "admin", "operator", "reviewer")) {
      return denyRole(deps.database, actor, reply, { action: "health.issues", objectType: "health" });
    }
    return deps.database.transaction(storeScope(actor), tx => recoverySnapshot(
      tx, requireRoles(actor, "admin"), request.query.category, request.query.offset,
    ));
  });

  app.get("/api/monitor/notifications", async (request) => {
    const actor = requestActor(request);
    return deps.database.transaction(storeScope(actor), async (tx) => {
      const rows = await listNotifications(tx, { limit: 200 });
      // PA-15: this member's local reminder state and the task it belongs to.
      const receipts = await reminderReceipts(tx, rows.map((row) => String(row.id)));
      return { items: rows.map((row) => {
        const reminder = receipts.get(String(row.id));
        return { ...buildNotificationListItem(row), ...(reminder ? { reminder } : {}) };
      }) };
    });
  });

  app.get("/api/monitor/health/audit", async (request, reply) => {
    const actor = requestActor(request);
    reply.header("Cache-Control", "no-store");
    if (!requireRoles(actor, "admin")) {
      return denyRole(deps.database, actor, reply, {action:"health.audit", objectType:"health"});
    }
    const rows = await deps.database.transaction(storeScope(actor), tx => listAudit(tx, {limit:100,groupGrowth:true}));
    return {items: rows.map(({id,action,outcome,occurredAt,userId}) => ({
      id, action, outcome, occurredAt, actor: action==="growth.model.request" || !userId || userId==="system:monitor-worker" ? "系统" : userId===actor.userId ? "我" : actor.authMode==="local" ? "历史记录" : "其他成员",
    }))};
  });

  app.get("/api/monitor/health", async (request) => {
    const actor = requestActor(request);
    const [data, assistant] = await Promise.all([deps.database.transaction(storeScope(actor), async (tx) => {
      const summary = await getHealthSummary(tx);
      const recentAudit = await listAudit(tx, { limit: 50 });
      const failed = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM monitor_tasks WHERE organization_id=$1 AND project_id=$2
        AND user_id=$3 AND status='FAILED' AND updated_at >= now() - interval '24 hours'`,
        [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId]);
      return { summary, recentAudit, reliability: await reliability(tx, deps.config?.localTaskOrigin), failedTasks24h: failed.rows[0]?.n ?? 0, latency: await latencyRows(tx) };
    }), deps.config ? executorStatus(deps.config) : Promise.resolve(undefined)]);
    return { ...buildHealthResponse(data.summary, data.recentAudit, { failedTasks24h: data.failedTasks24h, ...(assistant ? { assistant } : {}) }),
      reliability: data.reliability, latency: data.latency };
  });
}
