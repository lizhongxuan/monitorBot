import assert from "node:assert/strict";
import { readRun } from "./report.mjs";
import { hash } from "./engine.mjs";
import { validSample } from "../../server/monitor/growth-result.ts";

export function sample(out) {
  const { plan, finish, scores } = readRun(out);
  const { cases, version, model, judge, repairs, outcomes, sources } = plan;
  assert(scores.eligible && scores.tables.length === 24 && scores.demos.length === 12, "本次评测没有完整的可比记录");
  const yes = (rows, k) => rows.filter((r) => r.B[k] === true).length;
  const record = {
    at: Date.parse(finish.finished),
    digest: finish.digest,
    // Product code may improve. Keep the grading contract, question set and model fixed.
    protocol: hash({
      cases,
      version,
      model,
      judge,
      repairs,
      outcomes,
      grade: sources["../../server/monitor/flywheel/round3.ts"],
    }),
    writing: yes(scores.demos, "final"),
    undecided: scores.demos.filter((r) => r.B.final === null).length,
    first: yes(scores.tables, "first"),
    delivered: yes(scores.tables, "final"),
  };
  assert(validSample(record));
  return record;
}
