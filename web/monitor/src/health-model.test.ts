import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { buildHealthResponse } from "../../../server/routes/monitor/health.ts";
import type { Health } from "./types";
import { HealthBrief, HealthPage } from "./HealthPage";
import { groups, healthSummary, localTime, metric } from "./health-model";

const sample = (overrides: Record<string, unknown> = {}) => buildHealthResponse({
  activeDataSources: 2, freshDataSources: 1, unknownFreshnessDataSources: 1,
  latestSourceEventAt: "2026-12-14T11:15:55.019Z", sourceEventCount: 79,
  scheduledJobs: 1, collectorSuccessRate24h: 100, ...overrides,
}, []) as Health;

it("未探测和数据时效未知不会误报三个故障，也不宣称一切正常", () => {
  const health = sample();
  expect(health.issues).toHaveLength(3);
  expect(healthSummary(health)).toMatchObject({ tone: "unknown", actions: [], title: "数据时效待核对" });
  const props = { health, onOpen: () => {}, revision: 1 };
  for (const component of [HealthBrief, HealthPage]) {
    const view = renderToStaticMarkup(createElement(component, props)).replace(/<[^>]+>/g, "");
    expect(view).not.toMatch(/异常项|sourceEvents|unknown|T11:|activeDataSources|运行正常|OpenMausBot/i);
    expect(view).toContain("100%");
    expect(view).toContain(localTime(health.metrics.latestSourceEventAt));
  }
});

it("待核对回执是需要关注的记录，与未探测状态分开", () => {
  const summary = healthSummary(sample({unknownNotifications: 1}));
  expect(summary.tone).toBe("warning");
  expect(summary.actions.map(i => i.id)).toEqual(["unknown-results"]);
  expect(summary.title).toBe("回执待核对");
});

it("失败优先于排队，保留不可用的助手及过期数据", () => {
  const health = sample({ failedJobs: 1, queuedJobs: 2, currentUnavailableBots: 1, staleDataSources: 1 });
  const summary = healthSummary(health);
  expect(summary).toMatchObject({ title: "后台任务失败", tone: "error" });
  expect(summary.actions.map(i => i.id)).toEqual(["failed-jobs", "stale-data-sources", "queued-jobs", "bot-connectivity"]);
  expect(summary.notes.join("")).not.toContain("助手连接待核对");
});

it("每个现有指标在主区或折叠区有中文名称，原始字段名和无效时间不外露", () => {
  const keys = ["notifications24h", "deliveredNotifications24h", "failedOperations24h", "runningJobs", "queuedJobs", "latestSourceEventAt", "collectorSuccessRate24h",
    ...groups.flatMap(([, fields]) => Object.keys(fields))];
  expect(keys.sort()).toEqual(Object.keys(sample().metrics).sort());
  expect(localTime("broken")).toBe("暂无记录");
  expect(metric({oldestReadyJobWaitSeconds: 0}, "oldestReadyJobWaitSeconds")).toBe("0 秒");
  expect(metric({sourceFreshness: "UNKNOWN"}, "sourceFreshness")).toBe("待核对");
  expect(metric({sourceFreshness: "STALE"}, "sourceFreshness")).toBe("更新超时");
});

it("空采集窗口、0% 和无效成功率不能混淆", () => {
  const rate = (value: number | string | null) => metric({collectorSuccessRate24h: {value}}, "collectorSuccessRate24h");
  expect(rate(null)).toBe("暂无采集");
  expect(rate(0)).toBe("0%");
  expect(rate(99.4)).toBe("99.4%");
  for (const invalid of [-1,101,NaN," "]) expect(rate(invalid)).toBe("待核对");
});
