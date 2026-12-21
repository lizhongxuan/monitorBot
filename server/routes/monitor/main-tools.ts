import { grantedApps, type AppGrant, type AppServer } from "./app-connections.ts";
import { gatewayFailure } from "../../monitor/tools/connection.ts";
import type { AppConfig } from "../../config.ts";
import type { Actor } from "../../monitor/domain.ts";
import type { MonitorDatabase } from "../../monitor/store/database.ts";
import { mainBotId } from "../../monitor/tasks.ts";
import { issueToken, liveToken, revokeTokens } from "../../monitor/tools/gateway.ts";
export const MAIN_TOKEN_DAYS = 7;
import { gatewayServer, instruction, native, shippedMainPrompt, type Binding, type Upstream } from "./native-bots.ts";
import { appendAudit, storeScope } from "./shared.ts";



/** Audit P1-7: after a check that found everything in place, sends skip the executor round trip for this long. */
const CHECKED_MS = 5 * 60_000;
const checked = new Map<string, { at: number; url: string; token: string; engine: string }>();
/** Audit P1-3: one registration at a time per Bot in this process, so two first sends cannot cross their tokens. */
const running = new Map<string, Promise<unknown>>();
export const forgetMainToolsCheck = () => checked.clear();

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
 * Audit P1-3: the live token counts as in place only once the executor accepted the entry with it (registered_at),
 * and the gateway clears that mark when a call arrives with an older token of the Bot, so a crossed entry heals on
 * the next send instead of silently dropping the tools.
 *
 * The scope is narrowed even when the gateway cannot be registered: losing the
 * team and outbound tools (review F5) does not depend on the gateway.
 */
export async function ensureMainTools(config: AppConfig, db: MonitorDatabase, actor: Actor, profile: Binding, turnId?: string): Promise<Binding> {
  const origin = config.localTaskOrigin;
  if (!origin || profile.managed) return profile;
  const key = origin + "\n" + profile.id;
  while (running.has(key)) await running.get(key)!.catch(() => undefined);
  const work = ensure(config, db, actor, profile, origin, turnId);
  running.set(key, work);
  try { return await work; } finally { running.delete(key); }
}

async function ensure(config: AppConfig, db: MonitorDatabase, actor: Actor, profile: Binding, origin: string, turnId?: string): Promise<Binding> {
  const scope = storeScope(actor);
  if (await db.transaction(scope, tx => mainBotId(tx, origin)) !== profile.id) return profile;
  const server = gatewayServer(profile.id);
  const key = origin + "\n" + profile.id;
  const mark = (main: Binding["main"]) => db.transaction(scope, tx => tx.query(`UPDATE monitor_native_bots SET profile=CASE WHEN $6::jsonb IS NULL
      THEN profile-'main' ELSE profile||jsonb_build_object('main',$6::jsonb) END
    WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND origin=$4 AND bot_id=$5`,
    [actor.organizationId, actor.projectId, actor.userId, origin, profile.id, main ? JSON.stringify(main) : null]));
  if (!config.toolGateway) {
    // Rolled back (MONITOR_TOOL_GATEWAY=0): every tool again, the gateway's token dead, its entry switched off (audit P2-2).
    if (!profile.main) return profile;
    checked.delete(key);
    await db.transaction(scope, async tx => {
      await revokeTokens(tx, { origin, botId: profile.id }, "gateway_off");
      await appendAudit(tx, actor, { action: "tool_gateway.off", objectType: "bot", objectId: profile.id, outcome: "SUCCEEDED", details: { server } });
    });
    try {
      const { bot } = await native<{ bot: Upstream }>(origin, "bots/" + profile.id + "?messages=0", undefined, "GET");
      await native(origin, "bots/" + profile.id, { toolScope: null, ...(shippedMainPrompt(bot.soul) ? { soul: instruction } : {}) }, "PATCH");
    } catch (e) {
      // Audit P1-6: an unreachable executor leaves the Bot narrowed and still marked; this send goes on as it is and the next one retries.
      await db.transaction(scope, tx => appendAudit(tx, actor, { action: "tool_gateway.off", objectType: "bot", objectId: profile.id, outcome: "FAILED",
        details: { server, error: String((e as Error)?.message ?? e).slice(0, 160) } })).catch(() => undefined);
      return profile;
    }
    await native(origin, "mcp/servers/" + server, { enabled: false }, "PUT").catch(() => undefined);
    await mark(undefined);
    const { main: _main, ...rest } = profile;
    return rest;
  }
  let apps: AppGrant[] = [];
  let gen = profile.main?.server === server ? profile.main.gen : undefined;
  try {
    const live = await db.transaction(scope, tx => liveToken(tx, { origin, botId: profile.id }));
    const recent = checked.get(key);
    const skip = live?.registered_at && recent && recent.engine === profile.instanceId && recent.token === live.id && recent.url === config.toolGateway.url && Date.now() - recent.at < CHECKED_MS;
    // A cached gateway token is not a cached application grant. Recheck ownership and sign-in on each send.
    const { servers } = await native<{ servers: AppServer[] }>(origin, "mcp/servers", undefined, "GET");
    if (config.personal && actor.authMode === "local") apps = grantedApps(servers, profile.id);
    if (!skip) {
      const entry = servers.find(s => s.name === server);
      // Audit P1-3: the entry names the token it carries in a header key (headerKeys is all the executor shows), so an entry left
      // with an older token is caught here even when no call ever reaches the gateway with it.
      const keys = (entry?.headerKeys ?? []).map(k => k.toLowerCase());
      const fine = entry && entry.bot === profile.id && entry.enabled && entry.url === config.toolGateway.url && live?.registered_at
        && keys.includes("authorization") && keys.includes(tokenMark(live.id).toLowerCase());
      let token = live?.id;
      if (!fine) {
        const issued = await db.transaction(scope, async tx => {
          if (entry && live) await gatewayFailure(tx, origin, profile.id, "凭据已更换", turnId);
          // Audit P2-5: a main Bot token ends by itself after MAIN_TOKEN_DAYS; the next send issues a new one (liveToken skips expired).
          const made = await issueToken(tx, { origin, botId: profile.id, server, role: "main", roles: actorRoles(actor),
            expiresAt: new Date(Date.now() + MAIN_TOKEN_DAYS * 86_400_000) });
          // A running kiro session keeps the entry it mounted: a new gen changes the scope so it restarts (mainToolScope).
          if (entry || live) gen = made.id.slice(0, 8);
          await appendAudit(tx, actor, { action: "tool_gateway.token.issued", objectType: "bot", objectId: profile.id, outcome: "SUCCEEDED",
            details: { server, tokenId: made.id, replaced: !!live } });
          return made;
        });
        const fields = { type: "http", url: config.toolGateway.url, headers: { Authorization: "Bearer " + issued.token, [tokenMark(issued.id)]: "1" } };
        if (!entry) await native(origin, "mcp/servers", { name: server, ...fields, enabled: false });
        await native(origin, "mcp/servers/" + server, { ...fields, bot: profile.id, enabled: true }, "PUT");
        await db.transaction(scope, tx => tx.query(`UPDATE monitor_tool_tokens SET registered_at=clock_timestamp() WHERE id=$1 AND revoked_at IS NULL`, [issued.id]));
        token = issued.id;
      }
      checked.set(key, { at: Date.now(), url: config.toolGateway.url, token: token!, engine: profile.instanceId });
    }
  } catch {
    checked.delete(key);
    // shortcut: a missing gateway only costs the main Bot its MonitorBot tools for this send; the next send retries.
    await db.transaction(scope, async tx => {
      await gatewayFailure(tx, origin, profile.id, "注册失败", turnId);
      await appendAudit(tx, actor, { action: "tool_gateway.register", objectType: "bot", objectId: profile.id,
        outcome: "FAILED", details: { server, error: "注册失败" } });
    });
  }
  if (profile.main?.server === server && profile.main.gen === gen && JSON.stringify(profile.main.apps ?? []) === JSON.stringify(apps)) return profile;
  const main = { server, ...(gen ? { gen } : {}), ...(apps.length ? { apps } : {}) };
  await mark(main);
  return { ...profile, main };
}

/** The header key that says which token an entry carries (its value is not secret: the id is not the token). */
export const tokenMark = (id: string) => "X-Moni-Token-" + id.slice(0, 8);

/** The roles a token acts with: the member's own, so a tool never does more than the person could in the browser. */
export const actorRoles = (actor: Actor) => [`mode:${actor.authMode}`, ...actor.roles];

export const READ_ONLY_GATEWAY_TOOLS = ["monitor_status", "task_progress", "asset_health", "ledger_query"] as const;

/**
 * Non-destructive incremental MCP gateway binding for native OpenMausBot Bots.
 * Registers/updates ONLY MonitorBot's own MCP gateway entry for `botId` without
 * overwriting the user's upstream toolScope, memoryEnabled, soul, or other MCP servers.
 */
export async function bindNativeBotMcpGateway(
  config: AppConfig,
  db: MonitorDatabase,
  actor: Actor,
  botId: string,
  options: { readOnly?: boolean } = {},
): Promise<{ ok: boolean; server?: string; mode?: "readonly" | "full"; error?: string }> {
  const origin = config.localTaskOrigin;
  if (!origin || !config.toolGateway) return { ok: false, error: "本机工具网关未启用" };
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(botId)) return { ok: false, error: "无效的 Bot 标识" };
  const key = "native-bind:" + origin + "\n" + botId;
  while (running.has(key)) await running.get(key)!.catch(() => undefined);
  const work = (async () => {
    const scope = storeScope(actor);
    const server = gatewayServer(botId);
    const desiredTools = options.readOnly ? [...READ_ONLY_GATEWAY_TOOLS] : null;
    try {
      const live = await db.transaction(scope, tx => liveToken(tx, { origin, botId }));
      const { servers } = await native<{ servers: AppServer[] }>(origin, "mcp/servers", undefined, "GET");
      const entry = servers.find(s => s.name === server);
      const keys = (entry?.headerKeys ?? []).map(k => k.toLowerCase());
      const sameToolScope = live && JSON.stringify(live.tools ?? null) === JSON.stringify(desiredTools);
      const fine = entry && entry.bot === botId && entry.enabled && entry.url === config.toolGateway!.url
        && live?.registered_at && sameToolScope
        && keys.includes("authorization") && keys.includes(tokenMark(live.id).toLowerCase());
      if (!fine) {
        const issued = await db.transaction(scope, async tx => {
          const made = await issueToken(tx, {
            origin,
            botId,
            server,
            role: "main",
            ...(desiredTools ? { tools: desiredTools } : {}),
            roles: actorRoles(actor),
            expiresAt: new Date(Date.now() + MAIN_TOKEN_DAYS * 86_400_000),
          });
          await appendAudit(tx, actor, {
            action: "tool_gateway.native_bind",
            objectType: "bot",
            objectId: botId,
            outcome: "SUCCEEDED",
            details: { server, tokenId: made.id, readOnly: !!options.readOnly },
          });
          return made;
        });
        const fields = {
          type: "http",
          url: config.toolGateway!.url,
          headers: { Authorization: "Bearer " + issued.token, [tokenMark(issued.id)]: "1" },
        };
        if (!entry) await native(origin, "mcp/servers", { name: server, ...fields, enabled: false });
        await native(origin, "mcp/servers/" + server, { ...fields, bot: botId, enabled: true }, "PUT");
        await db.transaction(scope, tx =>
          tx.query(`UPDATE monitor_tool_tokens SET registered_at=clock_timestamp() WHERE id=$1 AND revoked_at IS NULL`, [issued.id]),
        );
      }
      return { ok: true, server, mode: options.readOnly ? "readonly" as const : "full" as const };
    } catch (e) {
      const msg = String((e as Error)?.message ?? e).slice(0, 160);
      await db.transaction(scope, tx => appendAudit(tx, actor, {
        action: "tool_gateway.native_bind",
        objectType: "bot",
        objectId: botId,
        outcome: "FAILED",
        details: { server, error: msg },
      })).catch(() => undefined);
      return { ok: false, server, error: msg };
    }
  })();
  running.set(key, work);
  try { return await work; } finally { running.delete(key); }
}
