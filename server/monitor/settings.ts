// D8 说着改设置 (roles plan): the settings moni may change when the owner says so, per member, in the database,
// read on every use (no restart). The table below is the server's; moni can only change a key listed here (red line
// 11) and every value is checked against its range here, whoever sends it. The env vars stay: they are each key's
// default, and for the spending limits also the upper limit (MONITOR_*_DAILY_MAX).
//
// Lowering a limit, the patrol interval and quiet hours take effect at once (one 一行告知, D1). Raising a spending
// limit opens moni's own card (budget.raise, 定法 16), and a check cadence past what the source keeps fresh opens an
// alert.criteria.change card (D4). Every change is a row in monitor_setting_changes, which 「我的设置」 shows and the
// D5 revoke card lists (定法 15: only an object's last change).
import { CADENCE, CADENCE_MIN, CADENCE_MAX, effectiveCollectorCadence } from "./poll-status.ts";
import { randomUUID } from "node:crypto";
import type { StoreTransaction } from "./store/types.ts";
import { appendAudit } from "./store/repositories.ts";
import { sourceDelivery } from "./source-profile.ts";

export type SettingKey = "patrol.interval_seconds" | "notice.quiet_hours" | "model.daily_limit" | "task.daily_limit" | "triage.per_rule_day";
export type ChangedBy = "owner" | "moni" | "agreed";
export interface QuietHours { start: string; end: string }
export type SettingValue = number | QuietHours | null;

export interface SettingDef {
  key: SettingKey;
  name: string;
  /** The default (env or built in). */
  fallback: (env: NodeJS.ProcessEnv) => SettingValue;
  min?: number;
  max?: (env: NodeJS.ProcessEnv) => number;
  /** Raising it spends more: moni's card first (budget.raise). */
  spend?: boolean;
  show: (v: SettingValue) => string;
  /** What 0 means, written on the card (D8: 调到 0 时卡上写清后果). */
  zero?: string;
}

const int = (env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number => {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`${name} must be an integer from ${min} to ${max}`);
  return value;
};
const minutes = (s: number) => s % 86_400 === 0 ? `每 ${s / 86_400} 天` : s % 3600 === 0 ? `每 ${s / 3600} 小时` : s % 60 === 0 ? `每 ${s / 60} 分钟` : `每 ${s} 秒`;
export const showSeconds = minutes;
export const showQuiet = (q: SettingValue) => q && typeof q === "object" ? `每天 ${q.start}–${q.end}` : "没有";

export const SETTINGS: Readonly<Record<SettingKey, SettingDef>> = Object.freeze({
  "patrol.interval_seconds": { key: "patrol.interval_seconds", name: "巡检间隔", min: 60, max: () => 86_400,
    fallback: env => int(env, "MONITOR_PATROL_SECONDS", 300, 60, 86_400), show: v => minutes(Number(v)) },
  "notice.quiet_hours": { key: "notice.quiet_hours", name: "安静时段", fallback: () => null, show: showQuiet },
  "model.daily_limit": { key: "model.daily_limit", name: "模型每天最多调用", min: 0, spend: true,
    fallback: env => int(env, "MONITOR_MODEL_DAILY_LIMIT", 200, 0, 1_000_000),
    max: env => Math.max(int(env, "MONITOR_MODEL_DAILY_LIMIT", 200, 0, 1_000_000), int(env, "MONITOR_MODEL_DAILY_MAX", 1000, 0, 1_000_000)),
    show: v => `每天 ${v} 次`, zero: "模型 0 次：规则判不了的都会转给你看" },
  "task.daily_limit": { key: "task.daily_limit", name: "一天最多开任务", min: 0, spend: true,
    fallback: env => int(env, "MONITOR_TASK_DAILY_LIMIT", 300, 0, 1_000_000),
    max: env => Math.max(int(env, "MONITOR_TASK_DAILY_LIMIT", 300, 0, 1_000_000), int(env, "MONITOR_TASK_DAILY_MAX", 1000, 0, 1_000_000)),
    show: v => `每天 ${v} 个`, zero: "任务 0 个：交给子 Bot 的事都会停下，明天才继续" },
  "triage.per_rule_day": { key: "triage.per_rule_day", name: "每条规则每天细查", min: 0, max: () => 20, spend: true,
    fallback: env => int(env, "MONITOR_TRIAGE_PER_RULE_DAY", 5, 0, 20), show: v => `${v} 次`, zero: "细查 0 次：规则判不了的都会直接转给你看" },
});
export const SETTING_KEYS = Object.keys(SETTINGS) as SettingKey[];
export { CADENCE, CADENCE_MIN, CADENCE_MAX, effectiveCollectorCadence } from "./poll-status.ts";
const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
const owner = (tx: StoreTransaction) => [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId] as const;
const scoped = "organization_id=$1 AND project_id=$2 AND user_id=$3";
const fail = (statusCode: number, message: string): never => { throw Object.assign(new Error(message), { statusCode }); };

export type Checked = { ok: true; value: SettingValue } | { ok: false; reason: string };

/** Red line 11: the server checks every value against the key's range; the reason names the range. */
export function checkSetting(key: SettingKey, raw: unknown, env: NodeJS.ProcessEnv = process.env): Checked {
  const def = SETTINGS[key];
  if (key === "notice.quiet_hours") {
    if (raw === null) return { ok: true, value: null };
    const q = raw as Partial<QuietHours> | undefined;
    if (!q || typeof q !== "object" || typeof q.start !== "string" || typeof q.end !== "string" || !HHMM.test(q.start) || !HHMM.test(q.end))
      return { ok: false, reason: "安静时段要写成每天一段，比如 23:00 到 08:00（可以跨零点）。" };
    if (q.start === q.end) return { ok: false, reason: "安静时段的开始和结束不能是同一个时间。" };
    return { ok: true, value: { start: q.start, end: q.end } };
  }
  const max = def.max!(env), min = def.min ?? 0;
  if (typeof raw !== "number" || !Number.isSafeInteger(raw)) return { ok: false, reason: `${def.name}要是整数，能设 ${range(key, env)}。` };
  if (raw < min || raw > max) return { ok: false, reason: `${def.name}能设 ${range(key, env)}，${def.show(raw)}超出了范围。` };
  return { ok: true, value: raw };
}

export function range(key: SettingKey, env: NodeJS.ProcessEnv = process.env): string {
  const def = SETTINGS[key];
  if (key === "notice.quiet_hours") return "每天一段，可跨零点";
  if (key === "patrol.interval_seconds") return "1 分钟到 1 天";
  return `${def.min ?? 0}–${def.max!(env)}${key === "task.daily_limit" ? " 个" : " 次"}`;
}

/** Quiet hours hold `now` (local wall clock of this computer, or `timeZone`)? Half-open [start, end); may cross midnight. */
export function inQuietHours(q: SettingValue, now: Date, timeZone?: string): boolean {
  if (!q || typeof q !== "object") return false;
  const parts = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", ...(timeZone ? { timeZone } : {}) }).formatToParts(now);
  const at = Number(parts.find(p => p.type === "hour")!.value) * 60 + Number(parts.find(p => p.type === "minute")!.value);
  const m = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3));
  const a = m(q.start), b = m(q.end);
  return a < b ? at >= a && at < b : at >= a || at < b;
}

interface Row { key: string; value: SettingValue; previous_value: SettingValue; version: number; changed_by: ChangedBy; source_words: string | null; changed_at: Date }

async function row(tx: StoreTransaction, key: string): Promise<Row | undefined> {
  return (await tx.query<Row>(`SELECT key, value, previous_value, version, changed_by, source_words, changed_at FROM monitor_settings
    WHERE ${scoped} AND key=$4`, [...owner(tx), key])).rows[0];
}

/** The member's value of a setting (their row, else the default). Read on every use, so a change needs no restart. */
export async function settingValue(tx: StoreTransaction, key: SettingKey, env: NodeJS.ProcessEnv = process.env): Promise<SettingValue> {
  const r = await row(tx, key);
  if (r) {
    // A value saved under a wider limit than the env now allows is held to the limit (the env is the upper limit).
    const checked = checkSetting(key, r.value, env);
    if (checked.ok) return checked.value;
    const max = SETTINGS[key].max?.(env);
    if (max !== undefined && typeof r.value === "number") return Math.min(r.value, max);
  }
  return SETTINGS[key].fallback(env);
}
export const settingNumber = async (tx: StoreTransaction, key: Exclude<SettingKey, "notice.quiet_hours">, env: NodeJS.ProcessEnv = process.env) =>
  Number(await settingValue(tx, key, env));

/** 定法 18: is this member in quiet hours now? */
export async function quietNow(tx: StoreTransaction, now = new Date()): Promise<boolean> {
  return inQuietHours(await settingValue(tx, "notice.quiet_hours"), now);
}

// ----- 定法 17: which monitor "这条" means, and how often a monitor that polls is checked -----

export interface PollMonitor { id: string; name: string; mode: "POLL" | "SUBSCRIBE" | "UNAVAILABLE"; cadence: number; freshness: number | null;
  floor: number; floorReason: string | null; lastActivity: number }
export type MonitorPick = { kind: "one"; monitor: PollMonitor; said: boolean } | { kind: "ask"; options: PollMonitor[] } | { kind: "push"; monitor: PollMonitor };

/**
 * 定法 17, rules only (no model): the monitor of the page or sub-session the owner is in; else one named in the
 * words (a name shared by several counts as none); else the one monitor the latest card or notice was about (moni
 * then says its name); else ask, listing at most 5 polled monitors, newest activity first. A pushed monitor is never
 * changed.
 */
export function pickMonitor(all: PollMonitor[], input: { here?: string | null; words?: string; recent?: string[] }): MonitorPick {
  const settle = (m: PollMonitor, said: boolean): MonitorPick => m.mode === "SUBSCRIBE" ? { kind: "push", monitor: m } : { kind: "one", monitor: m, said };
  const here = input.here ? all.find(m => m.id === input.here) : undefined;
  if (here) return settle(here, false);
  const words = (input.words ?? "").replace(/\s+/g, "");
  if (words) {
    const named = all.filter(m => m.name && words.includes(m.name.replace(/\s+/g, "")));
    // The longest name wins over one it contains (「支付监控」 in 「支付监控-海外」).
    const longest = named.filter(m => !named.some(o => o !== m && o.name.includes(m.name) && o.name.length > m.name.length));
    if (longest.length === 1) return settle(longest[0]!, false);
    const byId = all.find(m => words.includes(m.id));
    if (byId) return settle(byId, false);
  }
  const recent = [...new Set(input.recent ?? [])].map(id => all.find(m => m.id === id)).filter((m): m is PollMonitor => !!m);
  if (recent.length === 1) return settle(recent[0]!, true);
  return { kind: "ask", options: all.filter(m => m.mode === "POLL").sort((a, b) => b.lastActivity - a.lastActivity || a.name.localeCompare(b.name)).slice(0, 5) };
}

/** The member's running monitors with their delivery mode, cadence and lowest allowed cadence. */
export async function pollMonitors(tx: StoreTransaction): Promise<PollMonitor[]> {
  const rows = (await tx.query<{ id: string; name: string; cadence: number | null; freshness: number | null; status: string; source_type: string;
    source_ref: string | null; source_profile: unknown; override: number | null; last: Date | null; plugin_floor: number | null; plugin_rate: number | null; plugin_name: string | null }>(
    `SELECT c.id, c.name, v.cadence_seconds AS cadence, cap.refresh_seconds AS freshness, cap.status, cap.source_type, cap.source_ref, cap.source_profile,
            (SELECT (s.value #>> '{}')::int FROM monitor_settings s WHERE s.organization_id=c.organization_id AND s.project_id=c.project_id
              AND s.user_id=$3 AND s.key='${CADENCE}' || c.id::text) AS override,
            (SELECT max(a.occurred_at) FROM audit_log a WHERE a.organization_id=c.organization_id AND a.project_id=c.project_id
              AND a.object_id=c.id::text AND a.action='collector.poll') AS last,
            (SELECT (p.manifest->'provides'->>'minIntervalSeconds')::int FROM monitor_plugins p WHERE p.organization_id=c.organization_id
              AND p.project_id=c.project_id AND p.user_id=$3 AND p.capability_id=cap.id) AS plugin_floor,
            (SELECT max((e->>'rateLimitPerMinute')::int) FROM monitor_plugins p, jsonb_array_elements(p.manifest->'endpoints') e
              WHERE p.organization_id=c.organization_id AND p.project_id=c.project_id AND p.user_id=$3 AND p.capability_id=cap.id) AS plugin_rate,
            (SELECT p.name FROM monitor_plugins p WHERE p.organization_id=c.organization_id AND p.project_id=c.project_id AND p.user_id=$3
              AND p.capability_id=cap.id) AS plugin_name
       FROM collectors c
       JOIN collector_versions v ON v.organization_id=c.organization_id AND v.project_id=c.project_id AND v.collector_id=c.id AND v.version=c.running_version
       LEFT JOIN capabilities cap ON cap.organization_id=c.organization_id AND cap.project_id=c.project_id AND cap.id::text=v.definition->>'capabilityId'
      WHERE c.organization_id=$1 AND c.project_id=$2 AND c.status='ACTIVE' ORDER BY c.name LIMIT 200`, [...owner(tx)])).rows;
  return rows.map(r => {
    const mode = r.status ? sourceDelivery({ status: r.status, sourceType: r.source_type, sourceRef: r.source_ref, sourceProfile: r.source_profile }).mode : "UNAVAILABLE";
    // The floor: 10 s, the plugin's own shortest interval, and what its rate limit allows (one read per check).
    const fromRate = r.plugin_rate ? Math.ceil(60 / r.plugin_rate) : 0;
    const floor = Math.max(CADENCE_MIN, r.plugin_floor ?? 0, fromRate);
    const floorReason = floor > CADENCE_MIN ? `${r.plugin_name ?? "这个来源"}${r.plugin_floor && r.plugin_floor >= fromRate ? `最快${minutes(r.plugin_floor)}读一次` : `每分钟最多读 ${r.plugin_rate} 次`}` : "这台电脑最快 10 秒查一轮";
    return { id: r.id, name: r.name, mode, cadence: r.override ?? Number(r.cadence ?? 60), freshness: r.freshness, floor, floorReason, lastActivity: r.last ? new Date(r.last).getTime() : 0 };
  });
}

/** The cadence a collector runs at now: the member's setting, else the version's. */
export async function collectorCadence(tx: StoreTransaction, collectorId: string, versionCadence: number): Promise<number> {
  const r = await row(tx, CADENCE + collectorId);
  return effectiveCollectorCadence(versionCadence, r?.value);
}

// ----- the change itself -----

export interface ChangeRecord { objectType: "setting" | "plugin" | "tool"; objectKey: string; what: string; before: unknown; after: unknown;
  by: ChangedBy; words?: string | null; categories?: string[] }

/** One change of a setting, plugin or tool switch (「我的设置」 and the revoke card read these). */
export async function recordChange(tx: StoreTransaction, c: ChangeRecord): Promise<string> {
  const id = randomUUID();
  await tx.query(`INSERT INTO monitor_setting_changes (organization_id,project_id,user_id,id,object_type,object_key,what,before_value,after_value,
      changed_by,source_words,categories) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10,$11,$12::text[])`,
    [...owner(tx), id, c.objectType, c.objectKey.slice(0, 100), c.what.slice(0, 300), JSON.stringify(c.before ?? null), JSON.stringify(c.after ?? null),
      c.by, c.words?.trim() ? c.words.trim().slice(0, 300) : null, c.categories ?? []]);
  return id;
}

export type ChangeOutcome =
  | { kind: "applied"; what: string; changeId: string; notice: string }
  | { kind: "unchanged"; notice: string }
  | { kind: "card"; askId: string; notice: string }
  | { kind: "refused"; reason: string }
  | { kind: "ask"; question: string; options: string[] };

const words = (s: string | null | undefined) => s?.trim() ? s.trim().slice(0, 300) : null;
const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** Write the value (keeps the one before it), record the change and tell it in one line. */
async function apply(tx: StoreTransaction, key: string, name: string, show: (v: SettingValue) => string, before: SettingValue, after: SettingValue,
  by: ChangedBy, said: string | null, receipt?: { title: string; detail: string }): Promise<ChangeOutcome & { kind: "applied" }> {
  const prior = await row(tx, key);
  await tx.query(`INSERT INTO monitor_settings (organization_id,project_id,user_id,key,value,previous_value,changed_by,source_words)
      VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7,$8)
    ON CONFLICT (organization_id,project_id,user_id,key) DO UPDATE SET previous_value=monitor_settings.value, value=EXCLUDED.value,
      version=monitor_settings.version+1, changed_by=EXCLUDED.changed_by, source_words=EXCLUDED.source_words, changed_at=clock_timestamp()`,
    [...owner(tx), key, JSON.stringify(after), prior ? JSON.stringify(prior.value) : null, by, said]);
  const what = `${name}：${show(before)} → ${show(after)}`;
  const changeId = await recordChange(tx, { objectType: "setting", objectKey: key, what, before, after, by, words: said });
  await appendAudit(tx, { action: "setting.changed", objectType: "setting", objectId: key, outcome: "SUCCEEDED", details: { before, after, by, changeId } });
  const { tellNotice } = await import("./notice-reminders.ts");
  await tellNotice(tx, { event: "SETTING_CHANGED", target: { type: "setting", id: key, name: receipt?.title ?? `${name}改成${show(after)}` }, version: changeId,
    detail: receipt?.detail ?? (by === "agreed" ? "你同意的。" : said ? `按你的原话「${said}」改的。` : "") });
  return { kind: "applied", what, changeId, notice: receipt?.title ?? `已改：${what}。` };
}

/**
 * D8: change one setting. `by` moni = moni on the owner's words (setting_change); owner = the owner's own words in the
 * main session or a click; agreed = the owner approved moni's card. Out of range is refused with the range (red line
 * 11); raising a spending limit (moni, owner words) opens moni's card first (budget.raise), however it was asked.
 */
export async function changeSetting(tx: StoreTransaction, input: { key: string; value: unknown; by: ChangedBy; words?: string | null; monitor?: string | null;
  here?: string | null; recent?: string[] }, env: NodeJS.ProcessEnv = process.env): Promise<ChangeOutcome> {
  const said = words(input.words);
  if (input.key === "monitor.cadence_seconds") return changeCadence(tx, { ...input, words: said });
  if (!(SETTING_KEYS as string[]).includes(input.key))
    return { kind: "refused", reason: `这一项不能说着改。能改的只有：${SETTING_KEYS.map(k => SETTINGS[k].name).join("、")}、每条监控多久查一次。` };
  const key = input.key as SettingKey, def = SETTINGS[key];
  const checked = checkSetting(key, input.value, env);
  if (!checked.ok) return { kind: "refused", reason: checked.reason };
  const before = await settingValue(tx, key, env);
  if (same(before, checked.value)) return { kind: "unchanged", notice: `${def.name}已经是${def.show(before)}，没有改。` };
  if (def.spend && input.by !== "agreed" && Number(checked.value) > Number(before)) {
    const { openAsk } = await import("./setting-asks.ts");
    const id = await openAsk(tx, { kind: "budget.raise", objectKey: key, categories: ["budget.raise"],
      title: `调高花钱上限：${def.name}${def.show(checked.value)}`,
      payload: { key, from: before, to: checked.value, fromText: def.show(before), toText: def.show(checked.value), range: range(key, env) }, words: said });
    return { kind: "card", askId: id, notice: `调高花钱上限要你点头，卡在主会话：${def.name}${def.show(before)} → ${def.show(checked.value)}。` };
  }
  const out = await apply(tx, key, def.name, def.show, before, checked.value, input.by, said);
  return checked.value === 0 && def.zero ? { ...out, notice: `${out.notice}${def.zero}。` } : out;
}

// The planner supplies a menu position only. Bind both the initial request and
// a later approval to the same owner, branch, running collector and revision.
type WatchRef = { id: string; revision: string };
export async function changeWatchCadence(tx: StoreTransaction, ref: WatchRef, seconds: number,
  source: string | null, origin: { turnId: string } | { approvedCollector: string }): Promise<ChangeOutcome> {
  const { pairs } = await import("./github-watch.ts");
  // Lock an existing decision before the collector, as the approval path does.
  if ("turnId" in origin) await tx.query(`SELECT id FROM monitor_setting_asks WHERE ${scoped}
    AND kind='cadence.change' AND status='OPEN' AND payload->'watch'->>'id'=$4 FOR UPDATE`, [...owner(tx), ref.id]);
  const watch = (await pairs(tx, { rules: [ref.id] }, true)).get(ref.id)?.view;
  if (!watch?.active || !watch.ready || watch.revision !== ref.revision ||
      ("approvedCollector" in origin && origin.approvedCollector !== watch.collectorId))
    return { kind: "refused", reason: "这条监控已更改或停用，未调整间隔。请核对最新设置。" };
  return changeCadence(tx, { value: seconds, by: "turnId" in origin ? "moni" : "agreed",
    ...("turnId" in origin ? { turnId: origin.turnId } : {}), watchName: watch.repo + " · " + (watch.branch ?? "默认分支"),
    monitor: watch.collectorId, words: words(source), watch: { id: ref.id, revision: ref.revision } });
}

async function changeCadence(tx: StoreTransaction, input: { value: unknown; by: ChangedBy; words?: string | null; monitor?: string | null; here?: string | null;
  recent?: string[]; watch?: WatchRef; turnId?: string; watchName?: string }): Promise<ChangeOutcome> {
  const all = await pollMonitors(tx);
  if ((input.watch || (input.by === "owner" && input.monitor)) && !all.some(m => m.id === input.monitor && m.mode === "POLL"))
    return { kind: "refused", reason: "这条监控当前无法调整检查间隔。" };
  const pick = pickMonitor(all, { here: input.monitor && all.some(m => m.id === input.monitor) ? input.monitor : input.here ?? null,
    words: [input.monitor, input.words].filter(Boolean).join(" "), recent: input.recent ?? [] });
  if (pick.kind === "ask") return pick.options.length
    ? { kind: "ask", question: "哪一条？下面是定时去查的监控，对方推送的不用调：", options: pick.options.map(m => m.name) }
    : { kind: "refused", reason: "现在没有定时去查的监控，没有能调的「多久查一次」。" };
  const m = input.watchName ? { ...pick.monitor, name: input.watchName } : pick.monitor;
  if (pick.kind === "push") return { kind: "refused", reason: `「${m.name}」是对方推送的，一有变化就到，不用调多久查一次。` };
  const v = input.value;
  if (typeof v !== "number" || !Number.isSafeInteger(v)) return { kind: "refused", reason: "多久查一次要写成秒数，能设 10 秒到 1 天。" };
  if (v > CADENCE_MAX) return { kind: "refused", reason: `「${m.name}」最慢每 1 天查一次，${minutes(v)}超出了范围（能设 ${minutes(m.floor).slice(1)}到 1 天）。` };
  if (v < m.floor) return { kind: "refused", reason: `「${m.name}」最快${minutes(m.floor)}查一次，${minutes(v).slice(1)}不行：${m.floorReason}（能设 ${minutes(m.floor).slice(1)}到 1 天）。要改成${minutes(m.floor)}吗？` };
  const key = CADENCE + m.id;
  // A click on an earlier proposal must never approve a different interval.
  if (input.by !== "agreed") await tx.query(`UPDATE monitor_setting_asks
    SET status='SUPERSEDED',resolved_at=clock_timestamp() WHERE ${scoped} AND kind='cadence.change'
      AND object_key=$4 AND status='OPEN' AND (payload->'to' IS DISTINCT FROM to_jsonb($5::int)
        OR payload->'watch' IS DISTINCT FROM $6::jsonb OR $5=$7)`,
    [...owner(tx), key, v, input.watch ?? null, m.cadence]);
  if (v === m.cadence) return { kind: "unchanged", notice: `「${m.name}」已经是${minutes(v)}查一次，没有改。` };
  const name = `「${m.name}」多久查一次`;
  // D4: checking less often than the source keeps its data fresh can miss a change: that changes alert results.
  if (input.by !== "agreed" && m.freshness && v > m.freshness) {
    const { openAsk } = await import("./setting-asks.ts");
    const id = await openAsk(tx, { kind: "cadence.change", objectKey: key, categories: ["alert.criteria.change"], title: input.watch ? `调整 ${m.name} 的检查间隔` : `改「${m.name}」多久查一次：${minutes(v)}`,
      payload: { key, ...(input.watch ? { watch: input.watch, turnId: input.turnId } : {}), monitor: m.id, name: m.name, from: m.cadence, to: v, fromText: minutes(m.cadence), toText: minutes(v), freshness: m.freshness,
        effect: `来源的数据每 ${minutes(m.freshness).slice(2)}更新，改成${minutes(v)}查一次，中间的变化可能来不及提醒你。` }, words: input.words ?? null });
    if (input.watch) return { kind: "card", askId: id,
      notice: `已提议将 ${m.name} 的检查间隔从${minutes(m.cadence)}改为${minutes(v)}。确认后才会生效。` };
    return { kind: "card", askId: id, notice: `「${m.name}」改成${minutes(v)}会改告警结果，要你点头，卡在主会话。` };
  }
  // D8: the change is a new collector version (written first: a refusal there leaves the setting untouched).
  await cadenceVersion(tx, m.id, v);
  const out = await apply(tx, key, name, x => minutes(Number(x)), m.cadence, v, input.by, input.words ?? null,
    { title: `「${m.name}」已改为${minutes(v)}检查一次。`, detail: `之前${minutes(m.cadence)}检查一次。` });
  return pick.said ? { ...out, notice: `把「${m.name}」改成${minutes(v)}查一次。` } : out;
}

/**
 * D8 (collector_manage cadence): how often a monitor is checked is a new collector version, never only an override:
 * the running version's definition and key with the new cadence. D4 has already judged the change (result-preserving,
 * or the owner approved the card), so the server approves the version and puts it in service at once; the rules running
 * on the old version move to it and the poll chain continues on it (the old chain skips itself). Returns the version.
 * shortcut: the ACTIVE config combination keeps naming the old collector version (same definition, other cadence);
 * record a new combination here if a combination restore must also bring back the cadence.
 */
export async function cadenceVersion(tx: StoreTransaction, collectorId: string, seconds: number): Promise<number> {
  const { createCollectorVersion, reviewCollectorVersion, setCollectorAction } = await import("./store/repositories.ts");
  const keys = [tx.scope.organizationId, tx.scope.projectId];
  const c = (await tx.query<{ current: number; running: number; status: string; definition: Record<string, unknown>; credential_ref: string | null;
    cadence: number | null; version_id: string }>(`SELECT c.current_version AS current, c.running_version AS running, c.status, v.definition,
      v.credential_ref, v.cadence_seconds AS cadence, v.id AS version_id FROM collectors c JOIN collector_versions v ON v.organization_id=c.organization_id
      AND v.project_id=c.project_id AND v.collector_id=c.id AND v.version=c.running_version
    WHERE c.organization_id=$1 AND c.project_id=$2 AND c.id=$3 FOR UPDATE OF c`, [...keys, collectorId])).rows[0];
  if (!c || c.status !== "ACTIVE") fail(409, "这条监控没在运行，改不了多久查一次。");
  if (c!.cadence === seconds) return c!.running;
  if (c!.current !== c!.running) fail(409, "这条监控有一版草稿还在等你审。先审完草稿，再改多久查一次。");
  const next = c!.current + 1;
  const made = await createCollectorVersion(tx, { collectorId, expectedCurrentVersion: c!.current,
    content: { version: next, definition: c!.definition, credentialRef: c!.credential_ref, cadenceSeconds: seconds } }) as { id: string } | null;
  const approved = made && await reviewCollectorVersion(tx, { collectorId, version: next, decision: "approve", comment: `D8：只改多久查一次（${minutes(seconds)}）` });
  const on = approved && await setCollectorAction(tx, { collectorId, expectedCurrentVersion: next, action: "activate" });
  if (!made || !on) fail(409, "这条监控刚被改过，请再说一次。");
  await tx.query(`UPDATE rules SET running_collector_version_id=$4, updated_at=now() WHERE organization_id=$1 AND project_id=$2
    AND running_collector_version_id=$3`, [...keys, c!.version_id, made!.id]);
  const { scheduleCollectorPoll } = await import("./collector-coverage.ts");
  const at = new Date(Date.now() + seconds * 1000);
  await scheduleCollectorPoll(tx, { collectorId, collectorVersion: next, availableAt: at, dedupeKey: `collector.poll:${collectorId}:${next}:cadence` });
  await appendAudit(tx, { action: "collector.cadence.version", objectType: "collector", objectId: collectorId, outcome: "SUCCEEDED",
    details: { from: { version: c!.running, cadenceSeconds: c!.cadence }, to: { version: next, cadenceSeconds: seconds } } });
  return next;
}

/** D5: put a setting back to the value before one change (the revoke card; restore applies it again). */
export async function putSetting(tx: StoreTransaction, key: string, value: SettingValue): Promise<void> {
  // A monitor's cadence goes back as a collector version too (the setting row and what runs never disagree).
  if (key.startsWith(CADENCE) && typeof value === "number") await cadenceVersion(tx, key.slice(CADENCE.length), value);
  // The revoke is not a change of its own (定法 13): the value goes back, version and who/when stay.
  await tx.query(`INSERT INTO monitor_settings (organization_id,project_id,user_id,key,value,changed_by) VALUES ($1,$2,$3,$4,$5::jsonb,'owner')
    ON CONFLICT (organization_id,project_id,user_id,key) DO UPDATE SET previous_value=monitor_settings.value, value=EXCLUDED.value`,
    [...owner(tx), key, JSON.stringify(value)]);
}

/** The current value of a setting row as stored (undefined: no row, the default applies). */
export async function storedSetting(tx: StoreTransaction, key: string): Promise<SettingValue | undefined> {
  return (await row(tx, key))?.value;
}

export function assertKey(key: string): void {
  if (!(SETTING_KEYS as string[]).includes(key) && !/^monitor\.cadence_seconds:[0-9a-f-]{36}$/.test(key)) fail(400, "没有这个设置项。");
}
