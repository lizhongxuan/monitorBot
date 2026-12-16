// D9 通知渠道 (roles plan, red lines 4, 13, 14; 定法 18). A channel plugin (飞书 first) gets a copy of what the
// server's own notice path tells the owner: alerts, 等你决定 cards and one-line notices (D1 告知). 不报 never goes out.
// Only this module writes the outbox and only the server sends it; there is no tool, route or token through which a
// sub-Bot reaches it. In quiet hours a one-line notice is recorded as SKIPPED_QUIET and never sent later (no
// catch-up: that would be a morning digest); alerts and cards are sent at once.
import { createHash, randomUUID } from "node:crypto";
import type { MonitorDatabase } from "./store/database.ts";
import type { StoreScope, StoreTransaction } from "./store/types.ts";
import { appendAudit } from "./store/repositories.ts";
import { readCredentials, type ChannelAuth } from "./plugins.ts";

export type ChannelTier = "alert" | "decision" | "notice" | "test";
const owner = (tx: StoreTransaction) => [tx.scope.organizationId, tx.scope.projectId, tx.scope.userId] as const;
const scoped = "organization_id=$1 AND project_id=$2 AND user_id=$3";

/** Queue one told thing for every active channel of the member. Returns how many rows were written. */
export async function queueChannelSend(tx: StoreTransaction, input: { ref: string; tier: ChannelTier; title: string; body?: string; quiet?: boolean }): Promise<number> {
  const channels = (await tx.query<{ id: string }>(`SELECT id FROM monitor_plugins WHERE ${scoped} AND kind='channel' AND status='ACTIVE'`, [...owner(tx)])).rows;
  let n = 0;
  for (const c of channels) {
    const skipped = input.tier === "notice" && input.quiet;
    const r = await tx.query(`INSERT INTO monitor_channel_sends (organization_id,project_id,user_id,id,plugin_id,ref,tier,title,body,outcome,detail)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (organization_id,project_id,user_id,plugin_id,ref) DO NOTHING`,
      [...owner(tx), randomUUID(), c.id, input.ref.slice(0, 200), input.tier, input.title.slice(0, 300) || "MonitorBot 提醒", (input.body ?? "").slice(0, 2000),
        skipped ? "SKIPPED_QUIET" : "PENDING", skipped ? "安静时段里的一行告知不发到渠道，事后也不补发" : null]);
    n += r.rowCount ?? 0;
  }
  return n;
}

export type ChannelFetch = (url: string, init: { method: "POST"; headers: Record<string, string>; body: string }) => Promise<{ status: number; text(): Promise<string> }>;

type ChannelManifest = { endpoints?: { method: string; url?: string; params?: Record<string, string | number> }[]; needs?: string[]; auth?: ChannelAuth };

// Feishu's tenant_access_token lives 2 hours; it is taken again 5 minutes before that, or when Feishu calls it invalid.
const TOKEN_EARLY_MS = 5 * 60_000;
const FEISHU_TOKEN_INVALID = new Set([99991661, 99991663, 99991664, 99991665]);
const tokens = new Map<string, { token: string; until: number }>();
/** Tests only: forget the tokens taken so far. */
export function forgetChannelTokens(): void { tokens.clear(); }

const parse = (s: string): Record<string, unknown> => { try { const v = JSON.parse(s); return v && typeof v === "object" ? v as Record<string, unknown> : {}; } catch { return {}; } };

/** Feishu: exchange the app id and secret for a tenant_access_token (cached per plugin, app and secret). */
async function feishuToken(auth: Extract<ChannelAuth, { type: "feishu_tenant_token" }>, pluginId: string, keys: Record<string, string>, send: ChannelFetch, now: number):
  Promise<{ token: string; cacheKey: string } | { error: string }> {
  const appId = keys[auth.appId], appSecret = keys[auth.appSecret];
  if (!appId || !appSecret) return { error: `还没填钥匙：${[auth.appId, auth.appSecret].filter(k => !keys[k]).join("、")}` };
  const cacheKey = createHash("sha256").update(JSON.stringify([pluginId, auth.url, appId, appSecret])).digest("hex");
  const hit = tokens.get(cacheKey);
  if (hit && hit.until > now) return { token: hit.token, cacheKey };
  let res: { status: number; text(): Promise<string> };
  try {
    res = await send(auth.url, { method: "POST", headers: { "content-type": "application/json; charset=utf-8" }, body: JSON.stringify({ app_id: appId, app_secret: appSecret }) });
  } catch (e) { return { error: "连不上飞书换取令牌：" + String((e as Error).message).slice(0, 120) }; }
  const body = parse(await res.text().catch(() => ""));
  if (res.status < 200 || res.status >= 300 || body.code !== 0 || typeof body.tenant_access_token !== "string" || !body.tenant_access_token)
    return { error: `飞书换取 tenant_access_token 失败：${res.status}${typeof body.code === "number" ? ` code ${body.code}` : ""}${typeof body.msg === "string" ? ` ${body.msg.slice(0, 80)}` : ""}` };
  const expire = typeof body.expire === "number" && body.expire > 0 ? body.expire : 7200;
  tokens.set(cacheKey, { token: body.tenant_access_token, until: now + Math.max(0, expire * 1000 - TOKEN_EARLY_MS) });
  return { token: body.tenant_access_token, cacheKey };
}

/** One message out of a channel: its bearer (the first key, or Feishu's tenant token) and Feishu's own reply code. */
async function sendOne(m: ChannelManifest, pluginId: string, keys: Record<string, string>, text: string, send: ChannelFetch, now: number): Promise<{ ok: boolean; detail: string }> {
  const ep = m.endpoints?.find(e => e.method === "POST");
  if (!ep?.url) return { ok: false, detail: "这个渠道没有发送接口" };
  const url = new URL(ep.url);
  const params = { ...(ep.params ?? {}) };
  const receiveId = params.receive_id;
  delete params.receive_id;
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
  const feishu = m.auth?.type === "feishu_tenant_token" ? m.auth : undefined;
  // Feishu's im/v1/messages takes content as a JSON string and the receiver in the body; a webhook-style channel takes the object.
  const payload = feishu ? { ...(receiveId !== undefined ? { receive_id: String(receiveId) } : {}), msg_type: "text", content: JSON.stringify({ text }) }
    : { msg_type: "text", content: { text } };
  for (let round = 0; round < 2; round++) {
    let bearer = keys[(m.needs ?? [])[0] ?? ""] ?? "", cacheKey = "";
    if (feishu) {
      const t = await feishuToken(feishu, pluginId, keys, send, now);
      if ("error" in t) return { ok: false, detail: t.error };
      bearer = t.token; cacheKey = t.cacheKey;
    }
    let res: { status: number; text(): Promise<string> };
    try {
      res = await send(url.href, { method: "POST", headers: { "content-type": "application/json; charset=utf-8", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
        body: JSON.stringify(payload) });
    } catch (e) { return { ok: false, detail: "连不上渠道：" + String((e as Error).message).slice(0, 120) }; }
    if (!feishu) return res.status >= 200 && res.status < 300 ? { ok: true, detail: "" } : { ok: false, detail: `渠道返回 ${res.status}` };
    // Feishu answers 200 with code != 0 on errors; an invalid or expired token is taken again once.
    const body = parse(await res.text().catch(() => ""));
    if (res.status >= 200 && res.status < 300 && body.code === 0) return { ok: true, detail: "" };
    if (round === 0 && typeof body.code === "number" && FEISHU_TOKEN_INVALID.has(body.code)) { tokens.delete(cacheKey); continue; }
    return { ok: false, detail: `飞书返回 ${res.status}${typeof body.code === "number" ? ` code ${body.code}` : ""}${typeof body.msg === "string" ? ` ${body.msg.slice(0, 80)}` : ""}` };
  }
  return { ok: false, detail: "飞书令牌两次都无效" };
}

/** Send what is pending (the worker's sweep). A failure is recorded once and not retried into a flood. */
export async function flushChannelSends(database: MonitorDatabase, scope: StoreScope, secret: string, send: ChannelFetch = fetch as unknown as ChannelFetch,
  now = Date.now()): Promise<number> {
  const pending = await database.transaction(scope, async tx => (await tx.query<{ id: string; plugin_id: string; title: string; body: string; manifest: ChannelManifest }>(
    `SELECT s.id, s.plugin_id, s.title, s.body, p.manifest FROM monitor_channel_sends s JOIN monitor_plugins p
       ON p.organization_id=s.organization_id AND p.project_id=s.project_id AND p.user_id=s.user_id AND p.id=s.plugin_id
      WHERE s.organization_id=$1 AND s.project_id=$2 AND s.user_id=$3 AND s.outcome='PENDING' AND p.status='ACTIVE'
      ORDER BY s.created_at LIMIT 20`, [...owner(tx)])).rows);
  let sent = 0;
  for (const p of pending) {
    const keys = await database.transaction(scope, tx => readCredentials(tx, secret, p.plugin_id));
    const r = await sendOne(p.manifest, p.plugin_id, keys, p.body ? `${p.title}\n${p.body}` : p.title, send, now);
    const outcome: "SENT" | "FAILED" = r.ok ? "SENT" : "FAILED", detail = r.detail;
    await database.transaction(scope, async tx => {
      await tx.query(`UPDATE monitor_channel_sends SET outcome=$5, detail=$6, sent_at=clock_timestamp() WHERE ${scoped} AND id=$4 AND outcome='PENDING'`,
        [...owner(tx), p.id, outcome, detail || null]);
      if (outcome === "FAILED") await appendAudit(tx, { action: "channel.send.failed", objectType: "plugin", objectId: p.plugin_id, outcome: "FAILED", details: { detail } });
    });
    if (outcome === "SENT") sent++;
  }
  return sent;
}
