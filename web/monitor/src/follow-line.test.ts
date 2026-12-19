// Liveliness v1: the task page's line about a follow-up (TaskView.follow), and a watch failure's tone in the chat.
import { describe, expect, it } from "vitest";
import { followLine } from "./sessions";

describe("followLine", () => {
  const f = { until: "2026-12-18T02:00:00.000Z", untilLabel: "明天 10:00" };
  it("says until when while it holds", () => {
    expect(followLine({ ...f, role: "check" })).toBe("跟进中：到明天 10:00 为止，过了就不再检查");
    expect(followLine({ ...f, role: "result" })).toBe("跟进中：这件的结果依赖同一次交办的检查，到明天 10:00 为止");
  });
  it("does not promise to stop a reused watch", () => {
    const result = { ...f, role: "result" as const, existing: true };
    expect(followLine({...result,chosen:true})).toContain("以你的新选择为准");
    expect(followLine(result)).toBe("跟进到明天 10:00，原检查照常运行");
    expect(followLine({ ...result, ended: "stopped" })).toContain("原检查保留自己的设置");
  });
  it("says why it ended, never offering to resume it", () => {
    expect(followLine({ ...f, role: "check", ended: "deadline" })).toBe("已结束：到了你说的时间，不再跟进");
    expect(followLine({ ...f, role: "result", ended: "stopped" })).toBe("已结束：检查停了，不再跟进");
    expect(followLine({ ...f, role: "result", ended: "changed" })).toBe("已结束：你改了要求，原来的跟进不再算数");
    for (const ended of ["deadline", "stopped", "changed"] as const) expect(followLine({ ...f, role: "check", ended })).not.toMatch(/继续/);
  });
});
