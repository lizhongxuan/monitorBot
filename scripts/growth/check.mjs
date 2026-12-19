// Explicit local integration check. No model or browser is started.
import assert from "node:assert/strict";
import { withLab, demoInputs, learn, tableInputs, revoke } from "./lab.mjs";
import { suite } from "./cases.mjs";

const cases = suite("offline");
await withLab(async (lab) => {
  const learned = await learn(lab);
  const table = cases.find((c) => c.question);
  const { prompts } = await tableInputs(lab, learned, table);
  assert.notEqual(prompts.A, prompts.B);
  assert.notEqual(prompts.C, prompts.B);
  await revoke(lab, learned, table);
  for (const c of cases.filter((x) => x.variant)) {
    const d = await demoInputs(lab, c);
    const current = await d.finish("draft");
    assert.deepEqual(current, { answer: "draft", blocked: false });
    await d.change();
    const next = await d.finish("draft");
    if (c.choice || c.variant === "unrelated") assert.deepEqual(next, current);
    else assert(!next.blocked && next.answer !== current);
  }
  const pending = await demoInputs(lab, { ...cases.find((c) => c.variant === "failed"), ok: true });
  await pending.change();
  const late = await pending.finish("outdated");
  assert(late.blocked && late.answer !== "outdated");
});
console.log("隔离库检查通过，已核实跨任务经验、去重和撤销、改选、无关请求、恢复与旧稿拦截。");
