export interface DeadlineStepInput {
  id: string;
  label: string;
  durationMinutes: number | null;
  dependsOn?: string[];
  canRunWithoutEvidence?: boolean;
}

export interface DeadlinePlanInput {
  targetAt: string | Date;
  timezone: string;
  now: string | Date;
  steps: DeadlineStepInput[];
  earliestEvidenceAt?: string | Date | null;
  nextCheckAt?: string | Date | null;
}

export type DeadlinePlanStatus =
  | "feasible"
  | "at_risk"
  | "impossible"
  | "unknown_duration"
  | "cycle";

export interface StepRef {
  id: string;
  label: string;
}

export interface StepWindow {
  id: string;
  label: string;
  durationMinutes: number;
  earliestStartAt: string;
  earliestFinishAt: string;
  latestStartAt: string;
  latestFinishAt: string;
  onCriticalPath: boolean;
  canRunWithoutEvidence: boolean;
}

export interface DeadlinePlanResult {
  status: DeadlinePlanStatus;
  timezone: string;
  targetAt: string;
  now: string;
  earliestEvidenceAt: string | null;
  nextCheckAt: string | null;
  criticalPathMinutes: number | null;
  criticalPathStepIds: string[];
  latestActionAt: string | null;
  earliestFinishAt: string | null;
  slackMinutes: number | null;
  shortfallMinutes: number | null;
  missingDurations: StepRef[];
  readyNowSteps: StepRef[];
  cycleStepIds: string[];
  stepWindows: StepWindow[];
}

const ISO_WITH_TZ =
  /^\d{4}-\d\d-\d\dT([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d{1,3})?)?(Z|[+-]((0\d|1[0-3]):[0-5]\d|14:00))$/;

function parseInstantMs(value: string | Date, fieldName: string): number {
  if (value instanceof Date) {
    const ms = value.getTime();
    if (!Number.isFinite(ms)) throw new Error(`Invalid Date for ${fieldName}`);
    return ms;
  }
  if (typeof value !== "string" || !ISO_WITH_TZ.test(value)) {
    throw new Error(`${fieldName} must be a valid ISO-8601 timestamp with timezone`);
  }
  const datePart = value.slice(0, 10);
  const parsedDate = new Date(datePart);
  if (!Number.isFinite(parsedDate.getTime()) || !parsedDate.toISOString().startsWith(datePart)) {
    throw new Error(`Invalid calendar date for ${fieldName}`);
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw new Error(`Invalid timestamp for ${fieldName}`);
  return ms;
}

function validateTimezone(timezone: string): void {
  if (typeof timezone !== "string" || !timezone.trim()) {
    throw new Error("timezone is required");
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone }).format(new Date(0));
  } catch {
    throw new Error(`Invalid IANA timezone: ${timezone}`);
  }
}

export function formatInstantInTimezone(ms: number, timezone: string): string {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
    timeZoneName: "longOffset",
  });
  const parts = formatter.formatToParts(new Date(ms));
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? "";
  const year = get("year");
  const month = get("month");
  const day = get("day");
  const hour = get("hour");
  const minute = get("minute");
  const second = get("second");
  const tzName = get("timeZoneName"); // e.g. "GMT+08:00", "GMT-05:00", "GMT"
  const offset = tzName === "GMT" || tzName === "UTC" ? "+00:00" : tzName.replace(/^GMT/, "");
  return `${year}-${month}-${day}T${hour}:${minute}:${second}${offset}`;
}

export function planDeadlines(input: DeadlinePlanInput): DeadlinePlanResult {
  validateTimezone(input.timezone);
  const targetMs = parseInstantMs(input.targetAt, "targetAt");
  const nowMs = parseInstantMs(input.now, "now");
  const earliestEvidenceMs =
    input.earliestEvidenceAt != null ? parseInstantMs(input.earliestEvidenceAt, "earliestEvidenceAt") : null;
  const nextCheckMs = input.nextCheckAt != null ? parseInstantMs(input.nextCheckAt, "nextCheckAt") : null;

  const targetFormatted = formatInstantInTimezone(targetMs, input.timezone);
  const nowFormatted = formatInstantInTimezone(nowMs, input.timezone);
  const earliestEvidenceFormatted =
    earliestEvidenceMs != null ? formatInstantInTimezone(earliestEvidenceMs, input.timezone) : null;
  const nextCheckFormatted = nextCheckMs != null ? formatInstantInTimezone(nextCheckMs, input.timezone) : null;

  const stepMap = new Map<string, DeadlineStepInput>();
  for (const step of input.steps) {
    if (!step.id || !step.id.trim()) throw new Error("Step id must be non-empty");
    if (stepMap.has(step.id)) throw new Error(`Duplicate step id: ${step.id}`);
    if (step.durationMinutes !== null && (!Number.isFinite(step.durationMinutes) || step.durationMinutes < 0)) {
      throw new Error(`Invalid durationMinutes for step ${step.id}`);
    }
    stepMap.set(step.id, step);
  }

  const dependents = new Map<string, string[]>();
  const inDegree = new Map<string, number>();
  for (const step of input.steps) {
    dependents.set(step.id, []);
    inDegree.set(step.id, 0);
  }

  for (const step of input.steps) {
    const deps = step.dependsOn ?? [];
    const seenDeps = new Set<string>();
    for (const depId of deps) {
      if (!stepMap.has(depId)) {
        throw new Error(`Step ${step.id} depends on unknown step ${depId}`);
      }
      if (seenDeps.has(depId)) continue;
      seenDeps.add(depId);
      dependents.get(depId)!.push(step.id);
      inDegree.set(step.id, (inDegree.get(step.id) ?? 0) + 1);
    }
  }

  // Kahn's topological sort (deterministic insertion order)
  const queue: string[] = [];
  for (const step of input.steps) {
    if (inDegree.get(step.id) === 0) queue.push(step.id);
  }
  const topoOrder: string[] = [];
  while (queue.length > 0) {
    const id = queue.shift()!;
    topoOrder.push(id);
    for (const depOf of dependents.get(id)!) {
      const nextDeg = inDegree.get(depOf)! - 1;
      inDegree.set(depOf, nextDeg);
      if (nextDeg === 0) queue.push(depOf);
    }
  }

  const missingDurations: StepRef[] = input.steps
    .filter((s) => s.durationMinutes === null)
    .map((s) => ({ id: s.id, label: s.label }));

  const evidencePending = earliestEvidenceMs !== null && earliestEvidenceMs > nowMs;
  const readyNowSteps: StepRef[] = input.steps
    .filter((s) => {
      const deps = s.dependsOn ?? [];
      if (deps.length > 0) return false;
      if (s.durationMinutes === null) return false;
      if (evidencePending && !s.canRunWithoutEvidence) return false;
      return true;
    })
    .map((s) => ({ id: s.id, label: s.label }));

  if (topoOrder.length !== input.steps.length) {
    const cycleStepIds = input.steps.filter((s) => (inDegree.get(s.id) ?? 0) > 0).map((s) => s.id);
    return {
      status: "cycle",
      timezone: input.timezone,
      targetAt: targetFormatted,
      now: nowFormatted,
      earliestEvidenceAt: earliestEvidenceFormatted,
      nextCheckAt: nextCheckFormatted,
      criticalPathMinutes: null,
      criticalPathStepIds: [],
      latestActionAt: null,
      earliestFinishAt: null,
      slackMinutes: null,
      shortfallMinutes: null,
      missingDurations,
      readyNowSteps,
      cycleStepIds,
      stepWindows: [],
    };
  }

  if (missingDurations.length > 0) {
    return {
      status: "unknown_duration",
      timezone: input.timezone,
      targetAt: targetFormatted,
      now: nowFormatted,
      earliestEvidenceAt: earliestEvidenceFormatted,
      nextCheckAt: nextCheckFormatted,
      criticalPathMinutes: null,
      criticalPathStepIds: [],
      latestActionAt: null,
      earliestFinishAt: null,
      slackMinutes: null,
      shortfallMinutes: null,
      missingDurations,
      readyNowSteps,
      cycleStepIds: [],
      stepWindows: [],
    };
  }

  // Forward pass (relative minutes from start of graph) for critical path length
  const relES = new Map<string, number>();
  const relEF = new Map<string, number>();
  for (const id of topoOrder) {
    const step = stepMap.get(id)!;
    const deps = step.dependsOn ?? [];
    const es = deps.length === 0 ? 0 : Math.max(...deps.map((d) => relEF.get(d)!));
    relES.set(id, es);
    relEF.set(id, es + step.durationMinutes!);
  }

  const criticalPathMinutes =
    topoOrder.length === 0 ? 0 : Math.max(...topoOrder.map((id) => relEF.get(id)!));

  // Backward pass (relative minutes) to find critical path steps
  const relLF = new Map<string, number>();
  const relLS = new Map<string, number>();
  for (let i = topoOrder.length - 1; i >= 0; i--) {
    const id = topoOrder[i]!;
    const step = stepMap.get(id)!;
    const nextIds = dependents.get(id)!;
    const lf =
      nextIds.length === 0 ? criticalPathMinutes : Math.min(...nextIds.map((nid) => relLS.get(nid)!));
    relLF.set(id, lf);
    relLS.set(id, lf - step.durationMinutes!);
  }

  const criticalPathStepIds = topoOrder.filter((id) => relLS.get(id) === relES.get(id));

  // Wall-clock forward pass respecting nowMs and earliestEvidenceMs per step
  const absES = new Map<string, number>();
  const absEF = new Map<string, number>();
  const evidenceGateMs = earliestEvidenceMs !== null ? Math.max(nowMs, earliestEvidenceMs) : nowMs;
  for (const id of topoOrder) {
    const step = stepMap.get(id)!;
    const deps = step.dependsOn ?? [];
    const baseMs = step.canRunWithoutEvidence ? nowMs : evidenceGateMs;
    const depFinishMs = deps.length === 0 ? baseMs : Math.max(...deps.map((d) => absEF.get(d)!));
    const esMs = Math.max(baseMs, depFinishMs);
    absES.set(id, esMs);
    absEF.set(id, esMs + step.durationMinutes! * 60_000);
  }

  const latestActionMs = targetMs - criticalPathMinutes * 60_000;
  const earliestFinishMs =
    topoOrder.length === 0 ? evidenceGateMs : Math.max(...topoOrder.map((id) => absEF.get(id)!));

  // Wall-clock backward pass from targetMs
  const absLF = new Map<string, number>();
  const absLS = new Map<string, number>();
  for (let i = topoOrder.length - 1; i >= 0; i--) {
    const id = topoOrder[i]!;
    const step = stepMap.get(id)!;
    const nextIds = dependents.get(id)!;
    const lfMs = nextIds.length === 0 ? targetMs : Math.min(...nextIds.map((nid) => absLS.get(nid)!));
    absLF.set(id, lfMs);
    absLS.set(id, lfMs - step.durationMinutes! * 60_000);
  }

  const stepWindows: StepWindow[] = topoOrder.map((id) => {
    const step = stepMap.get(id)!;
    return {
      id: step.id,
      label: step.label,
      durationMinutes: step.durationMinutes!,
      earliestStartAt: formatInstantInTimezone(absES.get(id)!, input.timezone),
      earliestFinishAt: formatInstantInTimezone(absEF.get(id)!, input.timezone),
      latestStartAt: formatInstantInTimezone(absLS.get(id)!, input.timezone),
      latestFinishAt: formatInstantInTimezone(absLF.get(id)!, input.timezone),
      onCriticalPath: relLS.get(id) === relES.get(id),
      canRunWithoutEvidence: Boolean(step.canRunWithoutEvidence),
    };
  });

  const slackMinutes = (targetMs - earliestFinishMs) / 60_000;
  const shortfallMinutes = Math.max(0, (earliestFinishMs - targetMs) / 60_000);

  let status: DeadlinePlanStatus;
  if (earliestEvidenceMs !== null && earliestFinishMs > targetMs) {
    status = "impossible";
  } else if (nowMs >= latestActionMs || (nextCheckMs !== null && nextCheckMs > latestActionMs)) {
    status = "at_risk";
  } else {
    status = "feasible";
  }

  return {
    status,
    timezone: input.timezone,
    targetAt: targetFormatted,
    now: nowFormatted,
    earliestEvidenceAt: earliestEvidenceFormatted,
    nextCheckAt: nextCheckFormatted,
    criticalPathMinutes,
    criticalPathStepIds,
    latestActionAt: formatInstantInTimezone(latestActionMs, input.timezone),
    earliestFinishAt: formatInstantInTimezone(earliestFinishMs, input.timezone),
    slackMinutes,
    shortfallMinutes,
    missingDurations: [],
    readyNowSteps,
    cycleStepIds: [],
    stepWindows,
  };
}
