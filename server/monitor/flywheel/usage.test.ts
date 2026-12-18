import { describe, expect, it } from "vitest";
import { usageTally, type UsageReading } from "./usage.ts";

// Synthetic meter readings. A reading is the thread's cumulative total over UTC yesterday..today at sampling time,
// the way runner.ts threadTokens reads OpenMausBot's usage.csv.
const r = (key: string, thread: string | null, at: string, total: number | null, fallback: boolean | null = false): UsageReading =>
  ({ key, thread, at: new Date(at), input: total === null ? null : Math.floor(total / 2), output: total === null ? null : total - Math.floor(total / 2), fallback });

describe("P1-03 usage: measured, estimated and unknown kept apart", () => {
  it("no matching row reads as 0/0 and is unknown, not zero", () => {
    const u = usageTally([r("a1", "t", "2026-12-01T10:00Z", 0)], []);
    expect(u.measured).toEqual({ tokens: 0, readings: 0, threads: 0 });
    expect(u.unknown.noRow).toBe(1);
  });
  it("the same cumulative reading taken twice is counted once", () => {
    expect(usageTally([r("a1", "t", "2026-12-01T10:00Z", 100), r("a2", "t", "2026-12-01T11:00Z", 100)], []).measured.tokens).toBe(100);
  });
  it("a growing reading on one thread is a difference, not a sum", () => {
    expect(usageTally([r("a1", "t", "2026-12-01T10:00Z", 100), r("a2", "t", "2026-12-01T11:00Z", 150)], []).measured).toEqual({ tokens: 150, readings: 2, threads: 1 });
  });
  it("two threads add up", () => {
    expect(usageTally([r("a1", "t", "2026-12-01T10:00Z", 100), r("b1", "u", "2026-12-01T10:00Z", 100)], []).measured.tokens).toBe(200);
  });
  it("readings out of order are put in time order first", () => {
    expect(usageTally([r("a2", "t", "2026-12-01T11:00Z", 150), r("a1", "t", "2026-12-01T10:00Z", 100)], []).measured.tokens).toBe(150);
  });
  it("a second reading on another UTC day covers another window: unknown", () => {
    const u = usageTally([r("a1", "t", "2026-12-01T23:00Z", 100), r("a2", "t", "2026-12-02T01:00Z", 120)], []);
    expect(u.measured.tokens).toBe(100);
    expect(u.unknown.crossDay).toBe(1);
  });
  it("after a cross-day reading, later readings in the new window diff against it", () => {
    const u = usageTally([r("a1", "t", "2026-12-01T23:00Z", 100), r("a2", "t", "2026-12-02T01:00Z", 120), r("a3", "t", "2026-12-02T02:00Z", 170)], []);
    expect(u.measured.tokens).toBe(150);
  });
  it("a reading that went down is unknown", () => {
    const u = usageTally([r("a1", "t", "2026-12-01T10:00Z", 100), r("a2", "t", "2026-12-01T11:00Z", 80)], []);
    expect(u.measured.tokens).toBe(100);
    expect(u.unknown.nonMonotonic).toBe(1);
  });
  it("a turn re-sent at the default thinking level is unknown; the meter still moves the base", () => {
    const u = usageTally([r("a1", "t", "2026-12-01T10:00Z", 100), r("a2", "t", "2026-12-01T11:00Z", 300, true), r("a3", "t", "2026-12-01T12:00Z", 350)], []);
    expect(u.unknown.fallback).toBe(1);
    expect(u.measured.tokens).toBe(150);
  });
  it("whether a past attempt fell back is not recorded: measured, config counted as unknown", () => {
    const u = usageTally([r("a1", "t", "2026-12-01T10:00Z", 100, null)], []);
    expect(u.measured.tokens).toBe(100);
    expect(u.configUnknown).toBe(1);
  });
  it("no reading and no thread are unknown, each counted", () => {
    const u = usageTally([r("a1", "t", "2026-12-01T10:00Z", null), r("a2", null, "2026-12-01T10:00Z", 50)], []);
    expect(u.unknown).toMatchObject({ noReading: 1, noThread: 1, readings: 2 });
    expect(u.measured.tokens).toBe(0);
  });
  it("an estimate counts only where nothing was measured, in its own column", () => {
    const u = usageTally([r("a1", "t", "2026-12-01T10:00Z", 100), r("a2", "u", "2026-12-01T10:00Z", 0)], [{ key: "a1", tokens: 90 }, { key: "a2", tokens: 40 }]);
    expect(u.measured.tokens).toBe(100);
    expect(u.estimated).toEqual({ tokens: 40, attempts: 1 });
  });
});
