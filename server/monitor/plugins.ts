// D9 数据来源插件（含通知渠道） (roles plan, red lines 12, 13, 16; 定法 19, 20). A plugin is one manifest: plain
// configuration naming a built-in way of reading (adapter: http_poll, webhook, local), what it provides, the GET
// endpoints it reads and the key names it needs. It never carries code and nothing in it is run (red line 12): any
// key outside the schema below is refused. Installing (access.widen), upgrading and adding a channel
// (notify.recipients.change) always wait for the owner's card; the keys are filled in the owner's browser and
// sealed here, never shown to a page or a Bot. A source plugin is tried once before it is ACTIVE.
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { normalizeSourceTime, SOURCE_MAX_RECORDS } from "./adapters/source/contract.ts";
import type { StoreScope, StoreTransaction } from "./store/types.ts";
import { asMember, type MonitorDatabase } from "./store/database.ts";
import { appendAudit, upsertCapability } from "./store/repositories.ts";
import { HEAD_RESTRICTED, headRepository, headScope, advertisedHead, branchLabel } from "./github-head.ts";
import type { SourceReadFailure } from "./adapters/source/contract.ts";
import { memberScopes } from "./member-scope.ts";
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
  provides: { branch?: string; objects?: string[]; fields?: string[]; freshnessSeconds?: number; access?: string; minIntervalSeconds?: number;
    asOfField?: string; pagination?: { cursorParam: string; nextField: string };
    records?: string; mode?: "event" | "snapshot"; versionField?: string; idField?: string; timeField?: string; sends?: string[]; to?: string };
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
    only(p, ["branch", "objects", "fields", "freshnessSeconds", "access", "minIntervalSeconds", "asOfField", "pagination", "records", "mode", "versionField", "idField", "timeField", "sends", "to"], "provides ");
    const text = (v: unknown, at: string, max = 200) => {
      if (v === undefined) return undefined;
      if (typeof v !== "string" || v.length > max || /[\0\r\n]/.test(v)) throw new Error(`${at}要是一行字（${max} 字以内）。`);
      return v;
    };
    if (p.mode !== undefined && p.mode !== "event" && p.mode !== "snapshot") throw new Error("记录类型只能选 event 或 snapshot。");
    if ((p.mode === "snapshot" || p.versionField !== undefined) && (!p.idField || p.mode === "event" || raw.adapter !== "http_poll"))
      throw new Error("可变对象须声明轮询和对象编号。");
    const provides: Manifest["provides"] = {
      ...(p.branch !== undefined ? {branch:text(p.branch,"provides.branch ")!} : {}),
      ...(p.objects !== undefined ? { objects: strList(p.objects, "provides.objects ", /^[a-z][a-z0-9_]{0,59}$/, 10) } : {}),
      ...(p.fields !== undefined ? { fields: strList(p.fields, "provides.fields ", FIELD, 60) } : {}),
      ...(p.freshnessSeconds !== undefined ? { freshnessSeconds: posInt(p.freshnessSeconds, "provides.freshnessSeconds ", 1, 86_400)! } : {}),
      ...(p.minIntervalSeconds !== undefined ? { minIntervalSeconds: posInt(p.minIntervalSeconds, "provides.minIntervalSeconds ", 10, 86_400)! } : {}),
      ...(p.access !== undefined ? { access: text(p.access, "provides.access ", 40)! } : {}),
      ...(p.mode !== undefined ? { mode: p.mode } : {}),
      ...(p.versionField !== undefined ? { versionField: text(p.versionField, "provides.versionField ", 80)! } : {}),
      ...(p.records !== undefined ? { records: text(p.records, "provides.records ", 80)! } : {}),
      ...(p.idField !== undefined ? { idField: text(p.idField, "provides.idField ", 80)! } : {}),
      ...(p.timeField !== undefined ? { timeField: text(p.timeField, "provides.timeField ", 80)! } : {}),
      ...(p.sends !== undefined ? { sends: (Array.isArray(p.sends) ? p.sends : [p.sends]).map(s => text(s, "provides.sends ", 60)!).slice(0, 10) } : {}),
      ...(p.to !== undefined ? { to: text(p.to, "provides.to ", 120)! } : {}),
    };
    if (p.asOfField !== undefined) {
      if (raw.kind !== "source" || raw.adapter !== "http_poll" || !provides.records || !provides.idField ||
        !provides.freshnessSeconds || typeof p.asOfField !== "string" || !FIELD.test(p.asOfField))
        throw new Error("快照时间须绑定 HTTP 记录列表、稳定编号和有效时长。");
      provides.asOfField = p.asOfField;
    }
    if (p.pagination !== undefined) {
      const paging = p.pagination;
      if (raw.kind !== "source" || raw.adapter !== "http_poll" || !provides.records || !provides.idField || !isObj(paging))
        throw new Error("分页仅用于声明记录列表和稳定编号的 HTTP 轮询来源。");
      only(paging, ["nextField", "cursorParam"], "分页");
      if (typeof paging.nextField !== "string" || !FIELD.test(paging.nextField)
        || typeof paging.cursorParam !== "string" || !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(paging.cursorParam))
        throw new Error("分页要指定下一页游标字段和请求参数名。");
      provides.pagination = { nextField: paging.nextField, cursorParam: paging.cursorParam };
    }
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
    const manifest:Manifest={id:raw.id,name:raw.name.trim(),version,kind:raw.kind,adapter:raw.adapter as Adapter,provides,endpoints,needs,...(auth ? {auth} : {})};
    if (provides.pagination) {
      const name = provides.pagination.cursorParam;
      if (headRepository(manifest) || endpoints.some(e => new URL(e.url).searchParams.has(name) || Object.hasOwn(e.params ?? {}, name)))
        throw new Error("分页参数不能覆盖现有请求范围。");
    }
    if (p.branch!==undefined && !headRepository(manifest)) throw new Error("分支必须绑定到对应的 GitHub 公开仓库。");
    return {ok:true,manifest};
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
  if (JSON.stringify(from.provides.pagination) !== JSON.stringify(to.provides.pagination) || set(from.endpoints) !== set(to.endpoints) || set(from.needs) !== set(to.needs) || JSON.stringify(from.auth ?? null) !== JSON.stringify(to.auth ?? null)) out.push(to.kind === "channel" ? "notify.recipients.change" : "access.widen");
  if (set(from.provides.fields) !== set(to.provides.fields) || set(from.provides.objects) !== set(to.provides.objects)
    || from.provides.asOfField !== to.provides.asOfField || from.provides.timeField !== to.provides.timeField
    || from.provides.mode !== to.provides.mode || from.provides.versionField !== to.provides.versionField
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
  const repo = headRepository(m);
  if (repo) return [
    ["数据范围", `GitHub 公开仓库 ${repo} ${branchLabel(m.provides.branch)}的最新提交编号`],
    ["读取方式", "先匿名试读一次。另行审核并启用后每 5 分钟检查一次。"],
    ["提醒条件", "首次采集建立基准，最新提交变化时提醒。两次检查之间的多次提交合并成一次提醒。"],
    ["请求地址", m.endpoints[0]!.url + (m.provides.branch ? "?service=git-upload-pack" : "?per_page=1")],
  ];
  const get = m.endpoints.filter(e => e.method === "GET");
  return [
    ["要读哪些数据", `${m.name} 的 ${(m.provides.objects ?? []).join("、")}${m.provides.fields?.length ? `：${m.provides.fields.join("、")}` : ""}`],
    ["多久读一次", m.provides.freshnessSeconds ? `每 ${m.provides.freshnessSeconds >= 60 ? `${Math.round(m.provides.freshnessSeconds / 60)} 分钟` : `${m.provides.freshnessSeconds} 秒`}去查一次` : "按监控的检查间隔去查"],
    ["用哪把钥匙", m.needs.length ? `${m.needs.join("、")}：你在浏览器里填，只存在这台电脑，moni 和子 Bot 看不到原文` : "不用钥匙"],
    ...(m.provides.asOfField ? [["快照依据", `读取 ${m.provides.asOfField} 核对快照时间，过期或缺页时不能断定缺失。`]] as [string,string][] : []),
    ...(m.provides.pagination ? [["如何翻页", `仅在同一地址用 ${m.provides.pagination.cursorParam} 翻页，每轮最多 ${pageLimit(m)} 页`]] as [string,string][] : []),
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
  const opened = rows.map(r => [r.name, unseal(secret, r.sealed)] as const);
  // Roles review P2-2: a key that no longer opens (the server secret changed) is said as such, never read as "not filled".
  const broken = opened.filter(([, v]) => v === null).map(([n]) => n);
  if (broken.length) fail(409, `钥匙解不开：${broken.join("、")}。这台电脑的服务端密钥换过了，请在「设置」里重填钥匙。`);
  return Object.fromEntries(opened as [string, string][]);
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

export async function getPlugin(tx: StoreTransaction, id: string, lock = false): Promise<PluginRow | undefined> {
  return (await tx.query<PluginRow>(`SELECT ${COLS} FROM monitor_plugins WHERE ${scoped} AND id=$4${lock ? " FOR UPDATE" : ""}`, [...owner(tx), id])).rows[0];
}
export async function listPlugins(tx: StoreTransaction): Promise<PluginRow[]> {
  return (await tx.query<PluginRow>(`SELECT ${COLS} FROM monitor_plugins WHERE ${scoped} ORDER BY kind DESC, name`, [...owner(tx)])).rows;
}

/** The owner approved the install (or upgrade) card: the plugin is written in TRIAL and waits for its keys and one trial read. */
export async function writeApproved(tx: StoreTransaction, m: Manifest, by: ChangedBy, createOnly=false): Promise<PluginRow> {
  const hash = manifestHash(m);
  const inserted=await tx.query(`INSERT INTO monitor_plugins (organization_id,project_id,user_id,id,kind,name,version,manifest,manifest_hash,status,installed_by,approved_hash)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,'TRIAL',$10,$9)
    ON CONFLICT (organization_id,project_id,user_id,id) DO UPDATE SET previous_version=monitor_plugins.manifest, manifest=EXCLUDED.manifest,
      manifest_hash=EXCLUDED.manifest_hash, version=EXCLUDED.version, name=EXCLUDED.name, status='TRIAL', status_reason=NULL,
      approved_hash=EXCLUDED.approved_hash, updated_at=clock_timestamp() WHERE NOT $11::boolean`,
    [...owner(tx), m.id, m.kind, m.name, m.version, JSON.stringify(m), hash, by === "owner" ? "owner" : "agreed",createOnly]);
  if (!inserted.rowCount) fail(409,"来源已变化，请重新核对。");
  await appendAudit(tx, { action: "plugin.approved", objectType: "plugin", objectId: m.id, outcome: "SUCCEEDED", details: { version: m.version, hash } });
  return (await getPlugin(tx, m.id))!;
}

export interface TrialResult { failure?: SourceReadFailure; githubRestricted?: boolean; observedAt?: string; pages?: number; incomplete?: string; ok: boolean; count: number; reason: string; sample: Record<string, unknown>[] }
export type PluginFetch = (url: string, init: { method: "GET"; headers: Record<string, string>; redirect: "error"; signal: AbortSignal }) =>
  Promise<{ status: number; headers?: { get(name: string): string | null }; body?: ReadableStream<Uint8Array> | null; text(): Promise<string> }>;

const pick = (v: unknown, path: string | undefined): unknown => !path ? v : path.split(".").reduce<unknown>((o, k) => isObj(o) ? o[k] : undefined, v);

// Limit decoded bytes while reading, including compressed or chunked responses.
// Injected transports without a stream use the same cumulative byte budget.
async function sourceBody(response: Awaited<ReturnType<PluginFetch>>, remaining: number) {
  if (!response.body) {
    const raw = await response.text();
    return Buffer.byteLength(raw) <= remaining ? raw : null;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      remaining -= value.byteLength;
      if (remaining < 0) { await reader.cancel(); return null; }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  return new TextDecoder("utf-8", {fatal:true}).decode(Buffer.concat(chunks));
}

const pageLimit = (m: Manifest) => Math.min(20, m.endpoints[0]?.rateLimitPerMinute ?? 20);

// Only response metadata can delay a poll. Do not retain arbitrary headers,
// let ordinary 403s masquerade as quota errors, or let a server stall us forever.
export function readFailure({status,headers}:Awaited<ReturnType<PluginFetch>>):SourceReadFailure {
  const now=Date.now();
  const value=headers?.get("retry-after")?.trim() ?? "";
  const after=/^\d+$/.test(value) ? now+Number(value)*1000 : value.endsWith("GMT") ? Date.parse(value) : NaN;
  const depleted=headers?.get("x-ratelimit-remaining")==="0";
  const reset=depleted ? Number(headers?.get("x-ratelimit-reset"))*1000 : 0;
  const limited=status===429 || (status===403 && (depleted || Number.isFinite(after)));
  const kind=limited ? "rate_limit" : status===401 || status===403 ? "access_denied" : "http";
  if (!limited && status!==503) return {kind,status};
  const until=Math.max(...[after,reset].filter(t=>Number.isFinite(t) && t>now));
  const retryAt=until>now ? Math.min(until,now+86400000) : limited ? now+900000 : undefined;
  return retryAt === undefined ? {kind,status} : {kind,status,retryAt};
}

/** Read the first authorized endpoint. Extra GETs require an approved, fixed cursor parameter. */
export async function readSource(m: Manifest, keys: Record<string, string>, f: PluginFetch = fetch as unknown as PluginFetch, pollLimit?: number): Promise<TrialResult> {
  const ep = m.endpoints.find(e => e.method === "GET");
  // D9 webhook (roles review P2-5): a source that only pushes has nothing to read; its trial is that it is set up to
  // receive (its key is filled). A webhook source that also lists a GET endpoint is read once like any other.
  if (m.kind === "source" && m.adapter === "webhook" && !ep) {
    const missing = m.needs.filter(n => !keys[n]);
    return missing.length ? { ok: false, count: 0, reason: `还没填钥匙：${missing.join("、")}。`, sample: [] } : { ok: true, count: 0, reason: "", sample: [] };
  }
  if (m.kind !== "source" || !ep) return { ok: false, count: 0, reason: "这个插件没有读数据的接口。", sample: [] };
  const missing = m.needs.filter(n => !keys[n]);
  if (missing.length) return { ok: false, count: 0, reason: `还没填钥匙：${missing.join("、")}。`, sample: [] };
  const url = new URL(ep.url);
  for (const [k, v] of Object.entries(ep.params ?? {})) url.searchParams.set(k, String(v));
  const token = keys[m.needs[0] ?? ""];
  const repository = headRepository(m);
  const branch = repository && m.provides.branch;
  const signal = AbortSignal.timeout(10_000);
  const paging = m.provides.pagination;
  const seen = new Set<string>();
  const rows: Record<string, unknown>[] = [];
  const gaps: string[] = [];
  let count = 0, pages = 0, bytes = 0;
  let expected: number | null = null;
  let observedAt: string | undefined;
  const ids = new Set<string>();
  const partial = (reason: string): TrialResult => ({ ok: true, count, pages, ...(observedAt ? { observedAt } : {}), reason: "", sample: rows.slice(0, pollLimit ?? 100),
    incomplete: [...gaps, reason].filter(Boolean).join("，") });
  async function readPage(): Promise<TrialResult> {
    let res: Awaited<ReturnType<PluginFetch>>;
    try {
      res = await f(url.href, { method: "GET", headers: { ...(branch ? {"Git-Protocol":"version=0",accept:"application/x-git-upload-pack-advertisement"} : {accept:"application/json"}), ...(token && !repository ? { authorization: `Bearer ${token}` } : {}) }, redirect: "error",
        signal });
    } catch { return { ok: false, count: 0, failure:{kind:"connection"}, reason: `连不上 ${url.host}，请检查网络。`, sample: [] }; }
    if (res.status < 200 || res.status >= 300) {
      await res.body?.cancel().catch(()=>{});
      const failure=readFailure(res);
      const failed={ok:false,count:0,failure,sample:[]};
      if (repository && res.status===404) return {...failed,reason:"无法公开读取该仓库。请核对名称和可见性，私有仓库需要另行授权。"};
      if (repository && (res.status===403 || res.status===429)) return {...failed,githubRestricted:true,reason:HEAD_RESTRICTED};
      if (failure.kind==="access_denied") return {...failed, reason:`${m.name} 返回 ${res.status}：这把钥匙没有读取权限。`};
      return {...failed,reason:`${m.name} 返回 ${res.status}，没读到数据。`};
    }
    let body: unknown;
    try {
      const raw = await sourceBody(res, 2_000_000-bytes);
      if (raw === null) return { ok: false, count: 0, reason: "响应过大，未能查全。", sample: [] };
      bytes += Buffer.byteLength(raw);
      if (repository && branch) {
        const sha=res.status===200 ? advertisedHead(raw,branch) : undefined;
        if (!sha) return {ok:false,count:0,sample:[],reason:sha===null ? "找不到分支「"+branch+"」，请核对拼写和大小写。" : "没有读到完整的 GitHub 分支记录，请稍后再试。"};
        return {ok:true,count:1,reason:"",sample:[{repository,branch,sha}]};
      }
      body = JSON.parse(raw);
    } catch { return { ok: false, count: 0, reason: `${m.name} 返回的不是 JSON。`, sample: [] }; }
    if (repository) {
      // The first item IS the complete snapshot of HEAD. Older history (Link: next)
      // is outside this source's scope. Drop all metadata, including author details.
      const sha = Array.isArray(body) && body.length === 1 && isObj(body[0]) ? body[0].sha : null;
      if (res.status !== 200 || typeof sha !== "string" || !/^[a-f0-9]{40}$/i.test(sha))
        return { ok: false, count: 0, reason: "没有读到默认分支的有效提交编号，请核对仓库和访问权限。", sample: [] };
      return { ok: true, count: 1, reason: "", sample: [{ repository, sha }] };
    }
    const list = pick(body, m.provides.records);
    if (!Array.isArray(list)) return { ok: false, count: 0, reason: `${m.name} 返回的数据里没有记录列表${m.provides.records ? `（${m.provides.records}）` : ""}。`, sample: [] };
    pages++;
    const valid = list.filter(isObj);
    if (m.provides.asOfField) {
      const date = pick(body, m.provides.asOfField);
      const stamp = typeof date === "string" && normalizeSourceTime(date);
      if (!stamp || stamp.getTime() > Date.now() || Date.now() - stamp.getTime() > (m.provides.freshnessSeconds ?? 0) * 1000)
        return { ok: false, count: 0, reason: "缺少可信快照时间，或来源快照已过期。", sample: [] };
      if (observedAt && stamp.toISOString() !== observedAt) gaps.push("分页快照时间不一致");
      observedAt ??= stamp.toISOString();
    }
    if (paging || m.provides.asOfField) {
      for (const row of valid) {
        const id = pick(row, m.provides.idField);
        if ((!Number.isSafeInteger(id) && (typeof id !== "string" || !id.trim() || id.length > 500)) || ids.has(String(id))) {
          gaps.push("分页记录编号重复或无效");
          break;
        }
        ids.add(String(id));
      }
    }
    rows.push(...valid.slice(0, (pollLimit ?? 100) - rows.length));
    count += list.length;
    if (valid.length !== list.length) gaps.push(`跳过 ${list.length - valid.length} 条非对象记录`);
    const limit = pollLimit ?? SOURCE_MAX_RECORDS;
    if (count > limit) return partial(`超过 ${limit} 条上限`);
    const containers = [body];
    for (const field of (m.provides.records ?? "").split(".").slice(0, -1))
      containers.push(pick(containers.at(-1), field));
    const meta = containers.flatMap(o => [o, pick(o, "pagination"), pick(o, "meta")]).filter(isObj);
    for (const o of meta) {
      if (o.total == null) continue;
      const total = Number(o.total);
      if (!Number.isSafeInteger(total) || total < 0 || (expected !== null && expected !== total)) gaps.push("来源记录总数无效或中途变化");
      else expected = total;
    }
    if (res.status === 206) gaps.push("来源只返回了部分内容");
    const cursor = paging && pick(body, paging.nextField);
    if (paging && cursor !== null && cursor !== "") {
      if ((typeof cursor !== "string" && !Number.isSafeInteger(cursor)) || !/^[A-Za-z0-9._~+=/-]{1,1024}$/.test(String(cursor)))
        return partial("缺少有效的下一页游标或结束标记");
      if (seen.has(String(cursor))) return partial("来源分页游标重复");
      if (pages >= pageLimit(m) || count >= limit) return partial("达到本轮读取上限，来源还有未读页");
      seen.add(String(cursor));
      url.searchParams.set(paging.cursorParam, String(cursor));
      const next = await readPage();
      return next.ok ? next : partial(`第 ${pages + 1} 页未读到：${next.reason}`);
    }
    if (m.provides.asOfField && !paging && expected===null) gaps.push("来源没有声明总条数，无法核实是否查全");
    if (/rel\s*=\s*"?next\b/i.test(res.headers?.get("link") ?? "")
      || meta.some(o => o.has_more || o.hasMore || o.next || o.next_cursor || o.nextCursor || o.next_page || o.nextPage)
      || (expected !== null && expected !== count)) gaps.push("来源还有未读页或记录数不符");
    return partial("");
  }
  const result = await readPage();
  if (!pollLimit && result.incomplete && (paging || m.provides.asOfField))
    return { ...result, ok: false, reason: result.incomplete };
  return result;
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
    const repository = headRepository(p.manifest);
    await upsertCapability(tx, { id: capabilityId, name: repository ? "GitHub · "+repository+(p.manifest.provides.branch ? " · "+p.manifest.provides.branch : "") : `${p.name}（插件）`, objectType: p.manifest.provides.objects![0]!, sourceType: "DATA_SOURCE",
      sourceRef: `plugin://${id}`, scope: repository ? headScope(repository,p.manifest.provides.branch) : { plugin: id }, credentialRef: `plugin:${id}`, outputContract: { fields: p.manifest.provides.fields ?? [] },
      freshnessSeconds: p.manifest.provides.freshnessSeconds ?? null, status: "ACTIVE", tags: ["plugin"], businessDomain: "插件",
      // http_poll: read on a cadence. webhook: the other side pushes (to /api/monitor/sources/<capability>/events with the
      // plugin's first key as its bearer); with a GET endpoint missed pushes can be read again.
      sourceProfile: { push: p.manifest.adapter === "webhook" ? (p.manifest.endpoints.some(e => e.method === "GET") ? "RELIABLE" : "BEST_EFFORT") : "NONE",
        incrementalQuery: p.manifest.endpoints.some(e => e.method === "GET"), historyRetentionSeconds: null,
        rateLimitPerHour: p.manifest.endpoints[0]?.rateLimitPerMinute ? p.manifest.endpoints[0].rateLimitPerMinute * 60 : null, identityScope: repository ? "公开仓库（匿名只读）" : "你填的钥匙（只读）" } } as never);
  }
  await tx.query(`UPDATE monitor_plugins SET status='ACTIVE', status_reason=NULL, last_read_at=clock_timestamp(), capability_id=$5, updated_at=clock_timestamp()
    WHERE ${scoped} AND id=$4`, [...owner(tx), id, capabilityId]);
  await syncPluginEndpoints(tx, p, true);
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

/**
 * D9 (roles review P2-5): a source plugin's GET endpoints are written into monitor_tool_endpoints while it is ACTIVE, so
 * api_call reaches them with that table's own rules (GET only, a rate per minute, no key: the plugin's key stays with
 * the server). Stopped or taken back: they are revoked. Names are <plugin> and <plugin>-2 ….
 */
export async function syncPluginEndpoints(tx: StoreTransaction, p: Pick<PluginRow, "id" | "kind" | "manifest">, on: boolean): Promise<void> {
  const names = (n: number) => n === 0 ? p.id : `${p.id.slice(0, 36)}-${n + 1}`;
  await tx.query(`UPDATE monitor_tool_endpoints SET revoked_at=clock_timestamp() WHERE ${scoped} AND revoked_at IS NULL
    AND (name=$4 OR name LIKE $5)`, [...owner(tx), p.id, `${p.id.slice(0, 36)}-%`]);
  if (!on || p.kind !== "source") return;
  const gets = p.manifest.endpoints.filter(e => e.method === "GET");
  for (const [i, e] of gets.entries()) {
    const url = new URL(e.url);
    url.search = "";
    await tx.query(`INSERT INTO monitor_tool_endpoints (id,organization_id,project_id,user_id,name,url,params,per_minute) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [randomUUID(), ...owner(tx), names(i), url.href.slice(0, 500), Object.keys(e.params ?? {}), Math.min(60, e.rateLimitPerMinute ?? 10)]);
  }
}

/** D4 replay of a plugin upgrade (roles review P2-5): the fields the monitors on this source read, by rule. */
export async function fieldsReadOnSource(tx: StoreTransaction, capabilityId: string | null): Promise<string[]> {
  if (!capabilityId) return [];
  const { ruleFields } = await import("./patrol.ts");
  const rows = (await tx.query<{ definition: unknown }>(`SELECT v.definition FROM rules r JOIN rule_versions v ON v.organization_id=r.organization_id
      AND v.project_id=r.project_id AND v.rule_id=r.id AND v.version=coalesce(r.running_version, r.current_version)
    WHERE r.organization_id=$1 AND r.project_id=$2 AND r.status<>'RETIRED' AND v.definition->>'capabilityId'=$3`,
    [tx.scope.organizationId, tx.scope.projectId, capabilityId])).rows;
  return [...new Set(rows.flatMap(r => ruleFields(r.definition)))];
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
  await syncPluginEndpoints(tx, p, false);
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

/**
 * Roles review P0-1: the worker's poll of plugin://<id>. A plugin is the member's own row (RLS), so it is read in the
 * scope of the member who installed it, never in the worker's.
 */
export async function memberPluginSource(database: MonitorDatabase, projectScope: StoreScope, secret: string, sourceRef: string, capabilityId: string) {
  const members = await memberScopes(database, projectScope);
  return database.transaction(projectScope, async tx => {
    const owners: string[] = [];
    for (const { userId } of members) {
      const match = await asMember(tx, userId, t => t.query(`SELECT 1 FROM monitor_plugins WHERE ${scoped}
        AND kind='source' AND status='ACTIVE' AND capability_id=$4 AND 'plugin://' || id=$5 FOR SHARE`,
        [...owner(t), capabilityId, sourceRef]));
      if (match.rowCount) owners.push(userId);
    }
    if (owners.length !== 1) throw new Error("无法唯一确定采集来源的所属成员，已停止读取。");
    return asMember(tx, owners[0]!, t => pluginSource(t, secret, sourceRef));
  });
}

/** A source plugin's poll: its manifest and keys for the http_poll adapter (worker side, read only). */
export async function pluginSource(tx: StoreTransaction, secret: string, sourceRef: string): Promise<{ manifest: Manifest; keys: Record<string, string> } | null> {
  const id = /^plugin:\/\/([a-z][a-z0-9_-]{1,39})$/.exec(sourceRef)?.[1];
  if (!id) return null;
  const p = await getPlugin(tx, id);
  if (!p || p.status !== "ACTIVE" || p.kind !== "source") return null;
  return { manifest: p.manifest, keys: await readCredentials(tx, secret, id) };
}
