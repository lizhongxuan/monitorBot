import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

/** MONITOR_LEARNING: only 0 (off) or 1 / unset (on); anything else is refused, like MONITOR_LEDGER. */
export function learningFlag(env: NodeJS.ProcessEnv): boolean {
  const flag = env.MONITOR_LEARNING?.trim() ?? "";
  if (!["", "0", "1"].includes(flag)) throw new Error("MONITOR_LEARNING must be 0 or 1");
  return flag !== "0";
}

export interface AppConfig {
  nodeEnv: "development" | "test" | "production";
  host: string;
  port: number;
  databaseUrl: string;
  /** Tool final audit P1-8: the owner's connection for migrations (DATABASE_URL is the app's own role); defaults to DATABASE_URL. */
  migrationDatabaseUrl?: string;
  sessionSecret: string;
  localFixtureAuth: boolean;
  /** Local storage profile. Absent on explicit test fixtures and hosted deployments. */
  personal?: "local" | "previous-demo";
  oidc?: OidcConfig;
  /** MonitorBot's local safety limit per Bot ID; this is not an OpenMausBot quota. */
  botApiRateLimit: number;
  botApiRateWindowMs: number;
  /** Maximum unfinished source-event evaluations accepted for one project. */
  maxOutstandingSourceEvents?: number;
  trustedProxies?: string[];
  sourcePushCredentials?: SourcePushCredential[];
  openMausBotBaseUrl?: string;
  openMausBotSocketPath?: string;
  openMausBotBotId?: string;
  localTaskOrigin?: string;
  /** PA-02b: the one fixed folder tasks may use by default; each task gets its own subfolder. */
  workspaceRoot?: string;
  nativeBotIds?: string[];
  /** PA-05: sub-Bots on (MONITOR_MANAGED_BOTS=1, or unset in personal mode with a local executor); always the PA-02 fixed folder. Off = tasks run on the main Bot. */
  managedRoot?: string;
  /** R5 line H: at most this many of a member's tasks run at once (MONITOR_TASK_MAX_RUNNING, default 16); the rest wait as QUEUED. */
  taskMaxRunning?: number;
  /** R5 line H: parallel worker loops for acceptance checks and trial runs (MONITOR_TASK_CHECK_LOOPS, default 4). */
  taskCheckLoops?: number;
  /** PA-21 work ledger (MONITOR_LEDGER, default on; 0 = off: nothing reads goals, settles or parses reports). */
  ledger?: boolean;
  /** 飞轮 P1-06 (MONITOR_LEARNING, default on; 0 = off: no lesson is written, carried or retired; acceptance and rework go on). */
  learning?: boolean;
  /**
   * Tool registry L4/L2 (MONITOR_TOOL_GATEWAY, default on in personal mode with a local executor; 0 = off): the
   * main Bot runs with a narrowed tool scope plus MonitorBot's own tool gateway, reached by the executor at url.
   */
  toolGateway?: { url: string };
  localSearch?: { origin: string; botId: string };
  chatBotId?: string;
  chatBotApiKey?: string;
  /** Runtime-only secret: obtained from the process environment, never logged or persisted. */
  openMausBotApiKey?: string;
}

export interface OidcConfig {
  issuer: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  superAdminSubjects: string[];
  organizationId: string;
  projectId: string;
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
const OIDC_SCOPE_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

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

function boundedInteger(raw: string | undefined, fallback: number, min: number, max: number, name: string): number {
  const value = Number(raw?.trim() || fallback);
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${name} must be an integer from ${min} to ${max}`);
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

function oidcConfig(env: NodeJS.ProcessEnv, nodeEnv: AppConfig["nodeEnv"]): OidcConfig | undefined {
  const raw = {
    issuer: env.MONITOR_OIDC_ISSUER?.trim() ?? "",
    clientId: env.MONITOR_OIDC_CLIENT_ID?.trim() ?? "",
    clientSecret: env.MONITOR_OIDC_CLIENT_SECRET ?? "",
    redirectUri: env.MONITOR_OIDC_REDIRECT_URI?.trim() ?? "",
    superAdminSubjects: env.MONITOR_OIDC_SUPER_ADMIN_SUBJECTS?.trim() ?? "",
    organizationId: env.MONITOR_OIDC_WORKSPACE_ORGANIZATION_ID?.trim() ?? "",
    projectId: env.MONITOR_OIDC_WORKSPACE_PROJECT_ID?.trim() ?? "",
  };
  const values = Object.values(raw);
  if (values.every((value) => !value)) return undefined;
  if (values.some((value) => !value)) {
    throw new Error("OIDC issuer, client credentials, redirect URI, super-admin subjects, and workspace IDs must be configured together");
  }

  const issuer = new URL(raw.issuer);
  const redirectUri = new URL(raw.redirectUri);
  const isLoopback = (url: URL) => ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  const validProtocol = (url: URL) => url.protocol === "https:"
    || (nodeEnv !== "production" && url.protocol === "http:" && isLoopback(url));
  if (issuer.username || issuer.password || issuer.search || issuer.hash
    || !validProtocol(issuer) || issuer.origin === "null") {
    throw new Error("MONITOR_OIDC_ISSUER must be a trusted HTTPS issuer (or loopback HTTP outside production)");
  }
  if (redirectUri.username || redirectUri.password || redirectUri.search || redirectUri.hash
    || !validProtocol(redirectUri) || redirectUri.pathname !== "/api/monitor/auth/oidc/callback") {
    throw new Error("MONITOR_OIDC_REDIRECT_URI must use HTTPS (or loopback HTTP outside production) and the fixed OIDC callback path");
  }
  if (raw.clientId.length > 256 || /[\u0000-\u0020\u007f]/.test(raw.clientId)
    || !raw.clientSecret.trim() || raw.clientSecret.length > 2048 || /[\r\n]/.test(raw.clientSecret)) {
    throw new Error("OIDC client credentials are invalid");
  }
  if (!OIDC_SCOPE_UUID_PATTERN.test(raw.organizationId) || !OIDC_SCOPE_UUID_PATTERN.test(raw.projectId)) {
    throw new Error("OIDC workspace organization and project IDs must be UUIDs");
  }
  const superAdminSubjects = raw.superAdminSubjects.split(",").map((subject) => subject.trim());
  if (superAdminSubjects.length > 100 || superAdminSubjects.some((subject) => !subject || subject.length > 512 || /[\u0000-\u001f\u007f]/.test(subject))
    || new Set(superAdminSubjects).size !== superAdminSubjects.length) {
    throw new Error("MONITOR_OIDC_SUPER_ADMIN_SUBJECTS must contain 1–100 unique subject IDs, each at most 512 characters");
  }

  return {
    issuer: issuer.href,
    clientId: raw.clientId,
    clientSecret: raw.clientSecret,
    redirectUri: redirectUri.href,
    superAdminSubjects,
    organizationId: raw.organizationId,
    projectId: raw.projectId,
  };
}

/** The personal-mode secret kept under MONITOR_HOME (0600), made once; the server and the worker read the same one. */
function keptSecret(home: string): string {
  const file = join(home, "session-secret");
  try { const s = readFileSync(file, "utf8").trim(); if (s.length >= 32) return s; } catch { /* first start */ }
  const s = randomBytes(32).toString("base64url");
  try { mkdirSync(home, { recursive: true, mode: 0o700 }); writeFileSync(file, s, { mode: 0o600, flag: "wx" }); return s; }
  catch { try { const t = readFileSync(file, "utf8").trim(); if (t.length >= 32) return t; } catch { /* unwritable */ } return s; }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const nodeEnv = env.NODE_ENV ?? "development";
  if (nodeEnv !== "development" && nodeEnv !== "test" && nodeEnv !== "production") {
    throw new Error("NODE_ENV must be development, test, or production");
  }
  const localFixtureAuth = boolean(env.LOCAL_FIXTURE_AUTH);
  const oidc = oidcConfig(env, nodeEnv);
  if (nodeEnv === "production" && localFixtureAuth) {
    throw new Error("LOCAL_FIXTURE_AUTH must be disabled in production");
  }
  const personal = !localFixtureAuth && !oidc;
  if (personal && env.MONITOR_LOCAL_PROFILE && !["local","previous-demo"].includes(env.MONITOR_LOCAL_PROFILE)) {
    throw new Error("Unknown local profile");
  }
  if (localFixtureAuth && oidc) {
    throw new Error("LOCAL_FIXTURE_AUTH and OIDC cannot be enabled together");
  }
  const host = env.HOST ?? "127.0.0.1";
  if (personal && (!["127.0.0.1", "localhost", "::1"].includes(host) || trustedProxies(env).length)) {
    throw new Error("Personal mode requires loopback without a proxy");
  }
  if (localFixtureAuth && !["127.0.0.1", "localhost", "::1"].includes(host)) {
    throw new Error("LOCAL_FIXTURE_AUTH may only bind to a loopback address");
  }
  const port = Number(env.PORT ?? "4170");
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error("PORT must be a valid TCP port");
  // Retest G2 P2: in personal mode the server and the worker each drew their own random secret, and a restart drew
  // a new one, so an attempt's task key changed mid-task. With MONITOR_HOME (the launcher sets it) one secret is kept there.
  // Roles review P2-2: without MONITOR_HOME the two processes still share one secret (the launcher's default home), or a
  // plugin key the server sealed could never be opened by the worker. Tests keep a fresh secret per process.
  const sessionSecret = env.SESSION_SECRET ?? (personal && env.MONITOR_HOME?.trim() ? keptSecret(env.MONITOR_HOME.trim())
    : personal && nodeEnv !== "test" ? keptSecret(join(homedir(), "Library", "Application Support", "MonitorBot"))
    : nodeEnv === "test" || personal ? randomBytes(32).toString("base64url") : "");
  if (sessionSecret.length < 32) throw new Error("SESSION_SECRET must contain at least 32 characters");
  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL is required");
  const botApiRatePolicyConfig = botApiRatePolicy(env);

  const openMausBotBaseUrl = env.OPENMAUSBOT_BASE_URL?.trim() ?? "";
  const openMausBotSocketPath = env.OPENMAUSBOT_UNIX_SOCKET_PATH?.trim() ?? "";
  const openMausBotBotId = env.OPENMAUSBOT_BOT_ID?.trim() ?? "";
  const openMausBotApiKey = env.OPENMAUSBOT_API_KEY ?? "";
  const taskOrigin = env.MONITOR_TASKS_BASE_URL?.trim();
  if (taskOrigin && ((!personal && !localFixtureAuth) || !/^http:\/\/(127\.0\.0\.1|\[::1\])(:\d+)?$/.test(taskOrigin)
      || URL.parse(taskOrigin)?.origin !== taskOrigin)) {
    throw new Error("Task history requires a loopback HTTP origin and local mode");
  }
  const managedFlag = env.MONITOR_MANAGED_BOTS?.trim() ?? "";
  if (!["", "0", "1"].includes(managedFlag)) throw new Error("MONITOR_MANAGED_BOTS must be 0 or 1");
  if (managedFlag === "1" && !taskOrigin) throw new Error("MONITOR_MANAGED_BOTS needs MONITOR_TASKS_BASE_URL");
  // R7 (user run): the personal client left it unset, so no task ever used a sub-Bot ("子 Bot 暂无").
  // With a local executor the personal client has sub-Bots on unless MONITOR_MANAGED_BOTS=0.
  const managed = managedFlag === "1" || (managedFlag === "" && personal && !!taskOrigin);
  const taskMaxRunning = boundedInteger(env.MONITOR_TASK_MAX_RUNNING, 16, 1, 1000, "MONITOR_TASK_MAX_RUNNING");
  // At most 8: with the three other worker loops, their transactions and lease
  // renewals stay well inside the worker's database pool (DATABASE_POOL_MAX, 20).
  const taskCheckLoops = boundedInteger(env.MONITOR_TASK_CHECK_LOOPS, 4, 1, 8, "MONITOR_TASK_CHECK_LOOPS");
  const ledgerFlag = env.MONITOR_LEDGER?.trim() ?? "";
  if (!["", "0", "1"].includes(ledgerFlag)) throw new Error("MONITOR_LEDGER must be 0 or 1");
  // 飞轮 P1-06: read by managed-bots/lessons.ts at run time with the same rule; checked here so a typo fails at start-up.
  const learning = learningFlag(env);
  const gatewayFlag = env.MONITOR_TOOL_GATEWAY?.trim() ?? "";
  if (!["", "0", "1"].includes(gatewayFlag)) throw new Error("MONITOR_TOOL_GATEWAY must be 0 or 1");
  const toolGateway = gatewayFlag !== "0" && personal && !!taskOrigin
    ? { url: `http://${host === "::1" ? "[::1]" : host === "localhost" ? "127.0.0.1" : host}:${port}/api/monitor/tools/mcp` } : undefined;
  // Read by server/monitor/sandbox.ts at run time; checked here so a typo fails at start-up.
  if (!["", "unisolated"].includes(env.MONITOR_SANDBOX_FALLBACK?.trim() ?? "")) throw new Error("MONITOR_SANDBOX_FALLBACK must be empty or unisolated");
  const origin = env.MONITOR_SEARCH_BASE_URL?.trim() ?? "";
  const botId = env.MONITOR_SEARCH_BOT_ID?.trim() ?? "";
  if (origin || botId) {
    const url = URL.parse(origin);
    if ((!personal && !localFixtureAuth) || !url || url.origin !== origin
        || url.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(url.hostname)
        || !/^[a-zA-Z0-9_-]{1,100}$/.test(botId) || botId === openMausBotBotId || botId === env.OPENMAUSBOT_CHAT_BOT_ID?.trim()) {
      throw new Error("Local search requires a loopback HTTP origin, local mode and a dedicated Bot ID");
    }
  }
  const chatBotId = env.OPENMAUSBOT_CHAT_BOT_ID?.trim() ?? "";
  const chatBotApiKey = env.OPENMAUSBOT_CHAT_API_KEY ?? "";
  if (Boolean(chatBotId) !== Boolean(chatBotApiKey) || /[\r\n]/.test(chatBotApiKey)
    || (chatBotId && !openMausBotBotId)) {
    throw new Error("Configure OPENMAUSBOT_CHAT_BOT_ID and OPENMAUSBOT_CHAT_API_KEY together on the existing Bot transport");
  }
  const hasBotConfiguration = [openMausBotBaseUrl, openMausBotSocketPath, openMausBotBotId, openMausBotApiKey].some(Boolean);
  if (hasBotConfiguration && (
    Boolean(openMausBotBaseUrl) === Boolean(openMausBotSocketPath)
    || !openMausBotBotId
    || !openMausBotApiKey
  )) {
    throw new Error("Configure exactly one OpenMausBot transport (BASE_URL or UNIX_SOCKET_PATH), BOT_ID, and API_KEY together");
  }
  if (openMausBotSocketPath && (
    !isAbsolute(openMausBotSocketPath)
    || /[\u0000\r\n]/.test(openMausBotSocketPath)
    || Buffer.byteLength(openMausBotSocketPath) > 103
  )) {
    throw new Error("OPENMAUSBOT_UNIX_SOCKET_PATH must be an absolute local socket path of at most 103 bytes");
  }
  if (/[\r\n]/.test(openMausBotApiKey)) throw new Error("OPENMAUSBOT_API_KEY contains invalid line breaks");
  const workspaceRoot = (env.MONITOR_WORKSPACE_ROOT?.trim() || join(homedir(), "MonitorBot", "workspace")).normalize("NFC");
  // Retest G2 P2: a folder that contains the home folder (/Users) or is the home folder through a link is refused too.
  const realRoot = (() => { try { return realpathSync(workspaceRoot); } catch { return resolve(workspaceRoot); } })();
  const realHome = (() => { try { return realpathSync(homedir()); } catch { return resolve(homedir()); } })();
  if (!isAbsolute(workspaceRoot) || /[\u0000\r\n]/.test(workspaceRoot) || resolve(workspaceRoot) === resolve("/")
    || resolve(workspaceRoot) === resolve(homedir()) || realRoot === realHome || realHome.startsWith(realRoot.replace(/\/$/, "") + "/")) {
    throw new Error("MONITOR_WORKSPACE_ROOT must be an absolute folder other than / and the home folder");
  }

  return {
    nodeEnv,
    host,
    port,
    databaseUrl,
    ...(env.MONITOR_MIGRATION_DATABASE_URL?.trim() ? { migrationDatabaseUrl: env.MONITOR_MIGRATION_DATABASE_URL.trim() } : {}),
    sessionSecret,
    localFixtureAuth,
    ...(personal ? {personal:env.MONITOR_LOCAL_PROFILE==="previous-demo"?"previous-demo":"local"} : {}),
    ...(oidc ? { oidc } : {}),
    botApiRateLimit: botApiRatePolicyConfig.limit,
    botApiRateWindowMs: botApiRatePolicyConfig.windowMs,
    maxOutstandingSourceEvents: maxOutstandingSourceEvents(env),
    trustedProxies: trustedProxies(env),
    sourcePushCredentials: sourcePushCredentials(env),
    ...(openMausBotBaseUrl ? { openMausBotBaseUrl } : {}),
    ...(openMausBotSocketPath ? { openMausBotSocketPath } : {}),
    ...(taskOrigin ? {localTaskOrigin: taskOrigin} : {}),
    workspaceRoot: resolve(workspaceRoot),
    ...(taskOrigin ? { nativeBotIds: (env.MONITOR_NATIVE_BOT_IDS ?? "").split(",").map(v=>v.trim()).filter(v=>/^[\w-]{1,128}$/.test(v)) } : {}),
    // Sub-Bots work in the same fixed folder as every task (one scope, PA-02).
    ...(managed ? { managedRoot: resolve(workspaceRoot) } : {}),
    taskMaxRunning,
    taskCheckLoops,
    ledger: ledgerFlag !== "0",
    learning,
    ...(toolGateway ? { toolGateway } : {}),
    ...(origin ? { localSearch: { origin, botId } } : {}),
    ...(chatBotId ? { chatBotId, chatBotApiKey } : {}),
    ...(hasBotConfiguration ? { openMausBotBotId, openMausBotApiKey } : {}),
  };
}
