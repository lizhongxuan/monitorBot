import { randomBytes } from "node:crypto";

export interface AppConfig {
  nodeEnv: "development" | "test" | "production";
  host: string;
  port: number;
  databaseUrl: string;
  sessionSecret: string;
  localFixtureAuth: boolean;
  openMausBotBaseUrl?: string;
  openMausBotBotId?: string;
  /** Runtime-only secret: obtained from the process environment, never logged or persisted. */
  openMausBotApiKey?: string;
}

function boolean(value: string | undefined): boolean {
  return value === "1" || value === "true";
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
    ...(configuredBotFields === 3 ? { openMausBotBaseUrl, openMausBotBotId, openMausBotApiKey } : {}),
  };
}
