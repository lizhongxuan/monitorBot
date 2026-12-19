import { describe, expect, it } from "vitest";
import { sameWords } from "./repeats.ts";

// R3 review P1-1: the repeat check took out every sign, so two hand-overs that mean different things were one.
describe("sameWords: a repeat is the same words, only spacing and the closing 。！？ may differ", () => {
  it("keeps signs, decimal points, comparisons and colons", () => {
    for (const [a, b] of [
      ["甲|X2|9||2026-12-03T10:00+08:00", "甲|X2|9||2026-12-03T10:00-08:00"],
      ["阈值改成 -5", "阈值改成 5"],
      ["金额大于 1.5 万", "金额大于 15 万"],
      ["A>B 的行留下", "AB 的行留下"],
      ["比较列：更新时间", "比较列更新时间"],
      ["按客户分组，按更新时间取最新", "按客户分组按更新时间取最新"],
      // R3b P3-1: a space between two digits is part of the number.
      ["留 1 5 两行", "留 15 两行"],
      ["阈值 2 0.5", "阈值 20.5"],
    ]) expect(sameWords(a!), a + " / " + b).not.toBe(sameWords(b!));
  });
  it("R3b P3-1: a closing ASCII . ! ? is the end of the sentence too; spaces next to only one digit still go", () => {
    expect(sameWords("Make a gomoku game.")).toBe(sameWords("Make a gomoku game"));
    expect(sameWords("帮我做个五子棋!")).toBe(sameWords("帮我做个五子棋"));
    expect(sameWords("帮我做个五子棋?!")).toBe(sameWords("帮我做个五子棋。"));
    expect(sameWords("留 15 行")).toBe(sameWords("留15行"));
    expect(sameWords("留 1  5 两行")).toBe(sameWords("留 1 5 两行"));
    // Only the very end: a dot inside stays.
    expect(sameWords("v1.5 版")).not.toBe(sameWords("v15 版"));
  });
  it("still matches what only spacing, a closing mark or letter case changes", () => {
    expect(sameWords("帮我做个五子棋。")).toBe(sameWords("帮我做个五子棋"));
    expect(sameWords("帮我做个五子棋！！")).toBe(sameWords(" 帮我做个五子棋 "));
    expect(sameWords("按客户分组\n客户|行标\n甲|X1")).toBe(sameWords("按客户分组\r\n客户 | 行标\n甲 | X1 "));
    expect(sameWords("Write README.md")).toBe(sameWords("write readme.md"));
    // A closing mark inside the words is kept: only the very end is let go.
    expect(sameWords("好？再做")).not.toBe(sameWords("好再做"));
  });
});
