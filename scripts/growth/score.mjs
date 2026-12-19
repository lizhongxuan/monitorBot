// Re-evaluate receipts and delivered bytes without a model, workspace or database.
import assert from "node:assert/strict";
import { grade } from "../../server/monitor/flywheel/round3.ts";
import { hash } from "./engine.mjs";
import { suite } from "./cases.mjs";
import { reviewPrompt } from "./trial.mjs";

export function checkInputs(c, prompts, fixed) {
  const { A, B, C } = prompts;
  if (c.question) {
    const start = A.indexOf(c.question);
    assert(start >= 0 && B.endsWith(A.slice(start)), "合表数据或输出约定不同 " + c.id);
    assert(C === A.slice(0, start) + fixed + "\n" + A.slice(start), "固定清单对照不一致 " + c.id);
    assert(A !== B, "经验组没有变化 " + c.id);
  } else {
    const shared = [...c.history, "本机当前检查结果：" + c.status, "用户最新请求：" + c.request].join("\n");
    assert(A === shared && B.includes(shared), "前情或当前要求不一致 " + c.id);
    assert.equal(A === B, c.variant === "unrelated", "跟进关联与题目不符 " + c.id);
  }
}

export function pair(rows, base = "A", metric = "final") {
  const wins = [],
    losses = [],
    unknown = [];
  let both = 0,
    neither = 0;
  for (const r of rows) {
    const old = r[base]?.[metric],
      now = r.B?.[metric];
    if (typeof old !== "boolean" || typeof now !== "boolean") unknown.push(r.id);
    else if (old !== now) (now ? wins : losses).push(r.id);
    else if (now) both++;
    else neither++;
  }
  const n = rows.length,
    net = wins.length - losses.length;
  return {
    n,
    both,
    neither,
    wins,
    losses,
    unknown,
    low: n ? (net - unknown.length) / n : null,
    high: n ? (net + unknown.length) / n : null,
  };
}

export function decodeJudge(text) {
  let result;
  try {
    result = JSON.parse(text);
  } catch {
    return null;
  }
  return Array.isArray(result) &&
    result.length === 2 &&
    result.every((r) => typeof r?.pass === "boolean" && typeof r.reason === "string" && r.reason.trim())
    ? result
    : null;
}

export function decision(results) {
  if (results.length !== 2 || !results[0] || !results[1]) return null;
  return results[0].pass === results[1].pass ? results[0].pass : null;
}

export function audit(plan, events, finish) {
  assert.equal(plan.version, 1);
  assert.deepEqual(plan.cases, suite(plan.seed), "题集与预登记种子不一致");
  let prev = hash(plan);
  const seen = new Set(),
    threads = new Set(),
    completions = new Set();
  const ids = new Set(plan.cases.map((c) => c.id));
  assert.equal(ids.size, plan.cases.length);
  for (const [i, e] of events.entries()) {
    assert.equal(e.seq, i + 1, "记录顺序不一致");
    assert.equal(e.previous, prev, "记录摘要不一致");
    prev = hash(e);
    assert(["learn", "inputs", "turn", "check", "delivery", "end", "revoked"].includes(e.kind));
    if (!["learn", "revoked"].includes(e.kind)) assert(ids.has(e.id), "未知题目");
    const key = JSON.stringify([e.kind, e.id, e.arm, e.phase]);
    assert(!seen.has(key), "重复记录 " + key);
    seen.add(key);
    if (e.kind !== "turn") continue;
    if (e.thread) {
      assert(!threads.has(e.thread), "复用了上游线程");
      threads.add(e.thread);
    }
    for (const r of e.records) {
      assert.equal(r.tools, 0);
      assert.equal(r.model, plan.model);
      assert.equal(r.promptHash, hash(e.prompt + "\n请求校验码 " + e.tag + "（不用回复校验码）"));
      if (r.completionId) {
        assert(!completions.has(r.completionId), "重复的模型回执");
        completions.add(r.completionId);
      }
    }
    if (e.ok) {
      const r = e.records.at(-1);
      assert(
        e.thread &&
          r?.completionId &&
          r.http === 200 &&
          r.finish === "stop" &&
          r.returnedModel === plan.model &&
          e.state === "READY",
        "缺少有效的模型回执",
      );
    }
  }
  assert.deepEqual([finish.events, finish.digest], [events.length, prev], "未完整结算");
  assert.equal(events[0]?.kind, "learn");
  assert.equal(events.at(-1)?.kind, "revoked");
  assert.equal(events.at(-1).lessonId, events[0].lessonId);
  const groups = {},
    problems = [],
    mismatches = [];
  for (const t of events.filter((x) => x.kind === "turn")) {
    const bucket = t.phase === "judge" ? "评审" : (t.phase === "write" ? "生命感 " : "飞轮 ") + t.arm;
    const g = (groups[bucket] ??= { turns: 0, calls: 0, tokens: 0, unknown: 0, ms: 0, failures: 0, repairs: 0 });
    g.turns++;
    g.ms += t.ms;
    if (t.phase === "repair") g.repairs++;
    if (!t.ok) {
      g.failures++;
      problems.push(t.id + " " + t.arm + " " + t.phase + " 无有效回执");
    }
    if (!t.records.length) g.unknown++;
    for (const r of t.records) {
      g.calls++;
      const n = r.usage?.total_tokens;
      if (Number.isSafeInteger(n) && n >= 0) g.tokens += n;
      else g.unknown++;
    }
  }
  const tables = [],
    demos = [];
  for (const c of plan.cases) {
    const list = events.filter((e) => e.id === c.id);
    const turns = list.filter((e) => e.kind === "turn");
    const end = list.at(-1);
    assert.equal(end?.kind, "end", "缺少结算 " + c.id);
    const row = { id: c.id, category: c.domain || c.variant, wave: c.wave };
    const primary = turns.filter((e) => e.phase === (c.question ? "draft" : "write"));
    const weeklyTable = plan.weekly === true && c.question;
    const order = weeklyTable ? "B" : c.order;
    assert.equal(primary.map((e) => e.arm).join(""), order, "顺序或分组不匹配 " + c.id);
    if (weeklyTable) {
      assert(primary[0].prompt.includes(c.question) && turns.every((t) => t.arm === "B"));
    } else checkInputs(c, Object.fromEntries(primary.map((e) => [e.arm, e.prompt])), plan.fixed);
    const systems = new Set(primary.filter((t) => t.ok).map((t) => t.records.at(-1).systemHash));
    if (systems.size > 1) problems.push(c.id + " 各组系统消息摘要不一致");
    if (c.question) {
      const input = list.find((e) => e.kind === "inputs");
      assert.deepEqual(
        input.manifest.carried.map((x) => x.id),
        [events[0].lessonId],
      );
      for (const arm of order) {
        const draft = primary.find((e) => e.arm === arm);
        assert.equal(hash(draft.prompt), input.hashes[arm]);
        const attempts = turns.filter((e) => e.arm === arm);
        let final = null,
          first = null;
        let repair = false;
        for (const [i, t] of attempts.entries()) {
          assert.equal(t.phase, i ? "repair" : "draft");
          if (i) assert(repair);
          repair = false;
          if (!t.ok) {
            final = null;
            continue;
          }
          const check = list.find((e) => e.kind === "check" && e.arm === arm && e.phase === t.phase);
          assert.equal(check?.sha, hash(t.answer));
          const pass = grade(c, t.answer).pass;
          if (check.accepted !== pass) mismatches.push(c.id + " " + arm + " " + t.phase);
          if (!i) first = pass;
          final = check.accepted && pass;
          repair = !i && !check.accepted;
        }
        assert(!repair, "漏掉返工 " + c.id);
        row[arm] = { first, final, attempts: attempts.length };
      }
      tables.push(row);
    } else {
      const answers = {},
        grades = { A: [], B: [] };
      for (const arm of c.order) {
        const t = primary.find((t) => t.arm === arm),
          delivery = list.find((r) => r.kind === "delivery" && r.arm === arm);
        if (t.ok) {
          assert(delivery && !delivery.blocked && delivery.answer === t.answer, "意外拦截或替换 " + c.id);
          answers[arm] = delivery.answer;
        }
      }
      const reviews = turns.filter((r) => r.phase === "judge");
      if (Object.keys(answers).length === 2) {
        assert.deepEqual(
          reviews.map((r) => r.arm),
          [c.blind, [...c.blind].reverse().join("")],
        );
        for (const r of reviews) {
          assert.equal(r.prompt, reviewPrompt(c, r.arm, answers));
          const scores = r.ok && decodeJudge(r.answer);
          if (!scores) problems.push(c.id + " 评审格式或回执无效");
          for (const [i, arm] of [...r.arm].entries()) grades[arm].push(scores ? scores[i] : null);
        }
      }
      for (const arm of c.order) row[arm] = { final: decision(grades[arm]), grades: grades[arm], answer: answers[arm] };
      demos.push(row);
    }
  }
  const eligible = problems.length === 0 && !mismatches.length;
  const contrasts = [
    ["首稿 B 对 A", pair(tables, "A", "first")],
    ["首稿 B 对 C", pair(tables, "C", "first")],
    ["交付 B 对 A", pair(tables)],
    ["交付 B 对 C", pair(tables, "C")],
    ["生命感 B 对 A", pair(demos)],
  ];
  const waves = [1, 2].flatMap((w) =>
    ["A", "C"].map((a) => [
      "第 " + w + " 批首稿 B 对 " + a,
      pair(
        tables.filter((r) => r.wave === w),
        a,
        "first",
      ),
    ]),
  );
  return {
    tables,
    demos,
    contrasts,
    waves,
    groups,
    problems,
    mismatches,
    eligible,
    complete: !contrasts.some(([, p]) => p.unknown.length),
  };
}
