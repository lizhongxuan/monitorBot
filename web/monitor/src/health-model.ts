import type { Health, SourceCheck } from "./types";

export const groups = [
  ["监控检查", {
    activeDataSources: "正在检查的来源", freshDataSources: "按时更新", staleDataSources: "没有按时更新",
    unknownFreshnessDataSources: "还无法判断", sourceEvents: "累计收到的数据", sourceFreshness: "更新情况",
    sourceConnectivity: "数据源连接", credentialValidity: "凭证有效性",
    currentCollectorPollFailures: "最近采集失败", currentInvalidSourceCredentials: "其中凭证无效",
    collectorPollJobs24h: "24 小时采集次数", successfulCollectorPollJobs24h: "成功次数", failedCollectorPollJobs24h: "失败次数",
  }, "sources"],
  ["任务处理", {
    scheduledJobs: "未到期（含限流）",
    oldestReadyJobWaitSeconds: "最长等待", expiredLeases: "任务超时", failedJobs: "失败任务",
    activeOperations: "进行中操作", failedOperations: "失败操作", unknownBotSubmissions: "提交结果待核对",
    failedTasks24h: "24 小时失败任务",
    botConnectivity: "助手连接", currentUnavailableBots: "不可用助手", botRateLimitedJobs: "限流任务",
    botRateLimitEvents24h: "24 小时限流次数", botNextRetryAt: "下次限流重试",
  }, "jobs"],
  ["消息通知", {
    openTickets: "未关闭的异常", openGaps: "待补齐需求", affectedRules: "有未关闭异常的规则",
    pendingNotifications: "待发送", failedNotifications: "发送失败", unknownNotifications: "回执待核对", lastAuditAt: "最近操作记录",
  }, "notifications"],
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
  if (value === "UNKNOWN" && ["credentialValidity","sourceConnectivity","botConnectivity"].includes(key)) return "未确认";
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
    case "UNKNOWN": return "待核对";
    default: return "待核对";
  }
}

/** UI P1-6: failed monitoring operations plus failed tasks, last 24 hours. */
export function failedTotal(metrics: Health["metrics"]) {
  const operations = countOf(metrics, "failedOperations24h");
  const tasks = countOf(metrics, "failedTasks24h");
  return operations == null || tasks == null ? "待核对" : (operations + tasks).toLocaleString("zh-CN");
}

export function countOf(metrics: Health["metrics"], key: string) {
  const raw = metrics[key];
  const value = raw && typeof raw === "object" ? raw.value : raw;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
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
  if (info?.gateway && !info.gateway.recoveredAt) issues.push({ id: "gateway", title: "工具连接待验证", severity: "warning" });
  if (info?.actions.length) issues.push({ id: "actions", title: "有操作需要核对", severity: "warning" });
  if (info?.sends.some(s => s.outcome === "UNKNOWN" || s.outcome === "FAILED"))
    issues.push({ id: "sends", title: "还不确定外部通知是否送达", severity: "warning" });
  const actions = issues.filter(i => i.severity === "error" || i.severity === "warning")
    .sort((a, b) => Number(b.severity === "error") - Number(a.severity === "error"));
  const noSample = issues.some(i => i.id === "unknown-data-freshness");
  const first = actions[0];
  const tone = health.status === "error" || first?.severity === "error" ? "error"
    : health.status === "warning" || first ? "warning"
    : health.status === "healthy" && !issues.length ? "healthy" : "unknown";
  const title = first ? issueTitle(first)
    : tone === "healthy" ? "运行正常" : tone === "error" ? "存在故障"
    : tone === "warning" ? "暂时查不到问题原因" : noSample ? "数据时效待核对" : "检测尚不完整";
  const notes: string[] = [];
  if (noSample) {
    const count = countOf(health.metrics ?? {}, "unknownFreshnessDataSources");
    notes.push((typeof count === "number" && count > 0 ? count + " 个" : "部分") + "数据源缺少刷新周期或采集样本");
  }
  if (!first && !noSample && issues.some(i => i.id === "bot-connectivity" && i.severity === "unknown")) notes.push("助手连接待核对");
  if (!first && !noSample && issues.some(i => i.id === "source-readiness")) notes.push("数据源连接与凭证未全面检测");
  return { title, tone, actions, notes };
}

// Each notice describes a decision or a way to investigate. The same collector
// may be late, incomplete and have invalid credentials. Those counts overlap.
type Destination = "tasks" | "bot" | "gaps" | "receipts" | typeof groups[number][2];
export interface Notice {
  title: string;
  detail: string;
  destination?: Destination;
  record?: string;
  error?: boolean;
  monitor?: string;
  label?: string;
  automatic?: boolean;
}

export function shortTime(value: string) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "时间未知";
  return date.toDateString() === new Date().toDateString()
    ? date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false })
    : localTime(value);
}

export function checkTime(s: SourceCheck) {
  const last = s.lastAt ? (s.poll ? "最近成功 " : "上次收到数据 ") + shortTime(s.lastAt) : "";
  const next = s.state === "paused" ? "" : s.checking ? "正在检查"
    : s.nextAt && Date.parse(s.nextAt) > Date.now() ? "下次检查 " + shortTime(s.nextAt) : "";
  return [last, next].filter(Boolean).join(" · ");
}

function sourceNotice(health: Health, stale: boolean, invalid: boolean, failed: boolean): Notice {
  const m = health.metrics ?? {};
  const affected = (health.sourceChecks ?? []).filter(s => s.state !== "paused" &&
    ((s.state === "late" && stale) || (s.failed && failed) || (s.invalid && invalid)));
  const total = countOf(m, stale ? "staleDataSources" : invalid ? "currentInvalidSourceCredentials" : "currentCollectorPollFailures");
  const one = affected.length === 1 && total === 1 ? affected[0] : undefined;
  const named = one ? "「" + one.name + "」" : total && total >= affected.length ? total + " 个来源" : "部分来源";
  const names = !one && affected.length ? affected.slice(0,2).map(s => s.name).join("、") +
    (affected.length > 2 ? "等" : "") + "。" : "";
  const affectedAuth = countOf(m, "currentInvalidSourceCredentials");
  const again = one?.nextAt && Date.parse(one.nextAt) > Date.now() ? shortTime(one.nextAt) : null;
  if (invalid) return {
    title: named + (stale ? "没有按时更新" : "的授权已失效"),
    detail: names + (stale ? (affectedAuth ? affectedAuth + " 个来源" : "部分来源") + "的授权已失效。" : "") +
      "请重新授权，否则可能收不到新提醒。",
    destination: "sources", record: "credential", label: "查看授权问题",
  };
  if (failed) return {
    title: named + (stale ? "没有按时更新" : "上次检查没成功"),
    detail: names + "可能收不到新提醒。" + (again ? "会在 " + again + " 自动重试。" : "请查看上次检查的记录。"),
    destination: "sources", record: "source", label: "查看失败记录",
  };
  return {
    title: named + (one?.poll ? "没有按时检查" : "没有按时更新"),
    detail: names + (one?.lastAt ? (one.poll ? "上次检查成功是 " : "上次收到数据是 ") + shortTime(one.lastAt) + "。" : "") +
      "新变化可能没有及时提醒。" + (again ? "下次检查在 " + again + "。" : "请确认来源是否仍可用。"),
    destination: "sources", record: "checks", label: "查看受影响的来源",
    ...(one?.collectorId && { monitor: one.collectorId }),
  };
}

export function serviceOverview(health: Health) {
  const summary = healthSummary(health);
  const notices = healthNotices(health, summary.actions);
  const first = notices[0];
  if (first) return { lead: first, rest: notices.slice(1), tone: first.automatic ? "info" : summary.tone };
  const checks = health.sourceChecks ?? [];
  const waiting = checks.filter(s => s.state === "unknown");
  const paused = checks.filter(s => s.state === "paused");
  let lead: Notice;
  if (summary.tone === "error" || summary.tone === "warning") {
    lead = { title: "暂时查不到问题原因", detail: "请刷新后再看最新结果。" };
  } else if (waiting.length || health.issues?.some(i => i.id === "unknown-data-freshness")) {
    const s = waiting.length === 1 ? waiting[0] : undefined;
    lead = { title: s ? "还不确定「" + s.name + "」是否按时更新" : "部分来源还没有足够的检查记录",
      detail: s?.nextAt && Date.parse(s.nextAt) > Date.now() ? "计划在 " + shortTime(s.nextAt) + " 检查，你可以稍后再看。" : "暂时无法判断有没有漏掉新变化。可以先查看来源的检查记录。",
      destination: "sources", record: "checks", ...(s?.collectorId && {monitor:s.collectorId}) };
  } else if (paused.length) {
    const s = paused.length === 1 ? paused[0] : undefined;
    lead = { title: s ? "「" + s.name + "」已暂停" : paused.length + " 项监控已暂停",
      detail: "暂停期间不会检查新变化。想继续接收提醒，可以在监控里恢复。",
      ...(s?.collectorId ? {monitor:s.collectorId} : {destination:"sources",record:"checks"}) };
  } else {
    lead = { title: summary.tone === "healthy" ? "服务运行正常" : "暂时没有发现服务故障",
      detail: checks.length ? "监控按时更新，暂时不用处理。" :
        summary.tone === "healthy" ? "暂时不用处理。" : "部分连接还没有检查记录。" };
  }
  return {lead, rest: [] as Notice[], tone: paused.length || waiting.length ? "info" : summary.tone};
}

export function healthNotices(health: Health, actions: Issue[]): Notice[] {
  const metrics = health.metrics ?? {};
  const has = (id: string) => actions.some(i => i.id === id);
  const n = (key: string, unit: string) => {
    const count = countOf(metrics, key);
    return count == null ? "部分" : count.toLocaleString("zh-CN") + " " + unit;
  };
  const notices = new Map<string, Notice>();
  const add = (key: string, notice: Notice, issue: Issue) => {
    if (!notices.has(key)) notices.set(key, { ...notice, error: issue.severity === "error" });
  };
  for (const issue of actions) {
    switch (issue.id) {
      case "failed-tasks":
        add("tasks", { title: "过去 24 小时有 " + n("failedTasks24h", "个") + "任务未完成", detail: "打开任务查看原因，回到对话可以补充要求或重试。", destination: "tasks" }, issue);
        break;
      case "collector-poll-failures":
      case "source-credentials-invalid":
      case "stale-data-sources": {
        add("sources", sourceNotice(health, has("stale-data-sources"), has("source-credentials-invalid"),
          has("collector-poll-failures")), issue);
        break;
      }
      case "assistant-offline":
      case "bot-connectivity":
        add("assistant", { title: "暂时连不上助手", destination: "bot", detail: has("assistant-offline")
          ? "新任务会先排队，恢复后继续。等助手重新上线后，请再发一次问题。"
          : "请检查助手设置。已经失败的操作不会自动重发。" }, issue);
        break;
      case "failed-operations":
        add("failed", { title: n("failedOperations", "项") + "操作失败", detail: "先看失败原因，确认服务恢复后再重试。", destination: "jobs", record: "failed", label: "查看失败记录" }, issue);
        break;
      case "failed-jobs":
        add("failed-jobs", { title: n("failedJobs", "个") + "后台任务失败", detail: "请查看失败记录，确认哪些工作没完成。", destination: "jobs" }, issue);
        break;
      case "expired-leases":
        add("expired", { title: n("expiredLeases", "个") + "后台任务超时", detail: "任务长时间没有回应。请先看执行记录，避免重复提交。", destination: "jobs" }, issue);
        break;
      case "queued-jobs":
      case "bot-rate-limited":
        add("waiting", { title: has("queued-jobs") ? n("queuedJobs", "个") + "任务正在排队" : "助手正在等候重试", automatic: true,
          detail: [has("queued-jobs") && "最久已等待 " + metric(metrics, "oldestReadyJobWaitSeconds") + "。",
            has("bot-rate-limited") && n("botRateLimitedJobs", "个") + "任务会自动重试，不用重新提交。", !has("bot-rate-limited") && "不用重复提交。"].filter(Boolean).join(""),
          destination: "jobs", record: has("bot-rate-limited") ? "limited" : "due" }, issue);
        break;
      case "open-gaps":
        add("gaps", { title: n("openGaps", "项") + "监控条件待补齐", detail: "补齐缺少的数据或权限后才能继续。", destination: "gaps" }, issue);
        break;
      case "gateway":
        add("gateway", { title: "暂时查不到最新进度", detail: "下次发消息时会重新连接，可查询任务进度确认恢复。", destination: "jobs", record: "gateway" }, issue);
        break;
      case "sends":
        add("sends", { title: "还不确定外部通知是否送达", detail: "请先在接收通知的应用里确认，避免重复发送。", destination: "notifications", record: "sends" }, issue);
        break;
      case "failed-notifications":
      case "unknown-results":
      case "actions": {
        const unknown = issue.id === "unknown-results";
        const notify = !!countOf(metrics, "unknownNotifications");
        const submit = !!countOf(metrics, "unknownBotSubmissions");
        if (issue.id === "failed-notifications" || (unknown && notify))
          add("receipts", { title: has("failed-notifications") ? n("failedNotifications","条") + "通知没发出去" : "还不确定通知是否送达",
            detail: "请先核对发送记录，避免重复发送。", destination: "receipts" }, issue);
        if (issue.id === "actions" || (unknown && (submit || !notify)))
          add("check", { title: "还不确定上次操作是否成功", detail: "请先确认上次操作的结果，避免重复提交。",
            destination: "jobs", record: submit ? "unknown" : "actions" }, issue);
        break;
      }
      default:
        add(issue.id ?? issueTitle(issue), { title: issueTitle(issue), detail: issue.message ?? "" }, issue);
    }
  }
  return [...notices.values()].sort((a,b) => Number(!!a.automatic) - Number(!!b.automatic));
}
