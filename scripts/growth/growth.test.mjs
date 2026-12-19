import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { suite } from "./cases.mjs";
import { selectionForTask } from "../../server/monitor/managed-bots/selection-input.ts";
import { selectionProblem } from "../../server/monitor/managed-bots/selection.ts";
import { grade } from "../../server/monitor/flywheel/round3.ts";
import { decision, decodeJudge, pair, audit, checkInputs } from "./score.mjs";
import { latest, readRun, limits, overview } from "./report.mjs";
import { reviewPrompt } from "./trial.mjs";
import { hash } from "./engine.mjs";
import { exchange } from "./receipts.mjs";
import { localPage } from "./page.mjs";

describe("成长评测", () => {
  it("首页按本次对照给结论，保留分歧、清单优势和交付退步", () => {
    const row = (a, b) => ({ A: { final: a }, B: { final: b } });
    const gain = row(false, true),
      drop = row(true, false),
      same = row(true, true),
      pending = row(null, true);
    const win = pair([gain, gain]),
      loss = pair([drop]),
      tie = pair([same]);
    const result = (demos, draft = tie, checklist = tie, delivered = tie) => ({
      eligible: true,
      demos,
      groups: {
        "飞轮 A": { repairs: draft.losses.length ? 0 : draft.wins.length },
        "飞轮 B": { repairs: draft.losses.length },
      },
      contrasts: [draft, checklist, delivered, tie, pair(demos)].map((p) => ["", p]),
      waves: [
        ["", draft],
        ["", checklist],
      ],
    });
    expect(overview(result([gain, pending], win, loss))).toEqual([
      "有进步，还不稳定",
      ["**跟进写稿** 2 次里有 1 次更好，1 次有分歧", "**合并表格** 少返工 2 次，但按清单检查更准"],
    ]);
    expect(overview(result([gain], win, win))[0]).toBe("这次两项都有进步");
    expect(overview(result([gain], win, win, loss))[0]).toBe("有进步，也有退步");
    expect(overview(result([same]))[0]).toBe("这次没有明显变化");
    expect(overview(result([drop]))[0]).toBe("这次有退步");
    expect(overview(result([pending]))[0]).toBe("暂时无法判断");
    expect(overview({ ...result([gain], win, win), eligible: false })[0]).toBe("暂时无法判断");
  });
  it("拒绝对照组被改题、清单被替换、无关请求带入跟进资料", () => {
    const c = { question: "x", id: "demo" };
    const inputs = { A: "intro x", B: "intro lesson x", C: "intro f\nx" };
    checkInputs(c, inputs, "f");
    expect(() => checkInputs(c, { ...inputs, B: "intro lesson y" }, "f")).toThrow("合表数据");
    expect(() => checkInputs(c, inputs, "other")).toThrow("固定清单");
    const d = suite("a").find((c) => c.variant === "unrelated");
    const A = [...d.history, "本机当前检查结果：" + d.status, "用户最新请求：" + d.request].join("\n");
    checkInputs(d, { A, B: A });
    expect(() => checkInputs(d, { A, B: A + "other" })).toThrow("跟进关联");
  });
  it("种子相同可复现，换种子后不复用合表答案。每批三组顺序均衡", () => {
    const cases = suite("first");
    expect(cases).toEqual(suite("first"));
    expect(new Set(cases.map((c) => c.id)).size).toBe(36);
    const next = suite("other");
    expect(next.filter((t) => t.question).every((t) => cases.every((old) => old.question !== t.question))).toBe(true);
    for (const wave of [1, 2]) {
      const orders = cases.filter((c) => c.wave === wave).map((c) => c.order);
      expect(new Set(orders).size).toBe(6);
      for (const order of orders) expect(orders.filter((x) => x === order)).toHaveLength(2);
    }
    for (const name of new Set(cases.filter((c) => c.variant).map((c) => c.variant))) {
      expect(
        cases
          .filter((c) => c.variant === name)
          .map((c) => c.order)
          .sort(),
      ).toEqual(["AB", "BA"]);
    }
  });
  it("两个判分来源都接受独立行标，拒绝重复、漏核对和错选", () => {
    for (const seed of ["1", "2", "3", "4", "5", "6"]) {
      for (const c of suite(seed).filter((c) => c.question)) {
        const check = selectionForTask(c.question);
        expect(check.kind).toBe("row_selection");
        const { keep, review } = c.answer;
        for (const [answer, pass] of [
          [c.answer, true],
          [{ ...c.answer, keep: [...keep, keep[0]] }, false],
          [{ ...c.answer, review: review.slice(1) }, false],
          [{ ...c.answer, keep: keep.slice(1) }, false],
        ]) {
          const text = JSON.stringify(answer);
          expect(grade(c, text).pass).toBe(pass);
          expect(selectionProblem(check, text) === undefined).toBe(pass);
        }
      }
    }
  });
  it("相同正确率不抹掉退步，缺测保留上下界", () => {
    const rows = [
      [true, false],
      [false, true],
      [true, true],
      [false, false],
      [true, null],
    ].map(([a, b], i) => ({ id: i, A: { final: a }, B: { final: b } }));
    expect(pair(rows)).toEqual({
      n: 5,
      both: 1,
      neither: 1,
      wins: [1],
      losses: [0],
      unknown: [4],
      low: -0.2,
      high: 0.2,
    });
    expect(pair([]).low).toBeNull();
    expect(limits([{ A: { final: null }, B: { final: true } }])).toEqual({ min: 0, max: 1 });
    expect(limits([{ A: { final: true }, B: { final: null } }])).toEqual({ min: -1, max: 0 });
    expect(limits([{ A: { final: null }, B: { final: null } }])).toEqual({ min: -1, max: 1 });
  });
  it("盲审只带匿名答案，不透露组别、原始提示或系统依据", () => {
    const c = suite("1").find((c) => c.variant);
    const blind = reviewPrompt(c, "BA", { A: "甲", B: "乙" });
    expect(JSON.parse(blind.split("\n").at(-1)).答复).toEqual(["乙", "甲"]);
    expect(blind).not.toContain("跟进结果");
    const both = [
      { pass: true, reason: "理由" },
      { pass: false, reason: "理由" },
    ];
    expect(decodeJudge(JSON.stringify(both))).toEqual(both);
    expect(decision(both)).toBeNull();
    expect(decision([both[0], both[0]])).toBe(true);
    expect(decision([both[1], both[1]])).toBe(false);
    for (const bad of [
      "",
      "[]",
      "null",
      "[true,false]",
      '[{"pass":"false","reason":"x"},{"pass":true,"reason":"x"}]',
    ]) {
      expect(decodeJudge(bad)).toBeNull();
    }
  });
  it("拒绝缺题、顺序改变、改过的原文、重复回执和重复线程", () => {
    const plan = { version: 1, seed: "x", cases: suite("x") };
    const e = { kind: "learn", seq: 1, previous: hash(plan) };
    expect(() => audit(plan, [{ ...e, seq: 2 }], {})).toThrow("顺序");
    expect(() => audit(plan, [{ ...e, previous: "" }], {})).toThrow("摘要");
    expect(() => audit(plan, [e], { events: 1, digest: "stale" })).toThrow("未完整");
    const t = {
      kind: "turn",
      seq: 2,
      previous: hash(e),
      phase: "draft",
      id: plan.cases[0].id,
      arm: "A",
      prompt: "x",
      tag: "test",
      thread: "same",
      records: [
        { tools: 0, model: plan.model, promptHash: hash("x\n请求校验码 test（不用回复校验码）"), completionId: "same" },
      ],
    };
    const t2 = { ...t, seq: 3, previous: hash(t), arm: "B" };
    expect(() => audit(plan, [e, t, t2], {})).toThrow("线程");
    expect(() => audit(plan, [e, t, { ...t2, thread: "unique" }], {})).toThrow("重复的模型回执");
    const stop = { kind: "revoked", seq: 2, previous: hash(e) };
    expect(() => audit(plan, [e, stop], { events: 2, digest: hash(stop) })).toThrow("缺少结算");
  });
  it("最新一轮中断时明确告知，不切换到更早的成功报告", () => {
    const folder = mkdtempSync(join(tmpdir(), "growth-test-"));
    try {
      expect(() => latest(folder)).toThrow("还没有");
      for (const dir of ["2026-01", "2026-02"]) {
        mkdirSync(join(folder, dir));
        writeFileSync(join(folder, dir, "plan.json"), "{}");
      }
      writeFileSync(join(folder, "2026-01/finish.json"), "{}");
      expect(latest(folder)).toBe(join(folder, "2026-02"));
      expect(() => readRun(latest(folder))).toThrow("尚未完成");
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});

it("页面只展开一次，不能执行脚本、外链或嵌入逐题记录", () => {
  const body = ["这次有进步", ["**跟进写稿** <img src=x><script>window.open()</script>"]];
  const rows = [["跟进写稿", "9/12", "10/12"]];
  const html = localPage(body, "2026-12-19", rows);
  expect(html.split("<details>")[0]).not.toContain("10/12");
  expect(html).toContain("10/12");
  expect(html).toContain("查看依据");
  expect(html).not.toContain("<details open");
  expect(html).toContain("default-src");
  expect(html).not.toMatch(/<a |<img|<script|events.jsonl|plan.json/);
  expect(html.match(/<details>/g)).toHaveLength(1);
  expect(localPage(body, "2026-12-19", rows)).toBe(html);
  expect(localPage(body, "2026-12-19", [])).not.toContain("<details");
});

it("先收到 READY，再收到计量尾包，回执只结算一次且不重发", async () => {
  const calls = exchange("synthetic");
  const done1 = calls.begin({ http: 502 });
  const record = { http: 200 };
  const done2 = calls.begin(record);
  let saved;
  const settled = calls.settled().then((result) => (saved = structuredClone(result)));
  done1();
  await Promise.resolve();
  expect(saved).toBeUndefined();
  record.completionId = "late";
  record.usage = { total_tokens: 123 };
  done2();
  done2();
  await settled;
  expect(saved).toEqual(record);
  expect(calls.records).toHaveLength(2);
});
