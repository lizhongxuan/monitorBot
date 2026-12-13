import { randomBytes } from "node:crypto";
import { isIP } from "node:net";

export interface AppConfig {
  nodeEnv: "development" | "test" | "production";
  host: string;
  port: number;
  databaseUrl: string;
  sessionSecret: string;
  localFixtureAuth: boolean;
  /** MonitorBot's local safety limit per Bot ID; this is not an OpenMausBot quota. */
  botApiRateLimit: number;
  botApiRateWindowMs: number;
  /** Maximum unfinished source-event evaluations accepted for one project. */
  maxOutstandingSourceEvents?: number;
  trustedProxies?: string[];
  sourcePushCredentials?: SourcePushCredential[];
  openMausBotBaseUrl?: string;
  openMausBotBotId?: string;
  /** Runtime-only secret: obtained from the process environment, never logged or persisted. */
  openMausBotApiKey?: string;
}

export interface SourcePushCredential {
  sourceId: string;
  organizationId: string;
  projectId: string;
  credentialRef: string;
  /** Runtime-only secret resolved from the named environment variable. */
  token: string;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function trustedProxies(env: NodeJS.ProcessEnv): string[] {
  const raw = env.MONITOR_TRUSTED_PROXIES;
  if (!raw) return [];
  const entries = raw.split(",").map((entry) => entry.trim());
  if (entries.length > 50 || entries.some((entry) => {
    const [address, prefix, extra] = entry.split("/");
    const version = isIP(address ?? "");
    if (!version || extra !== undefined) return true;
    if (prefix === undefined) return false;
    if (!/^(0|[1-9]\d*)$/.test(prefix)) return true;
    const bits = Number(prefix);
    return bits < (version === 4 ? 16 : 48) || bits > (version === 4 ? 32 : 128);
  }) || new Set(entries).size !== entries.length) {
    throw new Error("MONITOR_TRUSTED_PROXIES must be a comma-separated list of unique IP addresses or CIDR ranges");
  }
  return entries;
}

function sourcePushCredentials(env: NodeJS.ProcessEnv): SourcePushCredential[] {
  const raw = env.MONITOR_SOURCE_PUSH_CREDENTIALS_JSON;
  if (!raw) return [];
  if (raw.length > 64_000) throw new Error("MONITOR_SOURCE_PUSH_CREDENTIALS_JSON exceeds its size limit");

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("MONITOR_SOURCE_PUSH_CREDENTIALS_JSON must contain valid JSON");
  }
  if (!Array.isArray(parsed) || parsed.length > 100) {
    throw new Error("MONITOR_SOURCE_PUSH_CREDENTIALS_JSON must be an array of at most 100 credentials");
  }

  const seenSources = new Set<string>();
  return parsed.map((value): SourcePushCredential => {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("Each source push credential must be an object");
    }
    const item = value as Record<string, unknown>;
    const { sourceId, organizationId, projectId, credentialRef, tokenEnv } = item;
    if (Object.keys(item).some((key) => !["sourceId", "organizationId", "projectId", "credentialRef", "tokenEnv"].includes(key))
      || typeof sourceId !== "string" || !UUID_PATTERN.test(sourceId)
      || typeof organizationId !== "string" || !UUID_PATTERN.test(organizationId)
      || typeof projectId !== "string" || !UUID_PATTERN.test(projectId)
      || typeof credentialRef !== "string" || !credentialRef.trim() || credentialRef.trim() !== credentialRef || credentialRef.length > 255
      || /[\u0000-\u001f\u007f]/.test(credentialRef)
      || typeof tokenEnv !== "string" || !/^MONITOR_SOURCE_[A-Z0-9_]+_TOKEN$/.test(tokenEnv)
      || seenSources.has(sourceId)) {
      throw new Error("Source push credential metadata is invalid or duplicated");
    }
    const token = env[tokenEnv];
    if (typeof token !== "string" || !/^[A-Za-z0-9_-]{32,128}$/.test(token)) {
      throw new Error(`Source push token environment variable ${tokenEnv} must contain a 32–128 character URL-safe token`);
    }
    seenSources.add(sourceId);
    return { sourceId, organizationId, projectId, credentialRef, token };
  });
}

function boolean(value: string | undefined): boolean {
  return value === "1" || value === "true";
}

function maxOutstandingSourceEvents(env: NodeJS.ProcessEnv): number {
  const raw = env.MONITOR_SOURCE_EVENT_CAPACITY_PER_PROJECT ?? "1000";
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 100_000) {
    throw new Error("MONITOR_SOURCE_EVENT_CAPACITY_PER_PROJECT must be an integer from 1 to 100000");
  }
  return value;
}

function botApiRatePolicy(env: NodeJS.ProcessEnv): { limit: number; windowMs: number } {
  const limit = Number(env.MONITOR_BOT_API_RATE_LIMIT ?? "10");
  if (!Number.isInteger(limit) || limit < 1 || limit > 10_000) {
    throw new Error("MONITOR_BOT_API_RATE_LIMIT must be an integer from 1 to 10000");
  }
  const windowMs = Number(env.MONITOR_BOT_API_RATE_WINDOW_MS ?? "60000");
  if (!Number.isInteger(windowMs) || windowMs < 1_000 || windowMs > 3_600_000) {
    throw new Error("MONITOR_BOT_API_RATE_WINDOW_MS must be an integer from 1000 to 3600000");
  }
  return { limit, windowMs };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const nodeEnv = env.NODE_ENV ?? "development";
  if (nodeEnv !== "development" && nodeEnv !== "test" && nodeEnv !== "production") {
    throw new Error("NODE_ENV must be development, test, or production");
  }
  const localFixtureAuth = boolean(env.LOCAL_FIXTURE_AUTH);
  if (nodeEnv === "production" && localFixtureAuth) {
    throw new Error("LOCAL_FIXTURE_AUTH must be disabled in production");
  }
  if (nodeEnv === "production") {
    throw new Error("Production mode remains disabled until trusted OIDC session handling is implemented and verified");
  }
  const host = env.HOST ?? "127.0.0.1";
  if (localFixtureAuth && !["127.0.0.1", "localhost", "::1"].includes(host)) {
    throw new Error("LOCAL_FIXTURE_AUTH may only bind to a loopback address");
  }
  const port = Number(env.PORT ?? "4170");
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error("PORT must be a valid TCP port");
  const sessionSecret = env.SESSION_SECRET ?? (nodeEnv === "test" ? randomBytes(32).toString("base64url") : "");
  if (sessionSecret.length < 32) throw new Error("SESSION_SECRET must contain at least 32 characters");
  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL is required");
  const botApiRatePolicyConfig = botApiRatePolicy(env);

  const openMausBotBaseUrl = env.OPENMAUSBOT_BASE_URL?.trim() ?? "";
  const openMausBotBotId = env.OPENMAUSBOT_BOT_ID?.trim() ?? "";
  const openMausBotApiKey = env.OPENMAUSBOT_API_KEY ?? "";
  const configuredBotFields = [openMausBotBaseUrl, openMausBotBotId, openMausBotApiKey].filter(Boolean).length;
  if (configuredBotFields !== 0 && configuredBotFields !== 3) {
    throw new Error("OPENMAUSBOT_BASE_URL, OPENMAUSBOT_BOT_ID, and OPENMAUSBOT_API_KEY must be configured together");
  }
  if (/[\r\n]/.test(openMausBotApiKey)) throw new Error("OPENMAUSBOT_API_KEY contains invalid line breaks");

  return {
    nodeEnv,
    host,
    port,
    databaseUrl,
    sessionSecret,
    localFixtureAuth,
    botApiRateLimit: botApiRatePolicyConfig.limit,
    botApiRateWindowMs: botApiRatePolicyConfig.windowMs,
    maxOutstandingSourceEvents: maxOutstandingSourceEvents(env),
    trustedProxies: trustedProxies(env),
    sourcePushCredentials: sourcePushCredentials(env),
    ...(configuredBotFields === 3 ? { openMausBotBaseUrl, openMausBotBotId, openMausBotApiKey } : {}),
  };
}
