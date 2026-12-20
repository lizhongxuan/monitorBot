// D10「我的设置」 (roles plan, 定法 21-23): one page for what moni may change for the owner. Every row says its value,
// who changed it last (you / moni / 你同意的), when and the owner's own words, all from monitor_setting_changes, the
// same rows the D5 revoke card lists, so the page and the card never disagree. Asks still waiting (raise a limit,
// install a plugin, add a channel) are the same rows the main session shows as cards.
import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import type { MonitorDatabase } from "./store/database.ts";
import type { StoreScope, StoreTransaction } from "./store/types.ts";
import type { ChangeMeta, MySettingsView, PluginRowView, SettingRowView, ToolRowView } from "../../web/monitor/src/my-settings-contract.ts";
import { CADENCE, CADENCE_MAX, SETTINGS, SETTING_KEYS, changeSetting, quietNow, pollMonitors, range, settingValue, showSeconds } from "./settings.ts";
import { branchLabel, headRepository } from "./github-head.ts";
import { getPlugin, listPlugins, pluginMonitors, readCredentials, readSource, settleTrial, type PluginFetch, type TrialResult } from "./plugins.ts";
import { listAsks, settleAskTrial } from "./setting-asks.ts";
import { offTools, residentNames, switchable, TOOL_LABELS } from "./tool-prefs.ts";
import { REGISTRY } from "./tools/registry.ts";
import { queueChannelSend } from "./channels.ts";

const owner = (tx: StoreTransaction) => [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId] as const;
const scoped = "organization_id=$1 AND project_id=$2 AND user_id=$3";

interface ChangeRow { id: string; object_type: string; object_key: string; what: string; changed_by: "owner" | "moni" | "agreed"; source_words: string | null;
  created_at: Date; revoked_at: Date | null; revocable: boolean }

async function lastChanges(tx: StoreTransaction): Promise<Map<string, ChangeMeta>> {
  const rows = (await tx.query<ChangeRow>(`SELECT DISTINCT ON (object_type, object_key) id, object_type, object_key, what, changed_by, source_words, created_at, revoked_at
      FROM monitor_setting_changes WHERE ${scoped} ORDER BY object_type, object_key, created_at DESC, id DESC`, [...owner(tx)])).rows;
  const live = await liveKeys(tx);
  return new Map(rows.map(r => [`${r.object_type}:${r.object_key}`, {
    by: r.changed_by, at: (r.revoked_at ?? r.created_at).toISOString(), words: r.source_words, what: r.what,
    changeKey: live.get(`${r.object_type}:${r.object_key}`) ?? null, revoked: !!r.revoked_at }]));
}

/** The revoke card key of each object's last change still in effect (定法 15), from the revoke module itself. */
async function liveKeys(tx: StoreTransaction): Promise<Map<string, string>> {
  const { revocableMine } = await import("./revoke.ts");
  return new Map((await revocableMine(tx)).map(c => [`${c.type}:${c.objectId}`, c.key]));
}

/** Serialize edits to one member's field. A stale browser must not replace a newer edit or an open proposal. */
export async function changeMySetting(tx: StoreTransaction, key: string, original: unknown, value: unknown) {
  const setting = SETTING_KEYS.find(k => k === key);
  const monitor = key.startsWith(CADENCE) ? key.slice(CADENCE.length) : null;
  if (!setting && !monitor) return null;
  const scope = [...owner(tx), key];
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [JSON.stringify(["settings-edit", ...scope])]);
  const pending = await tx.query(`SELECT 1 FROM monitor_setting_asks WHERE ${scoped}
    AND object_key=$4 AND status='OPEN' AND kind IN ('budget.raise','cadence.change') LIMIT 1`, scope);
  if (pending.rowCount) return null;
  const current = setting ? await settingValue(tx, setting) :
    (await pollMonitors(tx)).find(m => m.mode === "POLL" && m.id === monitor)?.cadence;
  if (current === undefined || !isDeepStrictEqual(current, original)) return null;
  return changeSetting(tx, {key: setting ?? "monitor.cadence_seconds", monitor, value, by: "owner"});
}

export async function mySettings(tx: StoreTransaction): Promise<MySettingsView> {
  const changes = await lastChanges(tx);
  const asks = await listAsks(tx);
  const open = asks.filter(a => a.status === "OPEN");
  const waitingOn = (key: string) => open.find(a => a.objectKey === key && a.kind !== "tool.blocked")?.id ?? null;
  const settings: SettingRowView[] = [];
  for (const key of SETTING_KEYS) {
    const def = SETTINGS[key], v = await settingValue(tx, key), d = def.fallback(process.env);
    const bounds = { min: def.min ?? 0, max: def.max?.(process.env) ?? 0 };
    settings.push({ key, control: typeof v !== "number" ? { kind: "quiet", value: v }
      : def.spend ? { kind: "limit", value: v, ...bounds, unit: key === "task.daily_limit" ? "个" : "次", zero: def.zero ?? "" }
      : { kind: "interval", value: v, ...bounds }, name: def.name, value: def.show(v), isDefault: JSON.stringify(v) === JSON.stringify(d), defaultText: def.show(d), range: range(key),
      last: changes.get(`setting:${key}`) ?? null, waiting: waitingOn(key) });
  }
  for (const m of await pollMonitors(tx)) {
    const key = CADENCE + m.id;
    settings.push({ key, name: `「${m.name}」多久查一次`,
      ...(m.mode === "POLL" ? { control: { kind: "interval" as const, value: m.cadence, min: m.floor, max: CADENCE_MAX } } : {}),
      value: m.mode === "SUBSCRIBE" ? "对方推送" : m.mode === "UNAVAILABLE" ? "来源暂不可用" : showSeconds(m.cadence),
      isDefault: !changes.has(`setting:${key}`), defaultText: "建监控时定", range: m.mode === "SUBSCRIBE" ? "对方一有变化就推过来，不用调" : `${showSeconds(m.floor).slice(1).trim()}到 1 天`,
      last: changes.get(`setting:${key}`) ?? null, ...(m.mode === "SUBSCRIBE" ? { pushed: true } : {}), waiting: waitingOn(key) });
  }
  const plugins: PluginRowView[] = [];
  for (const p of await listPlugins(tx)) {
    const keys = (await tx.query<{ name: string }>(`SELECT name FROM monitor_plugin_credentials WHERE ${scoped} AND plugin_id=$4`, [...owner(tx), p.id])).rows.map(r => r.name);
    const repo=headRepository(p.manifest);
    plugins.push({ id: p.id, kind: p.kind, name: repo ? "GitHub · "+repo+" "+branchLabel(p.manifest.provides.branch) : p.name, status: p.status,
      statusText: p.status === "ACTIVE" ? (p.kind === "channel" ? "已加 · 只发要告诉你的事" : "在用（ACTIVE）") : p.status === "TRIAL" ? (p.reason ? "试用中（TRIAL）· 试读没读到" : "试用中（TRIAL）· 等你填钥匙") : "已停用",
      reason: p.reason, lastReadAt: p.lastReadAt?.toISOString() ?? null, monitors: await pluginMonitors(tx, p), needs: p.manifest.needs,
      hasKeys: p.manifest.needs.every(n => keys.includes(n)), last: changes.get(`plugin:${p.id}`) ?? null, waiting: waitingOn(p.id) });
  }
  // An install still waiting (the plugin is not written yet) shows as its own row: 没装 · 等你决定.
  for (const a of open.filter(a => (a.kind === "plugin.install" || a.kind === "channel.add") && !plugins.some(p => p.id === a.objectKey))) {
    const m = a.manifest as { name?: string; kind?: "source" | "channel"; needs?: string[] };
    plugins.push({ id: a.objectKey, kind: m.kind ?? "source", name: m.name ?? a.objectKey, status: "NONE", statusText: m.kind === "channel" ? "没加" : "没装",
      reason: null, lastReadAt: null, monitors: [], needs: m.needs ?? [], hasKeys: false, last: null, waiting: a.id });
  }
  const off = new Map((await offTools(tx)).map(t => [t.tool, t]));
  // The design's named tools first (TOOL_LABELS); every other switchable tool after them, named by its Chinese words.
  const zh = (d: string) => (/[\u4e00-\u9fff][^.]*$/.exec(d)?.[0] ?? d).replace(/[。.]$/, "").slice(0, 40);
  const tools: ToolRowView[] = switchable().map(t => ({ name: t.name, label: TOOL_LABELS[t.name]?.[0] ?? zh(t.description),
    use: TOOL_LABELS[t.name]?.[1] ?? "", off: off.has(t.name), last: changes.get(`tool:${t.name}`) ?? null, main: !!TOOL_LABELS[t.name] }))
    .sort((a, b) => Number(b.main) - Number(a.main));
  const resident = residentNames().map(name => ({ name, label: zh(REGISTRY.find(t => t.name === name)?.description ?? name) }));
  const prefs = (await tx.query<{ id: string; topic: string; value: string; previous_value: string | null; updated_at: Date }>(
    `SELECT id, topic, value, previous_value, updated_at FROM monitor_preferences WHERE ${scoped} AND status='active' ORDER BY updated_at DESC LIMIT 50`, [...owner(tx)])).rows;
  return { settings, plugins, tools, resident, asks, quietNow: await quietNow(tx),
    preferences: prefs.map(p => ({ id: p.id, topic: p.topic, value: p.value, previous: p.previous_value, at: p.updated_at.toISOString(),
      changeKey: `preference:${p.id}:${p.updated_at.getTime()}` })) };
}

export let trialFetch: PluginFetch | undefined;
/** Tests: the plugin's HTTP reads (a local server or a stub). */
export const usePluginFetch = (f: PluginFetch | undefined) => { trialFetch = f; };

/**
 * One trial read of a plugin, outside any transaction (it waits on the network), then its result in one: ACTIVE or
 * TRIAL with the reason; the install card moves to done or fail (定法 20). A channel is "tried" by queueing one test
 * message ("MonitorBot：…接上了") through the server's own path.
 */
export async function tryPlugin(database: MonitorDatabase, scope: StoreScope, secret: string, id: string): Promise<{ trial: TrialResult; plugin: PluginRowView["status"] }> {
  const loaded = await database.transaction(scope, async tx => {
    const p = await getPlugin(tx, id);
    return p ? { p, keys: await readCredentials(tx, secret, id) } : undefined;
  });
  if (!loaded) throw Object.assign(new Error("没有这个插件。"), { statusCode: 404 });
  const { p, keys } = loaded;
  if (p.status === "DISABLED") throw Object.assign(new Error("插件已停用，请先启用。"), { statusCode: 409 });
  const missing = p.manifest.needs.filter(n => !keys[n]);
  const trial: TrialResult = p.kind === "channel"
    ? missing.length ? { ok: false, count: 0, reason: `还没填钥匙：${missing.join("、")}。`, sample: [] } : { ok: true, count: 0, reason: "", sample: [] }
    : await readSource(p.manifest, keys, trialFetch);
  const after = await database.transaction(scope, async tx => {
    // Never apply an earlier network response to a replaced or disabled source.
    const current = await tx.query(`SELECT id FROM monitor_plugins WHERE ${scoped} AND id=$4
      AND manifest_hash=$5 AND status=$6 FOR UPDATE`, [...owner(tx), id, p.manifestHash, p.status]);
    if (!current.rowCount) throw Object.assign(new Error("插件状态已变化，请刷新后核对。"), { statusCode: 409 });
    const row = await settleTrial(tx, id, trial);
    await settleAskTrial(tx, id, trial.ok, trial.reason);
    if (trial.ok && p.kind === "channel") await queueChannelSend(tx, { ref: "test:" + randomUUID(), tier: "test", title: `MonitorBot：${p.name}通知接上了` });
    return row.status;
  });
  return { trial, plugin: after };
}
