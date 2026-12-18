import { describe, expect, it } from "vitest";
import { orderTimeline } from "./timeline.ts";

const now = Date.parse("2026-12-18T13:58:00+08:00");

describe("timeline order in the revised answer", () => {
  it("sorts within a day and across midnight without detaching sources or inventing precision", () => {
    const first = "- 2026-12-18 09:35｜甲 [来源](https://example.org/1)";
    const next = "- 2026-12-18 09:33｜乙 [来源](https://example.org/2)";
    const day = "- 2026-12-18｜仅日期";
    const text = ["国内动态",next,"- 17小时前｜丙",day,first,"以上为摘要"];
    expect(orderTimeline(text.join("\n"),"desc",now)).toBe([
      "国内动态",first,next,day,"- 约 2026-12-17 20:58（17小时前）｜丙","以上为摘要"
    ].join("\n"));
    expect(orderTimeline([first,next].join("\n"),"asc",now)).toBe([next,first].join("\n"));
  });
  it("handles mixed relative days and hours in one list", () => {
    expect(orderTimeline("- 前天 15:17｜甲\n- 昨天 9:24｜乙\n- 17小时前｜丙","desc",now)).toBe(
      "- 约 2026-12-17 20:58（17小时前）｜丙\n- 2026-12-17 09:24｜乙\n- 2026-12-16 15:17｜甲");
  });
  it("does not move text across different sections", () => {
    const mixed = "- 2026-12-16｜第一条\n另一组\n- 2026-12-18｜第二条";
    expect(orderTimeline(mixed,"desc",now)).toBe(mixed);
  });
});
