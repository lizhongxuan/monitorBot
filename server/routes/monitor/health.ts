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
    const number = (key: string) => Number(data.summary[key] ?? 0);
    const failures = number("failedJobs") + number("failedOperations") + number("failedNotifications");
    const pending = number("queuedJobs") + number("openGaps") + number("unknownSubmissions") + number("unknownNotifications");
    const status = failures > 0 ? "error" : pending > 0 ? "warning" : "unknown";
    const issues: Array<{ id: string; title: string; message: string; severity: string; status: string }> = [];
    if (number("failedJobs") > 0) issues.push({ id: "failed-jobs", title: "后台任务失败", message: `${number("failedJobs")} 项任务失败，需查看审计与任务记录。`, severity: "error", status: "FAILED" });
    if (number("failedNotifications") > 0) issues.push({ id: "failed-notifications", title: "通知发送失败", message: `${number("failedNotifications")} 项站内通知失败。`, severity: "error", status: "FAILED" });
    if (number("openGaps") > 0) issues.push({ id: "open-gaps", title: "能力缺口待处理", message: `${number("openGaps")} 项数据/权限/能力缺口仍未关闭。`, severity: "warning", status: "OPEN" });
    if (number("unknownSubmissions") > 0 || number("unknownNotifications") > 0) issues.push({ id: "unknown-results", title: "存在未知回执", message: "外部提交或通知结果未知；系统不会自动假定成功。", severity: "warning", status: "UNKNOWN" });
    issues.push({ id: "bot-connectivity", title: "OpenMausBot 连接", message: "底座连接尚未在此运行进程中验证。", severity: "unknown", status: "UNKNOWN" });
    return {
      status,
      observedAt: data.summary.observedAt,
      metrics: {
        sourceEvents: number("sourceEventCount"),
        latestSourceEventAt: data.summary.latestSourceEventAt ?? null,
        queuedJobs: number("queuedJobs"),
        runningJobs: number("runningJobs"),
        expiredLeases: number("expiredLeases"),
        failedJobs: number("failedJobs"),
        activeOperations: number("activeOperations"),
        unknownBotSubmissions: number("unknownSubmissions"),
        failedOperations: number("failedOperations"),
        pendingNotifications: number("pendingNotifications"),
        failedNotifications: number("failedNotifications"),
        openTickets: number("openTickets"),
        openGaps: number("openGaps"),
        botConnectivity: "UNKNOWN",
        lastAuditAt: data.recentAudit[0]?.occurredAt ?? null,
      },
      issues,
    };
  });
}
