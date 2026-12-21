import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { growthSchedule } from "./growth.ts";
import { growthView, validSample, WEEK, type GrowthSample } from "./growth-result.ts";
const time = Date.UTC(2026, 11, 1);
const initial: GrowthSample = {
  at: time,
  digest: "1".repeat(64),
  protocol: "a".repeat(64),
  writing: 9,
  undecided: 0,
  first: 21,
  delivered: 24,
};
function compare(change: Partial<GrowthSample>) {
  return growthView("ready", null, { ...initial, at: time + WEEK, digest: "2".repeat(64), ...change }, initial);
}
describe("与上次成功的同题评测相比", () => {
  it("不把第一次、换题、旧记录或无效计数说成成长", () => {
    expect(growthView("ready", null, initial).title).toBe("已完成首次评测");
    expect(compare({ protocol: "b".repeat(64), writing: 12 })).toMatchObject({
      previous: null,
      title: "题目或评法已变",
    });
    expect(compare({ digest: initial.digest }).rows).toHaveLength(0);
    expect(compare({ at: time - 1 }).rows).toHaveLength(0);
    for (const record of [
      { writing: 13 },
      { writing: -1 },
      { undecided: 4 },
      { first: 25 },
      { delivered: 20 },
      { first: 1.2 },
      { protocol: "" },
    ])
      expect(validSample({ ...initial, ...record })).toBe(false);
  });
  it("不合并各项，不隐藏交付下降或盲评分歧", () => {
    expect(compare({}).title).toBe("和上次持平");
    expect(compare({ writing: 10 }).title).toBe("比上次有进步");
    expect(compare({ first: 20 }).title).toBe("比上次有退步");
    expect(compare({ writing: 10, delivered: 23 }).title).toBe("有进步也有退步");
    expect(compare({ writing: 8, undecided: 1, first: 22 }).title).toBe("暂时看不出变化");
    expect(compare({ writing: 8, undecided: 1 }).rows[0]?.after).toContain("1 次未定");
    expect(compare({}).rows).toHaveLength(2);
    expect(compare({ delivered: 23 }).rows).toHaveLength(3);
    expect(JSON.stringify(compare({}))).not.toContain(initial.digest);
  });

  it("OPT-18: 支持在既有 24+12 指标外上报 5 大场景指标并校验边界", () => {
    const prev: GrowthSample = {
      ...initial,
      scenarios: {
        personal_memory: { passed: 4, total: 5 },
        message_triage: { passed: 5, total: 6 },
        expert_judgment: { passed: 3, total: 4, undecided: 1 },
        execution_acceptance: { passed: 6, total: 6 },
        proactive_coordination: { passed: 2, total: 4 },
      },
    };
    const next: GrowthSample = {
      ...initial,
      at: time + WEEK,
      digest: "2".repeat(64),
      scenarios: {
        personal_memory: { passed: 5, total: 5 },
        message_triage: { passed: 6, total: 6 },
        expert_judgment: { passed: 4, total: 4 },
        execution_acceptance: { passed: 6, total: 6 },
        proactive_coordination: { passed: 3, total: 4 },
      },
    };
    expect(validSample(prev)).toBe(true);
    expect(validSample(next)).toBe(true);
    expect(validSample({ ...initial, scenarios: { personal_memory: { passed: 6, total: 5 } } })).toBe(false);
    expect(validSample({ ...initial, scenarios: { personal_memory: { passed: 4, total: 5, undecided: 2 } } })).toBe(false);

    const view = growthView("ready", null, next, prev);
    expect(view.rows).toHaveLength(2);
    expect(view.scenarios?.personal_memory).toMatchObject({ label: "个人记忆", before: "4/5", after: "5/5" });
    expect(view.scenarios?.expert_judgment).toMatchObject({ label: "专业判断", before: "3/4（1 次未定）", after: "4/4" });
    expect(view.scenarios?.proactive_coordination).toMatchObject({ label: "主动推进", before: "2/4", after: "3/4" });
  });
});
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "weekly-review-"));
  dirs.push(dir);
  let now = time;
  let sample = 0;
  const deps = {
    now: () => now,
    available: () => true,
    remaining: async () => 96,
    charge: vi.fn(async (_id: string) => true),
    run: vi.fn<Parameters<typeof growthSchedule>[1]["run"]>(async (path) => {
      const current = { ...initial, at: now, writing: initial.writing + sample, digest: String(++sample).repeat(64) };
      writeFileSync(join(path, "verified.json"), JSON.stringify(current));
    }),
  };
  return {
    dir,
    deps,
    advance: (n = WEEK) => {
      now += n;
    },
    start: () => growthSchedule(dir, deps),
  };
}
describe("本机每周评测", () => {
  it("读取不触发，双开、重启和多周关机都只补一次", async () => {
    const { dir, start, advance, deps } = fixture();
    const a = start(),
      b = start();
    expect(a.view().status).toBe("waiting");
    expect(readdirSync(dir)).toEqual([]);
    await Promise.all([a.tick(), a.tick(), b.tick()]);
    expect(a.view()).toMatchObject({ status: "ready", previous: null, next: time + WEEK });
    advance(WEEK - 1);
    await start().tick();
    expect(deps.run).toHaveBeenCalledTimes(1);
    advance(4 * WEEK);
    await start().tick();
    await a.tick();
    expect(deps.run).toHaveBeenCalledTimes(2);
    expect(b.view()).toMatchObject({ previous: time, title: "比上次有进步" });
    expect(b.view().rows[0]).toEqual({ label: "跟进写稿", before: "9/12", after: "10/12" });
  });
  it("缺少模型或预算时不花费，额度恢复才开始，单次不超过 96 个许可", async () => {
    const { dir, start, deps } = fixture();
    const a = start();
    deps.available = () => false;
    await a.tick();
    expect(a.view().status).toBe("unavailable");
    deps.available = () => true;
    deps.remaining = async () => 95;
    await a.tick();
    expect(a.view().status).toBe("budget");
    expect(readdirSync(dir)).toEqual([]);
    deps.remaining = async () => 96;
    let last: boolean | undefined;
    deps.run.mockImplementationOnce(async (_path, _signal, permit) => {
      for (let i = 0; i < 97; i++) last = await permit(String(i));
    });
    await a.tick();
    expect(last).toBe(false);
    expect(deps.charge).toHaveBeenCalledTimes(96);
    expect(a.view().status).toBe("failed");
  });
  it("失败或部分结果不覆盖上次，不无限重试", async () => {
    const { start, advance, deps } = fixture();
    const a = start();
    await a.tick();
    advance();
    deps.run.mockImplementationOnce(async (dir) => writeFileSync(join(dir, "verified.json"), "{"));
    await a.tick();
    expect(a.view()).toMatchObject({ status: "failed", current: time });
    await start().tick();
    expect(deps.run).toHaveBeenCalledTimes(2);
    advance();
    await a.tick();
    expect(a.view()).toMatchObject({ previous: time, current: time + 2 * WEEK });
  });
  it("暂停跨重启保留，恢复后按原周期执行，停止发放许可", async () => {
    const { start, deps } = fixture();
    const a = start();
    a.setEnabled(false);
    await start().tick();
    expect(deps.run).not.toHaveBeenCalled();
    expect(start().view().status).toBe("paused");
    a.setEnabled(true);
    let allowed: boolean | undefined;
    let aborted = false;
    deps.run.mockImplementationOnce(async (path, signal, permit) => {
      a.setEnabled(false);
      aborted = signal.aborted;
      a.setEnabled(true);
      allowed = await permit("a");
      writeFileSync(join(path, "verified.json"), JSON.stringify(initial));
    });
    await a.tick();
    expect(aborted).toBe(true);
    expect(allowed).toBe(false);
    expect(deps.charge).not.toHaveBeenCalled();
    expect(a.view()).toMatchObject({ current: null, status: "failed" });
    await start().tick();
    expect(deps.run).toHaveBeenCalledTimes(1);
  });
});
