// D9 数据来源插件（含通知渠道） (roles plan, red lines 12, 13, 16; 定法 19, 20). A plugin is one manifest: plain
// configuration naming a built-in way of reading (adapter: http_poll, webhook, local), what it provides, the GET
// endpoints it reads and the key names it needs. It never carries code and nothing in it is run (red line 12): any
// key outside the schema below is refused. Installing (access.widen), upgrading and adding a channel
// (notify.recipients.change) always wait for the owner's card; the keys are filled in the owner's browser and
// sealed here, never shown to a page or a Bot. A source plugin is tried once before it is ACTIVE.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import type { StoreTransaction } from "./store/types.ts";
import { appendAudit, upsertCapability } from "./store/repositories.ts";
import { recordChange, type ChangedBy } from "./settings.ts";

export type PluginKind = "source" | "channel";
export type Adapter = "http_poll" | "webhook" | "local";
export interface Endpoint { method: "GET" | "POST"; url: string; params?: Record<string, string | number>; rateLimitPerMinute?: number; sender?: "server-only" }
/**
 * How a channel gets its bearer (a built-in way, like adapter; never code). bearer: the first key is the bearer.
 * feishu_tenant_token: the app id and secret keys are exchanged at `url` for a tenant_access_token (Feishu's
 * auth/v3/tenant_access_token/internal), kept until shortly before it expires.
 */
export type ChannelAuth = { type: "bearer" } | { type: "feishu_tenant_token"; url: string; appId: string; appSecret: string };
export interface Manifest {
  id: string; name: string; version: number; kind: PluginKind; adapter: Adapter; auth?: ChannelAuth;
  provides: { objects?: string[]; fields?: string[]; freshnessSeconds?: number; access?: string; minIntervalSeconds?: number;
    records?: string; idField?: string; timeField?: string; sends?: string[]; to?: string };
  endpoints: Endpoint[];
  needs: string[];
}
export type PluginStatus = "TRIAL" | "ACTIVE" | "DISABLED";

const ID = /^[a-z][a-z0-9_-]{1,39}$/;
const KEY_NAME = /^[A-Z][A-Z0-9_]{1,63}$/;
const FIELD = /^[A-Za-z_][A-Za-z0-9_.]{0,79}$/;
const owner = (tx: StoreTransaction) => [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId] as const;
const scoped = "organization_id=$1 AND project_id=$2 AND user_id=$3";
const fail = (statusCode: number, message: string): never => { throw Object.assign(new Error(message), { statusCode }); };
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const only = (o: Record<string, unknown>, keys: string[], at: string) => {
  const extra = Object.keys(o).filter(k => !keys.includes(k));
  if (extra.length) throw new Error(`${at}不认识 ${extra.join("、")}：插件只是一份配置，不带代码，只能写规定的字段。`);
};
const strList = (v: unknown, at: string, re: RegExp, max: number): string[] => {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > max || v.some(x => typeof x !== "string" || !re.test(x))) throw new Error(`${at}要是最多 ${max} 个名字的列表。`);
  return [...new Set(v as string[])];
};
const posInt = (v: unknown, at: string, min: number, max: number): number | undefined => {
  if (v === undefined) return undefined;
  if (!Number.isSafeInteger(v) || (v as number) < min || (v as number) > max) throw new Error(`${at}要是 ${min}–${max} 的整数。`);
  return v as number;
};

/** Red line 12: a manifest is checked field by field; anything else (a script, a command, a hook) is refused. */
export function validateManifest(raw: unknown): { ok: true; manifest: Manifest } | { ok: false; reason: string } {
  try {
    if (!isObj(raw)) throw new Error("插件要是一份 JSON 配置。");
    only(raw, ["id", "name", "version", "kind", "adapter", "provides", "endpoints", "needs", "auth"], "插件");
    if (typeof raw.id !== "string" || !ID.test(raw.id)) throw new Error("id 用小写字母开头，2–40 位小写字母、数字、- 或 _。");
    if (typeof raw.name !== "string" || !raw.name.trim() || raw.name.length > 60) throw new Error("name 要写插件的名字（60 字以内）。");
    const version = posInt(raw.version, "version ", 1, 100_000);
    if (version === undefined) throw new Error("version 要写版本号。");
    if (raw.kind !== "source" && raw.kind !== "channel") throw new Error("kind 只能是 source（读数据）或 channel（发通知）。");
    if (!["http_poll", "webhook", "local"].includes(raw.adapter as string)) throw new Error("adapter 只能选已有的做法：http_poll、webhook、local。");
    if (!isObj(raw.provides)) throw new Error("provides 要写清来源能给什么。");
    const p = raw.provides;
    only(p, ["objects", "fields", "freshnessSeconds", "access", "minIntervalSeconds", "records", "idField", "timeField", "sends", "to"], "provides ");
    const text = (v: unknown, at: string, max = 200) => {
      if (v === undefined) return undefined;
      if (typeof v !== "string" || v.length > max || /[\0\r\n]/.test(v)) throw new Error(`${at}要是一行字（${max} 字以内）。`);
      return v;
    };
    const provides: Manifest["provides"] = {
      ...(p.objects !== undefined ? { objects: strList(p.objects, "provides.objects ", /^[a-z][a-z0-9_]{0,59}$/, 10) } : {}),
      ...(p.fields !== undefined ? { fields: strList(p.fields, "provides.fields ", FIELD, 60) } : {}),
      ...(p.freshnessSeconds !== undefined ? { freshnessSeconds: posInt(p.freshnessSeconds, "provides.freshnessSeconds ", 1, 86_400)! } : {}),
      ...(p.minIntervalSeconds !== undefined ? { minIntervalSeconds: posInt(p.minIntervalSeconds, "provides.minIntervalSeconds ", 10, 86_400)! } : {}),
      ...(p.access !== undefined ? { access: text(p.access, "provides.access ", 40)! } : {}),
      ...(p.records !== undefined ? { records: text(p.records, "provides.records ", 80)! } : {}),
      ...(p.idField !== undefined ? { idField: text(p.idField, "provides.idField ", 80)! } : {}),
      ...(p.timeField !== undefined ? { timeField: text(p.timeField, "provides.timeField ", 80)! } : {}),
      ...(p.sends !== undefined ? { sends: (Array.isArray(p.sends) ? p.sends : [p.sends]).map(s => text(s, "provides.sends ", 60)!).slice(0, 10) } : {}),
      ...(p.to !== undefined ? { to: text(p.to, "provides.to ", 120)! } : {}),
    };
    if (raw.kind === "source" && !provides.objects?.length) throw new Error("数据来源要在 provides.objects 写能给的对象类型。");
    if (!Array.isArray(raw.endpoints) || !raw.endpoints.length || raw.endpoints.length > 10) throw new Error("endpoints 要列 1–10 个接口。");
    const endpoints = raw.endpoints.map((e, i): Endpoint => {
      if (!isObj(e)) throw new Error(`第 ${i + 1} 个接口要是对象。`);
      only(e, ["method", "url", "params", "rateLimitPerMinute", "sender"], `第 ${i + 1} 个接口`);
      const url = typeof e.url === "string" ? URL.parse(e.url) : null;
      if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password || url.hash) throw new Error(`第 ${i + 1} 个接口的 url 要以 http:// 或 https:// 开头，不能带账号、密码或 #。`);
      // Sources only read (GET, as monitor_tool_endpoints). A channel sends one message, from the server only (red line 13).
      if (raw.kind === "source" && e.method !== "GET") throw new Error("数据来源只能用 GET 接口。");
      if (raw.kind === "channel" && (e.method !== "POST" || e.sender !== "server-only")) throw new Error("通知渠道只有一个发送接口：method POST，sender server-only（只有服务端能发）。");
      const params: Record<string, string | number> = {};
      if (e.params !== undefined) {
        if (!isObj(e.params) || Object.keys(e.params).length > 20) throw new Error(`第 ${i + 1} 个接口的 params 最多 20 个。`);
        for (const [k, v] of Object.entries(e.params)) {
          if (!/^[A-Za-z0-9_.-]{1,40}$/.test(k) || !(typeof v === "string" && v.length <= 200 || Number.isFinite(v))) throw new Error(`第 ${i + 1} 个接口的参数 ${k.slice(0, 40)} 无效。`);
          params[k] = v as string | number;
        }
      }
      return { method: e.method as "GET" | "POST", url: url.href, ...(Object.keys(params).length ? { params } : {}),
        ...(e.rateLimitPerMinute !== undefined ? { rateLimitPerMinute: posInt(e.rateLimitPerMinute, "rateLimitPerMinute ", 1, 600)! } : {}),
        ...(e.sender ? { sender: "server-only" as const } : {}) };
    });
    const needs = strList(raw.needs ?? [], "needs ", KEY_NAME, 5);
    let auth: ChannelAuth | undefined;
    if (raw.auth !== undefined) {
      if (raw.kind !== "channel" || !isObj(raw.auth)) throw new Error("auth 只用于通知渠道，要是一个对象。");
      const a = raw.auth;
      if (a.type === "bearer") { only(a, ["type"], "auth "); auth = { type: "bearer" }; }
      else if (a.type === "feishu_tenant_token") {
        only(a, ["type", "url", "appId", "appSecret"], "auth ");
        const url = typeof a.url === "string" ? URL.parse(a.url) : null;
        if (!url || url.protocol !== "https:" || url.username || url.password || url.hash) throw new Error("auth.url 要是 https:// 开头的换取 tenant_access_token 的地址。");
        if (typeof a.appId !== "string" || typeof a.appSecret !== "string" || !needs.includes(a.appId) || !needs.includes(a.appSecret) || a.appId === a.appSecret)
          throw new Error("auth.appId 和 auth.appSecret 要写 needs 里两把不同钥匙的名字。");
        auth = { type: "feishu_tenant_token", url: url.href, appId: a.appId, appSecret: a.appSecret };
      } else throw new Error("auth.type 只能是 bearer 或 feishu_tenant_token。");
    }
    return { ok: true, manifest: { id: raw.id, name: raw.name.trim(), version, kind: raw.kind, adapter: raw.adapter as Adapter, provides, endpoints, needs,
      ...(auth ? { auth } : {}) } };
  } catch (e) { return { ok: false, reason: (e as Error).message }; }
}

/** The hash of what the owner approved: key order does not matter. */
export function manifestHash(m: Manifest): string {
  const canon = (v: unknown): unknown => Array.isArray(v) ? v.map(canon) : isObj(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canon(v[k])])) : v;
  return createHash("sha256").update(JSON.stringify(canon(m))).digest("hex");
}

/** 定法 16: what an upgrade changes. New endpoints or keys widen access; changed fields can change alert results. */
export function upgradeCategories(from: Manifest, to: Manifest): string[] {
  const out: string[] = [];
  const set = (xs: unknown[] | undefined) => JSON.stringify([...(xs ?? []).map(x => JSON.stringify(x))].sort());
  if (set(from.endpoints) !== set(to.endpoints) || set(from.needs) !== set(to.needs) || JSON.stringify(from.auth ?? null) !== JSON.stringify(to.auth ?? null)) out.push(to.kind === "channel" ? "notify.recipients.change" : "access.widen");
  if (set(from.provides.fields) !== set(to.provides.fields) || set(from.provides.objects) !== set(to.provides.objects)
    || from.provides.records !== to.provides.records || from.provides.idField !== to.provides.idField) out.push("alert.criteria.change");
  return out.length ? out : ["access.widen"];
}

/** The card's plain words (定法 16 access.widen: 读什么，多久一次，用哪把钥匙). */
export function pluginFacts(m: Manifest): [string, string][] {
  if (m.kind === "channel") return [
    ["发给谁", m.provides.to ?? `你的${m.name}`],
    ["谁来发", "只有 MonitorBot 服务端的告知路径。子 Bot 发不了，也看不到这个渠道"],
    ["安静时段", "告警和等你决定的卡照样当场发。一行告知（自动修好、改了设置）不发，事后也不补发：它已经当场出现在 MonitorBot 里"],
    ["用哪把钥匙", m.needs.length ? `${m.needs.join("、")}：同意后在浏览器里填，moni 看不到原文` : "不用钥匙"],
  ];
  const get = m.endpoints.filter(e => e.method === "GET");
  return [
    ["要读哪些数据", `${m.name} 的 ${(m.provides.objects ?? []).join("、")}${m.provides.fields?.length ? `：${m.provides.fields.join("、")}` : ""}`],
    ["多久读一次", m.provides.freshnessSeconds ? `每 ${m.provides.freshnessSeconds >= 60 ? `${Math.round(m.provides.freshnessSeconds / 60)} 分钟` : `${m.provides.freshnessSeconds} 秒`}去查一次` : "按监控的检查间隔去查"],
    ["用哪把钥匙", m.needs.length ? `${m.needs.join("、")}：你在浏览器里填，只存在这台电脑，moni 和子 Bot 看不到原文` : "不用钥匙"],
    ["怎么读", `只用 GET 接口${get[0]?.rateLimitPerMinute ? `，每分钟最多 ${get[0].rateLimitPerMinute} 次` : ""}：${get.map(e => new URL(e.url).host).filter((h, i, a) => a.indexOf(h) === i).join("、")}`],
  ];
}

// ----- keys: sealed with the server secret, readable only by the server -----

const keyOf = (secret: string) => createHash("sha256").update("monitor-plugin-credentials\n" + secret).digest();
export function seal(secret: string, plain: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", keyOf(secret), iv);
  const body = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return ["v1", iv.toString("base64url"), c.getAuthTag().toString("base64url"), body.toString("base64url")].join(".");
}
export function unseal(secret: string, sealed: string): string | null {
  const [v, iv, tag, body] = sealed.split(".");
  if (v !== "v1" || !iv || !tag || body === undefined) return null;
  try {
    const d = createDecipheriv("aes-256-gcm", keyOf(secret), Buffer.from(iv, "base64url"));
    d.setAuthTag(Buffer.from(tag, "base64url"));
    return Buffer.concat([d.update(Buffer.from(body, "base64url")), d.final()]).toString("utf8");
  } catch { return null; }
}

export async function readCredentials(tx: StoreTransaction, secret: string, pluginId: string): Promise<Record<string, string>> {
  const rows = (await tx.query<{ name: string; sealed: string }>(`SELECT name, sealed FROM monitor_plugin_credentials WHERE ${scoped} AND plugin_id=$4`,
    [...owner(tx), pluginId])).rows;
  return Object.fromEntries(rows.map(r => [r.name, unseal(secret, r.sealed)]).filter((x): x is [string, string] => typeof x[1] === "string"));
}

export async function saveCredentials(tx: StoreTransaction, secret: string, pluginId: string, keys: Record<string, string>): Promise<void> {
  const p = await getPlugin(tx, pluginId) ?? fail(404, "没有这个插件。");
  for (const [name, value] of Object.entries(keys)) {
    if (!p.manifest.needs.includes(name)) fail(400, `${p.name} 不需要 ${name.slice(0, 64)}。`);
    if (typeof value !== "string" || !value.trim() || value.length > 4000 || /[\0\r\n]/.test(value)) fail(400, `${name} 填得不对。`);
    await tx.query(`INSERT INTO monitor_plugin_credentials (organization_id,project_id,user_id,plugin_id,name,sealed) VALUES ($1,$2,$3,$4,$5,$6)
      ON CONFLICT (organization_id,project_id,user_id,plugin_id,name) DO UPDATE SET sealed=EXCLUDED.sealed, updated_at=clock_timestamp()`,
      [...owner(tx), pluginId, name, seal(secret, value.trim())]);
  }
  await tx.query(`UPDATE monitor_plugins SET credential_ref=$5, updated_at=clock_timestamp() WHERE ${scoped} AND id=$4`, [...owner(tx), pluginId, `plugin:${pluginId}`]);
  // The value itself is never written to the audit.
  await appendAudit(tx, { action: "plugin.credential.saved", objectType: "plugin", objectId: pluginId, outcome: "SUCCEEDED", details: { names: Object.keys(keys) } });
}

// ----- the plugin rows -----

export interface PluginRow { id: string; kind: PluginKind; name: string; version: number; manifest: Manifest; manifestHash: string; previous: Manifest | null;
  status: PluginStatus; reason: string | null; approvedHash: string | null; credentialRef: string | null; installedBy: ChangedBy; installedAt: Date;
  lastReadAt: Date | null; capabilityId: string | null }

const COLS = `id, kind, name, version, manifest, manifest_hash AS "manifestHash", previous_version AS previous, status, status_reason AS reason,
  approved_hash AS "approvedHash", credential_ref AS "credentialRef", installed_by AS "installedBy", installed_at AS "installedAt",
  last_read_at AS "lastReadAt", capability_id AS "capabilityId"`;

export async function getPlugin(tx: StoreTransaction, id: string): Promise<PluginRow | undefined> {
  return (await tx.query<PluginRow>(`SELECT ${COLS} FROM monitor_plugins WHERE ${scoped} AND id=$4`, [...owner(tx), id])).rows[0];
}
export async function listPlugins(tx: StoreTransaction): Promise<PluginRow[]> {
  return (await tx.query<PluginRow>(`SELECT ${COLS} FROM monitor_plugins WHERE ${scoped} ORDER BY kind DESC, name`, [...owner(tx)])).rows;
}

/** The owner approved the install (or upgrade) card: the plugin is written in TRIAL and waits for its keys and one trial read. */
export async function writeApproved(tx: StoreTransaction, m: Manifest, by: ChangedBy): Promise<PluginRow> {
  const hash = manifestHash(m);
  await tx.query(`INSERT INTO monitor_plugins (organization_id,project_id,user_id,id,kind,name,version,manifest,manifest_hash,status,installed_by,approved_hash)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,'TRIAL',$10,$9)
    ON CONFLICT (organization_id,project_id,user_id,id) DO UPDATE SET previous_version=monitor_plugins.manifest, manifest=EXCLUDED.manifest,
      manifest_hash=EXCLUDED.manifest_hash, version=EXCLUDED.version, name=EXCLUDED.name, status='TRIAL', status_reason=NULL,
      approved_hash=EXCLUDED.approved_hash, updated_at=clock_timestamp()`,
    [...owner(tx), m.id, m.kind, m.name, m.version, JSON.stringify(m), hash, by === "owner" ? "owner" : "agreed"]);
  await appendAudit(tx, { action: "plugin.approved", objectType: "plugin", objectId: m.id, outcome: "SUCCEEDED", details: { version: m.version, hash } });
  return (await getPlugin(tx, m.id))!;
}

export interface TrialResult { ok: boolean; count: number; reason: string; sample: Record<string, unknown>[] }
export type PluginFetch = (url: string, init: { method: "GET"; headers: Record<string, string>; redirect: "error"; signal: AbortSignal }) =>
  Promise<{ status: number; text(): Promise<string> }>;

const pick = (v: unknown, path: string | undefined): unknown => !path ? v : path.split(".").reduce<unknown>((o, k) => isObj(o) ? o[k] : undefined, v);

/** One GET of a source plugin's first endpoint (the trial read, and each poll). Nothing is written. */
export async function readSource(m: Manifest, keys: Record<string, string>, f: PluginFetch = fetch as unknown as PluginFetch): Promise<TrialResult> {
  const ep = m.endpoints.find(e => e.method === "GET");
  if (m.kind !== "source" || !ep) return { ok: false, count: 0, reason: "这个插件没有读数据的接口。", sample: [] };
  const missing = m.needs.filter(n => !keys[n]);
  if (missing.length) return { ok: false, count: 0, reason: `还没填钥匙：${missing.join("、")}。`, sample: [] };
  const url = new URL(ep.url);
  for (const [k, v] of Object.entries(ep.params ?? {})) url.searchParams.set(k, String(v));
  const token = keys[m.needs[0] ?? ""];
  let res: { status: number; text(): Promise<string> };
  try {
    res = await f(url.href, { method: "GET", headers: { accept: "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, redirect: "error",
      signal: AbortSignal.timeout(10_000) });
  } catch (e) { return { ok: false, count: 0, reason: `连不上 ${url.host}：${String((e as Error).message).slice(0, 120)}`, sample: [] }; }
  if (res.status === 401 || res.status === 403) return { ok: false, count: 0, reason: `${m.name} 返回 ${res.status}：这把钥匙没有读取权限。`, sample: [] };
  if (res.status < 200 || res.status >= 300) return { ok: false, count: 0, reason: `${m.name} 返回 ${res.status}，没读到数据。`, sample: [] };
  let body: unknown;
  try { body = JSON.parse((await res.text()).slice(0, 2_000_000)); } catch { return { ok: false, count: 0, reason: `${m.name} 返回的不是 JSON。`, sample: [] }; }
  const list = pick(body, m.provides.records);
  if (!Array.isArray(list)) return { ok: false, count: 0, reason: `${m.name} 返回的数据里没有记录列表${m.provides.records ? `（${m.provides.records}）` : ""}。`, sample: [] };
  return { ok: true, count: list.length, reason: "", sample: list.filter(isObj).slice(0, 100) };
}

/**
 * After a trial read: ACTIVE when it read, else TRIAL with the reason (定法 20 stage 3a). A source plugin that is ACTIVE
 * has a data source in the catalog (plugin://<id>) that collectors read from, so a monitor can be built on it
 * without any code change.
 */
export async function settleTrial(tx: StoreTransaction, id: string, trial: TrialResult): Promise<PluginRow> {
  const p = await getPlugin(tx, id) ?? fail(404, "没有这个插件。");
  if (!trial.ok) {
    await tx.query(`UPDATE monitor_plugins SET status='TRIAL', status_reason=$5, updated_at=clock_timestamp() WHERE ${scoped} AND id=$4`,
      [...owner(tx), id, trial.reason.slice(0, 300)]);
    await appendAudit(tx, { action: "plugin.trial.failed", objectType: "plugin", objectId: id, outcome: "FAILED", details: { reason: trial.reason } });
    return (await getPlugin(tx, id))!;
  }
  let capabilityId = p.capabilityId;
  if (p.kind === "source") {
    capabilityId ??= uuidFrom(`${tx.scope.organizationId}:${tx.scope.projectId}:${tx.scope.userId}:plugin:${id}`);
    await upsertCapability(tx, { id: capabilityId, name: `${p.name}（插件）`, objectType: p.manifest.provides.objects![0]!, sourceType: "DATA_SOURCE",
      sourceRef: `plugin://${id}`, scope: { plugin: id }, outputContract: { fields: p.manifest.provides.fields ?? [] },
      freshnessSeconds: p.manifest.provides.freshnessSeconds ?? null, status: "ACTIVE", tags: ["plugin"], businessDomain: "插件",
      sourceProfile: { push: "NONE", incrementalQuery: true, historyRetentionSeconds: null,
        rateLimitPerHour: p.manifest.endpoints[0]?.rateLimitPerMinute ? p.manifest.endpoints[0].rateLimitPerMinute * 60 : null, identityScope: "你填的钥匙（只读）" } } as never);
  }
  await tx.query(`UPDATE monitor_plugins SET status='ACTIVE', status_reason=NULL, last_read_at=clock_timestamp(), capability_id=$5, updated_at=clock_timestamp()
    WHERE ${scoped} AND id=$4`, [...owner(tx), id, capabilityId]);
  await appendAudit(tx, { action: "plugin.active", objectType: "plugin", objectId: id, outcome: "SUCCEEDED", details: { read: trial.count } });
  // The first time this approved version reads, it is a change of its own (「我的设置」, the revoke card). A plugin started
  // again after a stop is that stop taken back, not a new install.
  const seen = await tx.query(`SELECT 1 FROM monitor_setting_changes WHERE ${scoped} AND object_type='plugin' AND object_key=$4
    AND after_value->>'hash'=$5 AND after_value->>'status'='ACTIVE'`, [...owner(tx), id, p.manifestHash]);
  if (!seen.rowCount) {
    const channel = p.kind === "channel";
    const what = p.previous ? `${p.name} 插件升到 v${p.version}` : channel ? `加了${p.name}通知渠道` : `装上${p.name}插件`;
    const changeId = await recordChange(tx, { objectType: "plugin", objectKey: id, what, before: { status: p.previous ? "ACTIVE" : "NONE", version: p.previous?.version ?? null },
      after: { status: "ACTIVE", hash: p.manifestHash, version: p.version }, by: p.installedBy === "owner" ? "owner" : "agreed", words: null,
      categories: [channel ? "notify.recipients.change" : "access.widen"] });
    const { tellNotice } = await import("./notice-reminders.ts");
    await tellNotice(tx, { event: "PLUGIN_CHANGED", target: { type: "plugin", id, name: channel ? `${p.name}加好了：以后要告诉你的事也发一份到${p.name}`
      : `${p.name} 插件装好了${trial.count ? `，试读读到 ${trial.count} 条` : ""}` }, version: changeId,
      detail: channel ? "只发要告诉你的事；只记在活动记录里的不发。安静时段里只发告警和等你决定的卡。子 Bot 发不了。" : "" });
  }
  return (await getPlugin(tx, id))!;
}

const uuidFrom = (s: string) => {
  const h = createHash("sha256").update(s).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

/** The monitors that read a source plugin (its collectors that are on), by name. */
export async function pluginMonitors(tx: StoreTransaction, p: PluginRow): Promise<string[]> {
  if (p.kind !== "source" || !p.capabilityId) return [];
  return (await tx.query<{ name: string }>(`SELECT c.name FROM collectors c JOIN collector_versions v ON v.organization_id=c.organization_id
      AND v.project_id=c.project_id AND v.collector_id=c.id AND v.version=c.running_version
    WHERE c.organization_id=$1 AND c.project_id=$2 AND c.status='ACTIVE' AND v.definition->>'capabilityId'=$3 ORDER BY c.name`,
    [tx.scope.organizationId, tx.scope.projectId, p.capabilityId])).rows.map(r => r.name);
}

/** Stop a plugin. Its rules stay; monitors that read it show 数据中断 (the source is off) and count under 监控. */
export async function disablePlugin(tx: StoreTransaction, id: string, by: ChangedBy, words: string | null): Promise<{ what: string; changeId: string; monitors: string[] }> {
  const p = await getPlugin(tx, id) ?? fail(404, "没有这个插件。");
  if (p.status === "DISABLED") fail(409, `${p.name} 已经停用了。`);
  const monitors = await pluginMonitors(tx, p);
  await tx.query(`UPDATE monitor_plugins SET status='DISABLED', updated_at=clock_timestamp() WHERE ${scoped} AND id=$4`, [...owner(tx), id]);
  if (p.capabilityId) await tx.query(`UPDATE capabilities SET status='DISABLED', updated_at=now() WHERE organization_id=$1 AND project_id=$2 AND id=$3`,
    [tx.scope.organizationId, tx.scope.projectId, p.capabilityId]);
  const what = p.kind === "channel" ? `停用${p.name}通知渠道` : `停用${p.name}插件${monitors.length ? `（${monitors.map(m => `「${m}」`).join("、")}显示「数据中断」）` : ""}`;
  // Taking the stop back starts reading again (a source) or sends to the channel again (notify.recipients.change).
  const changeId = await recordChange(tx, { objectType: "plugin", objectKey: id, what, before: { status: p.status }, after: { status: "DISABLED", hash: p.manifestHash },
    by, words, categories: p.kind === "channel" ? ["notify.recipients.change"] : [] });
  await appendAudit(tx, { action: "plugin.disabled", objectType: "plugin", objectId: id, outcome: "SUCCEEDED", details: { by, monitors } });
  const { tellNotice } = await import("./notice-reminders.ts");
  await tellNotice(tx, { event: "PLUGIN_CHANGED", target: { type: "plugin", id, name: what }, version: changeId,
    detail: monitors.length ? `会有 ${monitors.length} 条监控不再提醒：${monitors.join("、")}。规则还在，重新启用就能接上。` : "" });
  return { what, changeId, monitors };
}

/**
 * Start a stopped plugin again (定法 19). Unchanged manifest and keys: back to what the owner approved, no card; a
 * source is tried first (ACTIVE when it reads, TRIAL with the reason when not). A channel sending again is
 * notify.recipients.change: the caller opens the card for it; a manifest changed since needs the install card.
 */
export async function enablePlugin(tx: StoreTransaction, id: string, trial: TrialResult | null): Promise<PluginRow> {
  const p = await getPlugin(tx, id) ?? fail(404, "没有这个插件。");
  if (p.status !== "DISABLED") fail(409, `${p.name} 没有停用。`);
  if (p.approvedHash !== p.manifestHash) fail(409, `${p.name} 的配置改过了，要重新装一次（装插件要你点头）。`);
  if (p.capabilityId) await tx.query(`UPDATE capabilities SET status='ACTIVE', updated_at=now() WHERE organization_id=$1 AND project_id=$2 AND id=$3`,
    [tx.scope.organizationId, tx.scope.projectId, p.capabilityId]);
  if (p.kind === "channel") {
    await tx.query(`UPDATE monitor_plugins SET status='ACTIVE', status_reason=NULL, updated_at=clock_timestamp() WHERE ${scoped} AND id=$4`, [...owner(tx), id]);
    return (await getPlugin(tx, id))!;
  }
  return settleTrial(tx, id, trial ?? { ok: false, count: 0, reason: "还没试读。", sample: [] });
}

/** A source plugin's poll: its manifest and keys for the http_poll adapter (worker side, read only). */
export async function pluginSource(tx: StoreTransaction, secret: string, sourceRef: string): Promise<{ manifest: Manifest; keys: Record<string, string> } | null> {
  const id = /^plugin:\/\/([a-z][a-z0-9_-]{1,39})$/.exec(sourceRef)?.[1];
  if (!id) return null;
  const p = await getPlugin(tx, id);
  if (!p || p.status !== "ACTIVE" || p.kind !== "source") return null;
  return { manifest: p.manifest, keys: await readCredentials(tx, secret, id) };
}
