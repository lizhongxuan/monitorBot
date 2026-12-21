import type { FastifyInstance } from "fastify";

import type { AppConfig } from "../../config.ts";
import type { MonitorDatabase } from "../../monitor/store/database.ts";
import { registerCatalogRoutes } from "./catalog.ts";
import { registerChatRoutes } from "./chat.ts";
import { registerConnectionRoutes } from "./connections.ts";
import { registerConfigurationRoutes } from "./configurations.ts";
import { registerEventRoutes } from "./events.ts";
import { registerHealthRoutes } from "./health.ts";
import { registerRequestRoutes } from "./requests.ts";
import { registerTaskRoutes } from "./tasks.ts";
import { registerGrantRoutes } from "./grants.ts";
import { registerManagedBotRoutes } from "./managed-bots.ts";
import { registerMemoryRoutes } from "./memory.ts";
import { registerRevokeRoutes } from "./revoke.ts";
import { registerLineB1Routes } from "./line-b1.ts";
import { registerReminderRoutes } from "./reminders.ts";
import { registerLegacyRoutes } from "./legacy.ts";
import { registerLineERoutes } from "./line-e.ts";
import { registerToolGatewayRoutes } from "./tool-mcp.ts";
import { registerToolAdminRoutes } from "./tool-admin.ts";
import { registerMySettingsRoutes } from "./my-settings.ts";
import { registerProactivityRoutes } from "./proactivity.ts";
import { registerOmbProxyRoutes } from "./omb-proxy.ts";

export async function registerMonitorRoutes(
  app: FastifyInstance,
  deps: { config: AppConfig; database: MonitorDatabase },
): Promise<void> {
  await registerChatRoutes(app, deps);
  await registerTaskRoutes(app, deps);
  await registerGrantRoutes(app, deps);
  await registerManagedBotRoutes(app, deps);
  await registerMemoryRoutes(app, deps);
  await registerRevokeRoutes(app, deps);
  await registerConnectionRoutes(app, deps);
  await registerRequestRoutes(app, deps);
  await registerCatalogRoutes(app, deps);
  await registerConfigurationRoutes(app, deps);
  await registerEventRoutes(app, deps);
  await registerHealthRoutes(app, deps);
  await registerLineB1Routes(app, deps);
  await registerReminderRoutes(app, deps);
  // R5 line S (PA-18): read-only legacy tasks and monitors.
  await registerLegacyRoutes(app, deps);
  // Line E: PA-16 patrol, PA-17 field-remap grants.
  await registerLineERoutes(app, deps);
  // Tool registry L2: the main Bot's tool gateway (Bearer only, no session).
  await registerToolGatewayRoutes(app, deps);
  // Tool registry (full line): the registry, the ledger and api_call's endpoints, for the owner.
  await registerToolAdminRoutes(app, deps);
  // D8-D10: 「我的设置」, moni's asks, plugins and the tool switch (owner only).
  await registerMySettingsRoutes(app, deps);
  // P1 & P2 proactivity capabilities (constraints, commitments, explain-judgment, experts, delivery-graph, item-sync, attention/inbox, impact-graph, defects).
  await registerProactivityRoutes(app, deps);
  // Direct OpenMausBot native API & SSE proxy (authenticated via MonitorBot session).
  await registerOmbProxyRoutes(app, deps);
}
