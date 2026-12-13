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

describe("OpenMausBot runtime configuration", () => {
  it("allows the local deterministic fixture only when Bot credentials are absent", () => {
    const config = loadConfig(fixture());
    expect(config.localFixtureAuth).toBe(true);
    expect(config.openMausBotBaseUrl).toBeUndefined();
    expect(config.openMausBotBotId).toBeUndefined();
    expect(config.openMausBotApiKey).toBeUndefined();
  });

  it("rejects partial Bot configuration so it cannot silently fall back", () => {
    expect(() => loadConfig(fixture({ OPENMAUSBOT_BASE_URL: "https://bot.example.internal" })))
      .toThrow(/must be configured together/);
    expect(() => loadConfig(fixture({ OPENMAUSBOT_BASE_URL: "https://bot.example.internal", OPENMAUSBOT_BOT_ID: "fixture" })))
      .toThrow(/must be configured together/);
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
