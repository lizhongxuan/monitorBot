import { expect, it } from "vitest";
import { expectedRows } from "../../../tests/monitor/flywheel-e2e/expected.mjs";
import { handoverSpec, revisedSpec } from "../tasks.ts";
import { selectionForTask, selectionTable } from "./selection-input.ts";
import { selectionFailure } from "./selection.ts";

const policy = "按地区、客户分组，按下单取最新，时间相同时取序号最小，缺失单行核对。输出行标到 out.json。";
const times = ["2026-01-02T00:00Z", "2026-01-02T08:00+08:00", "2026-01-03T04:00+03:30", "缺", "2026-01-01T00:00Z"];

// Compare to the live suite's independent clock and row oracle, without a model or a database.
// Vary which records have equal instants and gaps, including the last spreadsheet cell.
for (const field of ["下单", "更新"]) for (const sep of ["|", "\t"]) {
  it(`matches the reference after a revision (column ${field}, ${sep === "|" ? "pipe" : "TSV"})`, () => {
    for (let i = 0; i < 256; i++) {
      const latest = !!(i & 1), highSeq = !!(i & 2), whole = !!(i & 4);
      const rows = Array.from({ length: 24 }, (_, j) => ({
        行标: "T" + j, 地区: j < 12 ? "南" : "北", 客户: ["01", "1", "23"][j % 3], 序号: String(24 - j),
        状态: j === 1 ? "单独核对" : j === 4 ? "忽略" : "有效",
        下单: times[(j + ((i >> 4) & 3)) % times.length],
        更新: j === 23 ? "" : times[(j + (i >> 6)) % times.length],
      }));
      if (i & 8) rows.reverse();
      const table = [Object.keys(rows[0]).join(sep), ...rows.map(r => Object.values(r).join(sep))].join("\n");
      const task = handoverSpec(policy + "\n" + table, [{ said: "你好", answer: "你好" }]);
      const change = `改成按${field}取${latest ? "最新" : "最早"}，并列取序号${highSeq ? "大" : "小"}，缺失${whole ? "整组" : "单行"}核对`;
      const spec = revisedSpec(task, 2, change);
      const check = selectionForTask(spec);
      expect(check?.kind, spec).toBe("row_selection");
      expect(selectionTable(spec), spec).toBe(table);
      const good = { ...expectedRows({ keys: ["地区", "客户"], field, latest, highSeq, whole }, rows), ask: false };
      expect(selectionFailure(check, JSON.stringify(good)), spec).toBeUndefined();
      const missed = { ...good, review: good.review.filter(id => id !== "T1") };
      expect(selectionFailure(check, JSON.stringify(missed))?.selection.failed, spec).toEqual(["review"]);
    }
  });
}
