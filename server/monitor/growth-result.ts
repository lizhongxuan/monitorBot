// Only this projection crosses into the workbench. No task text, paths, identifiers or model replies.
export type GrowthScenarioKey =
  | "personal_memory"
  | "message_triage"
  | "expert_judgment"
  | "execution_acceptance"
  | "proactive_coordination";

export type ScenarioMetrics = {
  passed: number;
  total: number;
  undecided?: number;
};

export type ScenarioView = {
  label: string;
  before: string | null;
  after: string;
  current: ScenarioMetrics;
  previous: ScenarioMetrics | null;
};

const SCENARIO_LABELS: Record<GrowthScenarioKey, string> = {
  personal_memory: "个人记忆",
  message_triage: "消息分流",
  expert_judgment: "专业判断",
  execution_acceptance: "执行验收",
  proactive_coordination: "主动推进",
};

const SCENARIO_KEYS = Object.keys(SCENARIO_LABELS) as GrowthScenarioKey[];

export type GrowthSample = {
  at: number;
  protocol: string;
  digest: string;
  writing: number;
  undecided: number;
  first: number;
  delivered: number;
  scenarios?: Partial<Record<GrowthScenarioKey, ScenarioMetrics>>;
};
export type GrowthStatus = "waiting" | "running" | "ready" | "failed" | "unavailable" | "budget" | "paused";
export type GrowthView = {
  title: string;
  status: GrowthStatus;
  previous: number | null;
  current: number | null;
  next: number | null;
  rows: { label: string; before: string | null; after: string }[];
  scenarios?: Partial<Record<GrowthScenarioKey, ScenarioView>>;
};

export const WEEK = 7 * 24 * 3600_000;
const integer = (n: unknown, max: number) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0 && n <= max;
function validScenarios(scenarios: GrowthSample["scenarios"]): boolean {
  if (scenarios === undefined) return true;
  if (!scenarios || typeof scenarios !== "object" || Array.isArray(scenarios)) return false;
  for (const [key, m] of Object.entries(scenarios)) {
    if (!(key in SCENARIO_LABELS)) return false;
    if (m === undefined) continue;
    if (!m || typeof m !== "object") return false;
    if (!integer(m.total, 10_000) || !integer(m.passed, m.total)) return false;
    if (m.undecided !== undefined && !integer(m.undecided, m.total - m.passed)) return false;
  }
  return true;
}

export function validSample(s: GrowthSample): boolean {
  return (
    !!s &&
    integer(s.at, 8640000000000000) &&
    s.at > 0 &&
    [s.digest, s.protocol].every((x) => typeof x === "string" && /^[a-f0-9]{64}$/.test(x)) &&
    integer(s.writing, 12) &&
    integer(s.undecided, 12 - s.writing) &&
    integer(s.first, 24) &&
    integer(s.delivered, 24) &&
    s.delivered >= s.first &&
    validScenarios(s.scenarios)
  );
}

export function growthView(
  status: GrowthStatus,
  next: number | null,
  current?: GrowthSample,
  last?: GrowthSample,
): GrowthView {
  const empty = { status, next, previous: null, current: null, rows: [] };
  if (!current)
    return {
      ...empty,
      title:
        status === "running"
          ? "首次评测中"
          : status === "paused"
            ? "已暂停评测"
            : status === "failed"
              ? "评测未完成"
              : status === "budget"
                ? "等待评测额度"
                : status === "unavailable"
                  ? "评测暂不可用"
                  : "等待首次评测",
    };
  if (
    !validSample(current) ||
    (last && (!validSample(last) || current.at <= last.at || last.digest === current.digest))
  )
    return { ...empty, title: "暂时无法比较" };
  const prev = last?.protocol === current.protocol ? last : undefined;
  const rows: GrowthView["rows"] = [];
  function metric(label: string, format: (sample: GrowthSample) => string) {
    rows.push({ label, before: prev ? format(prev) : null, after: format(current!) });
  }
  metric("跟进写稿", (s) => s.writing + "/12" + (s.undecided ? "（" + s.undecided + " 次未定）" : ""));
  metric("合表一次做对", (s) => s.first + "/24");
  if (current.delivered !== 24 || (prev && prev.delivered !== 24)) metric("合表最终做对", (s) => s.delivered + "/24");
  let title = last ? "题目或评法已变" : "已完成首次评测";
  if (prev) {
    // An unresolved grade is never a wrong answer. Claim a direction only if
    // every way of resolving it has the same sign. Never average away a loss.
    const lo = current.writing - prev.writing - prev.undecided;
    const hi = current.writing + current.undecided - prev.writing;
    const up = lo > 0 || current.first > prev.first || current.delivered > prev.delivered;
    const down = hi < 0 || current.first < prev.first || current.delivered < prev.delivered;
    const unclear = lo <= 0 && hi >= 0 && lo !== hi;
    title =
      up && down
        ? "有进步也有退步"
        : down
          ? "比上次有退步"
          : unclear
            ? "暂时看不出变化"
            : up
              ? "比上次有进步"
              : "和上次持平";
  }
  const formatScenario = (m: ScenarioMetrics) =>
    m.passed + "/" + m.total + (m.undecided ? "（" + m.undecided + " 次未定）" : "");
  let scenarios: GrowthView["scenarios"];
  if (current.scenarios) {
    const built: Partial<Record<GrowthScenarioKey, ScenarioView>> = {};
    for (const key of SCENARIO_KEYS) {
      const cur = current.scenarios[key];
      if (!cur) continue;
      const before = prev?.scenarios?.[key] ?? null;
      built[key] = {
        label: SCENARIO_LABELS[key],
        before: before ? formatScenario(before) : null,
        after: formatScenario(cur),
        current: cur,
        previous: before,
      };
    }
    if (Object.keys(built).length > 0) scenarios = built;
  }
  return {
    status,
    next,
    title,
    previous: prev?.at ?? null,
    current: current.at,
    rows,
    ...(scenarios ? { scenarios } : {}),
  };
}
