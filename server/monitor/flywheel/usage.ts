// 飞轮 P1-03 / design 6.2: token use as measured, estimated and unknown columns, never mixed.
// A run's input/output tokens are the thread's CUMULATIVE total over UTC yesterday..today at the moment
// runner.ts threadTokens sampled it (OpenMausBot usage.csv). So one thread's readings are differenced, not summed:
// only readings of the same window (same UTC sampling day), in time order, that never go down, give an increment.
// 0/0 cannot be told apart from "no row for this thread" and is unknown; a turn re-sent at the default thinking
// level mixes two sends and is unknown. Pure.

export interface UsageReading {
  /** The attempt the reading was taken for (task:revision:attempt). */
  key: string;
  thread: string | null;
  at: Date;
  input: number | null;
  output: number | null;
  /** The attempt was re-sent at the default thinking level; null = not recorded (only the current attempt keeps it). */
  fallback: boolean | null;
}
/** A per-call gateway estimate (monitor_tool_calls.tokens_estimated) for one attempt. */
export interface UsageEstimate { key: string; tokens: number }

export interface UsageReport {
  measured: { tokens: number; readings: number; threads: number };
  estimated: { tokens: number; attempts: number };
  unknown: { readings: number; noReading: number; noThread: number; noRow: number; crossDay: number; nonMonotonic: number; fallback: number };
  /** Measured readings whose run configuration (thinking-level fallback) is not recorded. */
  configUnknown: number;
}

const windowOf = (d: Date) => d.toISOString().slice(0, 10);

export function usageTally(readings: readonly UsageReading[], estimates: readonly UsageEstimate[]): UsageReport {
  const unknown = { readings: 0, noReading: 0, noThread: 0, noRow: 0, crossDay: 0, nonMonotonic: 0, fallback: 0 };
  const measured = { tokens: 0, readings: 0, threads: 0 };
  let configUnknown = 0;
  const measuredKeys = new Set<string>();
  const byThread = new Map<string, UsageReading[]>();
  const miss = (k: keyof typeof unknown) => { unknown[k]++; unknown.readings++; };
  for (const x of readings) {
    if (x.input === null || x.output === null) miss("noReading");
    else if (!x.thread) miss("noThread");
    else if (x.input + x.output === 0) miss("noRow");
    else byThread.set(x.thread, [...(byThread.get(x.thread) ?? []), x]);
  }
  for (const list of byThread.values()) {
    list.sort((a, b) => a.at.getTime() - b.at.getTime());
    let base: { window: string; total: number } | undefined;
    let counted = false;
    for (const x of list) {
      const total = x.input! + x.output!, window = windowOf(x.at);
      const diff = !base ? total : base.window === window ? total - base.total : null;
      const prior = base;
      base = { window, total };
      if (diff === null) { miss("crossDay"); continue; }
      if (diff < 0) { miss("nonMonotonic"); base = prior; continue; }
      if (x.fallback === true) { miss("fallback"); continue; }
      measured.tokens += diff; measured.readings++; counted = true; measuredKeys.add(x.key);
      if (x.fallback === null) configUnknown++;
    }
    if (counted) measured.threads++;
  }
  const extra = estimates.filter(e => !measuredKeys.has(e.key));
  return { measured, estimated: { tokens: extra.reduce((s, e) => s + e.tokens, 0), attempts: extra.length }, unknown, configUnknown };
}
