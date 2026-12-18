import type { Health } from "./types";

export const groups = [
  ["数据采集", {
    activeDataSources: "启用的数据源", freshDataSources: "按时更新", staleDataSources: "更新超时",
    unknownFreshnessDataSources: "时效待核对", sourceEvents: "累计采集记录", sourceFreshness: "数据时效",
    sourceConnectivity: "数据源连接", credentialValidity: "凭证有效性",
    currentCollectorPollFailures: "最近采集失败", currentInvalidSourceCredentials: "其中凭证无效",
    collectorPollJobs24h: "24 小时采集次数", successfulCollectorPollJobs24h: "成功次数", failedCollectorPollJobs24h: "失败次数",
  }],
  ["任务与服务", {
    scheduledJobs: "未到期（含限流）",
    oldestReadyJobWaitSeconds: "最长等待", expiredLeases: "任务超时", failedJobs: "失败任务",
    activeOperations: "进行中操作", failedOperations: "失败操作", unknownBotSubmissions: "提交结果待核对",
    failedTasks24h: "24 小时失败任务",
    botConnectivity: "助手连接", currentUnavailableBots: "不可用助手", botRateLimitedJobs: "限流任务",
    botRateLimitEvents24h: "24 小时限流次数", botNextRetryAt: "下次限流重试",
  }],
  ["工单与通知", {
    openTickets: "未关闭工单", openGaps: "待补齐需求", affectedRules: "有未关闭异常的规则",
    pendingNotifications: "待发送", failedNotifications: "发送失败", unknownNotifications: "回执待核对", lastAuditAt: "最近操作记录",
  }],
] as const;

export function localTime(value: unknown) {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) return "暂无记录";
  const date = new Date(value);
  return date.toLocaleString("zh-CN", {
    ...(date.getFullYear() !== new Date().getFullYear() ? { year: "numeric" } : {}),
    month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false,
  });
}

export function metric(metrics: Health["metrics"], key: string) {
  const raw = metrics[key];
  const value = raw && typeof raw === "object" ? raw.value : raw;
  if (key === "botNextRetryAt" && value === null) return "暂无计划";
  if (key.endsWith("At")) return localTime(value);
  if (key === "collectorSuccessRate24h") {
    if (value === null) return "暂无采集";
    const rate = Number(value);
    return (typeof value !== "string" || value.trim() !== "") && Number.isFinite(rate) && rate >= 0 && rate <= 100 ? rate + "%" : "待核对";
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return value.toLocaleString("zh-CN") + (key.endsWith("Seconds") ? " 秒" : "");
  }
  switch (value) {
    case "ONLINE": return "在线";
    case "OFFLINE": return "离线";
    case "INVALID": return "无效";
    case "UNAVAILABLE": return "不可用";
    case "FRESH": return "按时更新";
    case "STALE": return "更新超时";
    case "UNKNOWN": return key === "sourceFreshness" ? "待核对" : "待核对";
    default: return "待核对";
  }
}

/** UI P1-6: failed monitoring operations plus failed tasks, last 24 hours. */
export function failedTotal(metrics: Health["metrics"]) {
  const n = (key: string) => { const raw = metrics[key]; const v = raw && typeof raw === "object" ? raw.value : raw; return typeof v === "number" && Number.isFinite(v) ? v : 0; };
  return (n("failedOperations24h") + n("failedTasks24h")).toLocaleString("zh-CN");
}

type Issue = Health["issues"][number];
export function issueTitle(issue: Issue) {
  if (issue.id === "assistant-offline") return "本机助手服务离线";
  if (issue.id === "failed-tasks") return "有任务没完成";
  if (issue.id === "bot-connectivity") return "助手服务不可用";
  if (issue.id === "queued-jobs") return "有任务等待执行";
  if (issue.id === "expired-leases") return "后台任务超时";
  if (issue.id === "bot-rate-limited") return "助手调用限流";
  if (issue.id === "unknown-results") return "回执待核对";
  return issue.title || "待核对";
}

export function healthSummary(health: Health) {
  // The endpoint always includes readiness notes. They aren't incidents.
  // A missing submission receipt has status UNKNOWN too, but *is* actionable.
  const issues = [...(health.issues ?? [])];
  const info = health.reliability;
  if (info?.gateway && !info.gateway.recoveredAt) issues.push({ title: "工具连接待验证", severity: "warning" });
  if (info?.actions.length || info?.sends.some(s => s.outcome === "UNKNOWN" || s.outcome === "FAILED"))
    issues.push({ title: "有回执需要核对", severity: "warning" });
  const actions = issues.filter(i => i.severity === "error" || i.severity === "warning")
    .sort((a, b) => Number(b.severity === "error") - Number(a.severity === "error"));
  const noSample = issues.some(i => i.id === "unknown-data-freshness");
  const first = actions[0];
  const tone = health.status === "error" || first?.severity === "error" ? "error"
    : health.status === "warning" || first ? "warning"
    : health.status === "healthy" && !issues.length ? "healthy" : "unknown";
  const title = first ? issueTitle(first)
    : tone === "healthy" ? "运行正常" : tone === "error" ? "存在故障"
    : tone === "warning" ? "需要关注" : noSample ? "数据时效待核对" : "检测尚不完整";
  const notes: string[] = [];
  if (noSample) {
    const count = health.metrics?.unknownFreshnessDataSources;
    notes.push((typeof count === "number" && count > 0 ? count + " 个" : "部分") + "数据源缺少刷新周期或采集样本");
  }
  if (!first && !noSample && issues.some(i => i.id === "bot-connectivity" && i.severity === "unknown")) notes.push("助手连接待核对");
  if (!first && !noSample && issues.some(i => i.id === "source-readiness")) notes.push("数据源连接与凭证未全面检测");
  return { title, tone, actions, notes };
}
