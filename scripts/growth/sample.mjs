import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readRun } from "./report.mjs";
import { hash } from "./engine.mjs";
import { validSample } from "../../server/monitor/growth-result.ts";

export const OPT18_SCENARIO_KEYS = [
  "personal_memory",
  "message_triage",
  "expert_judgment",
  "execution_acceptance",
  "proactive_coordination",
];

function normalizeScenarioMetric(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const { passed, total, undecided } = raw;
  if (!Number.isSafeInteger(total) || total < 0 || total > 10_000) return null;
  if (!Number.isSafeInteger(passed) || passed < 0 || passed > total) return null;
  if (undecided !== undefined) {
    if (!Number.isSafeInteger(undecided) || undecided < 0 || undecided > total - passed) return null;
    return undecided > 0 ? { passed, total, undecided } : { passed, total };
  }
  return { passed, total };
}

function readOptionalScenarioArtifact(out, finish) {
  const fromFinish = finish?.scenarios && typeof finish.scenarios === "object" ? finish.scenarios : null;
  const filePath = join(out, "scenarios.json");
  if (!existsSync(filePath)) return fromFinish;
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" ? { ...fromFinish, ...parsed } : fromFinish;
  } catch {
    return fromFinish;
  }
}

export function buildScenarios(scores, out, finish) {
  const yes = (rows, k) => rows.filter((r) => r.B[k] === true).length;
  const undecidedDemos = scores.demos.filter((r) => r.B.final === null).length;
  const artifact = readOptionalScenarioArtifact(out, finish);

  const derived = {
    personal_memory: { passed: 0, total: 0 },
    message_triage: { passed: 0, total: 0 },
    expert_judgment: { passed: 0, total: 0 },
    execution_acceptance: {
      passed: yes(scores.tables, "final"),
      total: scores.tables.length,
    },
    proactive_coordination: {
      passed: yes(scores.demos, "final"),
      total: scores.demos.length,
      ...(undecidedDemos > 0 ? { undecided: undecidedDemos } : {}),
    },
  };

  const scenarios = {};
  for (const key of OPT18_SCENARIO_KEYS) {
    const fromArtifact = artifact ? normalizeScenarioMetric(artifact[key]) : null;
    scenarios[key] = fromArtifact ?? derived[key];
  }
  return scenarios;
}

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
    scenarios: buildScenarios(scores, out, finish),
  };
  assert(validSample(record));
  return record;
}
