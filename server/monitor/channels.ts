// D9 通知渠道 (roles plan, red lines 4, 13, 14; 定法 18). A channel plugin (飞书 first) gets a copy of what the
// server's own notice path tells the owner: alerts, 等你决定 cards and one-line notices (D1 告知). 不报 never goes out.
// Only this module writes the outbox and only the server sends it; there is no tool, route or token through which a
// sub-Bot reaches it. In quiet hours a one-line notice is recorded as SKIPPED_QUIET and never sent later (no
// catch-up: that would be a morning digest); alerts and cards are sent at once.
import { randomUUID } from "node:crypto";
import type { MonitorDatabase } from "./store/database.ts";
import type { StoreScope, StoreTransaction } from "./store/types.ts";
import { appendAudit } from "./store/repositories.ts";
import { readCredentials } from "./plugins.ts";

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

/**
 * Send what is pending (the worker's sweep). A failure is recorded once and not retried into a flood.
 * shortcut: a channel's message endpoint is called with a bearer made from its first key; Feishu's tenant
 * token exchange (app id + secret) is not done here. Upgrade when a real Feishu app is connected.
 */
export async function flushChannelSends(database: MonitorDatabase, scope: StoreScope, secret: string, send: ChannelFetch = fetch as unknown as ChannelFetch): Promise<number> {
  const pending = await database.transaction(scope, async tx => (await tx.query<{ id: string; plugin_id: string; title: string; body: string; manifest: { endpoints?: { method: string; url?: string; path?: string }[]; needs?: string[] } }>(
    `SELECT s.id, s.plugin_id, s.title, s.body, p.manifest FROM monitor_channel_sends s JOIN monitor_plugins p
       ON p.organization_id=s.organization_id AND p.project_id=s.project_id AND p.user_id=s.user_id AND p.id=s.plugin_id
      WHERE s.organization_id=$1 AND s.project_id=$2 AND s.user_id=$3 AND s.outcome='PENDING' AND p.status='ACTIVE'
      ORDER BY s.created_at LIMIT 20`, [...owner(tx)])).rows);
  let sent = 0;
  for (const p of pending) {
    const ep = p.manifest.endpoints?.find(e => e.method === "POST");
    let outcome: "SENT" | "FAILED" = "FAILED", detail = "这个渠道没有发送接口";
    if (ep?.url) {
      const keys = await database.transaction(scope, tx => readCredentials(tx, secret, p.plugin_id));
      const token = keys[(p.manifest.needs ?? [])[0] ?? ""] ?? "";
      try {
        const res = await send(ep.url, { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
          body: JSON.stringify({ msg_type: "text", content: { text: p.body ? `${p.title}\n${p.body}` : p.title } }) });
        outcome = res.status >= 200 && res.status < 300 ? "SENT" : "FAILED";
        detail = outcome === "SENT" ? "" : `渠道返回 ${res.status}`;
      } catch (e) { detail = "连不上渠道：" + String((e as Error).message).slice(0, 120); }
    }
    await database.transaction(scope, async tx => {
      await tx.query(`UPDATE monitor_channel_sends SET outcome=$5, detail=$6, sent_at=clock_timestamp() WHERE ${scoped} AND id=$4 AND outcome='PENDING'`,
        [...owner(tx), p.id, outcome, detail || null]);
      if (outcome === "FAILED") await appendAudit(tx, { action: "channel.send.failed", objectType: "plugin", objectId: p.plugin_id, outcome: "FAILED", details: { detail } });
    });
    if (outcome === "SENT") sent++;
  }
  return sent;
}
