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
});
