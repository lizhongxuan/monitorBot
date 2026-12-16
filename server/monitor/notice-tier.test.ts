import { describe, expect, it } from "vitest";
import { pendingAddsUp, pendingLabel, pendingSplit } from "../../web/monitor/src/pending-contract.ts";
import { NOTICE_TIERS, noticeDedupeKey, noticeLine, noticeTier, type NoticeEvent } from "./notice-tier.ts";

const rule = (event: NoticeEvent["event"], version: number | string = 2): NoticeEvent =>
  ({ event, target: { type: "rule", id: "r-1", name: "支付失败" }, version });

describe("D1 告知分档", () => {
  it("follows the plan's table: background work is told as NOTICE, progress and retries only go to the audit", () => {
    for (const e of ["AUTO_REPAIR", "AUTO_CHANGE", "REVOKED", "REWORK", "MONI_ANSWERED", "TRIAGE_UNKNOWN", "TRIAGE_LIMIT", "LESSON_RETIRED"] as const)
      expect(noticeTier(e), e).toEqual({ tier: "tell", route: "NOTICE" });
    expect(noticeTier("ALERT_HIT").route).toBe("ALERT");
    expect(noticeTier("TASK_RESULT").route).toBe("RESULT");
    expect(noticeTier("DECISION_NEEDED").route).toBe("DECISION");
    for (const e of ["PROGRESS", "AUTO_RETRY", "RECOVERY_NO_GAP", "TRIAGE_PASS"] as const) expect(noticeTier(e), e).toEqual({ tier: "silent", route: "AUDIT" });
    expect(Object.keys(NOTICE_TIERS)).toHaveLength(18);
  });
  it("an unknown event is told, never dropped", () => {
    expect(noticeTier("SOMETHING_NEW" as never)).toEqual({ tier: "tell", route: "NOTICE" });
  });
  it("builds the line from a template, names the thing, counts merges and points at waiting cards (定法 4)", () => {
    expect(noticeLine(rule("AUTO_REPAIR"))).toBe("自动修好了规则「支付失败」");
    expect(noticeLine(rule("AUTO_REPAIR"), 3)).toBe("自动修好了规则「支付失败」（共 3 次）");
    expect(noticeLine({ event: "MONI_ANSWERED", target: { type: "task", id: "t-1", name: "写周报" }, version: 1 }, 2)).toBe("任务「写周报」里替你答了 2 个问题");
    expect(noticeLine({ event: "LESSON_RETIRED", target: { type: "bot", id: "b-1", name: "订单导出" }, version: "l-1" }))
      .toBe("子 Bot「订单导出」的改进档案去掉了 1 条：连续 30 个同类活没再犯");
    expect(noticeLine(rule("AUTO_REPAIR"), 1, 1)).toBe("自动修好了规则「支付失败」；另有 1 件要你决定");
    expect(noticeLine({ event: "REWORK", target: { type: "bot", id: "abcdef123456" }, version: 1 })).toBe("子 Bot「abcdef12」没过验收，已让子 Bot 返工");
    expect(noticeLine({ event: "AUTO_REPAIR", target: { type: "rule", id: "x", name: "长".repeat(400) }, version: 1 }).length).toBeLessThanOrEqual(300);
  });
  it("dedupes on thing + event + version", () => {
    expect(noticeDedupeKey(rule("AUTO_REPAIR", 2))).toBe("notice:rule:r-1:AUTO_REPAIR:v2");
    expect(noticeDedupeKey(rule("AUTO_REPAIR", 2))).toBe(noticeDedupeKey(rule("AUTO_REPAIR", 2)));
    expect(noticeDedupeKey(rule("AUTO_REPAIR", 3))).not.toBe(noticeDedupeKey(rule("AUTO_REPAIR", 2)));
    expect(noticeDedupeKey(rule("AUTO_CHANGE", 2))).not.toBe(noticeDedupeKey(rule("AUTO_REPAIR", 2)));
  });
});

describe("D1 等你决定计数", () => {
  it("the total is the sum of the four parts; bad parts count as 0", () => {
    const p = pendingSplit({ main: 1, tasks: 4, anomalies: 8, monitors: 3 });
    expect(p.total).toBe(16);
    expect(pendingAddsUp(p)).toBe(true);
    expect(pendingSplit({ main: -1, tasks: Number.NaN, anomalies: 1.5, monitors: 2 })).toEqual({ main: 0, tasks: 0, anomalies: 0, monitors: 2, total: 2 });
    expect(pendingAddsUp({ main: 1, tasks: 1, anomalies: 1, monitors: 1, total: 5 })).toBe(false);
  });
  it("labels the split in the design's order, with 等你决定 as the only wording", () => {
    const label = pendingLabel(pendingSplit({ main: 1, tasks: 4, anomalies: 8, monitors: 3 }));
    expect(label).toBe("一共 16 件等你决定：任务 4 + 异常 8 + 监控 3 + moni 要你定的 1");
    expect(pendingLabel(pendingSplit({ main: 1, tasks: 0, anomalies: 0, monitors: 0 }), "小助")).toBe("一共 1 件等你决定：任务 0 + 异常 0 + 监控 0 + 小助 要你定的 1");
    expect(label).not.toMatch(/待你确认|待确认/);
  });
});
