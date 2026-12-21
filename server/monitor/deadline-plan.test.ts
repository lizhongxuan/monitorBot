import { describe, expect, it } from "vitest";
import { planDeadlines } from "./deadline-plan.ts";

describe("OPT-05 倒推排期与可行性计算 (planDeadlines)", () => {
  const baseSteps = [
    { id: "merge", label: "汇总核对", durationMinutes: 15 },
    { id: "print", label: "打印装订", durationMinutes: 30, dependsOn: ["merge"] },
  ];

  it("3A: 14:00 发现最早 15:40 才能拿到材料，后续 45 分钟 -> 16:25 晚于 16:00，立即判 impossible", () => {
    const plan = planDeadlines({
      targetAt: "2026-12-21T16:00:00+08:00",
      timezone: "Asia/Shanghai",
      now: "2026-12-21T14:00:00+08:00",
      earliestEvidenceAt: "2026-12-21T15:40:00+08:00",
      steps: baseSteps,
    });

    expect(plan.status).toBe("impossible");
    expect(plan.criticalPathMinutes).toBe(45);
    expect(plan.criticalPathStepIds).toEqual(["merge", "print"]);
    expect(plan.latestActionAt).toBe("2026-12-21T15:15:00+08:00");
    expect(plan.earliestFinishAt).toBe("2026-12-21T16:25:00+08:00");
    expect(plan.shortfallMinutes).toBe(25);
    expect(plan.slackMinutes).toBe(-25);
    expect(plan.missingDurations).toEqual([]);
  });

  it("3B: 最早 14:40 拿到材料，后续 45 分钟 -> 15:25 早于 16:00，判 feasible 不误报", () => {
    const plan = planDeadlines({
      targetAt: "2026-12-21T16:00:00+08:00",
      timezone: "Asia/Shanghai",
      now: "2026-12-21T14:00:00+08:00",
      earliestEvidenceAt: "2026-12-21T14:40:00+08:00",
      nextCheckAt: "2026-12-21T14:45:00+08:00",
      steps: baseSteps,
    });

    expect(plan.status).toBe("feasible");
    expect(plan.criticalPathMinutes).toBe(45);
    expect(plan.latestActionAt).toBe("2026-12-21T15:15:00+08:00");
    expect(plan.earliestFinishAt).toBe("2026-12-21T15:25:00+08:00");
    expect(plan.slackMinutes).toBe(35);
    expect(plan.shortfallMinutes).toBe(0);
  });

  it("3C: 缺少打印耗时时不编造最晚行动时间，返回 unknown_duration 并列出可立即执行的步骤", () => {
    const plan = planDeadlines({
      targetAt: "2026-12-21T16:00:00+08:00",
      timezone: "Asia/Shanghai",
      now: "2026-12-21T14:00:00+08:00",
      earliestEvidenceAt: "2026-12-21T14:40:00+08:00",
      steps: [
        { id: "prep", label: "准备汇总模板", durationMinutes: 10, canRunWithoutEvidence: true },
        { id: "merge", label: "汇总核对", durationMinutes: 15, dependsOn: ["prep"] },
        { id: "print", label: "打印装订", durationMinutes: null, dependsOn: ["merge"] },
      ],
    });

    expect(plan.status).toBe("unknown_duration");
    expect(plan.latestActionAt).toBeNull();
    expect(plan.earliestFinishAt).toBeNull();
    expect(plan.criticalPathMinutes).toBeNull();
    expect(plan.missingDurations).toEqual([{ id: "print", label: "打印装订" }]);
    expect(plan.readyNowSteps).toEqual([{ id: "prep", label: "准备汇总模板" }]);
  });

  it("当前时间已到最晚行动时间，或下次检查晚于最晚行动时间时判 at_risk", () => {
    const dueNow = planDeadlines({
      targetAt: "2026-12-21T16:00:00+08:00",
      timezone: "Asia/Shanghai",
      now: "2026-12-21T15:15:00+08:00",
      steps: baseSteps,
    });
    expect(dueNow.status).toBe("at_risk");
    expect(dueNow.slackMinutes).toBe(0);

    const lateCheck = planDeadlines({
      targetAt: "2026-12-21T16:00:00+08:00",
      timezone: "Asia/Shanghai",
      now: "2026-12-21T14:00:00+08:00",
      nextCheckAt: "2026-12-21T15:20:00+08:00",
      steps: baseSteps,
    });
    expect(lateCheck.status).toBe("at_risk");
    expect(lateCheck.latestActionAt).toBe("2026-12-21T15:15:00+08:00");
  });

  it("支持并行分支关键路径计算，以及无须等待证据的前置准备步骤", () => {
    const plan = planDeadlines({
      targetAt: "2026-12-21T16:00:00+08:00",
      timezone: "Asia/Shanghai",
      now: "2026-12-21T14:00:00+08:00",
      earliestEvidenceAt: "2026-12-21T14:30:00+08:00",
      steps: [
        { id: "prep", label: "准备封面", durationMinutes: 20, canRunWithoutEvidence: true },
        { id: "branch_short", label: "短分支校对", durationMinutes: 10 },
        { id: "branch_long", label: "长分支核算", durationMinutes: 35 },
        { id: "pack", label: "装订交付", durationMinutes: 15, dependsOn: ["prep", "branch_short", "branch_long"] },
      ],
    });

    expect(plan.status).toBe("feasible");
    expect(plan.criticalPathMinutes).toBe(50); // max(20, 10, 35) + 15 = 50
    expect(plan.criticalPathStepIds).toEqual(["branch_long", "pack"]);
    expect(plan.latestActionAt).toBe("2026-12-21T15:10:00+08:00");
    // prep finishes at 14:20, branch_long starts at 14:30 and finishes at 15:05, pack finishes at 15:20
    expect(plan.earliestFinishAt).toBe("2026-12-21T15:20:00+08:00");
    expect(plan.slackMinutes).toBe(40);
    expect(plan.readyNowSteps).toEqual([{ id: "prep", label: "准备封面" }]);
  });

  it("安全检测循环依赖，不死循环且不抛出未处理异常", () => {
    const plan = planDeadlines({
      targetAt: "2026-12-21T16:00:00+08:00",
      timezone: "Asia/Shanghai",
      now: "2026-12-21T14:00:00+08:00",
      steps: [
        { id: "a", label: "步骤A", durationMinutes: 10, dependsOn: ["b"] },
        { id: "b", label: "步骤B", durationMinutes: 20, dependsOn: ["a"] },
      ],
    });

    expect(plan.status).toBe("cycle");
    expect(plan.cycleStepIds).toEqual(["a", "b"]);
    expect(plan.latestActionAt).toBeNull();
  });

  it("按指定时区输出并正确处理跨时区与夏令时，拒绝无时区时间戳或非法时区", () => {
    const utcPlan = planDeadlines({
      targetAt: "2026-12-21T08:00:00Z",
      timezone: "UTC",
      now: "2026-12-21T06:00:00Z",
      steps: baseSteps,
    });
    expect(utcPlan.latestActionAt).toBe("2026-12-21T07:15:00+00:00");

    const nyDstPlan = planDeadlines({
      targetAt: new Date("2026-07-01T20:00:00Z"), // 16:00 EDT (-04:00)
      timezone: "America/New_York",
      now: new Date("2026-07-01T18:00:00Z"), // 14:00 EDT (-04:00)
      steps: baseSteps,
    });
    expect(nyDstPlan.targetAt).toBe("2026-07-01T16:00:00-04:00");
    expect(nyDstPlan.latestActionAt).toBe("2026-07-01T15:15:00-04:00");

    expect(() =>
      planDeadlines({
        targetAt: "2026-12-21T16:00:00", // missing tz
        timezone: "Asia/Shanghai",
        now: "2026-12-21T14:00:00+08:00",
        steps: baseSteps,
      }),
    ).toThrow();

    expect(() =>
      planDeadlines({
        targetAt: "2026-12-21T16:00:00+08:00",
        timezone: "Invalid/Timezone",
        now: "2026-12-21T14:00:00+08:00",
        steps: baseSteps,
      }),
    ).toThrow();
  });
});
