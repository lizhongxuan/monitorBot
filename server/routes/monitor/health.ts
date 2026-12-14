import type { FastifyInstance } from "fastify";

import type { MonitorDatabase } from "../../monitor/store/database.ts";
import { getHealthSummary, listAudit, listNotifications } from "../../monitor/store/repositories.ts";
import { requestActor, storeScope } from "./shared.ts";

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
  };

  const issues: HealthIssue[] = [];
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
    id: "expired-leases", title: "后台任务租约已过期",
    message: `${metrics.expiredLeases} 项运行中任务的租约已过期；检查 Worker 是否存活及任务是否被重新领取。`,
    severity: "warning", status: "EXPIRED",
  });
  if (metrics.queuedJobs > 0) issues.push({
    id: "queued-jobs", title: "后台任务排队中",
    message: `${metrics.queuedJobs} 项任务正在排队；当前最久的可执行任务已等待 ${metrics.oldestReadyJobWaitSeconds} 秒。未配置等待时长阈值，单凭数量不能判定为处理故障。`,
    severity: "warning", status: "QUEUED",
  });
  if (metrics.botRateLimitedJobs > 0) issues.push({
    id: "bot-rate-limited", title: "Bot 请求等待限流窗口",
    message: `${metrics.botRateLimitedJobs} 项任务因 Bot API 限流等待重试；达到下一次重试时间后由 Worker 自动继续。`,
    severity: "warning", status: "RATE_LIMITED",
  });
  if (metrics.openGaps > 0) issues.push({
    id: "open-gaps", title: "能力缺口待处理",
    message: `${metrics.openGaps} 项数据/权限/能力缺口仍未关闭。`,
    severity: "warning", status: "OPEN",
  });
  if (metrics.unknownBotSubmissions > 0 || metrics.unknownNotifications > 0) issues.push({
    id: "unknown-results", title: "存在未知回执",
    message: "外部提交或通知结果未知；系统不会自动假定成功。", severity: "warning", status: "UNKNOWN",
  });
  issues.push(currentUnavailableBots > 0 ? {
    id: "bot-connectivity", title: "OpenMausBot 连接",
    message: `${currentUnavailableBots} 个 Bot 最近一次明确服务响应表明不可用；检查底座服务与受影响操作。明确失败的操作保持 FAILED，不会自动重发；后续成功调用会清除此连接告警。`,
    severity: "warning", status: "UNAVAILABLE",
  } : {
    id: "bot-connectivity", title: "OpenMausBot 连接",
    message: "当前没有可用于判断 Bot 连接状态的明确服务失败记录；连接状态未知。", severity: "unknown", status: "UNKNOWN",
  });
  issues.push({
    id: "source-readiness", title: "数据源、凭证和新鲜度",
    message: currentInvalidSourceCredentials > 0
      ? `当前未执行完整的数据源连接探测；已发现 ${currentInvalidSourceCredentials} 个来源凭证无效，其他凭证状态仍未知，新鲜度按登记的刷新周期单独计算。`
      : "当前未执行企业数据源连接和凭证有效性探测；连接与凭证状态保持未知，新鲜度按登记的刷新周期单独计算。",
    severity: "unknown", status: "UNKNOWN",
  });

  const failedCount = metrics.failedJobs + metrics.failedOperations + metrics.failedNotifications;
  const warningCount = metrics.expiredLeases + metrics.queuedJobs + metrics.openGaps
    + metrics.unknownBotSubmissions + metrics.unknownNotifications + staleDataSources
    + metrics.botRateLimitedJobs + currentInvalidSourceCredentials + currentUnavailableBots;
  const status = failedCount > 0 ? "error"
    : warningCount + metrics.currentCollectorPollFailures > 0 ? "warning" : "unknown";
  return { status, observedAt: summary.observedAt ?? null, metrics, issues };
}

export async function registerHealthRoutes(app: FastifyInstance, deps: { database: MonitorDatabase }): Promise<void> {
  app.get("/api/monitor/notifications", async (request) => {
    const actor = requestActor(request);
    const rows = await deps.database.transaction(storeScope(actor), (tx) => listNotifications(tx, { limit: 200 }));
    return { items: rows.map(buildNotificationListItem) };
  });

  app.get("/api/monitor/health", async (request) => {
    const actor = requestActor(request);
    const data = await deps.database.transaction(storeScope(actor), async (tx) => {
      const summary = await getHealthSummary(tx);
      const recentAudit = await listAudit(tx, { limit: 50 });
      return { summary, recentAudit };
    });
    return buildHealthResponse(data.summary, data.recentAudit);
  });
}
