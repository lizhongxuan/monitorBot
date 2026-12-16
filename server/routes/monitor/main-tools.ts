import type { AppConfig } from "../../config.ts";
import type { Actor } from "../../monitor/domain.ts";
import type { MonitorDatabase } from "../../monitor/store/database.ts";
import { mainBotId } from "../../monitor/tasks.ts";
import { issueToken, liveToken, revokeTokens } from "../../monitor/tools/gateway.ts";
import { gatewayServer, native, type Binding } from "./native-bots.ts";
import { appendAudit, storeScope } from "./shared.ts";

interface ListedServer { name: string; enabled: boolean; bot?: string; url?: string; headerKeys?: string[] }

/**
 * Tool registry L4 + L2, before a send on the member's main Bot: the binding
 * carries main (so verify narrows the upstream scope to mainToolScope), and the
 * executor has this Bot's own gateway server entry with a live token.
 *
 * Review P0-B: the entry is bound to the main Bot (its bot field), so no other
 * Bot, the member's own Bots included, ever mounts it or sees the token. The
 * executor's add route drops bot, so the entry is added switched off (nothing
 * mounts it) and then saved with bot and switched on.
 *
 * The scope is narrowed even when the gateway cannot be registered: losing the
 * team and outbound tools (review F5) does not depend on the gateway.
 */
export async function ensureMainTools(config: AppConfig, db: MonitorDatabase, actor: Actor, profile: Binding): Promise<Binding> {
  const origin = config.localTaskOrigin;
  if (!origin || profile.managed) return profile;
  const scope = storeScope(actor);
  if (await db.transaction(scope, tx => mainBotId(tx, origin)) !== profile.id) return profile;
  const server = gatewayServer(profile.id);
  const mark = (main: Binding["main"]) => db.transaction(scope, tx => tx.query(`UPDATE monitor_native_bots SET profile=CASE WHEN $6::jsonb IS NULL
      THEN profile-'main' ELSE profile||jsonb_build_object('main',$6::jsonb) END
    WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND origin=$4 AND bot_id=$5`,
    [actor.organizationId, actor.projectId, actor.userId, origin, profile.id, main ? JSON.stringify(main) : null]));
  if (!config.toolGateway) {
    // Rolled back (MONITOR_TOOL_GATEWAY=0): every tool again, and the gateway's token stops working.
    if (!profile.main) return profile;
    await native(origin, "bots/" + profile.id, { toolScope: null }, "PATCH");
    await db.transaction(scope, async tx => {
      await revokeTokens(tx, { origin, botId: profile.id }, "gateway_off");
      await appendAudit(tx, actor, { action: "tool_gateway.off", objectType: "bot", objectId: profile.id, outcome: "SUCCEEDED", details: { server } });
    });
    await mark(undefined);
    const { main: _main, ...rest } = profile;
    return rest;
  }
  try {
    const { servers } = await native<{ servers: ListedServer[] }>(origin, "mcp/servers", undefined, "GET");
    const entry = servers.find(s => s.name === server);
    const live = await db.transaction(scope, tx => liveToken(tx, { origin, botId: profile.id }));
    const fine = entry && entry.bot === profile.id && entry.enabled && entry.url === config.toolGateway.url && live
      && entry.headerKeys?.includes("Authorization");
    if (!fine) {
      const { token } = await db.transaction(scope, async tx => {
        const issued = await issueToken(tx, { origin, botId: profile.id, server, role: "main" });
        await appendAudit(tx, actor, { action: "tool_gateway.token.issued", objectType: "bot", objectId: profile.id, outcome: "SUCCEEDED",
          details: { server, tokenId: issued.id, replaced: !!live } });
        return issued;
      });
      const fields = { type: "http", url: config.toolGateway.url, headers: { Authorization: "Bearer " + token } };
      if (!entry) await native(origin, "mcp/servers", { name: server, ...fields, enabled: false });
      await native(origin, "mcp/servers/" + server, { ...fields, bot: profile.id, enabled: true }, "PUT");
    }
  } catch (e) {
    // shortcut: a missing gateway only costs the main Bot its MonitorBot tools for this send; the next send retries.
    await db.transaction(scope, tx => appendAudit(tx, actor, { action: "tool_gateway.register", objectType: "bot", objectId: profile.id,
      outcome: "FAILED", details: { server, error: String((e as Error)?.message ?? e).slice(0, 160) } })).catch(() => undefined);
  }
  if (profile.main?.server === server) return profile;
  await mark({ server });
  return { ...profile, main: { server } };
}
