import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.ts";
import { resolveWorkerScopes } from "./worker-scopes.ts";

function fixture(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: "development",
    HOST: "127.0.0.1",
    DATABASE_URL: "postgres://monitor:monitor@127.0.0.1:55432/monitorbot",
    SESSION_SECRET: "synthetic-worker-scope-secret-for-tests",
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

describe("Worker workspace scope", () => {
  it("keeps local fixture mode restricted to the known synthetic projects", () => {
    const scopes = resolveWorkerScopes(loadConfig(fixture()));
    expect(scopes).toEqual([
      {
        organizationId: "00000000-0000-4000-8000-000000000001",
        projectId: "00000000-0000-4000-8000-000000000101",
        userId: "system:monitor-worker",
      },
      {
        organizationId: "00000000-0000-4000-8000-000000000002",
        projectId: "00000000-0000-4000-8000-000000000201",
        userId: "system:monitor-worker",
      },
    ]);
  });

  it("uses only the configured OIDC workspace when fixture login is disabled", () => {
    const scopes = resolveWorkerScopes(loadConfig(oidcFixture()));
    expect(scopes).toEqual([{
      organizationId: "00000000-0000-4000-8000-000000000001",
      projectId: "00000000-0000-4000-8000-000000000101",
      userId: "system:monitor-worker",
    }]);
  });

  it("does not invent a production or non-fixture tenant scope without OIDC workspace configuration", () => {
    const config = loadConfig(fixture({ LOCAL_FIXTURE_AUTH: "false" }));
    expect(() => resolveWorkerScopes(config)).toThrow(/explicitly configured OIDC workspace/);
  });
});
