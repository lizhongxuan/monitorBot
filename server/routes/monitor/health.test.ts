import { describe, expect, it } from "vitest";

import { buildHealthResponse, buildNotificationListItem, latencyRow } from "./health.ts";

function summary(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    observedAt: "2026-12-13T00:00:00.000Z",
    sourceEventCount: 4,
    latestSourceEventAt: "2026-12-12T23:59:00.000Z",
    activeDataSources: 0,
    freshDataSources: 0,
    staleDataSources: 0,
    unknownFreshnessDataSources: 0,
    collectorPollJobs24h: 0,
    successfulCollectorPollJobs24h: 0,
    failedCollectorPollJobs24h: 0,
    collectorSuccessRate24h: null,
    currentCollectorPollFailures: 0,
    currentInvalidSourceCredentials: 0,
    queuedJobs: 0,
    scheduledJobs: 0,
    oldestReadyJobWaitSeconds: 0,
    botRateLimitedJobs: 0,
    botRateLimitEvents24h: 0,
    botNextRetryAt: null,
    currentUnavailableBots: 0,
    runningJobs: 0,
    expiredLeases: 0,
    failedJobs: 0,
    activeOperations: 0,
    unknownSubmissions: 0,
    failedOperations: 0,
    pendingNotifications: 0,
    failedNotifications: 0,
    unknownNotifications: 0,
    openTickets: 0,
    openGaps: 0,
    affectedRules: 0,
    ...overrides,
  };
}

describe("monitor health response", () => {
  it("keeps ordinary running work visible without calling it a failure", () => {
    const health = buildHealthResponse(summary({ runningJobs: 2, activeOperations: 3 }), []);

    expect(health.metrics).toMatchObject({ runningJobs: 2, activeOperations: 3 });
    expect(health.status).toBe("unknown");
    expect(health.issues.map((issue) => issue.id)).toEqual(["bot-connectivity", "source-readiness"]);
  });

  it("surfaces queued work and expired leases as actionable warnings", () => {
    const health = buildHealthResponse(summary({ queuedJobs: 5, expiredLeases: 1 }), []);

    expect(health.status).toBe("warning");
    expect(health.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "queued-jobs", status: "QUEUED", severity: "warning" }),
      expect.objectContaining({ id: "expired-leases", status: "EXPIRED", severity: "warning" }),
    ]));
    expect(health.issues.find((issue) => issue.id === "queued-jobs")?.message)
      .toContain("单凭数量不能判定为处理故障");
  });

  it("reports future scheduled tasks separately from ready queue backlog", () => {
    const health = buildHealthResponse(summary({ scheduledJobs: 3 }), []);

    expect(health.metrics).toMatchObject({ queuedJobs: 0, scheduledJobs: 3, oldestReadyJobWaitSeconds: 0 });
    expect(health.issues.some((issue) => issue.id === "queued-jobs")).toBe(false);
  });

  it("reports collection success, queue wait, Bot throttling and affected rules from persisted metrics", () => {
    const health = buildHealthResponse(summary({
      collectorPollJobs24h: 3,
      successfulCollectorPollJobs24h: 2,
      failedCollectorPollJobs24h: 1,
      collectorSuccessRate24h: "66.7",
      queuedJobs: 2,
      scheduledJobs: 3,
      oldestReadyJobWaitSeconds: 45,
      botRateLimitedJobs: 1,
      botRateLimitEvents24h: 4,
      botNextRetryAt: "2026-12-13T01:00:00.000Z",
      affectedRules: 2,
    }), []);

    expect(health.metrics).toMatchObject({
      collectorPollJobs24h: 3,
      successfulCollectorPollJobs24h: 2,
      failedCollectorPollJobs24h: 1,
      collectorSuccessRate24h: 66.7,
      oldestReadyJobWaitSeconds: 45,
      botRateLimitedJobs: 1,
      botRateLimitEvents24h: 4,
      botNextRetryAt: "2026-12-13T01:00:00.000Z",
      affectedRules: 2,
    });
    expect(health.issues).toContainEqual(expect.objectContaining({
      id: "bot-rate-limited",
      status: "RATE_LIMITED",
      severity: "warning",
    }));
  });

  it("surfaces a current collector failure but clears the issue after the next successful poll", () => {
    const failed = buildHealthResponse(summary({
      collectorPollJobs24h: 2,
      successfulCollectorPollJobs24h: 1,
      failedCollectorPollJobs24h: 1,
      collectorSuccessRate24h: "50.0",
      currentCollectorPollFailures: 1,
    }), []);
    expect(failed.status).toBe("warning");
    expect(failed.issues).toContainEqual(expect.objectContaining({
      id: "collector-poll-failures",
      status: "SOURCE_UNAVAILABLE",
      severity: "warning",
      message: expect.stringContaining("后续轮询将继续尝试"),
    }));

    const recovered = buildHealthResponse(summary({
      collectorPollJobs24h: 2,
      successfulCollectorPollJobs24h: 1,
      failedCollectorPollJobs24h: 1,
      collectorSuccessRate24h: "50.0",
      currentCollectorPollFailures: 0,
    }), []);
    expect(recovered.status).toBe("unknown");
    expect(recovered.metrics.failedCollectorPollJobs24h).toBe(1);
    expect(recovered.issues).not.toContainEqual(expect.objectContaining({ id: "collector-poll-failures" }));
  });

  it("treats failed operations as errors and keeps their count distinct from failed jobs", () => {
    const health = buildHealthResponse(summary({ failedJobs: 1, failedOperations: 2, failedNotifications: 1 }), []);

    expect(health.status).toBe("error");
    expect(health.metrics).toMatchObject({ failedJobs: 1, failedOperations: 2, failedNotifications: 1 });
    expect(health.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "failed-jobs", status: "FAILED", severity: "error" }),
      expect.objectContaining({ id: "failed-operations", status: "FAILED", severity: "error" }),
      expect.objectContaining({ id: "failed-notifications", status: "FAILED", severity: "error" }),
    ]));
  });

  it("reports unprobed source, credential, and freshness state as unknown", () => {
    const health = buildHealthResponse(summary(), []);

    expect(health.metrics).toMatchObject({
      sourceConnectivity: "UNKNOWN",
      credentialValidity: "UNKNOWN",
      sourceFreshness: "UNKNOWN",
    });
    expect(health.issues).toContainEqual(expect.objectContaining({
      id: "source-readiness",
      severity: "unknown",
      status: "UNKNOWN",
      message: expect.stringContaining("连接与凭证状态保持未知"),
    }));
  });

  it("reports only explicit current source credential failures as invalid", () => {
    const health = buildHealthResponse(summary({ currentInvalidSourceCredentials: 2 }), []);

    expect(health.status).toBe("warning");
    expect(health.metrics).toMatchObject({ currentInvalidSourceCredentials: 2, credentialValidity: "INVALID" });
    expect(health.issues).toContainEqual(expect.objectContaining({
      id: "source-credentials-invalid",
      severity: "warning",
      status: "INVALID",
      message: expect.stringContaining("2 个采集器最近一次轮询明确因凭证无效失败"),
    }));
  });

  it("reports only persisted explicit Bot service failures as unavailable", () => {
    const health = buildHealthResponse(summary({ currentUnavailableBots: 2 }), []);

    expect(health.status).toBe("warning");
    expect(health.metrics).toMatchObject({ currentUnavailableBots: 2, botConnectivity: "UNAVAILABLE" });
    expect(health.issues).toContainEqual(expect.objectContaining({
      id: "bot-connectivity",
      severity: "warning",
      status: "UNAVAILABLE",
      message: expect.stringContaining("已经失败的操作不会自动重发"),
    }));
  });

  it("computes source freshness from each configured refresh period", () => {
    const fresh = buildHealthResponse(summary({
      activeDataSources: 2,
      freshDataSources: 2,
    }), []);
    expect(fresh.metrics).toMatchObject({ sourceFreshness: "FRESH", freshDataSources: 2, staleDataSources: 0 });
    expect(fresh.issues).not.toContainEqual(expect.objectContaining({ id: "stale-data-sources" }));

    const stale = buildHealthResponse(summary({
      activeDataSources: 2,
      freshDataSources: 1,
      staleDataSources: 1,
    }), []);
    expect(stale.metrics.sourceFreshness).toBe("STALE");
    expect(stale.status).toBe("warning");
    expect(stale.issues).toContainEqual(expect.objectContaining({
      id: "stale-data-sources",
      status: "STALE",
      severity: "warning",
    }));

    const unknown = buildHealthResponse(summary({
      activeDataSources: 2,
      freshDataSources: 1,
      unknownFreshnessDataSources: 1,
    }), []);
    expect(unknown.metrics.sourceFreshness).toBe("UNKNOWN");
    expect(unknown.issues).toContainEqual(expect.objectContaining({ id: "unknown-data-freshness", status: "UNKNOWN" }));
  });

  it("reports unknown external results without assuming completion", () => {
    const health = buildHealthResponse(summary({ unknownSubmissions: 1, unknownNotifications: 2 }), []);

    expect(health.status).toBe("warning");
    expect(health.metrics).toMatchObject({ unknownBotSubmissions: 1, unknownNotifications: 2 });
    expect(health.issues).toContainEqual(expect.objectContaining({ id: "unknown-results", status: "UNKNOWN" }));
    expect(health.metrics.botConnectivity).toBe("UNKNOWN");
  });

  it("preserves scoped timestamps and normalizes invalid counts without claiming Bot health", () => {
    const auditAt = "2026-12-13T00:01:00.000Z";
    const health = buildHealthResponse(summary({ queuedJobs: Number.NaN, sourceEventCount: "8" }), [{ occurredAt: auditAt }]);

    expect(health.observedAt).toBe("2026-12-13T00:00:00.000Z");
    expect(health.metrics).toMatchObject({ sourceEvents: 8, queuedJobs: 0, lastAuditAt: auditAt, botConnectivity: "UNKNOWN" });
    expect(health.status).toBe("unknown");
    expect(health.issues).toContainEqual(expect.objectContaining({ id: "bot-connectivity", severity: "unknown" }));
  });
});

describe("notification list response", () => {
  const baseNotification = {
    id: "notification-1",
    channel: "in-app",
    eventId: "event-1",
    eventTitle: "Release event",
    objectType: "release",
    objectRef: "release-42",
    severity: "HIGH",
    verdictReason: "The release is missing one change.",
    summary: { summary: "Confirmed risk", reason: "Candidate is missing the change.", evidenceAt: "2026-12-13T00:00:00.000Z" },
    createdAt: "2026-12-13T00:01:00.000Z",
  };

  it("returns event context and an authorized detail target with bounded reason and valid timestamps", () => {
    expect(buildNotificationListItem({ ...baseNotification, status: "DELIVERED" })).toEqual({
      id: "notification-1",
      eventId: "event-1",
      title: "Confirmed risk",
      objectType: "release",
      objectRef: "release-42",
      severity: "HIGH",
      reason: "Candidate is missing the change.",
      evidenceAt: "2026-12-13T00:00:00.000Z",
      detailsAvailable: true,
      channel: "站内通知",
      kind: "RISK_ALERT",
      status: "DELIVERED",
      createdAt: "2026-12-13T00:01:00.000Z",
    });
    expect(buildNotificationListItem({ ...baseNotification, eventId: null, status: "FAILED", createdAt: "invalid" }))
      .toMatchObject({ detailsAvailable: false, eventId: "", status: "FAILED", createdAt: null });
  });

  it("076: says which kind of notice it was (风险告警 / 人工复核提醒 / 恢复通知), stored or from the summary", () => {
    expect(buildNotificationListItem({ ...baseNotification, status: "DELIVERED", kind: "REVIEW_REMINDER" }).kind).toBe("REVIEW_REMINDER");
    expect(buildNotificationListItem({ ...baseNotification, status: "DELIVERED", summary: { outcome: "UNKNOWN" } }).kind).toBe("REVIEW_REMINDER");
    expect(buildNotificationListItem({ ...baseNotification, status: "DELIVERED", summary: { notificationKind: "RECOVERY", outcome: "PASS" } }).kind).toBe("RECOVERY");
    expect(buildNotificationListItem({ ...baseNotification, status: "DELIVERED", kind: "bogus", summary: { outcome: "RISK" } }).kind).toBe("RISK_ALERT");
  });

  it("design 发现与送达时延: 发生 → 发现 and 发现 → 通知 from the stored stage times; a missing time says why", () => {
    const row = latencyRow({ eventId: "e1", title: "候选版本遗漏修复", cadenceSeconds: 300, collectorVersionId: "c1", status: "DELIVERED",
      happenedAt: "2026-12-17T01:41:50Z", receivedAt: "2026-12-17T01:41:52Z", triggeredAt: "2026-12-17T01:41:54Z",
      judgedAt: "2026-12-17T01:42:00Z", deliveredAt: "2026-12-17T01:42:02Z", shownAt: null });
    expect(row).toMatchObject({ mode: "定时 5 分钟", occurToFindMs: 4000, findToNotifyMs: 8000, missing: [] });
    const old = latencyRow({ eventId: "e2", title: "旧", collectorVersionId: "c1", status: "PENDING", happenedAt: null, receivedAt: null,
      triggeredAt: "2026-12-17T01:00:00Z", judgedAt: null, deliveredAt: null });
    expect(old).toMatchObject({ mode: "对方推送", occurToFindMs: null, findToNotifyMs: null });
    expect(old.missing).toEqual(["来源没给发生时间，算不出发生 → 发现", "还没送达", "这条异常不是从数据来源采集的（旧数据没有采集时间）"]);
  });

  it("keeps sending, unknown, failed, and silenced statuses distinct", () => {
    expect(buildNotificationListItem({ ...baseNotification, status: "SENDING" }).status).toBe("PENDING");
    expect(buildNotificationListItem({ ...baseNotification, status: "FAILED" }).status).toBe("FAILED");
    expect(buildNotificationListItem({ ...baseNotification, status: "UNKNOWN" }).status).toBe("UNKNOWN");
    expect(buildNotificationListItem({ ...baseNotification, status: "SILENCED" }).status).toBe("SILENCED");
  });
});
