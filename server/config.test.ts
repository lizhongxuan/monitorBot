import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.ts";

function fixture(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: "development",
    HOST: "127.0.0.1",
    PORT: "4170",
    DATABASE_URL: "postgres://monitor:monitor@127.0.0.1:55432/monitorbot",
    SESSION_SECRET: "synthetic-session-secret-for-config-tests",
    LOCAL_FIXTURE_AUTH: "true",
    ...overrides,
  };
}

function oidcFixture(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return fixture({
    LOCAL_FIXTURE_AUTH: "false",
    MONITOR_OIDC_ISSUER: "https://login.example.internal",
    MONITOR_OIDC_CLIENT_ID: "monitorbot-client",
    MONITOR_OIDC_CLIENT_SECRET: "synthetic-oidc-client-secret",
    MONITOR_OIDC_REDIRECT_URI: "https://monitor.example.internal/api/monitor/auth/oidc/callback",
    MONITOR_OIDC_SUPER_ADMIN_SUBJECTS: "super-admin-subject",
    MONITOR_OIDC_WORKSPACE_ORGANIZATION_ID: "00000000-0000-4000-8000-000000000001",
    MONITOR_OIDC_WORKSPACE_PROJECT_ID: "00000000-0000-4000-8000-000000000101",
    ...overrides,
  });
}

describe("personal PC defaults",()=>{
  it("supports local tools without login or a hosted identity service in the production build",()=>{
    const env={NODE_ENV:"production",DATABASE_URL:"postgres://localhost/monitorbot",MONITOR_TASKS_BASE_URL:"http://127.0.0.1:34569"};
    expect(loadConfig(env)).toMatchObject({host:"127.0.0.1",personal:"local",localFixtureAuth:false,localTaskOrigin:env.MONITOR_TASKS_BASE_URL});
    expect(()=>loadConfig({...env,HOST:"0.0.0.0"})).toThrow(/loopback/);
    expect(()=>loadConfig({...env,MONITOR_TRUSTED_PROXIES:"127.0.0.1"})).toThrow(/loopback/);
    expect(()=>loadConfig({...env,MONITOR_TASKS_BASE_URL:"http://example.com"})).toThrow(/loopback/);
    expect(()=>loadConfig({...env,LOCAL_FIXTURE_AUTH:"true"})).toThrow(/disabled/);
    expect(loadConfig(oidcFixture()).personal).toBeUndefined();
    expect(loadConfig(fixture()).personal).toBeUndefined();
  });
});

describe("OpenMausBot runtime configuration", () => {
  it("requires paired conversation credentials on the same Bot transport", () => {
    const base = { OPENMAUSBOT_BASE_URL: "http://127.0.0.1:28800", OPENMAUSBOT_BOT_ID: "judgment",
      OPENMAUSBOT_API_KEY: "test-only", OPENMAUSBOT_CHAT_BOT_ID: "conversation" };
    expect(() => loadConfig(fixture(base))).toThrow(/CHAT/);
    const config = loadConfig(fixture({ ...base, OPENMAUSBOT_CHAT_API_KEY: "chat-only" }));
    expect(config).toMatchObject({ openMausBotBotId: "judgment", chatBotId: "conversation" });
    expect(() => loadConfig(fixture({ ...base, OPENMAUSBOT_CHAT_API_KEY: "test\ninvalid" }))).toThrow(/CHAT/);
  });

  it("allows the local deterministic fixture only when Bot credentials are absent", () => {
    const config = loadConfig(fixture());
    expect(config.localFixtureAuth).toBe(true);
    expect(config.openMausBotBaseUrl).toBeUndefined();
    expect(config.openMausBotBotId).toBeUndefined();
    expect(config.openMausBotApiKey).toBeUndefined();
  });

  it("loads a complete OIDC config and keeps fixture auth disabled", () => {
    const config = loadConfig(oidcFixture());
    expect(config.localFixtureAuth).toBe(false);
    expect(config.oidc).toMatchObject({
      issuer: "https://login.example.internal/",
      clientId: "monitorbot-client",
      redirectUri: "https://monitor.example.internal/api/monitor/auth/oidc/callback",
      superAdminSubjects: ["super-admin-subject"],
      organizationId: "00000000-0000-4000-8000-000000000001",
      projectId: "00000000-0000-4000-8000-000000000101",
    });
    expect(config.oidc?.clientSecret).toBe("synthetic-oidc-client-secret");
  });

  it("requires all OIDC fields together and a unique super-admin subject list", () => {
    expect(() => loadConfig(fixture({ MONITOR_OIDC_ISSUER: "https://login.example.internal" })))
      .toThrow(/must be configured together/);
    expect(() => loadConfig(oidcFixture({ MONITOR_OIDC_SUPER_ADMIN_SUBJECTS: "user-a,user-a" })))
      .toThrow(/unique subject IDs/);
    expect(() => loadConfig(oidcFixture({ MONITOR_OIDC_REDIRECT_URI: "https://monitor.example.internal/callback" })))
      .toThrow(/fixed OIDC callback path/);
    expect(() => loadConfig(oidcFixture({ MONITOR_OIDC_WORKSPACE_PROJECT_ID: "not-a-uuid" })))
      .toThrow(/workspace organization and project IDs/);
    expect(() => loadConfig(oidcFixture({ LOCAL_FIXTURE_AUTH: "true" })))
      .toThrow(/cannot be enabled together/);
  });

  it("requires HTTPS OIDC endpoints in production and allows a complete production config", () => {
    expect(() => loadConfig(oidcFixture({
      NODE_ENV: "production",
      MONITOR_OIDC_ISSUER: "http://127.0.0.1:4399",
    })))
      .toThrow(/must be a trusted HTTPS issuer/);
    const config = loadConfig(oidcFixture({
      NODE_ENV: "production",
      MONITOR_OIDC_ISSUER: "https://login.example.internal",
      SESSION_SECRET: "synthetic-production-session-secret-0123456789",
    }));
    expect(config.nodeEnv).toBe("production");
    expect(config.oidc?.issuer).toBe("https://login.example.internal/");
  });

  it("rejects partial Bot configuration so it cannot silently fall back", () => {
    expect(() => loadConfig(fixture({ OPENMAUSBOT_BASE_URL: "https://bot.example.internal" })))
      .toThrow(/Configure exactly one OpenMausBot transport/);
    expect(() => loadConfig(fixture({ OPENMAUSBOT_BASE_URL: "https://bot.example.internal", OPENMAUSBOT_BOT_ID: "fixture" })))
      .toThrow(/Configure exactly one OpenMausBot transport/);
  });

  it("keeps a fully configured Bot API key in runtime config without changing the fallback", () => {
    const config = loadConfig(fixture({
      OPENMAUSBOT_BASE_URL: "https://bot.example.internal",
      OPENMAUSBOT_BOT_ID: "fixture-bot",
      OPENMAUSBOT_API_KEY: "synthetic-config-key",
    }));
    expect(config.openMausBotBaseUrl).toBe("https://bot.example.internal");
    expect(config.openMausBotBotId).toBe("fixture-bot");
    expect(config.openMausBotApiKey).toBe("synthetic-config-key");
  });

  it("accepts a private Unix socket as the sole Bot transport", () => {
    const config = loadConfig(fixture({
      OPENMAUSBOT_UNIX_SOCKET_PATH: "/run/openmausbot/bot-api.sock",
      OPENMAUSBOT_BOT_ID: "fixture-bot",
      OPENMAUSBOT_API_KEY: "synthetic-config-key",
    }));
    expect(config.openMausBotBaseUrl).toBeUndefined();
    expect(config.openMausBotSocketPath).toBe("/run/openmausbot/bot-api.sock");
    expect(config.openMausBotBotId).toBe("fixture-bot");
  });

  it("rejects ambiguous or unsafe Unix socket Bot configuration", () => {
    expect(() => loadConfig(fixture({
      OPENMAUSBOT_UNIX_SOCKET_PATH: "/run/openmausbot/bot-api.sock",
    }))).toThrow(/Configure exactly one OpenMausBot transport/);
    expect(() => loadConfig(fixture({
      OPENMAUSBOT_BASE_URL: "https://bot.example.internal",
      OPENMAUSBOT_UNIX_SOCKET_PATH: "/run/openmausbot/bot-api.sock",
      OPENMAUSBOT_BOT_ID: "fixture-bot",
      OPENMAUSBOT_API_KEY: "synthetic-config-key",
    }))).toThrow(/Configure exactly one OpenMausBot transport/);
    expect(() => loadConfig(fixture({
      OPENMAUSBOT_UNIX_SOCKET_PATH: "relative/bot-api.sock",
      OPENMAUSBOT_BOT_ID: "fixture-bot",
      OPENMAUSBOT_API_KEY: "synthetic-config-key",
    }))).toThrow(/absolute local socket path/);
    expect(() => loadConfig(fixture({
      OPENMAUSBOT_UNIX_SOCKET_PATH: `/${"x".repeat(103)}`,
      OPENMAUSBOT_BOT_ID: "fixture-bot",
      OPENMAUSBOT_API_KEY: "synthetic-config-key",
    }))).toThrow(/at most 103 bytes/);
  });

  it("rejects line breaks in an API key", () => {
    expect(() => loadConfig(fixture({
      OPENMAUSBOT_BASE_URL: "https://bot.example.internal",
      OPENMAUSBOT_BOT_ID: "fixture-bot",
      OPENMAUSBOT_API_KEY: "line1\nline2",
    }))).toThrow(/line breaks/);
  });

  it("accepts only explicit proxy IP addresses and CIDR ranges", () => {
    const config = loadConfig(fixture({ MONITOR_TRUSTED_PROXIES: "127.0.0.1,10.20.0.0/16,2001:db8::/48" }));
    expect(config.trustedProxies).toEqual(["127.0.0.1", "10.20.0.0/16", "2001:db8::/48"]);
    expect(() => loadConfig(fixture({ MONITOR_TRUSTED_PROXIES: "0.0.0.0/33" })))
      .toThrow(/MONITOR_TRUSTED_PROXIES/);
    expect(() => loadConfig(fixture({ MONITOR_TRUSTED_PROXIES: "0.0.0.0/0" })))
      .toThrow(/MONITOR_TRUSTED_PROXIES/);
    expect(() => loadConfig(fixture({ MONITOR_TRUSTED_PROXIES: "10.0.0.0/8" })))
      .toThrow(/MONITOR_TRUSTED_PROXIES/);
    expect(() => loadConfig(fixture({ MONITOR_TRUSTED_PROXIES: "127.0.0.1,127.0.0.1" })))
      .toThrow(/MONITOR_TRUSTED_PROXIES/);
  });

  it("loads source push secrets only from a separately named environment variable", () => {
    const source = {
      sourceId: "00000000-0000-4000-8000-000000000501",
      organizationId: "00000000-0000-4000-8000-000000000001",
      projectId: "00000000-0000-4000-8000-000000000101",
      credentialRef: "secret-store/monitor/release-events",
      tokenEnv: "MONITOR_SOURCE_RELEASE_EVENTS_TOKEN",
    };
    const config = loadConfig(fixture({
      MONITOR_SOURCE_PUSH_CREDENTIALS_JSON: JSON.stringify([source]),
      MONITOR_SOURCE_RELEASE_EVENTS_TOKEN: "synthetic-source-token-material-0123456789",
    }));
    expect(config.sourcePushCredentials).toEqual([{
      sourceId: source.sourceId,
      organizationId: source.organizationId,
      projectId: source.projectId,
      credentialRef: source.credentialRef,
      token: "synthetic-source-token-material-0123456789",
    }]);
  });

  it("bounds the per-project unfinished source-event capacity", () => {
    expect(loadConfig(fixture()).maxOutstandingSourceEvents).toBe(1_000);
    expect(loadConfig(fixture({ MONITOR_SOURCE_EVENT_CAPACITY_PER_PROJECT: "25" })).maxOutstandingSourceEvents).toBe(25);
    for (const value of ["0", "100001", "1.5", "unlimited"]) {
      expect(() => loadConfig(fixture({ MONITOR_SOURCE_EVENT_CAPACITY_PER_PROJECT: value })))
        .toThrow(/MONITOR_SOURCE_EVENT_CAPACITY_PER_PROJECT/);
    }
  });

  it("keeps the local per-Bot API rate policy configurable and bounded", () => {
    const defaults = loadConfig(fixture());
    expect(defaults.botApiRateLimit).toBe(10);
    expect(defaults.botApiRateWindowMs).toBe(60_000);
    const configured = loadConfig(fixture({
      MONITOR_BOT_API_RATE_LIMIT: "240",
      MONITOR_BOT_API_RATE_WINDOW_MS: "30000",
    }));
    expect(configured.botApiRateLimit).toBe(240);
    expect(configured.botApiRateWindowMs).toBe(30_000);
    for (const value of ["0", "10001", "1.5", "unlimited"]) {
      expect(() => loadConfig(fixture({ MONITOR_BOT_API_RATE_LIMIT: value })))
        .toThrow(/MONITOR_BOT_API_RATE_LIMIT/);
    }
    for (const value of ["999", "3600001", "1.5", "unlimited"]) {
      expect(() => loadConfig(fixture({ MONITOR_BOT_API_RATE_WINDOW_MS: value })))
        .toThrow(/MONITOR_BOT_API_RATE_WINDOW_MS/);
    }
  });

  it("rejects malformed source credential mappings without exposing token values", () => {
    expect(() => loadConfig(fixture({
      MONITOR_SOURCE_PUSH_CREDENTIALS_JSON: "not-json",
    }))).toThrow(/valid JSON/);
    expect(() => loadConfig(fixture({
      MONITOR_SOURCE_PUSH_CREDENTIALS_JSON: JSON.stringify([{
        sourceId: "00000000-0000-4000-8000-000000000501",
        organizationId: "00000000-0000-4000-8000-000000000001",
        projectId: "00000000-0000-4000-8000-000000000101",
        credentialRef: "secret-store/monitor/release-events",
        tokenEnv: "MONITOR_SOURCE_RELEASE_EVENTS_TOKEN",
      }]),
      MONITOR_SOURCE_RELEASE_EVENTS_TOKEN: "too-short",
    }))).toThrow(/32–128 character/);
    const inlineToken = "synthetic-inline-token-that-must-never-be-accepted";
    expect(() => loadConfig(fixture({
      MONITOR_SOURCE_PUSH_CREDENTIALS_JSON: JSON.stringify([{
        sourceId: "00000000-0000-4000-8000-000000000501",
        organizationId: "00000000-0000-4000-8000-000000000001",
        projectId: "00000000-0000-4000-8000-000000000101",
        credentialRef: "secret-store/monitor/release-events",
        tokenEnv: "MONITOR_SOURCE_RELEASE_EVENTS_TOKEN",
        token: inlineToken,
      }]),
      MONITOR_SOURCE_RELEASE_EVENTS_TOKEN: "synthetic-source-token-material-0123456789",
    }))).toThrow(/invalid or duplicated/);
  });
});

describe("PA-02b workspace root", () => {
  it("defaults under the home folder and refuses relative, root or home paths", async () => {
    const { homedir } = await import("node:os");
    const { join } = await import("node:path");
    expect(loadConfig(fixture()).workspaceRoot).toBe(join(homedir(), "MonitorBot", "workspace"));
    expect(loadConfig(fixture({ MONITOR_WORKSPACE_ROOT: "" })).workspaceRoot).toBe(join(homedir(), "MonitorBot", "workspace"));
    expect(loadConfig(fixture({ MONITOR_WORKSPACE_ROOT: "/data/mb/./ws/" })).workspaceRoot).toBe("/data/mb/ws");
    for (const bad of ["relative/ws", "/", "/..", homedir(), "/data/ws\nx"])
      expect(() => loadConfig(fixture({ MONITOR_WORKSPACE_ROOT: bad })), bad).toThrow(/MONITOR_WORKSPACE_ROOT/);
  });
});

describe("PA-05 managed sub-Bots", () => {
  it("are off by default and, when on, use the PA-02 fixed folder", () => {
    expect(loadConfig(fixture()).managedRoot).toBeUndefined();
    expect(() => loadConfig(fixture({ MONITOR_MANAGED_BOTS: "1" }))).toThrow(/MONITOR_TASKS_BASE_URL/);
    expect(() => loadConfig(fixture({ MONITOR_MANAGED_BOTS: "yes" }))).toThrow(/MONITOR_MANAGED_BOTS/);
    const env = { NODE_ENV: "production", DATABASE_URL: "postgres://localhost/monitorbot", MONITOR_TASKS_BASE_URL: "http://127.0.0.1:34569",
      MONITOR_WORKSPACE_ROOT: "/data/mb/ws", MONITOR_MANAGED_BOTS: "1" };
    expect(loadConfig(env)).toMatchObject({ workspaceRoot: "/data/mb/ws", managedRoot: "/data/mb/ws" });
  });
  it("R7: are on by default in the personal client with a local executor, and off with MONITOR_MANAGED_BOTS=0", () => {
    const personal = { NODE_ENV: "development", DATABASE_URL: "postgres://localhost/monitorbot", HOST: "127.0.0.1",
      MONITOR_TASKS_BASE_URL: "http://127.0.0.1:34569", MONITOR_WORKSPACE_ROOT: "/data/mb/ws" };
    expect(loadConfig(personal)).toMatchObject({ personal: "local", managedRoot: "/data/mb/ws" });
    expect(loadConfig({ ...personal, MONITOR_MANAGED_BOTS: "0" }).managedRoot).toBeUndefined();
    const { MONITOR_TASKS_BASE_URL: _origin, ...noExecutor } = personal;
    expect(loadConfig(noExecutor).managedRoot).toBeUndefined();
  });
});

describe("R5 line H task limits and sandbox fallback", () => {
  it("defaults to 16 running tasks and 4 check loops, bounds both, and accepts only unisolated as a fallback", () => {
    expect(loadConfig(fixture())).toMatchObject({ taskMaxRunning: 16, taskCheckLoops: 4 });
    expect(loadConfig(fixture({ MONITOR_TASK_MAX_RUNNING: "8", MONITOR_TASK_CHECK_LOOPS: "2" }))).toMatchObject({ taskMaxRunning: 8, taskCheckLoops: 2 });
    for (const bad of ["0", "1.5", "abc", "1001"]) expect(() => loadConfig(fixture({ MONITOR_TASK_MAX_RUNNING: bad }))).toThrow(/MONITOR_TASK_MAX_RUNNING/);
    expect(() => loadConfig(fixture({ MONITOR_TASK_CHECK_LOOPS: "9" }))).toThrow(/MONITOR_TASK_CHECK_LOOPS/);
    expect(() => loadConfig(fixture({ MONITOR_SANDBOX_FALLBACK: "off" }))).toThrow(/MONITOR_SANDBOX_FALLBACK/);
    expect(() => loadConfig(fixture({ MONITOR_SANDBOX_FALLBACK: "unisolated" }))).not.toThrow();
  });
});

describe("PA-21 work ledger switch", () => {
  it("is on by default, off with MONITOR_LEDGER=0, and refuses anything but 0 or 1", () => {
    expect(loadConfig(fixture())).toMatchObject({ ledger: true });
    expect(loadConfig(fixture({ MONITOR_LEDGER: "1" }))).toMatchObject({ ledger: true });
    expect(loadConfig(fixture({ MONITOR_LEDGER: "0" }))).toMatchObject({ ledger: false });
    for (const bad of ["off", "true", "2"]) expect(() => loadConfig(fixture({ MONITOR_LEDGER: bad }))).toThrow(/MONITOR_LEDGER/);
  });
});

describe("飞轮 P1-06 learning switch", () => {
  it("is on by default, off with MONITOR_LEARNING=0, and refuses anything but 0 or 1 at start-up", () => {
    expect(loadConfig(fixture())).toMatchObject({ learning: true });
    expect(loadConfig(fixture({ MONITOR_LEARNING: "1" }))).toMatchObject({ learning: true });
    expect(loadConfig(fixture({ MONITOR_LEARNING: " 0 " }))).toMatchObject({ learning: false });
    // "off" used to mean on (only "0" turned it off): a typo now stops the start instead of leaving learning on.
    for (const bad of ["off", "false", "2"]) expect(() => loadConfig(fixture({ MONITOR_LEARNING: bad }))).toThrow(/MONITOR_LEARNING/);
  });

  it("is read once, by loadConfig: no lesson code reads MONITOR_LEARNING from the environment", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    for (const file of ["monitor/managed-bots/lessons.ts", "monitor/managed-bots/runner.ts", "monitor/task-runner.ts", "monitor/tools/handlers.ts",
      "monitor/tasks.ts", "routes/monitor/concurrent-messages.ts"])
      expect(readFileSync(join(here, file), "utf8"), file).not.toMatch(/env\.MONITOR_LEARNING|env\[["']MONITOR_LEARNING|learningFlag\(|learningEnabled/);
  });
});
