import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { buildHealthResponse } from "../../../server/routes/monitor/health.ts";
import type { Health } from "./types";
import { HealthBrief, HealthPage } from "./HealthPage";
import { failedTotal, groups, healthNotices, healthSummary, serviceOverview, localTime, metric } from "./health-model";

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

it("超时、采集不全和凭证失效共用一个来源入口，重叠的计数不相加", () => {
  const health = sample({ staleDataSources: 2, currentCollectorPollFailures: 1, currentInvalidSourceCredentials: 1 });
  const notices = healthNotices(health, healthSummary(health).actions);
  expect(notices).toHaveLength(1);
  expect(notices[0]).toMatchObject({
    title: "2 个来源没有按时更新", detail: expect.stringContaining("1 个来源的授权已失效"),
    destination: "sources", record: "credential",
  });
});

it("通知投递与操作提交分别核对，已知失败优先，不重复显示相同回执入口", () => {
  const health = sample({ failedNotifications: 1, unknownNotifications: 2, unknownSubmissions: 1 });
  const notices = healthNotices(health, healthSummary(health).actions);
  expect(notices).toMatchObject([{ destination: "receipts", error: true }, { destination: "jobs", record: "unknown" }]);
});

it("没有失败记录和没有统计结果是两种状态", () => {
  expect(failedTotal({ failedTasks24h: 0, failedOperations24h: { value: 0 } })).toBe("0");
  expect(failedTotal({ failedTasks24h: 0 })).toBe("待核对");
  expect(failedTotal({ failedTasks24h: null, failedOperations24h: 1 })).toBe("待核对");
});

it("服务状态默认只展开结论，任务入口跟随权限，通知回执仅在需要核对时提示", () => {
  const health = buildHealthResponse({ scheduledJobs: 2 }, [], { failedTasks24h: 1 }) as Health;
  const render = (canChat: boolean) => renderToStaticMarkup(createElement(HealthPage, {
    health, onOpen: () => {}, revision: 1, canChat, receipts: () => {},
  }));
  const view = render(true);
  expect(view).toContain('href="#tasks/failed"');
  expect(render(false)).not.toContain("#tasks/failed");
  expect(view).not.toMatch(/查看回执|查看通知回执|<details[^>]* open/);
  expect(view.match(/data-section=/g)).toHaveLength(3);
  expect(view).toContain("暂无采集");
  expect(view).toContain("没有需要发送的通知");
});

const branch = {
  name: "项目发布记录", collectorId: "test-collector", poll: true,
  checking: false, failed: false, invalid: false, lastAt: "2026-12-14T09:00:00.000Z", nextAt: null,
};

it("标题说明哪个监控漏检，告诉用户影响、上次成功时间和直达入口", () => {
  const health = sample({ staleDataSources: 1 });
  health.sourceChecks = [{ ...branch, state: "late" }];
  const { lead, rest } = serviceOverview(health);
  expect(rest).toHaveLength(0);
  expect(lead.title).toBe("「项目发布记录」没有按时检查");
  expect(lead.detail).toContain("上次检查成功");
  expect(lead.detail).toContain("新变化可能没有及时提醒");
  const view = renderToStaticMarkup(createElement(HealthPage, { health, revision: 1, onOpen() {} }));
  expect(view.split("</header>")[0]).toContain('href="#monitors/rules/test-collector"');
  expect(view.match(/#monitors\/rules\/test-collector/g)).toHaveLength(1);
  expect(view).not.toContain("项需要关注");
});

it("主动暂停和等待首次检查均不作为故障，不承诺尚未确认的结果", () => {
  const health = sample({ unknownFreshnessDataSources: 0 });
  health.sourceChecks = [{ ...branch, state: "paused" }];
  expect(serviceOverview(health)).toMatchObject({ tone: "info", lead: { title: "「项目发布记录」已暂停", monitor: branch.collectorId } });
  health.sourceChecks = [{ ...branch, state: "unknown", lastAt: null, nextAt: new Date(Date.now()+60000).toISOString() }];
  const { lead } = serviceOverview(health);
  expect(lead.title).toContain("还不确定");
  expect(lead.detail).toContain("计划在");
});

it("已有自动重试时间时不让用户重复提交，优先展示需要用户处理的问题", () => {
  const health = sample({ queuedJobs: 1, currentCollectorPollFailures: 1, botRateLimitedJobs: 1 });
  health.sourceChecks = [{ ...branch, state:"fresh", failed:true, nextAt:new Date(Date.now()+60000).toISOString() }];
  const { lead, rest } = serviceOverview(health);
  expect(lead.title).toBe("「项目发布记录」上次检查没成功");
  expect(lead.detail).toContain("自动重试");
  expect(rest).toMatchObject([{ automatic:true, detail:expect.stringContaining("不用重新提交") }]);
});
