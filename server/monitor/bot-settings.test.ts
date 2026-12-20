import { describe, expect, it } from "vitest";
import { upkeepSlot } from "./bot-settings.ts";

describe("local owner maintenance", () => {
  it("uses the most recent elapsed 03:00 boundary, including the year change", () => {
    const before = new Date(2027, 0, 1, 2, 59, 59);
    expect(upkeepSlot(before, "night")).toEqual(new Date(2026, 11, 31, 3));
    expect(upkeepSlot(new Date(2027, 0, 1, 3), "night")).toEqual(new Date(2027, 0, 1, 3));
    expect(before.getHours()).toBe(2);
  });

  it("coalesces missed weeks and never schedules the upcoming Monday early", () => {
    const last = new Date(2026, 11, 14, 3);
    expect(upkeepSlot(new Date(2026, 11, 20, 22), "week")).toEqual(last);
    expect(upkeepSlot(new Date(2026, 11, 21, 2, 59), "week")).toEqual(last);
    expect(upkeepSlot(new Date(2026, 11, 21, 3), "week")).toEqual(new Date(2026, 11, 21, 3));
  });
});
