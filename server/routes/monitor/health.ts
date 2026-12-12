import type { FastifyInstance } from "fastify";

import type { MonitorDatabase } from "../../monitor/store/database.ts";
import { getHealthSummary, listAudit, listNotifications } from "../../monitor/store/repositories.ts";
import { requestActor, storeScope } from "./shared.ts";

function textSummary(value: unknown): string {
  if (typeof value === "string") return value.slice(0, 500);
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const summary = (value as Record<string, unknown>).summary;
    if (typeof summary === "string") return summary.slice(0, 500);
  }
  return "监控通知";
}

type HealthIssue = { id: string; title: string; message: string; severity: "error" | "warning" | "unknown"; status: string };

function count(summary: Record<string, unknown>, key: string): number {
  const value = Number(summary[key] ?? 0);
  return Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

/** Build the operator-facing health view from scoped, persisted metrics only. */
export function buildHealthResponse(
  summary: Record<string, unknown>,
  recentAudit: Record<string, unknown>[],
) {
  const metrics = {
    sourceEvents: count(summary, "sourceEventCount"),
    latestSourceEventAt: summary.latestSourceEventAt ?? null,
    queuedJobs: count(summary, "queuedJobs"),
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
    // The API process has no verified Bot health probe; do not infer connectivity from configuration.
    botConnectivity: "UNKNOWN" as const,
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
  if (metrics.expiredLeases > 0) issues.push({
    id: "expired-leases", title: "后台任务租约已过期",
    message: `${metrics.expiredLeases} 项运行中任务的租约已过期；检查 Worker 是否存活及任务是否被重新领取。`,
    severity: "warning", status: "EXPIRED",
  });
  if (metrics.queuedJobs > 0) issues.push({
    id: "queued-jobs", title: "后台任务排队中",
    message: `${metrics.queuedJobs} 项任务正在排队。未配置等待时长阈值，单凭数量不能判定为处理故障。`,
    severity: "warning", status: "QUEUED",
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
  issues.push({
    id: "bot-connectivity", title: "OpenMausBot 连接",
    message: "当前 API 进程没有执行 Bot 健康探测；连接状态未知。", severity: "unknown", status: "UNKNOWN",
  });

  const failedCount = metrics.failedJobs + metrics.failedOperations + metrics.failedNotifications;
  const warningCount = metrics.expiredLeases + metrics.queuedJobs + metrics.openGaps
    + metrics.unknownBotSubmissions + metrics.unknownNotifications;
  const status = failedCount > 0 ? "error" : warningCount > 0 ? "warning" : "unknown";
  return { status, observedAt: summary.observedAt ?? null, metrics, issues };
}

export async function registerHealthRoutes(app: FastifyInstance, deps: { database: MonitorDatabase }): Promise<void> {
  app.get("/api/monitor/notifications", async (request) => {
    const actor = requestActor(request);
    const rows = await deps.database.transaction(storeScope(actor), (tx) => listNotifications(tx, { limit: 200 }));
    return {
      items: rows.map((row) => ({
        id: row.id,
        eventId: row.eventId,
        title: textSummary(row.summary),
        status: row.status === "SENDING" || row.status === "SILENCED" ? "PENDING" : row.status,
        createdAt: row.createdAt,
      })),
    };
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
